# Indy

Indy is a programming language that compiles to WebAssembly. It reads like a small, tidy script, checks types before it runs, and makes modules that a web page loads with a small runtime and no npm packages. Use it for simulations, games, tools and pages.

**[Open the playground](https://joakimch.github.io/Indy/playground/)** · [tutorial](docs/TUTORIAL.md) · [language guide](docs/LANGUAGE.md) · [examples](https://joakimch.github.io/Indy/examples/) · [swarm](https://joakimch.github.io/Indy/examples/lab/web_swarm.html) · [path tracer](https://joakimch.github.io/Indy/playground/?e=web_tracer) · [maze](https://joakimch.github.io/Indy/playground/?e=web_maze) · [fluid](https://joakimch.github.io/Indy/playground/?e=web_fluid) · [spectrum](https://joakimch.github.io/Indy/playground/?e=web_spectrum)

![The Indy playground running a path tracer](docs/images/playground.png)

Status: **experimental**. The language still changes.

## A program

```text
enum Shape
  Circle(r: f64)
  Rect(w: f64, h: f64)

fn Shape.area(self) -> f64
  match self
    Circle(r) => PI * r * r
    Rect(w, h) => w * h

fn main()
  let shapes: List[Shape] = [Shape.Circle(1.0), Shape.Rect(2.0, 3.0)]
  for s in shapes
    print("\{s}: \{s.area():.2}")
  let largest = shapes.max_by_key(.area())
  print("largest: \{largest}")
```

`fn main` is where it starts. `let` names a value, and `mut` one that can change. The last expression in a function is its result.

- **Types without the writing.** Types are inferred inside functions. There are structs with methods, enums with values, generics, interfaces, tuples and lambdas.
- **Nothing is missing by surprise.** A value that may be absent is a `T?`, and one that may fail a `Result`. The compiler makes you look.
- **Down to the bytes when you want them.** Linear memory, checked slices, arenas, SIMD and threads are there, and cost nothing when unused.
- **As fast as C where it was measured.** On thirteen hashes and ciphers, the default build is level with Clang `-O3` or ahead of it ([performance](docs/PERFORMANCE.md)).
- **Its compiler is written in Indy** and compiles itself ([how](docs/COMPILER.md)).

## Running it

You need Node.js 26 or newer. A checkout needs no build step: the first run builds the compiler, which takes a few seconds.

```bash
node scripts/indy.mjs run examples/lab/hello.indy      # compile and run
node scripts/indy.mjs check src                        # look for mistakes, run nothing
node scripts/indy.mjs test src                         # run the test blocks
node scripts/indy.mjs fmt --write src                  # format
```

The last three take files or directories, and exit with 1 when something fails, so they suit a pre-commit hook. `fmt --check` only reports. `test --filter text` runs the tests with that text in their name.

For the playground and the example pages, serve the repository and open `http://127.0.0.1:8877/playground/` in Chrome, Edge or Firefox:

```bash
node scripts/serve.mjs
```

[EDITORS.md](docs/EDITORS.md) sets up VS Code, Neovim, Helix and others, with errors as you type, hover, completion and rename.

## From JavaScript

`export fn` is what JavaScript can call, and `extern fn` is what it must provide. Build a module, and load it:

```bash
node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
```

```js
import { load } from "./src/indy-runtime.js";

const game = await load("./dist/web_bounce.wasm");
```

The page ships the module and the runtime, not the compiler. `--small` favors small code over speed. While you work, a page can also compile from source:

```js
import Indy from "./src/indy.js";

await Indy`
fn main()
  print(1 + 2 * 3)
`;
```

[HOST.md](docs/HOST.md) covers imports, shared memory, threads, promises, and errors with line numbers. There are examples for [Node.js](examples/node) and [Deno](examples/deno).

## Working on Indy

```bash
npm install                          # once: jsdom and wabt, used only by the tests
node scripts/test_all.mjs            # every suite, about ten seconds
node scripts/test_quick.mjs lang     # only the suites with "lang" in their name
```

The tests cover the language, the errors, the command line, the language server, the playground, the programs in these docs, and random programs checked against JavaScript. `tests/browser.html`, opened in a foreground tab, checks the playground in a real browser. The C comparison also needs Clang and `wasm-ld`, and leaves C out without them.

[COMPILER.md](docs/COMPILER.md) explains the compiler and how to test a change to it.

```
selfhost/            the compiler, written in Indy
bootstrap/           an earlier build of it, which builds today's
src/                 the standard library, runtime, language server
lib/                 modules to import: game, buffers
playground/          the browser editor
editors/vscode/      the VS Code extension
examples/            programs and web pages
tests/               test programs, expected output, and the C comparison
scripts/             the command line, test suites, benchmarks
docs/TUTORIAL.md     a first afternoon with Indy
docs/LANGUAGE.md     the language
docs/HOST.md         the JavaScript side
docs/EDITORS.md      editor setup
docs/PERFORMANCE.md  benchmark results
docs/DESIGN.md       why the language is the way it is
docs/COMPILER.md     how the compiler works
docs/ROADMAP.md      what is not done yet
```

## License

[MIT](LICENSE)
