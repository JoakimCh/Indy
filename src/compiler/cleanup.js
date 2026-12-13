/**
 * Tidies a function's instructions after inlining and unrolling have had
 * their way with it: folds constants, forwards locals that are set once,
 * drops values nobody reads, removes code that cannot run, unwraps blocks
 * nothing branches to, and drops locals nothing uses.
 *
 * Instruction objects can be shared between a function and the copies
 * inlined from it, so every change makes a new object. Anything trapping
 * (division, loads, casts) and every float stays as written.
 */

const MIN_I32 = -2147483648;

const i32 = (v) => v | 0;
const i64 = (v) => BigInt.asIntN(64, v);
const u64 = (v) => BigInt.asUintN(64, v);
const bool = (b) => (b ? 1 : 0);

const BINARY_I32 = {
  "i32.add": (a, b) => i32(a + b),
  "i32.sub": (a, b) => i32(a - b),
  "i32.mul": (a, b) => Math.imul(a, b),
  "i32.and": (a, b) => a & b,
  "i32.or": (a, b) => a | b,
  "i32.xor": (a, b) => a ^ b,
  "i32.shl": (a, b) => a << (b & 31),
  "i32.shr_s": (a, b) => a >> (b & 31),
  "i32.shr_u": (a, b) => i32(a >>> (b & 31)),
  "i32.rotl": (a, b) => i32((a << (b & 31)) | (a >>> ((32 - (b & 31)) & 31))),
  "i32.rotr": (a, b) => i32((a >>> (b & 31)) | (a << ((32 - (b & 31)) & 31))),
  "i32.div_s": (a, b) => (b === 0 || (a === MIN_I32 && b === -1) ? null : i32(Math.trunc(a / b))),
  "i32.rem_s": (a, b) => (b === 0 ? null : b === -1 ? 0 : i32(a % b)),
  "i32.div_u": (a, b) => (b === 0 ? null : i32(Math.trunc((a >>> 0) / (b >>> 0)))),
  "i32.rem_u": (a, b) => (b === 0 ? null : i32((a >>> 0) % (b >>> 0))),
  "i32.eq": (a, b) => bool(a === b),
  "i32.ne": (a, b) => bool(a !== b),
  "i32.lt_s": (a, b) => bool(a < b),
  "i32.le_s": (a, b) => bool(a <= b),
  "i32.gt_s": (a, b) => bool(a > b),
  "i32.ge_s": (a, b) => bool(a >= b),
  "i32.lt_u": (a, b) => bool(a >>> 0 < b >>> 0),
  "i32.le_u": (a, b) => bool(a >>> 0 <= b >>> 0),
  "i32.gt_u": (a, b) => bool(a >>> 0 > b >>> 0),
  "i32.ge_u": (a, b) => bool(a >>> 0 >= b >>> 0),
};

const rot64 = (a, n, left) => {
  const s = u64(n) & 63n;
  const x = u64(a);
  return i64(left ? (x << s) | (x >> ((64n - s) & 63n)) : (x >> s) | (x << ((64n - s) & 63n)));
};
const BINARY_I64 = {
  "i64.add": (a, b) => i64(a + b),
  "i64.sub": (a, b) => i64(a - b),
  "i64.mul": (a, b) => i64(a * b),
  "i64.and": (a, b) => i64(a & b),
  "i64.or": (a, b) => i64(a | b),
  "i64.xor": (a, b) => i64(a ^ b),
  "i64.shl": (a, b) => i64(a << (u64(b) & 63n)),
  "i64.shr_s": (a, b) => i64(a >> (u64(b) & 63n)),
  "i64.shr_u": (a, b) => i64(u64(a) >> (u64(b) & 63n)),
  "i64.rotl": (a, b) => rot64(a, b, true),
  "i64.rotr": (a, b) => rot64(a, b, false),
  "i64.div_u": (a, b) => (b === 0n ? null : i64(u64(a) / u64(b))),
  "i64.rem_u": (a, b) => (b === 0n ? null : i64(u64(a) % u64(b))),
  "i64.div_s": (a, b) => (b === 0n || (a === -(1n << 63n) && b === -1n) ? null : i64(a / b)),
  "i64.rem_s": (a, b) => (b === 0n ? null : i64(a % b)),
};
const COMPARE_I64 = {
  "i64.eq": (a, b) => a === b,
  "i64.ne": (a, b) => a !== b,
  "i64.lt_s": (a, b) => a < b,
  "i64.le_s": (a, b) => a <= b,
  "i64.gt_s": (a, b) => a > b,
  "i64.ge_s": (a, b) => a >= b,
  "i64.lt_u": (a, b) => u64(a) < u64(b),
  "i64.le_u": (a, b) => u64(a) <= u64(b),
  "i64.gt_u": (a, b) => u64(a) > u64(b),
  "i64.ge_u": (a, b) => u64(a) >= u64(b),
};
const popcnt32 = (a) => {
  let n = 0;
  for (let x = a >>> 0; x; x &= x - 1) n++;
  return n;
};
const UNARY_I32 = {
  "i32.eqz": (a) => bool(a === 0),
  "i32.clz": (a) => Math.clz32(a),
  "i32.ctz": (a) => (a === 0 ? 32 : 31 - Math.clz32(a & -a)),
  "i32.popcnt": popcnt32,
};

// x op c that leaves x as it is.
const IDENTITY_I32 = {
  0: ["i32.add", "i32.sub", "i32.or", "i32.xor", "i32.shl", "i32.shr_s", "i32.shr_u", "i32.rotl", "i32.rotr"],
  1: ["i32.mul", "i32.div_s", "i32.div_u"],
  [-1]: ["i32.and"],
};
const IDENTITY_I64 = {
  0: ["i64.add", "i64.sub", "i64.or", "i64.xor", "i64.shl", "i64.shr_s", "i64.shr_u", "i64.rotl", "i64.rotr"],
  1: ["i64.mul", "i64.div_s", "i64.div_u"],
  [-1]: ["i64.and"],
};
const isIdentity = (table, op, value) => table[String(value)]?.includes(op) ?? false;

// What an instruction with no side effect and no trap takes and gives.
const PURE_BINARY = new Set([
  ...Object.keys(BINARY_I32).filter((op) => !/div|rem/.test(op)),
  ...Object.keys(BINARY_I64).filter((op) => !/div|rem/.test(op)),
  ...Object.keys(COMPARE_I64),
  "f64.add", "f64.sub", "f64.mul", "f64.div", "f64.min", "f64.max", "f64.copysign",
  "f64.eq", "f64.ne", "f64.lt", "f64.gt", "f64.le", "f64.ge",
]);
const PURE_UNARY = new Set([
  "i32.eqz", "i32.clz", "i32.ctz", "i32.popcnt", "i64.eqz", "i64.clz", "i64.ctz", "i64.popcnt",
  "i32.wrap_i64", "i64.extend_i32_s", "i64.extend_i32_u", "i64.reinterpret_f64", "f64.reinterpret_i64",
  "f64.convert_i32_s", "f64.convert_i32_u", "f64.convert_i64_s", "f64.convert_i64_u",
  "f64.promote_f32", "f32.demote_f64",
  "f64.abs", "f64.neg", "f64.ceil", "f64.floor", "f64.trunc", "f64.nearest", "f64.sqrt",
]);
const PUSHES = new Set(["i32.const", "i64.const", "f32.const", "f64.const", "local.get", "global.get"]);

function pureEffect(ins) {
  if (PUSHES.has(ins.op)) return { pops: 0, pushes: 1 };
  if (PURE_UNARY.has(ins.op)) return { pops: 1, pushes: 1 };
  if (PURE_BINARY.has(ins.op)) return { pops: 2, pushes: 1 };
  if (ins.op === "select" && (!ins.type || typeof ins.type === "string")) return { pops: 3, pushes: 1 };
  return null;
}

/** A new instruction that keeps the source line of the one it replaces. */
function like(from, ins) {
  if (from.line === undefined) return ins;
  return { ...ins, line: from.line, col: from.col, ...(from.file ? { file: from.file } : {}) };
}

const isConst = (ins, kind) => ins?.op === `${kind}.const`;
const constI32 = (ins) => i32(ins.value);
const constI64 = (ins) => BigInt(ins.value);

/**
 * One pass over straight-line code: folds constants and identities, turns
 * set-then-get into tee, and drops values that are only dropped.
 */
function peephole(body, deadLocals) {
  const out = [];
  let changed = false;
  const replaceTail = (n, ...ins) => {
    out.length -= n;
    out.push(...ins);
    changed = true;
  };
  for (const ins of body) {
    const a = out.at(-2);
    const b = out.at(-1);
    const op = ins.op;
    if (BINARY_I32[op] && isConst(a, "i32") && isConst(b, "i32")) {
      const value = BINARY_I32[op](constI32(a), constI32(b));
      if (value !== null) {
        replaceTail(2, like(ins, { op: "i32.const", value }));
        continue;
      }
    }
    if ((BINARY_I64[op] || COMPARE_I64[op]) && isConst(a, "i64") && isConst(b, "i64")) {
      const value = BINARY_I64[op]
        ? BINARY_I64[op](constI64(a), constI64(b))
        : bool(COMPARE_I64[op](constI64(a), constI64(b)));
      if (value !== null) {
        replaceTail(2, like(ins, BINARY_I64[op] ? { op: "i64.const", value } : { op: "i32.const", value }));
        continue;
      }
    }
    if (UNARY_I32[op] && isConst(b, "i32")) {
      replaceTail(1, like(ins, { op: "i32.const", value: UNARY_I32[op](constI32(b)) }));
      continue;
    }
    if (isConst(b, "i64")) {
      const v = constI64(b);
      const folded = op === "i64.eqz" ? { op: "i32.const", value: bool(v === 0n) }
        : op === "i32.wrap_i64" ? { op: "i32.const", value: Number(BigInt.asIntN(32, v)) }
        : null;
      if (folded) {
        replaceTail(1, like(ins, folded));
        continue;
      }
    }
    if (isConst(b, "i32") && (op === "i64.extend_i32_s" || op === "i64.extend_i32_u")) {
      const v = constI32(b);
      replaceTail(1, like(ins, { op: "i64.const", value: op === "i64.extend_i32_s" ? BigInt(v) : BigInt(v >>> 0) }));
      continue;
    }
    if ((isConst(b, "i32") && isIdentity(IDENTITY_I32, op, constI32(b))) ||
        (isConst(b, "i64") && isIdentity(IDENTITY_I64, op, constI64(b)))) {
      replaceTail(1);
      continue;
    }
    if (op === "br_if" && isConst(b, "i32")) {
      if (constI32(b) !== 0) replaceTail(1, like(ins, { op: "br", depth: ins.depth }));
      else replaceTail(1);
      continue;
    }
    if (op === "select" && isConst(b, "i32") && constI32(b) !== 0) {
      // The first value stays; the second is dropped.
      out.pop();
      changed = true;
      dropInto(out, { op: "drop" });
      continue;
    }
    if (op === "local.get" && b?.op === "local.set" && b.index === ins.index) {
      replaceTail(1, like(b, { op: "local.tee", index: ins.index }));
      continue;
    }
    if (deadLocals.has(ins.index) && (op === "local.set" || op === "local.tee")) {
      changed = true;
      if (op === "local.set") dropInto(out, like(ins, { op: "drop" }));
      continue;
    }
    if (op === "drop") {
      if (b?.op === "local.tee") {
        replaceTail(1, like(b, { op: "local.set", index: b.index }));
        continue;
      }
      if (dropInto(out, ins)) changed = true;
      continue;
    }
    out.push(ins);
  }
  return { body: out, changed };
}

/**
 * Drops the value on top of the stack: removes the code that made it when
 * that code has no effect, or else adds the drop. True if code was removed.
 */
function dropInto(out, drop) {
  let need = 1;
  for (let j = out.length - 1; j >= 0; j--) {
    const effect = pureEffect(out[j]);
    if (!effect) break;
    need += effect.pops - effect.pushes;
    if (need === 0) {
      out.length = j;
      return true;
    }
    if (need < 0) break;
  }
  out.push(drop);
  return false;
}

// Structure: a tree of block, loop and if nodes over the flat instructions.

const OPENS = new Set(["block", "loop", "if"]);
const ENDS_FLOW = new Set(["br", "return", "unreachable"]);

function toTree(body) {
  const root = { head: null, then: [] };
  const stack = [{ node: root, items: root.then }];
  for (const ins of body) {
    const top = stack.at(-1);
    if (OPENS.has(ins.op)) {
      const node = { head: ins, then: [], else: null };
      top.items.push(node);
      stack.push({ node, items: node.then });
    } else if (ins.op === "else") {
      if (stack.length === 1 || top.node.else) return null;
      top.node.else = [];
      top.node.elseIns = ins;
      top.items = top.node.else;
    } else if (ins.op === "end") {
      if (stack.length === 1) return null;
      stack.pop().node.endIns = ins;
    } else if (ins.op === "br_table" || ins.op === "try" || ins.op === "delegate") {
      return null;
    } else {
      top.items.push(ins);
    }
  }
  return stack.length === 1 ? root : null;
}

function flatten(items, out = []) {
  for (const it of items) {
    if (!it.head) {
      out.push(it);
      continue;
    }
    out.push(it.head);
    flatten(it.then, out);
    if (it.else) {
      out.push(it.elseIns ?? { op: "else" });
      flatten(it.else, out);
    }
    out.push(it.endIns ?? { op: "end" });
  }
  return out;
}

const isBranch = (ins) => ins.op === "br" || ins.op === "br_if";

/** Whether code in items branches to the construct `depth` levels out. */
function targets(items, depth) {
  for (const it of items) {
    if (it.head) {
      if (targets(it.then, depth + 1) || (it.else && targets(it.else, depth + 1))) return true;
    } else if (isBranch(it) && it.depth === depth) {
      return true;
    }
  }
  return false;
}

/** The items with the construct `depth` levels out gone: deeper branches move in by one. */
function unwrap(items, depth = 0) {
  return items.map((it) => {
    if (it.head) {
      return { ...it, then: unwrap(it.then, depth + 1), else: it.else && unwrap(it.else, depth + 1) };
    }
    return isBranch(it) && it.depth > depth ? { ...it, depth: it.depth - 1 } : it;
  });
}

/** Cleans one arm of a construct (or the function body, for `owner` null). */
function cleanArm(items, owner) {
  const out = [];
  for (const it of items) {
    if (!it.head) {
      out.push(it);
      if (ENDS_FLOW.has(it.op)) break; // the rest cannot run
      continue;
    }
    const node = { ...it, then: cleanArm(it.then, it), else: it.else && cleanArm(it.else, it) };
    const op = node.head.op;
    const valued = op === "if" && (node.head.result || node.head.blockTypeIdx !== undefined);
    if (op === "block" || op === "loop") {
      if (!targets(node.then, 0)) {
        out.push(...unwrap(node.then));
        continue;
      }
      out.push(node);
      continue;
    }
    // if
    const cond = out.at(-1);
    if (cond && !cond.head && cond.op === "i32.const") {
      const arm = constI32(cond) !== 0 ? node.then : (node.else ?? []);
      if (!targets(arm, 0)) {
        out.pop();
        out.push(...unwrap(arm));
        continue;
      }
      if (!valued) {
        out.pop();
        out.push({ head: like(node.head, { op: "block" }), then: arm, else: null, endIns: node.endIns });
        continue;
      }
    }
    if (!valued) {
      if (node.else && node.else.length === 0) node.else = null;
      if (node.then.length === 0 && node.else) {
        out.push(like(node.head, { op: "i32.eqz" }));
        node.then = node.else;
        node.else = null;
      }
      if (node.then.length === 0 && !node.else) {
        out.push(like(node.head, { op: "drop" }));
        continue;
      }
    }
    out.push(node);
  }
  // A branch to the end of the construct it is already at the end of.
  const last = out.at(-1);
  if (last && !last.head && last.op === "br" && last.depth === 0 && owner?.head?.op !== "loop") out.pop();
  if (!owner && last && !last.head && last.op === "return") out.pop();
  return out;
}

function restructure(body) {
  const tree = toTree(body);
  if (!tree) return null;
  return flatten(cleanArm(tree.then, null));
}

/**
 * After `const c; local.set L`, or `local.get P; local.set L` where nothing
 * writes P (a parameter, say), a read of L further on in the same arm is that
 * constant or that read of P, up to the next write of L. A loop that writes L
 * ends the search before it: its next pass would read the new value.
 */
function forwardLocals(fn) {
  const body = fn.body;
  const isWrite = (ins) => ins.op === "local.set" || ins.op === "local.tee";
  // The locals each loop writes, by the index of its header.
  const loopWrites = new Map();
  const open = [];
  body.forEach((ins, i) => {
    if (OPENS.has(ins.op)) open.push(ins.op === "loop" ? { at: i, writes: new Set() } : null);
    else if (ins.op === "end") {
      const loop = open.pop();
      if (loop) loopWrites.set(loop.at, loop.writes);
    } else if (isWrite(ins)) {
      for (const loop of open) loop?.writes.add(ins.index);
    }
  });
  const written = new Set();
  for (const ins of body) if (isWrite(ins)) written.add(ins.index);
  const replace = new Map(); // index of a local.get -> what it reads instead
  for (let s = 1; s < body.length; s++) {
    const set = body[s];
    if (set.op !== "local.set" || set.index < fn.params.length) continue;
    const source = replace.get(s - 1) ?? body[s - 1];
    const constant = source.op === "i32.const" || source.op === "i64.const";
    // (A copy of a local that is written elsewhere would keep both alive.)
    const copy = source.op === "local.get" && !written.has(source.index);
    if (!constant && !copy) continue;
    const watched = [set.index];
    let depth = 0;
    for (let j = s + 1; j < body.length; j++) {
      const ins = body[j];
      if (ins.op === "loop" && watched.some((l) => loopWrites.get(j).has(l))) break;
      if (OPENS.has(ins.op)) depth++;
      else if (ins.op === "end" || ins.op === "else") {
        if (depth === 0) break;
        // A nested if's else arm saw the set as well as its then arm did.
        if (ins.op === "end") depth--;
      } else if (isWrite(ins) && watched.includes(ins.index)) {
        break;
      } else if (ins.op === "local.get" && ins.index === set.index) {
        replace.set(j, source);
      }
    }
  }
  if (!replace.size) return false;
  fn.body = body.map((ins, i) => {
    const source = replace.get(i);
    return source ? like(ins, stripLine(source)) : ins;
  });
  return true;
}

function stripLine(ins) {
  const { line, col, file, ...rest } = ins;
  return rest;
}

/** Drops locals nothing reads or writes, and renumbers the rest. */
function dropUnusedLocals(fn) {
  const used = new Set();
  for (const ins of fn.body) {
    if (ins.op === "local.get" || ins.op === "local.set" || ins.op === "local.tee") used.add(ins.index);
  }
  const map = [];
  const kept = [];
  fn.allLocals.forEach((loc, i) => {
    if (i < fn.params.length || used.has(i)) {
      map[i] = kept.length;
      kept.push(loc);
    }
  });
  if (kept.length === fn.allLocals.length) return;
  fn.body = fn.body.map((ins) =>
    ins.op === "local.get" || ins.op === "local.set" || ins.op === "local.tee" ? { ...ins, index: map[ins.index] } : ins);
  fn.allLocals = kept;
  fn.locals = kept.slice(fn.params.length);
}

/** Locals nothing reads: their writes can go. */
function deadLocalsOf(fn) {
  const read = new Set();
  for (const ins of fn.body) if (ins.op === "local.get") read.add(ins.index);
  const dead = new Set();
  for (let i = fn.params.length; i < fn.allLocals.length; i++) if (!read.has(i)) dead.add(i);
  return dead;
}

/**
 * Code with no line of its own counts as the line before it (inlined library
 * code, say). Spell that out first, so removing or merging the instruction
 * that carried a line cannot hand its followers to an earlier line.
 */
function pinLines(fn) {
  let mark = null;
  fn.body = fn.body.map((ins) => {
    if (ins.line !== undefined) {
      mark = ins;
      return ins;
    }
    return mark ? like(mark, ins) : ins;
  });
}

/**
 * Locals start at zero, so setting one to zero in the function's own
 * straight-line code, before anything has read or written it, does nothing.
 * Only once inlining is over: a copy of the function inside a loop needs it.
 */
function dropZeroInits(fn) {
  const touched = new Set();
  const out = [];
  let depth = 0;
  for (const ins of fn.body) {
    const prev = out.at(-1);
    if (depth === 0 && ins.op === "local.set" && ins.index >= fn.params.length && !touched.has(ins.index) &&
        prev && (prev.op === "i32.const" || prev.op === "i64.const" || prev.op === "f64.const") &&
        (prev.op === "i64.const" ? BigInt(prev.value) === 0n : Object.is(Number(prev.value), 0))) {
      out.pop();
      touched.add(ins.index);
      continue;
    }
    if (OPENS.has(ins.op)) depth++;
    else if (ins.op === "end") depth--;
    if (ins.op === "local.get" || ins.op === "local.set" || ins.op === "local.tee") touched.add(ins.index);
    out.push(ins);
  }
  fn.body = out;
}

/** `final`: no more inlining will copy this function elsewhere. */
export function cleanupFunction(fn, { final = false } = {}) {
  pinLines(fn);
  for (let round = 0; round < 12; round++) {
    let changed = forwardLocals(fn);
    const peep = peephole(fn.body, deadLocalsOf(fn));
    if (peep.changed) {
      fn.body = peep.body;
      changed = true;
    }
    const shaped = restructure(fn.body);
    if (shaped && shaped.length !== fn.body.length) {
      fn.body = shaped;
      changed = true;
    } else if (shaped) {
      fn.body = shaped;
    }
    if (!changed) break;
  }
  if (final) dropZeroInits(fn);
  dropUnusedLocals(fn);
}
