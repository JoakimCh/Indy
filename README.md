# Indy

**Indy** is a small indent-syntax language that compiles to **Wasm 3.0 GC** (with JS string builtins). Pure JavaScript — **no npm dependencies**.

Status: **experimental**. Fun to hack on and embed; not a production language yet.

## Requirements

| Runtime | Notes |
|---|---|
| **Node.js 22+** | Needs Wasm GC + `js-string` builtins (verified on Node 22 / 24 / 26) |
| **Deno** (recent) | Same Wasm features |
| **Browser** | Chrome / Edge / Firefox with Wasm GC + JS string builtins; serve over `http://` (ES modules) |

```bash
node scripts/test_all.mjs          # language + assembler + host + lab smoke
node scripts/indy.mjs run examples/lab/hello.indy
node scripts/indy.mjs fmt examples/lab/hello.indy -w   # tiny indent fixer
```

Playground: [joakimch.github.io/Indy/playground/](https://joakimch.github.io/Indy/playground/)

![Indy playground — particles example](docs/images/playground-particles.png)

## Two entry points

| | Import | Role |
|---|---|---|
| **Runtime** | [`src/indy-runtime.js`](src/indy-runtime.js) | Prod — load prebuilt `.wasm` only (~tiny) |
| **Compiler** | [`src/indy.js`](src/indy.js) | Dev / CLI / playground — compile `.indy` |

Embedding and `env` / stdlib / shared memory: [`docs/HOST.md`](docs/HOST.md).

## Language highlights

- `let` / `mut`, `const`, `type` aliases
- `if` / `elif` / `else`, `if let`, `match`, `while`, `for` (`0..n`, `x in xs`, `i, x in xs`)
- `break` / `continue`
- arithmetic, comparisons, `and` / `or` / `not`, `+=` / `++`, bitwise `~ & | ^ << >>`
- nullable refs: `T?`, `null`, `??`
- `memory` + load/store, views (`view_f32`, …), `memory_copy` / `memory_fill`
- `module` / `import` / `pub`, and `global` names shared by every module
- `export fn` / `extern fn` / `fn main`

Full reference: [`docs/LANGUAGE.md`](docs/LANGUAGE.md).

## Slim runtime (prebuilt wasm)

```js
import { load } from "./src/indy-runtime.js";
import { indyStdlib } from "./src/indy-stdlib.js"; // optional

const { greet, main } = await load("./dist/greet.wasm", {
  ...indyStdlib,
  scale: (x) => x * 32, // your extern fns
});
```

```bash
node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
```

## Dev embed (with compiler)

```js
import Indy from "./src/indy.js";

const mod = await Indy`
extern fn scale(x: i32) -> i32
fn main()
  print(scale(3))
`;
// await Indy(source, { env: { scale: (x) => x * 32 } })
```

## Playground

Browser IDE in **`playground/`** (separate from Indy core). Imports the compiler from `../src/`.

**Live:** [joakimch.github.io/Indy/playground/](https://joakimch.github.io/Indy/playground/)

```bash
python3 -m http.server 8877 --bind 127.0.0.1
# open http://127.0.0.1:8877/playground/
```

- **Indy** panel — language source  
- **Page** panel — complete HTML that `compile()`s + loads Indy  
- Examples under `examples/lab/`

## Tests

```bash
node scripts/test_all.mjs
```

| Suite | What |
|---|---|
| `tests/lang/*.indy` + `.out` | Language goldens (compile → validate → run) |
| `tests/compile_fail/*.indy` + `.err` | Must fail; message contains expected substring |
| `scripts/test_assemble.mjs` | Encoder LEB + IR → bytes → validate / opcode spots |
| `scripts/test_host.mjs` | `memViews`, env wiring |
| `scripts/smoke_all.mjs` | Every `examples/lab/*.indy` compiles and runs |

## Layout

```
src/                  # Indy core (compiler, runtime, host, stdlib, memory)
playground/           # browser IDE (imports from ../src)
examples/lab|node|deno/
docs/LANGUAGE.md      # language reference
docs/HOST.md          # embedding / env / memory
tests/lang/
tests/compile_fail/
scripts/indy.mjs
```

## License

[MIT](LICENSE)
