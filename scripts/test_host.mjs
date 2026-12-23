/**
 * Host / memory helper tests.
 *
 *   node scripts/test_host.mjs
 */

import { Indy, clearIndyCache, compile, instantiateIndy, instantiateWasm, loadIndy, loadWasm, runMain } from "../src/indy.js";
import { createSharedMemory } from "../src/indy-runtime.js";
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

# Captures one string: the same fields as a JS function held as a closure.
export fn suffixer(suffix: string) -> fn(string) -> string
  fn(name) => name + suffix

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
    assert(`lambda that captures one string is not taken for a JS function (${mode})`, e.suffixer("!")("hi") === "hi!");
    assert(`JS function called from Indy (${mode})`, e.apply((a, b) => a * b, 6, 7) === 42);
    const g = (text) => text.length > 2;
    assert(`a JS function comes back as itself (${mode})`, e.echo(g) === g);
    assert(`null function value crosses (${mode})`, e.maybe(null) === 0 && e.maybe(() => {}) === 1);
    assert(`extern takes and gives functions (${mode})`, e.run() === 10 && lines.join(",") === "10");
  }
}

// A function value that takes or gives structs, enums, and arrays: JavaScript
// holds those as opaque references and hands them back.
{
  const source = `struct Point
  x: i32
  y: i32

enum Dir
  North
  South

export fn origin(x: i32) -> Point
  Point(x: x, y: 2)

export fn getter() -> fn(Point) -> i32
  fn(p) => p.x * 10 + p.y

export fn mover(dx: i32) -> fn(Point) -> Point
  fn(p) => Point(x: p.x + dx, y: p.y)

export fn flip() -> fn(Dir) -> Dir
  fn(d) => match d
    Dir.North => Dir.South
    Dir.South => Dir.North

export fn summer() -> fn(i32[]) -> i32
  fn(xs)
    mut s = 0
    for x in xs
      s += x
    s

export fn through(f: fn(Point) -> Point, p: Point) -> i32
  let q = f(p)
  q.x + q.y

export fn total() -> i32
  summer()([1, 2, 3])

fn main()
  print("hi")
`;
  for (const optimize of [true, false]) {
    const { bytes, neededEnv } = compile(source, { optimize });
    const instance = await instantiateIndy(bytes, () => {}, neededEnv);
    const e = instance.exports;
    const mode = optimize ? "optimized" : "unoptimized";
    const p = e.origin(3);
    assert(`a struct goes to a function value from JS (${mode})`, e.getter()(p) === 32);
    assert(`a struct comes back from a function value (${mode})`, e.getter()(e.mover(4)(p)) === 72);
    assert(`a JS function takes and gives a struct (${mode})`, e.through((q) => e.mover(1)(q), p) === 6);
    assert(`an enum crosses as a number (${mode})`, e.flip()(0) === 1);
    assert(`an array crosses inside Indy (${mode})`, e.total() === 6);
    let threw = false;
    try {
      e.through(() => 5, p);
    } catch {
      threw = true;
    }
    assert(`a JS function that gives a non-struct traps (${mode})`, threw);
  }
}

// Panics: catch_panic catches one, and an error thrown by JavaScript;
// a panic that escapes reaches the host, and the instance keeps working.
{
  const source = `extern fn risky(n: i32) -> i32

export fn guarded(n: i32) -> string
  match catch_panic(fn() => risky(n))
    Ok(v) => "ok \\{v}"
    Err(why) => "caught: \\{why}"

export fn halve(n: i32) -> i32
  if n % 2 != 0
    panic("odd: \\{n}")
  n / 2

export fn index(i: i32) -> i32
  let xs = [1, 2, 3]
  match catch_panic(fn() => xs[i])
    Ok(v) => v
    Err(_) => -1
`;
  for (const optimize of [false, true]) {
    const label = optimize ? " (optimized)" : "";
    const { bytes, neededEnv } = compile(source, { optimize });
    const risky = (n) => {
      if (n < 0) throw new TypeError(`negative: ${n}`);
      return n * 2;
    };
    const instance = await instantiateIndy(bytes, () => {}, neededEnv, { risky });
    const e = instance.exports;
    assert(`catch_panic passes a value through${label}`, e.guarded(4) === "ok 8");
    assert(`catch_panic catches a JavaScript error${label}`, e.guarded(-1) === "caught: negative: -1", e.guarded(-1));
    let caught = null;
    try {
      e.halve(3);
    } catch (error) {
      caught = error;
    }
    assert(`an escaping panic reaches the host${label}`, caught?.name === "IndyPanic" && caught.message === "odd: 3", String(caught));
    assert(`the instance works after a panic${label}`, e.halve(8) === 4 && e.guarded(1) === "ok 2");
    assert(`catch_panic passes a good index${label}`, e.index(1) === 2);
    assert(`catch_panic catches a trap${label}`, e.index(7) === -1);
    assert(`the instance works after a trap${label}`, e.index(0) === 1);
  }
}

// A program's own files, wherever the host says they are.
for (const dir of ["", "/", "src/", "/a/b/", "C:\\a\\", "/odd\\name/"]) {
  const files = { [`${dir}main.indy`]: "import one\n\nfn main()\n  print(one.f())\n", [`${dir}one.indy`]: "import two\n\npub fn f() -> i32 => two.g()\n", [`${dir}two.indy`]: "pub fn g() -> i32 => 7\n" };
  const readFile = (path) => {
    if (!(path in files)) throw new Error(`no ${path}`);
    return files[path];
  };
  const main = `${dir}main.indy`;
  let output = "";
  try {
    const { bytes, neededEnv } = compile(files[main], { file: main, readFile });
    runMain(await instantiateIndy(bytes, (line) => (output += line), neededEnv));
  } catch (error) {
    output = error.message;
  }
  assert(`imports next to ${main}`, output === "7", output);
}

// Functions of thousands of statements, as a program that writes programs
// makes them: compiled right, or refused with a place.
{
  const lines = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join("\n");
  const n = 3000;
  const large = {
    "one value, updated": [`  mut a = x\n${lines(n, (i) => `  a = a * 3 + ${i}`)}\n  a`, (x) => Array.from({ length: n }).reduce((a, _, i) => (Math.imul(a, 3) + i) | 0, x)],
    "a let of each value": [`  let a0 = x\n${lines(n, (i) => `  let a${i + 1} = a${i} * 3 + x`)}\n  a${n}`, (x) => Array.from({ length: n }).reduce((a) => (Math.imul(a, 3) + x) | 0, x)],
    "a match on numbers": [`  match x\n${lines(n, (i) => `    ${i * 10} => ${i + 5}`)}\n    _ => 0`, (x) => (x % 10 === 0 ? x / 10 + 5 : 0)],
    "a match on strings": [`  match "k\\{x}"\n${lines(n, (i) => `    "k${i}" => ${i + 5}`)}\n    _ => 0`, (x) => x + 5],
    "early returns": [`${lines(n, (i) => `  if x == ${i}\n    return ${i * 7}`)}\n  0`, (x) => x * 7],
  };
  for (const [name, [body, expected]] of Object.entries(large)) {
    for (const optimize of [false, true, "size"]) {
      let got = "";
      let want = "";
      try {
        const { f } = (await instantiateIndy(compile(`export fn f(x: i32) -> i32\n${body}\n`, { optimize }).bytes)).exports;
        for (const x of [0, 7, 20, n - 1]) {
          got += `${f(x)} `;
          want += `${expected(x)} `;
        }
      } catch (error) {
        got = error.message;
      }
      assert(`large function, ${name}, optimize: ${optimize}`, got === want && got, `${got}, not ${want}`);
    }
  }
  let said = "";
  try {
    compile(`fn g(x: i32) -> i32? => x\n\nexport fn f(x: i32) -> i32\n${lines(n, (i) => `  let y${i} = g(x) else return ${i}`)}\n  0\n`);
  } catch (error) {
    said = error.message;
  }
  let nulls = "";
  try {
    compile(`fn g(x: i32) -> i32? => x\n\nexport fn f(x: i32) -> i32\n${lines(n, (i) => `  let y${i} = g(x)\n  if y${i} == null\n    return ${i}`)}\n  0\n`);
  } catch (error) {
    nulls = error.message;
  }
  assert("large function, tests for null", nulls.startsWith("5:3: this block has more than 256 tests for null"), nulls);
  assert("large function, let ... else", said.startsWith("260:3: this is one let ... else too many"), said);
}

// Every view of memViews reads the memory, after it has grown too.
{
  const { exports } = await instantiateIndy(compile("memory 1..3\n\nexport fn fill()\n  store_f64(0, 1.5)\n  store_f32(8, 2.5)\n  store_i32(12, -1)\n\nexport fn more() -> i32 => memory_grow(1)\n").bytes);
  const mem = memViews(exports);
  const seen = () => [mem.f64[0], mem.f32[2], mem.u32[3], mem.u8[12], mem.pages(), mem.bytes()].join();
  exports.fill();
  const before = seen();
  exports.more();
  mem.refresh();
  assert("the views of a memory", before === "1.5,2.5,4294967295,255,1,65536" && seen() === "1.5,2.5,4294967295,255,2,131072", `${before} ${seen()}`);
}

// Indy`...`, Indy(source), loadIndy and loadWasm, as a page uses them.
{
  const source = "mut n = 0\n\nexport fn next() -> i32\n  n += 1\n  n\n\nfn main()\n  print(n)\n";
  const said = [];
  const print = (line) => said.push(line);
  const tagged = await Indy`export fn twice(x: i32) -> i32 => x * ${2}
export fn text() -> string => "a\\n\\{1 + 1}"`;
  assert("Indy as a template", tagged.twice(4) === 8 && tagged.text() === "a\n2", tagged.text());
  const app = await Indy(source, { print });
  app.next();
  app.next();
  app.runMain();
  assert("Indy(source)", said.join() === "2", said.join());
  assert("the same source and options give the same module", (await Indy(source, { print })) === app);
  assert("fresh: another module", (await Indy(source, { print, fresh: true })).next() === 1);
  clearIndyCache();
  assert("another after clearIndyCache", (await Indy(source, { print })).next() === 1);

  const wasm = compile(source, { file: "app.indy" });
  const failing = compile('export fn go(n: i32) -> i32\n  if n > 1\n    panic("no")\n  n\n', { file: "bad.indy" });
  const asked = [];
  const files = {
    "/app.indy": source,
    "/app.wasm": wasm.bytes,
    "/app.json": JSON.stringify({ neededEnv: wasm.neededEnv }),
    "/alone.wasm": wasm.bytes,
    "/bad.wasm": failing.bytes,
    "/bad.wasm.map": JSON.stringify(failing.sourceMap),
  };
  const fetch = async (url) => {
    asked.push(url);
    return Object.hasOwn(files, url) ? new Response(files[url]) : new Response("", { status: 404 });
  };
  const failure = async (work) => {
    try {
      await work();
      return "";
    } catch (error) {
      return error.message;
    }
  };
  assert("loadIndy of a file", (await loadIndy("/app.indy", { fetch, print })).next() === 2, "the module Indy(source) made");
  assert("loadIndy of a source that ends as a file name does", (await loadIndy("fn one() -> i32 => 1\nexport fn two() -> i32 => one() + 1\n# from two.indy", { fetch })).two() === 2);
  assert("loadIndy of a missing file", (await failure(() => loadIndy("/none.indy", { fetch }))) === "loadIndy: failed to load /none.indy (404)");
  said.length = 0;
  for (const url of ["/app.wasm", "/alone.wasm"]) {
    const mod = await loadWasm(url, { fetch, print });
    mod.next();
    mod.runMain();
    assert(`loadWasm of ${url}`, said.pop() === "1" && mod.neededEnv.join() === wasm.neededEnv.join() && mod.url === url, mod.neededEnv);
  }
  assert("loadWasm asks for the .json beside it", asked.includes("/app.json") && asked.includes("/alone.json"));
  assert("loadWasm of a missing file", (await failure(() => loadWasm("/none.wasm", { fetch }))) === "loadWasm: failed /none.wasm (404)");
  const bad = await loadWasm("/bad.wasm", { fetch });
  let thrown;
  try {
    bad.go(2);
  } catch (error) {
    thrown = error;
  }
  const real = globalThis.fetch;
  globalThis.fetch = fetch;
  assert("explainError fetches the source map", (await bad.explainError(thrown)) === "panic: no at bad.indy:3", await bad.explainError(thrown));
  globalThis.fetch = real;
}

// Two modules over the same shared memories, given by name.
{
  const { bytes } = compile("memory 1..2 shared\nmemory counts 1..2 shared\n\nexport fn put(n: i32)\n  store_i32(0, n)\n  counts.store_i32(4, n + 1)\n\nexport fn sum() -> i32 => load_i32(0) + counts.load_i32(4)\n");
  const memory = createSharedMemory(bytes, "memory");
  const counts = createSharedMemory(bytes, "memory.counts");
  const [a, b] = [await instantiateWasm(bytes, { memory, memories: { counts } }), await instantiateWasm(bytes, { memory, memories: { counts } })];
  a.put(20);
  assert("two modules share the memories given", b.sum() === 41 && memViews(memory).u32[0] === 20 && memViews(memory).pages() === 1, b.sum());
  const alone = await instantiateWasm(bytes, { memory });
  assert("one not given is new", alone.sum() === 20, alone.sum());
}

console.log(failed ? `\n${failed} failed` : "\nall host tests passed");
process.exit(failed ? 1 : 0);
