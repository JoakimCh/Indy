import { SLICE_STORAGES } from "./memories.js";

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
  start = i64(old) << 16
  cursor = start
  limit = start + (i64(pages) << 16)
  true

fn alloc(size: i32, alignment: i32) -> i32
  if start == 0 or size <= 0 or alignment <= 0
    return 0
  if (alignment & (alignment - 1)) != 0
    return 0
  let mask = i64(alignment - 1)
  let address = (cursor + mask) & ~mask
  let end = address + i64(size)
  if end > limit
    return 0
  cursor = end
  i32(address)

fn reset()
  cursor = start

fn make_slice(length: i32, stride: i32) -> i64
  if length <= 0 or length > 2147483647 / stride
    return 0
  let address = alloc(length * stride, stride)
  if address == 0
    return 0
  (i64(length) << 32) | (i64(address) & 4294967295)

fn subslice(slice: i64, start_index: i32, length: i32, shift: i64) -> i64
  let count = i32(slice >> 32)
  if start_index < 0 or start_index > count or length <= 0 or length > count - start_index
    return 0
  let offset = (slice & 4294967295) + (i64(start_index) << shift)
  (i64(length) << 32) | offset

fn offset(slice: i64) -> i32
  i32(slice)

# A slice over memory that is already there, such as one another thread made.
fn slice_at(offset: i32, length: i32, stride: i32, name: string) -> i64
  if offset < 0 or length < 0 or i64(offset) + i64(length) * i64(stride) > i64(memory_size()) << 16
    panic("\\{name}(\\{offset}, \\{length}) is outside memory")
  if length == 0
    return 0
  (i64(length) << 32) | i64(offset)
${Object.entries(SLICE_STORAGES).map(([storage, size]) => `
fn slice_${storage}(length: i32) -> i64
  make_slice(length, ${size})

fn at_${storage}(offset: i32, length: i32) -> i64
  slice_at(offset, length, ${size}, "slice_${storage}")

fn subslice_${storage}(slice: i64, start_index: i32, length: i32) -> i64
  subslice(slice, start_index, length, ${Math.log2(size)})
`).join("")}`;
