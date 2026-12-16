import { asNullable, isRefType, refNeedsInit, wasmKind } from "./types.js";
import { cleanupFunction } from "./cleanup.js";
import { Ins, OP } from "./ins.js";

const CALL = OP["call"];
const REF_FUNC = OP["ref.func"];
const LOCAL_GET = OP["local.get"];
const LOCAL_SET = OP["local.set"];
const LOCAL_TEE = OP["local.tee"];
const BLOCK = OP["block"];
const LOOP = OP["loop"];
const IF = OP["if"];
const END = OP["end"];
const BR = OP["br"];
const RETURN = OP["return"];
const DROP = OP["drop"];
const STRUCT_NEW = OP["struct.new"];
const STRUCT_GET = OP["struct.get"];
const REF_AS_NON_NULL = OP["ref.as_non_null"];
const UNREACHABLE = OP["unreachable"];
const I32_CONST = OP["i32.const"];
const I64_CONST = OP["i64.const"];
const I32_MUL = OP["i32.mul"];
const I64_MUL = OP["i64.mul"];

const opens = (op) => op === BLOCK || op === LOOP || op === IF;
const isLocal = (op) => op === LOCAL_GET || op === LOCAL_SET || op === LOCAL_TEE;
const nonNull = () => new Ins(REF_AS_NON_NULL);

const MAX_CALLEE_INSTRUCTIONS = 100;
/** The limits of an optimized build that favors small code (optimize: "size"). */
export const SMALL = {
  // A callee this small (instructions and parameters) costs no more than its call.
  calleeInstructions: 4,
  // What a function costs beyond its body: its type, its entry in the
  // function and code sections, and its local declarations.
  functionOverhead: 6,
  // A callee up to this many instructions is still expanded in a loop, where
  // the call would cost more time than the copy costs bytes.
  loopCalleeInstructions: 12,
  unrollBudget: 0,
  // Syntax nodes of a function with mut parameters copied into its caller,
  // outside and inside a loop.
  mutExpandNodes: 40,
  loopMutExpandNodes: 100,
  lambdaExpandNodes: 300,
};
const MAX_INLINE_GROWTH = 512;
// A callee this small, with no loop, is always copied in: the copy costs
// about what the call does, and the caller's budget, spent in order, may be
// gone on cold code (error paths) before it reaches a hot loop.
const TINY_CALLEE_INSTRUCTIONS = 12;
// A function called from one place moves there whole, up to this size.
const MAX_SINGLE_CALLEE_INSTRUCTIONS = 5000;

/** How often each function is called, and which are taken as values. */
function callSites(funcIris) {
  const calls = new Map();
  const taken = new Set();
  for (const fn of funcIris) {
    for (const ins of fn.body) {
      if (ins.op === CALL) calls.set(ins.x, (calls.get(ins.x) ?? 0) + 1);
      else if (ins.op === REF_FUNC) taken.add(ins.x);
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
    if (opens(ins.op)) depth++;
    else if (ins.op === END) depth--;
    else if (isLocal(ins.op) && ins.a >= fn.params.length && !written.has(ins.a)) {
      if (ins.op === LOCAL_GET) early.add(ins.a);
      else if (depth === 0) written.add(ins.a);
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
    out.push(new Ins(OP[`${kind}.const`], 0, 0, ZERO[kind]), new Ins(LOCAL_SET, map[local]));
  }
  return out;
}

function inlineSmallFunctions(funcIris, roots, small = false) {
  const growthLeft = funcIris.map((fn) => Math.min(MAX_INLINE_GROWTH, Math.max(100, fn.body.length)));
  for (let pass = 0; pass < 6; pass++) {
    // Read one version of the callees per pass so declaration order doesn't
    // change what gets expanded, and check size after previous expansions.
    const { calls, taken } = callSites(funcIris);
    const candidates = new Map();
    const inlinable = (fn) => fn.body.length > 0 && !fn.opaque && !fn.extraResults?.length && fn.returnType.kind !== "tuple" &&
      !fn.body.some((ins) => ins.op === CALL && ins.x === fn.name) && zeroInits(fn, fn.allLocals.map((_, i) => i)) !== null;
    // A build that favors small code expands a callee no bigger than a call,
    // or one that every call can take, so that it is dropped, when the copies
    // cost less than the function did.
    const smallEnough = (fn) => {
      const size = fn.body.length + fn.params.length;
      if (size <= SMALL.calleeInstructions) return true;
      const count = calls.get(fn.name) ?? 0;
      return roots && !roots.has(fn.name) && !taken.has(fn.name) && count * size <= fn.body.length + SMALL.functionOverhead + count;
    };
    for (const fn of funcIris) {
      if (!inlinable(fn)) continue;
      if (!small) {
        if (fn.body.length <= MAX_CALLEE_INSTRUCTIONS) candidates.set(fn.name, { ...fn, allLocals: fn.allLocals.slice() });
      } else if (smallEnough(fn)) {
        candidates.set(fn.name, { ...fn, allLocals: fn.allLocals.slice() });
      } else if (fn.body.length <= SMALL.loopCalleeInstructions) {
        candidates.set(fn.name, { ...fn, allLocals: fn.allLocals.slice(), loopOnly: true });
      }
    }
    // The one call of a function nothing else can reach: the function moves
    // there whole, and is dropped. It waits until its own small callees are
    // in it, so they are expanded once, within its own budget.
    for (const fn of funcIris) {
      const single = roots && !roots.has(fn.name) && !taken.has(fn.name) && calls.get(fn.name) === 1 &&
        fn.body.length <= MAX_SINGLE_CALLEE_INSTRUCTIONS && inlinable(fn);
      if (!single || fn.body.some((ins) => ins.op === CALL && candidates.has(ins.x) && !candidates.get(ins.x).single)) continue;
      candidates.set(fn.name, { ...fn, allLocals: fn.allLocals.slice(), single: true });
    }
    let changed = false;
    for (const [index, caller] of funcIris.entries()) {
      if (caller.opaque) continue;
      const next = [];
      // Constructs open at each point, to tell whether a call is in a loop.
      const open = [];
      for (const ins of caller.body) {
        if (opens(ins.op)) open.push(ins.op);
        else if (ins.op === END) open.pop();
        if (ins.op === CALL && ins.x !== caller.name) {
          const callee = candidates.get(ins.x);
          if (callee) {
            // Each return adds at most one instruction when rewritten.
            const cost = 2 * callee.body.length + callee.params.length + 3;
            // A large body inside a hot loop crowds the loop, and V8 runs it
            // slower than the call (measured on the AES kernel).
            const single = callee.single && (callee.body.length <= MAX_CALLEE_INSTRUCTIONS || !open.includes(LOOP));
            // A build that favors small code expands a callee that makes the
            // module smaller, and a small one in a loop.
            const tiny = callee.body.length <= TINY_CALLEE_INSTRUCTIONS && !callee.body.some((x) => x.op === LOOP);
            const fits = small ? !callee.loopOnly || open.includes(LOOP) : tiny || cost <= growthLeft[index];
            if (single || fits) {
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
  const notNull = new Set();
  const alloc = (type) => {
    const index = caller.allLocals.length;
    if (refNeedsInit(type)) notNull.add(index);
    caller.allLocals.push({ name: `$inl${index}`, type: refNeedsInit(type) ? asNullable(type) : type, mutable: true });
    return index;
  };
  for (const loc of callee.allLocals) map.push(alloc(loc.type));
  const retLocal = callee.returnType.kind === "void" ? null : alloc(callee.returnType);
  const seq = [];
  for (let i = callee.params.length - 1; i >= 0; i--) {
    seq.push(new Ins(LOCAL_SET, map[i]));
  }
  seq.push(...zeroInits(callee, map));
  seq.push(new Ins(BLOCK));
  let depth = 1;
  for (const ins of callee.body) {
    if (opens(ins.op)) {
      depth++;
      seq.push(ins);
      continue;
    }
    if (ins.op === END) {
      depth--;
      seq.push(ins);
      continue;
    }
    if (ins.op === RETURN) {
      if (retLocal != null) seq.push(new Ins(LOCAL_SET, retLocal));
      seq.push(new Ins(BR, depth - 1));
      continue;
    }
    if (isLocal(ins.op)) {
      seq.push(ins.withA(map[ins.a]));
      if (ins.op !== LOCAL_SET && notNull.has(map[ins.a])) seq.push(nonNull());
      continue;
    }
    seq.push(ins);
  }
  // A body may also end with its value on the stack, not in a return.
  // (After a return the code is unreachable, where this set is still valid.)
  if (retLocal != null) seq.push(new Ins(LOCAL_SET, retLocal));
  seq.push(new Ins(END));
  if (retLocal != null) {
    seq.push(new Ins(LOCAL_GET, retLocal));
    if (notNull.has(retLocal)) seq.push(nonNull());
  }
  return seq;
}

function mulByConst(kind, k, scratch) {
  const bits = kind === "i64" ? 64 : 32;
  const add = () => new Ins(OP[`${kind}.add`]);
  const sub = () => new Ins(OP[`${kind}.sub`]);
  const shl = () => new Ins(OP[`${kind}.shl`]);
  const con = (n) => new Ins(OP[`${kind}.const`], 0, 0, kind === "i64" ? BigInt(n) : n | 0);
  if (k === 0n) return [new Ins(DROP), con(0)];
  if (k === 1n) return [];
  if (k > 1n && (k & (k - 1n)) === 0n) {
    let sh = 0;
    let v = k;
    while (v > 1n) {
      v >>= 1n;
      sh++;
    }
    if (sh >= bits) return null;
    return [con(sh), shl()];
  }
  for (let sh = 1; sh < bits; sh++) {
    const p = 1n << BigInt(sh);
    if (p + 1n === k) {
      return [new Ins(LOCAL_TEE, scratch()), con(sh), shl(), new Ins(LOCAL_GET, scratch()), add()];
    }
    if (p - 1n === k && sh > 1) {
      return [new Ins(LOCAL_TEE, scratch()), con(sh), shl(), new Ins(LOCAL_GET, scratch()), sub()];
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
    if (a?.op === I32_CONST && b?.op === I32_MUL) {
      const repl = mulByConst("i32", BigInt(a.x | 0), () => scratchIdx("i32"));
      if (repl) {
        out.push(...repl);
        i++;
        continue;
      }
    }
    if (a?.op === I64_CONST && b?.op === I64_MUL) {
      const repl = mulByConst("i64", BigInt(a.x), () => scratchIdx("i64"));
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
const SIMPLE_PUSH = new Set(["i32.const", "i64.const", "f32.const", "f64.const", "local.get", "ref.null"].map((name) => OP[name]));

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
    if (ins.op === LOCAL_GET && candidates.has(ins.a)) {
      let j = i + 1;
      const castBack = body[j]?.op === REF_AS_NON_NULL;
      if (castBack) j++;
      let n = 0;
      while (SIMPLE_PUSH.has(body[j + n]?.op)) n++;
      const sets = body.slice(j + n, j + 2 * n + 1);
      const targets = sets.map((x) => (x.op === LOCAL_SET ? x.a : undefined));
      if (n > 0 && sets.length === n + 1 && sets.every((x) => x.op === LOCAL_SET) &&
          new Set(targets).size === targets.length && !targets.slice(0, n).includes(ins.a) &&
          body.slice(j, j + n).every((x) => x.op !== LOCAL_GET || !targets.includes(x.a))) {
        out.push(...body.slice(j, j + 2 * n), ins);
        if (castBack) out.push(nonNull());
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
  const reader = (i) => (body[i + 1]?.op === REF_AS_NON_NULL ? i + 2 : i + 1);
  for (let i = 0; i < body.length; i++) {
    const ins = body[i];
    if (ins.op === LOCAL_TEE && info.has(ins.a)) {
      // A new struct or a copy, kept and read at once: struct.new (or
      // local.get m [ref.as_non_null]), local.tee, struct.get.
      const next = body[reader(i)];
      const prev = body[i - 1];
      const at = prev?.op === REF_AS_NON_NULL ? i - 2 : i - 1;
      if (next?.op !== STRUCT_GET) bad(ins.a);
      else if (prev?.op === STRUCT_NEW) {
        note(ins.a, prev.a);
        note(ins.a, next.a);
      } else if (body[at]?.op === LOCAL_GET && info.has(body[at].a) && reader(at) === i) note(ins.a, next.a);
      else bad(ins.a);
    }
    if (ins.op === LOCAL_SET && info.has(ins.a)) {
      const prev = body[i - 1];
      if (prev?.op === STRUCT_NEW) note(ins.a, prev.a);
      else if (prev?.op === UNREACHABLE) continue;
      else {
        // A copy: local.get m [ref.as_non_null] local.set here.
        const at = prev?.op === REF_AS_NON_NULL ? i - 2 : i - 1;
        const from = body[at];
        if (from?.op !== LOCAL_GET || !info.has(from.a) || reader(at) !== i) bad(ins.a);
      }
    }
    if (ins.op === LOCAL_GET && info.has(ins.a)) {
      const next = body[reader(i)];
      if (next?.op === STRUCT_GET) note(ins.a, next.a);
      else if ((next?.op === LOCAL_SET || next?.op === LOCAL_TEE) && info.has(next.a)) {
        info.get(ins.a).copies.add(next.a);
        info.get(next.a).copies.add(ins.a);
      } else bad(ins.a);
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
    if (ins.op === STRUCT_NEW && next?.op === LOCAL_SET && fields.has(next.a)) {
      for (const f of [...fields.get(next.a)].reverse()) out.push(new Ins(LOCAL_SET, f.index));
      i++;
      continue;
    }
    if (ins.op === STRUCT_NEW && next?.op === LOCAL_TEE && fields.has(next.a)) {
      const all = fields.get(next.a);
      for (const f of [...all].reverse()) out.push(new Ins(LOCAL_SET, f.index));
      const at = reader(i + 1);
      const f = all[body[at].b];
      out.push(new Ins(LOCAL_GET, f.index));
      if (f.nonNull) out.push(nonNull());
      i = at;
      continue;
    }
    if (ins.op === LOCAL_SET && fields.has(ins.a)) continue; // after unreachable
    if (ins.op === LOCAL_GET && fields.has(ins.a)) {
      const at = reader(i);
      const user = body[at];
      if (user.op === STRUCT_GET) {
        const f = fields.get(ins.a)[user.b];
        out.push(new Ins(LOCAL_GET, f.index));
        if (f.nonNull) out.push(nonNull());
      } else {
        const to = fields.get(user.a);
        fields.get(ins.a).forEach((f, k) => out.push(new Ins(LOCAL_GET, f.index), new Ins(LOCAL_SET, to[k].index)));
        if (user.op === LOCAL_TEE) {
          // ... and the struct.get after the tee reads the copy.
          const read = reader(at);
          const f = to[body[read].b];
          out.push(new Ins(LOCAL_GET, f.index));
          if (f.nonNull) out.push(nonNull());
          i = read;
          continue;
        }
      }
      i = at;
      continue;
    }
    out.push(ins);
  }
  fn.body = out;
  fn.locals = fn.allLocals.slice(fn.params.length);
}

const BR_IF = OP["br_if"];
const BR_TABLE = OP["br_table"];

/**
 * A function that returns a small struct of numbers it has just made, as an
 * i32? (an Option[i32]: a tag and a value) mostly is, returns the numbers
 * instead, as results of their own, and each call makes the struct. Where
 * the caller only reads the fields, scalar replacement then keeps them in
 * locals and nothing is allocated; a call that returns straight out of
 * another such function passes the numbers on as they are. Only functions
 * called by name: not exported, not used as values.
 */
function returnFields(functions, heapTypes, roots) {
  const taken = new Set();
  for (const fn of functions) for (const ins of fn.body) if (ins.op === REF_FUNC) taken.add(ins.x);
  const numbers = (t) => !isRefType(t) && t.kind !== "tuple";
  // name -> the struct type index it returns, while it may still qualify.
  const struct = new Map();
  for (const fn of functions) {
    const t = fn.returnType;
    if (t.kind !== "struct" || fn.opaque || fn.extraResults?.length || roots?.has(fn.name) || taken.has(fn.name)) continue;
    const idx = heapTypes.findIndex((h) => h?.kind === "struct" && h.name === t.name);
    const heap = heapTypes[idx];
    if (idx < 0 || heap.fields.length > 4 || !heap.fields.every((f) => numbers(f.type) && !f.mutable)) continue;
    struct.set(fn.name, idx);
  }
  // Where the value leaves: what comes just before each return, and the end,
  // past any ref.as_non_null.
  const source = (body, i) => {
    while (body[i]?.op === REF_AS_NON_NULL) i--;
    return i;
  };
  // Each exit: the instruction before a return, or the last one, and its source.
  const exitsOf = (body) => [...body.flatMap((ins, i) => (ins.op === RETURN ? [i - 1] : [])), body.length - 1].map((e) => ({ e, s: source(body, e) }));
  const made = (body, i, idx) => {
    const ins = body[source(body, i)];
    return ins?.op === STRUCT_NEW ? ins.a === idx : ins?.op === CALL && struct.get(ins.x) === idx;
  };
  // A local that holds only structs made for it, and is read only where the
  // value leaves: it can give the numbers there, and then go.
  const madeLocal = (fn, local, idx, sources) => {
    if (local < fn.params.length) return false;
    return fn.body.every((ins, i) => {
      if (ins.a !== local || !isLocal(ins.op)) return true;
      if (ins.op === LOCAL_SET) return made(fn.body, i - 1, idx);
      return ins.op === LOCAL_GET && sources.has(i);
    });
  };
  const qualifies = (fn) => {
    const idx = struct.get(fn.name);
    const { body } = fn;
    let depth = 0;
    for (let i = 0; i < body.length; i++) {
      const { op } = body[i];
      if (opens(op)) depth++;
      else if (op === END) depth--;
      // A branch out of the whole function carries the value too.
      else if ((op === BR || op === BR_IF) && body[i].a >= depth) return false;
      else if (op === BR_TABLE && body[i].x.some((d) => d >= depth)) return false;
    }
    const exits = exitsOf(body);
    const sources = new Set(exits.map((x) => x.s));
    return exits.every(({ s }) => {
      const ins = body[s];
      if (!ins || ins.op === UNREACHABLE || ins.op === RETURN || made(body, s, idx)) return !!ins;
      return ins.op === LOCAL_GET && madeLocal(fn, ins.a, idx, sources);
    });
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const fn of functions) {
      if (struct.has(fn.name) && !qualifies(fn)) {
        struct.delete(fn.name);
        changed = true;
      }
    }
  }
  const changed = [];
  if (!struct.size) return changed;
  for (const fn of functions) {
    const own = struct.get(fn.name);
    const { body } = fn;
    // Where the value leaves, its struct.new goes and a call's numbers stay as they are.
    // A local read there gives its fields, which scalar replacement then keeps in locals.
    const leaving = new Set();
    const drop = new Set();
    const unpack = new Set();
    if (own !== undefined) {
      for (const { e, s } of exitsOf(body)) {
        leaving.add(s);
        for (let k = s + 1; k <= e; k++) drop.add(k);
        if (body[s]?.op === STRUCT_NEW) drop.add(s);
        if (body[s]?.op === LOCAL_GET) unpack.add(s);
      }
    }
    if (own === undefined && !body.some((ins) => ins.op === CALL && struct.has(ins.x))) continue;
    // New arrays: inlining shares instructions between functions.
    const out = [];
    body.forEach((ins, i) => {
      if (drop.has(i)) return;
      if (unpack.has(i)) {
        heapTypes[own].fields.forEach((_, k) => out.push(new Ins(LOCAL_GET, ins.a, 0, null, ins.pos), new Ins(STRUCT_GET, own, k, null, ins.pos)));
        return;
      }
      out.push(ins);
      if (ins.op === CALL && struct.has(ins.x) && !leaving.has(i)) out.push(new Ins(STRUCT_NEW, struct.get(ins.x), 0, null, ins.pos));
    });
    fn.body = out;
    changed.push(fn);
  }
  for (const fn of functions) {
    if (!struct.has(fn.name)) continue;
    fn.returnType = { kind: "tuple", elements: heapTypes[struct.get(fn.name)].fields.map((f) => f.type) };
  }
  return changed;
}

/** The functions the roots (exports) can reach through calls and references. */
function reachable(functions, roots) {
  const byName = new Map(functions.map((fn) => [fn.name, fn]));
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name) || !byName.has(name)) return;
    seen.add(name);
    for (const ins of byName.get(name).body) {
      if (ins.op === CALL || ins.op === REF_FUNC) visit(ins.x);
    }
  };
  for (const name of roots) visit(name);
  return functions.filter((fn) => seen.has(fn.name));
}

/**
 * Optimizes the functions and returns those still needed. `roots` names the
 * functions the module exports; without it, every function stays.
 */
export function optimizeFunctions(functions, heapTypes = null, roots = null, valTypeOf = null, { small = false } = {}) {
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
  inlineSmallFunctions(functions, roots, small);
  // A function inlined into every caller is gone: the rest of the work is
  // only for those still called. (Cleanup can drop calls, never add one.)
  const live = roots ? reachable(functions, roots) : functions;
  const open = live.filter((fn) => !fn.opaque);
  if (heapTypes) for (const fn of open) scalarReplace(fn, heapTypes);
  for (const fn of open) strengthReduce(fn);
  for (const fn of open) cleanupFunction(fn, { final: true, slotType });
  // Once cleanup has put each returned struct.new right before its return.
  if (heapTypes) {
    for (const fn of returnFields(live, heapTypes, roots)) {
      if (fn.opaque) continue;
      scalarReplace(fn, heapTypes);
      cleanupFunction(fn, { final: true, slotType });
    }
  }
  return roots ? reachable(live, roots) : live;
}
