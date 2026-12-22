# Why Indy is the way it is

Indy is a small, experimental language for compute-heavy code that JavaScript can host as WebAssembly. Ordinary programs should be easy to read, and programs where speed matters should have direct control of how their data is laid out. This page gives the reasons behind the larger choices. [LANGUAGE.md](LANGUAGE.md) says what the language is, and [COMPILER.md](COMPILER.md) how it is compiled.

## The language

**Say things once.** A new feature should make a program clearer or make something possible. A second spelling for what can already be said is not worth its cost.

**Types change only where you see it.** A literal takes the type around it, but a value that has a type needs a conversion such as `i64(n)`. Wrong sizes are easy to miss, and Wasm would not catch them.

**One idea of a missing value.** `T?` is `Option[T]`, for numbers as well as structs, and `null` is `None`. Every other value is there.

**Tuples cost nothing to pass.** They are loose values on the stack and in locals, so a function that returns a pair allocates nothing. A tuple is boxed only where Wasm holds a single value, such as a field or an element. Since a tuple cannot change, the box can be shared freely.

**Errors are values, and a panic is a bug.** A function that can fail gives a `Result`, and `?` passes the error on. A panic is a JavaScript exception, because its stack is what gives the line number, and a host can catch it like any other. `catch_panic` goes through JavaScript, which can catch a trap where Wasm cannot. A program with an `extern async fn` catches from Wasm instead, since no JavaScript function may be on the stack while it waits; traps go past it there.

### Looked at, and left out

- **Bare variants outside patterns,** `kind == Call` for `K.Call`. A short enum name costs two letters, and a bare one can clash with a local.
- **`x => x + 1` for lambdas.** `fn(x) => x + 1` is clear, and `.name` covers the shortest ones.
- **A test for null that narrows a field,** `if n.next != null`. Any call in between may change the field, so it would be wrong, or fail for reasons hard to see. `if let next = n.next` is as short.
- **`m?.wide`.** `if let` covers it.
- **Blocks of `fn`, of `import`, or of `pub` things of every kind.** A block is for names that need a line at most. A function has a body, so a block would only indent it once more.
- **A string builder.** V8 joins strings lazily, so `text += piece` is as fast as in JavaScript.

## Memory and SIMD

Arenas, slices, views and vectors are ordinary builtins. A program that never calls them pays nothing for them.

An arena gives out memory in order and takes it all back at once. A slice carries its length and checks each index. After `arena_reset()` a slice is stale: the compiler warns when it can see one used, and otherwise keeping track is up to the program.

There is no pointer type. Offsets, views and slices have covered what programs needed so far: sharing buffers with JavaScript, choosing a packed layout, and passing part of a buffer without a copy.

`const` arrays of numbers live in linear memory. As garbage-collected arrays they made a small build of SHA-256 20% slower than C. A second memory just for them slowed the loads around them in V8, so they sit in pages after the program's own.

## Threads

Wasm threads share linear memory and nothing else. Indy's threads are therefore instances of one module over one memory, which talk through that memory and atomics. A shared memory has to be imported: if the module made it, each worker would make its own.

## What the benchmarks taught us

[PERFORMANCE.md](PERFORMANCE.md) has the numbers.

- **Measure three things apart:** how fast the compiler is, how big the module is, and how fast it runs. One says little about another.
- **`f32` needs its own arithmetic.** Storing numbers as `f32` gained nothing while each was widened to `f64` and back. A real `f32` made that loop a quarter faster, and SIMD about three times.
- **Missing words cost more than missing optimizations.** The first run of hashes and ciphers was up to 4.5 times slower than C, mostly because Indy could not say what C says: rotations, unsigned arithmetic, whole words from memory, tables, and a helper that updates its caller's values. With those, and the optimizations they made possible, every kernel is within a few percent of Clang `-O3` or ahead of it.
- **Unrolling pays only where the counter picks something,** a table entry, a view's slot or an address, or where it saves moving variables around. Everywhere else it is only size. In a loop that rotates its variables, blocks as long as the rotation do as well as full unrolling, and other block lengths do worse.
- **For small code, one rule matters most:** a function of a dozen instructions still goes into a loop that calls it. Without that, xxHash32 was 3.5 times slower, to save 32 bytes.
