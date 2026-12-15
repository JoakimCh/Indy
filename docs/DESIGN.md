# Indy design notes

Indy is a small, experimental language for writing compute-heavy code that JavaScript can host as WebAssembly. Its most useful direction so far is to make ordinary programs easy to read and give performance-sensitive programs direct control of their data layout.

## The default language

Keep the default centered on functions, arrays, structs, modules, and explicit numeric types. A final expression directly in a function body can supply its result. An exit inside a branch or loop uses `return`. The compiler diagnoses missing results in functions that declare a return type. `and` and `or` short-circuit. Integer literals can adopt a surrounding `i64` type, and a value with an existing type needs an explicit conversion to change widths.

These rules make small functions concise and exits, side effects, and type conversions visible in larger ones. Prefer this kind of improvement over adding a second spelling for an operation with little practical benefit.

## Arenas, slices and SIMD

Arenas, checked slices, and SIMD are ordinary builtins. They used to sit behind a `profile systems` line, so that the tutorial need not mention them, but the line protected nothing: a program that never calls them pays nothing for them, since the allocator is compiled in only when used, and their names are distinct enough not to get in the way. The allocator and vector operations execute in Wasm.

The arena reserves newly grown pages and releases its allocations together on reset. Slices carry a length and check indexing. Range slicing shares the original storage and panics for invalid bounds, while the named subslice helpers can return an empty result for invalid arguments. A slice becomes stale after arena reset. The compiler checks bounds at access, and the caller manages how long a slice remains valid. JavaScript can use an offset and length to access a buffer and refresh its typed-array views after memory grows.

This already covers the most common reasons to want pointers in the current examples: sharing buffers with JavaScript, choosing a packed layout, and passing subranges without copying. A separate pointer type should come from a concrete use case where offsets, typed views, and slices make the code awkward, such as walking a foreign layout or building a custom allocator. Before adding one, specify address arithmetic, alignment, and what the compiler can verify.

## Threads and panics

Wasm threads share linear memory and nothing else: the GC heap, globals and tables stay with each instance. So Indy threads are instances of one module over one imported memory, and they talk through memory and atomics, with `slice_f32(offset, length)` to turn an offset another thread sent into a checked slice. A shared memory has to be imported, not made by the module, or each worker would make its own. Sharing GC objects between threads would need the shared-everything proposal, which no browser ships.

A panic stays a JavaScript exception thrown by an import, rather than a Wasm `throw`: its stack is what gives the line number, and a host catches it like any error. `catch_panic` catches it from Wasm through `WebAssembly.JSTag`. Its `try_table` sits in a generated helper that the optimizer, the inliner and the tail-call pass leave alone, so none of them has to model a call that can jump to a handler.

## What the benchmarks taught us

Measure compiler latency, Wasm size, and execution time separately. A large synthetic module benefited substantially from reusing assembler indices. Bounded inlining reduced code growth. Neither result tells us how fast a simulation updates its state. [Performance](PERFORMANCE.md) has the current numbers for all three benchmarks.

The particle benchmark is why SIMD is part of the language. Changing the storage from `f64` to `f32` did not speed up the scalar loop while every access converted to `f64` and back; a scalar `f32` type with its own arithmetic made it a quarter faster. Explicit four-lane `f32` SIMD made each step about three times as fast as the old loop, level with Clang's vectorized build.

The hash and cipher comparison puts thirteen kernels next to C written the same way. The first run showed where Indy lacked a way to say what C says: rotations, unsigned arithmetic, 64-bit and 16-bit memory access, lookup tables, and a helper that updates several of the caller's values. Each of those became a builtin or a small language feature: `const` arrays and `mut` parameters. The optimizer then gained full unrolling for loops that index tables or memory, address-offset folding, loop rotation, tail-call elimination, and the cleanup that follows inlining and unrolling. Every kernel now runs within about 10% of Clang `-O3`, and several run faster. That costs code size where Indy unrolls rounds that Clang keeps as loops. Unrolling is limited to loops whose counter selects a table entry, a view slot, or an address, so ordinary programs stay small.

## How the compiler is laid out

Source goes through `src/compiler` in this order. `lexer.js` and `parser.js` make the tree, and `link.js` joins the modules, the imports, the library in `std.js`, and, for a program with a `memory` line, the arena allocator in `arena.js`. `analyze.js` reads every declaration before any code is made. `check-expressions.js` gives each expression its type; where a type decides what the code means, it rewrites the node in place through the rules in `rewrite.js`.

`lower.js` builds the module: heap types, imports, the helper functions the compiler writes, and each function, whose code comes from `emit-stmt.js` and `emit-loops.js` for statements and from `emit-expr.js`, `emit-enums.js`, `emit-memory.js`, and `emit-text.js` for expressions. A heap type brings the heap types of its fields with it, so a struct nothing builds can still name `Option[i32]` or a `List` of maps. In an optimized build those already unroll and rotate loops, fold constant address parts into offsets, and turn self calls in tail position into jumps. `fuse.js` and `generics.js` make functions on demand: fused List pipelines and copies of generic functions. `optimize.js` then inlines small functions, and functions called from a single place, keeps short-lived structs in locals, simplifies arithmetic, and drops functions nothing reaches. `cleanup.js` tidies each function afterwards: it folds constants, forwards locals that are set once, removes dead code and blocks nothing branches to, and lets locals whose values never overlap share a slot. `src/wasm/assemble.js` writes the bytes, `emit_wat.js` the text, and `source-map.js` the map from code offsets back to lines. `tail-calls.js` runs last and turns calls whose result leaves the function as it is into `return_call` and `return_call_ref`. `suggest.js` finds the name that was probably meant when one is not known. `format.js` is `indy fmt`, and `src/lsp` the language server.

Most of a small program's compile time once went to the library: `std.js` is about 900 lines, and every compile lexed, parsed, and named it twice, once for the program and once for the check of generic bodies. `link.js` now parses it once per process and hands each compile its own copy, since checking rewrites the tree in place. The copy shares the span objects, which nothing changes after the parser makes them, so it needs no table of what it has copied. Together that made compiling the tests and examples about 2.5 times faster. `node scripts/bench_compile.mjs` times it; with `node --cpu-prof` it shows where the time goes.

## What to stabilize next

The language and Wasm features still to add are a checklist in [ROADMAP.md](ROADMAP.md). This section is about the project around them.

1. **Make compatibility checks routine.** Run the playground check page against the checkout in Chromium and Firefox. Check rendered examples, diagnostics, and Wasm downloads. `test_compare` already parses the WAT of the comparison kernels, which use no GC types, with wabt. Modules with GC types have no independent assembler to check against yet, so treat their WAT as a compiler listing.
2. **Widen the fuzzer.** `scripts/test_fuzz.mjs` writes random programs with a JavaScript twin and checks that the optimized build, the unoptimized build, and the JavaScript agree. Besides i32 code, lists, maps, lambdas and loops, it writes i64 and u64 arithmetic (modelled with BigInt), f64 and f32 arithmetic, constant divisors, rotates and bit counts, and loads and stores in linear memory. It does not yet write modules, slices, or SIMD. `scripts/test_crash_fuzz.mjs` takes the other road: it changes the programs in `tests` and `examples` a token or a line at a time and checks that each one either gives an error with a line and column, or compiles to a valid module whose optimized and unoptimized builds print the same lines and end the same way, without a trap only a compiler bug causes. Keep each bug either finds as a small regression test.
3. **Grow the library from examples.** The audio and grid demos use the same buffer helpers, and the particle demo needs only a small set of vector operations. Build more programs before adding a broad collection of primitives.
4. **Define a small experimental release.** Write down which parts of module resolution, numeric behavior, error handling, and the JS interface are stable enough for someone else to build on. Keep systems APIs explicitly experimental until several workloads have used them.
