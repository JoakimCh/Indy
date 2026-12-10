import assert from "node:assert/strict";
import { compile, instantiateIndy, COMPILE_OPTIONS } from "../src/indy.js";

async function instantiate(source, optimize, env) {
  const result = compile(source, { optimize });
  assert(WebAssembly.validate(result.bytes, COMPILE_OPTIONS), "expected valid Wasm");
  return (await instantiateIndy(result.bytes, null, result.neededEnv, env)).exports;
}

const constants = [0n, 1n, -1n, 2n, 3n, 7n, 8n, 33n, 257n, -33n, 2147483648n, 9223372036854775808n];
let arithmetic = "";
for (const bits of [32, 64]) {
  const type = `i${bits}`;
  for (const [i, k] of constants.entries()) {
    arithmetic += `export fn mix${bits}_${i}(x: ${type}, y: ${type}) -> ${type}\n`;
    arithmetic += `  ((x * ${k}) + (y << ${bits + 5})) ^ (x >> -3)\n`;
  }
  arithmetic += `export fn div${bits}(x: ${type}, y: ${type}) -> ${type}\n  x / y\n`;
  arithmetic += `export fn rem${bits}(x: ${type}, y: ${type}) -> ${type}\n  x % y\n`;
}

// A reproducible stream of signed 64-bit values plus targeted boundaries.
let seed = 0x0123456789abcdefn;
const cases = [0n, 1n, -1n, (1n << 31n), -(1n << 31n), -(1n << 63n), (1n << 63n) - 1n];
for (let i = 0; i < 100; i++) {
  seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1n);
  cases.push(seed);
}

const control = `
memory 1..2
extern fn observe(value: i32) -> i32
global mut bound: i32 = 0

fn grow_bound()
  if bound < 4
    bound++

fn odd(n: i32) -> bool
  if n == 0
    return false
  even(n - 1)

fn even(n: i32) -> bool
  if n == 0
    return true
  odd(n - 1)

fn magnitude(x: i32) -> i32
  if x < 0
    return -x
  x

export fn workload(n: i32) -> i32
  bound = n
  mut i = 0
  mut score = 0
  while i < bound
    score += magnitude(observe(i) - 2)
    grow_bound()
    i++
  let cells = view_i32(observe(0))
  cells[observe(1)] = observe(10)
  cells[observe(1)] += observe(20)
  let xs = [1, 2, 3]
  xs[observe(0)] += observe(5)
  for index, x in xs
    if index == 1
      continue
    for j in 0..4
      if j > 1
        break
      if odd(j + x)
        score += 2
      else
        score += 1
  score + cells[1] + xs[0]

export fn short_circuits() -> bool
  ((observe(7) == 0) and (observe(8) == 0)) or (observe(12) == 12) or (observe(13) == 13)

export fn mul_zero() -> i32
  observe(9) * 0

export fn traps_before_multiply(x: i32) -> i32
  (1 / x) * 0

export fn traps_memory()
  store_i32(-1, 42)

export fn f64_behavior(x: f64) -> f64
  -(x * 1.0)

export fn to_i32(x: f64) -> i32
  f64_i32(x)

export fn to_i64(x: f64) -> i64
  f64_i64(x)

export fn same(a: Extern?, b: Extern?) -> bool
  a == b

export fn choose(a: string?) -> string
  a ?? str(observe(11))
`;

async function runControl(n, optimize) {
  const trace = [];
  const mod = await instantiate(control, optimize, {
    observe(value) {
      trace.push(value);
      return value;
    },
  });
  const result = mod.workload(n);
  assert.equal(mod.short_circuits(), 1);
  assert.equal(mod.mul_zero(), 0);
  assert.equal(mod.choose("present"), "present");
  assert.equal(mod.choose(null), "11");
  const object = {};
  assert.equal(mod.same(object, object), 1);
  assert.equal(mod.same(object, {}), 0);
  assert.equal(mod.same(null, null), 1);
  assert.equal(mod.same(NaN, NaN), 0);
  for (const input of [0, -0, NaN, -Infinity, Infinity, Number.MIN_VALUE]) {
    assert(Object.is(mod.f64_behavior(input), -input));
  }
  for (const [input, expected32, expected64] of [
    [NaN, 0, 0n],
    [-Infinity, -2147483648, -9223372036854775808n],
    [Infinity, 2147483647, 9223372036854775807n],
    [-3.9, -3, -3n],
    [9007199254740992, 2147483647, 9007199254740992n],
  ]) {
    assert.equal(mod.to_i32(input), expected32);
    assert.equal(mod.to_i64(input), expected64);
  }
  assert.throws(() => mod.traps_before_multiply(0), WebAssembly.RuntimeError);
  assert.throws(() => mod.traps_memory(), WebAssembly.RuntimeError);
  return { result, trace, memory: new Uint8Array(mod.memory.buffer).slice(0, 8) };
}

for (const optimize of [true, false]) {
  const mod = await instantiate(arithmetic, optimize);
  for (const bits of [32, 64]) {
    const hostValue = bits === 32 ? Number : BigInt;
    const min = hostValue(-(1n << BigInt(bits - 1)));
    for (const [index, input] of cases.entries()) {
      const x = BigInt.asIntN(bits, input);
      const y = BigInt.asIntN(bits, cases[(index * 17 + 1) % cases.length]);
      for (const [i, k] of constants.entries()) {
        const expected = BigInt.asIntN(bits, ((x * k) + (y << 5n)) ^ (x >> BigInt(bits - 3)));
        assert.equal(mod[`mix${bits}_${i}`](hostValue(x), hostValue(y)), hostValue(expected), `i${bits}: ${x}, ${y}, ${k}`);
      }
      if (y !== 0n && !(hostValue(x) === min && y === -1n)) {
        assert.equal(mod[`div${bits}`](hostValue(x), hostValue(y)), hostValue(x / y));
        assert.equal(mod[`rem${bits}`](hostValue(x), hostValue(y)), hostValue(x % y));
      }
    }
    assert.throws(() => mod[`div${bits}`](hostValue(1), hostValue(0)), WebAssembly.RuntimeError);
    assert.throws(() => mod[`div${bits}`](min, hostValue(-1)), WebAssembly.RuntimeError);
    assert.equal(mod[`rem${bits}`](min, hostValue(-1)), hostValue(0));
  }
}

for (const n of [-1, 0, 1, 3, 5, 8]) {
  const indices = Array.from({ length: n > 0 ? Math.max(4, n) : 0 }, (_, i) => i);
  const score = indices.reduce((sum, i) => sum + Math.abs(i - 2), 0);
  const expected = {
    result: score + 42,
    trace: [...indices, 0, 1, 10, 1, 20, 0, 5, 7, 12, 9, 11],
    memory: Uint8Array.of(0, 0, 0, 0, 30, 0, 0, 0),
  };
  for (const optimize of [true, false]) assert.deepEqual(await runControl(n, optimize), expected);
}

const fanout = ["fn level0(x: i32) -> i32\n  x\n"];
for (let i = 1; i <= 40; i++) {
  fanout.push(`export fn level${i}(x: i32) -> i32\n  level${i - 1}(x) + level${i - 1}(x + 1)\n`);
}
for (const functions of [fanout, fanout.slice().reverse()]) {
  const module = compile(functions.join(""));
  assert(module.bytes.length < 20_000, "inlining must stay bounded across the call tree");
  assert(WebAssembly.validate(module.bytes, COMPILE_OPTIONS));
  const instance = await instantiateIndy(module.bytes);
  assert.equal(instance.exports.level12(0), 12 * 2 ** 11);
}

const manyFunctions = Array.from({ length: 3_000 }, (_, i) => `export fn f${i}() -> i32\n  ${i}\n`).join("");
const longString = "Indy→".repeat(30_000);
const large = await instantiate(manyFunctions + `export fn text() -> string\n  "${longString}"\n`, true);
assert.equal(large.f0(), 0);
assert.equal(large.f2999(), 2999);
assert.equal(large.text(), longString);
console.log("all optimizer and large module checks passed");
