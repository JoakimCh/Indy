# Plan: a faster intermediate representation

This plan is about the JavaScript compiler, which is archived in [`bootstrap/`](../bootstrap/README.md); its paths are from before.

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
    this.pos = null; // where in the source: { line, col, file }, or null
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
  - `br_table`: `x` is the list of depths, the default last. The cleanup's tree keeps it as one leaf with a target per depth.
  - `call`: `a` is the function's number, given when functions are numbered. Until then its name sits in `x`.
  - `struct.get`: `a` is the type and `b` the field.
  - Loads and stores: `a` is the offset and `b` the alignment.
  - `i32.const`: `a` is the value. `i64.const`, `f32.const` and `f64.const` keep theirs in `x`.

  The table says which fields each op uses, so the assembler, the printer and a debug check read them in one place.
- **Shared positions.** The instructions of one statement share one `{ line, col, file }` object. Copying a position is `pos = from.pos`, with no spread. (A table of positions with an index in each instruction was the first idea; a shared object is as cheap and needs no table.)
- **Instructions stay shared.** Inlining puts the callee's instructions into the caller as they are, and the cleanup's shortcuts compare bodies instruction by instruction (`settled`, and the steps that skip a body they already left unchanged), so a pass still makes a new instruction instead of changing one. Copying is cheap with one class (about 12 ns against 19 ns for the spread objects), so this keeps most of the gain without a new rule to get wrong.
- **A structure index when needed.** One pass over a body fills an `Int32Array` that gives, for each `block`, `loop`, `if` and `else`, the index of its `end`, and for each `end`, the index of the construct it closes. Restructuring, forwarding, coalescing and the tail-call check read it instead of building trees and stacks. It is rebuilt after a pass that changes structure.
- **A readable form for debugging.** `show(body)` prints a body as WAT-like lines with source positions. Tests that look at bodies compare op names through the table.

Typed arrays would read about the same and allocate nothing per instruction, but inserting, deleting and inlining would need a builder for every edit. Objects of one class get almost all of the speed and keep the passes readable. If profiling after stage 2 shows instruction allocation still matters, typed arrays can be revisited for the hot passes alone.

## Stages

Each stage is one commit or a few. Before each commit, the output for every test and example, and for 3000 programs from the fuzzer's generator, must be byte for byte the same, source maps included. `node scripts/check_same_output.mjs --programs 3000` does this, comparing the working tree with the compiler at `HEAD` (or `--ref`). The fuzzers and `test_all` run as usual.

0. **WAT only when asked.** `compile()` returns `wat` as a getter that prints on first read. That is about 4.5% of compile time, with no change to callers.
1. **The op table.** Write `ops.js` from the tables in `assemble.js`, `emit_wat.js` and `cleanup.js`, and make all three use it, still keyed by today's op names. Nothing else changes. It is the foundation, and it checks that the table is complete.
2. **The back end on the new IR.** Done.
   - `lower()` converts every body to `Ins` once, after the last function is lowered and before the optimizer (`toInsBody` in `src/compiler/ins.js`).
   - The steps after that in `lower.js`, and `optimize.js`, `cleanup.js`, `tail-calls.js`, `emit_wat.js` and `assemble.js`, read `op`, `a`, `b`, `x` and `pos`.
   - `like()` is gone: a new instruction takes `pos` from the one it replaces.
   - The emitters stay as they are. This stage holds most of the speed-up.
3. **Emitters make `Ins` directly.** Done. Small helpers (`I.get(local)`, `I.i32(value)`, `I.br(depth)` and so on) replace the object literals, and the conversion in stage 2 is deleted. A script did the literals with a fixed op name, using the op table to pick the helper; the rest (memory accesses built from spreads, ops named at run time) were done by hand. About 900 places in all, in one commit, since the same-output check covers them together.
4. **The structure index.** Replace `toTree`/`flatten` in the cleanup, the arm stacks in `forwardLocals` and `coalesceLocals`, and `jumps` in `tail-calls.js` with the index. On hold: a profile after stage 3 puts all of that code, with what it calls, at a few percent of compile time. `restructure` is 1.65%, of which building and flattening the tree is 0.64%; `forwardLocals` is 2.8% and `coalesceLocals` 2.3%, mostly not their arm stacks; `jumps` is 0.3%. The index would save 1 to 2% and mean rewriting the restructuring rules, which read naturally on the tree. Garbage collection (16%) and the front end (`analyze.js`, `link.js`, `check-expressions.js`, `lower.js`, together about 30%) are bigger targets.

## What to expect

- The passes that read instructions should become 3 to 5 times faster. They are about 30% of compile time, so compiles should be 20 to 25% faster in all, with less garbage collection.
- Stage 0 alone gives about 4.5%. Stage 2 gives most of the rest.
- Measured: stage 0 made compiling the tests and examples about 6% faster, stage 1 changed nothing, stage 2 about 15% more (best of 8 runs, 1270 ms to about 1050 ms on a noisy machine), and stage 3 about 4% more.
- The other half of compile time, checking types and emitting (`check-expressions.js`, `analyze.js`, `lower.js`, `link.js`), is not touched by this plan. [FRONTEND_PLAN.md](FRONTEND_PLAN.md) is its plan.

## Risks

- **A wrong immediate.** For example, `a` read as a depth where it holds a local. The same-output check catches it on the first program that uses the op, and a debug mode can check every instruction against the table.
- **Changing an instruction in place before every copy is a real copy.** Until stage 2 is complete, the rule against changing instructions stays. A debug mode that freezes instructions makes any in-place change throw.
- **Code that reads instructions from outside the compiler.** `test_simd.mjs` and `test_arena.mjs` look at `ir.functions`. They move to `show()` or to op names from the table. Nothing in `src/lsp` or the playground reads instructions.
