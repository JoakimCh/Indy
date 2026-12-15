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
// Each op's identity value, for a quick look-up.
const identities = (table, convert) => new Map(Object.entries(table).flatMap(([value, ops]) => ops.map((op) => [op, convert(value)])));
const IDENTITY_OF_I32 = identities(IDENTITY_I32, Number);
const IDENTITY_OF_I64 = identities(IDENTITY_I64, BigInt);

// What an instruction with no side effect and no trap takes and gives.
const PURE_BINARY = new Set([
  ...Object.keys(BINARY_I32).filter((op) => !/div|rem/.test(op)),
  ...Object.keys(BINARY_I64).filter((op) => !/div|rem/.test(op)),
  ...Object.keys(COMPARE_I64),
  "f64.add", "f64.sub", "f64.mul", "f64.div", "f64.min", "f64.max", "f64.copysign",
  "f64.eq", "f64.ne", "f64.lt", "f64.gt", "f64.le", "f64.ge",
  "f32.add", "f32.sub", "f32.mul", "f32.div", "f32.min", "f32.max", "f32.copysign",
  "f32.eq", "f32.ne", "f32.lt", "f32.gt", "f32.le", "f32.ge",
]);
const PURE_UNARY = new Set([
  "i32.eqz", "i32.clz", "i32.ctz", "i32.popcnt", "i64.eqz", "i64.clz", "i64.ctz", "i64.popcnt",
  "i32.wrap_i64", "i64.extend_i32_s", "i64.extend_i32_u", "i64.reinterpret_f64", "f64.reinterpret_i64",
  "f64.convert_i32_s", "f64.convert_i32_u", "f64.convert_i64_s", "f64.convert_i64_u",
  "f64.promote_f32", "f32.demote_f64",
  "f64.abs", "f64.neg", "f64.ceil", "f64.floor", "f64.trunc", "f64.nearest", "f64.sqrt",
  "f32.convert_i32_s", "f32.convert_i32_u", "f32.convert_i64_s", "f32.convert_i64_u",
  "i32.reinterpret_f32", "f32.reinterpret_i32",
  "f32.abs", "f32.neg", "f32.ceil", "f32.floor", "f32.trunc", "f32.nearest", "f32.sqrt",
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

const constI32 = (ins) => i32(ins.value);
const constI64 = (ins) => BigInt(ins.value);

// Which rule of peephole an op is for; the ops of no rule pass straight through.
const P_BIN32 = 1, P_BIN64 = 2, P_UN32 = 3, P_FROM_I64 = 4, P_EXTEND = 5, P_BR_IF = 6, P_SELECT = 7, P_GET = 8, P_SET = 9, P_DROP = 10;
const PEEPHOLE_RULE = new Map([
  ...Object.keys(BINARY_I32).map((op) => [op, P_BIN32]),
  ...[...Object.keys(BINARY_I64), ...Object.keys(COMPARE_I64)].map((op) => [op, P_BIN64]),
  ...Object.keys(UNARY_I32).map((op) => [op, P_UN32]),
  ["i64.eqz", P_FROM_I64], ["i32.wrap_i64", P_FROM_I64],
  ["i64.extend_i32_s", P_EXTEND], ["i64.extend_i32_u", P_EXTEND],
  ["br_if", P_BR_IF], ["select", P_SELECT], ["local.get", P_GET], ["local.set", P_SET], ["local.tee", P_SET], ["drop", P_DROP],
]);

/**
 * One pass over straight-line code: folds constants and identities, turns
 * set-then-get into tee, and drops values that are only dropped.
 */
function peephole(body, deadLocals) {
  const out = [];
  let changed = false;
  const replaceTail = (n, ins) => {
    out.length -= n;
    if (ins) out.push(ins);
    changed = true;
  };
  for (const ins of body) {
    const op = ins.op;
    const rule = PEEPHOLE_RULE.get(op);
    if (rule === undefined) {
      out.push(ins);
      continue;
    }
    const n = out.length;
    const b = n > 0 ? out[n - 1] : undefined;
    const bOp = b?.op;
    switch (rule) {
      case P_BIN32: {
        if (bOp !== "i32.const") break;
        const a = n > 1 ? out[n - 2] : undefined;
        if (a?.op === "i32.const") {
          const value = BINARY_I32[op](constI32(a), constI32(b));
          if (value !== null) {
            replaceTail(2, like(ins, { op: "i32.const", value }));
            continue;
          }
        }
        if (IDENTITY_OF_I32.get(op) === constI32(b)) {
          replaceTail(1);
          continue;
        }
        break;
      }
      case P_BIN64: {
        if (bOp !== "i64.const") break;
        const a = n > 1 ? out[n - 2] : undefined;
        if (a?.op === "i64.const") {
          const binary = BINARY_I64[op];
          const value = binary ? binary(constI64(a), constI64(b)) : bool(COMPARE_I64[op](constI64(a), constI64(b)));
          if (value !== null) {
            replaceTail(2, like(ins, binary ? { op: "i64.const", value } : { op: "i32.const", value }));
            continue;
          }
        }
        if (IDENTITY_OF_I64.has(op) && IDENTITY_OF_I64.get(op) === constI64(b)) {
          replaceTail(1);
          continue;
        }
        break;
      }
      case P_UN32:
        if (bOp === "i32.const") {
          replaceTail(1, like(ins, { op: "i32.const", value: UNARY_I32[op](constI32(b)) }));
          continue;
        }
        break;
      case P_FROM_I64:
        if (bOp === "i64.const") {
          const v = constI64(b);
          replaceTail(1, like(ins, op === "i64.eqz" ? { op: "i32.const", value: bool(v === 0n) } : { op: "i32.const", value: Number(BigInt.asIntN(32, v)) }));
          continue;
        }
        break;
      case P_EXTEND:
        if (bOp === "i32.const") {
          const v = constI32(b);
          replaceTail(1, like(ins, { op: "i64.const", value: op === "i64.extend_i32_s" ? BigInt(v) : BigInt(v >>> 0) }));
          continue;
        }
        break;
      case P_BR_IF:
        if (bOp === "i32.const") {
          replaceTail(1, constI32(b) !== 0 ? like(ins, { op: "br", depth: ins.depth }) : undefined);
          continue;
        }
        break;
      case P_SELECT:
        if (bOp === "i32.const" && constI32(b) !== 0) {
          // The first value stays; the second is dropped.
          out.pop();
          changed = true;
          dropInto(out, { op: "drop" });
          continue;
        }
        break;
      case P_GET:
        if (bOp === "local.set" && b.index === ins.index) {
          replaceTail(1, like(b, { op: "local.tee", index: ins.index }));
          continue;
        }
        break;
      case P_SET:
        if (deadLocals.has(ins.index)) {
          changed = true;
          if (op === "local.set") dropInto(out, like(ins, { op: "drop" }));
          continue;
        }
        break;
      case P_DROP:
        if (bOp === "local.tee") {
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

/**
 * The tree of an instruction list. A branch becomes a leaf that points at the
 * construct it leaves (`target`), and each construct counts the branches to
 * it, so unwrapping a construct moves code without renumbering anything.
 */
function toTree(body) {
  const root = { head: null, then: [], else: null, targets: 0 };
  const stack = [{ node: root, items: root.then }];
  for (const ins of body) {
    const top = stack.at(-1);
    if (OPENS.has(ins.op)) {
      const node = { head: ins, then: [], else: null, targets: 0 };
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
    } else if (isBranch(ins)) {
      const frame = stack[stack.length - 1 - ins.depth];
      if (!frame) return null;
      frame.node.targets++;
      top.items.push({ op: ins.op, branch: ins, target: frame.node });
    } else {
      top.items.push(ins);
    }
  }
  return stack.length === 1 ? root : null;
}

function flatten(root) {
  const out = [];
  const open = [root];
  const walk = (items) => {
    for (const it of items) {
      if (it.target) {
        const at = open.lastIndexOf(it.target);
        if (at < 0) throw new Error("a branch lost its target");
        const depth = open.length - 1 - at;
        out.push(depth === it.branch.depth ? it.branch : { ...it.branch, depth });
      } else if (!it.head) {
        out.push(it);
      } else {
        out.push(it.head);
        open.push(it);
        walk(it.then);
        if (it.else) {
          out.push(it.elseIns ?? { op: "else" });
          walk(it.else);
        }
        open.pop();
        out.push(it.endIns ?? { op: "end" });
      }
    }
  };
  walk(root.then);
  return out;
}

const isBranch = (ins) => ins.op === "br" || ins.op === "br_if";

/** Code that is going away: its branches no longer count for their targets. */
function forget(items) {
  for (const it of items) {
    if (it.target) it.target.targets--;
    else if (it.head) {
      forget(it.then);
      if (it.else) forget(it.else);
    }
  }
}

/** How many branches in items go to node. */
function branchesTo(items, node) {
  let n = 0;
  for (const it of items) {
    if (it.target === node) n++;
    else if (it.head) n += branchesTo(it.then, node) + (it.else ? branchesTo(it.else, node) : 0);
  }
  return n;
}

/**
 * Cleans one arm of `owner`, a construct or the function's root. Counts
 * each change in `edits.count`, so an arm with none need not be rebuilt.
 */
function cleanArm(items, owner, edits) {
  const out = [];
  for (let k = 0; k < items.length; k++) {
    const node = items[k];
    if (!node.head) {
      out.push(node);
      if (ENDS_FLOW.has(node.op)) {
        if (k + 1 < items.length) edits.count++;
        forget(items.slice(k + 1)); // the rest cannot run
        break;
      }
      continue;
    }
    node.then = cleanArm(node.then, node, edits);
    if (node.else) node.else = cleanArm(node.else, node, edits);
    const op = node.head.op;
    const valued = op === "if" && (node.head.result || node.head.blockTypeIdx !== undefined);
    if (op === "block" || op === "loop") {
      if (node.targets === 0) {
        out.push(...node.then);
        edits.count++;
      } else {
        out.push(node);
      }
      continue;
    }
    // if
    const cond = out.at(-1);
    if (cond && !cond.head && cond.op === "i32.const") {
      const taken = constI32(cond) !== 0;
      const arm = taken ? node.then : (node.else ?? []);
      const other = taken ? (node.else ?? []) : node.then;
      edits.count++;
      if (node.targets === branchesTo(other, node)) {
        forget(other);
        out.pop();
        out.push(...arm);
        continue;
      }
      if (!valued) {
        forget(other);
        out.pop();
        node.head = like(node.head, { op: "block" });
        node.then = arm;
        node.else = null;
        node.elseIns = undefined;
        out.push(node);
        continue;
      }
    }
    if (!valued) {
      if (node.else && node.else.length === 0) {
        node.else = null;
        edits.count++;
      }
      if (node.then.length === 0 && node.else) {
        edits.count++;
        out.push(like(node.head, { op: "i32.eqz" }));
        node.then = node.else;
        node.else = null;
      }
      if (node.then.length === 0 && !node.else) {
        edits.count++;
        out.push(like(node.head, { op: "drop" }));
        continue;
      }
    }
    out.push(node);
  }
  // A branch to the end of the construct it is already at the end of.
  const last = out.at(-1);
  if (last?.target === owner && last.op === "br" && owner.head?.op !== "loop") {
    out.pop();
    owner.targets--;
    edits.count++;
  } else if (!owner.head && last && !last.head && last.op === "return") {
    out.pop();
    edits.count++;
  }
  return out;
}

/**
 * False when cleanArm would find nothing to change: one pass with no tree,
 * looking for what its rules need. A branch that ends the flow with code
 * after it, a block or loop no branch goes to, an if after a constant or
 * with an empty arm, a br to the construct it ends, or a return that ends
 * the function. True as well for anything toTree would have to judge.
 */
function mayRestructure(body) {
  const targets = []; // branches to each open construct, innermost last
  const kinds = [];
  for (let i = 0; i < body.length; i++) {
    const ins = body[i];
    const next = i + 1 < body.length ? body[i + 1].op : "end";
    switch (ins.op) {
      case "block":
      case "loop":
        targets.push(0);
        kinds.push(ins.op);
        break;
      case "if":
        if ((i > 0 && body[i - 1].op === "i32.const") || next === "else" || next === "end") return true;
        targets.push(0);
        kinds.push("if");
        break;
      case "else":
        if (!kinds.length || next === "end") return true;
        break;
      case "end":
        if (!kinds.length) return true;
        if (targets.pop() === 0 && kinds.pop() !== "if") return true;
        kinds.length = targets.length;
        break;
      case "br":
      case "br_if": {
        const at = targets.length - 1 - ins.depth;
        if (at < -1) return true;
        if (at >= 0) targets[at]++;
        if (ins.op === "br" && (next === "end" || next === "else" ? ins.depth === 0 && kinds.at(-1) !== "loop" : true)) return true;
        break;
      }
      case "return":
      case "unreachable":
        if ((next !== "end" && next !== "else") || i === body.length - 1) return true;
        break;
      case "br_table":
      case "try":
      case "delegate":
        return false;
    }
  }
  return kinds.length !== 0;
}

/** The body with its structure cleaned; the same array when nothing changed. */
function restructure(body) {
  if (!mayRestructure(body)) return body;
  const tree = toTree(body);
  if (!tree) return null;
  try {
    const edits = { count: 0 };
    tree.then = cleanArm(tree.then, tree, edits);
    return edits.count ? flatten(tree) : body;
  } catch {
    return null;
  }
}

/**
 * After `const c; local.set L`, or `local.get P; local.set L` where nothing
 * writes P (a parameter, say), a read of L further on in the same arm is that
 * constant or that read of P, up to the next write of L. A loop that writes L
 * ends the search before it: its next pass would read the new value.
 */
function forwardLocals(fn) {
  const body = fn.body;
  const n = fn.allLocals.length;
  // Only a local set right after a constant or a read can be forwarded.
  const candidate = new Uint8Array(n);
  let candidates = 0;
  for (let s = 1; s < body.length; s++) {
    const set = body[s];
    if (set.op !== "local.set" || set.index < fn.params.length || candidate[set.index]) continue;
    const before = body[s - 1].op;
    if (before === "i32.const" || before === "i64.const" || before === "local.get") {
      candidate[set.index] = 1;
      candidates++;
    }
  }
  if (!candidates) return false;
  // Arms: the function's root (0), each construct's arm, and each else arm.
  const armOf = new Int32Array(body.length);
  const arms = [{ end: body.length, parent: -1, loopWrites: null }];
  const stack = [0];
  const occurrences = new Map(); // of each candidate
  const written = new Uint8Array(n);
  for (let i = 0; i < body.length; i++) {
    const ins = body[i];
    const op = ins.op;
    if (op === "else") {
      const then = stack.pop();
      arms[then].end = i;
      stack.push(arms.push({ end: body.length, parent: arms[then].parent, loopWrites: null }) - 1);
      armOf[i] = stack.at(-1);
      continue;
    }
    if (op === "end") {
      arms[stack.pop()].end = i;
      armOf[i] = stack.at(-1);
      continue;
    }
    armOf[i] = stack.at(-1);
    if (OPENS.has(op)) {
      stack.push(arms.push({ end: body.length, parent: stack.at(-1), loopWrites: op === "loop" ? new Set() : null }) - 1);
    } else if (op === "local.get" || op === "local.set" || op === "local.tee") {
      const local = ins.index;
      if (op !== "local.get") written[local] = 1;
      if (!candidate[local]) continue;
      const at = occurrences.get(local);
      if (at) at.push(i);
      else occurrences.set(local, [i]);
      if (op !== "local.get") for (const a of stack) arms[a].loopWrites?.add(local);
    }
  }
  const seen = new Int32Array(n); // occurrences of each local passed so far
  const replace = new Map(); // index of a local.get -> what it reads instead
  for (let s = 0; s < body.length; s++) {
    const set = body[s];
    if (set.op !== "local.get" && set.op !== "local.set" && set.op !== "local.tee") continue;
    const local = set.index;
    if (!candidate[local]) continue;
    const k = seen[local]++;
    if (set.op !== "local.set" || local < fn.params.length || s === 0) continue;
    const source = replace.get(s - 1) ?? body[s - 1];
    const constant = source.op === "i32.const" || source.op === "i64.const";
    // (A copy of a local that is written elsewhere would keep both alive.)
    const copy = source.op === "local.get" && !written[source.index];
    if (!constant && !copy) continue;
    const home = armOf[s];
    const end = arms[home].end;
    const at = occurrences.get(local);
    for (let j = k + 1; j < at.length; j++) {
      const g = at[j];
      if (g >= end || body[g].op !== "local.get") break;
      // A loop entered since the set that writes L: its next pass reads the new value.
      let carried = false;
      for (let a = armOf[g]; a !== home && a > 0; a = arms[a].parent) {
        if (arms[a].loopWrites?.has(local)) {
          carried = true;
          break;
        }
      }
      if (carried) break;
      replace.set(g, source);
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
        prev && (prev.op === "i32.const" || prev.op === "i64.const" || prev.op === "f32.const" || prev.op === "f64.const") &&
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

/**
 * Locals of one Wasm number type whose values are never needed at the same
 * time share one slot. Unrolled and inlined code makes a local per copy; most
 * live for a few instructions.
 *
 * A local's range runs from its first write to its last use, in code order.
 * It starts at function entry instead when that first write might not run
 * before a read (the read would see the zero every local starts with): only a
 * write directly in the arm that holds every use of the local is sure to. A
 * range that touches a loop covers the whole loop, so a value carried from
 * one pass to the next survives, unless the local is written first thing on
 * every pass: directly in the loop's own arm, before any use in it.
 */
function coalesceLocals(fn, slotType) {
  const body = fn.body;
  const n = fn.allLocals.length;
  const keys = fn.allLocals.map((loc, i) => (i < fn.params.length ? null : slotType(loc.type)));
  if (keys.filter(Boolean).length < 2) return;
  // Each instruction's enclosing arms, innermost last; an arm is a header index (else arms are -index-1).
  const arms = new Map();
  const loops = []; // { start, end }
  const stack = [];
  const occurrences = Array.from({ length: n }, () => []);
  // Accesses between two changes of the stack share one copy of it.
  let shared = null;
  body.forEach((ins, i) => {
    if (ins.op === "else") {
      stack[stack.length - 1] = -stack[stack.length - 1] - 1;
      shared = null;
    }
    if (ins.op === "end") {
      const open = stack.pop();
      shared = null;
      if (body[open]?.op === "loop") loops.push({ start: open, end: i });
    }
    if (OPENS.has(ins.op)) {
      stack.push(i);
      shared = null;
    } else if ((ins.op === "local.get" || ins.op === "local.set" || ins.op === "local.tee") && keys[ins.index]) {
      shared ??= stack.slice();
      arms.set(i, shared);
      occurrences[ins.index].push(i);
    }
  });
  const innermost = (i) => arms.get(i).at(-1) ?? null;
  const isWrite = (i) => body[i].op !== "local.get";
  const ranges = [];
  for (let local = 0; local < n; local++) {
    const at = occurrences[local];
    if (!keys[local] || !at.length) continue;
    // The deepest arm holding every use.
    let common = arms.get(at[0]);
    for (const i of at) {
      let k = 0;
      const mine = arms.get(i);
      while (k < common.length && k < mine.length && common[k] === mine[k]) k++;
      common = common.slice(0, k);
    }
    const first = at[0];
    let start = isWrite(first) && innermost(first) === (common.at(-1) ?? null) && arms.get(first).length === common.length ? first : -1;
    let end = at.at(-1);
    for (let changed = true; changed; ) {
      changed = false;
      for (const loop of loops) {
        if (end < loop.start || start > loop.end) continue;
        const inside = at.filter((i) => i > loop.start && i < loop.end);
        const freshEachPass = inside.length > 0 && isWrite(inside[0]) && innermost(inside[0]) === loop.start &&
          start > loop.start && end < loop.end;
        if (freshEachPass) continue;
        if (start > loop.start || end < loop.end) {
          start = Math.min(start, loop.start);
          end = Math.max(end, loop.end);
          changed = true;
        }
      }
    }
    ranges.push({ local, key: keys[local], start, end });
  }
  // Linear scan: the earliest-starting range takes the slot freed longest ago.
  ranges.sort((a, b) => a.start - b.start || a.local - b.local);
  const slotOf = new Map();
  const busy = []; // { end, slot, key }
  const free = new Map(); // key -> [slot]
  for (const r of ranges) {
    for (let k = busy.length - 1; k >= 0; k--) {
      if (busy[k].end < r.start) {
        const [done] = busy.splice(k, 1);
        if (!free.has(done.key)) free.set(done.key, []);
        free.get(done.key).push(done.slot);
      }
    }
    const slot = r.start >= 0 ? free.get(r.key)?.shift() : undefined;
    slotOf.set(r.local, slot ?? r.local);
    busy.push({ end: r.end, slot: slot ?? r.local, key: r.key });
  }
  if ([...slotOf].every(([local, slot]) => local === slot)) return;
  fn.body = body.map((ins) =>
    (ins.op === "local.get" || ins.op === "local.set" || ins.op === "local.tee") && slotOf.has(ins.index)
      ? { ...ins, index: slotOf.get(ins.index) }
      : ins);
  dropUnusedLocals(fn);
}

// A function's body as the last cleanup left it when no step could change
// it further, with its number of locals. Every step reads only these.
const settled = new WeakMap();

/** True when the two bodies hold the same instructions, object for object. */
function sameBody(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** `final`: no more inlining will copy this function elsewhere. */
export function cleanupFunction(fn, { final = false, slotType = null } = {}) {
  pinLines(fn);
  // A function that inlining and the other passes left as the first cleanup
  // made it needs no second: every step would find nothing to change.
  const before = settled.get(fn);
  const unchanged = before && before.locals === fn.allLocals.length && sameBody(before.body, fn.body);
  // Each step makes a new body when it changes something, so a step can skip
  // the very body it last left as it was: it would leave it so again.
  let peepholeDone = null;
  let shapeDone = null;
  for (let round = 0; round < 12 && !unchanged; round++) {
    let changed = forwardLocals(fn);
    if (fn.body !== peepholeDone) {
      const peep = peephole(fn.body, deadLocalsOf(fn));
      if (peep.changed) {
        fn.body = peep.body;
        changed = true;
      } else {
        peepholeDone = fn.body;
      }
    }
    if (fn.body !== shapeDone) {
      const shaped = restructure(fn.body);
      if (!shaped || shaped === fn.body) {
        shapeDone = fn.body;
      } else {
        if (shaped.length !== fn.body.length) changed = true;
        fn.body = shaped;
      }
    }
    if (!changed) {
      if (shapeDone === fn.body) settled.set(fn, { body: fn.body, locals: fn.allLocals.length });
      break;
    }
  }
  if (final) dropZeroInits(fn);
  dropUnusedLocals(fn);
  if (final && slotType) coalesceLocals(fn, slotType);
}
