# Indy 0.1 compatibility

Indy 0.1 is an experimental release target. Keep the compiler and the JavaScript runtime from the same revision when shipping a module. Use the language guide and the tests to tell intentional behavior from implementation details.

## Language and host behavior

| Area | What to rely on for 0.1 |
| --- | --- |
| Source and results | Indentation delimits blocks. A final expression at the top level of a function body can supply its result. Use `return` to exit from a branch or loop. `and` and `or` short-circuit. |
| Module resolution | `import name` searches beside the importing file, then in the bundled `lib/` directory. `pub` controls Indy visibility and `export fn` exposes an entry-file function to the host. Use inline `module` blocks in the single-file playground. |
| Numbers | `i32` and `i64` are signed. Integer addition, subtraction, and multiplication wrap at their bit width. Signed division truncates toward zero and traps on division by zero or signed overflow. The `f64_i32` and `f64_i64` conversions truncate and saturate. Use explicit conversions for values that already have a different numeric type. |
| Errors | Invalid source fails during compilation. Diagnostics include a source span when available. Error wording can change. Wasm execution traps surface as `WebAssembly.RuntimeError`. |
| JavaScript calls | Exported scalar parameters use JavaScript `Number` for `i32` and `f64`, `BigInt` for `i64`, and `0` or `1` for `bool`. Strings are JavaScript strings. Host callbacks declared with `extern fn` go in the `env` import namespace. |
| Linear memory | `memory N` exposes `exports.memory`. Offsets are byte offsets. Reacquire typed-array views after memory grows. Pass opaque GC values back into the same module when an export uses them. Use scalar accessors when JavaScript needs their fields. |
| Emitted files | `.wasm` is the executable and the sibling JSON is optional host metadata. `compile --wat` emits assemblable Wasm text. Function internals, memory layout chosen by a program, instruction sequences, and text labels may change. |

The [language guide](LANGUAGE.md) specifies syntax and semantics. The [host guide](HOST.md) shows the loader, externs, and memory examples.

## Runtimes and browsers

| Target | Coverage |
| --- | --- |
| Node.js 22 and 24 | The full compiler, CLI, host, and example suite runs on both versions in CI. |
| Chromium and Firefox | CI loads the playground, checks animated canvases and diagnostics, and runs Wasm downloaded by the browser. |
| Deno | The compiler and runtime use standard JavaScript and WebAssembly APIs. The Node CLI and CI scripts target Node. |
| Other Wasm hosts | Check for the features used by the module and provide the same import contract. JavaScript string operations import `wasm:js-string` builtins. Arrays and structs use Wasm GC. SIMD programs use Wasm SIMD. |

For browser hosting, serve the repo over HTTP or HTTPS. Chromium-based browsers with the relevant Wasm features include Chrome, Edge, and Brave. For recent browser support for strings, see the [Web Features Explorer](https://web-platform-dx.github.io/web-features-explorer/features/wasm-string-builtins/). Safari compatibility is outside the 0.1 browser test matrix.

## Systems profile

The standard profile is the default. Set `profile systems` at the top of the entry file to opt the program and its imports into arena allocation, checked float slices, and explicit SIMD. Both profiles use the same loader. The systems APIs and buffer lifetime rules are experimental.

Arena reset invalidates previous allocations. Slice bounds checks still depend on the caller using a live allocation. Pass byte offsets and lengths to JavaScript, and keep the memory view within that allocation's lifetime. SIMD vectors and masks stay inside Wasm.

The [SIMD particle example](../examples/lab/arena_particles_simd.html) shares two position buffers with JavaScript. The Indy program allocates and updates the positions. The page draws the shared views and obtains new ones after a reset.

## Verification

Run the dependency-free suite with `node scripts/test_all.mjs`. With Binaryen 133 available as `wasm-as`, run `node scripts/test_wat.mjs`. It reassembles the emitted text for the language tests, lab examples, and an imported program in both compiler modes, then compares exports, execution results, printed output, and memory against Indy's binary output.

Open `/tests/browser.html` on a local HTTP server to run the playground's browser checks interactively. GitHub Actions runs that page in both browser engines and adds a standalone example and a real download check. Playwright and Binaryen are test dependencies.
