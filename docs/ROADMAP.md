# Roadmap

What is planned next, as a checklist. A box is ticked in the commit that finishes the item, and the item's entry in [LANGUAGE.md](LANGUAGE.md) or [HOST.md](HOST.md) is written in the same commit.

## Language quirks

- [x] **Globals that hold references.** A top-level, module, or `global` `mut` can start from any value: a struct, an array, a list, a function value, `null`, or a function's result. Values that are not const expressions are computed by a Wasm start function, in declaration order.
- [x] **Drop the old conversion names.** `i32_f64(x)`, `f64_i32(x)` and the other `from_to` names are gone; `f64(x)` and `i32(x)` do the same, and the error for an old name names its replacement.
- [x] **A block `if` or `match` can be a function's result.** When a function ends in an indented `if`, `if let`, or `match`, the last line of each branch is its result, with tail calls in those lines optimized like any other.
- [ ] **Slices of every number type.** Only `slice_f32` and `slice_f64` exist, so integer tables in the arena are raw byte offsets (the swarm's cell table is one). Add `slice_i32`, `slice_u32`, `slice_i64`, `slice_u8`, and the rest, with `arena_i32(n)` and so on.
- [ ] **Slice methods.** `s.sub(start, n)` and `s.offset` read better than `subslice_f32(s, start, n)` and `slice_offset(s)`, and they work for every slice type. Keep the old names working for a while.
- [ ] **`T?` for every type.** `T?` becomes the short form of `Option[T]`, so `i32?` is a type and there is one idea of a missing value. `null` is its empty value (`None`), `if let` and `??` work on both spellings, and `T?` for strings, structs and arrays keeps compiling to a nullable reference, so nothing gets slower.
- [ ] **A step after `by` that is known only at run time.** Today it must be a constant, because its sign decides the direction. Allow any expression, checked once before the loop: a step of 0 panics, and the sign is read then.

## WebAssembly features

- [ ] **Scalar `f32`.** A real `f32` type with arithmetic at 32-bit precision, so reading a `slice_f32` no longer widens to `f64` and back. Literals take the type from context, as integers do.
- [ ] **More SIMD shapes.** `i32x4`, `i16x8`, `i8x16`, `i64x2` and `f64x2`, with loads from the matching slices, lane arithmetic, comparisons, shifts and shuffles. Also integer and byte-oriented operations such as saturating add, `avgr` and `dot`.
- [ ] **Relaxed SIMD.** Fused multiply-add (`f32x4_fma`) and the relaxed lane operations, where the result may differ in the last bit between machines. Opt-in by name, never chosen by the optimizer.
- [ ] **Signed narrow loads.** `load_i8`, `load_i16` and the matching views, using Wasm's sign-extending loads, next to the existing `load_u8` and `load_u16`.
- [ ] **Tail calls.** Emit `return_call` and `return_call_ref` for calls in tail position that are not self-recursion: mutual recursion and calls through function values then run in constant stack.
- [ ] **Exceptions.** Use Wasm exception handling (`throw`, `try_table`) for `panic`, so a test runner or the host can catch a panic and keep the instance, and add a way for Indy code to catch one.
- [ ] **Threads.** Shared memory, atomics (`atomic_load_i32`, `atomic_add_i32`, `wait`, `notify`) and a host helper that runs an exported function on Web Workers over the same memory. Browsers need the page served cross-origin isolated (COOP and COEP headers); the docs say how. A multi-threaded swarm step is the showcase.
- [ ] **JS Promise Integration.** An `extern async fn` whose JavaScript returns a promise; Indy calls it like any function and the instance suspends until it settles. Only where the browser supports JSPI.
- [ ] **Multiple memories and memory64.** A second memory for data that must stay apart, and `memory64` for buffers past 4 GiB. Lowest priority: few programs need either.
