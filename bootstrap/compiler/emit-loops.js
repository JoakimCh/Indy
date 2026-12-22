/** Wasm for loops: while, for over ranges, arrays, Lists, and Maps, with hoisting and unrolling. */
import { SMALL } from "./optimize.js";
import { typeError as err, typeName, conversionHint, tyI32, isLinearView, memViewStride, memViewElementType } from "./types.js";
import { enumOf, indexMethod, typeOfExpr } from "./check-expressions.js";
import { becomeMethodCall } from "./rewrite.js";
import { lookupName } from "./resolve-names.js";
import { addValueLocal, emitExpression, popLabel, pushLabel, setValueLocal, unboxTuple } from "./emit-expr.js";
import { constOf, constTableOf, constValue, emitSliceLength, emitViewLoad, nonNegative, nonNegativeLiteral } from "./emit-memory.js";
import { restoreBinding, saveBinding } from "./emit-stmt.js";
import { I } from "./ins.js";

/** Names passed as `mut name` anywhere inside node. */
export function collectMutArgs(node, set) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) collectMutArgs(n, set);
    return;
  }
  if (node.kind === "MutArg" && node.target?.kind === "Ident") set.add(node.target.name);
  for (const [key, value] of Object.entries(node)) {
    if (key !== "span" && value && typeof value === "object") collectMutArgs(value, set);
  }
}

export function collectAssigned(stmts, set) {
  collectMutArgs(stmts, set);
  for (const s of stmts) {
    if (s.kind === "Let") set.add(s.name);
    if ((s.kind === "Assign" || s.kind === "Update") && s.target?.kind === "Ident") set.add(s.target.name);
    if (s.body) collectAssigned(s.body.stmts, set);
    if (s.thenBlock) collectAssigned(s.thenBlock.stmts, set);
    if (s.elseBlock) {
      collectAssigned(s.elseBlock.kind === "Block" ? s.elseBlock.stmts : [s.elseBlock], set);
    }
    if (s.arms) for (const arm of s.arms) collectAssigned(arm.body.stmts, set);
  }
}

export function exprIsInvariant(expr, assigned, env, ctx) {
  if (expr.kind === "IntLit" || expr.kind === "FloatLit") return true;
  if (expr.kind !== "Ident" || assigned.has(expr.name)) return false;
  const kind = lookupName(expr.name, env, ctx)?.kind;
  // Calls in the loop can change globals. Only locals and constants are safe.
  return kind === "local" || kind === "const";
}

export function hoistExpr(expr, assigned, ctx, state, env, tools) {
  if (!expr || typeof expr !== "object") return;
  if (expr.kind === "Call" && expr.callee.kind === "Ident" && !assigned.has(expr.callee.name)) {
    const hit = lookupName(expr.callee.name, env, ctx);
    if (hit?.kind === "func" && hit.fn.convert && expr.args.length === 1 &&
        expr.args.every((arg) => exprIsInvariant(arg, assigned, env, ctx))) {
      const type = typeOfExpr(expr, env, ctx, tools);
      const arg = expr.args[0];
      const value = arg.name ?? arg.raw ?? arg.value;
      const key = `${hit.fn.name}:${arg.kind}:${value}`;
      let idx = state.hoistTemps.get(key);
      // The same expression may be emitted again, in a loop copied out by
      // unrolling: a temp from an earlier copy holds an old value.
      state.hoisted.delete(expr);
      if (idx === undefined) {
        idx = state.addLocal(`$hoist${state.locals.length}`, type);
        emitExpression(expr, env, ctx, tools, state, type);
        state.body.push(I.set(idx));
        state.hoistTemps.set(key, idx);
      }
      state.hoisted.set(expr, idx);
      state.hoistedHere?.push(expr);
      return;
    }
  }
  for (const key of ["left", "right", "expr", "object", "index", "cond", "init", "value", "length"]) {
    if (expr[key] && typeof expr[key] === "object") hoistExpr(expr[key], assigned, ctx, state, env, tools);
  }
  if (Array.isArray(expr.args)) {
    for (const arg of expr.args) hoistExpr(arg.kind === "LabeledArg" ? arg.value : arg, assigned, ctx, state, env, tools);
  }
  if (Array.isArray(expr.elements)) {
    for (const el of expr.elements) hoistExpr(el, assigned, ctx, state, env, tools);
  }
}

/** Gives the expressions hoisted, to forget once the loop is emitted. */
export function hoistWhileInvariants(stmt, state, env, ctx, tools) {
  const assigned = new Set();
  collectAssigned(stmt.body.stmts, assigned);
  state.hoistTemps = new Map();
  const hoisted = [];
  state.hoistedHere = hoisted;
  hoistExpr(stmt.cond, assigned, ctx, state, env, tools);
  for (const s of stmt.body?.stmts ?? []) {
    if (s.kind === "While" || s.kind === "For") continue;
    for (const key of ["expr", "init", "value", "cond"]) hoistExpr(s[key], assigned, ctx, state, env, tools);
  }
  state.hoistedHere = null;
  return hoisted;
}

export function isUnitIncrement(stmt, name) {
  if (stmt.kind === "Update" && stmt.target?.kind === "Ident" && stmt.target.name === name) {
    if (stmt.op === "++") return true;
    if (stmt.op === "+=" && stmt.value?.kind === "IntLit" && stmt.value.value === 1) return true;
  }
  if (stmt.kind !== "Assign" || stmt.target?.kind !== "Ident" || stmt.target.name !== name) return false;
  const v = stmt.value;
  return (
    v?.kind === "Binary" &&
    v.op === "+" &&
    v.left?.kind === "Ident" &&
    v.left.name === name &&
    v.right?.kind === "IntLit" &&
    v.right.value === 1
  );
}

export function cannotUnroll(stmt, name, counter) {
  if (!stmt) return false;
  if (["While", "For", "Match", "Let", "Break", "Continue", "Return"].includes(stmt.kind)) return true;
  if ((stmt.kind === "Assign" || stmt.kind === "Update") && stmt.target?.kind === "Ident" && stmt.target.name === name) {
    if (!isUnitIncrement(stmt, name)) return true;
    counter.n++;
  }
  if (stmt.thenBlock?.stmts?.some((s) => cannotUnroll(s, name, counter))) return true;
  if (stmt.elseBlock) {
    const elseStmts = stmt.elseBlock.kind === "Block" ? stmt.elseBlock.stmts : [stmt.elseBlock];
    if (elseStmts.some((s) => cannotUnroll(s, name, counter))) return true;
  }
  if (stmt.body?.stmts?.some((s) => cannotUnroll(s, name, counter))) return true;
  return false;
}

export function emitUnrolledWhile(stmt, ctxx, state) {
  const cond = stmt.cond;
  if (cond?.kind !== "Binary" || (cond.op !== "<" && cond.op !== "<=")) return false;
  if (cond.left?.kind !== "Ident") return false;
  const name = cond.left.name;
  if (cond.right?.kind === "Ident" && cond.right.name === name) return false;
  if (cond.right?.kind !== "IntLit" && cond.right?.kind !== "Ident") return false;
  const counter = { n: 0 };
  if (stmt.body.stmts.some((s) => cannotUnroll(s, name, counter))) return false;
  if (counter.n !== 1) return false;

  const { body, labelStack, loops } = state;
  const { emitExpr, checkBlock, expectedReturn } = ctxx;
  body.push(I.block());
  pushLabel(state, "break");
  body.push(I.loop());
  pushLabel(state, "continue");
  loops.push({ label: stmt.label, breakIdx: labelStack.length - 2, continueIdx: labelStack.length - 1 });
  for (let step = 0; step < 4; step++) {
    emitExpr(cond);
    body.push(I.op("i32.eqz"));
    body.push(I.brIf(1));
    checkBlock(stmt.body, expectedReturn);
  }
  body.push(I.br(0));
  body.push(I.end());
  body.push(I.end());
  loops.pop();
  popLabel(state);
  popLabel(state);
  return true;
}

export const UNROLL_WHILE = false;

export function emitPlainWhile(stmt, ctxx, state) {
  const { body, labelStack, loops } = state;
  body.push(I.block());
  pushLabel(state, "break");
  body.push(I.loop());
  pushLabel(state, "continue");
  const loop = { label: stmt.label, breakIdx: labelStack.length - 2, continueIdx: labelStack.length - 1 };
  loops.push(loop);
  ctxx.emitExpr(stmt.cond);
  body.push(I.op("i32.eqz"), I.brIf(1));
  ctxx.checkBlock(stmt.body, ctxx.expectedReturn);
  body.push(I.br(0), I.end(), I.end());
  loops.pop();
  popLabel(state);
  popLabel(state);
  return loop;
}

/**
 * Test the condition once before the loop and again at the bottom, so each
 * iteration takes one branch instead of two. `continue` leaves the inner
 * block and reaches the test.
 */
export function emitRotatedWhile(stmt, ctxx, state) {
  const { body, labelStack, loops } = state;
  body.push(I.block());
  pushLabel(state, "break");
  ctxx.emitExpr(stmt.cond);
  body.push(I.op("i32.eqz"), I.brIf(0));
  body.push(I.loop());
  pushLabel(state, "loop");
  body.push(I.block());
  pushLabel(state, "continue");
  const loop = { label: stmt.label, breakIdx: labelStack.length - 3, continueIdx: labelStack.length - 1 };
  loops.push(loop);
  ctxx.checkBlock(stmt.body, ctxx.expectedReturn);
  loops.pop();
  popLabel(state);
  body.push(I.end());
  ctxx.emitExpr(stmt.cond);
  body.push(I.brIf(0), I.end(), I.end());
  popLabel(state);
  popLabel(state);
  return loop;
}

// Branching out of the body on continue still runs the loop's increment.
/** `extra`: blocks opened between the loop and its body. */
export function emitForBody(stmt, ctxx, state, sliceRange = null, extra = 0) {
  const { body, labelStack, loops } = state;
  body.push(I.block());
  pushLabel(state, "continue");
  loops.push({ label: stmt.label, breakIdx: labelStack.length - 3 - extra, continueIdx: labelStack.length - 1, sliceRange });
  const bindings = [stmt.name];
  if (stmt.header.indexName) bindings.push(stmt.header.indexName);
  ctxx.checkBlock(stmt.body, ctxx.expectedReturn, bindings);
  loops.pop();
  popLabel(state);
  body.push(I.end());
}

// A nonnegative literal start and an exclusive length bound prove direct
// indexing. len - k covers offsets through k, while len / stride covers all
// fields in a complete record: i * stride + offset, offset < stride.
export function getSliceRange(stmt, ctxx) {
  const { start, end } = stmt.header;
  if (!ctxx.tools.optimize || nonNegativeLiteral(start) === null) return null;
  const adjustsBound = end.kind === "Binary" && (end.op === "-" || end.op === "/");
  const adjustment = adjustsBound ? nonNegativeLiteral(end.right) : 0;
  if (adjustment === null || (adjustsBound && end.op === "/" && adjustment === 0)) return null;
  const length = adjustsBound ? end.left : end;
  if (length.kind !== "Member" || length.name !== "len" ||
      length.object.kind !== "Ident") return null;
  const name = length.object.name;
  if (name === stmt.name || ctxx.env.types.get(name)?.kind !== "memslice" ||
      ctxx.mutableLocals.get(name)) return null;
  const assigned = new Set();
  collectAssigned(stmt.body.stmts, assigned);
  if (assigned.has(stmt.name)) return null;
  const stride = adjustsBound && end.op === "/" ? adjustment : 1;
  const maxOffset = adjustsBound && end.op === "/" ? stride - 1 : adjustment;
  return { sliceLocal: ctxx.localIndex.get(name), stride, maxOffset };
}

// Full unrolling of `for i in A..B` when A and B are known and the counter
// picks const-table entries or linear-memory slots. Those then become
// literals and fixed offsets, as in Clang's output for the same loops.
export const UNROLL_MAX_TRIPS = 64;

export const UNROLL_BUDGET = 8000;

/** Rough code size after expansion: mut-parameter calls and known nested loops count in full. */
export function astSize(node, ctxx, state, seen = new Set()) {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) return node.reduce((n, x) => n + astSize(x, ctxx, state, seen), 0);
  let n = node.kind ? 1 : 0;
  if (node.kind === "Call" && node.callee?.kind === "Ident") {
    const fn = ctxx.ctx.funcs.get(node.callee.name);
    if ((fn?.inline || fn?.hasMut) && !seen.has(fn.name)) {
      seen.add(fn.name);
      n += astSize(fn.node.body, ctxx, state, seen);
      seen.delete(fn.name);
    }
  }
  let factor = 1;
  if (node.kind === "For" && node.header?.kind === "range") {
    const a = constValue(node.header.start, ctxx.env, ctxx.ctx, state);
    const b = constValue(node.header.end, ctxx.env, ctxx.ctx, state);
    if (a !== null && b !== null && b > a) factor = b - a;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "span" || key === "type" || key === "elementType") continue;
    if (value && typeof value === "object") n += (key === "body" ? factor : 1) * astSize(value, ctxx, state, seen);
  }
  return n;
}

/** True if a break or continue in these statements would target this loop. */
export function exitsLoop(stmts, inner = null) {
  for (const st of stmts) {
    if (st.kind === "Break" || st.kind === "Continue") {
      // Inside a nested loop (inner holds the labels of those loops), only
      // a break or continue naming another loop leaves this one.
      if (st.label ? !inner?.has(st.label) : !inner) return true;
      continue;
    }
    if (st.kind === "While" || st.kind === "For") {
      const labels = new Set(inner ?? []);
      if (st.label) labels.add(st.label);
      if (exitsLoop(st.body.stmts, labels)) return true;
      continue;
    }
    const blocks = [st.thenBlock, st.elseBlock, st.body, ...(st.arms ?? []).map((a) => a.body)];
    for (const b of blocks) {
      if (!b) continue;
      if (exitsLoop(b.kind === "Block" ? b.stmts : [b], inner)) return true;
    }
  }
  return false;
}

export function mentions(node, names) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((x) => mentions(x, names));
  if (node.kind === "Ident" && names.has(node.name)) return true;
  return Object.entries(node).some(([key, value]) => key !== "span" && mentions(value, names));
}

export const ADDRESS_BUILTINS = /^(load|store)_/;

/**
 * True if the counter (or a name computed from it) selects a const-table
 * entry, a view or slice element, or a load/store address. Views declared
 * inside the body count too.
 */
export function indexesWith(stmts, names, ctxx) {
  const views = new Set();
  const isView = (name) => views.has(name) || isLinearView(ctxx.env.types.get(name) ?? { kind: "" });
  const visitExpr = (node) => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(visitExpr);
    if (node.kind === "Index" && mentions(node.index, names) && node.object.kind === "Ident" &&
        (isView(node.object.name) || constTableOf(node.object, ctxx.env, ctxx.ctx))) return true;
    if (node.kind === "Call" && node.callee.kind === "Ident" && ADDRESS_BUILTINS.test(node.callee.name) &&
        node.args.length && mentions(node.args[0], names)) return true;
    return Object.entries(node).some(([k, v]) => k !== "span" && visitExpr(v));
  };
  const visit = (list) => list.some((st) => {
    if (st.kind === "Let" && st.init?.kind === "Call" && st.init.callee.kind === "Ident" &&
        /^view_/.test(st.init.callee.name)) views.add(st.name);
    if (visitExpr([st.expr, st.init, st.value, st.cond, st.target, st.header])) return true;
    return [st.thenBlock, st.elseBlock, st.body].some((b) => b && visit(b.kind === "Block" ? b.stmts : [b]));
  });
  return visit(stmts);
}

/** The counter, plus `let` names computed from it, in statement order. */
export function counterNames(stmts, name) {
  const names = new Set([name]);
  const visit = (list) => {
    for (const st of list) {
      if (st.kind === "Let" && !st.mutable && mentions(st.init, names)) names.add(st.name);
      for (const b of [st.thenBlock, st.elseBlock, st.body]) {
        if (b) visit(b.kind === "Block" ? b.stmts : [b]);
      }
    }
  };
  visit(stmts);
  return names;
}

export function tryUnrollRange(stmt, ctxx, state) {
  const { body, env, ctx, addLocal, localIndex, mutableLocals, fnState } = ctxx;
  const first = constValue(stmt.header.start, env, ctx, state);
  const last = constValue(stmt.header.end, env, ctx, state);
  if (first === null || last === null) return false;
  const step = stmt.header.step ? constValue(stmt.header.step, env, ctx, state) : 1;
  if (!step) return false;
  const values = [];
  for (let k = first; step > 0 ? k < last || (stmt.header.inclusive && k === last) : k > last || (stmt.header.inclusive && k === last); k += step) {
    values.push(k);
    if (values.length > UNROLL_MAX_TRIPS) return false;
  }
  const trips = values.length;
  if (trips < 1) return false;
  if (exitsLoop(stmt.body.stmts)) return false;
  const assigned = new Set();
  collectAssigned(stmt.body.stmts, assigned);
  if (assigned.has(stmt.name)) return false;
  if (astSize(stmt.body, ctxx, state) * trips > (ctxx.tools.small ? SMALL.unrollBudget : UNROLL_BUDGET)) return false;
  if (!indexesWith(stmt.body.stmts, counterNames(stmt.body.stmts, stmt.name), ctxx)) return false;

  const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const idx = addLocal(stmt.name, tyI32(), false, stmt.span);
  env.types.set(stmt.name, tyI32());
  for (const k of values) {
    body.push(I.i32(k), I.set(idx));
    fnState.constLocals.set(idx, k);
    ctxx.checkBlock(stmt.body, ctxx.expectedReturn, [stmt.name]);
  }
  fnState.constLocals.delete(idx);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
  return true;
}

export function emitForRange(stmt, ctxx, state) {
  const { body, env, addLocal, localIndex, mutableLocals, typeExpr, emitExpr } = ctxx;
  const { start, end } = stmt.header;
  for (const bound of [start, end]) {
    const t = typeExpr(bound);
    if (t.kind !== "i32") err(`a for range counts in i32, got ${typeName(t)}${conversionHint(t, tyI32())}`, bound.span ?? stmt.span);
  }
  const step = rangeStep(stmt, ctxx, state);
  if (ctxx.tools.optimize && tryUnrollRange(stmt, ctxx, state)) return;
  if (step === null) {
    emitRuntimeStepRange(stmt, ctxx, state);
    return;
  }
  if (step !== 1 || stmt.header.inclusive) {
    emitSteppedRange(stmt, ctxx, state, step);
    return;
  }
  const sliceRange = getSliceRange(stmt, ctxx);
  const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const endLocal = addLocal(`$end${ctxx.locals.length}`, tyI32(), false);
  emitExpr(start);
  emitExpr(end);
  body.push(I.set(endLocal));
  const idx = addLocal(stmt.name, tyI32(), true, stmt.span);
  mutableLocals.set(stmt.name, null); // the loop sets it; the body only reads it
  env.types.set(stmt.name, tyI32());
  body.push(I.set(idx));
  const rotate = ctxx.tools.optimize;
  if (rotate && nonNegative(start, env, ctxx.ctx, ctxx.tools, state)) {
    // The counter runs from start up to end, so it stays non-negative
    // unless the body assigns it.
    const assigned = new Set();
    collectAssigned(stmt.body.stmts, assigned);
    if (!assigned.has(stmt.name)) ctxx.fnState.nonNegLocals.add(idx);
  }
  // A counter between two constants stays between them: K[i] needs no check.
  const first = constValue(start, env, ctxx.ctx, state);
  const last = constValue(end, env, ctxx.ctx, state);
  if (first !== null && last !== null && first < last) ctxx.fnState.rangeLocals.set(idx, { min: first, max: last - 1 });
  body.push(I.block());
  pushLabel(state, "break");
  if (rotate) {
    // Check once on entry, then at the bottom of each iteration.
    body.push(I.get(idx), I.get(endLocal));
    body.push(I.op("i32.ge_s"), I.brIf(0));
  }
  body.push(I.loop());
  pushLabel(state, "loop");
  if (!rotate) {
    body.push(I.get(idx));
    body.push(I.get(endLocal));
    body.push(I.op("i32.ge_s"));
    body.push(I.brIf(1));
  }
  if (sliceRange) sliceRange.indexLocal = idx;
  emitForBody(stmt, ctxx, state, sliceRange);
  body.push(I.get(idx));
  body.push(I.i32(1));
  body.push(I.op("i32.add"));
  if (rotate) {
    body.push(I.tee(idx), I.get(endLocal));
    body.push(I.op("i32.lt_s"), I.brIf(0));
  } else {
    body.push(I.set(idx));
    body.push(I.br(0));
  }
  body.push(I.end());
  body.push(I.end());
  popLabel(state);
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
}

/**
 * The step of a `for` range: 1, the constant after `by`, or null when the
 * step is known only at run time.
 */
export function rangeStep(stmt, ctxx, state) {
  const step = stmt.header.step;
  if (!step) return 1;
  if (ctxx.typeExpr(step).kind !== "i32") err("the step after by must be an i32", step.span);
  const value = constValue(step, ctxx.env, ctxx.ctx, state);
  if (value === 0) err("the step after by cannot be 0", step.span);
  return value;
}

/**
 * `for i in a..b by s` where s is known only at run time. The step is read
 * once, after the start and the end: 0 panics, and its sign picks the
 * direction. Otherwise the loop is the one emitSteppedRange makes.
 */
export function emitRuntimeStepRange(stmt, ctxx, state) {
  const { body, env, addLocal, localIndex, mutableLocals, emitExpr } = ctxx;
  const { start, end, inclusive, step } = stmt.header;
  const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const endLocal = addLocal(`$end${ctxx.locals.length}`, tyI32(), false);
  const stepLocal = addLocal(`$step${ctxx.locals.length}`, tyI32(), false);
  const upLocal = addLocal(`$up${ctxx.locals.length}`, tyI32(), false);
  const sizeLocal = addLocal(`$size${ctxx.locals.length}`, tyI32(), false);
  emitExpr(start);
  emitExpr(end);
  body.push(I.set(endLocal));
  // The step is read before the counter is bound, so it sees the outer names.
  emitExpr(step);
  body.push(I.tee(stepLocal), I.op("i32.eqz"), I.if(null));
  body.push(I.str(ctxx.tools.intern("the step after by is 0")));
  body.push(I.callImport("env.__indy_panic"), I.op("unreachable"), I.end());
  const idx = addLocal(stmt.name, tyI32(), true, stmt.span);
  mutableLocals.set(stmt.name, null); // the loop sets it; the body only reads it
  env.types.set(stmt.name, tyI32());
  body.push(I.set(idx));
  const get = (index) => I.get(index);
  body.push(get(stepLocal), I.i32(0), I.op("i32.gt_s"), I.set(upLocal));
  // The size of one step: |step|, read as unsigned so the smallest i32 works.
  body.push(get(stepLocal), I.i32(0), get(stepLocal), I.op("i32.sub"), get(upLocal), I.select());
  body.push(I.set(sizeLocal));
  body.push(I.block());
  pushLabel(state, "break");
  // Skip the loop when the range is empty.
  body.push(get(idx), get(endLocal), I.op(inclusive ? "i32.gt_s" : "i32.ge_s"));
  body.push(get(idx), get(endLocal), I.op(inclusive ? "i32.lt_s" : "i32.le_s"));
  body.push(get(upLocal), I.select(), I.brIf(0));
  body.push(I.loop());
  pushLabel(state, "loop");
  emitForBody(stmt, ctxx, state, null);
  // Stop when the distance left is smaller than one step (or equal, when
  // the end itself is excluded).
  body.push(get(endLocal), get(idx), I.op("i32.sub"));
  body.push(get(idx), get(endLocal), I.op("i32.sub"));
  body.push(get(upLocal), I.select());
  body.push(get(sizeLocal), I.op(inclusive ? "i32.lt_u" : "i32.le_u"));
  body.push(I.brIf(1));
  body.push(get(idx), get(stepLocal), I.op("i32.add"));
  body.push(I.set(idx), I.br(0));
  body.push(I.end());
  popLabel(state);
  body.push(I.end());
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
}

/**
 * `for i in a..b by s` and `a..=b`. The loop stops before the counter would
 * pass the end, comparing the distance left instead of the next value, so
 * a range that ends near the largest i32 does not overflow.
 */
export function emitSteppedRange(stmt, ctxx, state, step) {
  const { body, env, addLocal, localIndex, mutableLocals, emitExpr } = ctxx;
  const { start, end, inclusive } = stmt.header;
  const up = step > 0;
  const size = Math.abs(step);
  const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const endLocal = addLocal(`$end${ctxx.locals.length}`, tyI32(), false);
  emitExpr(start);
  emitExpr(end);
  body.push(I.set(endLocal));
  const idx = addLocal(stmt.name, tyI32(), true, stmt.span);
  mutableLocals.set(stmt.name, null); // the loop sets it; the body only reads it
  env.types.set(stmt.name, tyI32());
  body.push(I.set(idx));
  if (ctxx.tools.optimize) {
    const assigned = new Set();
    collectAssigned(stmt.body.stmts, assigned);
    const bound = up ? start : end;
    if (!assigned.has(stmt.name) && nonNegative(bound, env, ctxx.ctx, ctxx.tools, state)) ctxx.fnState.nonNegLocals.add(idx);
  }
  body.push(I.block());
  pushLabel(state, "break");
  // Skip the loop when the range is empty.
  body.push(I.get(idx), I.get(endLocal));
  body.push(I.op(up ? (inclusive ? "i32.gt_s" : "i32.ge_s") : (inclusive ? "i32.lt_s" : "i32.le_s")));
  body.push(I.brIf(0));
  body.push(I.loop());
  pushLabel(state, "loop");
  emitForBody(stmt, ctxx, state, null);
  // Stop when the distance left is smaller than one step (or equal, when
  // the end itself is excluded).
  const [a, b] = up ? [endLocal, idx] : [idx, endLocal];
  body.push(I.get(a), I.get(b), I.op("i32.sub"));
  body.push(I.i32(size), I.op(inclusive ? "i32.lt_u" : "i32.le_u"));
  body.push(I.brIf(1));
  body.push(I.get(idx), I.i32(step), I.op("i32.add"));
  body.push(I.set(idx), I.br(0));
  body.push(I.end());
  popLabel(state);
  body.push(I.end());
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
}

/**
 * for x in xs, where xs is a struct with a len field and a get method (a
 * List): for i in 0..xs.len, x = xs.get(i). len is read each time round,
 * so values pushed in the loop are visited too.
 */
/**
 * for k in m, for k, v in m: a Map's keys, or keys and values, in the order
 * they were first set. The loop walks the entries, skipping removed ones.
 */
export function emitForEachMap(stmt, iterT, ctxx, state) {
  const { body, env, ctx, tools, addLocal, localIndex, mutableLocals, emitExpr } = ctxx;
  const def = ctx.structs.get(iterT.name);
  const [keyT, valueT] = def.typeArgs;
  const span = stmt.header.iter.span;
  // for (k, v) in m: the loop gives keys, so say how to get both.
  const first = stmt.body.stmts[0];
  if (first?.loopTuple && first.init?.name === stmt.name) {
    first.overMap = true;
  }
  const named = (prefix, type, mutable) => {
    const name = `${prefix}${ctxx.locals.length}`;
    const index = addLocal(name, type, mutable);
    env.types.set(name, type);
    return { index, ident: () => ({ kind: "Ident", name, span }) };
  };
  const map = named("$map", iterT, false);
  const i = named("$i", tyI32(), true);
  emitExpr(stmt.header.iter);
  body.push(I.set(map.index), I.i32(0), I.set(i.index));
  const field = (name) => ({ kind: "Member", object: map.ident(), name, span, internal: true });
  const at = (name) => ({ kind: "Index", object: field(name), index: i.ident(), span });
  const emit = (expr) => {
    typeOfExpr(expr, env, ctx, tools);
    emitExpression(expr, env, ctx, tools, state);
  };

  // With two names the first is the key: for k, v in m.
  const keyName = stmt.header.indexName ?? stmt.name;
  const valueName = stmt.header.indexName ? stmt.name : null;
  const savedKey = saveBinding(env, localIndex, mutableLocals, keyName);
  const savedValue = valueName ? saveBinding(env, localIndex, mutableLocals, valueName) : null;
  const keyLocal = addValueLocal(ctxx, keyName, keyT, false, stmt.span);
  mutableLocals.set(keyName, null);
  const valueLocal = valueName ? addValueLocal(ctxx, valueName, valueT, false, stmt.span) : null;
  if (valueName) mutableLocals.set(valueName, null);

  body.push(I.block());
  pushLabel(state, "break");
  body.push(I.loop());
  pushLabel(state, "loop");
  body.push(I.get(i.index));
  emit(field("_count"));
  body.push(I.op("i32.ge_s"), I.brIf(1));
  // A removed entry: on to the next.
  body.push(I.block());
  pushLabel(state, "skip");
  emit(at("_alive"));
  body.push(I.op("i32.eqz"), I.brIf(0));
  emit(at("_keys"));
  setValueLocal(keyLocal, keyT, body);
  if (valueName) {
    emit(at("_values"));
    setValueLocal(valueLocal, valueT, body);
  }
  env.types.set(keyName, keyT);
  if (valueName) env.types.set(valueName, valueT);
  emitForBody(stmt, ctxx, state, null, 1);
  body.push(I.end());
  popLabel(state);

  body.push(I.get(i.index), I.i32(1), I.op("i32.add"), I.set(i.index));
  body.push(I.br(0), I.end(), I.end());
  popLabel(state);
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, keyName, savedKey);
  if (valueName) restoreBinding(env, localIndex, mutableLocals, valueName, savedValue);
}

export function emitForEachStruct(stmt, iterT, ctxx, state) {
  const { body, env, ctx, tools, addLocal, localIndex, mutableLocals, emitExpr } = ctxx;
  const def = ctx.structs.get(iterT.name);
  if (def.template?.name === "$std.Map") return emitForEachMap(stmt, iterT, ctxx, state);
  if (def.template?.name === "$std.Set") {
    // A Set's values are the keys of the Map inside it.
    if (stmt.header.indexName) err("for over a Set gives one value at a time: for v in s", stmt.header.iter.span);
    const iter = { kind: "Member", object: stmt.header.iter, name: "_m", span: stmt.header.iter.span, internal: true };
    return emitForEachMap({ ...stmt, header: { ...stmt.header, iter } }, def.fields.find((f) => f.name === "_m").type, ctxx, state);
  }
  const lenField = def.fields.find((f) => f.name === "len");
  const get = indexMethod(iterT, "get", ctx);
  if (!lenField || lenField.type.kind !== "i32" || !get || get.params.length !== 2) {
    err(`for-in over ${typeName(iterT)} needs a len: i32 field and a get(i: i32) method`, stmt.header.iter.span);
  }
  const span = stmt.header.iter.span;
  const named = (prefix, type, mutable) => {
    const name = `${prefix}${ctxx.locals.length}`;
    const index = addLocal(name, type, mutable);
    env.types.set(name, type);
    return { index, ident: () => ({ kind: "Ident", name, span }) };
  };
  const list = named("$list", iterT, false);
  const i = named("$i", tyI32(), true);
  emitExpr(stmt.header.iter);
  body.push(I.set(list.index), I.i32(0), I.set(i.index));

  const indexName = stmt.header.indexName;
  const savedVal = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const savedIdx = indexName ? saveBinding(env, localIndex, mutableLocals, indexName) : null;
  const element = get.returnType;
  const valLocal = addValueLocal(ctxx, stmt.name, element, false, stmt.span);
  mutableLocals.set(stmt.name, null);
  let indexLocal = null;
  if (indexName) indexLocal = addLocal(indexName, tyI32(), false, stmt.span);
  if (indexName) mutableLocals.set(indexName, null);

  body.push(I.block());
  pushLabel(state, "break");
  body.push(I.loop());
  pushLabel(state, "loop");
  body.push(I.get(i.index));
  emitExpression({ kind: "Member", object: list.ident(), name: "len", span }, env, ctx, tools, state);
  body.push(I.op("i32.ge_s"), I.brIf(1));
  if (indexLocal != null) body.push(I.get(i.index), I.set(indexLocal));
  const call = becomeMethodCall({ span }, list.ident(), "get", [i.ident()]);
  typeOfExpr(call, env, ctx, tools);
  emitExpression(call, env, ctx, tools, state);
  setValueLocal(valLocal, element, body);
  // The loop's own names are visible only in its body.
  env.types.set(stmt.name, element);
  if (indexName) env.types.set(indexName, tyI32());

  emitForBody(stmt, ctxx, state);

  body.push(I.get(i.index), I.i32(1), I.op("i32.add"), I.set(i.index));
  body.push(I.br(0), I.end(), I.end());
  popLabel(state);
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, savedVal);
  if (indexName) restoreBinding(env, localIndex, mutableLocals, indexName, savedIdx);
}

export function emitForEach(stmt, ctxx, state) {
  const { body, env, addLocal, localIndex, mutableLocals, typeExpr, emitExpr } = ctxx;
  const iterT = typeExpr(stmt.header.iter);
  if (iterT.kind === "struct" && !enumOf(iterT, ctxx.ctx)) return emitForEachStruct(stmt, iterT, ctxx, state);
  const isSlice = iterT.kind === "memslice";
  const isText = iterT.kind === "string";
  if (iterT.kind !== "array" && !isSlice && !isText) err(`for-in expects an array, slice, string, List, Map or Set, got ${typeName(iterT)}`, stmt.header.iter.span);
  const element = isSlice ? memViewElementType(iterT) : isText ? tyI32() : iterT.element;
  // A loop over a const table reads the table itself, which it cannot change.
  const table = iterT.kind === "array" ? constOf(stmt.header.iter, env, ctxx.ctx) : null;
  const tableGid = table?.tableGid ?? null;
  const arrLocal = addLocal(`$arr${ctxx.locals.length}`, tableGid ? { ...iterT, readonly: true } : iterT, false);
  const iLocal = addLocal(`$i${ctxx.locals.length}`, tyI32(), true);
  if (tableGid) body.push(I.globalGet(tableGid));
  else emitExpr(stmt.header.iter);
  body.push(I.set(arrLocal));
  body.push(I.i32(0));
  body.push(I.set(iLocal));

  const indexName = stmt.header.indexName;
  const savedVal = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const savedIdx = indexName ? saveBinding(env, localIndex, mutableLocals, indexName) : null;

  const valLocal = addValueLocal(ctxx, stmt.name, element, false, stmt.span);
  mutableLocals.set(stmt.name, null);
  env.types.set(stmt.name, element);
  let indexLocal = null;
  if (indexName) {
    indexLocal = addLocal(indexName, tyI32(), false, stmt.span);
    env.types.set(indexName, tyI32());
  }

  body.push(I.block());
  pushLabel(state, "break");
  body.push(I.loop());
  pushLabel(state, "loop");

  body.push(I.get(iLocal));
  body.push(I.get(arrLocal));
  if (isSlice) emitSliceLength(body);
  else if (isText) body.push(I.callImport("wasm:js-string.length"));
  else body.push(I.op("array.len"));
  body.push(I.op("i32.ge_s"));
  body.push(I.brIf(1));

  if (indexLocal != null) {
    body.push(I.get(iLocal));
    body.push(I.set(indexLocal));
  }
  body.push(I.get(arrLocal));
  if (isSlice) {
    body.push(I.op("i32.wrap_i64"), I.get(iLocal));
    body.push(I.i32(memViewStride(iterT)), I.op("i32.mul"), I.op("i32.add"));
    emitViewLoad(iterT, body, 0);
  } else if (isText) {
    body.push(I.get(iLocal));
    body.push(I.callImport("wasm:js-string.charCodeAt"));
  } else {
    body.push(I.get(iLocal));
    body.push(I.typed("array.get", ctxx.tools.ensureArrayHeap(element, !!tableGid)));
    unboxTuple(element, ctxx.tools, state);
  }
  setValueLocal(valLocal, element, body);

  emitForBody(stmt, ctxx, state);

  body.push(I.get(iLocal));
  body.push(I.i32(1));
  body.push(I.op("i32.add"));
  body.push(I.set(iLocal));
  body.push(I.br(0));
  body.push(I.end());
  body.push(I.end());
  popLabel(state);
  popLabel(state);

  restoreBinding(env, localIndex, mutableLocals, stmt.name, savedVal);
  if (indexName) restoreBinding(env, localIndex, mutableLocals, indexName, savedIdx);
}
