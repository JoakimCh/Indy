import { tyBool, tyF32, tyI32, tyMemSlice, tyVoid } from "./types.js";

const vector = { kind: "f32x4" };
const mask = { kind: "mask32x4" };

export const SIMD_BUILTINS = new Map([
  ["f32x4_load", { op: "v128.load", params: [tyMemSlice("f32"), tyI32()], returnType: vector, memory: true }],
  ["f32x4_store", { op: "v128.store", params: [tyMemSlice("f32"), tyI32(), vector], returnType: tyVoid(), memory: true }],
  ["f32x4_splat", { op: "f32x4.splat", params: [tyF32()], returnType: vector }],
  ["f32x4_extract_lane", { op: "f32x4.extract_lane", params: [vector, tyI32()], returnType: tyF32(), lane: true }],
  ["f32x4_replace_lane", {
    op: "f32x4.replace_lane", params: [vector, tyI32(), tyF32()], returnType: vector, lane: true,
  }],
  ["f32x4_select", { op: "v128.bitselect", params: [vector, vector, mask], returnType: vector }],
]);

export const SIMD_ARITHMETIC = new Map([["+", "add"], ["-", "sub"], ["*", "mul"], ["/", "div"]]);

for (const op of SIMD_ARITHMETIC.values()) {
  SIMD_BUILTINS.set(`f32x4_${op}`, { op: `f32x4.${op}`, params: [vector, vector], returnType: vector });
}

for (const op of ["eq", "ne", "lt", "le", "gt", "ge"]) {
  SIMD_BUILTINS.set(`f32x4_${op}`, { op: `f32x4.${op}`, params: [vector, vector], returnType: mask });
}

// One vector in, one out, lane by lane.
for (const op of ["sqrt", "abs", "neg", "floor", "ceil", "trunc"]) {
  SIMD_BUILTINS.set(`f32x4_${op}`, { op: `f32x4.${op}`, params: [vector], returnType: vector });
}
for (const op of ["min", "max"]) {
  SIMD_BUILTINS.set(`f32x4_${op}`, { op: `f32x4.${op}`, params: [vector, vector], returnType: vector });
}

// Masks combine lane by lane; any and all ask about the four lanes together.
SIMD_BUILTINS.set("mask32x4_and", { op: "v128.and", params: [mask, mask], returnType: mask });
SIMD_BUILTINS.set("mask32x4_or", { op: "v128.or", params: [mask, mask], returnType: mask });
SIMD_BUILTINS.set("mask32x4_not", { op: "v128.not", params: [mask], returnType: mask });
SIMD_BUILTINS.set("mask32x4_any", { op: "v128.any_true", params: [mask], returnType: tyBool() });
SIMD_BUILTINS.set("mask32x4_all", { op: "i32x4.all_true", params: [mask], returnType: tyBool() });
