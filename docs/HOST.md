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
- `str_i32` / `str_i64` / `str_f64` / `str_bool` — number/bool → string
- `__indy_ref_eq` — string and `Extern` equality for modules that use it
- `__indy_panic` — throws an `IndyPanic` error (exported from `indy-runtime.js`) for `panic` and failed `assert`

To say where a panic or trap happened, pass the error and the module's bytes to `describeError(error, bytes)` (from `indy.js` or `indy-runtime.js`). It gives `panic: index out of range at game.indy:42`. `sourceLocation(error, bytes)` gives just `{ line, file }`. Both read the `indy.lines` custom section the compiler adds; a module built with `--no-lines` has none, and the message has no place.
- `__indy_str_*` — string methods that JavaScript already does well (`find`, `upper`, `trim`, `replace`, reading an `f64`)

A module imports only the ones it uses.

Declare your own imports with `extern fn` in Indy; pass matching functions as `extraEnv` / `options.env`.

```text
extern fn scale(x: i32) -> i32
```

```js
await load("./app.wasm", { scale: (x) => x * 32 });
```

Allowed host types: `i32`, `i64`, `u32`, `u64`, `f64`, `bool`, `string`, `Extern` (`externref`). A `u32` or `u64` crosses as the signed Wasm value with the same bits.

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

The [systems profile](LANGUAGE.md#systems-profile-and-arena-allocation) compiles its arena allocator into the Wasm. Both loaders can instantiate it with the same imports as a standard module. If an export grows memory through `arena_init`, call `mem.refresh()` before accessing its buffers. Use `offset >>> 0` in JavaScript to interpret a returned `i32` as an unsigned byte offset.

The compiler result and CLI sidecar JSON both report the source `profile`. Use `neededEnv` to decide which host functions the module needs.

Modules using vector operations require a Wasm engine that supports SIMD. They use the same runtime and need no additional host imports for SIMD. Pass offsets and lengths across the JavaScript interface when sharing vector buffers.

## CLI

```bash
node scripts/indy.mjs run examples/lab/hello.indy
node scripts/indy.mjs check examples/lab/hello.indy examples/lab/arrays.indy
node scripts/indy.mjs fmt --check examples/lab/hello.indy
node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
# writes dist/web_bounce.wasm + dist/web_bounce.json (neededEnv meta)
```

`check` compiles and validates each file without running it or creating build artifacts. `fmt --write` applies formatting in place.
