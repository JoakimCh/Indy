# Plan: a faster intermediate representation

The back end of the compiler works on a list of Wasm instructions per function. This plan replaces how those instructions are stored, in stages that each ship alone and leave the output byte for byte the same.

## Why

Compiling the tests and examples spends about 30% of its time in the passes that read and rewrite instructions: the cleanup (15%), the rest of the optimizer (7%), WAT text (4.5%) and the assembler (4.3%). Part of the 11% in garbage collection is theirs too. Each of those passes costs 50 to 150 ns per instruction, for work that is a few comparisons.

A measurement over the 88,832 instructions the tests and examples compile to: one simple pass (which locals are read, which sets follow a constant), written three ways.

| How the instructions are stored | Time per instruction |
|---|---|
| Today: objects of 39 shapes, ops as strings | 37 ns |
| Objects of one shape, ops as numbers | 8 ns |
| Typed arrays, one per field | 7 ns |

The difference is how V8 reads a property. Today an instruction is whatever object literal its emitter wrote: `{ op, index }`, `{ op, value, line, col, file }`, `{ op, typeIdx, fieldIdx }` and 36 more key sets. Code that reads `ins.op` across all of them cannot use a fixed offset and goes through a slower, general lookup each time. Objects that all have the same fields in the same order are read at a fixed offset, as fast as an array.

Today's IR has other costs besides the reads:

- **225 ops, named by strings.** The assembler and the WAT printer find each op in tables keyed by name, and the cleanup tests for an op by comparing against strings and looking it up in several tables.
- **Source lines on each instruction.** About 70% of instructions carry `line`, `col` and `file`. Keeping them takes `like()`, which copies an instruction with a spread whenever it is replaced, and `pinLines`, which writes them onto instructions that lack them.
- **Shared instructions.** An inlined copy shares instruction objects with the function it came from, so no pass may change one in place. Every change makes a new object, and usually a new body array.
- **Structure as flat markers.** `block`, `loop`, `if`, `else` and `end` are entries in the list. Every pass that needs to know which construct an instruction is in rebuilds that knowledge: `toTree` and `flatten` in each restructuring round, the arm stacks in `forwardLocals` and `coalesceLocals`, `jumps` in `tail-calls.js`.
- **WAT text on every compile.** `compile()` always prints the module as WAT, though only the playground, the CLI's `--wat` and some tests read it.

## Today's IR in numbers

- A function is `{ name, params, returnType, extraResults, locals, allLocals, body, typeIdx }`. Its body is an array of instruction objects.
- About 650 object literals make instructions: in `emit-expr.js`, `emit-stmt.js`, `emit-loops.js`, `emit-memory.js`, `emit-enums.js`, `emit-text.js`, `simd.js` and `lower.js`.
- The readers:
  - `lower.js` after lowering: it finds the library functions in use, numbers calls, gives memory accesses their memory's index, and works out which functions can suspend.
  - `optimize.js`: inlining, strength reduction, scalar replacement, reachability.
  - `cleanup.js`, `tail-calls.js`, `emit_wat.js` and `src/wasm/assemble.js`.
  - Two tests that look at a body.
- The most common ops: `local.get` 23%, `i32.const` 13%, `local.set` 8%, `call_import` 6%, `end` 4%.
- The immediates in use: `index`, `value`, `depth`, `typeIdx`, `fieldIdx`, `func`, `importKey`, `gid`, `result`, `blockTypeIdx`, `align`, `offset`, `mem`/`memName`, `lane`, `lanes`, `heap`, `type`, `arity`.

## The new IR

Every instruction is an object of one class, with the same fields in the same order:

```js
class Ins {
  constructor(op, a = 0, b = 0, x = null) {
    this.op = op;   // a small number, from the op table
    this.a = a;     // first integer immediate
    this.b = b;     // second integer immediate
    this.x = x;     // anything else: a BigInt, a float, a string, an array of lanes
    this.pos = -1;  // where in the source, or -1
  }
}
```

- **One op table.** A new `src/wasm/ops.js` lists every op once. Each entry gives:
  - its number and name;
  - its Wasm encoding;
  - what `a`, `b` and `x` hold for it;
  - its stack effect, in values popped and pushed;
  - flags: pure, can trap, branches, opens a construct, ends one.

  From it come the assembler's opcode tables, the WAT printer's names, and the cleanup's `PURE_UNARY`, `PURE_BINARY`, `BINARY_I32` and similar tables. Four lists that must agree become one.
- **Immediates by family.**
  - `local.*`: `a` is the local.
  - `br` and `br_if`: `a` is the depth.
  - `call`: `a` is the function's number, given when functions are numbered. Until then its name sits in `x`.
  - `struct.get`: `a` is the type and `b` the field.
  - Loads and stores: `a` is the offset and `b` the alignment.
  - `i32.const`: `a` is the value. `i64.const`, `f32.const` and `f64.const` keep theirs in `x`.

  The table says which fields each op uses, so the assembler, the printer and a debug check read them in one place.
- **Positions in a table.** Each compile keeps a list of `{ file, line, col }`, and an instruction holds the index of its entry. Copying a position becomes `ins.pos = from.pos`, with no spread and no new object.
- **Each body owns its instructions.** Inlining copies the callee's instructions: one allocation of the same class each, which is about what it costs today, since every local access is rewritten anyway. After that, a pass may change an instruction in place. That removes most of the allocation in the cleanup.
- **A structure index when needed.** One pass over a body fills an `Int32Array` that gives, for each `block`, `loop`, `if` and `else`, the index of its `end`, and for each `end`, the index of the construct it closes. Restructuring, forwarding, coalescing and the tail-call check read it instead of building trees and stacks. It is rebuilt after a pass that changes structure.
- **A readable form for debugging.** `show(body)` prints a body as WAT-like lines with source positions. Tests that look at bodies compare op names through the table.

Typed arrays would read about the same and allocate nothing per instruction, but inserting, deleting and inlining would need a builder for every edit. Objects of one class get almost all of the speed and keep the passes readable. If profiling after stage 2 shows instruction allocation still matters, typed arrays can be revisited for the hot passes alone.

## Stages

Each stage is one commit or a few. Before each commit, the output for every test and example, and for 3000 programs from the fuzzer's generator, must be byte for byte the same, source maps included. `node scripts/check_same_output.mjs --programs 3000` does this, comparing the working tree with the compiler at `HEAD` (or `--ref`). The fuzzers and `test_all` run as usual.

0. **WAT only when asked.** `compile()` returns `wat` as a getter that prints on first read. That is about 4.5% of compile time, with no change to callers.
1. **The op table.** Write `ops.js` from the tables in `assemble.js`, `emit_wat.js` and `cleanup.js`, and make all three use it, still keyed by today's op names. Nothing else changes. It is the foundation, and it checks that the table is complete.
2. **The back end on the new IR.**
   - Convert each function to `Ins` right after it is lowered: one pass, in `lowerFunctionOnce`.
   - Rewrite the post-lowering steps in `lower.js`, then `optimize.js`, `cleanup.js`, `tail-calls.js`, `emit_wat.js` and `assemble.js`.
   - Drop the shared-instruction rule and `like()`.
   - The emitters stay as they are. This stage holds most of the speed-up.
3. **Emitters make `Ins` directly.** Small helpers (`I.get(local)`, `I.i32(value)`, `I.br(depth)` and so on) replace the object literals, one emitter file per commit, until the conversion in stage 2 has nothing left to convert and is deleted. This is mechanical, but it touches about 650 places.
4. **The structure index.** Replace `toTree`/`flatten` in the cleanup, the arm stacks in `forwardLocals` and `coalesceLocals`, and `jumps` in `tail-calls.js` with the index.

## What to expect

- The passes that read instructions should become 3 to 5 times faster. They are about 30% of compile time, so compiles should be 20 to 25% faster in all, with less garbage collection.
- Stage 0 alone gives about 4.5%. Stage 2 gives most of the rest.
- The other half of compile time, checking types and emitting (`check-expressions.js`, `analyze.js`, `lower.js`, `link.js`), is not touched by this plan. It needs a plan of its own, starting with a profile of `checkExpression` and `typeOfExpr`.

## Risks

- **A wrong immediate.** For example, `a` read as a depth where it holds a local. The same-output check catches it on the first program that uses the op, and a debug mode can check every instruction against the table.
- **Changing an instruction in place before every copy is a real copy.** Until stage 2 is complete, the rule against changing instructions stays. A debug mode that freezes instructions makes any in-place change throw.
- **Code that reads instructions from outside the compiler.** `test_simd.mjs` and `test_arena.mjs` look at `ir.functions`. They move to `show()` or to op names from the table. Nothing in `src/lsp` or the playground reads instructions.
