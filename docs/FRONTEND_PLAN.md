# Plan: a faster front end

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
2. **Check library headers once.** `analyze` still resolves the types of all 143 library function headers on every compile. Resolving can make instances of generic structs, which belong to the compile's type state, so a cache has to record those and replay them, or resolve a header only when the program first names the function.
3. **Less garbage in checking.** `checkBlock` makes three `Map`s for each block it checks, and the scope snapshots copy `Map`s. Undo logs, or maps made only when a block changes something, would cut that.
4. **The parser and the qualifying walk.** Parsing is about 9%, of which the lexer is a third. `qualifyNode` in `link.js` walks every user node again after parsing; the parser could record what it needs.
5. **The check of generic bodies** parses and links the program a second time. It could take a copy of the first parse instead.

## Checking a step

- `node scripts/check_same_output.mjs --programs 3000` must report every output the same.
- `scripts/test_all.mjs` must pass on Node 22 and 24.
- Time with the best of 8 runs over the tests and examples. The machine is noisy, so a change of less than 2% is within the noise.
