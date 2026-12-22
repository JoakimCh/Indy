/**
 * The back end's instructions: every one an object of one class, so the
 * passes that read them all day read one shape. `op` is the op's number in
 * the op table (src/wasm/ops.js); `a`, `b` and `x` hold its immediates, as
 * its kind of immediate says:
 *
 *   const (all kinds), string.const   x: the value
 *   local.get/set/tee                 a: the local
 *   global.get/set                    x: the global's id
 *   call, return_call, ref.func       x: the function's name
 *   call_import                       x: the import's key
 *   br, br_if                         a: the depth
 *   br_table                          x: the depths, the default last
 *   one type (struct.new, call_ref…)  a: the type
 *   struct.get/set                    a: the type, b: the field
 *   array.new_fixed                   a: the type, b: how many
 *   array.copy                        a: the type copied into, b: the one copied from
 *   ref.cast, ref.test                a: the type, b: 1 when the result may be null
 *   ref.null                          a: the type, x: "extern", or the kind of heap
 *   loads, stores, atomics, v128      a: the offset, b: the alignment (log2),
 *                                     x: the memory's index, its name until it
 *                                     has one, or null for the first memory
 *   memory.size/grow/fill             x: the memory, as for a load
 *   memory.copy                       x: the memory copied into, b: the one
 *                                     copied from, or -1 for the same one
 *   lane ops                          a: the lane
 *   i8x16.shuffle                     x: the lanes
 *   select                            x: the type of the typed form, or null
 *   block                             x: the result type, or null
 *   if                                x: the result type, or null; a: the
 *                                     index of a block type, or -1
 *   try_table                         x: the catches
 *
 * `pos` is where in the source the instruction comes from, `{ line, col,
 * file }`, shared by the instructions of one statement, or null.
 *
 * The emitters make instructions with `I` (at the end of this file):
 * `I.get(local)`, `I.i32(value)`, `I.br(depth)`, `I.op("i32.add")`.
 *
 * Inlining puts a callee's instructions into its callers as they are, so an
 * instruction can be in more than one body: a pass that changes one makes a
 * new one (`copy`, `withA`), and never changes it in place.
 */

import { IMM, OP, OP_LIST, opOf } from "../wasm/ops.js";

export { OP };

export class Ins {
  constructor(op, a = 0, b = 0, x = null, pos = null) {
    this.op = op;
    this.a = a;
    this.b = b;
    this.x = x;
    this.pos = pos;
  }

  /** The op's name, as in WAT. */
  get name() {
    return OP_LIST[this.op].name;
  }

  copy() {
    return new Ins(this.op, this.a, this.b, this.x, this.pos);
  }

  /** A copy with another first immediate. */
  withA(a) {
    return new Ins(this.op, a, this.b, this.x, this.pos);
  }

  /** A copy of this instruction at another place in the source. */
  at(pos) {
    return new Ins(this.op, this.a, this.b, this.x, pos);
  }
}

/** The entry of the op table for an instruction's op. */
export const info = (ins) => OP_LIST[ins.op];

/** The op's number, or an error naming it. */
export const opId = (name) => opOf(name).id;

/**
 * An instruction from the object form the emitters make, `{ op: "local.get",
 * index: 3, line, col, file }`. `pos` is used when the line matches it, so a
 * statement's instructions share one.
 */
export function toIns(o, pos = null) {
  const op = opOf(o.op);
  if (o.line !== undefined) {
    if (!pos || pos.line !== o.line || pos.col !== o.col || pos.file !== (o.file ?? null)) pos = { line: o.line, col: o.col, file: o.file ?? null };
  } else {
    pos = null;
  }
  const id = op.id;
  switch (op.imm) {
    case IMM.NONE:
    case IMM.LOOP:
    case IMM.FENCE:
      return new Ins(id, 0, 0, null, pos);
    case IMM.I32:
    case IMM.I64:
    case IMM.F32:
    case IMM.F64:
    case IMM.STRING:
      return new Ins(id, 0, 0, o.value, pos);
    case IMM.LOCAL:
      return new Ins(id, o.index, 0, null, pos);
    case IMM.GLOBAL:
      return new Ins(id, 0, 0, o.gid, pos);
    case IMM.FUNC:
      return new Ins(id, 0, 0, o.func, pos);
    case IMM.IMPORT:
      return new Ins(id, 0, 0, o.importKey, pos);
    case IMM.DEPTH:
      return new Ins(id, o.depth, 0, null, pos);
    case IMM.TYPE:
      return new Ins(id, o.typeIdx, 0, null, pos);
    case IMM.TYPE_FIELD:
      return new Ins(id, o.typeIdx, o.fieldIdx, null, pos);
    case IMM.TYPE_ARITY:
      return new Ins(id, o.typeIdx, o.arity, null, pos);
    case IMM.ARRAY_COPY:
      return new Ins(id, o.typeIdx, o.srcTypeIdx ?? o.typeIdx, null, pos);
    case IMM.CAST:
      return new Ins(id, o.typeIdx, o.nullable ? 1 : 0, null, pos);
    case IMM.REF_NULL:
      return new Ins(id, o.typeIdx ?? 0, 0, o.heap ?? null, pos);
    case IMM.MEMARG:
    case IMM.MEMARG_EXACT:
      if (typeof o.offset !== "number" || typeof o.align !== "number") throw new Error(`${o.op} needs an offset and an alignment`);
      return new Ins(id, o.offset, o.align, o.memName ?? o.mem ?? null, pos);
    case IMM.MEMORY:
      return new Ins(id, 0, 0, o.memName ?? o.mem ?? null, pos);
    case IMM.MEMORY_COPY:
      return new Ins(id, 0, o.srcMem ?? -1, o.memName ?? o.mem ?? null, pos);
    case IMM.LANE:
      return new Ins(id, o.lane, 0, null, pos);
    case IMM.SHUFFLE:
      return new Ins(id, 0, 0, o.lanes, pos);
    case IMM.SELECT:
    case IMM.BLOCK:
      return new Ins(id, 0, 0, (op.imm === IMM.SELECT ? o.type : o.result) ?? null, pos);
    case IMM.IF:
      return new Ins(id, o.blockTypeIdx ?? -1, 0, o.result ?? null, pos);
    case IMM.TRY_TABLE:
      return new Ins(id, 0, 0, o.catches, pos);
    case IMM.BR_TABLE:
      return new Ins(id, 0, 0, o.depths, pos);
    default:
      throw new Error(`no instruction form for ${o.op}`);
  }
}

/** A body of emitted objects as instructions. */
export function toInsBody(body) {
  const out = new Array(body.length);
  let pos = null;
  for (let i = 0; i < body.length; i++) {
    const ins = body[i] instanceof Ins ? body[i] : toIns(body[i], pos);
    if (ins.pos) pos = ins.pos;
    out[i] = ins;
  }
  return out;
}

/** The object form of an instruction, for tests and for reading. */
export function plain(ins) {
  const op = OP_LIST[ins.op];
  const o = { op: op.name };
  switch (op.imm) {
    case IMM.I32:
    case IMM.I64:
    case IMM.F32:
    case IMM.F64:
    case IMM.STRING:
      o.value = ins.x;
      break;
    case IMM.LOCAL:
      o.index = ins.a;
      break;
    case IMM.GLOBAL:
      o.gid = ins.x;
      break;
    case IMM.FUNC:
      o.func = ins.x;
      break;
    case IMM.IMPORT:
      o.importKey = ins.x;
      break;
    case IMM.DEPTH:
      o.depth = ins.a;
      break;
    case IMM.TYPE:
      o.typeIdx = ins.a;
      break;
    case IMM.TYPE_FIELD:
      o.typeIdx = ins.a;
      o.fieldIdx = ins.b;
      break;
    case IMM.TYPE_ARITY:
      o.typeIdx = ins.a;
      o.arity = ins.b;
      break;
    case IMM.ARRAY_COPY:
      o.typeIdx = ins.a;
      o.srcTypeIdx = ins.b;
      break;
    case IMM.CAST:
      o.typeIdx = ins.a;
      o.nullable = ins.b === 1;
      break;
    case IMM.REF_NULL:
      o.typeIdx = ins.a;
      if (ins.x !== null) o.heap = ins.x;
      break;
    case IMM.MEMARG:
    case IMM.MEMARG_EXACT:
      o.offset = ins.a;
      o.align = ins.b;
      if (ins.x !== null) o.mem = ins.x;
      break;
    case IMM.MEMORY:
      if (ins.x !== null) o.mem = ins.x;
      break;
    case IMM.MEMORY_COPY:
      if (ins.x !== null) o.mem = ins.x;
      if (ins.b !== -1) o.srcMem = ins.b;
      break;
    case IMM.LANE:
      o.lane = ins.a;
      break;
    case IMM.SHUFFLE:
      o.lanes = ins.x;
      break;
    case IMM.BR_TABLE:
      o.depths = ins.x;
      break;
    case IMM.SELECT:
      if (ins.x !== null) o.type = ins.x;
      break;
    case IMM.BLOCK:
      if (ins.x !== null) o.result = ins.x;
      break;
    case IMM.IF:
      if (ins.x !== null) o.result = ins.x;
      if (ins.a !== -1) o.blockTypeIdx = ins.a;
      break;
    case IMM.TRY_TABLE:
      o.catches = ins.x;
      break;
  }
  if (ins.pos) {
    o.line = ins.pos.line;
    o.col = ins.pos.col;
    if (ins.pos.file) o.file = ins.pos.file;
  }
  return o;
}

/** A body as lines of text, one instruction each, for debugging. */
export function show(body) {
  return body
    .map((ins) => {
      const { op, line, col, file, ...rest } = plain(ins);
      const imms = Object.values(rest).map((v) => (typeof v === "object" ? JSON.stringify(v, (k, y) => (typeof y === "bigint" ? `${y}n` : y)) : String(v)));
      return [op, ...imms].join(" ") + (line ? `  ;; ${file ? `${file}:` : ""}${line}:${col}` : "");
    })
    .join("\n");
}

const LOCAL_GET = OP["local.get"];
const LOCAL_SET = OP["local.set"];
const LOCAL_TEE = OP["local.tee"];
const GLOBAL_GET = OP["global.get"];
const GLOBAL_SET = OP["global.set"];
const I32_CONST = OP["i32.const"];
const I64_CONST = OP["i64.const"];
const F32_CONST = OP["f32.const"];
const F64_CONST = OP["f64.const"];
const STRING_CONST = OP["string.const"];
const CALL = OP["call"];
const CALL_IMPORT = OP["call_import"];
const REF_FUNC = OP["ref.func"];
const REF_NULL = OP["ref.null"];
const BR = OP["br"];
const BR_IF = OP["br_if"];
const BLOCK = OP["block"];
const LOOP = OP["loop"];
const IF = OP["if"];
const ELSE = OP["else"];
const END = OP["end"];
const SELECT = OP["select"];
const SHUFFLE = OP["i8x16.shuffle"];
const TRY_TABLE = OP["try_table"];
const ARRAY_NEW_FIXED = OP["array.new_fixed"];
const ARRAY_COPY = OP["array.copy"];
const MEMORY_COPY = OP["memory.copy"];

/** The op named, checked to take the kind of immediate given. */
function opOfKind(name, ...kinds) {
  const op = opOf(name);
  if (!kinds.includes(op.imm)) throw new Error(`${name} does not take ${kinds.join(" or ")}`);
  return op.id;
}

/**
 * Instructions by kind, for the emitters. Where an immediate may be left
 * out, it is the same as in the object form: no result type, no memory
 * named (the first), not nullable.
 */
export const I = {
  /** An op with no immediates, by name. */
  op(name) {
    const op = opOf(name);
    switch (op.imm) {
      case IMM.NONE:
      case IMM.FENCE:
      case IMM.LOOP:
      case IMM.SELECT:
      case IMM.BLOCK:
      case IMM.MEMORY:
        return new Ins(op.id);
      case IMM.IF:
        return new Ins(op.id, -1);
      case IMM.MEMORY_COPY:
        return new Ins(op.id, 0, -1);
      default:
        throw new Error(`${name} needs immediates`);
    }
  },
  get: (index) => new Ins(LOCAL_GET, index),
  set: (index) => new Ins(LOCAL_SET, index),
  tee: (index) => new Ins(LOCAL_TEE, index),
  globalGet: (gid) => new Ins(GLOBAL_GET, 0, 0, gid),
  globalSet: (gid) => new Ins(GLOBAL_SET, 0, 0, gid),
  i32: (value) => new Ins(I32_CONST, 0, 0, value),
  i64: (value) => new Ins(I64_CONST, 0, 0, value),
  f32: (value) => new Ins(F32_CONST, 0, 0, value),
  f64: (value) => new Ins(F64_CONST, 0, 0, value),
  /** A constant of the op named: i32.const and the others. */
  num: (name, value) => new Ins(opOfKind(name, IMM.I32, IMM.I64, IMM.F32, IMM.F64), 0, 0, value),
  str: (value) => new Ins(STRING_CONST, 0, 0, value),
  call: (func) => new Ins(CALL, 0, 0, func),
  callImport: (importKey) => new Ins(CALL_IMPORT, 0, 0, importKey),
  refFunc: (func) => new Ins(REF_FUNC, 0, 0, func),
  br: (depth) => new Ins(BR, depth),
  brIf: (depth) => new Ins(BR_IF, depth),
  /** A branch by the i32 on the stack: depths[i], or the last depth when i is past the others. */
  brTable: (depths) => new Ins(OP["br_table"], 0, 0, depths),
  block: (result = null) => new Ins(BLOCK, 0, 0, result ?? null),
  loop: () => new Ins(LOOP),
  if: (result = null) => new Ins(IF, -1, 0, result ?? null),
  else: () => new Ins(ELSE),
  end: () => new Ins(END),
  select: (type = null) => new Ins(SELECT, 0, 0, type ?? null),
  /** An op whose one immediate is a type: struct.new, array.get, call_ref… */
  typed: (name, typeIdx) => new Ins(opOfKind(name, IMM.TYPE), typeIdx),
  /** struct.get or struct.set. */
  field: (name, typeIdx, fieldIdx) => new Ins(opOfKind(name, IMM.TYPE_FIELD), typeIdx, fieldIdx),
  arrayNewFixed: (typeIdx, arity) => new Ins(ARRAY_NEW_FIXED, typeIdx, arity),
  arrayCopy: (typeIdx, srcTypeIdx) => new Ins(ARRAY_COPY, typeIdx, srcTypeIdx ?? typeIdx),
  /** ref.cast or ref.test. */
  cast: (name, typeIdx, nullable = false) => new Ins(opOfKind(name, IMM.CAST), typeIdx, nullable ? 1 : 0),
  refNull: (typeIdx, heap = null) => new Ins(REF_NULL, typeIdx ?? 0, 0, heap ?? null),
  /** A load, a store or an atomic: mem is the memory's index or name. */
  mem: (name, offset, align, mem = null) => {
    if (typeof offset !== "number" || typeof align !== "number") throw new Error(`${name} needs an offset and an alignment`);
    return new Ins(opOfKind(name, IMM.MEMARG, IMM.MEMARG_EXACT), offset, align, mem ?? null);
  },
  /** memory.size, memory.grow or memory.fill. */
  memory: (name, mem = null) => new Ins(opOfKind(name, IMM.MEMORY), 0, 0, mem ?? null),
  memoryCopy: (mem = null, srcMem = null) => new Ins(MEMORY_COPY, 0, srcMem ?? -1, mem ?? null),
  lane: (name, lane) => new Ins(opOfKind(name, IMM.LANE), lane),
  shuffle: (lanes) => new Ins(SHUFFLE, 0, 0, lanes),
  tryTable: (catches) => new Ins(TRY_TABLE, 0, 0, catches),
  /** From the object form, for an op chosen at run time. */
  from: (o) => toIns(o),
};
