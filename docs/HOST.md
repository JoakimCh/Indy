# Embedding Indy (host / JS)

Language syntax lives in [LANGUAGE.md](LANGUAGE.md). This page covers how JS loads and talks to Indy modules.

## Compile options

Wasm GC + JS string builtins:

```js
{
  builtins: ["js-string"],
  importedStringConstants: "",
}
```

Exported as `compileOptions` from `src/indy-runtime.js` and `COMPILE_OPTIONS` from `src/host.js`.

Use `compile(source, { optimize: false })` to disable the optimizer when comparing compiler output or investigating a code generation issue. `optimize: "size"` is an optimized build that favors small code, like `indy compile --small`: it copies no loop bodies, and copies a function into its callers only where that makes the module smaller, the copy is about as big as the call, or the call sits in a loop. On the hash and cipher kernels it is up to ten times smaller than the default build, smaller than Clang `-Os` on each, and as fast on all but two ([PERFORMANCE.md](PERFORMANCE.md#hashes-and-ciphers-against-c)).

The result's `wat` is the module as WAT text. It is printed the first time you read it, so a compile that never looks at it does not pay for it.

## Two loaders

| Module | Use when |
|---|---|
| `src/indy-runtime.js` → `load(url, extraEnv)` | Production pages: prebuilt `.wasm` only |
| `src/indy.js` / `src/host.js` | Dev: compile source, richer `instantiateIndy`, CLI, playground |

Both compile with `compileModule(bytes)` from `indy-runtime.js`. A module of at most 4 KiB is compiled at once with `new WebAssembly.Module`, which takes a fraction of a millisecond, while `WebAssembly.compile` would wait for a background task first; a bigger one is compiled in the background so the page does not stall.

## Default `env`

Always available to the compiler host:

- `print_str` — receives a JS string (Indy `print`)
- `str_i32` / `str_i64` / `str_f64` / `str_f32` / `str_bool` — number/bool → string (`str_f32` gives the shortest decimal that reads back as the same `f32`)
- `__indy_ref_eq` — `Extern` equality for modules that use it (strings compare with `wasm:js-string.equals`)
- `__indy_frem` / `__indy_frem32` — `%` on `f64` and `f32`, which Wasm lacks
- `__indy_panic` — throws an `IndyPanic` error (exported from `indy-runtime.js`) for `panic` and failed `assert`
- `__indy_str_*` — string methods that JavaScript already does well (`find`, `upper`, `trim`, `replace`, reading an `f64`)

A module imports only the ones it uses.

A panic throws an `IndyPanic`; a trap (an index past the end of an array, a division by zero, too much recursion) throws a `WebAssembly.RuntimeError`. Either one unwinds the call cleanly, so the instance keeps working and the host can call it again. See [Where an error happened](#where-an-error-happened) for turning either into `panic: index out of range at game.indy:42`.

A module that uses `catch_panic` imports the `"indy:panic"` module, which every loader here supplies as `panicImports` from `indy-runtime.js`. `attempt(run, closure)` calls the Indy function in a JavaScript `try`, and `caught()` says what stopped it: a panic, an error thrown by your own `extern fn` code, or a trap, which only JavaScript can catch. A module with an `extern async fn` uses `tag` and `message` instead: `tag` is `WebAssembly.JSTag`, through which a Wasm `try_table` catches what JavaScript throws, because a call cannot wait for a promise with a JavaScript function on its stack. Traps are not caught there.

Declare your own imports with `extern fn` in Indy; pass matching functions as `extraEnv` / `options.env`.

```text
extern fn scale(x: i32) -> i32
```

```js
await load("./app.wasm", { scale: (x) => x * 32 });
```

Allowed host types: `i32`, `i64`, `u32`, `u64`, `f32`, `f64`, `bool`, `string`, `Extern` (`externref`), and function values. A `u32` or `u64` crosses as the signed Wasm value with the same bits. A `string?`, `Extern?`, or function value that may be missing crosses as the value or `null`; a missing number (`i32?`) cannot cross. A function value crosses as a plain JavaScript function; [LANGUAGE.md](LANGUAGE.md#calling-javascript-and-being-called) says what it can take and give, and what code that instantiates a module itself must pass as `"indy:fn"`.

## Optional stdlib

Math needs nothing from you: `sin`, `pow`, `random` and the rest of the [math builtins](LANGUAGE.md#integer-builtins) import JavaScript's `Math` object as the `"indy:math"` module, which `instantiateIndy`, `instantiateWasm`, `load` and the thread workers pass. Code that instantiates a module itself passes `"indy:math": Math` too.

[`src/indy-stdlib.js`](../src/indy-stdlib.js) adds `now_ms`. It is **not** in the default env. Spread it in:

```js
import { indyStdlib, indyStdlibExterns } from "../src/indy-stdlib.js";
// Paste indyStdlibExterns into .indy: extern fn now_ms() -> f64
await load("./app.wasm", indyStdlib);
```

## Shared linear memory

In Indy (see [LANGUAGE.md](LANGUAGE.md)):

```text
memory 1..16
let px = view_u8(0)
px[i] = 255
memory_copy(dst, src, n)
```

The module exports Wasm `memory`. From JS:

```js
import { memViews } from "../src/indy-memory.js";

const mem = memViews(exports); // or memViews(exports.memory)
mem.f32.set(samples, 0);       // same bytes Indy view_f32(0) sees
exports.analyze(n);
// After memory_grow(...), call mem.refresh() — old TypedArrays detach.
```

A program's `const` arrays live in the pages after the ones it declares, so the exported memory can be a page or two larger than `memory 1..N` says; the bytes Indy code addresses start at 0 as before. A program without a `memory` line keeps its tables in a memory it does not export.

A [named memory](LANGUAGE.md#more-memories) is exported under its own name: `memory scratch 1..4` gives `exports.scratch`, and `memViews(exports.scratch)` reads it. Exports that take or give a `memory64` address use `BigInt`, as for any `i64`.

Indy `view_f32` / `view_u8` / … match `mem.f32` / `mem.u8` element indexing when the view base is 0 (or adjust the TypedArray `.subarray` / byte offset accordingly).

A program that uses [arena allocation](LANGUAGE.md#arena-allocation) carries its allocator in the Wasm and needs no extra imports. If an export grows memory through `arena_init`, call `mem.refresh()` before accessing its buffers. Use `offset >>> 0` in JavaScript to interpret a returned `i32` as an unsigned byte offset.

Use `neededEnv`, in the compiler result and the CLI sidecar JSON, to decide which host functions the module needs.

Modules using vector operations require a Wasm engine that supports SIMD. They use the same runtime and need no additional host imports for SIMD. Pass offsets and lengths across the JavaScript interface when sharing vector buffers.

## Threads

A module that says `memory 1..N shared` ([LANGUAGE.md](LANGUAGE.md#threads)) imports its memory, as `"indy:thread"` `"memory"`, instead of making one. `instantiateIndy`, `instantiateWasm` and `load` create a shared `WebAssembly.Memory` for it with the module's limits; `createSharedMemory(bytes)` and `threadImports(bytes, memory)` in `indy-runtime.js` do the same by hand. `compile(source, { sharedMemory: true })` builds a program that says `memory 1..N` as if it said `shared`, so one source can run with threads where the page allows it and without them elsewhere. A shared [named memory](LANGUAGE.md#more-memories) is imported the same way, as `"indy:thread"` `"memory.counts"` for `memory counts 1..N shared`, and exported under its name like any named memory.

`src/indy-threads.js` runs the module on Web Workers in a browser, or on worker threads in Node:

```js
import { instantiateIndy } from "../src/indy.js";
import { startThreads } from "../src/indy-threads.js";

const app = (await instantiateIndy(bytes)).exports;
const pool = await startThreads(bytes, { memory: app.memory, count: 3 });
const results = await pool.run("work", 1000);   // work(i, 1000) on worker i
pool.close();
```

`startThreads` starts `count` workers (by default one per hardware thread), each with an instance of the module over the memory you pass. Pass shared named memories as `memories: { counts: app.counts }`; one you leave out is made new and shared by the workers alone. The pool's `memory` and `memories` hold what the workers use. `run(name, ...args)` calls the export on every worker at once, with the worker's index first, and resolves to what each returned, in worker order. A panic or trap in a worker rejects the run with `worker 2: panic: …`; the workers keep running. While the workers run, the main thread can take part by calling the same export itself, since `run` returns at once: the swarm page does that.

Functions cannot be sent to a worker, so a module with `extern fn` imports passes `env`: the URL of a JavaScript module whose default export holds them. `print` in a worker goes to its console.

A browser gives a page `SharedArrayBuffer`, which a shared memory is, only when the page is cross-origin isolated: served with

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

`node scripts/serve.mjs` serves the repository with those headers, at `http://127.0.0.1:8877/`. `python3 -m http.server` and GitHub Pages cannot send them, so there a page should check `crossOriginIsolated` and run on one thread, as the [swarm](../examples/lab/web_swarm.html) does. The main thread of a page cannot wait (`atomic_wait_i32` traps there); workers can.

## Waiting for JavaScript

A module with an `extern async fn` ([LANGUAGE.md](LANGUAGE.md#waiting-for-javascript-extern-async-fn)) uses JavaScript Promise Integration. The compiler works out which imports can suspend and which exports can reach one, and writes both lists into a custom section named `indy.async`. `instantiateIndy`, `instantiateWasm`, `load` and the thread workers read it: they wrap each of those imports in `WebAssembly.Suspending` and each of those exports in `WebAssembly.promising`. The wrapped exports are what `exports` holds, so `await app.exports.word_count(url)` is all a caller writes. `instance.exports` keeps the unwrapped ones. Code that instantiates by hand can call `instantiateModule(module, imports)` from `indy-runtime.js`, which does the same wrapping and returns `{ instance, exports }`.

```js
const env = {
  fetch_text: async (url) => (await fetch(url)).text(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const app = await instantiateIndy(bytes, print, undefined, env);
console.log(await app.exports.word_count("notes.txt"));
```

Each call to a wrapped export runs on its own stack, so calls can overlap: two `word_count` calls in a `Promise.all` each wait for their own fetch. The JavaScript side can still call the plain exports while one waits. They see memory and globals as the waiting call left them. `runMain` returns the promise when `main` can wait, and `indy run` awaits it. A thread pool's `run` awaits each worker's.

Chrome 137 and Node 26 support JSPI; Firefox and Safari do not yet. Without it, loading a module that uses `extern async fn` fails with a message saying JSPI is needed, before anything runs. A module that does not use it carries no `indy.async` section, and loads as before. An Indy function value that JavaScript calls, such as an event handler, can wait too. It then gives JavaScript a promise. This goes by the function's type: when some function value of type `fn(string) -> string` can wait, every function value of that type gives JavaScript a promise, even one that does not wait. Function values of other types stay plain functions.

## Where an error happened

The `.wasm` has no line numbers in it. They live in a source map, a standard `.map` file that `indy compile` and `indy build` write next to the module (`game.wasm.map`; `--no-map` skips it). Deploy it next to the `.wasm` if you want errors to say where they happened.

```js
import { load, explainError } from "./indy-runtime.js";

const { step } = await load("./game.wasm");
try {
  step();
} catch (error) {
  // Fetches game.wasm.map the first time, and only when something failed.
  console.error(await explainError(error, "./game.wasm"));   // panic: index out of range at game.indy:42
}
```

With a map in hand, `describeError(error, map)` does the same without waiting, and `sourceLocation(error, map)` gives `{ line, file }`. A module from `loadWasm` or `instantiateWasm` has `mod.explainError(error)`; one compiled from source with `indy.js` has `mod.describeError(error)`, since it already holds its map. `compile()` returns the map as `result.sourceMap`.

The map also holds your source, so a page that serves it lets anyone read your `.indy` code. Leave it out of the deploy if that matters.

### Browser DevTools

`indy compile --debug` (or `build --debug`) adds two small sections to the `.wasm`: function and local names, so stack traces say `at step` instead of `wasm-function[4]`, and the map's address, so Chrome and Firefox DevTools find `game.wasm.map` by themselves. DevTools then shows your `.indy` file: stack traces point at its lines, and you can set breakpoints and step through it. Without `--debug` the module has neither section.

## CLI

```bash
node scripts/indy.mjs run examples/lab/hello.indy
node scripts/indy.mjs check examples/lab/hello.indy examples/lab/arrays.indy
node scripts/indy.mjs fmt --check examples/lab/hello.indy
node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
# writes dist/web_bounce.wasm, dist/web_bounce.json (neededEnv meta), and dist/web_bounce.wasm.map
```

`check` compiles and validates each file without running it or creating build artifacts. `fmt --write` applies formatting in place.

The first run of the CLI builds the compiler, which takes a few seconds, and keeps it in `.cache/` ([COMPILER.md](COMPILER.md#building-it)).
