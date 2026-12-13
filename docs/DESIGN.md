# Indy design notes

Indy is a small, experimental language for writing compute-heavy code that JavaScript can host as WebAssembly. Its most useful direction so far is to make ordinary programs easy to read and give performance-sensitive programs direct control of their data layout.

## The default language

Keep the default centered on functions, arrays, structs, modules, and explicit numeric types. A final expression directly in a function body can supply its result. An exit inside a branch or loop uses `return`. The compiler diagnoses missing results in functions that declare a return type. `and` and `or` short-circuit. Integer literals can adopt a surrounding `i64` type, and a value with an existing type needs an explicit conversion to change widths.

These rules make small functions concise and exits, side effects, and type conversions visible in larger ones. Prefer this kind of improvement over adding a second spelling for an operation with little practical benefit.

## Arenas, slices and SIMD

Arenas, checked slices, and SIMD are ordinary builtins. They used to sit behind a `profile systems` line, so that the tutorial need not mention them, but the line protected nothing: a program that never calls them pays nothing for them, since the allocator is compiled in only when used, and their names are distinct enough not to get in the way. The allocator and vector operations execute in Wasm.

The arena reserves newly grown pages and releases its allocations together on reset. Slices carry a length and check indexing. Range slicing shares the original storage and traps for invalid bounds, while the named subslice helpers can return an empty result for invalid arguments. A slice becomes stale after arena reset. The compiler checks bounds at access, and the caller manages how long a slice remains valid. JavaScript can use an offset and length to access a buffer and refresh its typed-array views after memory grows.

This already covers the most common reasons to want pointers in the current examples: sharing buffers with JavaScript, choosing a packed layout, and passing subranges without copying. A separate pointer type should come from a concrete use case where offsets, typed views, and slices make the code awkward, such as walking a foreign layout or building a custom allocator. Before adding one, specify address arithmetic, alignment, and what the compiler can verify.

## What the benchmarks taught us

Measure compiler latency, Wasm size, and execution time separately. A large synthetic module benefited substantially from reusing assembler indices. Bounded inlining reduced code growth. Neither result tells us how fast a simulation updates its state.

The particle benchmark updates 32,768 particles and verifies the same checksum across layouts. On this Node setup, scalar packed `f64` slices were competitive with GC arrays, and simply changing storage to linear-memory `f32` did not improve the scalar loop. Explicit four-lane `f32` SIMD cut the update time substantially. Binaryen v133 shrank the SIMD module but increased steady-state update time in the runs measured so far. Keep it optional and measure speed-sensitive workloads before enabling it in production builds.

In a run on Node 26.14 with Clang 23 and Binaryen 133, these variants all matched the checksum after 880 steps:

| Build | Wasm bytes | Median time per step |
|---|---:|---:|
| Indy scalar with checked `f32` slices | 1,489 | 0.101 ms |
| Indy explicit SIMD | 1,623 | 0.029 ms |
| Indy SIMD with Binaryen `-O3` | 1,212 | 0.042 ms |
| Clang `-O3` with SIMD | 997 | 0.038 ms |

Run `node scripts/bench_particles.mjs --c-simd --wasm-opt` to compare the current builds. [Performance notes](PERFORMANCE.md) describe the earlier scalar kernels and their limitations. Node timings measure the simulation kernel. Browser frame time also includes rendering, scheduling, and any data transfer into the host.

The [hash and cipher comparison](COMPARE.md) puts thirteen kernels next to C written the same way. The first run showed where Indy lacked a way to say what C says: rotations, unsigned arithmetic, 64-bit and 16-bit memory access, lookup tables, and a helper that updates several of the caller's values. Each of those became a builtin or a small language feature: `const` arrays and `mut` parameters. The optimizer then gained full unrolling for loops that index tables or memory, address-offset folding, loop rotation, and tail-call elimination. Every kernel now runs within about 10% of Clang `-O3`, and several run faster. That costs code size where Indy unrolls rounds that Clang keeps as loops. Unrolling is limited to loops whose counter selects a table entry, a view slot, or an address, so ordinary programs stay small.

## How the compiler is laid out

Source goes through `src/compiler` in this order. `lexer.js` and `parser.js` make the tree, and `link.js` joins the modules, the imports, and the library in `std.js`. `analyze.js` reads every declaration before any code is made. `check-expressions.js` gives each expression its type; where a type decides what the code means, it rewrites the node in place through the rules in `rewrite.js`. `lower.js` builds the module: heap types, imports, the helper functions the compiler writes, and each function, whose code comes from `emit-stmt.js` and `emit-loops.js` for statements and from `emit-expr.js`, `emit-enums.js`, `emit-memory.js`, and `emit-text.js` for expressions. `fuse.js` and `generics.js` make functions on demand: fused List pipelines and copies of generic functions. `optimize.js` then inlines small functions, keeps short-lived structs in locals, and simplifies arithmetic. `src/wasm/assemble.js` writes the bytes and `emit_wat.js` the text. `suggest.js` finds the name that was probably meant when one is not known.

Most of a small program's compile time once went to the library: `std.js` is about 900 lines, and every compile lexed, parsed, and named it twice, once for the program and once for the check of generic bodies. `link.js` now parses it once per process and hands each compile its own copy, since checking rewrites the tree in place. The copy shares the span objects, which nothing changes after the parser makes them, so it needs no table of what it has copied. Together that made compiling the tests and examples about 2.5 times faster. `node scripts/bench_compile.mjs` times it; with `node --cpu-prof` it shows where the time goes.

## What to stabilize next

1. **Make compatibility checks routine.** Run the playground check page against the checkout in Chromium and Firefox. Check rendered examples, diagnostics, and Wasm downloads. Treat WAT as a compiler listing until representative output round-trips through an independent assembler.
2. **Expand the generated correctness tests.** Keep checking optimized and unoptimized builds against a reference. Prioritize module visibility, nested control flow, slice lifetimes, and SIMD tails. Preserve small reproductions of bugs as regression tests.
3. **Grow the library from examples.** The audio and grid demos use the same buffer helpers, and the particle demo needs only a small set of vector operations. Build more programs before adding a broad collection of primitives.
4. **Define a small experimental release.** Write down which parts of module resolution, numeric behavior, error handling, and the JS interface are stable enough for someone else to build on. Keep systems APIs explicitly experimental until several workloads have used them.
