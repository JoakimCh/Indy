// Named memories and memory64. Every load and store of a named memory must
// reach that memory and no other: the test writes through Indy and reads
// through a DataView on each exported buffer, and the other way round, for
// every access type, in both builds. Then the bulk operations (size, grow,
// fill, copy, copy_in, copy_out), a shared main memory beside a named one,
// atomics on named memories, a shared named memory, and the same for a memory64 memory with i64 addresses.
//
// memory64 needs Node 24 or newer (Node 22 cannot copy between a 32-bit and
// a 64-bit memory). Under an older Node that part re-runs with a newer one
// if there is one at /opt/node24, and is skipped otherwise.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy } from "../src/indy.js";

const TYPES = {
  i32: { size: 4, get: "getInt32", set: "setInt32", random: () => (Math.random() * 2 ** 32) | 0 },
  u32: { size: 4, get: "getInt32", set: "setInt32", random: () => (Math.random() * 2 ** 32) | 0 },
  i8: { size: 1, get: "getInt8", set: "setInt8", random: () => ((Math.random() * 256) | 0) - 128 },
  u8: { size: 1, get: "getUint8", set: "setUint8", random: () => (Math.random() * 256) | 0 },
  i16: { size: 2, get: "getInt16", set: "setInt16", random: () => ((Math.random() * 65536) | 0) - 32768 },
  u16: { size: 2, get: "getUint16", set: "setUint16", random: () => (Math.random() * 65536) | 0 },
  i64: { size: 8, get: "getBigInt64", set: "setBigInt64", random: () => BigInt.asIntN(64, BigInt(Math.floor(Math.random() * 2 ** 53)) * 4099n) },
  u64: { size: 8, get: "getBigInt64", set: "setBigInt64", random: () => BigInt.asIntN(64, BigInt(Math.floor(Math.random() * 2 ** 53)) * 8191n) },
  f32: { size: 4, get: "getFloat32", set: "setFloat32", random: () => Math.fround((Math.random() - 0.5) * 1e6) },
  f64: { size: 8, get: "getFloat64", set: "setFloat64", random: () => (Math.random() - 0.5) * 1e12 },
};

function accessSource(memory, addr) {
  return Object.keys(TYPES)
    .map((t) => {
      const value = t === "u8" || t === "u16" ? "u32" : t === "i8" || t === "i16" ? "i32" : t;
      return `export fn ${memory}_put_${t}(p: ${addr}, v: ${value})
  ${memory === "main" ? `store_${t}(p, v)` : `${memory}.store_${t}(p, v)`}

export fn ${memory}_get_${t}(p: ${addr}) -> ${value}
  ${memory === "main" ? `load_${t}(p)` : `${memory}.load_${t}(p)`}
`;
    })
    .join("\n");
}

/** Random writes through Indy and through JavaScript, each checked from the other side. */
function checkAccess(e, memory, buffer, wide, label) {
  for (let trial = 0; trial < 400; trial++) {
    const type = Object.keys(TYPES)[trial % Object.keys(TYPES).length];
    const { size, get, set, random } = TYPES[type];
    const p = Math.floor(Math.random() * (65536 - size));
    const addr = wide ? BigInt(p) : p;
    const view = new DataView(buffer());
    const v = random();
    e[`${memory}_put_${type}`](addr, v);
    assert.equal(new DataView(buffer())[get](p, true), v, `${label}: ${memory}.store_${type} at ${p}`);
    const w = random();
    view[set](p, w, true);
    let got = e[`${memory}_get_${type}`](addr);
    // JavaScript sees a u32 as the same bits read as signed.
    if (type === "u32") got = got | 0;
    assert.equal(got, w, `${label}: ${memory}.load_${type} at ${p}`);
  }
}

// --- Two 32-bit memories beside the main one ---
const source = `memory 1
memory scratch 1..4
memory other 1

${accessSource("main", "i32")}
${accessSource("scratch", "i32")}
${accessSource("other", "i32")}

export fn scratch_pages() -> i32
  scratch.size()

export fn scratch_grow(n: i32) -> i32
  scratch.grow(n)

# Fill main, copy it in, move it inside scratch, clear, and copy it back out.
export fn shuffle(n: i32) -> i32
  for i in 0..n
    store_u8(i, u32(i * 3 + 1))
  scratch.copy_in(1000, 0, n)
  scratch.copy(5000, 1000, n)
  scratch.fill(1000, 0, n)
  memory_fill(0, 0, n)
  scratch.copy_out(200, 5000, n)
  mut sum = 0
  for i in 0..n
    sum += i32(load_u8(200 + i)) + i32(scratch.load_u8(1000 + i))
  sum
`;
for (const optimize of [false, true]) {
  const label = optimize ? "optimized" : "debug";
  const { bytes } = compile(source, { optimize });
  const { exports: e } = await instantiateIndy(bytes, () => {});
  assert.ok(e.scratch instanceof WebAssembly.Memory && e.other instanceof WebAssembly.Memory, `${label}: named memories are exported`);
  for (const memory of ["main", "scratch", "other"]) {
    checkAccess(e, memory, () => (memory === "main" ? e.memory : e[memory]).buffer, false, label);
  }
  // A store to one memory leaves the others alone.
  new Uint8Array(e.memory.buffer).fill(0);
  new Uint8Array(e.scratch.buffer).fill(0);
  new Uint8Array(e.other.buffer).fill(0);
  e.scratch_put_i32(64, 12345);
  assert.equal(new DataView(e.memory.buffer).getInt32(64, true), 0, `${label}: main untouched`);
  assert.equal(new DataView(e.other.buffer).getInt32(64, true), 0, `${label}: other untouched`);
  assert.equal(e.main_get_i32(64), 0);
  assert.equal(e.scratch_get_i32(64), 12345);

  assert.equal(e.scratch_pages(), 1);
  assert.equal(e.scratch_grow(2), 1);
  assert.equal(e.scratch_pages(), 3);
  assert.equal(e.scratch_grow(5), -1, `${label}: past the maximum`);
  const n = 50;
  let expected = 0;
  for (let i = 0; i < n; i++) expected += (i * 3 + 1) & 255;
  assert.equal(e.shuffle(n), expected, `${label}: copy_in, copy, fill, copy_out`);
  assert.equal(new Uint8Array(e.scratch.buffer)[5000 + 7], 22);
}

// --- Views and slices of named memories ---
{
  const views = `memory 1
memory scratch 1..4
memory other 1

${Object.keys(TYPES)
  .map((t) => {
    const value = t === "u8" || t === "u16" ? "u32" : t === "i8" || t === "i16" ? "i32" : t;
    return `export fn view_put_${t}(base: i32, i: i32, v: ${value})
  let w = scratch.view_${t}(base)
  w[i] = v

export fn view_get_${t}(base: i32, i: i32) -> ${value}
  let w = scratch.view_${t}(base)
  w[i]

export fn slice_put_${t}(offset: i32, n: i32, i: i32, v: ${value})
  let s = other.slice_${t}(offset, n)
  s[i] = v

export fn slice_get_${t}(offset: i32, n: i32, i: i32) -> ${value}
  let s = other.slice_${t}(offset, n)
  s[i]
`;
  })
  .join("\n")}
# A slice of a named memory passed on, iterated, cut, and loaded as vectors.
fn total(s: scratch.slice_f32) -> f32
  mut sum: f32 = 0.0
  for x in s
    sum += x
  sum

export fn sums(offset: i32, n: i32) -> f32
  let s = scratch.slice_f32(offset, n)
  for i in 0..n
    s[i] = f32(i + 1)
  let doubled = s.sub(4, 4)
  f32x4_store(doubled, 0, f32x4_load(s, 0) * f32x4_splat(2.0))
  total(s[0..4]) * 1000.0 + total(doubled)

export fn outside(offset: i32, n: i32) -> i32
  other.slice_u8(offset, n).len
`;
  for (const optimize of [false, true]) {
    const label = optimize ? "optimized views" : "debug views";
    const { exports: e } = await instantiateIndy(compile(views, { optimize }).bytes, () => {});
    for (let trial = 0; trial < 300; trial++) {
      const type = Object.keys(TYPES)[trial % 10];
      const { size, get, set, random } = TYPES[type];
      const base = Math.floor(Math.random() * 1000) * 8;
      const i = Math.floor(Math.random() * 64);
      const v = random();
      e[`view_put_${type}`](base, i, v);
      assert.equal(new DataView(e.scratch.buffer)[get](base + i * size, true), v, `${label}: scratch.view_${type} write`);
      const w = random();
      new DataView(e.scratch.buffer)[set](base + i * size, w, true);
      let got = e[`view_get_${type}`](base, i);
      if (type === "u32") got |= 0;
      assert.equal(got, w, `${label}: scratch.view_${type} read`);
      const n = 64;
      e[`slice_put_${type}`](base, n, i, v);
      assert.equal(new DataView(e.other.buffer)[get](base + i * size, true), v, `${label}: other.slice_${type} write`);
      new DataView(e.other.buffer)[set](base + i * size, w, true);
      got = e[`slice_get_${type}`](base, n, i);
      if (type === "u32") got |= 0;
      assert.equal(got, w, `${label}: other.slice_${type} read`);
      // An index past the slice's length traps, even inside the memory.
      assert.throws(() => e[`slice_get_${type}`](base, n, n), /are outside 0\.\.|is outside 0\.\./, `${label}: slice bounds`);
    }
    // Nothing reached the main memory.
    assert.ok(new Uint8Array(e.memory.buffer).every((b) => b === 0), `${label}: main memory untouched`);
    assert.equal(e.sums(256, 8), 10000 + (2 + 4 + 6 + 8), `${label}: iterate, cut, pass, and vector loads`);
    assert.deepEqual([...new Float32Array(e.scratch.buffer, 256, 8)], [1, 2, 3, 4, 2, 4, 6, 8]);
    assert.equal(e.outside(65536 - 10, 10), 10);
    assert.throws(() => e.outside(65536 - 10, 11), /other\.slice_u8\(65526, 11\) is outside memory 'other'/, `${label}: a slice past the memory`);
  }
}

// --- A shared main memory and a named one: the imported memory comes first ---
{
  const shared = `memory 1..2 shared
memory scratch 1

export fn put(p: i32, v: i32)
  atomic_store_i32(p, v)
  scratch.store_i32(p, v + 1)

export fn get(p: i32) -> i32
  load_i32(p) * 1000 + scratch.load_i32(p)
`;
  for (const optimize of [false, true]) {
    const { exports: e } = await instantiateIndy(compile(shared, { optimize }).bytes, () => {});
    e.put(8, 4);
    assert.equal(e.get(8), 4005);
    assert.ok(e.memory.buffer instanceof SharedArrayBuffer);
    assert.equal(new DataView(e.scratch.buffer).getInt32(8, true), 5);
  }
}

// --- Atomics on named memories, and a shared named memory ---
// Three memories in a mixed order: the imported ones (main, then the shared
// named one) come first, then the unshared one. Each atomic must reach its own.
{
  const source = `memory 1..2 shared
memory scratch 1
memory counts 1..2 shared

export fn step(p: i32) -> i32
  scratch.atomic_store_i32(p, 5)
  let old = scratch.atomic_add_i32(p, 3)
  let seen = scratch.atomic_cas_i32(p, 8, 20)
  counts.atomic_add_i64(p, i64(old))
  atomic_store_i32(p, 7)
  old * 100 + seen * 10 + scratch.atomic_load_i32(p) % 10

export fn wake(p: i32) -> i32
  counts.atomic_notify(p, 1)
`;
  for (const optimize of [false, true]) {
    const { exports: e } = await instantiateIndy(compile(source, { optimize }).bytes, () => {});
    assert.equal(e.step(16), 580);
    assert.equal(new DataView(e.scratch.buffer).getInt32(16, true), 20, "scratch atomics reach scratch");
    assert.equal(new DataView(e.counts.buffer).getBigInt64(16, true), 5n, "counts atomics reach counts");
    assert.equal(new DataView(e.memory.buffer).getInt32(16, true), 7, "main atomics reach the main memory");
    assert.ok(e.counts.buffer instanceof SharedArrayBuffer, "a shared named memory is shared");
    assert.ok(!(e.scratch.buffer instanceof SharedArrayBuffer));
    assert.equal(e.wake(16), 0, "notify with no waiter wakes none");
  }
  const wat = compile(source).wat;
  assert.match(wat, /\(import "indy:thread" "memory\.counts"/, "the shared named memory is imported as memory.counts");
}

// --- memory64 ---
const wideSource = `memory 1
memory64 big 1..8

${accessSource("big", "i64")}

export fn big_pages() -> i64
  big.size()

export fn big_grow(n: i64) -> i64
  big.grow(n)

export fn shuffle(n: i32) -> i32
  let far: i64 = i64(3) << 16
  for i in 0..n
    store_u8(i, u32(i * 5 + 2))
  big.copy_in(far, 0, n)
  big.copy(100, far, i64(n))
  big.fill(far, 0, i64(n))
  memory_fill(0, 0, n)
  big.copy_out(300, 100, n)
  mut sum = 0
  for i in 0..n
    sum += i32(load_u8(300 + i)) + i32(big.load_u8(far + i64(i)))
  sum
`;
let wideModule = null;
try {
  wideModule = await WebAssembly.compile(compile(wideSource).bytes);
} catch {
  // An engine without memory64, or without copies between a 32-bit and a 64-bit memory.
}
if (!wideModule) {
  const newer = "/opt/node24/bin/node";
  if (existsSync(newer) && !process.env.INDY_MEMORY64_RERUN) {
    const r = spawnSync(newer, [fileURLToPath(import.meta.url)], { stdio: "inherit", env: { ...process.env, INDY_MEMORY64_RERUN: "1" } });
    process.exit(r.status ?? 1);
  }
  console.log(`memories: named memories passed; memory64 skipped, Node ${process.versions.node} cannot run it`);
  process.exit(0);
}
for (const optimize of [false, true]) {
  const label = optimize ? "optimized memory64" : "debug memory64";
  const { exports: e } = await instantiateIndy(compile(wideSource, { optimize }).bytes, () => {});
  assert.equal(e.big_pages(), 1n);
  assert.equal(e.big_grow(3n), 1n, `${label}: grow gives the old size as i64`);
  assert.equal(e.big_pages(), 4n);
  assert.equal(e.big_grow(100n), -1n, `${label}: past the maximum`);
  checkAccess(e, "big", () => e.big.buffer, true, label);
  // An address past 4 GiB traps rather than wrapping around to a low one.
  assert.throws(() => e.big_get_i32(2n ** 32n + 8n), /out of bounds/, `${label}: a far address traps`);
  const n = 40;
  let expected = 0;
  for (let i = 0; i < n; i++) expected += (i * 5 + 2) & 255;
  assert.equal(e.shuffle(n), expected, `${label}: copy_in, copy, fill, copy_out`);
}

// --- A memory64 main memory ---
// load_*, store_*, memory_* and atomics take i64 addresses; a 32-bit named
// memory beside it copies with an i32 count, a memory64 one with an i64 count.
{
  const source = `memory64 1..8
memory scratch 1
memory64 big 1..2

export fn put(p: i64, v: i32)
  store_i32(p, v)

export fn get(p: i64) -> i32
  load_i32(p)

export fn pages() -> i64
  memory_size()

export fn grow(n: i64) -> i64
  memory_grow(n)

export fn shuffle(n: i32) -> i32
  for i in 0..n
    store_i8(i64(i), (i * 5 + 2) & 255)
  memory_copy(4096, 0, i64(n))
  memory_fill(0, 0, i64(n))
  scratch.copy_in(0, 4096, n)
  big.copy_in(64, 4096, i64(n))
  big.copy_out(8192, 64, i64(n))
  scratch.copy_out(16384, 0, n)
  mut sum = 0
  for i in 0..n
    sum += i32(load_u8(8192 + i64(i)) + load_u8(16384 + i64(i)) + load_u8(i64(i)))
  sum

export fn count(p: i64, k: i32) -> i32
  for i in 0..k
    atomic_add_i32(p, 1)
  atomic_cas_i32(p, k, -k)
`;
  for (const optimize of [false, true]) {
    const label = optimize ? "optimized memory64 main" : "debug memory64 main";
    const { exports: e } = await instantiateIndy(compile(source, { optimize }).bytes, () => {});
    e.put(65532n, 0x12345678);
    assert.equal(new DataView(e.memory.buffer).getInt32(65532, true), 0x12345678, `${label}: a store reaches the main memory`);
    new DataView(e.memory.buffer).setInt32(100, -9, true);
    assert.equal(e.get(100n), -9, `${label}: a load reads it`);
    assert.equal(e.pages(), 1n);
    assert.equal(e.grow(3n), 1n, `${label}: grow gives the old size as i64`);
    assert.equal(e.grow(100n), -1n, `${label}: past the maximum`);
    assert.equal(e.pages(), 4n);
    assert.throws(() => e.get(2n ** 32n + 8n), /out of bounds/, `${label}: a far address traps`);
    const n = 40;
    let expected = 0;
    for (let i = 0; i < n; i++) expected += 2 * ((i * 5 + 2) & 255);
    assert.equal(e.shuffle(n), expected, `${label}: copies between all three memories`);
    assert.equal(e.count(256n, 7), 7, `${label}: atomics`);
    assert.equal(new DataView(e.memory.buffer).getInt32(256, true), -7);
  }
  assert.match(compile(source).wat, /\(memory \(export "memory"\) i64 1 8\)/);
}

console.log("memories: all checks passed");
