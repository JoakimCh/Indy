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

Use `compile(source, { optimize: false })` to disable the optimizer when comparing compiler output or investigating a code generation issue.

## Two loaders

| Module | Use when |
|---|---|
| `src/indy-runtime.js` → `load(url, extraEnv)` | Production pages: prebuilt `.wasm` only |
| `src/indy.js` / `src/host.js` | Dev: compile source, richer `instantiateIndy`, CLI, playground |

## Default `env`

Always available to the compiler host:

- `print_str` — receives a JS string (Indy `print`)
- `str_i32` / `str_i64` / `str_f64` / `str_f32` / `str_bool` — number/bool → string (`str_f32` gives the shortest decimal that reads back as the same `f32`)
- `__indy_ref_eq` — string and `Extern` equality for modules that use it
- `__indy_panic` — throws an `IndyPanic` error (exported from `indy-runtime.js`) for `panic` and failed `assert`
- `__indy_str_*` — string methods that JavaScript already does well (`find`, `upper`, `trim`, `replace`, reading an `f64`)

A module imports only the ones it uses.

A panic throws an `IndyPanic`; a trap (an index past the end of an array, a division by zero, too much recursion) throws a `WebAssembly.RuntimeError`. Either one unwinds the call cleanly, so the instance keeps working and the host can call it again. See [Where an error happened](#where-an-error-happened) for turning either into `panic: index out of range at game.indy:42`.

A module that uses `catch_panic` imports the `"indy:panic"` module, which every loader here supplies as `panicImports` from `indy-runtime.js`: `tag` is `WebAssembly.JSTag`, through which a Wasm `try_table` catches what JavaScript throws, and `message(error)` gives a caught error's text. A panic is a JavaScript exception thrown by `__indy_panic`, so an error thrown by your own `extern fn` code is caught the same way. Traps are not: Wasm never lets code catch them.

Declare your own imports with `extern fn` in Indy; pass matching functions as `extraEnv` / `options.env`.

```text
extern fn scale(x: i32) -> i32
```

```js
await load("./app.wasm", { scale: (x) => x * 32 });
```

Allowed host types: `i32`, `i64`, `u32`, `u64`, `f32`, `f64`, `bool`, `string`, `Extern` (`externref`), and function values. A `u32` or `u64` crosses as the signed Wasm value with the same bits. A `string?`, `Extern?`, or function value that may be missing crosses as the value or `null`; a missing number (`i32?`) cannot cross. A function value crosses as a plain JavaScript function; [LANGUAGE.md](LANGUAGE.md#calling-javascript-and-being-called) says what it can take and give, and what code that instantiates a module itself must pass as `"indy:fn"`.

## Optional stdlib

[`src/indy-stdlib.js`](../src/indy-stdlib.js) is **not** in the default env. Spread it in:

```js
import { indyStdlib, indyStdlibExterns } from "../src/indy-stdlib.js";
// Paste indyStdlibExterns into .indy or declare the externs you need.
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

Indy `view_f32` / `view_u8` / … match `mem.f32` / `mem.u8` element indexing when the view base is 0 (or adjust the TypedArray `.subarray` / byte offset accordingly).

A program that uses [arena allocation](LANGUAGE.md#arena-allocation) carries its allocator in the Wasm and needs no extra imports. If an export grows memory through `arena_init`, call `mem.refresh()` before accessing its buffers. Use `offset >>> 0` in JavaScript to interpret a returned `i32` as an unsigned byte offset.

Use `neededEnv`, in the compiler result and the CLI sidecar JSON, to decide which host functions the module needs.

Modules using vector operations require a Wasm engine that supports SIMD. They use the same runtime and need no additional host imports for SIMD. Pass offsets and lengths across the JavaScript interface when sharing vector buffers.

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
