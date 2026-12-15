/**
 * The SIMD builtins: 128-bit vectors in six shapes, and masks, which hold
 * the result of comparing two vectors lane by lane. Every builtin is named
 * after its shape, as in i16x8_add_sat. A signed operation has the plain
 * name and its unsigned twin ends in _u: i32x4_lt and i32x4_lt_u.
 */
import { tyBool, tyF32, tyF64, tyI32, tyI64, tyMemSlice, tyVoid } from "./types.js";
import { OPS } from "../wasm/ops.js";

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

// Every builtin's instruction must have an encoding.
for (const [name, spec] of SIMD_BUILTINS) {
  const op = spec.op;
  if (op && !OPS.has(op)) {
    throw new Error(`no SIMD opcode for ${name} (${op})`);
  }
}
