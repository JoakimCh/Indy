/**
 * List pipelines in one loop. xs.filter(p).map(f).count(t) would make two
 * Lists on the way; when the lambdas only compute, it becomes one loop over
 * xs that tests, maps, and counts each item in turn, and makes no List.
 *
 * The fused loop is written as Indy source, as if it were one more method of
 * List, and expanded at the call like the library's own methods are: each
 * lambda's body is put where it is called.
 */

import { parseSource } from "./parser.js";
import { STD_MODULE } from "./std.js";
import { freeNames } from "./check-expressions.js";
import { lookupName } from "./resolve-names.js";

const STAGES = new Set(["map", "filter"]);

// What the end of the pipeline does with each item v, and around the loop.
// g is the end's own function; collect makes a List of what arrives.
const SINKS = {
  each: { params: ["g"], each: ["g(v)"] },
  map: { params: ["g"], pre: ["let out = List[PipeOut]()"], each: ["out.push(g(v))"], post: ["out"] },
  filter: { params: ["g"], pre: ["let out = List[PipeOut]()"], each: ["if g(v)", "  out.push(v)"], post: ["out"] },
  reduce: { params: ["start", "g"], pre: ["mut acc = start"], each: ["acc = g(acc, v)"], post: ["acc"] },
  count: { params: ["g"], pre: ["mut n = 0"], each: ["if g(v)", "  n += 1"], post: ["n"] },
  any: { params: ["g"], each: ["if g(v)", "  return true"], post: ["false"] },
  all: { params: ["g"], each: ["if not g(v)", "  return false"], post: ["true"] },
  find: { params: ["g"], each: ["if g(v)", "  return Some(v)"], post: ["None"] },
};

/** "map" for List[i32].map[string], or null when fn is not a List method. */
function listMethod(fn, ctx) {
  const self = fn?.params?.[0]?.type;
  if (!fn?.methodOf || self?.kind !== "struct") return null;
  if (ctx.structs.get(self.name)?.template?.name !== `${STD_MODULE}.List`) return null;
  return (fn.instanceOf?.shortName ?? fn.shortName ?? "").replace(/\[.*$/, "");
}

/**
 * A lambda that only computes: one value after =>, reading no variable that
 * can change, and calling only the library's plain functions. Running such
 * lambdas in another order cannot be seen.
 */
function computesOnly(lambda, env, ctx, tools, state) {
  if (!lambda.value) return false;
  for (const name of freeNames(lambda)) {
    if (state.mutableLocals.get(name)) return false;
    if (state.fnState?.boxedLocals?.has(state.localIndex.get(name))) return false;
    if (!state.localIndex.has(name) && lookupName(name, env, ctx)?.kind === "var") return false;
  }
  let ok = true;
  const visit = (node) => {
    if (!ok || !node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.kind === "Lambda") ok = false;
    if (node.kind === "Call") {
      const target = tools.calls.get(node);
      const fn = target?.fn;
      const plain = fn && !target.closure && !fn.extern &&
        (fn.builtin || fn.convert || fn.node?.moduleName === STD_MODULE) &&
        !(fn.params ?? []).some((p) => p.type?.kind === "func") &&
        fn.name !== "print" && fn.name !== "panic";
      if (!target || (!plain && !target.constructorExpr && !target.variant)) ok = false;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "span" && value && typeof value === "object") visit(value);
    }
  };
  visit(lambda.value);
  return ok;
}

/**
 * Whether a lambda that only computes can still stop the program: an index
 * or a range, a division or remainder by anything but a nonzero literal, or
 * a call that is not a conversion or a builtin that cannot fail.
 */
function mayPanic(lambda, tools) {
  let found = false;
  const visit = (node) => {
    if (found || !node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.kind === "Index" || node.kind === "SliceRange") found = true;
    if (node.kind === "Binary" && (node.op === "/" || node.op === "%")) {
      const k = node.right;
      if (!(k.kind === "FloatLit" || (k.kind === "IntLit" && Number(k.value) !== 0))) found = true;
    }
    if (node.kind === "Call") {
      const fn = tools.calls.get(node)?.fn;
      const safe = !fn || fn.convert || (fn.builtin && !/load|store|atomic|memory/.test(fn.name));
      if (!safe) found = true;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "span" && value && typeof value === "object") visit(value);
    }
  };
  visit(lambda.value);
  return found;
}

// Sinks that can stop before the last item.
const EARLY_EXIT = new Set(["any", "all", "find"]);

/**
 * Expands call (the end of a pipeline) as one loop, if it is one. Returns
 * false, having emitted nothing, when it is not.
 */
export function fusePipeline(fn, call, receiver, env, ctx, tools, state) {
  if (!tools.optimize || !state.fnState || !receiver) return false;
  const sinkName = listMethod(fn, ctx);
  const sink = SINKS[sinkName];
  if (!sink) return false;
  const stages = [];
  let source = receiver;
  while (source.kind === "Call" && source.callee.kind === "Member") {
    const target = tools.calls.get(source);
    const name = listMethod(target?.fn, ctx);
    if (!STAGES.has(name) || !target.receiver) break;
    stages.unshift({ name, fn: target.fn, arg: source.args[0] });
    source = target.receiver;
  }
  if (!stages.length) return false;
  const sinkFn = call.args[call.args.length - 1];
  const lambdas = [...stages.map((s) => s.arg), sinkFn];
  if (!lambdas.every((l) => l?.kind === "Lambda" && computesOnly(l, env, ctx, tools, state))) return false;
  // The loop runs the lambdas item by item instead of stage by stage. A
  // panic shows the difference: which of two lambdas panics first, or
  // whether an early exit skips the item a stage would have panicked on.
  const panics = lambdas.map((l) => mayPanic(l, tools));
  if (panics.filter(Boolean).length > 1) return false;
  if (EARLY_EXIT.has(sinkName) && panics.slice(0, -1).some(Boolean)) return false;

  // for i in 0..self.len, then each stage on v0, v1, ... and the end on the last.
  const lines = ["fn pipeline()"];
  const at = (depth, text) => lines.push("  ".repeat(depth) + text);
  for (const line of sink.pre ?? []) at(1, line);
  at(1, "for i in 0..self.len");
  at(2, "let v0 = self._items[i]");
  let depth = 2;
  stages.forEach((stage, k) => {
    if (stage.name === "map") at(depth, `let v${k + 1} = f${k}(v${k})`);
    else {
      at(depth, `if f${k}(v${k})`);
      depth++;
      at(depth, `let v${k + 1} = v${k}`);
    }
  });
  at(depth, `let v = v${stages.length}`);
  for (const line of sink.each) at(depth, line);
  for (const line of sink.post ?? []) at(1, line);
  const body = parseSource(lines.join("\n") + "\n", undefined).funcs[0].body;

  const scope = new Map(ctx.baseAliases);
  const out = fn.returnType;
  if (out?.kind === "struct" && sink.pre?.[0]?.includes("PipeOut")) scope.set("PipeOut", ctx.structs.get(out.name).typeArgs[0]);
  const sinkParams = sink.params.map((name, i) => ({ name, type: fn.params[i + 1].type, mutable: false }));
  const info = {
    name: `${STD_MODULE}.List.pipeline`,
    shortName: "pipeline",
    node: { body, moduleName: STD_MODULE },
    params: [
      { name: "self", type: stages[0].fn.params[0].type, mutable: false },
      ...stages.map((stage, k) => ({ name: `f${k}`, type: stage.fn.params[1].type, mutable: false })),
      ...sinkParams,
    ],
    returnType: fn.returnType,
    typeScope: scope,
  };
  const synthetic = { kind: "Call", args: [...stages.map((s) => s.arg), ...call.args], span: call.span };
  const lambdaParams = new Set(info.params.slice(1).filter((_, i) => synthetic.args[i].kind === "Lambda").map((p) => p.name));
  state.fnState.expandInline(info, synthetic, source, lambdaParams);
  return true;
}

