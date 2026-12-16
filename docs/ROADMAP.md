# Roadmap

What is planned next, as a checklist. A box is ticked in the commit that finishes the item, and the item's entry in [LANGUAGE.md](LANGUAGE.md) or [HOST.md](HOST.md) is written in the same commit.

## Language quirks

- [x] **Globals that hold references.** A top-level, module, or `global` `mut` can start from any value: a struct, an array, a list, a function value, `null`, or a function's result. Values that are not const expressions are computed by a Wasm start function, in declaration order.
- [x] **Drop the old conversion names.** `i32_f64(x)`, `f64_i32(x)` and the other `from_to` names are gone; `f64(x)` and `i32(x)` do the same, and the error for an old name names its replacement.
- [x] **A block `if` or `match` can be a function's result.** When a function ends in an indented `if`, `if let`, or `match`, the last line of each branch is its result, with tail calls in those lines optimized like any other.
- [x] **Slices of every number type.** `slice_u8`, `slice_u16`, `slice_i32`, `slice_u32`, `slice_i64` and `slice_u64` join `slice_f32` and `slice_f64`, from `arena_u8(n)` and so on.
- [x] **Slice methods.** `s.sub(start, n)` and `s.offset` work on every slice type. The old `subslice_f32(s, start, n)` and `slice_offset(s)` still work.
- [x] **`T?` for every type.** `T?` is the short form of `Option[T]`, so `i32?` is a type and there is one idea of a missing value. `null` is `None`, a `T` becomes `Some` where a `T?` is wanted, `if let`, `??` and `== null` work on both spellings, and `T?` of a reference type is still a nullable reference.
- [x] **A step after `by` that is known only at run time.** Any `i32` expression works. It is read once before the loop: a step of 0 panics, and its sign picks the direction. A constant 0 is still a compile error.
- [x] **Second quirks review.** `for` variables are read-only; `List`, `Map` and `Set` hide their internals and compare by content with `==`; string escapes are checked; `sin`, `pow`, `random` and the rest of `Math` are built in; `%` works on `f64` and `f32`; `arr.to_list()` copies an array into a `List`; integer stores take signed or unsigned values of their width; and the errors for common slips from other languages name the Indy spelling.

## Language and library gaps

- [x] **Library helpers.** `List` gets `sum`, `min`, `max`, `min_by_key`, `max_by_key`, `sort_by_key`, `extend`, `concat` (and `xs + ys`), `flat_map`, `dedup`, `swap`, `take`, `skip`, `repeat`, `binary_search` and `join`; `Map` gets `update`; strings get `count`, `strip_prefix`, `strip_suffix`, `pad_start`, `pad_end` and `reverse`; integers get `pow` and the ASCII character classes `is_digit`, `is_alpha` and the rest.
- [x] **Tuples as ordinary values.** A tuple can be a parameter, a field, a variant's value, a global, an element of an array or `List`, a `Map` key or value, a type argument, or a value of another tuple; lambdas take, give and capture them. `==`, `<` and `hash` work on whole tuples, so lists of tuples sort and tuples are keys. `match` takes tuple patterns, nested and inside variants, and checks that they cover every case. A tuple passed or returned is still its values, with nothing allocated.
- [x] **Library on tuples:** `xs.zip(ys)`, `xs.enumerate()`, `m.entries()`, `s.split_once(sep)`, `s.chars()`, `s.utf8()` and `s.utf8_len()`, and `for (a, b) in pairs` to take each pair apart.
- [x] **Labeled `break` and `continue`:** `outer: for ...` or `outer: while ...` names a loop, and `break outer` or `continue outer` leaves or restarts it from a loop inside.
- [x] **Smaller syntax:** `a ** n`; `let ((a, b), c) = ...` and `let Point(x, y) = p`, also in `for`; `Point(..p, x: 5)` to copy with changes; and ranges as values, `(0..5).to_list()`, as a `Range` that `for` walks without a list.

## Follow-ups

- [ ] **Editor support for the new syntax.** Hover, rename and references in the language server for names bound by `let ((a, b), c)` and `let Point(x, y)`, loop labels, `**`, `..p` and range values; the VS Code grammar for `**` and labels; playground examples for tuples, `zip` and `enumerate`, labeled loops and copy with changes.
- [ ] **Generic methods on any struct.** `fn Range.map[U](...)` is refused today because `Range` is not generic, so `(1..=5).map(f)` goes through `.to_list()`. Lifting that lets any struct have methods with type parameters of their own.
- [ ] **What tuples cost when stored.** A tuple in a `List`, `Map` or field is a box, one allocation each. Measure, for example sorting a `List[(i32, i32)]` against two parallel lists, and decide whether it needs work.
- [ ] **Third quirks review.** Look for places where the new features and the old ones disagree.
- [ ] **On hold: loop hints, partial unrolling, and parallel assignment** for rotating state, such as `(a, b) = (b, a + b)`.

## Compiling Indy in Indy

A compiler written in Indy, built by the JavaScript one and then by itself. The aim is a compiler that is faster than the JavaScript one: compiled ahead of time instead of warming up in a JIT, dispatching on node kinds with jump tables, keeping its trees in linear memory, and checking functions on several threads. Each language change below is worth having for every program, self-hosting or not.

- [x] **Research and plan.** How to write the compiler in Indy: the shape of the tree, interned names, how errors travel, what stays in JavaScript, and the order to port the passes in. Written up in [SELF_HOSTING.md](SELF_HOSTING.md): a cold compile is 6 to 33 times slower than a warm one today, which a compiler in Wasm mostly avoids; the tree starts as immutable GC enums with ids and side tables, and each step is checked for byte-identical output against the JavaScript compiler.
- [x] **A lexer experiment.** [`selfhost/lexer.indy`](../selfhost/lexer.indy) gives the same tokens as `lexer.js` on 5,516 sources (`scripts/test_selfhost.mjs`), and at first lexed 197 KB 1.7 times faster cold and 2.3 times faster warm (`scripts/bench_lexer.mjs`; [SELF_HOSTING.md](SELF_HOSTING.md#the-lexer-experiment)).
- [x] **`match` as a jump table.** A `match` on an enum's tag, or on integer literals that lie close together, becomes one `br_table` instead of a chain of comparisons, so a `match` over sixty node kinds costs the same as over two. Done for three or more arms without guards or nested patterns; others keep the chain.
- [x] **A byte buffer.** A growable `Bytes` in the library, with pushes of a byte, a LEB128 number, a string's UTF-8, and other `Bytes`, and a copy into linear memory for JavaScript to read: for writing Wasm, and any binary format. Kept in packed `i32[]` words, so it needs no arena and no new array type. Floats give their bits with `x.to_bits()`, and `f64_from_bits(n)` turns them back.
- [x] **A string builder.** Measured, and not needed. A million `text = text + piece` in compiled Indy take 179 ms for 4 MB, against 237 ms for the same loop in JavaScript: V8 keeps the result as a rope and copies it once, when it is first read. Only reading the text while it grows is slow (a read every 1,024 pieces makes the same loop take 1 s), and a compiler writes its WAT and messages without doing that.
- [x] **Interned names.** `Names` gives each distinct string an `i32` and back, so scopes and type tables key on integers. `intern_part` takes a name out of the source without a substring when it has seen it before; that is only about 8% faster than a substring and a `Map` (V8 makes substrings cheaply), so the gain is the table, not the speed.
- [x] **What the lexer asked for.** `x in [a, lo..=hi]` and `x not in`, which write out the comparisons; plain enums as numbers (`i32(kind)`, `Kind(n)`, and `<` by declaration order); `s.at(i)`, a look-ahead that gives `-1` past the end. In the optimizer: functions of a dozen instructions always inlined, `lo <= x and x <= hi` as one unsigned comparison, comparisons joined without branches, and no `eqz` after a comparison. The lexer now lexes about 2.2 times faster than `lexer.js` cold and 2.6 times warm ([SELF_HOSTING.md](SELF_HOSTING.md#what-the-lexer-asked-for)).
- [ ] **Records in linear memory.** A struct whose fields live at fixed offsets in memory, read and written as plain loads and stores through a typed address, instead of offsets worked out by hand: for flat, cache-friendly trees and tables with nothing for the garbage collector to do.
- [x] **Identity for tree nodes.** Wasm cannot hash an object by its address, as JavaScript's `Map` does. Decided: an id on each node, handed out by the parser, and tables indexed by it ([SELF_HOSTING.md](SELF_HOSTING.md#the-tree)).
- [ ] **Parallel passes.** With trees in shared linear memory, check and lower function bodies on several threads, which a JavaScript compiler cannot do without copying its trees between workers.

## WebAssembly features

- [x] **Scalar `f32`.** A real `f32` type with arithmetic at 32-bit precision. Reading a `slice_f32`, a `view_f32` or an `f32x4` lane gives an `f32`, so float buffers no longer widen to `f64` and back. Float literals take `f32` from context.
- [x] **More SIMD shapes.** `i32x4`, `i16x8`, `i8x16`, `i64x2` and `f64x2` join `f32x4`, with masks for every lane width. Each loads from its signed and unsigned slices and has lane arithmetic, comparisons, shifts, saturating add and subtract, `avgr_u`, `dot`, widening and narrowing, float and integer conversions, `i8x16_shuffle` and `swizzle`, and `_bits` to read a vector as another shape. Every builtin is checked against a JavaScript model.
- [x] **Relaxed SIMD.** `f32x4_relaxed_fma` and `fnma` for both float shapes, `relaxed_min` and `max`, `relaxed_select`, `i8x16_relaxed_swizzle`, `relaxed_trunc`, `i16x8_relaxed_q15mulr`, and the relaxed byte dot products. Every name contains `relaxed`; the optimizer never chooses one. The deterministic `extmul`, `extadd_pairwise`, `q15mulr_sat`, `pmin` and `pmax`, and the `f64x2` conversions came with them.
- [x] **Signed narrow loads.** `load_i8`, `load_i16`, `view_i8`, `view_i16`, `slice_i8` and `slice_i16` read with Wasm's sign-extending loads, next to the unsigned `u8` and `u16` forms.
- [x] **Tail calls.** Calls in tail position become `return_call` and `return_call_ref` in every build, including calls the inliner left behind: mutual recursion and calls through function values run in constant stack.
- [x] **Exceptions.** `catch_panic(f)` gives `Ok` with `f`'s result, or `Err` with the message if it panics, through a Wasm `try_table` that catches `WebAssembly.JSTag`. A panic stays a JavaScript exception, so its line number still comes from the stack, the host can catch one and keep the instance, and errors from `extern fn` code are caught too. Traps cannot be caught; the docs say so.
- [x] **Threads.** `memory 1..N shared`, atomics (`atomic_load_i32`, `atomic_add_i32`, `atomic_cas_i32`, `atomic_wait_i32`, `atomic_notify`, `atomic_fence` and the `i64` twins), `slice_f32(offset, length)` to rebuild a slice in another thread, and `startThreads` in `src/indy-threads.js`, which runs exports on Web Workers or Node worker threads over the same memory. `scripts/serve.mjs` serves the repository cross-origin isolated. The swarm finds its forces on every core, about 3× as fast on four threads, and the same bit for bit.
- [x] **JS Promise Integration.** An `extern async fn` whose JavaScript returns a promise; Indy calls it like any function and the instance suspends until it settles. Only where the browser supports JSPI.
- [x] **Multiple memories and memory64.** `memory scratch 1..N` adds a named memory beside the main one, reached as `scratch.load_i32(p)`, `scratch.copy_in(dst, src, n)` and so on, and exported to JavaScript under its name. `memory64 big 1..N` is one with `i64` addresses, for buffers past 4 GiB, and `memory64 1..N` makes the main memory 64-bit (its builtins take `i64` addresses; it has no views, slices or arena). A 32-bit named memory has views and slices too (`scratch.slice_f32(offset, n)`, of type `scratch.slice_f32`). A named memory has its own atomics (`counts.atomic_add_i32(p, 1)`) and can be `shared`, imported as `"indy:thread"` `"memory.counts"` and passed to `startThreads` as `memories`. The arena stays on the main memory.

## Code size

- [x] **A build for small code.** `indy compile --small`, `build --small`, or `optimize: "size"` keeps the optimizer's rewrites but copies no loop bodies, and copies a function into its callers only where that makes the module smaller, or where it is small and the call sits in a loop. The tests and examples are a quarter smaller than the default optimized build and 13% smaller than the unoptimized one. Every hash and cipher kernel is smaller than Clang `-Os`, and together they run as fast as it. `test_lang`, `test_compare` and the differential fuzzer run every program in this build as well.
- [x] **Const tables in linear memory.** `const` arrays are stored in pages after the main memory's, in the narrowest width that holds every entry, and a read whose index is provably in range is a single load. The small builds of SHA-256 and SHA-512 got 15–20% faster and 10% smaller. Using a whole table as a value now copies it, which fixed a program that could write into a table through a parameter.
- [x] **SHA-2 and AES in the small build.** Two rewrites Clang also makes brought them level with `-Os`: a table or view index cut from a word, `(x >> 16) & 255`, takes the entry size into its shift and mask, and `(a & b) ^ (a & c)` reads `a` once, as `a & (b ^ c)`. They help the default build too: AES, SHA-256 and SHA-512 got 6–8% faster, and CRC-32 7%. The fuzzer writes both forms, and finds a rewrite that drops the check on an arithmetic shift's sign within a few hundred seeds.

## Compiler speed

The stages of [IR_PLAN.md](IR_PLAN.md). Each leaves the output the same, as `scripts/check_same_output.mjs` checks.

- [x] **WAT only when asked.** `compile()` prints WAT the first time something reads `wat`, in the compile's own type state, which it keeps for that. Compiling the tests and examples got about 6% faster.
- [x] **One op table.** `src/wasm/ops.js` lists every op with its encoding, immediates, stack effect and flags, and the assembler, the WAT printer and the cleanup use it. A one-off check gave every op sample immediates and got the same bytes and text from the old code and the new; `test_assemble` checks the table itself.
- [x] **The back end on instructions of one shape.** Each lowered function becomes `Ins` objects; the optimizer, cleanup, tail calls, WAT printer and assembler work on them. They are still never changed in place, since inlining shares them and the cleanup's shortcuts compare them by identity. Compiling the tests and examples got about 15% faster.
- [x] **Emitters make `Ins` directly.** `I.get(local)`, `I.i32(value)`, `I.br(depth)` and the like in `ins.js` replace about 900 object literals, and the conversion before the optimizer is gone. About 4% faster again.
- [ ] **A structure index** instead of trees and stacks rebuilt in each pass. On hold: measured at 1 to 2% to gain (see the plan).

The front end has a plan of its own, [FRONTEND_PLAN.md](FRONTEND_PLAN.md), with the same rule.

- [x] **Share what never changes.** The library's declarations and function headers, and the table of built-in functions, are made once per process, frozen, and shared by every compile; type and parse errors carry no stack trace. A one-function program compiles in about 1.0 ms instead of 2.3, and the tests and examples about 17% faster.
- [x] **Let V8 optimize the hot loops.** `analyze`'s loop over functions is a function of its own, `typeName` makes no closures, and the qualifying walk in `link.js` skips modules with nothing to rename. `analyze` takes about 40% less time, and compiling the tests and examples about 5% less.
- [ ] **Check library headers once** instead of on every compile. On hold: about 3% of compile time, and a cache would have to replay how resolving a header makes generic instances.
- [ ] **Less garbage.** Measured: no one place makes much of it, and the small cuts tried did not change compile time (see the plan).
- [x] **A cheaper lexer:** operator tables made once, names read as one slice. Lexing takes about a third less time.
- [ ] **A cheaper parse.**
- [ ] **The check of generic bodies without a second parse.**
