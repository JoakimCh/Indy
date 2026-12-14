/**
 * The SIMD builtins: 128-bit vectors in six shapes, and masks, which hold
 * the result of comparing two vectors lane by lane. Every builtin is named
 * after its shape, as in i16x8_add_sat. A signed operation has the plain
 * name and its unsigned twin ends in _u: i32x4_lt and i32x4_lt_u.
 */
import { tyBool, tyF32, tyF64, tyI32, tyI64, tyMemSlice, tyVoid } from "./types.js";

/** Lanes, lane type, the mask a comparison gives, and the slices it loads from. */
export const SHAPES = {
  f32x4: { lanes: 4, scalar: tyF32, mask: "mask32x4", float: true, slices: ["f32"] },
  f64x2: { lanes: 2, scalar: tyF64, mask: "mask64x2", float: true, slices: ["f64"] },
  i32x4: { lanes: 4, scalar: tyI32, mask: "mask32x4", slices: ["i32", "u32"] },
  i64x2: { lanes: 2, scalar: tyI64, mask: "mask64x2", slices: ["i64", "u64"] },
  i16x8: { lanes: 8, scalar: tyI32, mask: "mask16x8", slices: ["i16", "u16"] },
  i8x16: { lanes: 16, scalar: tyI32, mask: "mask8x16", slices: ["i8", "u8"] },
};

/** The mask of each lane width, and the instruction that asks whether every lane is set. */
export const MASKS = {
  mask64x2: { allTrue: "i64x2.all_true", bitmask: "i64x2.bitmask" },
  mask32x4: { allTrue: "i32x4.all_true", bitmask: "i32x4.bitmask" },
  mask16x8: { allTrue: "i16x8.all_true", bitmask: "i16x8.bitmask" },
  mask8x16: { allTrue: "i8x16.all_true", bitmask: "i8x16.bitmask" },
};


export const SIMD_BUILTINS = new Map();

const ty = (kind) => ({ kind });
const add = (name, spec) => SIMD_BUILTINS.set(name, spec);

for (const [shape, info] of Object.entries(SHAPES)) {
  const v = ty(shape);
  const mask = ty(info.mask);
  const scalar = info.scalar();
  const int = !info.float;
  const unary = (name, op) => add(`${shape}_${name}`, { op, params: [v], returnType: v });
  const binary = (name, op, result = v) => add(`${shape}_${name}`, { op, params: [v, v], returnType: result });

  add(`${shape}_load`, { op: "v128.load", params: [tyMemSlice(info.slices[0]), tyI32()], returnType: v, memory: true, lanes: info.lanes, slices: info.slices });
  add(`${shape}_store`, { op: "v128.store", params: [tyMemSlice(info.slices[0]), tyI32(), v], returnType: tyVoid(), memory: true, lanes: info.lanes, slices: info.slices });
  add(`${shape}_splat`, { op: `${shape}.splat`, params: [scalar], returnType: v });
  // i8x16 and i16x8 lanes are narrower than an i32: extract sign-extends, or with _u does not.
  const narrow = shape === "i8x16" || shape === "i16x8";
  add(`${shape}_extract_lane`, { op: `${shape}.extract_lane${narrow ? "_s" : ""}`, params: [v, tyI32()], returnType: scalar, lane: true, lanes: info.lanes });
  if (narrow) add(`${shape}_extract_lane_u`, { op: `${shape}.extract_lane_u`, params: [v, tyI32()], returnType: scalar, lane: true, lanes: info.lanes });
  add(`${shape}_replace_lane`, { op: `${shape}.replace_lane`, params: [v, tyI32(), scalar], returnType: v, lane: true, lanes: info.lanes });
  add(`${shape}_select`, { op: "v128.bitselect", params: [v, v, mask], returnType: v });
  // The same 128 bits, read as this shape.
  add(`${shape}_bits`, { op: null, params: [v], returnType: v, anyVector: true });

  binary("add", `${shape}.add`);
  binary("sub", `${shape}.sub`);
  if (shape !== "i8x16") binary("mul", `${shape}.mul`);
  binary("eq", `${shape}.eq`, mask);
  binary("ne", `${shape}.ne`, mask);
  unary("neg", `${shape}.neg`);
  unary("abs", `${shape}.abs`);

  if (info.float) {
    binary("div", `${shape}.div`);
    binary("min", `${shape}.min`);
    binary("max", `${shape}.max`);
    for (const op of ["lt", "le", "gt", "ge"]) binary(op, `${shape}.${op}`, mask);
    for (const op of ["sqrt", "floor", "ceil", "trunc"]) unary(op, `${shape}.${op}`);
    unary("round", `${shape}.nearest`);
  }

  if (int) {
    binary("and", "v128.and");
    binary("or", "v128.or");
    binary("xor", "v128.xor");
    binary("and_not", "v128.andnot");
    unary("not", "v128.not");
    for (const [name, op] of [["shl", "shl"], ["shr", "shr_s"], ["shr_u", "shr_u"]]) {
      add(`${shape}_${name}`, { op: `${shape}.${op}`, params: [v, tyI32()], returnType: v });
    }
    for (const op of ["lt", "le", "gt", "ge"]) {
      binary(op, `${shape}.${op}_s`, mask);
      if (shape !== "i64x2") binary(`${op}_u`, `${shape}.${op}_u`, mask);
    }
    if (shape !== "i64x2") {
      for (const op of ["min", "max"]) {
        binary(op, `${shape}.${op}_s`);
        binary(`${op}_u`, `${shape}.${op}_u`);
      }
    }
    // Every lane at once: are all non-zero, and the sign bit of each, one bit per lane.
    add(`${shape}_all_true`, { op: `${shape}.all_true`, params: [v], returnType: tyBool() });
    add(`${shape}_bitmask`, { op: `${shape}.bitmask`, params: [v], returnType: tyI32() });
  }

  if (narrow) {
    // Saturating arithmetic stops at the ends of the lane's range instead of wrapping.
    binary("add_sat", `${shape}.add_sat_s`);
    binary("add_sat_u", `${shape}.add_sat_u`);
    binary("sub_sat", `${shape}.sub_sat_s`);
    binary("sub_sat_u", `${shape}.sub_sat_u`);
    binary("avgr_u", `${shape}.avgr_u`);
  }
}

// Wider lanes from the low or high half of narrower ones, and narrower
// lanes from two vectors of wider ones, saturating.
for (const [wide, narrow] of [["i16x8", "i8x16"], ["i32x4", "i16x8"], ["i64x2", "i32x4"]]) {
  for (const half of ["low", "high"]) {
    add(`${wide}_extend_${half}`, { op: `${wide}.extend_${half}_${narrow}_s`, params: [ty(narrow)], returnType: ty(wide) });
    add(`${wide}_extend_${half}_u`, { op: `${wide}.extend_${half}_${narrow}_u`, params: [ty(narrow)], returnType: ty(wide) });
  }
  if (wide !== "i64x2") {
    add(`${narrow}_narrow`, { op: `${narrow}.narrow_${wide}_s`, params: [ty(wide), ty(wide)], returnType: ty(narrow) });
    add(`${narrow}_narrow_u`, { op: `${narrow}.narrow_${wide}_u`, params: [ty(wide), ty(wide)], returnType: ty(narrow) });
  }
}

add("i8x16_popcnt", { op: "i8x16.popcnt", params: [ty("i8x16")], returnType: ty("i8x16") });
// Multiplies 16-bit lanes and adds each pair: four 32-bit sums.
add("i32x4_dot_i16x8", { op: "i32x4.dot_i16x8_s", params: [ty("i16x8"), ty("i16x8")], returnType: ty("i32x4") });
// A byte from a, or from b for 16 to 31, for each of the 16 lanes: the lanes are literals.
add("i8x16_shuffle", { op: "i8x16.shuffle", params: [ty("i8x16"), ty("i8x16"), ...Array(16).fill(tyI32())], returnType: ty("i8x16"), shuffle: true });
// The bytes of a picked by the lanes of s, or 0 where a lane of s is 16 or more.
add("i8x16_swizzle", { op: "i8x16.swizzle", params: [ty("i8x16"), ty("i8x16")], returnType: ty("i8x16") });

// Between float and integer lanes, and between the two float shapes.
add("f32x4_convert_i32x4", { op: "f32x4.convert_i32x4_s", params: [ty("i32x4")], returnType: ty("f32x4") });
add("f32x4_convert_i32x4_u", { op: "f32x4.convert_i32x4_u", params: [ty("i32x4")], returnType: ty("f32x4") });
add("i32x4_trunc_sat_f32x4", { op: "i32x4.trunc_sat_f32x4_s", params: [ty("f32x4")], returnType: ty("i32x4") });
add("i32x4_trunc_sat_f32x4_u", { op: "i32x4.trunc_sat_f32x4_u", params: [ty("f32x4")], returnType: ty("i32x4") });
add("f64x2_convert_low_i32x4", { op: "f64x2.convert_low_i32x4_s", params: [ty("i32x4")], returnType: ty("f64x2") });
add("f64x2_promote_low_f32x4", { op: "f64x2.promote_low_f32x4", params: [ty("f32x4")], returnType: ty("f64x2") });
add("f32x4_demote_f64x2", { op: "f32x4.demote_f64x2_zero", params: [ty("f64x2")], returnType: ty("f32x4") });

// Products of the low or high half of two narrower vectors, at the wider
// width, and the sums of neighboring lanes, at the wider width.
for (const [wide, narrow] of [["i16x8", "i8x16"], ["i32x4", "i16x8"], ["i64x2", "i32x4"]]) {
  for (const half of ["low", "high"]) {
    add(`${wide}_extmul_${half}`, { op: `${wide}.extmul_${half}_${narrow}_s`, params: [ty(narrow), ty(narrow)], returnType: ty(wide) });
    add(`${wide}_extmul_${half}_u`, { op: `${wide}.extmul_${half}_${narrow}_u`, params: [ty(narrow), ty(narrow)], returnType: ty(wide) });
  }
  if (wide !== "i64x2") {
    add(`${wide}_extadd_pairwise`, { op: `${wide}.extadd_pairwise_${narrow}_s`, params: [ty(narrow)], returnType: ty(wide) });
    add(`${wide}_extadd_pairwise_u`, { op: `${wide}.extadd_pairwise_${narrow}_u`, params: [ty(narrow)], returnType: ty(wide) });
  }
}
// Fixed-point multiply of Q15 numbers, rounding and saturating.
add("i16x8_q15mulr_sat", { op: "i16x8.q15mulr_sat_s", params: [ty("i16x8"), ty("i16x8")], returnType: ty("i16x8") });
add("i32x4_trunc_sat_f64x2", { op: "i32x4.trunc_sat_f64x2_s_zero", params: [ty("f64x2")], returnType: ty("i32x4") });
add("i32x4_trunc_sat_f64x2_u", { op: "i32x4.trunc_sat_f64x2_u_zero", params: [ty("f64x2")], returnType: ty("i32x4") });
add("f64x2_convert_low_i32x4_u", { op: "f64x2.convert_low_i32x4_u", params: [ty("i32x4")], returnType: ty("f64x2") });
// b < a ? b : a, the way C and JavaScript code often writes min: no NaN or zero-sign rules.
for (const shape of ["f32x4", "f64x2"]) {
  add(`${shape}_pmin`, { op: `${shape}.pmin`, params: [ty(shape), ty(shape)], returnType: ty(shape) });
  add(`${shape}_pmax`, { op: `${shape}.pmax`, params: [ty(shape), ty(shape)], returnType: ty(shape) });
}

// Relaxed SIMD: each is faster than its exact twin on some machine, and
// its result for some inputs depends on the machine. The name says so;
// the compiler never picks one by itself.
for (const shape of ["f32x4", "f64x2"]) {
  const v = ty(shape);
  // a * b + c, rounded once or twice.
  add(`${shape}_relaxed_fma`, { op: `${shape}.relaxed_madd`, params: [v, v, v], returnType: v, relaxed: true });
  add(`${shape}_relaxed_fnma`, { op: `${shape}.relaxed_nmadd`, params: [v, v, v], returnType: v, relaxed: true });
  // The answer for NaN and for 0 against -0 depends on the machine.
  add(`${shape}_relaxed_min`, { op: `${shape}.relaxed_min`, params: [v, v], returnType: v, relaxed: true });
  add(`${shape}_relaxed_max`, { op: `${shape}.relaxed_max`, params: [v, v], returnType: v, relaxed: true });
}
// Lanes of a mask are all ones or all zeros, so these select exactly like _select.
for (const [shape, op] of [["i8x16", "i8x16"], ["i16x8", "i16x8"], ["i32x4", "i32x4"], ["i64x2", "i64x2"], ["f32x4", "i32x4"], ["f64x2", "i64x2"]]) {
  add(`${shape}_relaxed_select`, { op: `${op}.relaxed_laneselect`, params: [ty(shape), ty(shape), ty(SHAPES[shape].mask)], returnType: ty(shape), relaxed: true });
}
// A selector lane from 16 to 127 gives 0 or a byte of a, by machine.
add("i8x16_relaxed_swizzle", { op: "i8x16.relaxed_swizzle", params: [ty("i8x16"), ty("i8x16")], returnType: ty("i8x16"), relaxed: true });
// NaN and lanes out of range give a value that depends on the machine.
add("i32x4_relaxed_trunc_f32x4", { op: "i32x4.relaxed_trunc_f32x4_s", params: [ty("f32x4")], returnType: ty("i32x4"), relaxed: true });
add("i32x4_relaxed_trunc_f32x4_u", { op: "i32x4.relaxed_trunc_f32x4_u", params: [ty("f32x4")], returnType: ty("i32x4"), relaxed: true });
add("i32x4_relaxed_trunc_f64x2", { op: "i32x4.relaxed_trunc_f64x2_s_zero", params: [ty("f64x2")], returnType: ty("i32x4"), relaxed: true });
add("i32x4_relaxed_trunc_f64x2_u", { op: "i32x4.relaxed_trunc_f64x2_u_zero", params: [ty("f64x2")], returnType: ty("i32x4"), relaxed: true });
// -32768 times -32768 gives 32767 or -32768.
add("i16x8_relaxed_q15mulr", { op: "i16x8.relaxed_q15mulr_s", params: [ty("i16x8"), ty("i16x8")], returnType: ty("i16x8"), relaxed: true });
// Byte dot products. Exact while every lane of b is from 0 to 127.
add("i16x8_relaxed_dot_i8x16", { op: "i16x8.relaxed_dot_i8x16_i7x16_s", params: [ty("i8x16"), ty("i8x16")], returnType: ty("i16x8"), relaxed: true });
add("i32x4_relaxed_dot_i8x16_add", { op: "i32x4.relaxed_dot_i8x16_i7x16_add_s", params: [ty("i8x16"), ty("i8x16"), ty("i32x4")], returnType: ty("i32x4"), relaxed: true });

// Masks combine lane by lane; any and all ask about every lane together.
for (const [name, info] of Object.entries(MASKS)) {
  const mask = ty(name);
  add(`${name}_and`, { op: "v128.and", params: [mask, mask], returnType: mask });
  add(`${name}_or`, { op: "v128.or", params: [mask, mask], returnType: mask });
  add(`${name}_not`, { op: "v128.not", params: [mask], returnType: mask });
  add(`${name}_any`, { op: "v128.any_true", params: [mask], returnType: tyBool() });
  add(`${name}_all`, { op: info.allTrue, params: [mask], returnType: tyBool() });
  add(`${name}_bitmask`, { op: info.bitmask, params: [mask], returnType: tyI32() });
}

/** The operators that work between two vectors of one shape. */
export const SIMD_OPERATORS = new Map([["+", "add"], ["-", "sub"], ["*", "mul"], ["/", "div"], ["&", "and"], ["|", "or"], ["^", "xor"]]);

/** The instruction for `a op b` on two vectors of type t, or null. */
export function vectorOperator(op, t) {
  const name = SIMD_OPERATORS.get(op);
  const builtin = name && SIMD_BUILTINS.get(`${t.kind}_${name}`);
  return builtin?.params.length === 2 ? builtin.op : null;
}

/**
 * Opcodes after the 0xfd prefix. Lane and memory instructions, which
 * carry more than the opcode, are encoded by the assembler itself.
 */
export const SIMD_OPCODES = {
  "i8x16.swizzle": 14,
  "i8x16.splat": 15, "i16x8.splat": 16, "i32x4.splat": 17, "i64x2.splat": 18, "f32x4.splat": 19, "f64x2.splat": 20,
  "i8x16.eq": 35, "i8x16.ne": 36, "i8x16.lt_s": 37, "i8x16.lt_u": 38, "i8x16.gt_s": 39, "i8x16.gt_u": 40,
  "i8x16.le_s": 41, "i8x16.le_u": 42, "i8x16.ge_s": 43, "i8x16.ge_u": 44,
  "i16x8.eq": 45, "i16x8.ne": 46, "i16x8.lt_s": 47, "i16x8.lt_u": 48, "i16x8.gt_s": 49, "i16x8.gt_u": 50,
  "i16x8.le_s": 51, "i16x8.le_u": 52, "i16x8.ge_s": 53, "i16x8.ge_u": 54,
  "i32x4.eq": 55, "i32x4.ne": 56, "i32x4.lt_s": 57, "i32x4.lt_u": 58, "i32x4.gt_s": 59, "i32x4.gt_u": 60,
  "i32x4.le_s": 61, "i32x4.le_u": 62, "i32x4.ge_s": 63, "i32x4.ge_u": 64,
  "f32x4.eq": 65, "f32x4.ne": 66, "f32x4.lt": 67, "f32x4.gt": 68, "f32x4.le": 69, "f32x4.ge": 70,
  "f64x2.eq": 71, "f64x2.ne": 72, "f64x2.lt": 73, "f64x2.gt": 74, "f64x2.le": 75, "f64x2.ge": 76,
  "v128.not": 77, "v128.and": 78, "v128.andnot": 79, "v128.or": 80, "v128.xor": 81, "v128.bitselect": 82, "v128.any_true": 83,
  "f32x4.demote_f64x2_zero": 94, "f64x2.promote_low_f32x4": 95,
  "i8x16.abs": 96, "i8x16.neg": 97, "i8x16.popcnt": 98, "i8x16.all_true": 99, "i8x16.bitmask": 100,
  "i8x16.narrow_i16x8_s": 101, "i8x16.narrow_i16x8_u": 102,
  "f32x4.ceil": 103, "f32x4.floor": 104, "f32x4.trunc": 105, "f32x4.nearest": 106,
  "i8x16.shl": 107, "i8x16.shr_s": 108, "i8x16.shr_u": 109, "i8x16.add": 110, "i8x16.add_sat_s": 111, "i8x16.add_sat_u": 112,
  "i8x16.sub": 113, "i8x16.sub_sat_s": 114, "i8x16.sub_sat_u": 115,
  "f64x2.ceil": 116, "f64x2.floor": 117,
  "i8x16.min_s": 118, "i8x16.min_u": 119, "i8x16.max_s": 120, "i8x16.max_u": 121,
  "f64x2.trunc": 122, "i8x16.avgr_u": 123,
  "i16x8.abs": 128, "i16x8.neg": 129, "i16x8.all_true": 131, "i16x8.bitmask": 132,
  "i16x8.narrow_i32x4_s": 133, "i16x8.narrow_i32x4_u": 134,
  "i16x8.extend_low_i8x16_s": 135, "i16x8.extend_high_i8x16_s": 136, "i16x8.extend_low_i8x16_u": 137, "i16x8.extend_high_i8x16_u": 138,
  "i16x8.shl": 139, "i16x8.shr_s": 140, "i16x8.shr_u": 141, "i16x8.add": 142, "i16x8.add_sat_s": 143, "i16x8.add_sat_u": 144,
  "i16x8.sub": 145, "i16x8.sub_sat_s": 146, "i16x8.sub_sat_u": 147,
  "f64x2.nearest": 148,
  "i16x8.mul": 149, "i16x8.min_s": 150, "i16x8.min_u": 151, "i16x8.max_s": 152, "i16x8.max_u": 153, "i16x8.avgr_u": 155,
  "i32x4.abs": 160, "i32x4.neg": 161, "i32x4.all_true": 163, "i32x4.bitmask": 164,
  "i32x4.extend_low_i16x8_s": 167, "i32x4.extend_high_i16x8_s": 168, "i32x4.extend_low_i16x8_u": 169, "i32x4.extend_high_i16x8_u": 170,
  "i32x4.shl": 171, "i32x4.shr_s": 172, "i32x4.shr_u": 173, "i32x4.add": 174, "i32x4.sub": 177, "i32x4.mul": 181,
  "i32x4.min_s": 182, "i32x4.min_u": 183, "i32x4.max_s": 184, "i32x4.max_u": 185, "i32x4.dot_i16x8_s": 186,
  "i64x2.abs": 192, "i64x2.neg": 193, "i64x2.all_true": 195, "i64x2.bitmask": 196,
  "i64x2.extend_low_i32x4_s": 199, "i64x2.extend_high_i32x4_s": 200, "i64x2.extend_low_i32x4_u": 201, "i64x2.extend_high_i32x4_u": 202,
  "i64x2.shl": 203, "i64x2.shr_s": 204, "i64x2.shr_u": 205, "i64x2.add": 206, "i64x2.sub": 209, "i64x2.mul": 213,
  "i64x2.eq": 214, "i64x2.ne": 215, "i64x2.lt_s": 216, "i64x2.gt_s": 217, "i64x2.le_s": 218, "i64x2.ge_s": 219,
  "f32x4.abs": 224, "f32x4.neg": 225, "f32x4.sqrt": 227, "f32x4.add": 228, "f32x4.sub": 229, "f32x4.mul": 230, "f32x4.div": 231,
  "f32x4.min": 232, "f32x4.max": 233,
  "f64x2.abs": 236, "f64x2.neg": 237, "f64x2.sqrt": 239, "f64x2.add": 240, "f64x2.sub": 241, "f64x2.mul": 242, "f64x2.div": 243,
  "f64x2.min": 244, "f64x2.max": 245,
  "i32x4.trunc_sat_f32x4_s": 248, "i32x4.trunc_sat_f32x4_u": 249, "f32x4.convert_i32x4_s": 250, "f32x4.convert_i32x4_u": 251,
  "f64x2.convert_low_i32x4_s": 254, "f64x2.convert_low_i32x4_u": 255,
  "i32x4.trunc_sat_f64x2_s_zero": 252, "i32x4.trunc_sat_f64x2_u_zero": 253,
  "i16x8.extadd_pairwise_i8x16_s": 124, "i16x8.extadd_pairwise_i8x16_u": 125,
  "i32x4.extadd_pairwise_i16x8_s": 126, "i32x4.extadd_pairwise_i16x8_u": 127,
  "i16x8.q15mulr_sat_s": 130,
  "i16x8.extmul_low_i8x16_s": 156, "i16x8.extmul_high_i8x16_s": 157, "i16x8.extmul_low_i8x16_u": 158, "i16x8.extmul_high_i8x16_u": 159,
  "i32x4.extmul_low_i16x8_s": 188, "i32x4.extmul_high_i16x8_s": 189, "i32x4.extmul_low_i16x8_u": 190, "i32x4.extmul_high_i16x8_u": 191,
  "i64x2.extmul_low_i32x4_s": 220, "i64x2.extmul_high_i32x4_s": 221, "i64x2.extmul_low_i32x4_u": 222, "i64x2.extmul_high_i32x4_u": 223,
  "f32x4.pmin": 234, "f32x4.pmax": 235, "f64x2.pmin": 246, "f64x2.pmax": 247,
  // Relaxed SIMD.
  "i8x16.relaxed_swizzle": 0x100,
  "i32x4.relaxed_trunc_f32x4_s": 0x101, "i32x4.relaxed_trunc_f32x4_u": 0x102,
  "i32x4.relaxed_trunc_f64x2_s_zero": 0x103, "i32x4.relaxed_trunc_f64x2_u_zero": 0x104,
  "f32x4.relaxed_madd": 0x105, "f32x4.relaxed_nmadd": 0x106, "f64x2.relaxed_madd": 0x107, "f64x2.relaxed_nmadd": 0x108,
  "i8x16.relaxed_laneselect": 0x109, "i16x8.relaxed_laneselect": 0x10a, "i32x4.relaxed_laneselect": 0x10b, "i64x2.relaxed_laneselect": 0x10c,
  "f32x4.relaxed_min": 0x10d, "f32x4.relaxed_max": 0x10e, "f64x2.relaxed_min": 0x10f, "f64x2.relaxed_max": 0x110,
  "i16x8.relaxed_q15mulr_s": 0x111,
  "i16x8.relaxed_dot_i8x16_i7x16_s": 0x112, "i32x4.relaxed_dot_i8x16_i7x16_add_s": 0x113,
};

/** Lane instructions: the opcode, followed by the lane index. */
export const SIMD_LANE_OPCODES = {
  "i8x16.extract_lane_s": 21, "i8x16.extract_lane_u": 22, "i8x16.replace_lane": 23,
  "i16x8.extract_lane_s": 24, "i16x8.extract_lane_u": 25, "i16x8.replace_lane": 26,
  "i32x4.extract_lane": 27, "i32x4.replace_lane": 28,
  "i64x2.extract_lane": 29, "i64x2.replace_lane": 30,
  "f32x4.extract_lane": 31, "f32x4.replace_lane": 32,
  "f64x2.extract_lane": 33, "f64x2.replace_lane": 34,
};

// Every builtin's instruction must have an encoding.
for (const [name, spec] of SIMD_BUILTINS) {
  const op = spec.op;
  if (op && !(op in SIMD_OPCODES) && !(op in SIMD_LANE_OPCODES) && !["v128.load", "v128.store", "i8x16.shuffle"].includes(op)) {
    throw new Error(`no SIMD opcode for ${name} (${op})`);
  }
}
