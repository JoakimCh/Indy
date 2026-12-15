import { asNullable, refNeedsInit, wasmKind } from "./types.js";
import { cleanupFunction } from "./cleanup.js";

const MAX_CALLEE_INSTRUCTIONS = 100;
const MAX_INLINE_GROWTH = 512;
// A function called from one place moves there whole, up to this size.
const MAX_SINGLE_CALLEE_INSTRUCTIONS = 5000;

/** How often each function is called, and which are taken as values. */
function callSites(funcIris) {
  const calls = new Map();
  const taken = new Set();
  for (const fn of funcIris) {
    for (const ins of fn.body) {
      if (ins.op === "call") calls.set(ins.func, (calls.get(ins.func) ?? 0) + 1);
      else if (ins.op === "ref.func") taken.add(ins.func);
    }
  }
  return { calls, taken };
}

/**
 * The locals of a function, other than its parameters, that it may read
 * before it writes them: they rely on the zero (or null) every local starts
 * with. Only a write in the function's own straight-line code, before any
 * block, loop or if, surely comes first.
 */
function readBeforeWrite(fn) {
  const written = new Set();
  const early = new Set();
  let depth = 0;
  for (const ins of fn.body) {
    if (ins.op === "block" || ins.op === "loop" || ins.op === "if") depth++;
    else if (ins.op === "end") depth--;
    else if (ins.index >= fn.params.length && !written.has(ins.index)) {
      if (ins.op === "local.get") early.add(ins.index);
      else if ((ins.op === "local.set" || ins.op === "local.tee") && depth === 0) written.add(ins.index);
    }
  }
  return early;
}

// The zero a number local starts with, set again in an inlined copy.
const ZERO = { i32: 0, i64: 0n, f32: 0, f64: 0 };

/**
 * A copy placed inside a loop runs many times in one call of the caller, so
 * the locals the callee reads before writing must start from zero each
 * time. Null for a reference or vector local: such a callee is not inlined.
 */
function zeroInits(fn, map) {
  const out = [];
  for (const local of readBeforeWrite(fn)) {
    const kind = wasmKind(fn.allLocals[local].type);
    if (!Object.hasOwn(ZERO, kind)) return null;
    out.push({ op: `${kind}.const`, value: ZERO[kind] }, { op: "local.set", index: map[local] });
  }
  return out;
}

function inlineSmallFunctions(funcIris, roots) {
  const growthLeft = funcIris.map((fn) => Math.min(MAX_INLINE_GROWTH, Math.max(100, fn.body.length)));
  for (let pass = 0; pass < 6; pass++) {
    // Read one version of the callees per pass so declaration order doesn't
    // change what gets expanded, and check size after previous expansions.
    const { calls, taken } = callSites(funcIris);
    const candidates = new Map();
    const inlinable = (fn) => fn.body.length > 0 && !fn.opaque && !fn.extraResults?.length && fn.returnType.kind !== "tuple" &&
      !fn.body.some((ins) => ins.op === "call" && ins.func === fn.name) && zeroInits(fn, fn.allLocals.map((_, i) => i)) !== null;
    for (const fn of funcIris) {
      if (inlinable(fn) && fn.body.length <= MAX_CALLEE_INSTRUCTIONS) candidates.set(fn.name, { ...fn, allLocals: fn.allLocals.slice() });
    }
    // The one call of a function nothing else can reach: the function moves
    // there whole, and is dropped. It waits until its own small callees are
    // in it, so they are expanded once, within its own budget.
    for (const fn of funcIris) {
      const single = roots && !roots.has(fn.name) && !taken.has(fn.name) && calls.get(fn.name) === 1 &&
        fn.body.length <= MAX_SINGLE_CALLEE_INSTRUCTIONS && inlinable(fn);
      if (!single || fn.body.some((ins) => ins.op === "call" && candidates.has(ins.func) && !candidates.get(ins.func).single)) continue;
      candidates.set(fn.name, { ...fn, allLocals: fn.allLocals.slice(), single: true });
    }
    let changed = false;
    for (const [index, caller] of funcIris.entries()) {
      if (caller.opaque) continue;
      const next = [];
      // Constructs open at each point, to tell whether a call is in a loop.
      const open = [];
      for (const ins of caller.body) {
        if (ins.op === "block" || ins.op === "loop" || ins.op === "if") open.push(ins.op);
        else if (ins.op === "end") open.pop();
        if (ins.op === "call" && ins.func !== caller.name) {
          const callee = candidates.get(ins.func);
          if (callee) {
            // Each return adds at most one instruction when rewritten.
            const cost = 2 * callee.body.length + callee.params.length + 3;
            // A large body inside a hot loop crowds the loop, and V8 runs it
            // slower than the call (measured on the AES kernel).
            const single = callee.single && (callee.body.length <= MAX_CALLEE_INSTRUCTIONS || !open.includes("loop"));
            if (single || cost <= growthLeft[index]) {
              const expanded = expandInline(caller, callee);
              if (!single) growthLeft[index] -= expanded.length - 1;
              next.push(...expanded);
              changed = true;
              continue;
            }
          }
        }
        next.push(ins);
      }
      caller.body = next;
      caller.locals = caller.allLocals.slice(caller.params.length);
    }
    if (!changed) break;
  }
}

function expandInline(caller, callee) {
  // A local holding a non-null reference (a struct or array) must be set
  // before Wasm lets it be read, which the checker cannot see through the
  // copy. The copy's locals are nullable instead, and each read is cast back.
  const map = [];
  const nonNull = new Set();
  const alloc = (type) => {
    const index = caller.allLocals.length;
    if (refNeedsInit(type)) nonNull.add(index);
    caller.allLocals.push({ name: `$inl${index}`, type: refNeedsInit(type) ? asNullable(type) : type, mutable: true });
    return index;
  };
  for (const loc of callee.allLocals) map.push(alloc(loc.type));
  const retLocal = callee.returnType.kind === "void" ? null : alloc(callee.returnType);
  const seq = [];
  for (let i = callee.params.length - 1; i >= 0; i--) {
    seq.push({ op: "local.set", index: map[i] });
  }
  seq.push(...zeroInits(callee, map));
  seq.push({ op: "block" });
  let depth = 1;
  for (const ins of callee.body) {
    if (ins.op === "block" || ins.op === "loop" || ins.op === "if") {
      depth++;
      seq.push(ins);
      continue;
    }
    if (ins.op === "end") {
      depth--;
      seq.push(ins);
      continue;
    }
    if (ins.op === "return") {
      if (retLocal != null) seq.push({ op: "local.set", index: retLocal });
      seq.push({ op: "br", depth: depth - 1 });
      continue;
    }
    if (ins.op === "local.get" || ins.op === "local.set" || ins.op === "local.tee") {
      seq.push({ ...ins, index: map[ins.index] });
      if (ins.op !== "local.set" && nonNull.has(map[ins.index])) seq.push({ op: "ref.as_non_null" });
      continue;
    }
    seq.push(ins);
  }
  // A body may also end with its value on the stack, not in a return.
  // (After a return the code is unreachable, where this set is still valid.)
  if (retLocal != null) seq.push({ op: "local.set", index: retLocal });
  seq.push({ op: "end" });
  if (retLocal != null) {
    seq.push({ op: "local.get", index: retLocal });
    if (nonNull.has(retLocal)) seq.push({ op: "ref.as_non_null" });
  }
  return seq;
}

function mulByConst(kind, k, scratch) {
  const bits = kind === "i64" ? 64 : 32;
  const add = `${kind}.add`;
  const sub = `${kind}.sub`;
  const shl = `${kind}.shl`;
  const con = (n) => ({ op: `${kind}.const`, value: kind === "i64" ? BigInt(n) : n | 0 });
  if (k === 0n) return [{ op: "drop" }, con(0)];
  if (k === 1n) return [];
  if (k > 1n && (k & (k - 1n)) === 0n) {
    let sh = 0;
    let v = k;
    while (v > 1n) {
      v >>= 1n;
      sh++;
    }
    if (sh >= bits) return null;
    return [con(sh), { op: shl }];
  }
  for (let sh = 1; sh < bits; sh++) {
    const p = 1n << BigInt(sh);
    if (p + 1n === k) {
      return [
        { op: "local.tee", index: scratch() },
        con(sh),
        { op: shl },
        { op: "local.get", index: scratch() },
        { op: add },
      ];
    }
    if (p - 1n === k && sh > 1) {
      return [
        { op: "local.tee", index: scratch() },
        con(sh),
        { op: shl },
        { op: "local.get", index: scratch() },
        { op: sub },
      ];
    }
  }
  return null;
}

function strengthReduce(fn) {
  const scratches = {};
  const scratchIdx = (kind) => {
    if (scratches[kind] == null) {
      scratches[kind] = fn.allLocals.length;
      fn.allLocals.push({ name: `$mul_${kind}`, type: { kind }, mutable: true });
      fn.locals = fn.allLocals.slice(fn.params.length);
    }
    return scratches[kind];
  };
  const out = [];
  const body = fn.body;
  for (let i = 0; i < body.length; i++) {
    const a = body[i];
    const b = body[i + 1];
    if (a?.op === "i32.const" && b?.op === "i32.mul") {
      const repl = mulByConst("i32", BigInt(a.value | 0), () => scratchIdx("i32"));
      if (repl) {
        out.push(...repl);
        i++;
        continue;
      }
    }
    if (a?.op === "i64.const" && b?.op === "i64.mul") {
      const repl = mulByConst("i64", BigInt(a.value), () => scratchIdx("i64"));
      if (repl) {
        out.push(...repl);
        i++;
        continue;
      }
    }
    out.push(a);
  }
  fn.body = out;
}

/**
 * Structs that never leave the function become locals, one per field.
 * A local qualifies when every value put in it is a struct.new made right
 * there (or a copy of another such local), and every read of it is followed
 * by a struct.get (or is such a copy). Option and Result values that a small
 * function returns and its caller matches on then cost no allocation.
 */
const SIMPLE_PUSH = new Set(["i32.const", "i64.const", "f32.const", "f64.const", "local.get", "ref.null"]);

/**
 * An inlined call binds its parameters last first: local.get a, [ref.as_non_null],
 * then the other arguments, local.set pN ... local.set p1, local.set self. When
 * those other arguments are constants or local reads, read a after them, so
 * the copy of a into self is adjacent and scalarReplace can see it. Nothing
 * with an effect moves.
 */
function untangleArguments(body, candidates) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const ins = body[i];
    if (ins.op === "local.get" && candidates.has(ins.index)) {
      let j = i + 1;
      const nonNull = body[j]?.op === "ref.as_non_null";
      if (nonNull) j++;
      let n = 0;
      while (SIMPLE_PUSH.has(body[j + n]?.op)) n++;
      const sets = body.slice(j + n, j + 2 * n + 1);
      const targets = sets.map((x) => x.index);
      if (n > 0 && sets.length === n + 1 && sets.every((x) => x.op === "local.set") &&
          new Set(targets).size === targets.length && !targets.slice(0, n).includes(ins.index) &&
          body.slice(j, j + n).every((x) => x.op !== "local.get" || !targets.includes(x.index))) {
        out.push(...body.slice(j, j + 2 * n), ins);
        if (nonNull) out.push({ op: "ref.as_non_null" });
        out.push(sets[n]);
        i = j + 2 * n;
        continue;
      }
    }
    out.push(ins);
  }
  return out;
}

function scalarReplace(fn, heapTypes) {
  const isStructLocal = (t) => t && (t.kind === "struct" || (t.kind === "nullable" && t.inner?.kind === "struct"));
  const candidates = new Set(fn.allLocals.map((loc, i) => (i >= fn.params.length && isStructLocal(loc.type) ? i : -1)).filter((i) => i >= 0));
  if (!candidates.size) return;
  fn.body = untangleArguments(fn.body, candidates);
  const body = fn.body;
  const info = new Map(); // local -> { typeIdx, bad, copies: Set }
  const isStruct = (t) => t && (t.kind === "struct" || (t.kind === "nullable" && t.inner?.kind === "struct"));
  fn.allLocals.forEach((loc, i) => {
    if (i >= fn.params.length && isStruct(loc.type)) info.set(i, { typeIdx: null, bad: false, copies: new Set() });
  });
  if (!info.size) return;
  const note = (local, typeIdx) => {
    const r = info.get(local);
    if (!r) return;
    if (r.typeIdx !== null && r.typeIdx !== typeIdx) r.bad = true;
    r.typeIdx = typeIdx;
  };
  const bad = (local) => {
    if (info.has(local)) info.get(local).bad = true;
  };
  // What reads the value of local.get at i: the index after any ref.as_non_null.
  const reader = (i) => (body[i + 1]?.op === "ref.as_non_null" ? i + 2 : i + 1);
  for (let i = 0; i < body.length; i++) {
    const ins = body[i];
    if (ins.op === "local.tee") bad(ins.index);
    if (ins.op === "local.set" && info.has(ins.index)) {
      const prev = body[i - 1];
      if (prev?.op === "struct.new") note(ins.index, prev.typeIdx);
      else if (prev?.op === "unreachable") continue;
      else {
        // A copy: local.get m [ref.as_non_null] local.set here.
        const at = prev?.op === "ref.as_non_null" ? i - 2 : i - 1;
        const from = body[at];
        if (from?.op !== "local.get" || !info.has(from.index) || reader(at) !== i) bad(ins.index);
      }
    }
    if (ins.op === "local.get" && info.has(ins.index)) {
      const next = body[reader(i)];
      if (next?.op === "struct.get") note(ins.index, next.typeIdx);
      else if (next?.op === "local.set" && info.has(next.index)) {
        info.get(ins.index).copies.add(next.index);
        info.get(next.index).copies.add(ins.index);
      } else bad(ins.index);
    }
  }
  // A copy joins two locals: both qualify, with one struct type, or neither.
  for (let changed = true; changed; ) {
    changed = false;
    for (const r of info.values()) {
      for (const other of r.copies) {
        const o = info.get(other);
        if (r.typeIdx === null && o.typeIdx !== null) { r.typeIdx = o.typeIdx; changed = true; }
        if ((o.bad || (o.typeIdx !== null && o.typeIdx !== r.typeIdx)) && !r.bad) { r.bad = true; changed = true; }
      }
    }
  }
  const fields = new Map();
  for (const [local, r] of info) {
    if (r.bad || r.typeIdx === null) continue;
    const heap = heapTypes[r.typeIdx];
    if (heap?.kind !== "struct" || heapTypes.some((h) => h?.supertype === r.typeIdx)) continue;
    fields.set(local, heap.fields.map((f, k) => {
      const index = fn.allLocals.length;
      fn.allLocals.push({ name: `${fn.allLocals[local].name}.${f.name ?? k}`, type: refNeedsInit(f.type) ? asNullable(f.type) : f.type, mutable: true });
      return { index, nonNull: refNeedsInit(f.type) };
    }));
  }
  if (!fields.size) return;
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const ins = body[i];
    const next = body[i + 1];
    if (ins.op === "struct.new" && next?.op === "local.set" && fields.has(next.index)) {
      for (const f of [...fields.get(next.index)].reverse()) out.push({ op: "local.set", index: f.index });
      i++;
      continue;
    }
    if (ins.op === "local.set" && fields.has(ins.index)) continue; // after unreachable
    if (ins.op === "local.get" && fields.has(ins.index)) {
      const at = reader(i);
      const user = body[at];
      if (user.op === "struct.get") {
        const f = fields.get(ins.index)[user.fieldIdx];
        out.push({ op: "local.get", index: f.index });
        if (f.nonNull) out.push({ op: "ref.as_non_null" });
      } else {
        const to = fields.get(user.index);
        fields.get(ins.index).forEach((f, k) => out.push({ op: "local.get", index: f.index }, { op: "local.set", index: to[k].index }));
      }
      i = at;
      continue;
    }
    out.push(ins);
  }
  fn.body = out;
  fn.locals = fn.allLocals.slice(fn.params.length);
}

/** The functions the roots (exports) can reach through calls and references. */
function reachable(functions, roots) {
  const byName = new Map(functions.map((fn) => [fn.name, fn]));
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name) || !byName.has(name)) return;
    seen.add(name);
    for (const ins of byName.get(name).body) {
      if (ins.op === "call" || ins.op === "ref.func") visit(ins.func);
    }
  };
  for (const name of roots) visit(name);
  return functions.filter((fn) => seen.has(fn.name));
}

/**
 * Optimizes the functions and returns those still needed. `roots` names the
 * functions the module exports; without it, every function stays.
 */
export function optimizeFunctions(functions, heapTypes = null, roots = null, valTypeOf = null) {
  // Locals that may share a slot: those of one Wasm number type.
  const slotType = valTypeOf && ((t) => {
    try {
      const v = valTypeOf(t);
      return typeof v === "string" && ["i32", "i64", "f32", "f64", "v128"].includes(v) ? v : null;
    } catch {
      return null;
    }
  });
  // Cleaned first, so a callee is measured at its real size.
  // An opaque helper (one with a try_table) is left exactly as written.
  for (const fn of functions) if (!fn.opaque) cleanupFunction(fn);
  inlineSmallFunctions(functions, roots);
  // A function inlined into every caller is gone: the rest of the work is
  // only for those still called. (Cleanup can drop calls, never add one.)
  const live = roots ? reachable(functions, roots) : functions;
  const open = live.filter((fn) => !fn.opaque);
  if (heapTypes) for (const fn of open) scalarReplace(fn, heapTypes);
  for (const fn of open) strengthReduce(fn);
  for (const fn of open) cleanupFunction(fn, { final: true, slotType });
  return roots ? reachable(live, roots) : live;
}
