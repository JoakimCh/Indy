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
