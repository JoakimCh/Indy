/**
 * Host / memory helper tests.
 *
 *   node scripts/test_host.mjs
 */

import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { createImports, COMPILE_OPTIONS } from "../src/host.js";
import { memViews } from "../src/indy-memory.js";

let failed = 0;

function ok(name) {
  console.log(`OK  ${name}`);
}

function fail(name, detail) {
  failed++;
  console.error(`FAIL ${name}`);
  if (detail) console.error(" ", detail);
}

function assert(name, cond, detail) {
  if (cond) ok(name);
  else fail(name, detail ?? "assertion failed");
}

// createImports filters neededEnv and errors on missing
{
  const imp = createImports(() => {}, ["print_str", "str_i32"], {});
  assert("createImports keeps print_str", typeof imp.env.print_str === "function");
  assert("createImports keeps str_i32", typeof imp.env.str_i32 === "function");
  assert("createImports omits unused str_f64", imp.env.str_f64 === undefined);
  try {
    createImports(() => {}, ["scale"], {});
    fail("createImports missing env", "expected throw");
  } catch (e) {
    assert("createImports missing env", String(e.message).includes("missing 'scale'"));
  }
}

// memViews + grow refresh
{
  const source = `memory 1..4

export fn bump() -> i32
  memory_grow(1)

fn main()
  store_i32(0, 42)
`;
  const { bytes, neededEnv } = compile(source);
  assert("host module validates", WebAssembly.validate(bytes, COMPILE_OPTIONS));
  const instance = await instantiateIndy(bytes, () => {}, neededEnv, {});
  const mem = memViews(instance.exports);
  assert("memViews pages start at 1", mem.pages() === 1);
  runMain(instance);
  assert("memViews reads store_i32", mem.u32[0] === 42);
  const before = mem.u8;
  instance.exports.bump();
  let threw = false;
  try {
    void before[0];
  } catch {
    threw = true;
  }
  // detached buffer may throw or read as 0 depending on engine; refresh is required
  mem.refresh();
  assert("memViews pages after grow", mem.pages() === 2);
  mem.u32[0] = 99;
  assert("memViews write after refresh", mem.u32[0] === 99);
}

// instantiateIndy with extraEnv
{
  const source = `extern fn scale(x: i32) -> i32
fn main()
  print(scale(3))
`;
  const { bytes, neededEnv } = compile(source);
  const lines = [];
  const instance = await instantiateIndy(bytes, (s) => lines.push(s), neededEnv, {
    scale: (x) => x * 10,
  });
  runMain(instance);
  assert("extraEnv scale wired", lines.join("\n") === "30");
}

// Function values cross to JavaScript as JS functions, both ways.
{
  const source = `extern fn each_tick(f: fn(i32), times: i32)
extern fn make_scaler(k: f64) -> fn(f64) -> f64

mut total = 0

export fn adder(n: i32) -> fn(i32) -> i32
  fn(x) => x + n

export fn apply(f: fn(i32, i32) -> i32, a: i32, b: i32) -> i32
  f(a, b)

export fn echo(f: fn(string) -> bool) -> fn(string) -> bool
  f

export fn maybe(f: fn()?) -> bool
  f != null

export fn run() -> i32
  each_tick(fn(i)
    total += i
  , 4)
  let s = make_scaler(2.5)
  print(s(4.0))
  total

fn main()
  print("hi")
`;
  for (const optimize of [true, false]) {
    const { bytes, neededEnv } = compile(source, { optimize });
    const lines = [];
    const instance = await instantiateIndy(bytes, (s) => lines.push(s), neededEnv, {
      each_tick: (f, n) => { for (let i = 1; i <= n; i++) f(i); },
      make_scaler: (k) => (x) => x * k,
    });
    const e = instance.exports;
    const mode = optimize ? "optimized" : "unoptimized";
    assert(`Indy lambda called from JS (${mode})`, e.adder(3)(4) === 7);
    assert(`JS function called from Indy (${mode})`, e.apply((a, b) => a * b, 6, 7) === 42);
    const g = (text) => text.length > 2;
    assert(`a JS function comes back as itself (${mode})`, e.echo(g) === g);
    assert(`null function value crosses (${mode})`, e.maybe(null) === 0 && e.maybe(() => {}) === 1);
    assert(`extern takes and gives functions (${mode})`, e.run() === 10 && lines.join(",") === "10");
  }
}

console.log(failed ? `\n${failed} failed` : "\nall host tests passed");
process.exit(failed ? 1 : 0);
