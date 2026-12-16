/**
 * Tidies a function's instructions after inlining and unrolling have had
 * their way with it: folds constants, forwards locals that are set once,
 * drops values nobody reads, removes code that cannot run, unwraps blocks
 * nothing branches to, and drops locals nothing uses.
 *
 * Instructions can be shared between a function and the copies inlined
 * from it, so every change makes a new one. Anything trapping (division,
 * loads, casts) and every float stays as written.
 */

import { Ins, OP } from "./ins.js";
import { OP_LIST } from "../wasm/ops.js";

const I32_CONST = OP["i32.const"];
const I64_CONST = OP["i64.const"];
const F32_CONST = OP["f32.const"];
const F64_CONST = OP["f64.const"];
const LOCAL_GET = OP["local.get"];
const LOCAL_SET = OP["local.set"];
const LOCAL_TEE = OP["local.tee"];
const BLOCK = OP["block"];
const LOOP = OP["loop"];
const IF = OP["if"];
const ELSE = OP["else"];
const END = OP["end"];
const BR = OP["br"];
const BR_IF = OP["br_if"];
const BR_TABLE = OP["br_table"];
const RETURN = OP["return"];
const UNREACHABLE = OP["unreachable"];
const DROP = OP["drop"];
const SELECT = OP["select"];
const I32_EQZ = OP["i32.eqz"];
const I64_EQZ = OP["i64.eqz"];
const I64_EXTEND_I32_S = OP["i64.extend_i32_s"];

const isLocal = (op) => op === LOCAL_GET || op === LOCAL_SET || op === LOCAL_TEE;
const isConst = (op) => op === I32_CONST || op === I64_CONST || op === F32_CONST || op === F64_CONST;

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
// The tables above by op number, for a quick look-up.
const byOp = (table) => {
  const out = [];
  for (const [name, value] of Object.entries(table)) out[OP[name]] = value;
  return out;
};
const identities = (table, convert) => byOp(Object.fromEntries(Object.entries(table).flatMap(([value, ops]) => ops.map((op) => [op, convert(value)]))));
const IDENTITY_OF_I32 = identities(IDENTITY_I32, Number);
const IDENTITY_OF_I64 = identities(IDENTITY_I64, BigInt);
const BINARY_I32_OF = byOp(BINARY_I32);
const BINARY_I64_OF = byOp(BINARY_I64);
const COMPARE_I64_OF = byOp(COMPARE_I64);
const UNARY_I32_OF = byOp(UNARY_I32);

const SELECT_EFFECT = { pops: 3, pushes: 1 };

/** What an instruction with no side effect and no trap takes and gives, or null. */
function pureEffect(ins) {
  const op = OP_LIST[ins.op];
  if (op.pure) return op;
  if (ins.op === SELECT && (!ins.x || typeof ins.x === "string")) return SELECT_EFFECT;
  return null;
}

const constI32 = (ins) => i32(ins.x);
const constI64 = (ins) => BigInt(ins.x);

// eqz after an integer comparison is the opposite comparison. (Not for
// floats: NaN fails both a < b and a >= b.)
const INVERSE_COMPARE = new Map();
for (const w of ["i32", "i64"]) {
  for (const [a, b] of [["eq", "ne"], ["lt_s", "ge_s"], ["gt_s", "le_s"], ["lt_u", "ge_u"], ["gt_u", "le_u"]]) {
    INVERSE_COMPARE.set(OP[`${w}.${a}`], OP[`${w}.${b}`]);
    INVERSE_COMPARE.set(OP[`${w}.${b}`], OP[`${w}.${a}`]);
  }
}

// Ops whose result is always 0 or 1.
const I32_EQ = OP["i32.eq"], I32_NE = OP["i32.ne"];
const GIVES_BOOL = new Set([...INVERSE_COMPARE.keys(), I32_EQZ, I64_EQZ, OP["ref.is_null"], OP["ref.eq"], OP["ref.test"],
  ...["f32", "f64"].flatMap((w) => ["eq", "ne", "lt", "gt", "le", "ge"].map((c) => OP[`${w}.${c}`]))]);

// Which rule of peephole an op is for; the ops of no rule pass straight through.
const P_BIN32 = 1, P_BIN64 = 2, P_UN32 = 3, P_FROM_I64 = 4, P_EXTEND = 5, P_BR_IF = 6, P_SELECT = 7, P_GET = 8, P_SET = 9, P_DROP = 10;
const PEEPHOLE_RULE = byOp(Object.fromEntries([
  ...Object.keys(BINARY_I32).map((op) => [op, P_BIN32]),
  ...[...Object.keys(BINARY_I64), ...Object.keys(COMPARE_I64)].map((op) => [op, P_BIN64]),
  ...Object.keys(UNARY_I32).map((op) => [op, P_UN32]),
  ["i64.eqz", P_FROM_I64], ["i32.wrap_i64", P_FROM_I64],
  ["i64.extend_i32_s", P_EXTEND], ["i64.extend_i32_u", P_EXTEND],
  ["br_if", P_BR_IF], ["select", P_SELECT], ["local.get", P_GET], ["local.set", P_SET], ["local.tee", P_SET], ["drop", P_DROP],
]));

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
    const rule = PEEPHOLE_RULE[op];
    if (rule === undefined) {
      out.push(ins);
      continue;
    }
    const n = out.length;
    const b = n > 0 ? out[n - 1] : undefined;
    const bOp = b?.op;
    switch (rule) {
      case P_BIN32: {
        if (bOp !== I32_CONST) break;
        const a = n > 1 ? out[n - 2] : undefined;
        if (a?.op === I32_CONST) {
          const value = BINARY_I32_OF[op](constI32(a), constI32(b));
          if (value !== null) {
            replaceTail(2, new Ins(I32_CONST, 0, 0, value, ins.pos));
            continue;
          }
        }
        if (IDENTITY_OF_I32[op] === constI32(b)) {
          replaceTail(1);
          continue;
        }
        if (op === I32_EQ || op === I32_NE) {
          // x == 1 for an x that is 0 or 1 is x itself; x == 0 is eqz x.
          const same = constI32(b) === (op === I32_EQ ? 1 : 0);
          if (GIVES_BOOL.has(a?.op) && (same || constI32(b) === (op === I32_EQ ? 0 : 1))) {
            replaceTail(1, same ? undefined : new Ins(I32_EQZ, 0, 0, null, ins.pos));
            continue;
          }
          if (op === I32_EQ && constI32(b) === 0) {
            replaceTail(1, new Ins(I32_EQZ, 0, 0, null, ins.pos));
            continue;
          }
        }
        break;
      }
      case P_BIN64: {
        if (bOp !== I64_CONST) break;
        const a = n > 1 ? out[n - 2] : undefined;
        if (a?.op === I64_CONST) {
          const binary = BINARY_I64_OF[op];
          const value = binary ? binary(constI64(a), constI64(b)) : bool(COMPARE_I64_OF[op](constI64(a), constI64(b)));
          if (value !== null) {
            replaceTail(2, new Ins(binary ? I64_CONST : I32_CONST, 0, 0, value, ins.pos));
            continue;
          }
        }
        if (IDENTITY_OF_I64[op] !== undefined && IDENTITY_OF_I64[op] === constI64(b)) {
          replaceTail(1);
          continue;
        }
        break;
      }
      case P_UN32:
        if (bOp === I32_CONST) {
          replaceTail(1, new Ins(I32_CONST, 0, 0, UNARY_I32_OF[op](constI32(b)), ins.pos));
          continue;
        }
        if (op === I32_EQZ && INVERSE_COMPARE.has(bOp)) {
          replaceTail(1, new Ins(INVERSE_COMPARE.get(bOp), 0, 0, null, b.pos));
          continue;
        }
        break;
      case P_FROM_I64:
        if (bOp === I64_CONST) {
          const v = constI64(b);
          replaceTail(1, new Ins(I32_CONST, 0, 0, op === I64_EQZ ? bool(v === 0n) : Number(BigInt.asIntN(32, v)), ins.pos));
          continue;
        }
        break;
      case P_EXTEND:
        if (bOp === I32_CONST) {
          const v = constI32(b);
          replaceTail(1, new Ins(I64_CONST, 0, 0, op === I64_EXTEND_I32_S ? BigInt(v) : BigInt(v >>> 0), ins.pos));
          continue;
        }
        break;
      case P_BR_IF:
        if (bOp === I32_CONST) {
          replaceTail(1, constI32(b) !== 0 ? new Ins(BR, ins.a, 0, null, ins.pos) : undefined);
          continue;
        }
        break;
      case P_SELECT:
        if (bOp === I32_CONST && constI32(b) !== 0) {
          // The first value stays; the second is dropped.
          out.pop();
          changed = true;
          dropInto(out, new Ins(DROP));
          continue;
        }
        break;
      case P_GET:
        if (bOp === LOCAL_SET && b.a === ins.a) {
          replaceTail(1, new Ins(LOCAL_TEE, ins.a, 0, null, b.pos));
          continue;
        }
        break;
      case P_SET:
        if (deadLocals.has(ins.a)) {
          changed = true;
          if (op === LOCAL_SET) dropInto(out, new Ins(DROP, 0, 0, null, ins.pos));
          continue;
        }
        break;
      case P_DROP:
        if (bOp === LOCAL_TEE) {
          replaceTail(1, new Ins(LOCAL_SET, b.a, 0, null, b.pos));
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

const OPENS = new Set([BLOCK, LOOP, IF]);
const ENDS_FLOW = new Set([BR, BR_TABLE, RETURN, UNREACHABLE]);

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
    } else if (ins.op === ELSE) {
      if (stack.length === 1 || top.node.else) return null;
      top.node.else = [];
      top.node.elseIns = ins;
      top.items = top.node.else;
    } else if (ins.op === END) {
      if (stack.length === 1) return null;
      stack.pop().node.endIns = ins;
    } else if (isBranch(ins)) {
      const frame = stack[stack.length - 1 - ins.a];
      if (!frame) return null;
      frame.node.targets++;
      top.items.push({ op: ins.op, branch: ins, target: frame.node });
    } else if (ins.op === BR_TABLE) {
      // One leaf with a target per depth; each counts for its construct.
      const frames = ins.x.map((d) => stack[stack.length - 1 - d]);
      if (frames.some((f) => !f)) return null;
      for (const f of frames) f.node.targets++;
      top.items.push({ op: BR_TABLE, branch: ins, table: frames.map((f) => f.node) });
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
        out.push(depth === it.branch.a ? it.branch : it.branch.withA(depth));
      } else if (it.table) {
        const depths = it.table.map((node) => {
          const at = open.lastIndexOf(node);
          if (at < 0) throw new Error("a branch lost its target");
          return open.length - 1 - at;
        });
        const same = depths.every((d, i) => d === it.branch.x[i]);
        out.push(same ? it.branch : new Ins(BR_TABLE, 0, 0, depths, it.branch.pos));
      } else if (!it.head) {
        out.push(it);
      } else {
        out.push(it.head);
        open.push(it);
        walk(it.then);
        if (it.else) {
          out.push(it.elseIns ?? new Ins(ELSE));
          walk(it.else);
        }
        open.pop();
        out.push(it.endIns ?? new Ins(END));
      }
    }
  };
  walk(root.then);
  return out;
}

const isBranch = (ins) => ins.op === BR || ins.op === BR_IF;

/** Code that is going away: its branches no longer count for their targets. */
function forget(items) {
  for (const it of items) {
    if (it.target) it.target.targets--;
    else if (it.table) for (const node of it.table) node.targets--;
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
    else if (it.table) n += it.table.filter((t) => t === node).length;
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
    const valued = op === IF && (node.head.x || node.head.a !== -1);
    if (op === BLOCK || op === LOOP) {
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
    if (cond && !cond.head && cond.op === I32_CONST) {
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
        node.head = new Ins(BLOCK, 0, 0, null, node.head.pos);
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
        out.push(new Ins(I32_EQZ, 0, 0, null, node.head.pos));
        node.then = node.else;
        node.else = null;
      }
      if (node.then.length === 0 && !node.else) {
        edits.count++;
        out.push(new Ins(DROP, 0, 0, null, node.head.pos));
        continue;
      }
    }
    out.push(node);
  }
  // A branch to the end of the construct it is already at the end of.
  const last = out.at(-1);
  if (last?.target === owner && last.op === BR && owner.head?.op !== LOOP) {
    out.pop();
    owner.targets--;
    edits.count++;
  } else if (!owner.head && last && !last.head && last.op === RETURN) {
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
    const next = i + 1 < body.length ? body[i + 1].op : END;
    switch (ins.op) {
      case BLOCK:
      case LOOP:
        targets.push(0);
        kinds.push(ins.op);
        break;
      case IF:
        if ((i > 0 && body[i - 1].op === I32_CONST) || next === ELSE || next === END) return true;
        targets.push(0);
        kinds.push(IF);
        break;
      case ELSE:
        if (!kinds.length || next === END) return true;
        break;
      case END:
        if (!kinds.length) return true;
        if (targets.pop() === 0 && kinds.pop() !== IF) return true;
        kinds.length = targets.length;
        break;
      case BR_TABLE:
        for (const d of ins.x) {
          const at = targets.length - 1 - d;
          if (at < -1) return true;
          if (at >= 0) targets[at]++;
        }
        if (next !== END && next !== ELSE) return true;
        break;
      case BR:
      case BR_IF: {
        const at = targets.length - 1 - ins.a;
        if (at < -1) return true;
        if (at >= 0) targets[at]++;
        if (ins.op === BR && (next === END || next === ELSE ? ins.a === 0 && kinds.at(-1) !== LOOP : true)) return true;
        break;
      }
      case RETURN:
      case UNREACHABLE:
        if ((next !== END && next !== ELSE) || i === body.length - 1) return true;
        break;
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
    if (set.op !== LOCAL_SET || set.a < fn.params.length || candidate[set.a]) continue;
    const before = body[s - 1].op;
    if (before === I32_CONST || before === I64_CONST || before === LOCAL_GET) {
      candidate[set.a] = 1;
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
    if (op === ELSE) {
      const then = stack.pop();
      arms[then].end = i;
      stack.push(arms.push({ end: body.length, parent: arms[then].parent, loopWrites: null }) - 1);
      armOf[i] = stack.at(-1);
      continue;
    }
    if (op === END) {
      arms[stack.pop()].end = i;
      armOf[i] = stack.at(-1);
      continue;
    }
    armOf[i] = stack.at(-1);
    if (OPENS.has(op)) {
      stack.push(arms.push({ end: body.length, parent: stack.at(-1), loopWrites: op === LOOP ? new Set() : null }) - 1);
    } else if (isLocal(op)) {
      const local = ins.a;
      if (op !== LOCAL_GET) written[local] = 1;
      if (!candidate[local]) continue;
      const at = occurrences.get(local);
      if (at) at.push(i);
      else occurrences.set(local, [i]);
      if (op !== LOCAL_GET) for (const a of stack) arms[a].loopWrites?.add(local);
    }
  }
  const seen = new Int32Array(n); // occurrences of each local passed so far
  const replace = new Map(); // index of a local.get -> what it reads instead
  for (let s = 0; s < body.length; s++) {
    const set = body[s];
    if (!isLocal(set.op)) continue;
    const local = set.a;
    if (!candidate[local]) continue;
    const k = seen[local]++;
    if (set.op !== LOCAL_SET || local < fn.params.length || s === 0) continue;
    const source = replace.get(s - 1) ?? body[s - 1];
    const constant = source.op === I32_CONST || source.op === I64_CONST;
    // (A copy of a local that is written elsewhere would keep both alive.)
    const copy = source.op === LOCAL_GET && !written[source.a];
    if (!constant && !copy) continue;
    const home = armOf[s];
    const end = arms[home].end;
    const at = occurrences.get(local);
    for (let j = k + 1; j < at.length; j++) {
      const g = at[j];
      if (g >= end || body[g].op !== LOCAL_GET) break;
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
  // The read becomes the source, at the read's place in the code.
  fn.body = body.map((ins, i) => {
    const source = replace.get(i);
    return source ? source.at(ins.pos) : ins;
  });
  return true;
}

/** Drops locals nothing reads or writes, and renumbers the rest. */
function dropUnusedLocals(fn) {
  const used = new Set();
  for (const ins of fn.body) {
    if (isLocal(ins.op)) used.add(ins.a);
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
  fn.body = fn.body.map((ins) => (isLocal(ins.op) ? ins.withA(map[ins.a]) : ins));
  fn.allLocals = kept;
  fn.locals = kept.slice(fn.params.length);
}

/** Locals nothing reads: their writes can go. */
function deadLocalsOf(fn) {
  const read = new Set();
  for (const ins of fn.body) if (ins.op === LOCAL_GET) read.add(ins.a);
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
    if (ins.pos !== null) {
      mark = ins;
      return ins;
    }
    return mark ? ins.at(mark.pos) : ins;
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
    if (depth === 0 && ins.op === LOCAL_SET && ins.a >= fn.params.length && !touched.has(ins.a) &&
        prev && isConst(prev.op) && (prev.op === I64_CONST ? BigInt(prev.x) === 0n : Object.is(Number(prev.x), 0))) {
      out.pop();
      touched.add(ins.a);
      continue;
    }
    if (OPENS.has(ins.op)) depth++;
    else if (ins.op === END) depth--;
    if (isLocal(ins.op)) touched.add(ins.a);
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
    if (ins.op === ELSE) {
      stack[stack.length - 1] = -stack[stack.length - 1] - 1;
      shared = null;
    }
    if (ins.op === END) {
      const open = stack.pop();
      shared = null;
      if (body[open]?.op === LOOP) loops.push({ start: open, end: i });
    }
    if (OPENS.has(ins.op)) {
      stack.push(i);
      shared = null;
    } else if (isLocal(ins.op) && keys[ins.a]) {
      shared ??= stack.slice();
      arms.set(i, shared);
      occurrences[ins.a].push(i);
    }
  });
  const innermost = (i) => arms.get(i).at(-1) ?? null;
  const isWrite = (i) => body[i].op !== LOCAL_GET;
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
  fn.body = body.map((ins) => (isLocal(ins.op) && slotOf.has(ins.a) ? ins.withA(slotOf.get(ins.a)) : ins));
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
