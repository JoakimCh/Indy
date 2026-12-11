export const ARENA_MODULE = "$arena";

// Keep the implementation in ordinary Indy so it runs entirely in Wasm.
// Offsets and the exclusive end use i64 internally to represent the 4 GiB end.
export const ARENA_SOURCE = `
mut start: i64 = 0
mut cursor: i64 = 0
mut limit: i64 = 0

fn init(pages: i32) -> bool
  if start != 0 or pages <= 0
    return false
  let old = memory_grow(pages)
  if old < 0
    return false
  start = i32_i64(old) << 16
  cursor = start
  limit = start + (i32_i64(pages) << 16)
  true

fn alloc(size: i32, alignment: i32) -> i32
  if start == 0 or size <= 0 or alignment <= 0
    return 0
  if (alignment & (alignment - 1)) != 0
    return 0
  let mask = i32_i64(alignment - 1)
  let address = (cursor + mask) & ~mask
  let end = address + i32_i64(size)
  if end > limit
    return 0
  cursor = end
  i64_i32(address)

fn reset()
  cursor = start

fn f32(length: i32) -> i64
  make_slice(length, 4)

fn f64(length: i32) -> i64
  make_slice(length, 8)

fn make_slice(length: i32, stride: i32) -> i64
  if length <= 0 or length > 2147483647 / stride
    return 0
  let address = alloc(length * stride, stride)
  if address == 0
    return 0
  (i32_i64(length) << 32) | (i32_i64(address) & 4294967295)

fn subslice_f32(slice: i64, start_index: i32, length: i32) -> i64
  subslice(slice, start_index, length, 2)

fn subslice_f64(slice: i64, start_index: i32, length: i32) -> i64
  subslice(slice, start_index, length, 3)

fn subslice(slice: i64, start_index: i32, length: i32, shift: i64) -> i64
  let count = i64_i32(slice >> 32)
  if start_index < 0 or start_index > count or length <= 0 or length > count - start_index
    return 0
  let offset = (slice & 4294967295) + (i32_i64(start_index) << shift)
  (i32_i64(length) << 32) | offset

fn offset(slice: i64) -> i32
  i64_i32(slice)
`;
