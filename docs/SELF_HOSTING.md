# Compiling Indy in Indy

The Indy compiler is written in Indy. It lives in [`selfhost/`](../selfhost), and it is the only one that is developed. It is built by the *seed*, an earlier build of itself kept in [`bootstrap/`](../bootstrap/README.md): the seed compiles it, that build compiles the same source again, and the second module is what everything uses. The JavaScript compiler it was ported from is gone from the repository; the tag `js-compiler` is the last commit with it.

- [`stages.js`](../src/compiler/stages.js) does those two steps, in about two seconds. In Node.js, [`build.js`](../src/compiler/build.js) keeps the result in `.cache/` until a source changes. In a browser, [`browser.js`](../src/compiler/browser.js) uses the module the website is served with, or in a plain checkout builds it in the page and keeps it in the browser's cache.
- [`compiler.js`](../src/compiler/compiler.js) puts plain functions in front of the module: `compile`, `format`, and `outline`, `names`, `locals`, `callBefore` and `parameterRanges` for the [language server](../src/lsp/server.js). [`index.js`](../src/compiler/index.js) is that, loaded and ready to import.
- [`build_site.mjs`](../scripts/build_site.mjs) builds the website: the repository's files and the module. [`pages.yml`](../.github/workflows/pages.yml) deploys it after the tests pass on `main`, once the repository's Pages source is set to "GitHub Actions".
- `scripts/test_selfhost_build.mjs` checks that the compiler builds itself into the same bytes.
- `selfhost/` can use what the seed knows. To use something newer, commit the compiler that knows it, then run `node scripts/seed.mjs update` and commit the new seed. `node scripts/seed.mjs verify --all` makes every seed again from the commit it names, back to the JavaScript compiler, and compares the bytes.

The rest of this page is how the port was planned and done, and what was measured on the way. `lexer.js`, `check-expressions.js` and the other JavaScript files it names are in `bootstrap/` at the tag `js-compiler`. While both compilers were developed, scripts compared them on every test, example and selfhost file and on tens of thousands of fuzzed programs, and they made the same bytes and the same errors; those scripts went when the Indy compiler took over.

The plan was: why it could be faster than the JavaScript one, how its data would be laid out, what stays in JavaScript, the order to port it in, and what the language needs first. The whole compiler is ported now, and [it builds itself](#the-self-build): the JavaScript compiler and the Indy one make the same bytes for every test, example and selfhost file, the Indy compiler's own source included. The [roadmap](ROADMAP.md#compiling-indy-in-indy) ticks off each step.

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

[`selfhost/lexer.indy`](../selfhost/lexer.indy) is `lexer.js` ported to Indy: about 650 lines, built into a 15 KB Wasm module. It is a module (`from lexer import Kind, Tokens, lex`); `selfhost/lex_main.indy` exports it to JavaScript for the tests. Tokens go into columns (kind, line, column, value, and where the token's text starts and stops in the source), names are numbered with `Names` (the keywords first, so a name's number tells whether it is one, and `Kind(number)` is its kind), and the operators are one `match` on the character, which compiles to a 95-entry `br_table`. `node scripts/test_selfhost.mjs` checks it against `lexer.js` on every `.indy` file in the repository and on six changed copies of each (cut short, or with a quote, a tab, a backslash or a bad escape swapped in), 5,516 sources in all: the same tokens, values and positions, or the same error at the same place.

`node scripts/bench_lexer.mjs` lexes every file that lexes, joined into one 198 KB source of 69,858 tokens:

| | `lexer.js` | `lexer.indy` |
|---|---|---|
| Cold: a new process loads the lexer and lexes once | 73.5 ms | 32.6 ms |
| of which loading | 1.1 ms | 5.2 ms (the runtime, and compiling the Wasm) |
| Warm: best of 40 runs in one process | 22.6 ms | 8.0 ms |

The machine's speed drifts from run to run by a fifth or more, so compare the two columns of one run: the Indy lexer is about 2.2 times faster cold and 2.6 to 2.8 times faster warm. The first port, before the changes below, was 1.7 and 2.3 times faster. The JavaScript lexer makes an object per token, which the Indy one does not, so part of the difference is the design the port allows rather than Wasm itself; that is the point of porting. Reading the JavaScript string in place, through the string builtins, is fast enough that copying the source into linear memory as UTF-8 was not worth trying.

### What the lexer asked for

Reading the first port's Wasm showed where it lost time, and the source showed where it was clumsy. The changes are for every program, not only the compiler:

- **Tiny functions are always inlined.** `is_digit` was called 22 times from `lex`, because the inliner had spent `lex`'s budget on an error path that came first. A function of a dozen instructions or fewer, with no loop, now goes in regardless of the budget. That alone took a sixth off the cold time.
- **Range tests are one comparison.** `c >= 'a' and c <= 'z'` on a name with constant bounds becomes `(c - 'a') <=u 25`, and `c < lo or c > hi` the same with `>u`. Comparisons of names and constants join with `i32.and` and `i32.or` instead of branches, so `is_name_char` is straight-line code.
- **No `eqz` after a comparison.** `not (a < b)` and the `eqz` that `or` puts after its left side become the opposite comparison: `lex` went from 321 `eqz` to 130.
- **`x in [...]`.** `ch in ['a'..='z', 'A'..='Z', '_']`, `next in ['x', 'X', 'b', 'B', 'o', 'O']`, `prev in [Kind.IDENT, Kind.RPAREN, Kind.RBRACK]`: the comparisons written out, with the value read once and nothing built.
- **Plain enums as numbers.** `i32(kind)`, `Kind(n)` (checked) and `<` by declaration order. The kind constants and the table of kind names became one `enum Kind`, which prints its own names, and a name's number becomes its keyword kind with `Kind(id)`.
- **`s.at(i)`**: the character, or `-1` past either end, so a look-ahead needs no `i + 1 < n and` in front.

The port also stopped counting columns: a token's column is its offset minus the offset of its line's start, which removed about forty `col += 1` lines. The Wasm grew from 13 to 15 KB, from the inlining.

## The parser

[`selfhost/parser.indy`](../selfhost/parser.indy) is `parser.js` ported to Indy, about 2,000 lines, making the tree of [`selfhost/ast.indy`](../selfhost/ast.indy): enums with data for types, patterns, expressions and statements (`Expr.Binary(op, left, right, span)`), structs for items, and a span packed in an `i64`: the file (8 bits, 0 for the entry file), the line (20), the column and the end column (18 each). Each parse function gives `null` when it fails and `?` passes that up, so the first error is the one reported and parsing stops there, as in `parser.js`. Where `parser.js` tries a reading and catches the error to try another (type arguments in `f[i32](x)`), the Indy parser saves its position and puts it back. A `match` used as a value ends with a dedent that the statement around it still wants as a newline; `parser.js` splices a token in, and the Indy parser turns the dedent it has just read into that newline.

`selfhost/parse_main.indy` prints a tree as text, and `scripts/test_selfhost.mjs` prints the tree `parser.js` makes the same way: every key, sorted, without the ones that are null or false, so a missing field or a wrong span shows. Both parsers agree on every `.indy` file in the repository and on eight changed copies of each (cut short, or with a token such as `)`, `=>`, ` then ` or an indented new line put in): the same tree, or the same error at the same place. With the lexer's own copies that is 14,760 sources.

`node scripts/bench_parser.mjs` lexes and parses every file that parses, joined into one 301 KB source:

| | `parser.js` | `parser.indy` |
|---|---|---|
| Cold: a new process loads the parser and parses once | 177 ms | 62 ms |
| Warm: best of 20 runs in one process | 61 ms | 18 ms |

When the port was first done the Indy parser took 133 ms cold and 53 ms warm, a third of it in the garbage collector. What the optimizer learned from it is [below](#what-the-optimizer-learned).

### What the parser asked for

- **`from lexer import Kind, Tokens, lex`** names a module's items for use without the module's name. The lexer became a module, with `lex_main.indy` as the entry its tests use.
- **A plain struct's method can have type parameters of its own**, such as `fn Parser.fail[T](self, message: string) -> T?`, and a `T?` result takes `T` from where it goes: `return self.fail("expected )")` gives `null` as an `Expr?` in one function and as an `i32?` in the next.
- **Values in order, then by name**, in a struct or variant: `Param(name, ty, span: s)` leaves out the fields with defaults in between.
- **A fix**: `x?` on an `i32?` inside a function whose result is a reference took the value out as if it were a reference too, and the module did not validate.
- `lexer.js` gives each token its exact end column, so a span's end no longer depends on the token's value (a character literal's end was the length of its code's digits).

### What the optimizer learned

Found while porting, and done after; the warm parse after each:

| | warm |
|---|---|
| As ported | 53 ms |
| **String `==` through the string builtins.** `name == "then"` called a JavaScript function; now it is `wasm:js-string.equals`, which V8 inlines. | 46 ms |
| **A struct per variant of a big enum.** An enum with values was one Wasm struct holding every variant's fields, so each `Expr` node was as big as all twenty-seven kinds of expression together. Now, when that holds more than one field more than the widest variant needs, the enum's struct holds only the tag, and each variant with values has a final subtype of it with the tag and its own values. A `match` reads the tag as before, and a variant's values after a cast to its struct, which the tag has already decided. `Option` and `Result` keep the one struct, which the optimizer can keep in locals. parser.wasm went from 124 KB to 109 KB. | 20 ms |
| **An `i32?` result without a struct.** A function whose every result is a struct of numbers it has just made, such as `expect`'s `Option[i32]`, returns the numbers as results of their own, and each call builds the struct again, which scalar replacement keeps in locals: now also when the call's result is kept with `local.tee`, or copied that way. A function that only passes on such a call's result, or keeps it in a local it returns, does the same. The parser allocated an `Option[i32]` in 236 places; now in none. | 19 ms |
| **A test compared with 1.** `ref.is_null`, a comparison or `eqz` compared with 1 is the test itself, and compared with 0 its `eqz`; `x == 0` is `eqz` for any `x`. | 18 ms |

In the language, a value every variant of an enum has, such as `Expr`'s `span`, is now read without a `match`: `first.span` instead of a 27-arm `expr_span(first)`. It is kept next to the tag, in the enum's own struct, so reading it needs no cast either. `Stmt` keeps `stmt_span`, because `Body` keeps its span in its block. `if let` is now an expression too, `let full = if let owner = sig.method_of then "\{owner}.\{sig.name}" else sig.name`, a `match` with two arms, and a block `if` takes `elif let`. Porting it found two bugs in how an `if` with a `null` side was typed: `if c then x else null` was not the same type as a declared `T?`, and with a `T?` on the other side became a `T??`. Most of what is left is the lexer: a `List.push` for each column of each token.

## The formatter

[`selfhost/format.indy`](../selfhost/format.indy) is `format.js` ported to Indy, about 180 lines, built with the lexer into an 18 KB module; `selfhost/fmt_main.indy` exports it. `indy fmt` works on tokens and lines, not on the tree: it puts each statement that fits on one line back together with one space where the rules want one, and only re-indents the rest. To read a file indented with tabs, the lexer now takes a tab width (`lex(text, 2)`); without one a tab in an indent is still an error.

`scripts/test_selfhost.mjs` formats every file both ways, and changed copies: the file indented with tabs, with doubled spaces after brackets and commas, with the spaces around operators taken out and `\r\n` line ends, with runs of blank lines, behind `# fmt: off`, behind `# fmt: off for now` (which is not that), and with spaces, tabs, comments, signs, `?` and strings over two lines put in at random places. The texts must be the same, or the errors the same. It needed nothing new from the language or the optimizer.

`node scripts/bench_format.mjs` formats every file that lexes, joined into one 297 KB source of 12,368 lines with the spaces after commas and around `=`, `==`, `+` and `*` taken out:

| | `format.js` | `format.indy` |
|---|---|---|
| Cold: a new process loads the formatter and formats once | 143 ms | 60 ms |
| Warm: best of 20 runs in one process | 52 ms | 20 ms |

Most of the Indy formatter's time is the lexer. A fifth of that is `List.push`, six of them for each token, which the inliner leaves as calls; putting all of them inline made the lexer only 6% faster, so that stays as it is.

## The assembler

[`selfhost/assemble.indy`](../selfhost/assemble.indy) is `src/wasm/assemble.js` in Indy, about 600 lines: from the back end's instructions to a module's bytes, with the line marks the source map is made from and, when asked, the name section. Beside it are the compiler's types ([`types.indy`](../selfhost/types.indy), the part of `types.js` the back end reads), the instructions and the module they make ([`ir.indy`](../selfhost/ir.indy)), and the op table ([`ops.indy`](../selfhost/ops.indy)), which `scripts/gen_selfhost_ops.mjs` writes from `src/wasm/ops.js` so an op has the same number in both compilers.

An instruction is a struct of an op number, two `i32` immediates and an enum for the rest (a constant, a name, a type, a list of depths), as in `ins.js`, rather than columns of numbers: the passes share instructions between bodies and compare them by identity, and a struct per instruction keeps their logic as it is. Columns can come later, once all of the back end is in Indy.

To check it before anything in Indy makes instructions, `asm_main.indy` takes a module's IR one call at a time, types on a stack, and `scripts/test_selfhost_asm.mjs` hands it the JavaScript compiler's IR for every test, example and selfhost file, plainly and optimized, with the name section in the plain build. Both assemblers make the same bytes and the same line marks for all 888 builds.

### What the assembler asked for

- **A `panic` as a branch of any type.** `_ => panic("...")` in a `match` that gives a value, and `if c then x else panic("...")`: a branch that panics is checked on its own and the others decide the type.
- **A fix**: an `elif` after a block `if let` became the `if let`'s else as a bare `if`, which the compiler then crashed on.
- `type`, `module`, `memory`, `global` and `async` are keywords, so fields and functions with those names were renamed (`ty`, `mod_name`, `main_memory`). A global made by a constructor, `mut types = Map[string, Type]()`, still needs its type written out.

## The IR passes

What runs between lowering and the assembler is ported as well, file for file: [`cleanup.indy`](../selfhost/cleanup.indy) (`cleanup.js`: constant folding, forwarding locals, dropping dead values and code, unwrapping blocks, sharing local slots), [`optimize.indy`](../selfhost/optimize.indy) (`optimize.js`: inlining, scalar replacement of structs, strength reduction, returning a struct's fields as results), [`tail_calls.indy`](../selfhost/tail_calls.indy) (`tail-calls.js`), and [`passes.indy`](../selfhost/passes.indy), which runs them in `lower.js`'s order with the step that drops unused library functions.

The check feeds them the JavaScript compiler's functions as its own passes found them (`capturePasses`, a compile option for tests, keeps a copy), lets the Indy passes and the Indy assembler finish the module, and compares the bytes and line marks with the JavaScript compiler's module. `scripts/test_selfhost_passes.mjs` does that for every test, example and selfhost file in a plain, an optimized and a size-optimized build: 1332 builds, all the same. Another 1100 programs of the differential fuzzer, with its feature, SIMD and slice areas weighted up, came out the same too.

Two things in the JavaScript passes are left out because they only save time: the cache of function bodies a cleanup had already settled (a second cleanup of such a body changes nothing either way), and identity checks on arrays, which became flags. The Indy passes take about as long as the JavaScript ones: 14 ms against 15 ms for the parser's 23,700 instructions, warm.

### What the passes asked for

- **A number literal takes the type of an `i64?`, `u64?` or `f32?` it goes into.** `return 0` in a function that returns `i64?` was an `i32` and an error; now it is `Some` of an `i64`, as `return 0` into an `i64` is an `i64`. The same holds for `-1`, `1 << 40` and the branches of an `if` that gives the value.

## The linker

The checker and the emitters are the largest step, so they go in parts, each checked on its own where it can be. The first is [`link.indy`](../selfhost/link.indy), `link.js` in Indy: it reads the files a program imports, names every module's items for their module (`geo.Point`, `$std.List`), adds the libraries a program needs (the standard library, the arena for a main memory, a small library per named memory), and makes the table of each module's names that `from M import` and `M.name` read. Files and the libraries' sources come from the host through two `extern fn`s, so the same linker can later read them from disk or from text the compiler holds.

It does not rename type names inside a module's tree, as `link.js` does, since the tree cannot be changed: it keeps each module's map of short names (its own structs and aliases, and what it imports), and the checker will look names up through it.

`scripts/test_selfhost_link.mjs` links every test, example and selfhost file with both linkers, with and without its test blocks, and compares the items, their modules, the table and any error: 896 programs, all the same, in under three seconds.

### What the linker asked for

- **A fix: the entry file's struct no longer takes a library type's place in another module.** The entry file's structs keep their short names, so with a `struct Names` in `link_main.indy`'s import chain, `Names()` in the lexer, meaning the library's, found the entry's struct instead. In a module or an imported file, a name that both the entry file and the library define now means the library's.

## Analysis

Next comes [`analyze.indy`](../selfhost/analyze.indy), `analyze.js` in Indy: it gathers the program's structs, enums, interfaces and generic templates, resolves every field's type and lays out each enum with values (a tag, the values all variants share, then each variant's own, split into a struct per variant when that is smaller), folds the consts, decides which globals start from a literal and which get an init function, orders the named memories, and records every function's signature, methods and module table. The pieces it stands on came with it:

- [`tables.indy`](../selfhost/tables.indy): the records of structs and their fields, and the resolver. A type name is looked up through its module's map of names from the linker, since the tree is not rewritten; an `extern fn`'s types are not, as `link.js` leaves them alone. Generic instances are made and laid out as they are named, as `types.js` does.
- [`const_fold.indy`](../selfhost/const_fold.indy): the constant folder. A value keeps its bits as its type has them, so an `i32` wraps to 32 bits, a `u64` divides and compares unsigned, and `>>>` shifts zeros in, as the BigInts of `const-fold.js` do.
- [`builtins.indy`](../selfhost/builtins.indy) and [`simd.indy`](../selfhost/simd.indy): the built-in functions, in the same order, so a suggestion for a misspelled name picks the same one.
- [`suggest.indy`](../selfhost/suggest.indy): "did you mean".

`analyze.js` throws at its first mistake. The Indy analysis keeps the first one and goes on with a stand-in type, and stops at the next step; where `analyze.js` catches a folding error to decide that a global needs an init function, the folder keeps its own error, which the analysis looks at and clears.

`scripts/test_selfhost_analyze.mjs` analyzes every test, example and selfhost file both ways, with and without its test blocks, plus 82 small programs written to hit each mistake and corner (cyclic consts, unsigned and float folding, const tables, shared memories, the JavaScript boundary), and compares what each learns: 994 programs, all the same, in about six seconds.

### What analysis asked for

- **`else None` makes a `T?`**, as `else null` already did: `if ok then n else None` is an `i32?`. A bare `None` could not tell which Option it was, though the other branch said.
- Two things the port worked around: no `import ... as` for one name (the analysis has both the written `Type` of `ast.indy` and the resolved one of `types.indy`, so it imports `ast` whole and writes `ast.Type`), and a `return` cannot end a `=>` arm of a `match` that gives a value. A `match` statement whose `=>` arms give values silently drops them, which cost one bug in the test bridge; a warning for a value no one uses would have caught it.

## The checker

The checker is `check-expressions.js` and `generics.js` in Indy, and it compiles: [`check.indy`](../selfhost/check.indy) has the helpers (options, struct instances, named arguments, interface bounds, methods, variants), [`check_expr.indy`](../selfhost/check_expr.indy) the type of every expression and the rewrites its type decides, [`check_match.indy`](../selfhost/check_match.indy) patterns, whether a match covers every value, the common type of branches, and lambdas, and [`generics.indy`](../selfhost/generics.indy) type inference and the copies of generic functions. [`ctx.indy`](../selfhost/ctx.indy) holds a compile's state and how a name is found, [`node.indy`](../selfhost/node.indy) the tree it works on, [`rewrite.indy`](../selfhost/rewrite.indy) the rewrites, [`memories.indy`](../selfhost/memories.indy) the named memories' methods, and [`ins.indy`](../selfhost/ins.indy) the instruction builder the emitters will use.

It cannot be checked on its own: the JavaScript checker's results are read by its emitters, not kept, so the check is the one for the whole step, byte-identical modules once the emitters and the lowering driver are ported too.

The JavaScript checker throws a `TypeError` and catches it where it tries one reading and then another (a bare `None` that cannot tell its type, an `if` whose branch types are found from each other). The Indy one does the same with `catch_panic`: `err` records the error and panics, and `attempt(f)` gives `Ok` with `f`'s value or `Err` with the error recorded. A panic with no error recorded is a bug in the compiler, and goes on up. `guarded(f, after)` is `try ... finally`, for names a match arm adds to a scope.

### What the checker asked for

- **`let P = value else ...`.** `let Some(def) = ctx.structs.find(name) else return None`, and `let Struct(name) = t else return None`: the value's parts are named for the rest of the block, and the `else` must leave it, with `return`, `break`, `continue` or `panic`. Without it, a lookup that may fail nests the rest of the function one level deeper or needs a `match` and a `mut`. The checker has a hundred of them ([LANGUAGE.md](LANGUAGE.md#let--else)).
- **A fix: a program's `struct Err` no longer hides `Result.Err` in the library.** The checker's error record was a `struct Err` at first, and `catch_panic` in the library built that instead of a `Result`. Another module now sees its own structs and the library's, not the entry file's.
- **A fix: an import cycle may pass through the entry file.** `check.indy` imports `check_expr.indy`, which imports `check.indy`; compiling `check.indy` itself read the cycle back to `check.indy` as a second module and failed. An import of the entry file's own name, from its folder, is now the entry module.
- **A fix: type names in a `for` loop's header, an `if` expression's branches, a match's subject and guards, `in` and `..base` are named for their module.** `for v in def.variants ?? List[VariantInfo]()` in an imported file said `VariantInfo` was unknown: the linker's walk over the tree skipped those keys.

## Lowering and the emitters

[`lower_module.indy`](../selfhost/lower_module.indy) is `lower.js`'s driver: it lowers each function, then the library functions and generic copies they call, runs the IR passes and puts the module together. [`lower.indy`](../selfhost/lower.indy) lowers one function and expands inline functions and lambdas; [`state.indy`](../selfhost/state.indy) holds what one function's lowering knows (`state` and `fnState` in JavaScript) and what the module shares (`tools`), const tables' places in memory included. The emitters are [`emit_expr.indy`](../selfhost/emit_expr.indy), [`emit_stmt.indy`](../selfhost/emit_stmt.indy), [`emit_enums.indy`](../selfhost/emit_enums.indy), [`emit_text.indy`](../selfhost/emit_text.indy) [`emit_memory.indy`](../selfhost/emit_memory.indy) and [`emit_loops.indy`](../selfhost/emit_loops.indy), which unrolls and hoists as `emit-loops.js` does. [`fuse.indy`](../selfhost/fuse.indy) turns a list pipeline into one loop: like `fuse.js`, it writes the loop as Indy source, parses it with the ported parser and expands it at the call. [`lower.indy`](../selfhost/lower.indy) also makes the adapters for function values that cross the JavaScript boundary, and `lower_module.indy` finds the exports that can wait for an `extern async fn`. [`generic_check.indy`](../selfhost/generic_check.indy) checks each generic function's body once on its own, as `checkGenericBodies` does: in a fresh link and analysis of the program, with stand-in types for the type parameters that have only the methods their interfaces promise.

`scripts/test_selfhost_compile.mjs` compiles each test, example and selfhost file with both compilers and compares the bytes, or the first error's position and text; a program that stops with "not yet" would count as skipped. The programs written inside `test_host.mjs` and `test_jspi.mjs` come too, for the boundary adapters and `extern async fn`. Where two modules differ, `--show` prints the first function that does, instruction by instruction, read by `scripts/wasm_diff.mjs` from the assembler's op table, since WABT cannot read GC types; where the type sections differ, it prints the types. `INDY_STACK=1` prints where the Indy compiler panicked, with function names. With `--all` it compares the plain, optimized and size-optimized builds of all 495 programs: 1485 builds, all the same, in about a minute on four cores.

Both compilers report the first error in source order, files first: the files in the order the errors first name them, then lines and columns. A JavaScript span has its file; the Indy parser puts a number for the file in its spans, 0 for the entry file, one more for each file imported, and one for all the library modules, which are parsed once for every compile.

### Fuzzing both compilers

`--fuzz N` compares the first N programs of the differential fuzzer ([`fuzz_program.mjs`](../scripts/fuzz_program.mjs)) and `--mutants N` the crash fuzzer's changed copies of the tests and examples ([`fuzz_mutate.mjs`](../scripts/fuzz_mutate.mjs)), most of which stop with an error that both compilers must give at the same place, with the same text. 2,800 fuzz programs, most in all three builds, and 26,000 changed programs came out the same, after these fixes:

- **`-0.0`.** A negative float literal or folded constant was `0.0 - x`, which is `+0.0` for `x = 0.0`; it is `-x` now, as in JavaScript.
- **Did you mean.** An unknown type's suggestions now include the type parameters in scope, after the aliases, as `tables.js` lists them.
- **A field left out of a struct.** Inferring a generic struct's type arguments skips it, as JavaScript skips its `null`, where the port tried to type it.
- **Errors in two files.** An import cycle with an error in each file reported the one with the smaller line; JavaScript reports the one in the file its errors name first. That is why spans now have a file.

`test_all.mjs` compares 100 fuzz programs in three builds and 500 changed programs, and `test_quick.mjs` 40 and 200.

### What lowering asked for

- **`xs.truncate(n)`.** Keeps the first `n` values of a list, for the stacks of labels and loops a function's lowering pushes and pops back to a mark.
- **A mark for `if let x = value` in the tree.** The parser now makes a pattern of its own for it (`Pattern.IfLet`), not a plain `Some(x)`, so the checker can say "if let expects an Option or a nullable value" as the JavaScript checker does.

## The self-build

`scripts/test_selfhost_build.mjs` builds the compiler three times. The JavaScript compiler builds [`compile_main.indy`](../selfhost/compile_main.indy) into stage 1, a 718,234-byte module; stage 1 builds the same source into stage 2, and stage 2 builds it into stage 3. The three are the same bytes, so the compiler written in Indy is a fixed point: it makes what the JavaScript compiler makes, of itself too, and what it makes works.

Built to Wasm, the compiler builds itself in 1.0 to 1.3 seconds, where the JavaScript compiler takes 1.9 to 3.2 seconds on the same source: five compiles each in one Node 22 process, on this machine.

## The Wasm compiler in use

`indy check` on Node.js 24, with the Indy compiler and with the JavaScript one it replaced:

| | Indy | JavaScript |
|---|---|---|
| `examples/lab/hello.indy` | 156 ms | 188 ms |
| `selfhost/compile_main.indy` | 1.4 s | 3.1 s |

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

The JavaScript compiler's tree is plain objects that later passes change in place: checking replaces a node by its desugared form (`replaceNode`), records types in `WeakMap`s keyed by node, and puts flags on nodes. Indy's enums are typed, but a variant's values cannot be assigned, and Wasm cannot hash an object by its address. So:

- **The parser makes an immutable tree** of enums with data: `Expr` with `Binary(op, left, right)`, `Call(callee, args)` and so on, and `Stmt` likewise. The parser, the formatter and the linker read it.
- **The checker works on a mutable tree made from it**: one `Node` struct for every expression, statement and pattern ([`node.indy`](../selfhost/node.indy)), with its children in slots and an `id: i32` of its own. A function's tree is made the first time it is checked, so a copy of a generic function is a deep copy with new ids. Rewriting in place is then what the JavaScript checker does: `x ** n` becomes `x.pow(n)` in the same node, keeping its id, and every later pass sees the plain form. The first plan, a new tree per rewrite, would have meant two checkers' worth of code for one.
- **What the checker learns goes in tables keyed by id**: the type of each expression for each type expected there, and what each call calls, in maps the JavaScript compiler keeps as `tools.expressionTypes` and `tools.calls`. A few facts that belong to one node (a match's subject type, the variant a member names) are fields of the node. This settles [identity for tree nodes](ROADMAP.md#compiling-indy-in-indy): an id on each node, no identity map.

GC structs are the right first form: they need no new language feature, and the collector frees a compile's tree when it is done. Records in linear memory come later, and only for what has to be shared between threads.

## Errors

The JavaScript compiler throws a `TypeError` and catches it per statement to report several errors in one compile, and the parser throws and catches while trying readings. Indy has no exceptions to throw, and needs none:

- **The checker collects errors in a list** and gives the expression that failed an `error` type. Every check accepts `error` silently, so one mistake gives one message, not a cascade.
- **The parser recovers at the next line of the same or lower indentation.** Indentation makes the recovery points obvious. Where it tries one reading and falls back to another today, it looks ahead with the token array instead.
- `panic` stays for bugs in the compiler itself, and the JavaScript side reports one as an internal error with the source position being compiled.

## Order of the port

Each step is checked against the JavaScript compiler, which stays the reference until the end.

1. **Lexer.** Done as [the experiment](#the-lexer-experiment): tokens in columns, names numbered. Check: the same tokens as `lexer.js` for every test and example, and for changed copies of them.
2. **Parser and formatter.** Done: [the parser](#the-parser) gives the same tree as `parser.js`, or the same error, and [the formatter](#the-formatter) the same text as `format.js`, on every file and on changed copies. The tree has no node ids yet: they come with the checker, which is what needs them.
3. **Assembler.** Done: [the assembler](#the-assembler) makes byte-identical modules, fed the JavaScript compiler's IR.
4. **IR passes** (cleanup, optimize, tail calls). Done: [the passes](#the-ir-passes) leave byte-identical modules, fed the IR the JavaScript passes are fed.
5. **Checker and emitters**, the largest step. Check: byte-identical modules for every test, example and fuzz program (the fuzzers already make programs by the thousand). Done: [the linker](#the-linker) links every program as `link.js` does, [analysis](#analysis) learns what `analyze.js` does, [the checker](#the-checker) is ported, and [lowering and the emitters](#lowering-and-the-emitters) make the same bytes for every test, example and selfhost file in every build, and for thousands of [fuzz programs](#fuzzing-both-compilers).
6. **Self-build.** The JavaScript compiler builds `indy.wasm`; `indy.wasm` builds itself; the two outputs must be identical. Done: [the self-build](#the-self-build) reaches a fixed point. [The CLI compiles with it](#the-wasm-compiler-in-use), and the JavaScript one is kept as long as the tests still compare against it.

Byte-identical output is a strict test, but the cheapest one to read: any difference is a bug in one of the two, and the first differing byte points at it.

## What the language needs

| Need | For | State |
|---|---|---|
| `match` as a jump table | dispatch on node kinds and opcodes | done |
| `Bytes` | the assembler's output, LEB128 numbers, UTF-8 names | done: a library type over packed `i32[]` words |
| Interned names | scopes and tables keyed by `i32` | done: `Names`, with `intern_part` for the lexer |
| A string builder | WAT text, error messages | not needed: `+` on strings is a rope in V8, as fast as in JavaScript (measured) |
| `x in [...]`, `s.at(i)` | character classes and look-ahead in the lexer, sets of node kinds in the parser | done |
| Plain enums as numbers | token and node kinds in tables, ranges of kinds (`kind <= Kind.IDENT`) | done: `i32(k)`, `Kind(n)`, `<` by declaration order |
| Generic methods on any struct | helpers like `Names.map[U]`, the parser's `fail[T]` | done |
| Selective imports | `from lexer import Kind, Tokens` | done |
| Node identity | types and bindings per node | decided: an id on each node, tables indexed by it |
| Records in linear memory | trees shared between threads | after the port works on one thread |
| Parallel passes | checking and lowering bodies at once | last, on top of shared records |

Things the compiler uses that Indy already has: growable `List`, `Map` and `Set` with insertion order kept (the output must not depend on hashing), enums with data and nested patterns, tuples, lambdas, `Result` with `?`, `i64` for literals that need 64 bits (where JavaScript uses `BigInt`), `sort_by`, `parse_i64` and `parse_f64`, and text with `\{...}`.
