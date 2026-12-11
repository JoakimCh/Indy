# Indy design notes

Indy is a small, experimental language for writing compute-heavy code that JavaScript can host as WebAssembly. Its most useful direction so far is to make ordinary programs easy to read and give performance-sensitive programs direct control of their data layout.

## The default language

Keep the default centered on functions, arrays, structs, modules, and explicit numeric types. A final expression directly in a function body can supply its result. An exit inside a branch or loop uses `return`. The compiler diagnoses missing results in functions that declare a return type. `and` and `or` short-circuit. Integer literals can adopt a surrounding `i64` type, and a value with an existing type needs an explicit conversion to change widths.

These rules make small functions concise and exits, side effects, and type conversions visible in larger ones. Prefer this kind of improvement over adding a second spelling for an operation with little practical benefit.

## Why keep the systems profile

`profile systems` is a single declaration in the entry file, and it applies to its imports. It lets the project experiment with arenas, checked slices, and SIMD without requiring those concepts in a basic Indy tutorial. Both profiles compile to Wasm that uses the same JavaScript loader. The allocator and vector operations execute in Wasm.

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

## What to stabilize next

1. **Make compatibility checks routine.** Run the playground check page against the checkout in Chromium and Firefox. Check rendered examples, diagnostics, and Wasm downloads. Treat WAT as a compiler listing until representative output round-trips through an independent assembler.
2. **Expand the generated correctness tests.** Keep checking optimized and unoptimized builds against a reference. Prioritize module visibility, nested control flow, slice lifetimes, and SIMD tails. Preserve small reproductions of bugs as regression tests.
3. **Grow the library from examples.** The audio and grid demos use the same buffer helpers, and the particle demo needs only a small set of vector operations. Build more programs before adding a broad collection of primitives.
4. **Define a small experimental release.** Write down which parts of module resolution, numeric behavior, error handling, and the JS interface are stable enough for someone else to build on. Keep systems APIs explicitly experimental until several workloads have used them.
