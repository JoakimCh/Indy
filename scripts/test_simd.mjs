import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Indy, { compile, instantiateIndy } from "../src/indy.js";

const operations = ["add", "sub", "mul", "div", "eq", "ne", "lt", "le", "gt", "ge"];
const source = `
profile systems
memory 1..2

export fn reserve() -> bool
  arena_init(1)

global fn data() -> slice_f32
  arena_reset()
  arena_f32(12)

export fn combine(op: i32, a: f64, b: f64, lane: i32) -> f64
  let slice = data()
  let x = f32x4_splat(a)
  let y = f32x4_replace_lane(f32x4_splat(b), 1, 8.0)
  let zero = f32x4_splat(0.0)
  let one = f32x4_splat(1.0)
  match op
${operations.map((name, i) => {
  const expression = `f32x4_${name}(x, y)`;
  return `    ${i}\n      f32x4_store(slice, 1, ${i < 4 ? expression : `f32x4_select(one, zero, ${expression})`})`;
}).join("\n")}
  slice[lane + 1]

export fn load_at(n: i32, i: i32) -> f64
  let slice = subslice_f32(data(), 0, n)
  f32x4_extract_lane(f32x4_load(slice, i), 3)

export fn store_at(n: i32, i: i32)
  let slice = subslice_f32(data(), 0, n)
  f32x4_store(slice, i, f32x4_splat(10.0))

export fn complete_groups() -> f64
  let slice = subslice_f32(data(), 0, 7)
  for i in 0..slice.len / 4
    f32x4_store(slice, i * 4, f32x4_splat(3.0))
  slice[3]

export fn partial_group()
  let slice = subslice_f32(data(), 0, 7)
  for i in 0..slice.len - 1
    f32x4_store(slice, i, f32x4_splat(4.0))
`;

const scalar = [
  (x, y) => x + y, (x, y) => x - y, (x, y) => x * y, (x, y) => x / y,
  (x, y) => x === y, (x, y) => x !== y, (x, y) => x < y, (x, y) => x <= y,
  (x, y) => x > y, (x, y) => x >= y,
];
const inputs = [NaN, -Infinity, Infinity, -0, 0, -7, 1.00000003, 9.5];
const particle = readFileSync(new URL("../examples/lab/arena_particles_simd.indy", import.meta.url), "utf8");
const tailSource = particle + `
export fn tail(length: i32, at: i32) -> f64
  arena_init(1)
  arena_reset()
  let pos = arena_f32(length)
  let vel = arena_f32(length)
  for i in 0..length
    pos[i] = 1023.99993896484375
    vel[i] = 0.000030517578125
  advance_axis(pos, vel)
  pos[at]
`;

for (const optimize of [false, true]) {
  const compiled = compile(source, { optimize });
  assert.match(compiled.wat, /f32x4\.replace_lane 1/);
  const instructions = compiled.ir.functions.find(({ name }) => name === "complete_groups").body;
  assert.equal(instructions.some(({ op }) => op === "i64.gt_u"), !optimize);
  const { exports: wasm } = await instantiateIndy(compiled.bytes);
  assert.equal(wasm.reserve(), 1);
  for (const [op, apply] of scalar.entries()) {
    for (const a of inputs) for (const b of inputs) for (const lane of [0, 1, 3]) {
      const expected = Math.fround(apply(Math.fround(a), lane === 1 ? 8 : Math.fround(b)));
      assert.equal(wasm.combine(op, a, b, lane), expected, `${operations[op]}, ${a}, ${b}, lane ${lane}`);
    }
  }
  for (const n of [0, 1, 3, 4, 5, 7, 12]) {
    for (const i of [-2147483648, -1, 0, 1, 3, 4, 8, 9, 2147483647]) {
      if (i >= 0 && i + 4 <= n) {
        wasm.store_at(n, i);
        assert.equal(wasm.load_at(n, i), 10);
      } else {
        assert.throws(() => wasm.store_at(n, i), WebAssembly.RuntimeError);
        assert.throws(() => wasm.load_at(n, i), WebAssembly.RuntimeError);
      }
    }
  }
  assert.equal(wasm.complete_groups(), 3);
  assert.throws(() => wasm.partial_group(), WebAssembly.RuntimeError);

  const tail = compile(tailSource, { optimize });
  const { exports } = await instantiateIndy(tail.bytes, () => {}, tail.neededEnv);
  for (const n of [1, 3, 4, 5, 7, 8, 9]) {
    for (let i = 0; i < n; i++) assert.equal(exports.tail(n, i), 0);
  }

  // Use the same offset and length handoff as the browser demo.
  const { exports: demo } = await instantiateIndy(tail.bytes, () => {}, tail.neededEnv);
  const particles = demo.create();
  assert.notEqual(particles, null);
  const count = demo.particle_count(particles);
  assert.equal(count, 32_768);
  const x = new Float32Array(demo.memory.buffer, demo.x_offset(particles), count);
  const y = new Float32Array(demo.memory.buffer, demo.y_offset(particles), count);
  assert.deepEqual([x[0], y[0], x[1], y[1]], [0, 0, 1, 3]);
  demo.step(particles);
  assert.deepEqual([x[0], y[0], x[1], y[1]], [1023, 1023, 0.25, 2]);
  const reset = demo.create();
  assert.equal(demo.x_offset(reset), x.byteOffset);
  assert.equal(demo.y_offset(reset), y.byteOffset);
  assert.deepEqual([x[0], y[0], x[1], y[1]], [0, 0, 1, 3]);
}

assert.throws(() => compile("fn main()\n  f32x4_splat(1.0)\n"), /requires 'profile systems'/);
assert.throws(() => compile("profile systems\nexport fn run(x: f32x4) -> i32\n  1\n"), /cannot cross the JavaScript boundary/);
assert.throws(() => compile("profile systems\nfn f(i: i32) -> f64\n  f32x4_extract_lane(f32x4_splat(1.0), i)\n"), /lane must be an integer literal/);
assert.throws(() => compile("profile systems\nfn f() -> f64\n  f32x4_extract_lane(f32x4_splat(1.0), 4)\n"), /lane must be an integer literal/);
assert.throws(() => compile("profile systems\nfn f() -> bool\n  f32x4_splat(1.0) == f32x4_splat(1.0)\n"), /use f32x4 comparison functions/);
assert.throws(() => compile("profile systems\nfn f()\n  let x = f32x4_splat(1.0)\n  f32x4_select(x, x, x)\n"), /expects mask32x4/);
assert.equal((await Indy("profile systems\nexport fn f() -> f64\n  f32x4_extract_lane(f32x4_splat(1.25), 2)\n")).f(), 1.25);
const shorthand = await Indy(`profile systems
export fn f() -> f64
  let a = f32x4_splat(1.5)
  let b = f32x4_splat(2.0)
  f32x4_extract_lane((a + b) * b / b - a, 2)
`);
assert.equal(shorthand.f(), 2);
assert.throws(() => compile("profile systems\nfn f()\n  f32x4_splat(1.0) + 2.0\n"), /Use f32x4_splat to broadcast a scalar/);
console.log("all SIMD arithmetic, masks, memory bounds, and tail checks passed");
