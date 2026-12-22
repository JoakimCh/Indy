/** The compiler's entry: source text in, a Wasm module (and its text, its source map, its tests) out. */
import { parseSource } from "./parser.js";
import { linkProgram } from "./link.js";
import { TypeError, tyI32, tyF64, tyString, boundChecks, withCompileState, currentCompileState, instantiateStruct, tyStruct } from "./types.js";
import { instantiateFunction } from "./generics.js";
import { checkBounds } from "./check-expressions.js";
import { ARENA_MODULE } from "./arena.js";
import { STD_MODULE } from "./std.js";
import { emitWat } from "./emit_wat.js";
import { buildSourceMap } from "./source-map.js";
import { assemble } from "../wasm/assemble.js";
import { analyze } from "./analyze.js";
import { lower } from "./lower.js";

/**
 * Compiles Indy source to Wasm. The result's `sourceMap` says which line
 * each piece of code came from; it is never inside `bytes`. Options:
 * - `debug`: add the standard name section (function and local names);
 * - `sourceMapUrl`: add a sourceMappingURL section naming the map, so
 *   browser DevTools finds it.
 */
export function compile(source, options = {}) {
  return withCompileState(() => compileProgram(source, options));
}

export function compileProgram(source, options) {
  // The text of each file, so the source map can carry it.
  const baseName = (path) => String(path).split(/[\\/]/).pop();
  const sources = new Map([[options.file ? baseName(options.file) : "", source]]);
  const readFile = options.readFile && ((path) => {
    const text = options.readFile(path);
    sources.set(baseName(path), text);
    return text;
  });
  const program = linkProgram(parseSource(source, options.file), { ...options, readFile });
  // sharedMemory: true builds a program that says `memory 1..N` for threads, as if it said `shared`.
  if (options.sharedMemory && program.memory) {
    if (program.memory.max == null) throw new Error("sharedMemory needs a memory maximum: memory 1..N");
    if (program.memory.wide) throw new Error("sharedMemory: a memory64 memory cannot be shared yet");
    program.memory.shared = true;
  }
  const ctx = analyze(program);
  ctx.typeInfo = options.typeInfo ?? null;
  ctx.capturePasses = !!options.capturePasses;
  let ir = null;
  let failure = null;
  try {
    // optimize: "size" is an optimized build that favors small code.
    ir = lower(program, ctx, options.optimize === "size" ? "size" : options.optimize !== false);
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    failure = e;
  }
  // Assembled before the generic bodies are checked: that check makes types of its own.
  let bytes;
  const lines = [];
  if (ir) bytes = assemble(ir, { lines, names: !!options.debug, sourceMappingURL: options.sourceMapUrl });
  const known = failure ? (failure.errors ?? [failure]) : [];
  const at = (e) => `${e.span?.file}:${e.span?.line}:${e.span?.col}`;
  const taken = new Set(known.map(at));
  const generic = checkGenericBodies(program, () => linkProgram(parseSource(source, options.file), { ...options, readFile }))
    .filter((e) => !taken.has(at(e)));
  if (known.length || generic.length) throw combinedError([...known, ...generic]);
  const sourceMap = buildSourceMap(lines, sources, options.file ? baseName(options.file).replace(/\.indy$/i, ".wasm") : undefined);
  const neededEnv = ir.imports.filter((im) => im.module === "env").map((im) => im.name);
  const exportNames = ir.exports.map((e) => e.name);
  const tests = options.tests ? (program.tests ?? []).map((fn) => ({ export: fn.name, name: fn.testName })) : [];
  // The WAT text is printed the first time something reads it: most compiles
  // never do. It reads how this compile stores types, so it runs in its state.
  const state = currentCompileState();
  let wat;
  return {
    program, ir, bytes, sourceMap, neededEnv, exports: exportNames, tests,
    get wat() {
      return (wat ??= withCompileState(() => emitWat(ir), state));
    },
  };
}

/**
 * Each generic function is checked once on its own, with stand-in types for
 * its type parameters, so a mistake shows even if it is never used. A
 * stand-in for `T: Shape` has only Shape's methods, so the body must keep to
 * what its interfaces promise. A `T` without interfaces may be anything, so
 * errors that are about it are left to the copies actually made.
 * makeProgram parses the program afresh: the check's types never reach the
 * module.
 */
export function checkGenericBodies(program, makeProgram) {
  return withCompileState(() => checkGenericCopies(program, makeProgram));
}

export function checkGenericCopies(program, makeProgram) {
  const isUser = (fn) => fn.moduleName !== STD_MODULE && fn.moduleName !== ARENA_MODULE;
  if (!program.funcs.some((fn) => (fn.typeParams || fn.ownerParams) && isUser(fn))) return [];
  const fresh = makeProgram();
  const ctx = analyze(fresh);
  ctx.placeholderCount = 0;
  const kept = [];
  const at = (e) => `${e.span?.file}:${e.span?.line}:${e.span?.col}`;
  for (const fn of fresh.funcs) {
    if (!(fn.typeParams || fn.ownerParams) || !isUser(fn)) continue;
    const owner = fn.ownerParams ? ctx.structs.get(fn.methodOf) : null;
    const params = [...(fn.ownerParams ?? []), ...(fn.typeParams ?? [])];
    // The struct's bounds, under the names the method gives its parameters.
    const ownerName = (p) => owner?.typeParams[fn.ownerParams.indexOf(p)];
    const boundsOf = (p) => [...(owner?.bounds?.[ownerName(p)] ?? []), ...(fn.typeBounds?.[p] ?? [])];
    // A Key may be a number, which has no methods: such a T may be many things too.
    const open = params.filter((p) => {
      const bounds = boundsOf(p);
      return !bounds.length || bounds.some((b) => interfaceDef(b, ctx)?.name === "$std.Key");
    });
    // An error counts only if it comes for every type tried for the open parameters.
    const tries = open.length ? [null, tyI32(), tyString(), tyF64()] : [null];
    let common = null;
    let first = [];
    for (const tried of tries) {
      const errors = [];
      try {
        const bindings = new Map(params.map((p) => [p, tried && open.includes(p) ? tried : placeholderType(p, boundsOf(p), fn, ctx)]));
        let template;
        if (owner) {
          instantiateStruct(owner, fn.ownerParams.map((p) => bindings.get(p)), ctx.structs, fn.span);
          template = [...(ctx.genericMethods.get(fn.methodOf)?.values() ?? [])].find((t) => t.node === fn);
        } else {
          template = [...ctx.funcs.values()].find((t) => t.node === fn);
        }
        if (!template) break;
        template.instances.clear();
        const info = instantiateFunction(template, bindings, ctx, ctx.makeInfo, null);
        if (info.inline) ctx.pendingInstances.push(info.node);
        for (const e of lower(fresh, ctx, false, true)) errors.push(...(e.errors ?? [e]));
      } catch (e) {
        if (!(e instanceof TypeError)) return [];
        errors.push(...(e.errors ?? [e]));
        ctx.pendingInstances.length = 0;
      }
      const here = new Set(errors.filter((e) => e.span?.file === fn.span?.file).map(at));
      if (tried === null) first = errors.filter((e) => here.has(at(e)));
      common = common ? new Set([...common].filter((k) => here.has(k))) : here;
      if (!common.size) break;
    }
    kept.push(...first.filter((e) => common?.has(at(e))));
  }
  return kept;
}

export function interfaceDef(node, ctx) {
  const def = ctx.structs.get(node.name) ?? ctx.structs.get(`$std.${node.name}`);
  return def?.interface ? def : null;
}

/** A stand-in for the type parameter p: a struct named p with the methods its interfaces ask for. */
export function placeholderType(p, bounds, fn, ctx) {
  const name = `$param:${ctx.placeholderCount++}:${p}`;
  const type = tyStruct(name);
  const names = bounds.map((b) => b.name.split(".").pop());
  const methods = bounds.flatMap((b) => interfaceDef(b, ctx)?.methods.map((m) => m.name) ?? []);
  const promise = names.length
    ? `${p} is only known to have what ${names.join(" + ")} asks for: ${methods.join(", ")}`
    : `${p} could be any type; give it an interface, as in ${p}: Shape`;
  ctx.structs.set(name, { name, fields: [], span: fn.span, pub: true, moduleName: fn.moduleName, shortName: p, placeholder: true, promise });
  const table = new Map();
  ctx.methods.set(name, table);
  const scope = new Map([...ctx.baseAliases, ["Self", type]]);
  for (const b of bounds) {
    for (const m of interfaceDef(b, ctx)?.methods ?? []) {
      const node = {
        kind: "FnDef",
        name: `${name}.${m.name}`,
        shortName: m.name,
        methodOf: name,
        pub: true,
        moduleName: fn.moduleName,
        params: [{ name: "self", type: { kind: "TypeResolved", type } }, ...m.params],
        returnType: m.returnType,
        body: { kind: "Block", stmts: [] },
        span: m.span ?? fn.span,
      };
      const info = ctx.makeInfo(node, scope);
      table.set(m.name, info);
      ctx.funcs.set(node.name, info);
    }
  }
  return type;
}

/**
 * Several errors as one: the first, in source order, is thrown, and
 * `errors` holds them all. The same mistake reported twice (from two
 * copies of a generic function) is kept once.
 */
export function combinedError(errors) {
  const seen = new Set();
  const unique = errors.filter((e) => {
    const key = `${e.span?.file}:${e.span?.line}:${e.span?.col}:${e.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const files = [...new Set(unique.map((e) => e.span?.file))];
  unique.sort((a, b) => files.indexOf(a.span?.file) - files.indexOf(b.span?.file) ||
    (a.span?.line ?? 0) - (b.span?.line ?? 0) || (a.span?.col ?? 0) - (b.span?.col ?? 0));
  const [first] = unique;
  first.errors = unique;
  return first;
}

/** Checks the interfaces of struct instances made since the last time. */
export function checkPendingBounds(ctx) {
  while (boundChecks.length) {
    const { bounds, params, args, span, label, via } = boundChecks.shift();
    checkBounds(bounds, params, args, ctx, span, label, via);
  }
}
