# Indy

Indy is a programming language that compiles to WebAssembly. The blocks are indented, so the structure of a program is the thing you see. Start with the [tutorial](docs/TUTORIAL.md), learn the whole language from the [guide](docs/LANGUAGE.md), then load the `.wasm` from JavaScript with a small runtime and no npm packages.

People use it for tools, pages, simulations, and games. Anything that wants a readable language on one side and a Wasm module on the other.

**[Open the playground](https://joakimch.github.io/Indy/playground/)** · [examples](examples/index.html) · [swarm](https://joakimch.github.io/Indy/examples/lab/web_swarm.html) · [particles](https://joakimch.github.io/Indy/playground/?e=web_particles) · [spectrum](https://joakimch.github.io/Indy/playground/?e=web_spectrum) · [hello](https://joakimch.github.io/Indy/playground/)

![Indy playground running the particles example](docs/images/playground-particles.png)

Status: **experimental**. The playground and the lab examples are the best way in.

## A program

```text
fn greet(name: string) -> string
  "hello, " + name

fn main()
  mut n = 1
  while n <= 3
    print(greet("Indy"))
    n += 1
```

`fn main` is the entry point. `let` binds a name, `mut` is a name you can assign. The last expression in a function is its result. `print` writes a line.

```bash
node scripts/indy.mjs run examples/lab/hello.indy
```

Use `node scripts/indy.mjs check FILE` to validate a program without running it, `node scripts/indy.mjs test FILE` to run its `test` blocks, and `node scripts/indy.mjs fmt --write FILE` to format it (indentation and spacing). All three take directories too: `test src` runs the tests in every file under `src` that has some and gives one total, and `--filter text` runs only the tests whose name contains the text. Each exits with 1 when something fails, so a Git pre-commit hook (`.git/hooks/pre-commit`, made executable) can run them:

```bash
#!/bin/sh
node /path/to/Indy/scripts/indy.mjs fmt --check src &&
node /path/to/Indy/scripts/indy.mjs test src
```

Node.js 26 or newer, a recent Deno, or Chrome, Edge, or Firefox. Serve the repo over `http://` in the browser. A checkout needs no build step: the compiler is written in Indy, and the command line and the pages each build it the first time they run, which takes a few seconds ([how](docs/SELF_HOSTING.md)).

```bash
python3 -m http.server 8877 --bind 127.0.0.1
# http://127.0.0.1:8877/playground/
```

`node scripts/serve.mjs` does the same, and also makes the pages cross-origin isolated, which lets modules with shared memory run on several threads.

Open `http://127.0.0.1:8877/tests/browser.html` in a foreground tab to run the playground checks. The page reports compile time, time from Run to the first canvas draw, and draw intervals. Life draws every fourth animation frame. The Mandelbrot check pans the view to keep it rendering.

## Structs and methods

A struct is a value with fields. A method is a function whose first parameter is that struct. You call it on a value.

```text
struct Point
  x: f64
  y: f64

fn Point.moved(self, dx: f64, dy: f64) -> Point
  Point(self.x + dx, self.y + dy)

fn main()
  let p = Point(1.0, 2.0).moved(3.0, 4.0)
  print(p.x)
```

`Point.moved` does not change `self`. A method that assigns `self.x` changes the struct the caller holds, because a struct is a reference. There is no inheritance.

## Modules

A file is a module. `pub` is what other Indy code can call. `export fn` is what JavaScript can call. Those are different.

```text
module math
  pub fn add(a: i32, b: i32) -> i32
    a + b

global mut score: i32 = 0

fn main()
  score += math.add(2, 3)
  print(score)
```

`import math` loads `math.indy` next to your file. `import game` loads [`lib/game.indy`](lib/game.indy) (`Vec2`, `clamp`, `lerp`) when you do not have your own `game.indy`. A local named `score` hides the global in that block. `global.score` still means the shared one.

## Memory, when you need bytes

Indy also has one byte buffer, exported to JavaScript as Wasm memory. Use it when the host needs pixels, samples, or a mesh. Ordinary values stay in structs and arrays.

```text
memory 1

fn paint(px: view_u8, i: i32, r: u32, g: u32, b: u32)
  let o = i * 4
  px[o] = r
  px[o + 1] = g
  px[o + 2] = b
  px[o + 3] = 255

fn main()
  let px = view_u8(0)
  paint(px, 0, 120, 220, 160)
  print(px[0])
```

`view_u8` and `view_f32` are typed windows onto that buffer. The [examples](examples/index.html) open the same programs outside the editor: a [swarm](examples/lab/web_swarm.html) that races Indy against JavaScript and a WebGL2 shader, [particles](examples/lab/web_particles.html), a [spectrum](examples/lab/web_spectrum.html) (tone first, microphone if you want it), [plasma](examples/lab/web_plasma.html), and [Life](examples/lab/web_life.html). The page calls whatever you exported. The name is yours.

A program with a `memory` declaration can use [arena allocation](docs/LANGUAGE.md#arena-allocation). The allocator runs inside the Wasm and works with the same JavaScript runtime.

Float slices support `samples[start..end]` and `for sample in samples`. Try the [audio buffer](examples/lab/audio_buffer.indy) or [grid buffer](examples/lab/grid_buffer.indy) examples with the CLI to see the shared `buffers` library in use.

Run `node scripts/bench_particles.mjs` to compare the [particle kernel](examples/lab/arena_particles.indy) with checked slices, [packed records](examples/lab/arena_particles_packed.indy), [Indy SIMD](examples/lab/arena_particles_simd.indy), raw memory views, GC arrays, and C compiled to Wasm when Clang is available. Add `--c-simd` to compare Clang's scalar and SIMD-enabled `-O3` builds. The benchmark measures warmed-up updates and verifies the checksums. [Performance](docs/PERFORMANCE.md#particles-layout-and-simd) has a recent run.

Run `node scripts/bench_swarm.mjs` to time the [swarm](examples/lab/web_swarm.indy) step, particle life over a neighbor grid with SIMD, against the same step in [JavaScript](examples/lab/web_swarm.js). Indy is about three times as fast. Add `--threads 4` to run the step on four threads as well, about three times faster again on a large swarm; `node scripts/serve.mjs` serves the page so it can do the same. The [page](examples/lab/web_swarm.html) adds a WebGL2 shader to the race; [Performance](docs/PERFORMANCE.md#swarm-indy-javascript-and-a-shader) explains why the shader falls behind as the swarm grows.

## Editors

`node scripts/indy.mjs lsp` is a language server. It shows errors as you type, signatures and comments on hover, and it can go to a definition, complete names, and format. [docs/EDITORS.md](docs/EDITORS.md) sets it up for VS Code (the extension is in `editors/vscode`), Neovim, Helix, and other editors.

## From JavaScript

A prebuilt module stays small. The page does not ship the compiler.

```js
import { load } from "./src/indy-runtime.js";

const { add } = await load("./dist/math.wasm");
add(2, 3);
```

```bash
node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
```

The build is optimized for speed. Add `--small` for one that favors small code: it unrolls no loops and copies fewer functions into their callers, which makes the hash and cipher kernels up to ten times smaller and about as fast as Clang's `-Os` ([docs/PERFORMANCE.md](docs/PERFORMANCE.md#hashes-and-ciphers-against-c)).

While editing, you can compile from source:

```js
import Indy from "./src/indy.js";

await Indy`
fn main()
  print(1 + 2 * 3)
`;
```

`extern fn` declares a function JavaScript must pass in. Details, the optional math helpers, and `memViews`: [docs/HOST.md](docs/HOST.md). The full language, written for people new to programming: [docs/LANGUAGE.md](docs/LANGUAGE.md).

## Tests

```bash
node scripts/test_all.mjs
```

While you work, `node scripts/test_quick.mjs` (or `npm run test:quick`) runs every suite with the three fuzzers on the first few dozen or hundred of their seeds. It prints a line per suite and the output of any that fail; `node scripts/test_quick.mjs lang optimizer` runs only the suites whose names hold one of the words. Run the full suite before a commit.

The suite covers language behavior, compiler diagnostics, the Wasm encoder, host wiring, the CLI, the language server, the programs in the docs, random programs checked against a JavaScript twin, the playground page, the hash and cipher comparison, and every lab example. The playground check drives the page with jsdom, the one development dependency: run `npm install` once, or the check is skipped. CI installs it and runs every suite on each push and pull request.

[tests/compare](tests/compare) holds thirteen hashes and ciphers, each written twice, once in Indy and once in C: FNV-1a, CRC-32, MurmurHash3, xxHash32, SipHash, MD5, SHA-1, SHA-256, SHA-512, SHA3-256, BLAKE2s, ChaCha20, and AES-128-CTR. `node scripts/test_compare.mjs` checks both versions against `node:crypto`, `zlib`, or a JavaScript reference at 35 input lengths. The C side runs when Clang and `wasm-ld` are installed. `node scripts/bench_compare.mjs` measures the throughput and size of Indy's fast and small builds against Clang `-O3` and `-Os`; see [Performance](docs/PERFORMANCE.md#hashes-and-ciphers-against-c). `node scripts/compare_wat.mjs` writes the Wasm of both sides as text to `dist/wat` and counts what each does.

`node scripts/bench.mjs` times four small kernels, recursive Fibonacci, an integer loop, a sieve, and Mandelbrot, in Indy, JavaScript, and, when the Wasm linker is installed, C. [Performance](docs/PERFORMANCE.md) has the results of all three benchmarks, and [design notes](docs/DESIGN.md) the language decisions, how the compiler is laid out, and what to stabilize next.

## Layout

```
selfhost/            the compiler, written in Indy
bootstrap/           an earlier build of it, which builds today's
src/                 the standard library, runtime, host, language server
lib/game.indy        Vec2, clamp, lerp
lib/buffers.indy     fill, gain, and peak for float slices
playground/          browser IDE
editors/vscode/      VS Code extension
examples/lab/        programs and web pages
tests/               test programs, expected output, and the C comparison
scripts/             CLI, test suites, benchmarks
docs/TUTORIAL.md     a first afternoon with Indy
docs/LANGUAGE.md     the language
docs/HOST.md         the JavaScript side
docs/EDITORS.md      editor setup
docs/PERFORMANCE.md  benchmark results
docs/DESIGN.md       design decisions, compiler layout, and priorities
docs/ROADMAP.md      a checklist of what is planned next
```

## License

[MIT](LICENSE)
