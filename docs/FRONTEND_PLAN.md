# Plan: a faster front end

This plan is about the JavaScript compiler, which is archived in [`bootstrap/`](../bootstrap/README.md); its paths are from before.

[IR_PLAN.md](IR_PLAN.md) made the back end (the optimizer, cleanup, WAT printer and assembler) faster. This plan does the same for the front end, which reads the program, checks it and emits instructions, and for the garbage it makes. As in IR_PLAN, every step leaves the output byte for byte the same: `node scripts/check_same_output.mjs --programs 3000` compares the working tree with `HEAD` for every test and example and for 3000 generated programs, with and without the optimizer, source maps included.

## Where the time goes

Measured after IR_PLAN stage 3, compiling the tests and examples (176 files), with garbage collection counted in the phase that caused it:

| phase | share |
|---|---|
| parse | 8.6% |
| link | 12.8% |
| analyze | 15.1% |
| lower (checking, emitting, optimizing) | 52.2% |
| assemble | 6.7% |
| check of generic bodies | 4.5% |

Garbage collection on its own is about 16%.

A program with one function took 2.1 ms to compile, and almost all of that was the library, paid by every compile. Linking copied the header of each of the library's 143 functions, and its structs, for each compile, and defined a getter on each function for its body. `analyze` built its table of about 500 built-in functions (SIMD, memory, arena, conversions) from scratch. Across the 176 files that fixed cost was about a third of the total.

## Steps

1. **Share what never changes.** Done.
   - A check that compared each compile's copy of the library with the original, over all of `test_all`, found that checking changes only function bodies. Struct, const and alias declarations and function headers stay as the parser made them.
   - So the library is parsed once per process and frozen. Each compile shares the declarations and headers and gets its own function objects, whose bodies are still copied on first read. The body getter is on one shared prototype instead of being defined on every function. Freezing means a change that would leak from one compile into the next throws instead.
   - The built-in function table is made once per process for each memory width, also frozen, and each compile copies the `Map`.
   - `TypeError` and `ParseError` are made without a stack trace. Checking and parsing throw and catch many of them while trying one reading and then another, and a stack trace cost more than the rest of the error. Their messages and spans are unchanged.
   - A one-function program now compiles in about 1.0 ms instead of 2.3. Compiling the tests and examples is about 17% faster (904 ms to 746, best of 8 runs).
2. **Let V8 optimize the hot loops; skip work nobody asked for.** Done.
   - `analyze` is too big for V8 to optimize, so the loop over every function (143 of them the library's) ran in V8's baseline tier. Its body is now a function of its own, and so is the step that turns the module table into `Map`s, which also reads the tables with `for`-`in` instead of making arrays of entries. `analyze` over the tests and examples went from about 60 ms to 36.
   - `typeName`, which checking calls for a cache key on every expression, makes no closures and runs its regular expression only on names that hold a type parameter. `typeOfExpr` names a type for the language server only when the language server asked for types.
   - Qualifying names in `link.js` only renames the names a module declares, so a module that declares no structs or aliases is not walked. The walk no longer makes arrays and closures at every node.
   - Compiling the tests and examples is about 5% faster again (736 ms to 690, best of 8).
   - A prototype per library function, holding its header, so that a compile would make only an empty object for each, was slower: every function then had a hidden class of its own, and reading its fields went megamorphic.
3. **Check library headers once.** On hold. `analyze` still resolves the types of all 143 library function headers on every compile. Resolving can make instances of generic structs, which belong to the compile's type state, push interface checks and set where an error in the library is reported, so a cache would have to replay all of that in order, or resolve a header only when the program first names the function, which changes the order instances are made in. Measured after step 2: `analyze` takes about 19 ms over the 176 files for the library alone, against 36 ms in all, so about 3% of compile time, and a cache could save perhaps two thirds of that.
4. **Less garbage.** A compile of a test or example allocates about 3 MB, and no one place makes much of it: a sampling heap profile that counts collected objects puts the largest share of any one function, `analyze` with the `Map`s and iterator steps it makes, at under 6%. `checkBlock` makes three `Map`s for each block it checks, and the scope snapshots copy `Map`s, about 7% of allocation together; walking bodies with `Object.entries` (`capturedMutNames`, `collectMutArgs`) about 4.5%; the assembler's byte arrays about 14%. Tried and measured: `for`-`in` in place of `Object.entries` in `capturedMutNames`, index loops in `analyze`, and copying the built-in table from an array. Each cut allocation, and none changed compile time beyond the noise: the objects die young, and V8 collects young objects cheaply. Less garbage needs fewer objects made per node or instruction, which is a larger change than this plan's steps.
5. **The parser.** Parsing is about 9%, of which the lexer was a third.
   - Done for the lexer: it made the tables of two- and three-character operators afresh for every token, and joined four, three and two characters to look each up. The tables are made once, and a length is tried only when the character can start an operator that long. A name is one slice instead of a regular expression and a string join per character, a keyword's token kind comes from a table, and a token is made with its file instead of getting it in a second pass. Lexing the tests and examples went from about 18 ms to 11.5, and parsing from about 30 to 23: 1 to 2% of a compile.
   - `lower` built an index of imports by name that nothing read; it is gone.
   - The parser itself is left. It throws and catches `ParseError` to try a reading (`tryTypeArgs`, `tryTypeList`); those are cheap now that they carry no stack trace.
6. **The check of generic bodies** parses and links the program a second time. It could take a copy of the first parse instead.

## So far

Steps 1, 2 and the lexer part of 5 together: compiling the tests and examples went from about 830 ms to 600 (best of 8, against the compiler before this plan), and a one-function program from about 1.6 ms to 0.8. Lowering (checking, emitting and optimizing) is now about 60% of compile time, and assembling about 10%.

## Checking a step

- `node scripts/check_same_output.mjs --programs 3000` must report every output the same.
- `scripts/test_all.mjs` must pass on Node 24 and 26.
- Time with the best of 8 runs over the tests and examples. The machine is noisy, so a change of less than 2% is within the noise.
