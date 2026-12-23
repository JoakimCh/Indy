import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, COMPILE_OPTIONS } from "../src/indy.js";

const cli = fileURLToPath(new URL("./indy.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "indy-cli-"));
const run = (...args) => {
  const stdout = join(dir, "stdout");
  const stderr = join(dir, "stderr");
  const out = openSync(stdout, "w");
  const err = openSync(stderr, "w");
  try {
    const result = spawnSync(process.execPath, [cli, ...args], { stdio: ["inherit", out, err] });
    if (result.error) throw result.error;
    return { status: result.status, stdout: readFileSync(stdout), stderr: readFileSync(stderr, "utf8") };
  } finally {
    closeSync(out);
    closeSync(err);
  }
};

try {
  const entry = join(dir, "entry.indy");
  writeFileSync(entry, "import helper\nfn main()\n  print(helper.value())\n");
  writeFileSync(join(dir, "helper.indy"), "pub fn value() -> i32\n  missing\n");
  const invalid = run("check", entry);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /helper\.indy:2:3: undefined variable 'missing'\n +missing\n +\^{7}/);
  writeFileSync(join(dir, "helper.indy"), "pub fn value() -> i32\n  42\n");
  assert.equal(run("check", entry).status, 0);

  const source = 'fn main()\n print("first  \n  second\t")\n if true\n  print(42)  \n';
  const unformatted = join(dir, "format.indy");
  writeFileSync(unformatted, source);
  assert.equal(run("fmt", "--check", unformatted).status, 1);
  assert.equal(readFileSync(unformatted, "utf8"), source);
  assert.equal(run("fmt", "--write", unformatted).status, 0);
  const formatted = readFileSync(unformatted, "utf8");
  assert.equal(formatted, 'fn main()\n  print("first  \n  second\t")\n  if true\n    print(42)\n');
  assert.deepEqual(compile(formatted).bytes, compile(source).bytes);
  assert.equal(run("fmt", "--check", unformatted).status, 0);

  const result = run("compile", entry, "--stdout", "--wat");
  assert.equal(result.status, 0);
  assert(WebAssembly.validate(result.stdout, COMPILE_OPTIONS));
  assert.match(result.stderr, /\(module/);
  assert.equal(run("compile", entry, "--out").status, 1);

  const tests = join(dir, "tests.indy");
  writeFileSync(tests, [
    "fn double(n: i32) -> i32",
    "  n * 2",
    "fn main()",
    "  print(double(2))",
    'test "doubles"',
    "  assert_eq(double(21), 42)",
    'test "wrong"',
    "  assert_eq(double(2), 5)",
    'test "panics"',
    '  panic("stop here")',
    'test "traps"',
    "  let xs = [1]",
    "  print(xs[3])",
    "",
  ].join("\n"));
  const testRun = run("test", tests);
  assert.equal(testRun.status, 1);
  assert.equal(String(testRun.stdout), [
    "ok    doubles",
    "FAIL  wrong: expected 5, got 4 at tests.indy:8",
    "FAIL  panics: stop here at tests.indy:10",
    "FAIL  traps: index out of range at tests.indy:13",
    "1 passed, 3 failed",
    "",
  ].join("\n"));
  // A directory: each file in it with test blocks, and a total.
  const suite = join(dir, "suite");
  mkdirSync(join(suite, "deeper"), { recursive: true });
  writeFileSync(join(suite, "a.indy"), 'test "one"\n  assert(true)\ntest "two"\n  assert(1 < 2)\n');
  writeFileSync(join(suite, "deeper", "b.indy"), 'test "three"\n  assert_eq(1, 2)\n');
  writeFileSync(join(suite, "helper.indy"), "pub fn not_a_test() -> i32\n  oops\n");
  const suiteRun = run("test", suite);
  assert.equal(suiteRun.status, 1);
  assert.match(String(suiteRun.stdout), /a\.indy\nok    one\nok    two\n.*b\.indy\nFAIL  three: expected 2, got 1/s);
  assert.match(String(suiteRun.stdout), /2 passed, 1 failed in 2 files\n$/);
  const filtered = run("test", suite, "--filter", "tw");
  assert.equal(filtered.status, 0);
  assert.match(String(filtered.stdout), /ok    two\n[^\n]*b\.indy\n1 passed, 0 failed in 2 files/);
  // A file with tests that does not compile fails the run.
  writeFileSync(join(suite, "c.indy"), 'test "four"\n  assert(nope)\n');
  const brokenRun = run("test", suite);
  assert.equal(brokenRun.status, 1);
  assert.match(String(brokenRun.stdout), /1 file did not start/);
  assert.match(brokenRun.stderr, /undefined variable 'nope'/);
  // fmt and check take directories too.
  assert.equal(run("fmt", "--check", join(suite, "deeper")).status, 0);
  assert.equal(run("check", join(suite, "deeper")).status, 0);

  // Other builds leave test blocks out.
  assert(!compile(readFileSync(tests, "utf8")).exports.some((name) => name.startsWith("__test")));
  writeFileSync(join(dir, "panic.indy"), 'fn main()\n  assert(1 > 2)\n');
  const failedAssert = run("run", join(dir, "panic.indy"));
  assert.equal(failedAssert.status, 1);
  assert.equal(failedAssert.stderr, "panic: assertion failed at panic.indy:2\n");
  // A starting value that fails does so while loading, and has a line too.
  writeFileSync(join(dir, "start.indy"), 'let b: string = first()\nlet a: string = "x\\{1 + 1}"\n\nfn first() -> string => a\n\nfn main()\n  print(b)\n');
  assert.equal(run("run", join(dir, "start.indy")).stderr, "panic: a missing value (null) was used at start.indy:4\n");
  writeFileSync(join(dir, "list.indy"), 'fn main()\n  let xs: List[i32] = [1, 2]\n  print(xs[0])\n  print(xs[5])\n');
  const listRun = run("run", join(dir, "list.indy"));
  assert.equal(listRun.stderr, "panic: list index 5 is outside 0..2 at list.indy:4\n");
  writeFileSync(join(dir, "step.indy"), "fn walk(s: i32)\n  for i in 0..4 by s\n    print(i)\n\nfn main()\n  walk(3)\n  walk(0)\n");
  const stepRun = run("run", join(dir, "step.indy"));
  assert.equal(String(stepRun.stdout), "0\n3\n");
  assert.equal(stepRun.stderr, "panic: the step after by is 0 at step.indy:2\n");
  // A key the map lacks is shown.
  writeFileSync(join(dir, "key.indy"), "struct K\n  a: i32\n\nfn K.hash(self) -> i32\n  self.a\n\nfn K.eq(self, other: K) -> bool\n  self.a == other.a\n\nfn main()\n  let m = Map[K, i32]()\n  m[K(1)] = 5\n  print(m[K(1)])\n  print(m[K(2)])\n");
  const keyRun = run("run", join(dir, "key.indy"));
  assert.equal(String(keyRun.stdout), "5\n");
  assert.equal(keyRun.stderr, "panic: key K(a: 2) is not in the map; m.find(key) and m.get_or(key, fallback) allow for a missing key at key.indy:14\n");

  // Each function's mistake is reported, not only the first.
  writeFileSync(join(dir, "two.indy"), "fn a() -> i32\n  nope\n\nfn main()\n  print(also_nope)\n");
  const two = run("check", join(dir, "two.indy"));
  assert.equal(two.status, 1);
  assert.match(two.stderr, /2:3: undefined variable 'nope'[\s\S]*5:9: undefined variable 'also_nope'[\s\S]*2 errors\n$/);

  // The .wasm has no debugging extras; the source map is a file of its own.
  const crash = join(dir, "crash.indy");
  writeFileSync(crash, "export fn go(i: i32) -> i32\n  let xs: List[i32] = [1, 2]\n  xs[i]\n");
  assert.equal(run("compile", crash, "-o", join(dir, "crash.wasm"), "--no-meta").status, 0);
  const lean = new WebAssembly.Module(readFileSync(join(dir, "crash.wasm")), COMPILE_OPTIONS);
  assert.deepEqual(WebAssembly.Module.customSections(lean, "name"), []);
  assert.deepEqual(WebAssembly.Module.customSections(lean, "sourceMappingURL"), []);
  const map = JSON.parse(readFileSync(join(dir, "crash.wasm.map"), "utf8"));
  assert.equal(map.version, 3);
  assert.deepEqual(map.sources, ["crash.indy"]);
  assert.match(map.sourcesContent[0], /xs\[i\]/);
  const { describeError, instantiateWasm } = await import("../src/indy.js");
  const mod = await instantiateWasm(readFileSync(join(dir, "crash.wasm")));
  let thrown;
  try {
    mod.go(7);
  } catch (error) {
    thrown = error;
  }
  assert.equal(describeError(thrown, map), "panic: list index 7 is outside 0..2 at crash.indy:3");
  assert.equal(describeError(thrown, null), "panic: list index 7 is outside 0..2");

  // --debug: names for stack traces and debuggers, and where the map is.
  assert.equal(run("compile", crash, "-o", join(dir, "crash_debug.wasm"), "--no-meta", "--debug").status, 0);
  const debug = new WebAssembly.Module(readFileSync(join(dir, "crash_debug.wasm")), COMPILE_OPTIONS);
  assert.equal(WebAssembly.Module.customSections(debug, "name").length, 1);
  const url = new Uint8Array(WebAssembly.Module.customSections(debug, "sourceMappingURL")[0]);
  assert.equal(new TextDecoder().decode(url.subarray(1)), "crash_debug.wasm.map");
  assert.equal(run("compile", crash, "-o", join(dir, "crash_nomap.wasm"), "--no-meta", "--no-map").status, 0);
  assert.throws(() => readFileSync(join(dir, "crash_nomap.wasm.map")));
  // A mistake on the command line is told in plain words, and a file with a
  // byte order mark in front is read as one without.
  const marked = join(dir, "marked.indy");
  writeFileSync(marked, "\ufefffn main()\n  print(1)\n");
  assert.equal(String(run("run", marked).stdout), "1\n");
  assert.match(run("run", marked.slice(0, -5)).stderr, /^there is no file .*marked; did you mean .*marked\.indy\?/);
  assert.match(String(run("run", dir).stderr), /is a directory: give an \.indy file/);
  assert.match(String(run("marked.indy").stderr), /To run a program: run marked\.indy/);
  writeFileSync(marked, "fn half(n: i32) -> i32 => n / 2\n");
  assert.match(String(run("run", marked).stderr), /no main to run: add fn main\(\)/);
  console.log("all CLI tests passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
