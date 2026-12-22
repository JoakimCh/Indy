/**
 * Every Wasm instruction the compiler makes, once: its encoding, what its
 * immediates are, what it takes from the stack and gives back, and whether
 * it is pure. The assembler, the WAT printer and the optimizer's cleanup all
 * read this table, so they cannot disagree about an instruction.
 *
 * An entry is { id, name, prefix, code, head, imm, align, pops, pushes, pure }:
 *   id      the op's number: an instruction's op (see src/compiler/ins.js)
 *   prefix  null, or the byte before the opcode (0xfb GC, 0xfc misc, 0xfd
 *           SIMD, 0xfe threads); after a prefix the opcode is a LEB128 u32
 *   head    the bytes of prefix and opcode
 *   imm     how the immediates are encoded and printed (IMM below)
 *   align   the natural alignment (log2) of a load or store
 *   pops, pushes
 *           how many values it takes and gives; null when that depends on
 *           the instruction (a call, a block, a branch, struct.new)
 *   pure    no effect and no trap: when nothing reads its value, the cleanup
 *           may delete it and what made its operands. Set for the ops the
 *           cleanup has always treated so, and no others; widen it on purpose.
 */

import { u32 } from "./encode.js";

/** Kinds of immediate. */
export const IMM = {
  NONE: "none",
  I32: "i32", // value
  I64: "i64", // value, a BigInt
  F32: "f32", // value
  F64: "f64", // value
  LOCAL: "local", // index
  GLOBAL: "global", // gid
  STRING: "string", // value: the text, read from its global
  FUNC: "func", // func: a function's name
  IMPORT: "import", // importKey: an import's key
  DEPTH: "depth", // depth of a branch
  BR_TABLE: "br table", // depths: one per index, the default last
  TYPE: "type", // typeIdx
  TYPE_FIELD: "type field", // typeIdx, fieldIdx
  TYPE_ARITY: "type arity", // typeIdx, arity
  ARRAY_COPY: "array copy", // typeIdx, srcTypeIdx
  CAST: "cast", // typeIdx, nullable: the opcode is code, or code + 1 when nullable
  REF_NULL: "ref null", // heap ("extern") or typeIdx
  MEMARG: "memarg", // offset, align (else the natural one), mem
  MEMARG_EXACT: "memarg exact", // offset, align as given, mem
  MEMORY: "memory", // mem
  MEMORY_COPY: "memory copy", // mem, srcMem
  LANE: "lane", // lane
  SHUFFLE: "shuffle", // lanes
  SELECT: "select", // type: the typed form for references
  BLOCK: "block", // result
  LOOP: "loop",
  IF: "if", // result or blockTypeIdx
  TRY_TABLE: "try_table", // catches
  FENCE: "fence",
};

/** Every op, by name. */
export const OPS = new Map();
/** Every op, by number. */
export const OP_LIST = [];

function add(name, prefix, code, imm, pops, pushes, extra = {}) {
  if (OPS.has(name)) throw new Error(`op ${name} is listed twice`);
  const head = prefix === null ? [code] : [prefix, ...u32(code)];
  const op = { id: OP_LIST.length, name, prefix, code, head, imm, align: extra.align ?? null, pops, pushes, pure: extra.pure ?? false };
  OPS.set(name, op);
  OP_LIST.push(op);
}

const plain = (name, code, pops, pushes, extra) => add(name, null, code, IMM.NONE, pops, pushes, extra);
const pure = { pure: true };

// --- control ---------------------------------------------------------------
add("unreachable", null, 0x00, IMM.NONE, null, null);
add("block", null, 0x02, IMM.BLOCK, null, null);
add("loop", null, 0x03, IMM.LOOP, null, null);
add("if", null, 0x04, IMM.IF, null, null);
add("else", null, 0x05, IMM.NONE, null, null);
add("try_table", null, 0x1f, IMM.TRY_TABLE, null, null);
add("end", null, 0x0b, IMM.NONE, null, null);
add("br", null, 0x0c, IMM.DEPTH, null, null);
add("br_if", null, 0x0d, IMM.DEPTH, null, null);
add("br_table", null, 0x0e, IMM.BR_TABLE, null, null);
add("return", null, 0x0f, IMM.NONE, null, null);
add("call", null, 0x10, IMM.FUNC, null, null);
add("call_import", null, 0x10, IMM.IMPORT, null, null);
add("return_call", null, 0x12, IMM.FUNC, null, null);
add("call_ref", null, 0x14, IMM.TYPE, null, null);
add("return_call_ref", null, 0x15, IMM.TYPE, null, null);

// --- values ----------------------------------------------------------------
add("drop", null, 0x1a, IMM.NONE, 1, 0);
add("select", null, 0x1b, IMM.SELECT, 3, 1);
add("local.get", null, 0x20, IMM.LOCAL, 0, 1, pure);
add("local.set", null, 0x21, IMM.LOCAL, 1, 0);
add("local.tee", null, 0x22, IMM.LOCAL, 1, 1);
add("global.get", null, 0x23, IMM.GLOBAL, 0, 1, pure);
add("global.set", null, 0x24, IMM.GLOBAL, 1, 0);
add("string.const", null, 0x23, IMM.STRING, 0, 1);
add("i32.const", null, 0x41, IMM.I32, 0, 1, pure);
add("i64.const", null, 0x42, IMM.I64, 0, 1, pure);
add("f32.const", null, 0x43, IMM.F32, 0, 1, pure);
add("f64.const", null, 0x44, IMM.F64, 0, 1, pure);

// --- memory ----------------------------------------------------------------
for (const [name, code, align, pops, pushes] of [
  ["i32.load", 0x28, 2, 1, 1], ["i64.load", 0x29, 3, 1, 1], ["f32.load", 0x2a, 2, 1, 1], ["f64.load", 0x2b, 3, 1, 1],
  ["i32.load8_s", 0x2c, 0, 1, 1], ["i32.load8_u", 0x2d, 0, 1, 1], ["i32.load16_s", 0x2e, 1, 1, 1], ["i32.load16_u", 0x2f, 1, 1, 1],
  ["i64.load8_s", 0x30, 0, 1, 1], ["i64.load8_u", 0x31, 0, 1, 1], ["i64.load16_s", 0x32, 1, 1, 1], ["i64.load16_u", 0x33, 1, 1, 1],
  ["i64.load32_s", 0x34, 2, 1, 1], ["i64.load32_u", 0x35, 2, 1, 1],
  ["i32.store", 0x36, 2, 2, 0], ["i64.store", 0x37, 3, 2, 0], ["f32.store", 0x38, 2, 2, 0], ["f64.store", 0x39, 3, 2, 0],
  ["i32.store8", 0x3a, 0, 2, 0], ["i32.store16", 0x3b, 1, 2, 0],
]) {
  add(name, null, code, IMM.MEMARG, pops, pushes, { align });
}
add("memory.size", null, 0x3f, IMM.MEMORY, 0, 1);
add("memory.grow", null, 0x40, IMM.MEMORY, 1, 1);
add("memory.copy", 0xfc, 0x0a, IMM.MEMORY_COPY, 3, 0);
add("memory.fill", 0xfc, 0x0b, IMM.MEMORY, 3, 0);

// --- numbers ---------------------------------------------------------------
// The cleanup treats these as pure: integer arithmetic that cannot trap,
// comparisons, float arithmetic, and the conversions it knows.
const PURE_NUMERIC = new Set([
  "i32.add", "i32.sub", "i32.mul", "i32.and", "i32.or", "i32.xor", "i32.shl", "i32.shr_s", "i32.shr_u", "i32.rotl", "i32.rotr",
  "i32.eq", "i32.ne", "i32.lt_s", "i32.le_s", "i32.gt_s", "i32.ge_s", "i32.lt_u", "i32.le_u", "i32.gt_u", "i32.ge_u",
  "i64.add", "i64.sub", "i64.mul", "i64.and", "i64.or", "i64.xor", "i64.shl", "i64.shr_s", "i64.shr_u", "i64.rotl", "i64.rotr",
  "i64.eq", "i64.ne", "i64.lt_s", "i64.le_s", "i64.gt_s", "i64.ge_s", "i64.lt_u", "i64.le_u", "i64.gt_u", "i64.ge_u",
  "f64.add", "f64.sub", "f64.mul", "f64.div", "f64.min", "f64.max", "f64.copysign",
  "f64.eq", "f64.ne", "f64.lt", "f64.gt", "f64.le", "f64.ge",
  "f32.add", "f32.sub", "f32.mul", "f32.div", "f32.min", "f32.max", "f32.copysign",
  "f32.eq", "f32.ne", "f32.lt", "f32.gt", "f32.le", "f32.ge",
  "i32.eqz", "i32.clz", "i32.ctz", "i32.popcnt", "i64.eqz", "i64.clz", "i64.ctz", "i64.popcnt",
  "i32.wrap_i64", "i64.extend_i32_s", "i64.extend_i32_u", "i64.reinterpret_f64", "f64.reinterpret_i64",
  "f64.convert_i32_s", "f64.convert_i32_u", "f64.convert_i64_s", "f64.convert_i64_u",
  "f64.promote_f32", "f32.demote_f64",
  "f64.abs", "f64.neg", "f64.ceil", "f64.floor", "f64.trunc", "f64.nearest", "f64.sqrt",
  "f32.convert_i32_s", "f32.convert_i32_u", "f32.convert_i64_s", "f32.convert_i64_u",
  "i32.reinterpret_f32", "f32.reinterpret_i32",
  "f32.abs", "f32.neg", "f32.ceil", "f32.floor", "f32.trunc", "f32.nearest", "f32.sqrt",
]);
const numeric = (name, code, pops) => plain(name, code, pops, 1, PURE_NUMERIC.has(name) ? pure : undefined);
for (const [name, code] of [
  ["i32.eqz", 0x45], ["i64.eqz", 0x50],
  ["i32.clz", 0x67], ["i32.ctz", 0x68], ["i32.popcnt", 0x69], ["i64.clz", 0x79], ["i64.ctz", 0x7a], ["i64.popcnt", 0x7b],
  ["f32.abs", 0x8b], ["f32.neg", 0x8c], ["f32.ceil", 0x8d], ["f32.floor", 0x8e], ["f32.trunc", 0x8f], ["f32.nearest", 0x90], ["f32.sqrt", 0x91],
  ["f64.abs", 0x99], ["f64.neg", 0x9a], ["f64.ceil", 0x9b], ["f64.floor", 0x9c], ["f64.trunc", 0x9d], ["f64.nearest", 0x9e], ["f64.sqrt", 0x9f],
  ["i32.wrap_i64", 0xa7], ["i64.extend_i32_s", 0xac], ["i64.extend_i32_u", 0xad],
  ["f32.convert_i32_s", 0xb2], ["f32.convert_i32_u", 0xb3], ["f32.convert_i64_s", 0xb4], ["f32.convert_i64_u", 0xb5], ["f32.demote_f64", 0xb6],
  ["f64.convert_i32_s", 0xb7], ["f64.convert_i32_u", 0xb8], ["f64.convert_i64_s", 0xb9], ["f64.convert_i64_u", 0xba], ["f64.promote_f32", 0xbb],
  ["i32.reinterpret_f32", 0xbc], ["i64.reinterpret_f64", 0xbd], ["f32.reinterpret_i32", 0xbe], ["f64.reinterpret_i64", 0xbf],
]) {
  numeric(name, code, 1);
}
for (const [name, code] of [
  ["i32.eq", 0x46], ["i32.ne", 0x47], ["i32.lt_s", 0x48], ["i32.lt_u", 0x49], ["i32.gt_s", 0x4a], ["i32.gt_u", 0x4b],
  ["i32.le_s", 0x4c], ["i32.le_u", 0x4d], ["i32.ge_s", 0x4e], ["i32.ge_u", 0x4f],
  ["i64.eq", 0x51], ["i64.ne", 0x52], ["i64.lt_s", 0x53], ["i64.lt_u", 0x54], ["i64.gt_s", 0x55], ["i64.gt_u", 0x56],
  ["i64.le_s", 0x57], ["i64.le_u", 0x58], ["i64.ge_s", 0x59], ["i64.ge_u", 0x5a],
  ["f32.eq", 0x5b], ["f32.ne", 0x5c], ["f32.lt", 0x5d], ["f32.gt", 0x5e], ["f32.le", 0x5f], ["f32.ge", 0x60],
  ["f64.eq", 0x61], ["f64.ne", 0x62], ["f64.lt", 0x63], ["f64.gt", 0x64], ["f64.le", 0x65], ["f64.ge", 0x66],
  ["i32.add", 0x6a], ["i32.sub", 0x6b], ["i32.mul", 0x6c], ["i32.div_s", 0x6d], ["i32.div_u", 0x6e], ["i32.rem_s", 0x6f], ["i32.rem_u", 0x70],
  ["i32.and", 0x71], ["i32.or", 0x72], ["i32.xor", 0x73], ["i32.shl", 0x74], ["i32.shr_s", 0x75], ["i32.shr_u", 0x76], ["i32.rotl", 0x77], ["i32.rotr", 0x78],
  ["i64.add", 0x7c], ["i64.sub", 0x7d], ["i64.mul", 0x7e], ["i64.div_s", 0x7f], ["i64.div_u", 0x80], ["i64.rem_s", 0x81], ["i64.rem_u", 0x82],
  ["i64.and", 0x83], ["i64.or", 0x84], ["i64.xor", 0x85], ["i64.shl", 0x86], ["i64.shr_s", 0x87], ["i64.shr_u", 0x88], ["i64.rotl", 0x89], ["i64.rotr", 0x8a],
  ["f32.add", 0x92], ["f32.sub", 0x93], ["f32.mul", 0x94], ["f32.div", 0x95], ["f32.min", 0x96], ["f32.max", 0x97], ["f32.copysign", 0x98],
  ["f64.add", 0xa0], ["f64.sub", 0xa1], ["f64.mul", 0xa2], ["f64.div", 0xa3], ["f64.min", 0xa4], ["f64.max", 0xa5], ["f64.copysign", 0xa6],
]) {
  numeric(name, code, 2);
}
for (const [name, code] of [
  ["i32.trunc_sat_f32_s", 0x00], ["i32.trunc_sat_f32_u", 0x01], ["i32.trunc_sat_f64_s", 0x02], ["i32.trunc_sat_f64_u", 0x03],
  ["i64.trunc_sat_f32_s", 0x04], ["i64.trunc_sat_f32_u", 0x05], ["i64.trunc_sat_f64_s", 0x06], ["i64.trunc_sat_f64_u", 0x07],
]) {
  add(name, 0xfc, code, IMM.NONE, 1, 1);
}

// --- references and GC -----------------------------------------------------
add("ref.null", null, 0xd0, IMM.REF_NULL, 0, 1);
add("ref.is_null", null, 0xd1, IMM.NONE, 1, 1);
add("ref.func", null, 0xd2, IMM.FUNC, 0, 1);
add("ref.eq", null, 0xd3, IMM.NONE, 2, 1);
add("ref.as_non_null", null, 0xd4, IMM.NONE, 1, 1);
add("struct.new", 0xfb, 0x00, IMM.TYPE, null, 1);
add("struct.get", 0xfb, 0x02, IMM.TYPE_FIELD, 1, 1);
add("struct.set", 0xfb, 0x05, IMM.TYPE_FIELD, 2, 0);
add("array.new", 0xfb, 0x06, IMM.TYPE, 2, 1);
add("array.new_default", 0xfb, 0x07, IMM.TYPE, 1, 1);
add("array.new_fixed", 0xfb, 0x08, IMM.TYPE_ARITY, null, 1);
add("array.get", 0xfb, 0x0b, IMM.TYPE, 2, 1);
add("array.set", 0xfb, 0x0e, IMM.TYPE, 3, 0);
add("array.len", 0xfb, 0x0f, IMM.NONE, 1, 1);
add("array.fill", 0xfb, 0x10, IMM.TYPE, 4, 0);
add("array.copy", 0xfb, 0x11, IMM.ARRAY_COPY, 5, 0);
add("ref.test", 0xfb, 0x14, IMM.CAST, 1, 1);
add("ref.cast", 0xfb, 0x16, IMM.CAST, 1, 1);
add("any.convert_extern", 0xfb, 0x1a, IMM.NONE, 1, 1);
add("extern.convert_any", 0xfb, 0x1b, IMM.NONE, 1, 1);

// --- threads ---------------------------------------------------------------
for (const [name, code, pops, pushes] of [
  ["memory.atomic.notify", 0x00, 2, 1], ["memory.atomic.wait32", 0x01, 3, 1], ["memory.atomic.wait64", 0x02, 3, 1],
  ["i32.atomic.load", 0x10, 1, 1], ["i64.atomic.load", 0x11, 1, 1], ["i32.atomic.store", 0x17, 2, 0], ["i64.atomic.store", 0x18, 2, 0],
  ["i32.atomic.rmw.add", 0x1e, 2, 1], ["i64.atomic.rmw.add", 0x1f, 2, 1], ["i32.atomic.rmw.sub", 0x25, 2, 1], ["i64.atomic.rmw.sub", 0x26, 2, 1],
  ["i32.atomic.rmw.and", 0x2c, 2, 1], ["i64.atomic.rmw.and", 0x2d, 2, 1], ["i32.atomic.rmw.or", 0x33, 2, 1], ["i64.atomic.rmw.or", 0x34, 2, 1],
  ["i32.atomic.rmw.xor", 0x3a, 2, 1], ["i64.atomic.rmw.xor", 0x3b, 2, 1], ["i32.atomic.rmw.xchg", 0x41, 2, 1], ["i64.atomic.rmw.xchg", 0x42, 2, 1],
  ["i32.atomic.rmw.cmpxchg", 0x48, 3, 1], ["i64.atomic.rmw.cmpxchg", 0x49, 3, 1],
]) {
  add(name, 0xfe, code, IMM.MEMARG_EXACT, pops, pushes);
}
add("atomic.fence", 0xfe, 0x03, IMM.FENCE, 0, 0);

// --- SIMD ------------------------------------------------------------------
add("v128.load", 0xfd, 0x00, IMM.MEMARG_EXACT, 1, 1);
add("v128.store", 0xfd, 0x0b, IMM.MEMARG_EXACT, 2, 0);
add("i8x16.shuffle", 0xfd, 13, IMM.SHUFFLE, 2, 1);
for (const [name, code, pops] of [
  ["i8x16.extract_lane_s", 21, 1], ["i8x16.extract_lane_u", 22, 1], ["i8x16.replace_lane", 23, 2],
  ["i16x8.extract_lane_s", 24, 1], ["i16x8.extract_lane_u", 25, 1], ["i16x8.replace_lane", 26, 2],
  ["i32x4.extract_lane", 27, 1], ["i32x4.replace_lane", 28, 2], ["i64x2.extract_lane", 29, 1], ["i64x2.replace_lane", 30, 2],
  ["f32x4.extract_lane", 31, 1], ["f32x4.replace_lane", 32, 2], ["f64x2.extract_lane", 33, 1], ["f64x2.replace_lane", 34, 2],
]) {
  add(name, 0xfd, code, IMM.LANE, pops, 1);
}

/** What a SIMD op with no immediate takes, from its name. */
function simdPops(name) {
  if (/bitselect|laneselect|relaxed_n?madd|_add_s$/.test(name)) return 3;
  if (/splat|\.not$|abs|neg|popcnt|sqrt|ceil|floor|\.trunc$|nearest|any_true|all_true|bitmask|extend_|convert|demote|promote|trunc_sat|relaxed_trunc|extadd_pairwise/.test(name)) return 1;
  return 2;
}
for (const [name, code] of [
  ["i8x16.swizzle", 14], ["i8x16.splat", 15], ["i16x8.splat", 16], ["i32x4.splat", 17], ["i64x2.splat", 18], ["f32x4.splat", 19], ["f64x2.splat", 20],
  ["i8x16.eq", 35], ["i8x16.ne", 36], ["i8x16.lt_s", 37], ["i8x16.lt_u", 38], ["i8x16.gt_s", 39], ["i8x16.gt_u", 40],
  ["i8x16.le_s", 41], ["i8x16.le_u", 42], ["i8x16.ge_s", 43], ["i8x16.ge_u", 44],
  ["i16x8.eq", 45], ["i16x8.ne", 46], ["i16x8.lt_s", 47], ["i16x8.lt_u", 48], ["i16x8.gt_s", 49], ["i16x8.gt_u", 50],
  ["i16x8.le_s", 51], ["i16x8.le_u", 52], ["i16x8.ge_s", 53], ["i16x8.ge_u", 54],
  ["i32x4.eq", 55], ["i32x4.ne", 56], ["i32x4.lt_s", 57], ["i32x4.lt_u", 58], ["i32x4.gt_s", 59], ["i32x4.gt_u", 60],
  ["i32x4.le_s", 61], ["i32x4.le_u", 62], ["i32x4.ge_s", 63], ["i32x4.ge_u", 64],
  ["f32x4.eq", 65], ["f32x4.ne", 66], ["f32x4.lt", 67], ["f32x4.gt", 68], ["f32x4.le", 69], ["f32x4.ge", 70],
  ["f64x2.eq", 71], ["f64x2.ne", 72], ["f64x2.lt", 73], ["f64x2.gt", 74], ["f64x2.le", 75], ["f64x2.ge", 76],
  ["v128.not", 77], ["v128.and", 78], ["v128.andnot", 79], ["v128.or", 80], ["v128.xor", 81], ["v128.bitselect", 82], ["v128.any_true", 83],
  ["f32x4.demote_f64x2_zero", 94], ["f64x2.promote_low_f32x4", 95],
  ["i8x16.abs", 96], ["i8x16.neg", 97], ["i8x16.popcnt", 98], ["i8x16.all_true", 99], ["i8x16.bitmask", 100],
  ["i8x16.narrow_i16x8_s", 101], ["i8x16.narrow_i16x8_u", 102],
  ["f32x4.ceil", 103], ["f32x4.floor", 104], ["f32x4.trunc", 105], ["f32x4.nearest", 106],
  ["i8x16.shl", 107], ["i8x16.shr_s", 108], ["i8x16.shr_u", 109], ["i8x16.add", 110], ["i8x16.add_sat_s", 111], ["i8x16.add_sat_u", 112],
  ["i8x16.sub", 113], ["i8x16.sub_sat_s", 114], ["i8x16.sub_sat_u", 115], ["f64x2.ceil", 116], ["f64x2.floor", 117],
  ["i8x16.min_s", 118], ["i8x16.min_u", 119], ["i8x16.max_s", 120], ["i8x16.max_u", 121], ["f64x2.trunc", 122], ["i8x16.avgr_u", 123],
  ["i16x8.extadd_pairwise_i8x16_s", 124], ["i16x8.extadd_pairwise_i8x16_u", 125], ["i32x4.extadd_pairwise_i16x8_s", 126], ["i32x4.extadd_pairwise_i16x8_u", 127],
  ["i16x8.abs", 128], ["i16x8.neg", 129], ["i16x8.q15mulr_sat_s", 130], ["i16x8.all_true", 131], ["i16x8.bitmask", 132],
  ["i16x8.narrow_i32x4_s", 133], ["i16x8.narrow_i32x4_u", 134],
  ["i16x8.extend_low_i8x16_s", 135], ["i16x8.extend_high_i8x16_s", 136], ["i16x8.extend_low_i8x16_u", 137], ["i16x8.extend_high_i8x16_u", 138],
  ["i16x8.shl", 139], ["i16x8.shr_s", 140], ["i16x8.shr_u", 141], ["i16x8.add", 142], ["i16x8.add_sat_s", 143], ["i16x8.add_sat_u", 144],
  ["i16x8.sub", 145], ["i16x8.sub_sat_s", 146], ["i16x8.sub_sat_u", 147], ["f64x2.nearest", 148], ["i16x8.mul", 149],
  ["i16x8.min_s", 150], ["i16x8.min_u", 151], ["i16x8.max_s", 152], ["i16x8.max_u", 153], ["i16x8.avgr_u", 155],
  ["i16x8.extmul_low_i8x16_s", 156], ["i16x8.extmul_high_i8x16_s", 157], ["i16x8.extmul_low_i8x16_u", 158], ["i16x8.extmul_high_i8x16_u", 159],
  ["i32x4.abs", 160], ["i32x4.neg", 161], ["i32x4.all_true", 163], ["i32x4.bitmask", 164],
  ["i32x4.extend_low_i16x8_s", 167], ["i32x4.extend_high_i16x8_s", 168], ["i32x4.extend_low_i16x8_u", 169], ["i32x4.extend_high_i16x8_u", 170],
  ["i32x4.shl", 171], ["i32x4.shr_s", 172], ["i32x4.shr_u", 173], ["i32x4.add", 174], ["i32x4.sub", 177], ["i32x4.mul", 181],
  ["i32x4.min_s", 182], ["i32x4.min_u", 183], ["i32x4.max_s", 184], ["i32x4.max_u", 185], ["i32x4.dot_i16x8_s", 186],
  ["i32x4.extmul_low_i16x8_s", 188], ["i32x4.extmul_high_i16x8_s", 189], ["i32x4.extmul_low_i16x8_u", 190], ["i32x4.extmul_high_i16x8_u", 191],
  ["i64x2.abs", 192], ["i64x2.neg", 193], ["i64x2.all_true", 195], ["i64x2.bitmask", 196],
  ["i64x2.extend_low_i32x4_s", 199], ["i64x2.extend_high_i32x4_s", 200], ["i64x2.extend_low_i32x4_u", 201], ["i64x2.extend_high_i32x4_u", 202],
  ["i64x2.shl", 203], ["i64x2.shr_s", 204], ["i64x2.shr_u", 205], ["i64x2.add", 206], ["i64x2.sub", 209], ["i64x2.mul", 213],
  ["i64x2.eq", 214], ["i64x2.ne", 215], ["i64x2.lt_s", 216], ["i64x2.gt_s", 217], ["i64x2.le_s", 218], ["i64x2.ge_s", 219],
  ["i64x2.extmul_low_i32x4_s", 220], ["i64x2.extmul_high_i32x4_s", 221], ["i64x2.extmul_low_i32x4_u", 222], ["i64x2.extmul_high_i32x4_u", 223],
  ["f32x4.abs", 224], ["f32x4.neg", 225], ["f32x4.sqrt", 227], ["f32x4.add", 228], ["f32x4.sub", 229], ["f32x4.mul", 230], ["f32x4.div", 231],
  ["f32x4.min", 232], ["f32x4.max", 233], ["f32x4.pmin", 234], ["f32x4.pmax", 235],
  ["f64x2.abs", 236], ["f64x2.neg", 237], ["f64x2.sqrt", 239], ["f64x2.add", 240], ["f64x2.sub", 241], ["f64x2.mul", 242], ["f64x2.div", 243],
  ["f64x2.min", 244], ["f64x2.max", 245], ["f64x2.pmin", 246], ["f64x2.pmax", 247],
  ["i32x4.trunc_sat_f32x4_s", 248], ["i32x4.trunc_sat_f32x4_u", 249], ["f32x4.convert_i32x4_s", 250], ["f32x4.convert_i32x4_u", 251],
  ["i32x4.trunc_sat_f64x2_s_zero", 252], ["i32x4.trunc_sat_f64x2_u_zero", 253], ["f64x2.convert_low_i32x4_s", 254], ["f64x2.convert_low_i32x4_u", 255],
  // Relaxed SIMD.
  ["i8x16.relaxed_swizzle", 0x100], ["i32x4.relaxed_trunc_f32x4_s", 0x101], ["i32x4.relaxed_trunc_f32x4_u", 0x102],
  ["i32x4.relaxed_trunc_f64x2_s_zero", 0x103], ["i32x4.relaxed_trunc_f64x2_u_zero", 0x104],
  ["f32x4.relaxed_madd", 0x105], ["f32x4.relaxed_nmadd", 0x106], ["f64x2.relaxed_madd", 0x107], ["f64x2.relaxed_nmadd", 0x108],
  ["i8x16.relaxed_laneselect", 0x109], ["i16x8.relaxed_laneselect", 0x10a], ["i32x4.relaxed_laneselect", 0x10b], ["i64x2.relaxed_laneselect", 0x10c],
  ["f32x4.relaxed_min", 0x10d], ["f32x4.relaxed_max", 0x10e], ["f64x2.relaxed_min", 0x10f], ["f64x2.relaxed_max", 0x110],
  ["i16x8.relaxed_q15mulr_s", 0x111], ["i16x8.relaxed_dot_i8x16_i7x16_s", 0x112], ["i32x4.relaxed_dot_i8x16_i7x16_add_s", 0x113],
]) {
  add(name, 0xfd, code, IMM.NONE, simdPops(name), 1);
}

/** The op named, or an error naming it. */
export function opOf(name) {
  const op = OPS.get(name);
  if (!op) throw new Error(`unencoded instruction ${name}`);
  return op;
}

/** Each op's number, by name. */
export const OP = Object.freeze(Object.fromEntries(OP_LIST.map((op) => [op.name, op.id])));
