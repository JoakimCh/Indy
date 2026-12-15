// JavaScript Promise Integration: an `extern async fn` returns a promise in
// JavaScript, and the Indy code that calls it waits for it as if the call
// were an ordinary one. Exports that can reach such a call give promises;
// the others stay plain functions.
//
// JSPI needs Node 24 or newer. Under an older Node this script re-runs
// itself with a newer one if there is one at /opt/node24, and otherwise
// only checks the clear error and skips the rest.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy, instantiateWasm, runMain } from "../src/indy.js";
import { startThreads } from "../src/indy-threads.js";

const source = `extern async fn delay(ms: i32) -> i32
extern async fn fetch_text(name: string) -> string
extern fn log_number(n: i32)

export fn total(n: i32) -> i32
  mut sum = 0
  for i in 0..n
    sum += delay(i)
  sum

export fn plain(n: i32) -> i32
  log_number(n)
  n * 2

fn helper(x: string) -> string
  fetch_text(x) + "!"

export fn greet(name: string) -> string
  helper(name)

export fn guarded(name: string) -> string
  match catch_panic(fn() => fetch_text(name))
    Ok(t) => t
    Err(e) => "failed: " + e

export fn through_value(name: string) -> string
  let f = fn(s: string) => fetch_text(s)
  f(name)

export fn unguarded(name: string) -> i32
  fetch_text(name).len

# Function values JavaScript calls: one that can wait, and one of another
# signature that cannot, which stays synchronous.
export fn fetcher(suffix: string) -> fn(string) -> string
  fn(name) => fetch_text(name) + suffix

export fn adder(n: i32) -> fn(i32) -> i32
  fn(x) => x + n
`;

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
const env = {
  delay: async (ms) => {
    await tick();
    return ms * 10;
  },
  fetch_text: async (name) => {
    await tick();
    if (name === "bad") throw new Error("no such page");
    return `${name}-text`;
  },
  log_number: () => {},
};

if (typeof WebAssembly.Suspending !== "function") {
  const newer = "/opt/node24/bin/node";
  if (existsSync(newer) && !process.env.INDY_JSPI_RERUN) {
    const r = spawnSync(newer, [fileURLToPath(import.meta.url)], { stdio: "inherit", env: { ...process.env, INDY_JSPI_RERUN: "1" } });
    process.exit(r.status ?? 1);
  }
  const { bytes } = compile(source);
  await assert.rejects(instantiateIndy(bytes, () => {}, undefined, env), /needs JavaScript Promise Integration/);
  console.log(`jspi: skipped, Node ${process.versions.node} has no WebAssembly.Suspending (the clear error was checked)`);
  process.exit(0);
}

for (const optimize of [false, true]) {
  const build = optimize ? "optimized" : "debug";
  const { bytes } = compile(source, { optimize });
  const { exports: e } = await instantiateIndy(bytes, () => {}, undefined, env);

  // Exports that can wait give promises; plain ones answer at once.
  assert.ok(e.total(1) instanceof Promise, `${build}: total gives a promise`);
  assert.equal(e.plain(4), 8, `${build}: plain stays synchronous`);
  assert.equal(await e.total(4), 60, `${build}: each delay suspends and resumes`);
  assert.equal(await e.greet("a"), "a-text!", `${build}: a helper that waits`);
  assert.equal(await e.through_value("v"), "v-text", `${build}: a function value that waits`);
  assert.equal(await e.guarded("ok"), "ok-text", `${build}: catch_panic around a wait that succeeds`);
  assert.equal(await e.guarded("bad"), "failed: no such page", `${build}: a rejected promise is a catchable panic`);
  await assert.rejects(e.unguarded("bad"), /no such page/, `${build}: an uncaught rejection reaches the caller`);

  // A function value handed to JavaScript that can wait gives a promise.
  const fetchBang = e.fetcher("!");
  assert.ok(fetchBang("f") instanceof Promise, `${build}: a waiting function value gives a promise`);
  assert.equal(await fetchBang("g"), "g-text!", `${build}: a waiting function value`);
  assert.equal(e.adder(2)(5), 7, `${build}: a function value of another signature stays synchronous`);

  // Calls that overlap each wait on their own stack.
  const both = await Promise.all([e.total(3), e.greet("x"), e.total(2)]);
  assert.deepEqual(both, [30, "x-text!", 10], `${build}: overlapping calls`);
}

// main can wait too: runMain and the wrapped module give its promise.
{
  const { bytes } = compile(`extern async fn delay(ms: i32) -> i32\n\nfn main()\n  print(delay(2))\n\nexport fn total(n: i32) -> i32\n  delay(n) / 2\n`);
  const lines = [];
  await runMain(await instantiateIndy(bytes, (line) => lines.push(line), undefined, env));
  const app = await instantiateWasm(bytes, { print: (line) => lines.push(line), env });
  assert.ok(app.instance instanceof WebAssembly.Instance);
  await app.runMain();
  assert.equal(await app.total(2), 10);
  assert.deepEqual(lines.map(String), ["20", "20"]);
}

// A module with no extern async fn carries no async section, and its
// exports are the instance's own.
{
  const { bytes } = compile("export fn f(n: i32) -> i32\n  n + 1\n");
  const module = await WebAssembly.compile(bytes);
  assert.equal(WebAssembly.Module.customSections(module, "indy.async").length, 0);
  const { exports: e } = await instantiateIndy(bytes, () => {});
  assert.equal(e.f(1), 2);
}

// A worker thread can wait too: run() awaits the promise it gets.
{
  const threadSource = `extern async fn delay(ms: i32) -> i32

export fn work(index: i32, n: i32) -> i32
  delay(n) + index
`;
  const envModule = `data:text/javascript,export default { delay: async (ms) => { await new Promise((r) => setTimeout(r, 1)); return ms * 10; } };`;
  const pool = await startThreads(compile(threadSource).bytes, { count: 2, env: envModule });
  try {
    assert.deepEqual(await pool.run("work", 3), [30, 31]);
  } finally {
    pool.close();
  }
}

console.log("jspi: all checks passed");
