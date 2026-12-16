# Compiling Indy in Indy

A plan for writing the compiler in Indy: why it could be faster than the JavaScript one, how its data would be laid out, what stays in JavaScript, the order to port it in, and what the language needs first. Nothing here is built yet beyond the language changes the [roadmap](ROADMAP.md#compiling-indy-in-indy) ticks off.

## Why it could be faster

Most compiles that people wait for are cold. The CLI starts a new process for each file, and the playground compiles once after the page loads. Measured with `node` on this machine:

| | Small test (`tests/lang/match_table.indy`) | Larger example (`examples/lab/web_swarm.indy`) |
|---|---|---|
| Loading the compiler's modules | 64 ms | 50 ms |
| First compile | 167 ms | 253 ms |
| Compile after 30 warm-up compiles | 5 ms | 41 ms |

A first compile is 6 to 33 times slower than a warm one. The difference is V8 at work on the compiler: parsing its 19,000 lines, running them in the interpreter, then compiling the hot functions. A compiler in Wasm skips most of that. V8 compiles a Wasm module with its baseline compiler as fast as it can read it (several megabytes a second), and the code is already typed, so it runs at close to its final speed from the first call. A cached module (in the browser's code cache, or with `WebAssembly.Module` serialized by the CLI) does not even need that.

Warm compiles have room too. In the warm profile ([IR_PLAN.md](IR_PLAN.md), [FRONTEND_PLAN.md](FRONTEND_PLAN.md)), garbage collection is about 16%, and much of the rest goes to `Map` lookups keyed by strings and to walking trees of objects with many shapes. In Indy:

- **Names are numbers.** Each name is interned once in the lexer; scopes, struct tables and function tables key on `i32`, or are arrays indexed by it.
- **Dispatch is a jump table.** `match` on a node kind is one `br_table` (done).
- **Instructions are columns.** The IR is four growable `i32[]` columns (op, a, b, x) instead of one object per instruction: nothing for the collector to trace, and a pass over a body is a loop over arrays.
- **Several threads.** Function bodies are checked and lowered independently once the headers are known. JavaScript cannot share its trees between workers; Indy can, once they live in shared linear memory.

The aim is a cold compile under 20 ms and a warm compile at least as fast as the JavaScript one's. The [lexer experiment](#the-lexer-experiment) tested the argument on the first pass before anything else was ported.

## The lexer experiment

[`selfhost/lexer.indy`](../selfhost/lexer.indy) is `lexer.js` ported to Indy: about 600 lines, built into a 13 KB Wasm module. Tokens go into columns (kind, line, column, value), names are numbered with `Names` (the keywords first, so a name's number tells whether it is one), and the operators are one `match` on the character, which compiles to a 95-entry `br_table`. `node scripts/test_selfhost.mjs` checks it against `lexer.js` on every `.indy` file in the repository and on six changed copies of each (cut short, or with a quote, a tab, a backslash or a bad escape swapped in), 5,516 sources in all: the same tokens, values and positions, or the same error at the same place.

`node scripts/bench_lexer.mjs` lexes every file that lexes, joined into one 197 KB source of 69,357 tokens:

| | `lexer.js` | `lexer.indy` |
|---|---|---|
| Cold: a new process loads the lexer and lexes once | 59.0 ms | 33.8 ms |
| of which loading | 0.9 ms | 5.3 ms (the runtime, and compiling the Wasm) |
| Warm: best of 40 runs in one process | 19.3 ms | 8.4 ms |

The Indy lexer is 1.7 times faster cold and 2.3 times faster warm, with nothing tuned. The JavaScript lexer makes an object per token, which the Indy one does not, so part of the difference is the design the port allows rather than Wasm itself; that is the point of porting. Reading the JavaScript string in place, through the string builtins, is fast enough that copying the source into linear memory as UTF-8 was not worth trying.

## What stays in JavaScript

The compiler becomes a Wasm module with one job: source text in, a module's bytes and a list of errors out. These stay in JavaScript:

- the CLI (`scripts/indy.mjs`): files, arguments, running the result;
- the language server and the playground's editor;
- the host runtime (`src/indy-runtime.js`, `src/host.js`), which a compiled program needs anyway;
- the formatter's command, though the formatter itself can move with the parser.

**In.** The source arrives as a JavaScript string. With the JS string builtins, `s[i]` is a `charCodeAt` that V8 compiles inline, so the lexer reads the string where it is.

**Out.** The module's bytes are written into a `Bytes` buffer and copied once into linear memory at the end, where JavaScript takes them as a `Uint8Array` view. Errors come back as a list of records (message, file, line, column, end column) read through exported getters, or as one JSON string: there are few of them.

**The library.** `std.js` is Indy source today, kept in a JavaScript string. The Indy compiler holds the same text as a constant, so both compilers read one source.

## The tree

The JavaScript compiler's tree is plain objects that later passes change in place: checking replaces a node by its desugared form (`replaceNodes`), records types in `WeakMap`s keyed by node, and puts flags on nodes. Indy's enums are typed, but a variant's values cannot be assigned, and Wasm cannot hash an object by its address. So:

- **The parser makes an immutable tree** of enums with data: `Expr` with `Binary(op, left, right)`, `Call(callee, args)` and so on, and `Stmt` likewise. Each node holds a `Span` and an `id: i32` handed out by the parser in order.
- **What later passes learn goes in tables indexed by id**: the type of each expression, the binding a name resolves to, the function a call reaches. A `List[Type]` where the JavaScript compiler has `tools.expressionTypes`. This settles [identity for tree nodes](ROADMAP.md#compiling-indy-in-indy): an id on each node, no identity map.
- **Desugaring makes a new tree** instead of rewriting the old one: checking turns `x ** n`, `for (a, b) in ...`, range values and the like into a lowered tree that the emitters read. That also removes the JavaScript compiler's need to copy library bodies before checking them.

GC structs are the right first form: they need no new language feature, and the collector frees a compile's tree when it is done. Records in linear memory come later, and only for what has to be shared between threads.

## Errors

The JavaScript compiler throws a `TypeError` and catches it per statement to report several errors in one compile, and the parser throws and catches while trying readings. Indy has no exceptions to throw, and needs none:

- **The checker collects errors in a list** and gives the expression that failed an `error` type. Every check accepts `error` silently, so one mistake gives one message, not a cascade.
- **The parser recovers at the next line of the same or lower indentation.** Indentation makes the recovery points obvious. Where it tries one reading and falls back to another today, it looks ahead with the token array instead.
- `panic` stays for bugs in the compiler itself, and the JavaScript side reports one as an internal error with the source position being compiled.

## Order of the port

Each step is checked against the JavaScript compiler, which stays the reference until the end.

1. **Lexer.** Done as [the experiment](#the-lexer-experiment): tokens in columns, names numbered. Check: the same tokens as `lexer.js` for every test and example, and for changed copies of them.
2. **Parser and formatter.** Check: `indy fmt` output identical to the JavaScript formatter's on every file.
3. **Assembler.** From the IR columns to bytes. Check: byte-identical modules, fed the JavaScript compiler's IR.
4. **IR passes** (cleanup, optimize, tail calls). Check: identical IR out for the same IR in.
5. **Checker and emitters**, the largest step. Check: byte-identical modules for every test, example and fuzz program (the fuzzers already make programs by the thousand).
6. **Self-build.** The JavaScript compiler builds `indy.wasm`; `indy.wasm` builds itself; the two outputs must be identical. From then on the Wasm compiler is the default, and the JavaScript one is kept as long as the tests still compare against it.

Byte-identical output is a strict test, but the cheapest one to read: any difference is a bug in one of the two, and the first differing byte points at it.

## What the language needs

| Need | For | State |
|---|---|---|
| `match` as a jump table | dispatch on node kinds and opcodes | done |
| `Bytes` | the assembler's output, LEB128 numbers, UTF-8 names | done: a library type over packed `i32[]` words |
| Interned names | scopes and tables keyed by `i32` | done: `Names`, with `intern_part` for the lexer |
| A string builder | WAT text, error messages | not needed: `+` on strings is a rope in V8, as fast as in JavaScript (measured) |
| Generic methods on any struct | helpers like `Names.map[U]` | follow-up in the roadmap |
| Node identity | types and bindings per node | decided: an id on each node, tables indexed by it |
| Records in linear memory | trees shared between threads | after the port works on one thread |
| Parallel passes | checking and lowering bodies at once | last, on top of shared records |

Things the compiler uses that Indy already has: growable `List`, `Map` and `Set` with insertion order kept (the output must not depend on hashing), enums with data and nested patterns, tuples, lambdas, `Result` with `?`, `i64` for literals that need 64 bits (where JavaScript uses `BigInt`), `sort_by`, `parse_i64` and `parse_f64`, and text with `\{...}`.
