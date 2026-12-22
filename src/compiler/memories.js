/** Named memories: `memory scratch 1..N` and `memory64 big 1..N` beside the main one. */

export const SLICE_STORAGES = { i8: 1, u8: 1, i16: 2, u16: 2, i32: 4, u32: 4, i64: 8, u64: 8, f32: 4, f64: 8 };

/** The library module that makes a named memory's slices: slice_f32(offset, length) and the rest, checked against its size. */
export function memoryModuleSource(name) {
  return `
fn slice_at(offset: i32, length: i32, stride: i32, kind: string) -> i64
  if offset < 0 or length < 0 or i64(offset) + i64(length) * i64(stride) > i64(${name}.size()) << 16
    panic("${name}.\\{kind}(\\{offset}, \\{length}) is outside memory '${name}'")
  if length == 0
    return 0
  (i64(length) << 32) | i64(offset)
${Object.entries(SLICE_STORAGES).map(([storage, size]) => `
fn at_${storage}(offset: i32, length: i32) -> i64
  slice_at(offset, length, ${size}, "slice_${storage}")
`).join("")}`;
}

/** Every method a named memory has, for the editor. */
export function namedMemoryMethods(wide = false) {
  const types = ["i32", "u8", "u16", "i8", "i16", "i64", "u32", "u64", "f32", "f64"];
  const views = wide ? [] : Object.keys(SLICE_STORAGES).flatMap((t) => [`view_${t}`, `slice_${t}`]);
  const atomics = ["i32", "i64"].flatMap((w) => ["load", "store", "add", "sub", "and", "or", "xor", "swap", "cas", "wait"].map((op) => `atomic_${op}_${w}`));
  return [...types.flatMap((t) => [`load_${t}`, `store_${t}`]), "size", "grow", "fill", "copy", "copy_in", "copy_out", ...views, ...atomics, "atomic_notify"];
}
