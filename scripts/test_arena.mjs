import assert from "node:assert/strict";
import Indy, { compile, instantiateIndy, COMPILE_OPTIONS } from "../src/indy.js";
import { load } from "../src/indy-runtime.js";

const source = `
profile systems
memory 1..4

export fn reserve(pages: i32) -> bool
  arena_init(pages)

export fn allocate(bytes: i32, alignment: i32) -> i32
  arena_alloc(bytes, alignment)

export fn reset()
  arena_reset()
`;

for (const optimize of [true, false]) {
  const compiled = compile(source, { optimize });
  assert.equal(compiled.profile, "systems");
  assert.deepEqual(compiled.neededEnv, []);
  assert(WebAssembly.validate(compiled.bytes, COMPILE_OPTIONS));
  const { exports: wasm } = await instantiateIndy(compiled.bytes);
  const page = 65_536;
  assert.equal(wasm.allocate(1, 1), 0);
  wasm.reset();
  assert.equal(wasm.reserve(0), 0);
  assert.equal(wasm.reserve(4), 0);
  new Uint8Array(wasm.memory.buffer)[0] = 123;
  assert.equal(wasm.memory.grow(1), 1);
  new Uint8Array(wasm.memory.buffer)[page] = 45;
  assert.equal(wasm.reserve(1), 1);
  assert.equal(wasm.reserve(1), 0);
  assert.equal(wasm.memory.buffer.byteLength, 3 * page);
  assert.equal(wasm.allocate(1, 3), 0);
  assert.equal(wasm.allocate(0, 1), 0);
  assert.equal(wasm.allocate(-1, 1), 0);
  assert.equal(wasm.allocate(1, -1), 0);
  assert.equal(wasm.allocate(1, 0), 0);
  assert.equal(wasm.allocate(2147483647, 1), 0);
  assert.equal(wasm.allocate(1, 1073741824), 0);
  assert.equal(wasm.allocate(3, 1), 2 * page);
  assert.equal(wasm.allocate(1, 16), 2 * page + 16);
  assert.equal(wasm.allocate(1, 1), 2 * page + 17);
  const raw = new Uint8Array(wasm.memory.buffer);
  assert.equal(raw[0], 123);
  assert.equal(raw[page], 45);
  raw[2 * page] = 67;
  wasm.reset();
  assert.equal(wasm.allocate(page, 1), 2 * page);
  assert.equal(raw[2 * page], 67);
  wasm.memory.grow(1);
  assert.equal(wasm.allocate(1, 1), 0);
}

const classic = "memory 1..2\nexport fn capacity() -> i32\n  memory_size()\n";
assert.equal(compile(classic).profile, "standard");
assert.deepEqual(compile("profile standard\n" + classic, { lines: false }).bytes, compile(classic, { lines: false }).bytes);
assert.deepEqual(compile("profile systems\n" + classic, { lines: false }).bytes, compile(classic, { lines: false }).bytes);
assert.throws(() => compile("profile other\n" + classic), /unknown profile 'other'/);
assert.equal((await Indy(source)).profile, "systems");

const compiled = compile(source);
const url = "data:application/wasm;base64," + Buffer.from(compiled.bytes).toString("base64");
const slim = await load(url);
assert.equal(slim.reserve(1), 1);
assert.equal(slim.allocate(4, 4), 65536);

const importer = { file: "/app/main.indy", readFile: () => "pub fn take() -> i32\n  arena_alloc(4, 4)\n" };
const imported = "import helper\n";
assert.throws(() => compile(imported, importer), (error) => {
  assert.equal(error.span.file, "/app/helper.indy");
  return /requires 'profile systems'/.test(error.message);
});
const usingImport = compile("profile systems\n" + imported + "memory 1..2\nexport fn run() -> i32\n  arena_init(1)\n  helper.take()\n", importer);
assert.equal((await instantiateIndy(usingImport.bytes)).exports.run(), 65536);
assert.throws(() => compile(imported, {
  ...importer,
  readFile: () => "profile systems\npub fn take() -> i32\n  1\n",
}), /profile belongs to the entry file/);

const slices = `
profile systems
memory 1..2
extern fn index(n: i32) -> i32

fn put_and_read(samples: slice_f32, i: i32) -> f64
  samples[0] = 1.00000001
  samples[index(i)] += 0.25
  samples[0]

export fn access(i: i32) -> f64
  arena_init(1)
  arena_reset()
  let one = arena_f32(1)
  let adjacent = arena_f32(1)
  adjacent[0] = 123.0
  put_and_read(one, i)

export fn write(i: i32)
  arena_reset()
  let one = arena_f32(1)
  one[i] = 9.0

export fn empty_lengths() -> i32
  arena_reset()
  let zero = arena_f32(0)
  let negative = arena_f32(-1)
  let huge = arena_f32(2147483647)
  let full = arena_f32(16384)
  let exhausted = arena_f32(1)
  zero.len + negative.len + huge.len + full.len + exhausted.len
`;

for (const optimize of [true, false]) {
  const { bytes, neededEnv } = compile(slices, { optimize });
  const seen = [];
  const instance = await instantiateIndy(bytes, null, neededEnv, {
    index(i) { seen.push(i); return i; },
  });
  const wasm = instance.exports;
  assert.equal(wasm.access(0), 1.25);
  assert.throws(() => wasm.access(1), WebAssembly.RuntimeError);
  assert.throws(() => wasm.access(-1), WebAssembly.RuntimeError);
  assert.throws(() => wasm.write(1), WebAssembly.RuntimeError);
  assert.deepEqual(seen, [0, 1, -1]);
  assert.equal(new Float32Array(wasm.memory.buffer, 65540, 1)[0], 123);
  assert.equal(wasm.empty_lengths(), 16384);
}
assert.throws(() => compile("fn f(x: slice_f32) -> i32\n  x.len\n"), /slice_f32 requires 'profile systems'/);
assert.throws(() => compile("profile systems\nexport fn f(x: slice_f32) -> i32\n  x.len\n"), /slice_f32 cannot cross the JavaScript boundary directly/);
assert.throws(() => compile("fn f(x: slice_f64) -> i32\n  x.len\n"), /slice_f64 requires 'profile systems'/);

const doubles = `
profile systems
memory 1..2

export fn preserve() -> f64
  arena_init(1)
  arena_reset()
  let s = arena_f64(4)
  let tail = subslice_f64(s, 2, 2)
  for i in 0..tail.len / 2
    tail[i * 2 + 1] = 1.00000001
  if slice_offset(tail) - slice_offset(s) != 16
    return 0.0
  s[3]
`;
for (const optimize of [true, false]) {
  const built = compile(doubles, { optimize });
  assert(!built.ir.functions.some(({ name }) => name === "$arena.f32" || name === "$arena.subslice_f32"));
  const { exports: wasm } = await instantiateIndy(built.bytes);
  assert.equal(wasm.preserve(), 1.00000001);
}

const ranges = `
profile systems
memory 1..2
extern fn observe(i: i32) -> i32

export fn segment(start: i32, count: i32) -> i32
  arena_init(1)
  arena_reset()
  let all = arena_f32(4)
  let part = subslice_f32(all, start, count)
  if part.len == 0
    return slice_offset(part)
  part[0] = 18.0
  if all[start] != 18.0
    return -1
  slice_offset(part) - slice_offset(all) + 1

export fn folded() -> f64
  arena_reset()
  let s = arena_f32(12)
  for i in 0..s.len
    s[i] = 0.0
  for i in 0..s.len / 4
    s[i * 4 + 3] = i32_f64(i)
    s[i * 4 + 3] += 2.0
  mut sum = 0.0
  for i in 1..s.len - 1
    sum += s[i + 1]
  sum

export fn wrong_lane()
  arena_reset()
  let s = arena_f32(4)
  for i in 0..s.len / 4
    observe(i)
    s[i * 4 + 4] = 1.0

export fn changed_index()
  arena_reset()
  let s = arena_f32(1)
  for i in 0..s.len
    observe(i)
    i += 1
    s[i] = 1.0

export fn changed_slice()
  arena_reset()
  mut s = arena_f32(2)
  for i in 0..s.len
    observe(i)
    s = subslice_f32(s, 0, 1)
    s[i] = 1.0

export fn other_slice()
  arena_reset()
  let s = arena_f32(2)
  let other = arena_f32(1)
  for i in 0..s.len
    observe(i)
    other[i] = 1.0

export fn shadowed_index()
  arena_reset()
  let s = arena_f32(1)
  for i in 0..s.len
    for i in 7..8
      observe(i)
      s[i] = 1.0

export fn negative_start()
  arena_reset()
  let s = arena_f32(1)
  for i in -1..s.len
    observe(i)
    s[i] = 1.0
`;

for (const optimize of [true, false]) {
  const { bytes, neededEnv, ir } = compile(ranges, { optimize });
  const trace = [];
  const { exports: wasm } = await instantiateIndy(bytes, null, neededEnv, {
    observe(i) { trace.push(i); return i; },
  });
  for (const start of [-1, 0, 1, 2, 3, 4, 5, 2147483647]) {
    for (const count of [-1, 0, 1, 2, 3, 4, 5, 2147483647]) {
      const expected = start >= 0 && count > 0 && count <= 4 - start ? start * 4 + 1 : 0;
      assert.equal(wasm.segment(start, count), expected, `${start}, ${count}`);
    }
  }
  assert.equal(wasm.folded(), 9);
  const fold = ir.functions.find(({ name }) => name === "folded").body;
  assert.equal(fold.some(({ op }) => op === "i32.ge_u"), !optimize);
  assert.equal(fold.some(({ op, offset }) => op === "f32.store" && offset === 12), optimize);
  for (const [name, expected] of [
    ["wrong_lane", [0]], ["changed_index", [0]], ["changed_slice", [0, 1]], ["other_slice", [0, 1]],
    ["shadowed_index", [7]], ["negative_start", [-1]],
  ]) {
    trace.length = 0;
    assert.throws(() => wasm[name](), WebAssembly.RuntimeError, name);
    assert.deepEqual(trace, expected, name);
  }
}

const rangeCases = [];
for (const start of [-1, 0, 1]) {
  for (const stride of [1, 2, 3, 4, 7]) {
    for (const lane of [0, stride - 1, stride]) {
      rangeCases.push({
        start, stride, lane, bound: `s.len / ${stride}`,
        upper(length) { return Math.trunc(length / stride); },
      });
    }
  }
  for (const margin of [0, 1, 3]) {
    for (const lane of [0, margin, margin + 1]) {
      rangeCases.push({
        start, stride: 1, lane, bound: `s.len - ${margin}`,
        upper(length) { return length - margin; },
      });
    }
  }
}

const rangeMatrix = "profile systems\nmemory 1..2\n" + rangeCases.map((c, i) => `
export fn check_${i}(length: i32) -> i32
  arena_init(1)
  arena_reset()
  let s = arena_f32(length)
  for j in 0..s.len
    s[j] = i32_f64(j + 1)
  mut total = 0
  for i in ${c.start}..${c.bound}
    total += f64_i32(s[i * ${c.stride} + ${c.lane}])
  total
`).join("");

for (const optimize of [true, false]) {
  const { bytes } = compile(rangeMatrix, { optimize });
  const { exports: wasm } = await instantiateIndy(bytes);
  for (const [i, c] of rangeCases.entries()) {
    for (const length of [0, 1, 7, 17, 63]) {
      let expected = 0;
      for (let counter = c.start; counter < c.upper(length); counter++) {
        const index = counter * c.stride + c.lane;
        if (index < 0 || index >= length) {
          expected = null;
          break;
        }
        expected += index + 1;
      }
      const label = `optimize=${optimize}: ${c.start}..${c.bound}, i*${c.stride}+${c.lane}, length=${length}`;
      const run = wasm[`check_${i}`];
      if (expected === null) assert.throws(() => run(length), WebAssembly.RuntimeError, label);
      else assert.equal(run(length), expected, label);
    }
  }
}
const rangeSyntax = `
profile systems
memory 1..2
extern fn note(value: i32) -> i32

fn source(samples: slice_f32) -> slice_f32
  note(11)
  samples

export fn select(start: i32, end: i32) -> f64
  arena_init(1)
  arena_reset()
  let samples = arena_f32(5)
  for i in 0..samples.len
    samples[i] = i32_f64(i + 1)
  let view = source(samples)[note(start)..note(end)]
  mut total = 0.0
  for value in view
    total += value
  total

export fn capture() -> f64
  arena_init(1)
  arena_reset()
  mut items = arena_f32(3)
  items[0] = 1.0
  items[1] = 2.0
  items[2] = 4.0
  mut total = 0.0
  for i, value in items
    items = items[0..0]
    total += value * i32_f64(i + 1)
  total
`;
for (const optimize of [true, false]) {
  const { bytes, neededEnv } = compile(rangeSyntax, { optimize });
  const trace = [];
  const { exports: wasm } = await instantiateIndy(bytes, null, neededEnv, {
    note(value) { trace.push(value); return value; },
  });
  for (const start of [-2147483648, -1, 0, 1, 3, 5, 6, 2147483647]) {
    for (const end of [-1, 0, 1, 3, 5, 6, 2147483647]) {
      trace.length = 0;
      if (start >= 0 && start <= end && end <= 5) {
        assert.equal(wasm.select(start, end), [1, 2, 3, 4, 5].slice(start, end).reduce((a, b) => a + b, 0));
      } else {
        assert.throws(() => wasm.select(start, end), WebAssembly.RuntimeError);
      }
      assert.deepEqual(trace, [11, start, end]);
    }
  }
  assert.equal(wasm.capture(), 17);
}
console.log("all arena, slice range, and iteration checks passed");
