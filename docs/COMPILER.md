# How the compiler works

For anyone who wants to change the compiler. It is written in Indy, about 27,000 lines in [`selfhost/`](../selfhost), and compiles to one Wasm module. JavaScript hands it source text and takes back a module's bytes, or a list of errors.

## Building it

An Indy compiler takes an Indy compiler to build. The *seed*, in [`bootstrap/`](../bootstrap/README.md), is an earlier build of this one. It compiles `selfhost/`, that build compiles the same source again, and the second module is the compiler everything uses. This takes about 2.5 seconds.

- [`stages.js`](../src/compiler/stages.js) does the two steps.
- [`build.js`](../src/compiler/build.js) does it for Node.js, and keeps the result in `.cache/` until a source changes. Edit a file in `selfhost/`, and the next command uses the new compiler.
- [`browser.js`](../src/compiler/browser.js) uses the module the website is served with. In a plain checkout it builds one in the page, and keeps it in the browser's cache.
- [`compiler.js`](../src/compiler/compiler.js) puts plain functions such as `compile` and `format` in front of the module, and [`index.js`](../src/compiler/index.js) is that, ready to import.

`selfhost/` can only use what the seed knows. To use a newer feature there, commit the compiler that knows it, run `node scripts/seed.mjs update`, and commit the new seed.

The library, in [`std.js`](../src/compiler/std.js), is Indy too. It belongs to the compiler being built, not to the seed, so a change to it needs no new seed.

## From source to module

[`compile_main.indy`](../selfhost/compile_main.indy) runs these steps in order.

| Step | Files | What it does |
|---|---|---|
| Lex | `lexer` | Tokens in columns: kind, place and value. Each name gets a number. |
| Parse | `parser`, `ast` | The syntax tree, which nothing changes afterwards. It goes on after an error, so each broken item gives one. |
| Link | `link` | The program, the files it imports and the library as one list of items, each named for its module. |
| Analyze | `analyze`, `tables`, `const_fold` | Every struct, enum, const, global and signature, before any code is made. |
| Check and lower | `check*`, `lower*`, `emit_*` | Each function's types, and its Wasm instructions. |
| Optimize | `passes`, `optimize`, `cleanup`, `tail_calls` | Rewrites of the instructions. |
| Assemble | `assemble`, `ops` | The bytes, and which source line each came from. |

`emit_wat` prints a module as text, when something asks for it.

### Checking and lowering

These two are one walk over each function. The parser's tree is copied into a tree of `Node`s ([`node.indy`](../selfhost/node.indy)), which can change: each node has an `id`, and what the checker learns is kept in tables keyed by it. Where a type decides what the code means, the checker rewrites the node into a plainer form. `x ** n` becomes a call of `pow`, and `x` where a `T?` is wanted becomes `Some(x)`, so the emitters see fewer kinds of code.

A generic function is a template. Each set of types it is called with gets a copy of its own, made when a call first needs it, and library functions are lowered on the same terms: a program pays only for what it uses. Each generic body is also checked once by itself ([`generic_check.indy`](../selfhost/generic_check.indy)), with stand-ins for its types, so that a mistake shows even if nothing calls it.

`ctx.err` reports a mistake by recording it and panicking. `attempt` catches that, and so the checker can try one reading of some code and then another. A mistake ends its own function, and the others are still checked.

A few things are decided while lowering, in optimized builds: loops with constant bounds are unrolled, and others do two passes at a time where they do not wait for each other, or four of `h = h * 31 + x` ([`emit_loops.indy`](../selfhost/emit_loops.indy)), and `xs.filter(p).map(f).count(t)` becomes one loop ([`fuse.indy`](../selfhost/fuse.indy)). Pipelines are joined only when the lambdas just compute, and when running them item by item cannot change which panic comes first.

### Instructions

Every instruction is an `Ins` ([`ir.indy`](../selfhost/ir.indy)): a number for the op, two integers, `x` for anything else, and the place in the source. One table, [`ops.indy`](../selfhost/ops.indy), says for each op how it is encoded, what its fields mean, what it takes from the stack, and what the optimizer may assume of it. The assembler, the text printer and the optimizer all read it.

An `Ins` is never changed once made. An inlined function shares its instructions with the original, and the passes skip a body they have already left as it was, so a pass makes new instructions instead.

### The optimizer

[`optimize_functions`](../selfhost/optimize.indy) runs these passes:

1. Clean each function: fold constants, forward locals that are set once, drop dead code and blocks nothing branches to.
2. Copy small functions into their callers. A function called from one place moves there.
3. Drop the functions nothing calls any more.
4. Take small structs of numbers that never change apart ([`unpack.indy`](../selfhost/unpack.indy)): locals hold their fields, and functions that only read one take the fields as parameters. A struct is made only where it is kept whole, as in a list. (`--small` leaves this out.)
5. Keep other structs that never leave a function in locals.
6. Send a jump out of a search straight to the code for its answer, where the code after the search asks what the jump already knows ([`thread.indy`](../selfhost/thread.indy)). (`--small` leaves this out.)
7. Work out what a loop never changes once, before the loop ([`hoist.indy`](../selfhost/hoist.indy)). Of an address, that is the part it keeps.
8. Work out once what addresses share, move constants that cannot wrap into the loads, and do not read memory again that cannot have changed ([`share.indy`](../selfhost/share.indy)).
9. Turn multiplication by a constant into shifts and additions.
10. Clean again, work each value out where it is first used ([`sink.indy`](../selfhost/sink.indy)), and let locals that are never in use at the same time share a slot.
11. Let a function that returns a small struct of numbers, such as an `i32?`, return the numbers.

[`tail_calls.indy`](../selfhost/tail_calls.indy) then makes `return_call`s, and [`unused_types.indy`](../selfhost/unused_types.indy) drops the types nothing names.

The build for small code (`--small`) runs the same passes with tighter limits: it unrolls nothing, and copies a function only where that makes the module smaller, where the copy is a byte or two more than the call, or where it is small and the call is in a loop.

## How values are stored

- **Structs** are Wasm GC structs. **Tuples** are loose values on the stack and in locals. Where Wasm holds one value (a field, an element, a captured name) a tuple is boxed in an immutable struct, and taken apart where it is read.
- **Enums** without values are numbers. The others are a struct with a tag, the values that every variant has, and then the rest. When the variants differ much in size, each gets a subtype of its own.
- **Closures** are a struct with a function reference and the captured values. A `mut` that a lambda captures lives in a box they share, unless the lambda is expanded in place.
- **`const` arrays** of numbers are tables in linear memory. **Strings** are JavaScript strings, used through Wasm's string builtins.

## The language server

[`src/lsp/server.js`](../src/lsp/server.js) speaks the protocol. It needs nothing from Node: [`stdio.js`](../src/lsp/stdio.js) runs it for editors, and the playground runs it in a worker. What it knows about a program comes from the compiler: errors and types from a normal compile that takes notes, the outline from [`editor.indy`](../selfhost/editor.indy), and where each local name is used from [`scopes.indy`](../selfhost/scopes.indy).

## Testing a change

| Command | What it is for |
|---|---|
| `node scripts/test_quick.mjs lang` | Only the suites with `lang` in their name. |
| `node scripts/test_all.mjs` | Everything. Run it before each commit. |
| `node scripts/check_same_output.mjs` | Compares what this compiler and the last commit's make of every test, every example and 400 generated programs. A change for speed or clarity should show no difference. |
| `node scripts/bench_compile.mjs` | How long compiling takes. Add `--cpu-prof` after `node` to see where the time goes. |
| `node scripts/indy.mjs compile FILE --wat` | The Wasm that was made, as text. |
| `node scripts/bench_compare.mjs` | Speed and size against C. `bench.mjs`, `bench_particles.mjs` and `bench_swarm.mjs` measure the rest of [PERFORMANCE.md](PERFORMANCE.md). |
| `node scripts/compare_wat.mjs` | Writes the Wasm of both sides of that comparison as text to `dist/wat`. |

A program in `tests/lang` has a `.out` file with what it prints, and one in `tests/compile_fail` has a `.err` file with its error; `messages.txt` there holds many small ones with theirs. [`test_selfhost_build.mjs`](../scripts/test_selfhost_build.mjs) checks that the compiler, built by itself once more, comes out as the same bytes.

Seven fuzzers run a few seeds with every test. After a change to the part each one covers, give it more: `--seeds 3000`, and, except for the struct and loop ones, `--jobs N` for more threads.

- [`test_fuzz.mjs`](../scripts/test_fuzz.mjs) writes random programs in Indy and in JavaScript. The plain, optimized and small builds must all print what the JavaScript does. `--focus match,tuples` gives more of those.
- [`test_null_fuzz.mjs`](../scripts/test_null_fuzz.mjs) writes functions full of tests for null, and checks what the compiler takes to be there against JavaScript.
- [`test_number_fuzz.mjs`](../scripts/test_number_fuzz.mjs) writes matches and loops on numbers at the ends of their type, and checks the arm each value takes, whether the arms leave any out, and which numbers a loop passes, against a model.
- [`test_struct_fuzz.mjs`](../scripts/test_struct_fuzz.mjs) writes programs that pass small structs around, which the optimizer takes apart. All three builds must print the same.
- [`test_library.mjs`](../scripts/test_library.mjs) calls the library's functions with small random strings, lists, maps, tuples and ranges, and compares each answer with JavaScript's. A new library function goes in [`fuzz_library.mjs`](../scripts/fuzz_library.mjs), once in Indy and once in JavaScript.
- [`test_rename.mjs`](../scripts/test_rename.mjs) renames names in the test programs through the language server, and compiles the result. A local's new name must give the same module, and any other name a program that still compiles.
- [`test_rewrites.mjs`](../scripts/test_rewrites.mjs) writes every program of `tests/lang` in other ways that must not matter: its declarations in the opposite order, all but `main` in a module or in another file, every function `inline`, every body in a lambda, a loop or a match, or with functions, types and variables named like every part of the library it does not mention. Each has to print what it did.
- [`test_typing.mjs`](../scripts/test_typing.mjs) edits the test programs as a person types, and checks that each answer of the language server is about a place in the text as it is.
- [`test_effects_fuzz.mjs`](../scripts/test_effects_fuzz.mjs) gives types an `eq`, `cmp`, `hash` and `to_str` that keep a log. All three builds must call them as often, in the same order.
- [`test_boundary_fuzz.mjs`](../scripts/test_boundary_fuzz.mjs) sends random values and functions to JavaScript and back, and checks that they are what they were.
- [`test_types_fuzz.mjs`](../scripts/test_types_fuzz.mjs) puts random types (a slice in a `Result` in a tuple) in every kind of place: globals, lambdas, generic functions, fields, `==`, map keys. The builds must agree, and a refusal must have a good reason.
- [`test_lsp_fuzz.mjs`](../scripts/test_lsp_fuzz.mjs) types into programs, mostly breaking them, and asks the language server everything at random places.
- [`test_loop_fuzz.mjs`](../scripts/test_loop_fuzz.mjs) writes loops over memory with addresses of several parts and regions that overlap, and code that reads and writes close to a few names. All three builds must leave the same bytes.
- [`test_failure_fuzz.mjs`](../scripts/test_failure_fuzz.mjs) writes programs in which most values may stop the program. All three builds must stop for the same reason, with the same things done before it.
- [`test_wrap_fuzz.mjs`](../scripts/test_wrap_fuzz.mjs) puts a value through constructs that must give it back: `[v][0]`, a field, a map, a lambda, a loop, nested at random, for every kind of type. It finds what does not work in some place, where the others find wrong results. A new expression or statement gets a form here.
- [`test_address_fuzz.mjs`](../scripts/test_address_fuzz.mjs) reads and writes memory at sums of constants, masks and shifts, many of them close to 2³², where an addition wraps and an offset does not.
- [`test_grid.mjs`](../scripts/test_grid.mjs) is no fuzzer: it tries every case of five kinds. Each library method on each type of value, each update (`+=`, `++` ...) of each place in each number type, a value of each type in each place that says its type, each pattern in each construct that takes one, and each kind of loop over each thing a loop walks. A new library method, operator or place gets a line there. [`test_pairs.mjs`](../scripts/test_pairs.mjs) puts every two of some 65 small pieces of code together, one after the other or one inside the other, and each must print what it prints alone, and [`test_values.mjs`](../scripts/test_values.mjs) writes a value in every way there is in every place that takes one. [`test_nesting.mjs`](../scripts/test_nesting.mjs) nests each kind of value 40 deep and checks that compiling it takes no longer than it should. `--all` tries more types and builds than the suite has time for.
- [`test_const_fuzz.mjs`](../scripts/test_const_fuzz.mjs) writes an expression as a `const` and over variables. What the compiler works out must be what the program computes.
- [`test_crash_fuzz.mjs`](../scripts/test_crash_fuzz.mjs) breaks real programs in small ways. Each must give an error with a line and column, or a module that works.
- [`test_syntax_fuzz.mjs`](../scripts/test_syntax_fuzz.mjs) feeds strange, huge and deeply nested text to the compiler, the formatter and the language server.

Keep a small test for each bug they find.

[`optimized_cases.mjs`](../scripts/optimized_cases.mjs) lists small programs with the instructions the optimizer must get rid of. An optimization that stops working still gives right answers, so only this notices. A new one gets a program there.

[`test_capitals.mjs`](../scripts/test_capitals.mjs) gives the variables of the test programs a capital, then their functions, and then a second name to their types (`type QPoint = Point`), none of which must change the code. `TABLE[i]` parses as a new array of `TABLE`, and `F(x)` as a new struct, until the checker knows that the name is a variable or a function, so code that looks at the tree before that must allow for both.

#### Looking for bugs

A line that runs is not a line that is checked, so no single tool is enough:

1. A new language feature gets tests, a form in `fuzz_wraps.mjs`, and one in `fuzz_program.mjs` if it can give a wrong result.
2. After a larger change to a part of the compiler, run `plant_bugs.mjs` on its files.
3. For what it lists, write small programs by hand that reach the line, and put ordinary code in unusual places. This finds the worst bugs.
4. Run [`coverage.mjs`](../scripts/coverage.mjs) now and then. It lists the parts of the compiler that no test program reaches: each is dead, and can go, or needs a program.
5. When a hand-written program finds a bug, ask which fuzzer should have found it, and give that one the form it lacked.

[`plant_bugs.mjs`](../scripts/plant_bugs.mjs) tests the tests. It puts small bugs in the compiler, one at a time, and lists those that no test or fuzz program notices: `--files narrow,unpack` looks at the parts you name, and `--files std` at the library. Some only make code slower. For the others, write a test, or give a fuzzer a form that reaches the line.
