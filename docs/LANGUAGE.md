# Indy language reference

Indy compiles to **Wasm 3.0 GC** with **JS string builtins**. It runs in the browser, Node, and Deno.

## Lexical rules

- Indentation defines blocks (`INDENT` / `DEDENT`). Use spaces, not tabs.
- Newline ends a statement (no `;`).
- `#` starts a line comment.
- Identifiers: `[A-Za-z_][A-Za-z0-9_]*`
- Struct / type names are capitalized by convention (`Point`); builtins are lowercase (`i32`).

## Blocks & scope

Indented blocks (`if` / `while` / `for` / `match` arms / function bodies) introduce a **name scope**. Locals declared with `let` / `mut` inside a block are not visible after that block ends (Wasm storage is still function-wide under the hood).

## Types

| Type | Notes |
|---|---|
| `i32`, `i64`, `f64`, `bool` | Scalars. Untyped integer literals are `i32`; use an `i64` context (`let x: i64 = 1`, or an `i64` parameter/field) for `i64`. |
| `string` | JS string via Wasm js-string builtins |
| `Extern` | Opaque host value (`externref`) |
| `T[]` | GC array (e.g. `i32[]`, `f64[]`) |
| `Name` | Struct type |
| `T?` | Nullable reference (`struct`, `array`, `string`, `Extern` only) |

```text
type Id = i32
type Scores = i32[]
```

## Top-level declarations

```text
memory 4..16

struct Point
  x: i32
  y: i32

const LIMIT: i32 = 10
type Vec = f64[]

extern fn sin(x: f64) -> f64
export fn add(a: i32, b: i32) -> i32
  a + b

fn helper(x: i32) -> i32
  x * 2

fn main()
  print(add(1, helper(2)))
```

- `fn main` is always exported.
- Other functions need `export fn` to appear in Wasm exports.
- `extern fn` / `extern "module" fn` declare imports (default module `"env"`). Allowed param/result types: `i32` `i64` `f64` `bool` `string` `Extern`.

## Linear memory

Part of the language: a shared byte buffer exported as Wasm `memory` for bulk data (audio, pixels, meshes, etc.). Use **GC arrays/structs** for normal values; use **memory** when JS or the GPU needs a byte buffer.

```text
memory 1              # 1 × 64KiB page
memory 4..16          # initial..max pages

store_i32(ptr, n)
n = load_i32(ptr)
store_u8(ptr, byte)
byte = load_u8(ptr)
store_f32(ptr, v)     # language value is f64; stored as IEEE f32
v = load_f32(ptr)
store_f64(ptr, v)
v = load_f64(ptr)
pages = memory_size()
memory_grow(1)
memory_fill(dst, byte, n)   # set n bytes at dst to byte (low 8 bits)
memory_copy(dst, src, n)    # copy n bytes (overlap-safe)
```

`ptr` / `dst` / `src` are **byte** offsets (`i32`). There is no `malloc` — layout is up to you (constants for region bases are typical).

### Memory views

A **view** is a typed window on `memory`: an `i32` byte base plus element stride. It is **not** a GC array (`i32[]` still allocates on the Wasm GC heap).

```text
const VERTS: i32 = 0

fn main()
  let v = view_f32(VERTS)     # type view_f32; element index, not byte
  v[0] = 1.5                  # store_f32(VERTS + 0*4, …)
  v[1] = -2.0
  print(v[0])
  memory_fill(16, 0, 8)
  memory_copy(24, VERTS, 8)   # copy first two f32s as bytes
```

| Builtin | Element type in Indy | Stride |
|---|---|---|
| `view_i32(ptr)` | `i32` | 4 |
| `view_u8(ptr)` | `i32` (0…255) | 1 |
| `view_f32(ptr)` | `f64` (stored as f32) | 4 |
| `view_f64(ptr)` | `f64` | 8 |

Type names `view_i32` / `view_u8` / `view_f32` / `view_f64` may appear on params and annotations. Views do not have `.len` and are not bounds-checked beyond Wasm memory traps.

**`f32` is storage only** — there is no `f32` scalar type. Floats in expressions are `f64`; `store_f32` / `view_f32` demote on write and promote on read.

Examples: [`examples/lab/web_particles`](../examples/lab/web_particles.indy) (views + `memory_fill`), [`examples/lab/web_spectrum`](../examples/lab/web_spectrum.indy) (views + `memory_copy` waterfall).

## Bindings

| Form | Meaning |
|---|---|
| `let x = expr` | Immutable local |
| `mut x = expr` | Mutable local (`x = …` allowed) |
| `const N = 10` | Top-level constant (literal) |

Optional type annotation: `let s: string = "hi"`, `mut n: i32 = 0`.

## Control flow

```text
if cond
  ...
elif other
  ...
else
  ...

if let x = maybeNullable
  # x is non-null here
  print(x.value)
else
  print("missing")

while cond
  if done
    break
  if skip
    continue

for i in 0..n          # half-open range
  print(i)

for x in xs            # array values
  print(x)

for i, x in xs         # index + value
  print(i)

match n
  0
    print("zero")
  1, 2, 3
    print("small")
  _
    print("other")
```

- Last expression in a function may be the return value; use `return` for early exit.
- `match` currently patterns on `i32` (and bool-as-i32). `_` is the wildcard.

## Expressions

- Arithmetic: `+ - * / %` (and unary `-`)
- Compare: `== != < > <= >=`
- Logic: `and` `or` `not`
- Strings: `"hello"`, interpolation `"x=\{n}"`, concat with `+`
- Null: `null`, coalesce `a ?? b`, compare `x == null`
- Arrays: `i32[n]`, `[1, 2, 3]`, `xs[i]`, `xs.len`
- Structs: `Point(1, 2)` or `Point(x: 1, y: 2)`, fields `p.x`
- Calls: `foo(a, b)`, builtins `print(v)`, `str(v)`

## Nullability

```text
struct Node
  value: i32
  next: Node?

let empty: Node? = null
let tip = empty ?? Node(1, null)

if let n = tip.next
  print(n.value)
```

You cannot field/index through a `T?` until you narrow with `if let` or `??`.

## Compile / run

```bash
node scripts/indy.mjs run examples/lab/hello.indy
node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
node scripts/test_lang.mjs
```

Embedding (JS loaders, `env`, stdlib, `memViews`) is covered in [HOST.md](HOST.md), not here.
