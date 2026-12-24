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
    // A literal too big for the type is an error, so each is written as its bits at that width.
    arithmetic += `  ((x * ${BigInt.asIntN(bits, k)}) + (y << ${bits + 5})) ^ (x >> -3)\n`;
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
  i32(x)

export fn to_i64(x: f64) -> i64
  i64(x)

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

// Integer builtins against BigInt references, for both widths and modes.
{
  const ops = {
    rotl: (x, y, b) => { const n = y & BigInt(b - 1); return BigInt.asUintN(b, (x << n) | (x >> ((BigInt(b) - n) % BigInt(b)))); },
    rotr: (x, y, b) => { const n = y & BigInt(b - 1); return BigInt.asUintN(b, (x >> n) | (x << ((BigInt(b) - n) % BigInt(b)))); },
    div_u: (x, y) => (y === 0n ? null : x / y),
    rem_u: (x, y) => (y === 0n ? null : x % y),
    min_u: (x, y) => (x < y ? x : y),
    max_u: (x, y) => (x > y ? x : y),
    shr: (x, y, b) => x >> (y & BigInt(b - 1)),
    min: (x, y, b) => (BigInt.asIntN(b, x) < BigInt.asIntN(b, y) ? x : y),
    max: (x, y, b) => (BigInt.asIntN(b, x) > BigInt.asIntN(b, y) ? x : y),
  };
  // Unsigned forms go through u32/u64.
  const viaUnsigned = {
    div_u: (u, t) => `${t}(${u}(x) / ${u}(y))`,
    rem_u: (u, t) => `${t}(${u}(x) % ${u}(y))`,
    min_u: (u, t) => `${t}(min(${u}(x), ${u}(y)))`,
    max_u: (u, t) => `${t}(max(${u}(x), ${u}(y)))`,
  };
  const unary = {
    clz: (x, b) => BigInt(b - (x === 0n ? 0 : x.toString(2).length)),
    ctz: (x, b) => (x === 0n ? BigInt(b) : BigInt(x.toString(2).length - x.toString(2).lastIndexOf("1") - 1)),
    popcnt: (x) => BigInt([...x.toString(2)].filter((c) => c === "1").length),
    bswap: (x, b) => { let r = 0n; for (let i = 0; i < b / 8; i++) r = (r << 8n) | ((x >> BigInt(8 * i)) & 255n); return r; },
    abs: (x, b) => { const v = BigInt.asIntN(b, x); return v < 0n ? -v : v; },
  };
  let src = "";
  for (const b of [32, 64]) {
    const t = `i${b}`;
    for (const name of Object.keys(ops)) {
      const body = name === "shr" ? "x >>> y" : viaUnsigned[name] ? viaUnsigned[name](`u${b}`, t) : `${name}(x, y)`;
      src += `export fn ${name}${b}(x: ${t}, y: ${t}) -> ${t}\n  ${body}\n`;
    }
    for (const name of Object.keys(unary)) src += `export fn ${name}${b}(x: ${t}) -> ${t}\n  ${name}(x)\n`;
    src += `export fn lt_u${b}(x: ${t}, y: ${t}) -> bool\n  u${b}(x) < u${b}(y)\n`;
    src += `export fn sel${b}(c: bool, x: ${t}, y: ${t}) -> ${t}\n  select(c, x, y)\n`;
  }
  for (const optimize of [true, false]) {
    const mod = await instantiate(src, optimize);
    for (const b of [32, 64]) {
      const signed = (v) => (b === 32 ? Number(BigInt.asIntN(32, v)) : BigInt.asIntN(64, v));
      const unsigned = (v) => BigInt.asUintN(b, BigInt(v));
      const sample = cases.map((c) => BigInt.asUintN(b, c));
      for (const x of sample) {
        for (const [name, f] of Object.entries(unary)) {
          assert.equal(mod[`${name}${b}`](signed(x)), signed(f(x, b)), `${name}${b}(${x})`);
        }
        for (const y of sample.slice(0, 24).concat([1n, 5n, BigInt(b - 1), BigInt(b)])) {
          for (const [name, f] of Object.entries(ops)) {
            const expected = f(x, y, b);
            if (expected === null) continue;
            assert.equal(unsigned(mod[`${name}${b}`](signed(x), signed(y))), BigInt.asUintN(b, expected), `${name}${b}(${x}, ${y})`);
          }
          assert.equal(mod[`lt_u${b}`](signed(x), signed(y)), x < y ? 1 : 0);
        }
      }
      assert.equal(mod[`sel${b}`](1, signed(3n), signed(4n)), signed(3n));
      assert.equal(mod[`sel${b}`](0, signed(3n), signed(4n)), signed(4n));
    }
  }
}

// u32 and u64 operators against BigInt references. JavaScript sees the
// same bits as signed numbers, so results are compared as unsigned.
{
  const binary = {
    "+": (x, y) => x + y,
    "-": (x, y) => x - y,
    "*": (x, y) => x * y,
    "/": (x, y) => (y === 0n ? null : x / y),
    "%": (x, y) => (y === 0n ? null : x % y),
    ">>": (x, y, b) => x >> (y & BigInt(b - 1)),
    "<<": (x, y, b) => x << (y & BigInt(b - 1)),
  };
  const compare = { "<": (x, y) => x < y, "<=": (x, y) => x <= y, ">": (x, y) => x > y, ">=": (x, y) => x >= y };
  const names = Object.keys(binary).concat(Object.keys(compare));
  let src = "";
  for (const t of ["u32", "u64"]) {
    names.forEach((op, i) => {
      const ret = op in compare ? "bool" : t;
      src += `export fn op${t}_${i}(x: ${t}, y: ${t}) -> ${ret}\n  x ${op} y\n`;
    });
    src += `export fn upd${t}(x: ${t}, y: ${t}) -> ${t}\n  mut a = x\n  a /= y\n  a >>= 1\n  a\n`;
    src += `export fn tof${t}(x: ${t}) -> f64\n  f64(x)\n`;
    src += `export fn str${t}(x: ${t}) -> string\n  str(x)\n`;
  }
  src += "export fn widen(x: u32) -> u64\n  u64(x)\n";
  src += "export fn narrow(x: u64) -> u32\n  u32(x)\n";
  src += "export fn tou32(x: f64) -> u32\n  u32(x)\n";
  src += "export fn tou64(x: f64) -> u64\n  u64(x)\n";
  for (const optimize of [true, false]) {
    const mod = await instantiate(src, optimize);
    for (const [t, b] of [["u32", 32], ["u64", 64]]) {
      const arg = (v) => (b === 32 ? Number(BigInt.asIntN(32, v)) : BigInt.asIntN(64, v));
      const back = (v) => BigInt.asUintN(b, BigInt(v));
      const sample = cases.map((c) => BigInt.asUintN(b, c));
      for (const x of sample) {
        assert.equal(mod[`tof${t}`](arg(x)), Number(x), `${t}_f64(${x})`);
        assert.equal(mod[`str${t}`](arg(x)), String(x), `str(${x} as ${t})`);
        for (const y of sample.slice(0, 20).concat([1n, 3n, 10n, BigInt(b - 1)])) {
          names.forEach((op, i) => {
            const label = `${x} ${op} ${y} as ${t}`;
            if (op in compare) {
              assert.equal(mod[`op${t}_${i}`](arg(x), arg(y)), compare[op](x, y) ? 1 : 0, label);
              return;
            }
            const expected = binary[op](x, y, b);
            if (expected === null) return;
            assert.equal(back(mod[`op${t}_${i}`](arg(x), arg(y))), BigInt.asUintN(b, expected), label);
          });
          if (y !== 0n) assert.equal(back(mod[`upd${t}`](arg(x), arg(y))), (x / y) >> 1n);
        }
      }
    }
    assert.equal(mod.widen(-1), 4294967295n);
    assert.equal(mod.narrow(0x1_0000_0005n), 5);
    assert.equal(mod.tou32(-3.5) >>> 0, 0);
    assert.equal(mod.tou32(5e9) >>> 0, 4294967295);
    assert.equal(BigInt.asUintN(64, mod.tou64(1.5e19)), 15000000000000000000n);
  }
}

// Rotates written with shifts become one rotate instruction; division and
// remainder of values that cannot be negative become shifts, masks, or
// unsigned division. Results must match the unoptimized build.
{
  const src = `
export fn r1(x: u32) -> u32
  (x << 7) | (x >> 25)
export fn r2(x: i32) -> i32
  (x >>> 20) ^ (x << 12)
export fn r3(x: u32, n: u32) -> u32
  (x << n) | (x >> (32 - n))
export fn r4(x: u64, n: u64) -> u64
  (x >> n) | (x << (64 - n))
export fn r5(x: u32, n: u32) -> u32
  (x << n) | (x >> (-n & 31))
export fn arith(x: i32) -> i32
  (x << 7) | (x >> 25)
export fn mixed(x: i32) -> i32
  (x << 7) + (x >>> 25)
export fn counters(n: i32) -> i32
  mut s = 0
  for i in 0..n
    s += i % 8 + i / 4 + i / 3 + i % 10
  s
export fn signed(x: i32) -> i32
  x / 4 + x % 8 + (x & 0xff) / 16
`;
  const wat = compile(src).wat;
  const ops = (name) => wat.split(new RegExp(`\\(func \\$${name}\\b`))[1].split("(func ")[0];
  for (const name of ["r1", "r2", "r3", "r5", "mixed"]) assert.match(ops(name), /i32\.rotl/, name);
  assert.match(ops("r4"), /i64\.rotr/);
  assert.doesNotMatch(ops("arith"), /rot/, "an arithmetic right shift is not a rotate");
  assert.doesNotMatch(ops("counters"), /div_s|rem_s/);
  assert.match(ops("signed"), /div_s/, "x / 4 must round toward zero for negative x");
  const fast = await instantiate(src, true);
  const slow = await instantiate(src, false);
  const values = [0, 1, -1, 7, 25, 31, 32, 33, 63, 64, 65, 0x12345678, -0x7fffffff, -12345];
  for (const x of values) {
    for (const name of ["r1", "r2", "arith", "mixed", "signed"]) assert.equal(fast[name](x), slow[name](x), `${name}(${x})`);
    for (const n of values) {
      assert.equal(fast.r3(x, n), slow.r3(x, n), `r3(${x}, ${n})`);
      assert.equal(fast.r5(x, n), slow.r5(x, n), `r5(${x}, ${n})`);
      assert.equal(fast.r4(BigInt(x), BigInt(n)), slow.r4(BigInt(x), BigInt(n)), `r4(${x}, ${n})`);
    }
  }
  for (const n of [0, 1, 9, 100, 1001]) assert.equal(fast.counters(n), slow.counters(n));
}

// Tail calls become loops: a million-deep accumulation runs in constant stack.
{
  const src = `
export fn count(n: i32) -> i32
  if n == 0
    return 0
  count(n - 1) + 1

export fn sum_to(n: i64, acc: i64) -> i64
  if n == 0
    return acc
  sum_to(n - 1, acc + n)

export fn fib(n: i32) -> i32
  if n < 2
    return n
  fib(n - 1) + fib(n - 2)

export fn tri(n: i32) -> i32
  if n <= 0
    return 7
  if n == 5
    return tri(n - 1) * 1
  n + tri(n - 1)
`;
  const fast = await instantiate(src, true);
  assert.equal(fast.count(1_000_000), 1_000_000);
  assert.equal(fast.sum_to(1_000_000n, 0n), 500_000_500_000n);
  const slow = await instantiate(src, false);
  for (let n = 0; n < 25; n++) {
    assert.equal(fast.fib(n), slow.fib(n));
    assert.equal(fast.tri(n), slow.tri(n), `tri(${n})`);
    assert.equal(fast.count(n), n);
  }
}

// Unrolled loops agree with the rolled form, and loops that do not index a
// table, view, or address stay rolled.
{
  const src = `
memory 1
const K: i32[] = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3]

export fn mixk(x0: i32) -> i32
  mut x = x0
  for r in 0..16
    x = rotl(x ^ K[r], 5) + K[15 - r]
  x

export fn mem(n: i32) -> i32
  let v = view_i32(64)
  for i in 0..16
    v[i] = n * i
  mut s = 0
  for i in 0..16
    s += v[i] ^ i
  s
`;
  const fast = await instantiate(src, true);
  const slow = await instantiate(src, false);
  for (const x of [0, 1, -1, 12345, 0x7fffffff]) {
    assert.equal(fast.mixk(x), slow.mixk(x));
    assert.equal(fast.mem(x), slow.mem(x));
  }
  const plain = `export fn spin(n: i32) -> i32\n  mut s = n\n  for i in 0..64\n    s = s * 31 ^ i\n  s\n`;
  const rolled = compile(plain).bytes.length;
  assert(rolled < 120, `a loop that indexes nothing should stay rolled (${rolled} bytes)`);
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
// A pipeline of computing lambdas is one loop: no List between the steps.
{
  const src = `export fn total(n: i32, k: i32) -> i32
  let xs = List[i32]()
  for i in 0..n
    xs.push(i)
  xs.filter(fn(x) => x % 2 == 0).map(fn(x) => x * k).reduce(0, fn(a, b) => a + b)
export fn printed(n: i32) -> i32
  let xs = List[i32]()
  for i in 0..n
    xs.push(i)
  xs.map(fn(x) => x * 2).count(fn(x) => x > 4)
`;
  const wat = compile(src).wat;
  const ops = (name) => wat.split(new RegExp(`\\(func \\$${name}\\b`))[1].split("(func ")[0];
  for (const name of ["total", "printed"]) {
    assert.equal(ops(name).match(/struct\.new \$\$std\.List/g).length, 1, `${name} makes only the source List`);
  }
  const fast = await instantiate(src, true);
  const slow = await instantiate(src, false);
  for (const n of [0, 1, 7, 10]) {
    assert.equal(fast.total(n, 3), slow.total(n, 3));
    assert.equal(fast.printed(n), slow.printed(n));
  }
}

// A mut variable used only by lambdas that are expanded in place needs no box.
{
  const src = `export fn sum(n: i32) -> i32
  let xs = List[i32]()
  for i in 0..n
    xs.push(i)
  mut total = 0
  xs.each(fn(x)
    total += x
  )
  total
export fn kept(n: i32) -> i32
  mut hits = 0
  let f = fn()
    hits += 1
  for i in 0..n
    f()
  hits
`;
  const wat = compile(src).wat;
  const ops = (name) => wat.split(new RegExp(`\\(func \\$${name}\\b`))[1].split("(func ")[0];
  assert.doesNotMatch(ops("sum"), /\$box/, "total is a plain local once each is expanded");
  assert.match(ops("kept"), /\$box/, "a closure kept in a variable still shares hits");
  const fast = await instantiate(src, true);
  assert.equal(fast.sum(10), 45);
  assert.equal(fast.kept(4), 4);
}

// An Option or Result that a small function returns and the caller takes
// apart at once is never made: its fields stay in locals.
{
  const src = `fn digit(c: i32) -> Option[i32]
  if c >= 48 and c <= 57 then Some(c - 48) else None
fn half(n: i32) -> Result[i32, string]
  if n % 2 == 0
    return Ok(n / 2)
  Err("odd")
export fn sum(n: i32) -> i32
  mut s = 0
  for i in 0..n
    match digit(i)
      Some(d) => s += d
      None => s += 0
    if let Ok(h) = half(i)
      s += h
  s
`;
  const wat = compile(src).wat;
  const ops = (name) => wat.split(new RegExp(`\\(func \\$${name}\\b`))[1].split("(func ")[0];
  assert.doesNotMatch(ops("sum"), /struct\.new/, "no Option or Result is allocated in sum");
  const fast = await instantiate(src, true);
  const slow = await instantiate(src, false);
  for (const n of [0, 1, 50, 60, 100]) assert.equal(fast.sum(n), slow.sum(n));
}

// unwrap_or on what a small function returns: the call is inlined, and its
// receiver and fallback are bound in an order that leaves the Option in locals.
{
  const src = `fn digit(c: i32) -> Option[i32]
  if c >= 48 and c <= 57 then Some(c - 48) else None
fn half(n: i32) -> Result[i32, string]
  if n % 2 == 0
    return Ok(n / 2)
  Err("odd")
export fn sum(n: i32, miss: i32) -> i32
  mut s = 0
  for i in 0..n
    s += digit(i).unwrap_or(miss) + half(i).unwrap_or(-1)
  s
`;
  const wat = compile(src).wat;
  const ops = (name) => wat.split(new RegExp(`\\(func \\$${name}\\b`))[1].split("(func ")[0];
  assert.doesNotMatch(ops("sum"), /struct\.new/, "unwrap_or allocates no Option or Result");
  const fast = await instantiate(src, true);
  const slow = await instantiate(src, false);
  for (const n of [0, 1, 50, 60, 100]) assert.equal(fast.sum(n, 7), slow.sum(n, 7));
}

// A self call on one side of `if c then a else self(...)` is a jump too,
// also through elif and with an accumulator.
{
  const src = `
export fn gcd(a: i32, b: i32) -> i32
  if b == 0 then a else gcd(b, a % b)
export fn steps(n: i32) -> i32
  if n <= 1 then 0 elif n % 2 == 0 then 1 + steps(n / 2) else 1 + steps(3 * n + 1)
export fn sum_to(n: i64) -> i64
  if n <= 0 then 0 else n + sum_to(n - 1)
`;
  const wat = compile(src).wat;
  const ops = (name) => wat.split(new RegExp(`\\(func \\$${name}\\b`))[1].split("(func ")[0];
  for (const name of ["gcd", "steps", "sum_to"]) assert.doesNotMatch(ops(name), /call \$/, `${name} jumps instead of calling itself`);
  const e = await instantiate(src, true);
  assert.equal(e.gcd(1071, 462), 21);
  assert.equal(e.steps(27), 111);
  assert.equal(e.sum_to(1000000n), 500000500000n, "a million levels deep runs in constant stack");
}

// Tail calls: a call whose result leaves the function as it is becomes
// return_call in both builds; one with work after it stays a call.
{
  const src = `
fn ping(n: i32) -> i32
  if n == 0 then return 0
  pong(n - 1)

fn pong(n: i32) -> i32
  if n == 0
    1
  else
    ping(n - 1)

fn plus_one(n: i32) -> i32
  ping(n) + 1

fn widen(n: i32) -> i64
  i64(ping(n))

fn run(f: fn(i32) -> i32, n: i32) -> i32
  f(n)

export fn deep(n: i32) -> i32
  ping(n)

export fn through(n: i32) -> i32
  run(fn(k) => pong(k), n)

export fn both(n: i32) -> i64
  i64(plus_one(n)) + widen(n)
`;
  for (const optimize of [true, false]) {
    const wat = compile(src, { optimize }).wat;
    const ops = (name) => wat.split(new RegExp(`\\(func \\$${name}\\b`))[1]?.split("(func ")[0] ?? "";
    // Optimized, ping is inlined into pong, which then calls itself.
    assert.match(ops("pong"), /return_call \$p[io]ng/, "a call in a branch that ends the function is a tail call");
    if (!optimize) {
      assert.match(ops("plus_one"), /\bcall \$ping/, "a call with work after it stays a call");
      assert.doesNotMatch(ops("plus_one"), /return_call/);
      assert.doesNotMatch(ops("widen"), /return_call/, "a result of another type is not a tail call");
      assert.match(ops("run"), /return_call_ref/, "a call through a function value is a tail call");
    }
    const e = await instantiate(src, optimize);
    assert.equal(e.deep(1000001), 1, "a million calls between two functions run in constant stack");
    assert.equal(e.through(1000000), 1);
    assert.equal(e.both(4), 1n);
  }
}

// A bit field used as an index, (x >> k) & m, takes its scale into the
// shift: (x >>> (k - 2)) & (m << 2) for 4-byte entries. An arithmetic shift
// of an i32 only qualifies when the mask stays clear of the copied sign.
// (x & y) ^ (x & z) reads x once: x & (y ^ z), and likewise for | and &.
{
  const src = [
    "memory 1",
    "const T: u32[] = [" + Array.from({ length: 256 }, (_, i) => (i * 2654435761) >>> 0).join(", ") + "]",
    "export fn fill()", "  let v = view_u32(4096)", "  for i in 0..1024", "    v[i] = u32(i * 7919)",
    "export fn view_field(x: u32) -> u32", "  let v = view_u32(4096)", "  v[(x >> 16) & 255] ^ v[(x >> 8) & 1023]",
    "export fn table_field(x: u32) -> u32", "  T[(x >> 16) & 255] ^ T[255 & (x >> 2)]",
    "export fn signed_field(x: i32) -> u32", "  let v = view_u32(4096)", "  v[(x >> 24) & 255]",
    "export fn wide_mask(x: i32) -> i32", "  let v = view_i32(4096)", "  v[(x >> 24) & 0x3ff]",
    "export fn maj(a: i32, b: i32, c: i32) -> i32", "  (a & b) ^ (a & c) ^ (b & c)",
    "export fn ors(a: i64, b: i64, c: i64) -> i64", "  (b & a) | (a & c)",
    "export fn ands(a: u32, b: u32, c: u32) -> u32", "  (a | b) & (c | a)",
  ].join("\n");
  const T = Array.from({ length: 256 }, (_, i) => (i * 2654435761) >>> 0);
  const V = Array.from({ length: 1024 }, (_, i) => Math.imul(i, 7919) >>> 0);
  const xs = [0, 1, 0x12345678, 0x80000000, 0xffffffff, 0xdeadbeef, 0x7fffffff];
  for (const optimize of [true, false, "size"]) {
    const e = await instantiate(src, optimize);
    e.fill();
    for (const x of xs) {
      assert.equal(e.view_field(x | 0) >>> 0, (V[(x >>> 16) & 255] ^ V[(x >>> 8) & 1023]) >>> 0, `view_field(${x})`);
      assert.equal(e.table_field(x | 0) >>> 0, (T[(x >>> 16) & 255] ^ T[(x >>> 2) & 255]) >>> 0, `table_field(${x})`);
      assert.equal(e.signed_field(x | 0) >>> 0, V[((x | 0) >> 24) & 255], `signed_field(${x})`);
      assert.equal(e.wide_mask(x | 0), V[((x | 0) >> 24) & 0x3ff] | 0, `wide_mask(${x})`);
      for (const y of xs) {
        for (const z of [3, 0x55555555, 0xf0f0f0f0]) {
          const [a, b, c] = [x | 0, y | 0, z | 0];
          assert.equal(e.maj(a, b, c), (a & b) ^ (a & c) ^ (b & c));
          assert.equal(e.ors(BigInt(a), BigInt(b), BigInt(c)), BigInt(b & a | a & c));
          assert.equal(e.ands(a, b, c) >>> 0, ((a | b) & (c | a)) >>> 0);
        }
      }
    }
    if (!optimize) continue;
    const wat = compile(src, { optimize }).wat;
    const body = (name) => wat.split("(func $").find((f) => f.startsWith(name + " "));
    for (const name of ["view_field", "table_field"]) {
      assert.match(body(name), /i32\.const 14\s+i32\.shr_u\s+i32\.const 1020\s+i32\.and/, `${name}: the scale moves into the shift`);
      assert.doesNotMatch(body(name), /i32\.shl|i32\.mul/, `${name}: no separate scaling`);
    }
    assert.match(body("table_field"), /i32\.const 1020\s+i32\.and/, "x >> 2 needs no shift at all");
    assert.match(body("signed_field"), /i32\.const 22\s+i32\.shr_u\s+i32\.const 1020/, "a mask below the sign's copies allows it");
    assert.doesNotMatch(body("wide_mask"), /i32\.const 22\s+i32\.shr_u/, "a mask over the sign's copies keeps the arithmetic shift");
    assert.equal(body("maj").match(/i32\.and/g).length, 2, "maj reads a once: a & (b ^ c) ^ (b & c)");
    assert.equal(body("ors").match(/i64\.and/g).length, 1, "(b & a) | (a & c) is a & (b | c)");
    assert.equal(body("ands").match(/i32\.or/g).length, 1, "(a | b) & (c | a) is a | (b & c)");
  }
}

// Const tables read at a run-time index are loads from linear memory. A
// loop between constants needs no check; any other index is checked, and
// one out of range traps as an array read would.
{
  const src = [
    "const K: i32[] = [10, 20, 30, 40]",
    "const D: f64[] = [0.5, 1.5]",
    "export fn at(i: i32) -> i32", "  K[i]",
    "export fn dat(i: i32) -> f64", "  D[i]",
    "export fn total() -> i32", "  mut s = 0", "  for i in 0..4", "    s += K[i] * K[3 - i]", "  s",
    "export fn copy_len() -> i32", "  let k = K", "  k[0] = 7", "  k[0] + k.len + K[0]",
  ].join("\n");
  for (const optimize of [true, false, "size"]) {
    const result = compile(src, { optimize });
    const e = await instantiate(src, optimize);
    assert.equal(e.at(3), 40);
    assert.equal(e.dat(1), 1.5);
    assert.equal(e.total(), 10 * 40 + 20 * 30 + 30 * 20 + 40 * 10);
    assert.equal(e.copy_len(), 7 + 4 + 10, "using a table whole gives a copy of it");
    for (const i of [4, -1, 2147483647, -2147483648]) {
      assert.throws(() => e.at(i), /out of bounds/, `K[${i}] traps`);
      assert.throws(() => e.dat(i), /out of bounds/, `D[${i}] traps`);
    }
    const body = (name) => result.wat.split("(func $").find((f) => f.startsWith(name + " "));
    assert.match(body("at"), /i32\.load8_u \d+/, "K[i] is a load from the tables' memory, a byte each for small numbers");
    assert.match(body("at"), /select/, "an index not known to be in range is checked");
    if (optimize !== "size" && optimize) continue; // the default build unrolls the loop
    assert.doesNotMatch(body("total"), /select/, "a loop between constants proves its index in range");
    assert.doesNotMatch(body("total"), /array\.get/);
  }
  // With a memory of its own, the program keeps the pages it declares and
  // the tables follow them; a let keeps the range it was bound to.
  const withMemory = [
    "memory 2..4",
    "const SIGMA: i32[] = [3, 1, 2, 0, 1, 0, 3, 2]",
    "export fn pages() -> i32", "  memory_size()",
    "export fn mixed(x: i32) -> i32", "  mut s = 0", "  for r in 0..2", "    let base = r * 4", "    s = s * 10 + SIGMA[base + (x & 3)]", "  s",
  ].join("\n");
  for (const optimize of [true, false, "size"]) {
    const { wat } = compile(withMemory, { optimize });
    assert.match(wat, /\(memory \(export "memory"\) 3 5\)/, "one page for the tables, after the program's two");
    assert.match(wat, /\(data \(memory 0\) \(i32\.const 131072\)/);
    if (optimize === "size") assert.doesNotMatch(wat.split("(func $mixed")[1], /select/, "r * 4 + (x & 3) is in range");
    const e = await instantiate(withMemory, optimize);
    assert.equal(e.pages(), 3);
    assert.equal(e.mixed(5), 10 * 1 + 0);
    assert.equal(e.mixed(2), 10 * 2 + 3);
  }
  // A shared or 64-bit memory keeps its tables as arrays.
  for (const memory of ["memory 1..2 shared", "memory64 1..2"]) {
    const { wat } = compile(`${memory}\nconst K: i32[] = [1, 2]\nexport fn at(i: i32) -> i32\n  K[i]\n`, { optimize: true });
    assert.match(wat, /array\.get/, `${memory}: K[i] reads the array`);
    assert.doesNotMatch(wat, /\(data/);
  }
}

// A match of three or more arms on an enum or on close numbers jumps
// with br_table; a guard, or numbers far apart, keep the chain of tests.
{
  const table = (arms) => `export fn f(n: i32) -> i32\n  match n\n${arms}    _ => 0\n`;
  for (const optimize of [false, true]) {
    assert.match(compile(table("    1 => 5\n    2 => 6\n    4 => 7\n"), { optimize }).wat, /br_table/);
    assert.doesNotMatch(compile(table("    1 => 5\n    2 => 6\n"), { optimize }).wat, /br_table/);
    assert.doesNotMatch(compile(table("    1 => 5\n    2 if n > 0 => 6\n    4 => 7\n"), { optimize }).wat, /br_table/);
    assert.doesNotMatch(compile(table("    1 => 5\n    200 => 6\n    4000 => 7\n"), { optimize }).wat, /br_table/);
    const e = await instantiate(table("    -2 => 5\n    0, 3 => 6\n    4..6 => 7\n"), optimize);
    assert.deepEqual([-3, -2, -1, 0, 1, 3, 4, 5, 6, 2147483647, -2147483648].map((n) => e.f(n)), [0, 5, 0, 6, 0, 6, 7, 7, 0, 0, 0]);
  }
}

// Tests of a name against constants: lo <= x and x <= hi is one unsigned
// compare, comparisons of names join with i32.and and i32.or rather than
// branches, a compare is inverted in place of i32.eqz after it, and a tiny
// function is inlined even when the caller's budget went to a large one.
{
  const fnWat = (wat, name) => wat.split(`(func $${name} `)[1].split("\n  (func")[0];
  const src = [
    "fn big(s: string) -> i32",
    ...Array.from({ length: 40 }, (_, i) => `  if s.len == ${i}\n    return ${i * 3}`),
    "  0",
    "fn digit(c: i32) -> bool",
    "  c >= '0' and c <= '9'",
    "export fn word(c: i32) -> bool",
    "  c in ['a'..='z', 'A'..='Z', '_']",
    "export fn outside(c: i32) -> bool",
    "  c < 10 or c > 20",
    "export fn never(c: i32) -> bool",
    "  c > 5 and c < 3",
    "export fn u(c: u32) -> bool",
    "  c >= 2 and c <= 4000000000",
    "export fn both(a: i32, b: i32) -> bool",
    "  a == 1 and b != 2",
    "export fn not_less(a: i32, b: i32) -> bool",
    "  not (a < b)",
    "export fn after(s: string, c: i32) -> i32",
    "  if s.len > 100",
    "    return big(s)",
    "  if digit(c) then c - '0' else -1",
    "",
  ].join("\n");
  const { wat } = compile(src, { optimize: true });
  assert.doesNotMatch(fnWat(wat, "word"), /\bif\b|i32\.ge_s|i32\.le_s/, "ranges are single unsigned compares, joined without branches");
  assert.equal(fnWat(wat, "word").match(/i32\.le_u/g)?.length, 2);
  assert.match(fnWat(wat, "outside"), /i32\.gt_u/);
  assert.doesNotMatch(fnWat(wat, "never"), /local\.get/, "an empty range is false");
  assert.match(fnWat(wat, "both"), /i32\.and/);
  assert.doesNotMatch(fnWat(wat, "not_less"), /eqz/, "not (a < b) is a >= b");
  assert.match(fnWat(wat, "not_less"), /i32\.ge_s/);
  assert.doesNotMatch(fnWat(wat, "after"), /call \$digit/, "a tiny callee is inlined past the budget");
  for (const optimize of [false, true]) {
    const e = await instantiate(src, optimize);
    const chars = [-1, 47, 48, 57, 64, 65, 90, 91, 94, 95, 96, 97, 122, 123];
    assert.deepEqual(chars.map((c) => e.word(c)), chars.map((c) => +((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95)));
    assert.deepEqual([9, 10, 15, 20, 21, -5].map((c) => e.outside(c)), [1, 0, 0, 0, 1, 1]);
    assert.deepEqual([0, 4, 5].map((c) => e.never(c)), [0, 0, 0]);
    assert.deepEqual([1, 2, 4000000000, -294967295, -1].map((c) => e.u(c)), [0, 1, 1, 0, 0]);
    assert.deepEqual([[1, 3], [1, 2], [0, 3]].map(([a, b]) => e.both(a, b)), [1, 0, 0]);
    assert.deepEqual([[1, 2], [2, 2], [3, 2]].map(([a, b]) => e.not_less(a, b)), [0, 1, 1]);
    assert.deepEqual([48, 57, 58].map((c) => e.after("x", c)), [0, 9, -1]);
  }
}

// Small structs of numbers are taken apart, also across calls: one is made
// only where it is kept.
{
  const src = `struct V
  x: f64
  y: f64

fn V.add(self, o: V) -> V => V(self.x + o.x, self.y + o.y)

fn walk(at: V, step: V, n: i32) -> V
  if n == 0
    return at
  walk(at.add(step), V(step.y, step.x), n - 1)

export fn far(n: i32) -> f64
  let end = walk(V(0.0, 1.0), V(2.0, 3.0), n)
  end.x * 100.0 + end.y

fn keep(v: V, all: List[V])
  all.push(v)

export fn kept() -> f64
  let all = List[V]()
  keep(V(1.0, 2.0), all)
  all[0].y
`;
  const fnWat = (text, name) => text.split(`(func $${name} `)[1].split("\n  (func")[0];
  const { wat } = compile(src, { optimize: true });
  assert.match(fnWat(wat, "walk"), /\(param \$at\.x f64\) \(param \$at\.y f64\)/, "the fields are the parameters");
  for (const name of ["walk", "far"]) {
    assert.doesNotMatch(fnWat(wat, name), /struct\.new/, `${name} makes no struct`);
  }
  assert.match(wat, /struct\.new \$V/, "a struct in a list is made");
  for (const optimize of [false, true]) {
    const e = await instantiate(src, optimize);
    assert.equal(e.far(5), 1214);
    assert.equal(e.kept(), 2);
  }
}

const large = await instantiate(manyFunctions + `export fn text() -> string\n  "${longString}"\n`, true);
assert.equal(large.f0(), 0);
assert.equal(large.f2999(), 2999);
assert.equal(large.text(), longString);
console.log("all optimizer and large module checks passed");
