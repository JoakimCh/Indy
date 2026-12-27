# Indy

Indy compiles to WebAssembly (Wasm 3.0, with garbage-collected arrays and structs, and JavaScript strings). A page can keep the canvas and call into Indy for the simulation. A program is one `.indy` file, indented the way the blocks nest. You can run it from the command line, in the [playground](https://joakimch.github.io/Indy/playground/), or embed the compiled `.wasm`. How JavaScript loads a module is in [HOST.md](HOST.md). This page is the language itself.

You do not need to know another language to read this. Each section says what the idea is, then shows the syntax. For a guided path through the main ideas first, read the [tutorial](TUTORIAL.md).

## A first program

```text
fn main()
  let name = "Indy"
  print("hello, " + name)
  print(1 + 2 * 3)
```

`fn main()` is where the program starts. The lines under it are indented, which means they belong to `main`. `let name = "Indy"` creates a name and stores the text `Indy` in it. `print` writes a line of output. `1 + 2 * 3` is `7`, because multiplication happens before addition.

Run it with:

```bash
node scripts/indy.mjs run examples/lab/hello.indy
```

## How you write Indy

A **statement** is one step the program takes: create a name, assign, call `print`, or start an `if`. A statement ends at the end of the line. There is no `;`.

An **expression** is a piece of a statement that produces a value: `1 + 2`, `name`, `"hello"`, `xs[i]`, `add(1, 2)`.

### Indentation

Indentation is the structure of the program. The lines inside a function, `if`, `while`, `for`, or `match` arm are indented further than the line that introduced them.

```text
fn main()
  let n = 1
  if n > 0
    print("positive")
  print("done")
```

`print("positive")` runs only when `n > 0`. `print("done")` is lined up with `if`, so it runs afterward either way.

Use spaces, not tabs. Two spaces per level is the usual style. A line must line up with a level that is already open. Blank lines and comment-only lines are ignored.

### Comments

`#` starts a comment that runs to the end of the line. The compiler skips it.

```text
# score of one player
let score = 10   # still on this line, the comment starts at #
```

### Names

A name starts with a letter or `_` and continues with letters, digits, or `_`. `score`, `player_2`, and `Node` are names. `2nd` is not.

By convention, struct and type-alias names start with a capital letter (`Point`, `Scores`) and everything else is lowercase (`i32`, `main`, `add`). The compiler requires a capital only in a pattern, where it tells a const or a variant from a new name.

## Values and types

Every value has a **type**: a promise about what kind of thing it is and what you can do with it. Indy checks types before the program runs. `1 + "hello"` is an error, not a surprise at runtime.

| Type | What it holds | Examples |
|---|---|---|
| `i32` | Whole number, about ±2 billion | `0`, `42`, `-7` |
| `i64` | Whole number, much larger range | `let n: i64 = 1` |
| `u32` | Whole number from 0 through about 4 billion | `let h: u32 = 0xFFFF_FFFF` |
| `u64` | Whole number from 0 through about 18 × 10¹⁸ | `let n: u64 = 1` |
| `f64` | Fractional number (double precision) | `1.5`, `2.0`, `1e-3` |
| `f32` | Fractional number (single precision) | `let x: f32 = 1.5` |
| `bool` | Yes or no | `true`, `false` |
| `string` | Text | `"hello"` |
| `T[]` | An array: a fixed number of values of type `T` | `[1, 2, 3]`, an `i32[]` |
| `List[T]`, `Map[K, V]`, `Set[T]` | [Collections](#lists-and-maps) that grow | `let xs: List[i32] = [1, 2]` |
| `Point` | A struct you defined | `Point(1, 2)` |
| `T?` | A `T` that might be missing | `null`, or a real value |
| `Extern` | An opaque value owned by JavaScript | only via `extern fn` |

A whole-number literal such as `1` or `42` has type `i32`. A literal with a decimal point or an exponent (`1.5`, `2.0`, `1e3`) has type `f64`, or `f32` where an `f32` is expected. Write `2.0` when you need a float; `2` is an `i32`.

Number types do not convert into each other automatically. An integer literal defaults to `i32` and can take its type from the surrounding expression. For example, `let mask: i64 = 1 << (30 + 10)` evaluates the integer expression at 64 bits. With an `i64` variable `x`, both `x + 1` and `1 + x` use an `i64` literal, and so do `[1, x]`, `Some(1) == Some(x)` and `if big then x else 0`. The same goes for `u32` and `u64`: with a `u32` variable `h`, `h * 33` multiplies by a `u32` literal. Values whose types are already declared keep their types. Use `i64(some_i32)` to widen an existing `i32`.

A literal must be a number its type has. `let n = 3000000000` is an error, since the most an `i32` holds is 2147483647: write `let n: i64 = 3000000000`, or make it a `u32`. A literal in hexadecimal, binary, or octal gives bits instead, to a signed and an unsigned type alike: `0xFFFF_FFFF` as an `i32` is `-1`, and as a `u32` it is `4294967295`.

`i32.MAX` is the largest number a type holds, and `i32.MIN` the smallest. `i64`, `u32`, and `u64` have both too. `f64` and `f32` have `MAX` and `INFINITY`.

```text
mut least = i32.MAX
for x in xs
  least = min(least, x)
```

### Unsigned numbers

`u32` and `u64` hold the same bits as `i32` and `i64`, but count from zero, with no negative half. Use them for hashes, checksums, bit masks, and other values that are naturally unsigned.

```text
let h: u32 = 0xFFFF_FFFF
print(h)          # 4294967295
print(h / 2)      # 2147483647
print(h > 1)      # true
print(h + 1)      # 0: it wraps around
```

A negative literal cannot be a `u32` or `u64`: `h > -1` would compare with 4294967295, so it is an error. Write `u32(-1)` when you mean the bits.

`/`, `%`, `<`, `<=`, `>`, `>=`, and `>>` treat the value as unsigned. `+`, `-`, `*`, and the bit operators work the same as for signed numbers, wrapping at 2³² or 2⁶⁴. `-h` is `0 - h`, wrapped. `print`, `str`, and `\{h}` show the unsigned value.

A `u32` can index an array or a view.

### Single precision

`f32` is a 32-bit float: about 7 significant digits instead of about 16, in half the space. Arithmetic on it runs at 32-bit precision, which is what GPUs, audio buffers, and SIMD lanes use. Reading a `slice_f32` or a `view_f32` gives an `f32`, so a loop over float buffers never widens and narrows.

```text
let a: f32 = 0.1
let b = a + 0.2      # an f32: the literal takes the type of a
print(b)             # 0.3
print(f64(b))        # 0.30000001192092896, the same value as an f64
print(0.1 + 0.2)     # 0.30000000000000004: f64
```

A float literal is an `f32` wherever an `f32` is expected: in `let x: f32 = 1.5`, as an argument to an `f32` parameter, and next to an `f32` in arithmetic or a comparison. `f32` and `f64` do not mix: `a * x` with an `f32` `a` and an `f64` `x` is an error. Convert one side with `f32(x)` or `f64(a)`. `print` and `\{a}` show the shortest decimal that reads back as the same `f32`.

The same goes for literals with other values in them: beside an `xs` of type `List[i64]`, `xs == [1, 2]`, `if c then [] else xs` and `[[3], xs]` all hold `i64` lists.

Integers can also be written in hexadecimal (`0xff`), binary (`0b1010`), or octal (`0o17`). An underscore between digits is ignored, so `1_000_000` and `0xFFFF_FFFF` are easier to read. `0xFFFF_FFFF` as an `i32` is `-1`, the same bits.

To convert, call the type you want. These are single instructions, not host calls:

```text
let half = f64(n) / 2.0  # n is an i32
let whole = i32(3.9)     # 3, toward zero
let wide = i64(n)
let bits = u32(-1)       # 4294967295
```

A conversion works from any number type:

| Kind of conversion | Example | What happens |
|---|---|---|
| Same width, other sign | `u32(-1)` is `4294967295` | The bits stay the same. It costs nothing. |
| Wider | `i64(x)`, `u64(x)` | Extends by the sign of the source: a `u32` gains zeros, an `i32` copies its sign bit. |
| Narrower | `u32(x)` with an `i64` `x` | Keeps the low 32 bits. |
| To `f64` or `f32` | `f64(x)`, `f32(x)` | The nearest value of that type. `f64(x)` is exact for an `f32`. |
| From `f64` or `f32` | `u32(x)` with an `f64` `x` | Toward zero, saturating at the target's range. |

Float-to-integer conversions saturate instead of trapping: a value past the integer range becomes the minimum or maximum, and `NaN` becomes `0`. `f64(x)` is exact for every `i32` and `u32`. For an `i64`, it rounds integers that an `f64` cannot represent exactly, such as `9007199254740993`. A literal is read at the target type, so `u64(0x1_0000_0000)` keeps every bit.

`bool` is not a number. `if 1` is an error. Write `if n != 0`.

There is no separate 8-bit or 16-bit number type. Byte-sized data lives in linear memory; see [Memory views](#memory-views). `view_u8` reads and writes one byte as a `u32` from 0 through 255, and `view_u16` two bytes as a `u32` from 0 through 65535. `view_i8` and `view_i16` read the same bytes as a signed `i32`: from -128 through 127, and from -32768 through 32767.

### Naming a type

`type` gives an existing type another name. It does not create a new kind of value.

```text
type Id = i32
type Scores = i32[]
type Ages = Map[string, i32]

fn main()
  let id: Id = 7
  let ages = Ages()
  ages["Ann"] = 30
  print((id, ages))
```

The other name of a struct or an enum also makes values, stands in patterns, and takes methods, as the type's own name does.

Within a file, a type, a function, a const, and a global cannot share a name.

## let, mut, and const

```text
let answer = 42          # cannot assign to answer later
mut score = 0            # score = … is allowed
score = score + 1

let title: string = "hi" # optional: you may write the type
mut n: i32 = 0
```

`let` binds a name to a value. Using `=` on that name later is an error. The compiler will suggest `mut` when you assign to a `let`.

`mut` is the same, except you may assign to it. Assignment replaces the whole value:

```text
mut score = 0
score = 10
```

Several names can share one keyword, on a line or as an indented block:

```text
fn main()
  let width = 640, height = 480
  mut
    left = width
    top: f64 = 0.5
  left -= height
  print("\{left} \{top}")
```

It means the same as a line for each: a name can use the ones before it. `const` and a file's own `let` and `mut` work the same way, and a `pub` in front goes for them all:

```text
pub const
  COLUMNS = 80
  ROWS = 25
  CELLS = COLUMNS * ROWS
```

`const` names a value that is known before the program runs. It is declared at the top of the file, outside any function, and nothing can assign to it. The right-hand side can be a number, `true`, `false`, a string with no interpolation, or an expression built from those and other consts: arithmetic, bit operations, comparisons, `and`, `or`, `not`, `+` on strings, and number conversions such as `f64(N)`. The compiler works it out once, so using `N` costs the same as writing `6144`.

```text
const LIMIT: i32 = 10
const GREETING = "hello"

const W: i32 = 96
const H: i32 = 64
const N: i32 = W * H          # 6144
const PIXELS: i32 = N * 2     # a byte offset after two grids
const STEP: f64 = 1.0 / f64(W)
```

A const can use one declared below it, or one from a module (`math.SIDE`). A const that depends on itself, divides by zero, or calls a function is an error. A global variable can start from the same kind of expression, `global mut left: i32 = N`, or from [any value](#a-module-in-the-same-file).

A const can also be a tuple of such values, `const ORIGIN = (0, 0)` or `const UNIT = ("m", 1.0)`, and a tuple can hold another. A global that starts from one needs no type either: `global mut spot = (N, "start")`. Nor does one whose value says its type, as `let NAMES = ["Ann", "Bo"]`, `mut seen = Set[i32]()` or `let origin = Point(0, 0)` do; one that starts from a call does.

A `const` can also be an array of numbers, each a literal or a const expression. It is part of the module, and nothing can write into it. Use it for lookup tables such as round constants or S-boxes.

```text
const K: i32[] = [0x428a2f98, 0x71374491, 0xb5c0fbcf]
const STEPS = [0.5, 0.25]

fn round_key(i: i32) -> i32
  K[i]
```

`K[0] = 1` is an error. In an optimized build, `K[i]` with a known `i` becomes the number itself. A const array holds at most 10,000 numbers.

`K[i]` reads the table from linear memory, as C reads its tables, each entry in the fewest bytes that hold every value: the S-box of AES takes one byte an entry. An index out of range panics with `index out of range`, as for any array. Where the compiler can see the index is in range, as for the counter of `for i in 0..64` over a 64-entry table, a masked `x & 255`, or `(i + 3) % 16` with that counter, the read is a single load with no check. The tables sit in pages after the ones the program asks for: with `memory 1..16` and tables that fit in one page, `memory_size()` starts at 2 and the memory can grow to 17 pages. A program without a `memory` line gets a memory of its own for them, which it does not export. Where the main memory is `shared` or `memory64`, the tables stay arrays in the Wasm heap instead. Using the whole table as a value, as in `sum(K)` or `let copy = K`, gives a copy, so code that writes into that copy cannot change the table; `for k in K` and `K.len` need no copy.

A name exists from the line where it is declared until the end of that indented block. A name declared inside `if` is gone after the `if`. Declaring the same name twice in one block is an error. A name in an inner block can hide a name from an outer block; inside the inner block, the outer one is not visible.

Parameters are `let` names. Assigning to a parameter is an error. To change one, copy it under its own name: `mut n = n`, or `let s = s.trim()`. The same works for a loop's variable and for a name a pattern gives.

## Functions

```text
fn add(a: i32, b: i32) -> i32
  a + b

fn greet(name: string)
  print("hello, " + name)

fn main()
  print(add(1, 2))
  greet("Indy")
```

`fn` defines a function. Parameters always have types. `-> i32` is the type of the value the function gives back. Leave off `->` when the function only does work and does not give a value back (`greet` above).

Parameters in a row can share a type: `fn mix(a, b, t: f64)` takes three `f64`s. So can the fields of a struct, the values of an enum's variant, and the parameters of a lambda. A default value goes for all of them. A `mut` goes only for the name right after it.

A long line can go on in the next one, indented more, when it ends in an operator or `=`, or when the next starts with `.name`, `and`, `or` or `??`:

```text
let names = people
  .filter(fn(p) => p.age >= 18)
  .map(.name)
let total = price * count +
  shipping
```

You can split parameters, arguments, array literals, and parenthesized expressions across lines. Indentation inside parentheses and brackets is for readability. Parameter lists, argument lists, and array literals can end with a trailing comma.

The body is an indented block, or after `=>` one line:

```text
fn square(n: i32) -> i32 => n * n
fn Counter.step(self) => self.n += 1
```

The value of a function is either:

- the last expression in the function body, when its type matches `->`,
- the last line of each branch, when the body ends in an indented `if`, `if let`, or `match`, or
- an explicit `return expr`.

`return` leaves the function immediately. `return` with nothing is only for a function that does not give a value back.

When the body ends in an indented `if` or `match`, each branch ends the function, and its last line is the result. Every branch must give one, so an `if` needs an `else`:

```text
fn grade(score: i32) -> string
  if score >= 90
    "A"
  elif score >= 80
    "B"
  else
    let missing = 80 - score
    "C, \{missing} points from a B"
```

Use an explicit `return` to leave the function earlier, from an `if`, `match`, or loop in the middle of the body. A function with a result type needs a result on every path that reaches its end.

```text
fn abs(n: i32) -> i32
  if n < 0
    return 0 - n
  n
```

A parameter can have a default value, used when a call leaves it out. Parameters after one with a default need one too. A call can also give values by name, after any it gives in order:

```text
fn greet(name: string, greeting: string = "Hello", times: i32 = 1) -> string
  ...

greet("ann")                         # greeting "Hello", times 1
greet("bo", "Hi")                    # times 1
greet("cy", times: 2)                # greeting "Hello"
greet(times: 2, name: "dee")
```

The values are worked out in the order the function lists its parameters, whatever order the call writes them in.

A default is a literal (a string without `\{...}`), a `const`, a variant without values such as `Color.Red`, `null`, `None`, `[]` (a new empty list each call), or a tuple of these, such as `at: (i32, i32) = (0, 0)`. Its names mean what they mean where the function is written. The default is put in at each call that leaves the value out, so it costs no more than writing it there. Methods and generic functions take defaults and names too. A `mut` parameter cannot have a default and is always passed in order.

`fn main` is the entry point. It is exported to the host. Other functions stay inside the program unless you mark them `export fn`. The host (JavaScript, or `indy.mjs run`) can call an exported function by name.

```text
export fn add(a: i32, b: i32) -> i32
  a + b
```

### mut parameters

A parameter marked `mut` is the caller's variable, not a copy of it. The call says so too: the argument is written `mut name` and must be a `mut` local.

```text
fn swap(mut a: i32, mut b: i32)
  let t = a
  a = b
  b = t

fn main()
  mut x = 1
  mut y = 2
  swap(mut x, mut y)
  print(x)        # 2
```

The function gets the values, and when it returns, the caller's variables get the new values. A `mut` function can call itself and return a result too:

```text
fn take(mut stock: i32, want: i32) -> i32
  if want > stock
    let got = stock
    stock = 0
    return got
  stock -= want
  want
```

An optimized build copies a small `mut` function into each call, so its variables become the caller's own locals. That makes it free to use for a step that updates several values in place, such as a quarter round of a cipher over 16 local words.

- It cannot be `export` or `extern`.
- The same variable cannot be passed to two `mut` parameters of one call.
- `self` is already shared with the caller, so it cannot be `mut`.
- A lambda in the function shares the parameter as it would any `mut`. The caller's variable changes when the function returns, not before.

Other parameters of the same function are ordinary values.

### inline fn

`inline fn` copies the function into every call, in every build. Use it for a small helper in a hot loop whose speed must not depend on the optimizer's choice.

```text
inline fn square(x: f64) -> f64
  x * x
```

An inline function cannot call itself, directly or through another inline function, and cannot be `export`. Without `inline`, an optimized build still copies small functions into their callers when that pays off, and moves a function that is called from only one place into that place, so most code does not need it. A build for small code (`indy compile --small`) copies fewer: one about as big as its call, one in a loop that is a dozen instructions or less, and one whose copies take less room than the function did. `inline fn` is copied in that build too.

### Several results

A function can give back more than one value as a tuple. Write the types in parentheses, and the values the same way:

```text
fn divmod(a: i32, b: i32) -> (i32, i32)
  (a / b, a % b)

let (q, r) = divmod(17, 5)    # q = 3, r = 2
let (a, b): (i64, f64) = (1, 2.0)   # with a type
let t = divmod(9, 4)
print(t.0 + t.1)              # 3
print(t)                      # (2, 1)
```

`let (a, b) = ...` names each value; `_` skips one. The names can nest, and a struct can be taken apart the same way: `let ((x, y), n) = ((1, 2), 3)` and `let Point(x, y) = p` (see [Structs](#structs)). `for` takes the same forms: `for (name, age) in pairs`. A tuple can also be kept whole and read with `.0`, `.1`, and so on. With `mut`, `t.0 = 5` and `t.0 += 1` change one value. `(a, b) = (b, a)` swaps two `mut` locals, because the right side is computed before anything is stored. The places can also be fields and elements, as in `(xs[i], xs[j]) = (xs[j], xs[i])` or `(p.lo, p.hi) = (p.hi, p.lo)`; they are stored left to right.

A tuple is a value like any other. It can be a parameter, a struct field, a variant's value, a global, an array or `List` element, a `Map` key or value, a type argument, or a value of another tuple, and lambdas take, give, and capture tuples:

```text
fn dist(p: (f64, f64)) -> f64
  sqrt(p.0 * p.0 + p.1 * p.1)

struct Edge
  ends: (i32, i32)

mut seen = Map[(i32, i32), bool]()
seen[(2, 3)] = true
let words = [(3, "c"), (1, "a")].to_list()
words.sort()                       # by the first value, then the second
print(words)                       # [(1, a), (3, c)]
let nested = ((1, 2), "x")
print(nested.0.1)                  # 2
```

`==` and `!=` compare two tuples value by value, and `<`, `<=`, `>` and `>=` order them by their first values, then the next, as a dictionary orders words; each value must have an order of its own. `hash` mixes a tuple's values, so a tuple of keys is itself a key. Tuples of up to eight values compare and hash whole.

A tuple in a local, a parameter or a result costs nothing more than its values: each value is a local or a Wasm parameter of its own, and a function returns them all at once (WebAssembly multi-value). Where Wasm holds one value (a field, an element, a global, a value of another tuple) the tuple is a small struct that never changes, made when it is stored. A tuple's values can change where it is kept: `t.0 = 5` in a `mut` local, `e.ends.1 += 2` in a field, `xs[i].0 = 3` in a `List`. In a field or a `List` that stores a new tuple, so another name for the old one keeps what it had. A `mut` parameter cannot be a tuple, and neither can a parameter of a function JavaScript calls. JavaScript receives a returned tuple as an array.

### Functions as values

A lambda is a function written where it is used. `fn(x) => x * 2` takes `x` and gives `x * 2`. It always starts with `fn`: JavaScript's `(x) => x * 2` and `x => x * 2` are errors that show the Indy form. A longer one puts its body on the lines below:

```text
let people: List[Person] = [Person("Ada", 36), Person("Tim", 12)]
people.sort_by(fn(a, b) => a.age < b.age)
let adults = people.filter(fn(p) => p.age >= 18)
let names = people.map(fn(p) => p.name)

people.each(fn(p)
  print(p.name)
  print(p.age)
)
```

`.name` is short for `fn(x) => x.name` where a function is wanted. More can follow it: `.name.len`, `.area()`, `.scaled(2)`. For a tuple it is the value's number, `pairs.map(.1)`, and nothing can follow that. An operator cannot, so `p.age >= 18` above keeps its `fn`.

```text
let names = people.map(.name)
let longest = people.map(.name.len).max()
let city = person.map(.city) ?? "nowhere"     # person: Person?
```

The type of a function value is written `fn(i32, i32) -> bool`, or `fn(string)` when it gives nothing. A function can take one, return one, or keep one in a struct field or a list:

```text
fn apply(f: fn(i32) -> i32, x: i32) -> i32
  f(x)

fn make_adder(n: i32) -> fn(i32) -> i32
  fn(x) => x + n

fn double(x: i32) -> i32
  x * 2

fn main()
  print(apply(fn(x) => x + 1, 41))   # 42
  print(apply(double, 21))           # 42: a named function works as a value too
  let add5 = make_adder(5)
  print(add5(10))                    # 15
```

A lambda's parameter types come from where it is used: `apply` says it wants `fn(i32) -> i32`, so `x` is an `i32`. Where nothing says, write them: `let f = fn(x: i32) => x + 1`. The result type is worked out from the value after `=>`. After `=>` there can also be one assignment, `fn(x) => total += x`, and then the lambda gives nothing. A lambda with a body on its own lines gives nothing unless its type says it does, as in `fn(x: i32) -> i32` followed by the body.

Where a function is wanted, the name of anything you can call will do: `xs.map(str)`, `xs.reduce(0, max)`, `sizes.map(Box)` for a struct, `xs.map(Shape.Circle)` and `xs.map(Some)` for a variant.

A parameter can take its value apart, as `let` and `for` do: a tuple with `fn((name, n))`, a struct with `fn(Point(x, y))`, which also says its type.

```text
let best = counts.entries().max_by_key(fn((word, n)) => n)
people.each(fn((name, age)) => print("\{name}: \{age}"))
```

A lambda can use the names around it. A `let` value is copied into the lambda when it is made, so each lambda made in a loop keeps its own `i`. A `mut` variable is shared: when the lambda changes it, the function sees the change, and the other way round. It lives in a small box on the heap for that, unless every lambda that uses it is expanded in place by the optimizer (see below); then it stays a plain local.

```text
mut clicks = 0
button.on_click = fn()
  clicks += 1
```

A struct field can hold a function, and `fn()?` is a function that might be missing. When it gives something, put it in parentheses, `(fn(i32) -> i32)?`, since `fn(i32) -> i32?` is a function that gives an `i32?`:

```text
struct Button
  label: string
  on_click: fn()? = null

fn Button.click(self)
  if let f = self.on_click
    f()
```

A lambda kept in a `let` can call itself by that name, which is how a function gets a helper that uses its variables. Its result is written, unless it gives none:

```text
fn order(deps: Map[string, List[string]]) -> List[string]
  let done = List[string]()
  let seen = Set[string]()
  let visit = fn(name: string)
    if seen.add(name)
      for other in deps.get_or(name, [])
        visit(other)
      done.push(name)
  for name, _ in deps
    visit(name)
  done
```

A function value can be passed to and from JavaScript (see [Calling JavaScript](#calling-javascript-and-being-called)). A generic function is a value once its types are known: `largest[i32]`, or plain `largest` where a function type is expected, as in `apply(largest, 4, 2)` or `xs.reduce(0.0, largest)`.

Calling through a function value costs a little more than a direct call, because Indy does not know at compile time which function it will be. A lambda is still compiled to WebAssembly like any other function.

When a lambda is written straight into a call, as in `xs.map(fn(x) => x * 2)`, and the function called is small and only calls it (or passes it on), the optimizer copies that function into the caller and puts the lambda's body where it is called. No closure is made and there is no indirect call, so `map`, `filter`, `reduce`, `each`, `find`, `any`, `all`, and `count` run like a hand-written loop. A lambda kept in a variable first, as in `let f = fn(x) => x * 2`, is a value and is called through it. It all behaves the same either way; only the speed differs.

A chain of these runs as one loop when every lambda in it only computes a value: it has one value after `=>`, reads no `mut` variable, and calls only built-in and library functions. `xs.filter(fn(x) => x > 0).map(fn(x) => x * k).reduce(0, fn(a, b) => a + b)` then makes no List on the way; it tests, scales, and adds each item in turn. `map` and `filter` can start the chain, and it can end in `map`, `filter`, `reduce`, `count`, `any`, `all`, `find`, or `each`. Since such lambdas cannot change anything, the result is the same as running each step over the whole list.

An `Option` or `Result` of a number is a small struct on the heap, but often it is never made. When a small function returns one and the caller takes it apart straight away, with `match`, `if let`, `?`, or a helper such as `unwrap_or`, the optimizer copies the function into the caller and keeps the tag and the value in locals. A value that is stored, passed on, or returned from a function that is not copied is still made.

`xs.map[string](f)` gives a generic method's types by hand, for when they cannot be worked out. A lambda whose body is on its own lines gives what it returns, or the value on its last line, when the call asks for one:

```text
let words = [1, 20].map(fn(n)
  if n > 9
    return "many"
  let next = n + 1
  "\{next} is next"
)
print(words)     # [2 is next, many]
```

A `match` can be the value of a lambda, or any other argument, with its arms under it and the `)` on a line of its own:

```text
let names = codes.map(fn(c) => match c
  0 => "ok"
  1..10 => "busy"
  _ => "error \{c}"
)
```

Kept in a variable instead, such a lambda gives nothing unless it says what: `let f = fn(n: i32) -> string`.

### Recursion

A call is a real call, and a deep recursion can run out of stack, unless the call is the last thing its function does. A call in tail position, whose result is the function's result as it is, is a WebAssembly tail call: the caller's frame is gone before the callee runs. `return gcd(b, a % b)`, `if n == 0 then true else is_odd(n - 1)` as a last line, and a call through a function value in that place all run in constant stack, in every build, so two functions that call each other can do it a million times. The callee must give exactly the type the caller does.

An optimized build also turns a function that returns a call to itself into a loop that jumps back to its start. So does one whose result is `x + self(...)`, `x * self(...)`, or the same with `&`, `|`, or `^`, for `i32` and `i64`. `count(n - 1) + 1` then runs in constant stack for any `n`, though it is not a tail call.

### print and str

`print(value)` writes one line. It accepts a string, a number, a bool, an enum, a tuple, a struct, or an array, `List`, `Map` or `Set` of those. A struct prints as it is written, `Point(x: 1, y: 2)`, without its private fields, or as its `to_str` method says. `str(value)` turns the same values into a string, which is what interpolation does for you.

```text
print(3)
print(true)
print(str(3) + " points")
```

### panic and assert

`panic(message)` stops the program with a message. Use it when something has gone wrong that the program cannot recover from.

A `panic` never gives a value back, so it can stand where any value is wanted: as a branch of an `if` or a `match` that gives one, the other branches decide the type.

```text
fn side(s: Shape) -> f64
  match s
    Square(side) => side
    Dot => panic("a dot has no side")
```

`assert(condition)` stops the program when the condition is false. `assert(condition, message)` says your message instead. Asserts check what you believe is true, and catch the mistake close to where it happened.

```text
fn average(xs: f64[]) -> f64
  assert(xs.len > 0, "average of no numbers")
  ...
```

The command line prints `panic: `, the message, and where it happened:

```text
panic: list index 7 is outside 0..2 at shop.indy:12
panic: index out of range at shop.indy:20
panic: division by zero at shop.indy:31
```

The place is the line in your code, even when the stop came from inside a library method such as `xs[i]` on a `List` or `o.unwrap()`. Mistakes Wasm itself catches (an index past the end of an array, a division by zero, too much recursion) are told the same way. The lines come from a source map, kept out of the `.wasm` so it stays as small as it can be. `indy run`, `indy test`, and the playground keep the map in memory. `indy compile` and `indy build` write it next to the module, as `game.wasm.map`. See [HOST.md](HOST.md#where-an-error-happened) for using it from a page, and for browser DevTools.

`assert_eq(actual, expected)` compares two values of one type with `==` and says both when they differ: `expected 5, got 4 at tests.indy:8`. It takes any value `==` compares and `print` shows, such as `assert_eq(xs.find(k), Some((1, 2)))`.

#### Catching a panic

`catch_panic(f)` runs the function `f` and gives `Ok` with its result, or `Err` with the message if it panics. Use it to keep going after one bad input, or to keep a long-running page alive when one step goes wrong. For mistakes you expect, such as text that is not a number, a `Result` from the start is clearer; see [Errors: Option and Result](#errors-option-and-result).

```text
fn main()
  for text in ["4", "x"]
    match catch_panic(fn() => i32(text) * 2)
      Ok(n) => print(n)
      Err(why) => print("skipped: " + why)
```

This prints `8`, then `skipped: "x" is not an i32`.

It catches everything that stops a program: `panic`, a failed assert, an index out of range, `unwrap` of `None`, a division by zero, too much recursion, and an error thrown by JavaScript code that `f` calls through an `extern fn`. One exception: in a program with an [`extern async fn`](#waiting-for-javascript-extern-async-fn), what Wasm itself stops (an index past the end of an array, a division by zero, too much recursion) goes past `catch_panic` to the host. Nothing is undone when a panic is caught: what `f` changed before it panicked stays changed. `f` must give a value, on its last line if it has several.

A panic that nothing catches reaches the host as an `IndyPanic`, and the instance keeps working: the host can call it again. See [HOST.md](HOST.md#default-env).

### Tests

A `test` block is a named piece of code that checks your program. Put tests at the top level of the file, next to the code they check:

```text
fn double(n: i32) -> i32
  n * 2

test "double works"
  assert_eq(double(21), 42)
  assert_eq(double(-1), -2)
```

`indy test file.indy` runs every test, even after one fails, and prints each result:

```text
ok    double works
1 passed, 0 failed
```

A test fails when an assert fails, it panics, or it traps (for example, an index past the end). `run`, `compile`, and `build` leave tests out, so they cost nothing in the program you ship. `check` checks them too.

## Modules and shared names

A program can be split into named groups. Names in one group do not collide with the same names in another. You reach them with a dot.

### A module in the same file

```text
module math
  pub fn add(a: i32, b: i32) -> i32
    a + b

  fn hidden(n: i32) -> i32
    n + 1

fn main()
  print(math.add(2, 3))
```

`math.add` is the function `add` that belongs to `math`. `hidden` has no `pub`, so only code inside `math` can call it. `math.hidden` from `main` is an error.

`pub` applies to `fn`, `const`, `let`, `mut`, `struct`, `enum`, `interface`, and `type`. A `pub struct Point` is named `math.Point` from outside the module, including in types and constructors: `let p: math.Point = math.Point(1, 2)`.

Inside `math`, you still write `add` and `Point`. The dot is for everyone else.

A module-level `mut` is shared by every function in that module. It is not a local.

```text
module math
  pub mut ticks: i32 = 0

  pub fn bump() -> i32
    ticks += 1
    ticks
```

`main` reads and writes that as `math.ticks`. The same works at the top of the entry file, outside any module.

A variable like this can start from any value. A literal or a [const expression](#let-mut-and-const) is in place before the program starts. Anything else, such as a struct, an array, a list, a function value, `null`, or what a function returns, is worked out when the module loads, before `main` or any exported function runs, in the order the variables are written. Write the type of such a variable. With `let` in place of `mut`, nothing can set it again:

```text
struct Player
  name: string

mut current: Player? = null
mut roster: List[string] = List()
mut scale: fn(f64) -> f64 = fn(x) => x * 2.0
let limit: i32 = default_limit()
```

A starting value that reads a variable written further down sees that variable before it is set: zero for a number, `null` for a `T?` of a string, struct, array, or function value, and a trap for a string, struct, array, or function value that cannot be missing. Put a variable after the ones it reads; the compiler [warns](#warnings) where a start reads a later one directly, not where a function it calls does.

### A module in another file

`import math` reads `math.indy` sitting next to the file that imports it. The file is the module. Its `pub` items are `math.add`, `math.TEN`, and so on.

```text
import math
import particles as p

fn main()
  print(math.add(1, 2))
  p.step()
```

`import math as p` uses the name `p` instead of `math`, in this file only: the module and its types and variables are the same ones that other files import, under whatever name. A file uses the modules it imports itself, not those that another file of the program does, and what a module imports is not its own to give: import it from where it is written. A file with a `fn main` can be imported too, and its `main` is then a function like any other, which nothing calls by itself: so a file can have a `main` that tries it out. An imported file does not have `export` or `memory`. Those belong to the entry file, the one you compile. `export fn` is how JavaScript sees a function, and it is allowed only in the entry. `export` already counts as `pub`, so other modules can call that function as `hello.add` when the entry file is `hello.indy`. In the playground the entry name is `main`, so the same function is `main.add`. That is the module. The call `main()` with parentheses is still the `fn main` entry point.

In the playground there is one buffer, so use a `module` block there. `import` is for files on disk.

A module sees its own items, the ones it imports with `from`, and the library's types. A struct in the entry file named like a library type, such as `Names` or `Range`, is that file's own: in an imported module or a `module` block, `Names` is still the library's.

`from math import add, TEN` names some of a module's items, so the file uses them without the prefix: `add(TEN, 2)`. It works for types, enums, constants, and functions, and for a `module` block in the same file. `math.add` still works too. Each name must be a `pub` item of the module and must not already be a name in the importing file:

```text
module geo
  pub struct Box
    w: i32
    h: i32

  pub fn area(b: Box) -> i32
    b.w * b.h

from geo import Box, area

fn main()
  print(area(Box(2, 3)))   # 6
  print(geo.area(Box(1, 4)))   # 4
```

A long list of names goes in parentheses, over as many lines as it needs. `from geo import *` takes every `pub` item. A name the file has itself, or imports by name, comes before one from `*`. When two modules imported with `*` both have a name, using it is an error that says which two.

```text
from geo import (
  Box,
  area,
)
from colors import *
```

### Private fields

A field whose name starts with `_` belongs to its struct's module. Other modules cannot read it, set it, or give it a value when they make the struct, so give it a default, or a `pub` function that makes one:

```text
module bank
  pub struct Account
    owner: string
    _balance: i32 = 0

  pub fn Account.add(self, amount: i32)
    self._balance += amount

  pub fn Account.balance(self) -> i32
    self._balance

fn main()
  let a = bank.Account("Ann")
  a.add(5)
  print(a.balance())   # 5
```

Every other field of a `pub` struct can be read and set anywhere.

### The global namespace

`global` is one bag of names that every module can see without an import. You do not write a prefix for the common case.

```text
global mut score: i32 = 0
global const MAX: i32 = 100
global let names: List[string] = ["Ann", "Bo"]

fn main()
  score += 1
  print(score)
```

A local named `score` hides the global inside that block. `global.score` still means the shared one:

```text
fn main()
  let score = 10
  global.score += 1
  print(score)          # 10
  print(global.score)   # the shared score
```

`global fn clamp(...)` is a function in that same bag. Its body still sees the private names of the file it was written in. Two files cannot declare the same global name.

`global` is not a module you can import. A file cannot be named `global.indy`.

The `memory` lines are in the entry file too, and every module uses the same buffers.

## Choices and loops

### if

```text
if score >= 90
  print("A")
elif score >= 80
  print("B")
else
  print("keep going")
```

The condition must be a `bool`. `elif` means "else if". You can also write `else if`. `else` is optional.

A short `if` fits on one line with `then`. When both sides are values, it gives a value:

```text
let grade = if score >= 90 then "A" elif score >= 80 then "B" else "C"
let sign = if n < 0 then -1 else 1
```

An `if` that gives a value needs an `else`, and both sides must have the same type. Each side can be an indented block, whose last line is the value:

```text
let fare = if age < 12
  0
else
  let zones = count_zones(trip)
  zones * 20
```

On one line, each side can also be one simple statement:

```text
if i % 2 == 0 then continue
if done then break else total += i
```

When both sides are cheap and can't fail, such as names, literals, or arithmetic without `/` and `%`, the optimized build computes both and picks one without a branch.

### if let

Use `if let` when a value might be missing. See [Missing values](#missing-values). `if let Some(x) = value` matches one enum pattern; see [Enums](#enums).

Like `if`, `if let` fits on one line with `then`, and then it gives a value:

```text
let width = if let Rect(w, _) = shape then w else 0
let name = if let u = user then u.name else "guest"
let area = if let Rect(w, h) = s then w * h elif let Circle(r) = s then 3 * r * r else 0
```

It is a `match` with two arms: the pattern, and anything else. A bare name, as in `if let u = user`, stands for `Some(u)`, so it works on any `T?`. So does a pattern that fits only what the `T?` holds: `if let (x, y) = find_spot()` is `if let Some((x, y)) = find_spot()`. In a `match` the `Some` is written. A name for the value starts with a small letter: `if let Dot = shape` asks for the variant. The names the pattern binds hold only in the `then` side. A value needs an `else`, and both sides must have the same type. `elif` can follow with a plain condition or another `let`. On one line as a statement, each side can be one simple statement:

```text
if let n = count then total += n else misses += 1
```

After `and` comes a condition that may use the names. The block runs when the value matches and the condition holds:

```text
if let u = user and u.age >= 18
  print("\{u.name} may enter")
```

It works in `while let`, with `then`, and in the guard of a `match` arm too. More `let`s can follow, each with the names of those before it, so a value can be taken apart step by step. All must match, and an `else` runs as soon as one does not. A plain condition may come first:

```text
if let Some(job) = next and let owner = users.find(job.owner) and owner.active
  start(job, owner)

if ready and let name = names.find(key) then greet(name) else wait()
```

A line that ends in `and` or `or` goes on in the next, for a condition too long for one.

A block `if` takes `elif let` as well:

```text
if let n = cached
  use(n)
elif let Some(n) = compute()
  use(n)
else
  print("nothing")
```

### let ... else

`let` with a pattern and `else` keeps the names the pattern binds for the rest of the block, and runs the `else` when the value does not match. The `else` must leave the block: its last line returns, breaks, continues or panics, or is an `if` or `match` whose every branch does. It takes one simple statement on the same line, or a block:

```text
fn radius(s: Shape) -> f64
  let Circle(r) = s else return 0.0
  r

fn greet(names: Map[string, string], key: string)
  let name = names.find(key) else
    print("no \{key}")
    return
  print("hello \{name}")
```

As with `if let`, the `Some` of a `T?` can be left out, so `let name = names.find(key) else ...` and `let (x, y) = find_spot() else ...` work. With `mut` in place of `let`, the names can change afterwards. The line is `if let` with the rest of the block as its `then`, so it costs nothing more. A `let` whose value is an `if ... then ... else` expression is still a plain `let`: the `else` that makes a `let ... else` is one no `if` on the line takes.

### while

```text
mut n = 3
while n > 0
  print(n)
  n = n - 1
```

The body runs again as long as the condition is `true`. `break` leaves the loop. `continue` jumps to the next check of the condition. Both apply to the innermost loop.

`while let` runs as long as a value matches, like an `if let` that repeats. It takes a pattern, or a name for a value that may be `null`:

```text
while let Some(job) = queue.pop_job()
  run(job)

mut node: Node? = head
while let n = node
  print(n.value)
  node = n.next
```

### for

Three forms:

```text
for i in 0..n
  print(i)

for x in xs
  print(x)

for i, x in xs
  print(i)
  print(x)
```

`0..n` is the integers `0, 1, …, n - 1`. The end is not included, so `0..3` is `0`, `1`, `2`. The ends are of any whole number type, and so is `i`: with an `i64` in `n` it is an `i64`.

Write `..=` to include the end, and `by` to take bigger steps or count down:

```text
for i in 1..=3          # 1, 2, 3
for i in 0..10 by 3     # 0, 3, 6, 9
for i in 10..0 by -2    # 10, 8, 6, 4, 2
for i in 3..=0 by -1    # 3, 2, 1, 0
```

`by` goes right after a range written out. A range kept in a name, `for i in r`, has its step already: give it where the range is made, `let r = 0..n by 2`.

The step is any number of the loop's type other than `0`, or an `i32` for a `u32` range and an `i64` for a `u64` one. It is read once, after the start and the end, and its sign picks the direction: with a negative step the range counts down, and it is empty unless the start is above the end (or equal, with `..=`). A step of `0` is a compile error when it is a constant and a panic when it is not. A range never runs past its end, even near the largest number of its type.

`for x in xs` walks an array, a `List`, a slice, a string, a `Map` or a `Set` from the first value to the last, and [your own types](#your-own-types-in---and-for) too. `for i, x in xs` also gives you the index, starting at `0`. So does `for i, x in 10..20 by 2`, for numbers that fit an `i32`. The collection expression is evaluated once before the loop starts.

When the values are tuples, name their parts in parentheses, as `let (a, b) = ...` does:

```text
for (name, age) in names.zip(ages)
  print("\{name} is \{age}")

for i, (x, y) in points
  print("\{i}: \{x + y}")
```

A range of `i32` is also a value where it stands alone: in parentheses, after `=`, `=>` or `return`, as an argument, in `\{ }`, or as the last line of a function. It is a `Range`, and `for x in r` walks it without making a list:

```text
let r = 1..=10 by 3
print(r.to_list())            # [1, 4, 7, 10]
print((0..100).sum())         # 4950
print((0..10).contains(10))   # false
```

| Range | What it gives |
|---|---|
| `r.len` | how many numbers it has |
| `r.get(i)`, `r[i]` | the number at `i`; past the end stops the program |
| `r.contains(x)` | whether `x` is one of its numbers |
| `r.to_list()` | a `List[i32]` of its numbers; the other methods of `List` that leave it as it is, such as `zip`, make one by themselves |
| `r.map(f)`, `r.filter(keep)`, `r.sum()`, `r.each(f)` | as on a `List`: `(0..n).map(fn(_) => [0].repeat(n))` is a square of zeros |
| `r.any(test)`, `r.all(test)`, `r.count(test)`, `r.find(test)`, `r.reduce(start, f)` | as on a `List` |
| `r.take_while(test)` | the numbers before the first that fails `test`, as a range |
| `r.rev()` | the same numbers, last first |

A step of `0` stops the program when the range is made, and so does a range of more than 2,147,483,647 numbers.

The loop sets its variables each time round, so the body can read them but not assign them. To skip ahead, count with `while`, or copy the counter: `mut j = i`.

`break` and `continue` work in `for` the same way as in `while`.

They leave or restart the innermost loop. To leave an outer loop from inside another, name it with a word and a colon, and give the name after `break` or `continue`:

```text
rows: for r in 0..grid.len
  for c in 0..grid[r].len
    if grid[r][c] == want
      found = (r, c)
      break rows
```

`continue rows` would go on with the next `r`. A name is any word that the loops around it do not already use; a name that no loop around the `break` has is a compile error.

A lambda's body is a function of its own, so `break` and `continue` inside it cannot reach a loop outside it, even when the compiler copies the lambda into the call. Return from the lambda instead, or write the loop with `for`.

### match

`match` compares a value against arms, from top to bottom. The first arm that fits runs. An arm with `=>` holds one expression or one statement (such as `count += 1` or `return x`) on the same line. An arm without it holds an indented block.

```text
fn size(n: i32) -> string
  match n
    0 => "zero"
    1, 2, 3 => "small"
    4..10 => "medium"
    _ => "large"

fn react(cmd: string)
  match cmd
    "stop" => print("stopping")
    "go", "run"
      print("going")
      steps += 1
    _ => print("unknown command")
```

You can match an integer, a `bool`, a `string`, an enum (see [Enums](#enums)), a struct, a tuple, or a list or array. Patterns:

| Pattern | Matches |
|---|---|
| `0`, `-1`, `0xff` | that number |
| `4..10`, `1..=9` | a range: `..` leaves out the end, `..=` includes it |
| `..0`, `10..` | all numbers below `0`, and `10` or more |
| `true`, `false` | that `bool` |
| `"stop"` | that string |
| `a, b, c` | any of them |
| `_` | anything |
| `n` | anything, and names the value `n` in that arm |
| `(0, _)`, `(x, 0)`, `((a, b), c)` | a tuple whose values each fit their pattern |
| `Point(0, y)` | a struct whose fields, in their order, each fit their pattern |
| `[]`, `[a, 0]`, `[first, ..rest]` | a list or array of that length whose values each fit; `..` stands for any number of values |

Several patterns in one arm can name values, when each names the same ones with the same types. The first pattern that fits gives them:

```text
enum Shape
  Circle(center: Point, r: f64)
  Square(side: f64, center: Point)
  Empty

fn center(s: Shape) -> Point?
  match s
    Circle(p, _), Square(_, p) => p
    Empty => null
```

An arm can add a condition with `if`: `n if n < 0 => "negative"`. The arm only matches when its pattern fits and the condition is `true`.

A const's name stands for its value, also as an end of a range. It must start with a capital letter or name its module, as in `keys.UP`, since any other name takes the value and names it:

```text
const SPACE = ' ', LOW = 'a', HIGH = 'z'

fn kind(c: i32) -> string
  match c
    SPACE => "space"
    LOW..=HIGH => "letter"
    other => "code \{other}"
```

A tuple pattern holds one pattern per value, and can hold any pattern: a number, a range, a name, `_`, a variant, another tuple. Matching a tuple made on the spot tests two values at once:

```text
fn fizz(n: i32) -> string
  match (n % 3, n % 5)
    (0, 0) => "FizzBuzz"
    (0, _) => "Fizz"
    (_, 0) => "Buzz"
    _ => "\{n}"
```

`Some((x, y))` takes a tuple out of an Option, and `(name, Circle(r))` looks inside an enum in a tuple.

A struct pattern works the same way, with a pattern for each field, also inside another pattern and in `if let` and `while let`:

```indy
struct Point
  x, y: i32

struct Line
  from, to: Point

fn describe(l: Line) -> string
  match l
    Line(Point(a, _), Point(b, _)) if a == b => "vertical"
    Line(Point(_, 0), _) => "from the ground"
    Line(from, _) => "from \{from.y} up"

fn main()
  print(describe(Line(Point(1, 2), Point(1, 9))))  # vertical
  if let Point(x, _) = [Point(3, 4)].to_list().try_pop()
    print(x)                                       # 3
```

A list pattern holds one pattern per value, for a `List` or an array. `..` once in it stands for the values left over, none included, and `..rest` names them as a new list:

```text
fn run(line: string) -> string
  match line.split(" ")
    ["add", a, b] => "\{a} and \{b}"
    ["say", ..words] => words.join(" ")
    [name, .., "now"] => "\{name}, at once"
    _ => "what?"
```

`..rest` copies the values it names, so to walk a long list use a `for` loop, not a function that calls itself with `rest`. Taking a list apart outside a `match` needs an `else`, for lists of another length: `let [x, y] = parts else return`.

When every arm uses `=>`, the match gives a value. It can be a function's last line, or the right side of a `let`. An arm can hold an indented block there too: its last line is then the value.

```text
let label = match key
  "w", "up" => 0
  "s", "down" => 1
  _ => -1

let price = match item
  Book(pages)
    let paper = pages * 2
    paper + 500
  Gift => 0
```

A match that gives a value must cover every case, so it needs a `_` arm, or ranges that take every number (`..0`, `0` and `1..`), or both `true` and `false` for a `bool`, or every variant of an enum; for a tuple, every combination of its values' cases; for a list, every length, as `[]` and `[first, ..rest]` do. A match used as a statement may skip cases; then nothing happens when no arm fits. On an enum the compiler [warns](#warnings) of the variants it skips, so that one added later is not forgotten: end with `_ => pass` to say the rest need nothing.

An arm can leave instead of giving a value, with `return`, `break`, `continue` or `panic(...)`. So can a branch of an `if` that gives a value, and the right side of `??`:

```text
let size = match shape
  Circle(r) => r * 2
  Rect(w, h) => max(w, h)
  Dot => return 0
let user = users.find(id) ?? return Err("no user \{id}")
let n = row.parse_i32() ?? continue
```

`pass` does nothing. It fills a place that needs a statement, such as an arm or a function still to be written. Arms do not fall through.

A match with three or more arms on an enum, or on `i32` numbers that lie close together, jumps straight to its arm (one Wasm `br_table`) instead of testing the arms in turn, so sixty arms cost about what three do. It does so when no arm has an `if` condition and each arm's patterns are variants that only name their values (`Rect(w, h)`, not `Some(Circle(r))`) or numbers and short ranges; a last `_` or name arm is fine. Any other match tests its arms from the top.

## Operators

### Arithmetic

`+ - * / %`, `**` for a power, and a leading `-` for negation.

```text
print(1 + 2 * 3)    # 7
print((1 + 2) * 3)  # 9
print(0 - 4)        # -4
print(2 ** 10)      # 1024
print(2.0 ** 0.5)   # 1.4142135623730951
```

`a ** n` on an integer is `a.pow(n)`: the power is an `i32`, the result wraps on overflow as `*` does, and a negative power panics. On a float it is `pow(a, b)`, with both sides the same float type. `**` binds tighter than a leading `-` and groups to the right, as in Python: `-2 ** 2` is `-4` and `2 ** 3 ** 2` is `2 ** 9`.

On `i32` and `i64`, `/` divides and drops the fractional part toward zero (`7 / 2` is `3`, `-7 / 2` is `-3`). `%` is the remainder of that division (`7 % 2` is `1`), with the sign of the left side (`-7 % 2` is `-1`); `mod(-7, 2)` is `1`.

On `f64` and `f32`, `/` is ordinary division. `%` is the remainder of a division that drops the fractional part, as in C's `fmod`: `7.5 % 2.0` is `1.5`, `-7.5 % 2.0` is `-1.5`, and `x % 0.0` is `NaN`. The result is exact. Wasm has no float remainder, so `%` calls the host's, which is slower than the other operators.

Rounding toward zero costs a few extra instructions when the left side might be negative. In an optimized build, the compiler drops them when it can see the value is never negative. Examples are a `for` counter that starts at zero or above, an array's `.len`, and a `let` bound to one of those. Then `i % 8` becomes a bit mask and `i / 4` a shift.

The two sides of `+ - * / %` must be the same numeric type. `"ab" + "c"` is the exception: `+` joins strings, and if one side is a string the other side is turned into text (`"n=" + 3` is `"n=3"`).

### Comparisons

`==` equal, `!=` not equal, `<` `>` `<=` `>=` ordered.

Everything compares by what it holds: strings by their text, arrays, `List`s, `Map`s and `Set`s by their elements, structs and enums by their values, or by their [`eq`](#interfaces) when they have one. Function values and JavaScript values (`Extern`) have nothing to look into, and are equal when they are the same one.

```indy
fn main()
  let a = [1, 2]
  let b = [1, 2]
  print(a == b)        # true
  print(same(a, b))    # false
  print(same(a, a))    # true
```

`same(a, b)` asks whether two names hold one array, struct or function value, so that a change through one shows in the other. Use it for structs that point back at each other, such as a tree whose nodes know their parent: comparing two of those with `==` would go round until the stack runs out.

`NaN` equals nothing, itself included, as everywhere with floats. As a `Map` key or in a `Set` it is one key.

The result is a `bool`. Compare values of the same type. Two `bool`s have only `==` and `!=`. A `T?` also compares with a `T` and with `null`. A `List` or an array needs the same values in the same order, a `Map` or `Set` the same ones in any order. `<` puts strings in dictionary order and tuples in order of their first values, then the next; a struct needs a [`cmp`](#interfaces) method for it.

### and, or, not

`and`, `or`, and `not` combine bools.

```text
if score >= 0 and score <= 100
  print("in range")

if not ready
  print("wait")
```

`and` skips its right operand when the left is false. `or` skips its right operand when the left is true. So `n != null and n.value > 3` is safe.

### in

`x in [a, b, lo..=hi]` is `true` when `x` equals one of the values or falls in one of the ranges, tried left to right. `x not in [...]` is the opposite. Nothing is built: it is the comparisons written out, and `x` is worked out once.

```text
if c in ['a'..='z', 'A'..='Z', '_']
  print("starts a name")
if kind not in [Kind.Space, Kind.Comment]
  tokens.push(kind)
```

Any other right side is asked: `x in xs` is `xs.contains(x)` for a `List`, an array or a string (`"ell" in "hello"`), and `xs.has(x)` for a `Map` (its keys) or a `Set`. A string can be asked for one character too, and with a literal that is the comparisons again: `c in " \t\n"`. A range written alone, `i in 0..n`, tests its bounds; with `by` it asks the range.

In an optimized build, a test of one name against two constants, such as `c >= 'a' and c <= 'z'`, is a single unsigned comparison, and comparisons of names join without branches, so a character class like the one above has no jumps.

### Grouping

Parentheses force the order: `(a + b) * c` adds first. They also wrap a call or a constructor when you need the whole value before a field access: `(leaf ?? a).value`.

Brackets, operators in a row, calls and fields in a chain, and indented blocks can nest 256 deep. Past that the compiler stops with an error at the spot, asking you to split the expression with `let` or a function.

### What happens first

From tightest (happens first) to loosest:

| Level | Operators |
|---|---|
| 1 | calls, indexing, fields |
| 2 | `**`, which groups to the right |
| 3 | unary `-` `~` |
| 4 | `* / %` |
| 5 | `+ -` |
| 6 | `<< >>` |
| 7 | `&` |
| 8 | `^` |
| 9 | `\|` |
| 10 | `??` |
| 11 | `== != < > <= >=`, `in`, `not in`, `is`, `is not` |
| 12 | `not` |
| 13 | `and` |
| 14 | `or` |

So `1 & 1 == 1` means `(1 & 1) == 1`, `2 << 1 + 1` means `2 << (1 + 1)`, `n < best ?? 0` means `n < (best ?? 0)`, and `not a == b` means `not (a == b)`, as in Python. Comparisons do not chain: write `a < b and b < c`. When you are unsure, add parentheses.

### Bits

These operators are for `i32`, `i64`, `u32` and `u64`. They work on the bits of the number, not on bools. `and` / `or` stay the boolean operators. The bitwise ones are symbols.

| Operator | Meaning |
|---|---|
| `~x` | Flip every bit |
| `a & b` | Bits set in both |
| `a \| b` | Bits set in either |
| `a ^ b` | Bits set in one but not both |
| `a << n` | Shift bits left, filling with zeros |
| `a >> n` | Shift bits right, keeping the sign |
| `a >>> n` | Shift bits right, filling with zeros |

`>>` is an arithmetic shift: the sign bit fills the left side, so `-8 >> 1` is `-4`. The shift count uses the low bits of `n` (5 bits for `i32`, 6 bits for `i64`), which is how WebAssembly defines shifts. `1 << 32` on an `i32` is `1 << 0`, which is `1`.

The count is an `i32` or `u32`, whatever is shifted: with `n` an `i32`, `a << n` and `rotl(a, n)` work on an `i64` `a` too. The result has the type of the left side.

`>>>` is a logical shift: `-16 >>> 28` is `15`. On a `u32` or `u64`, `>>` already fills with zeros, so the two are the same.

### Integer builtins

These calls are single WebAssembly instructions or short sequences of them, for every integer type. The result has the type of the arguments. Each bit operation has a descriptive name and a short one. The short ones match how specifications such as SHA-2 write them.

| Call | Short name | Result |
|---|---|---|
| `rotate_left(x, n)` | `rotl` | `x` rotated left by `n` bits |
| `rotate_right(x, n)` | `rotr` | `x` rotated right by `n` bits |
| `leading_zeros(x)` | `clz` | count of zero bits above the highest set bit |
| `trailing_zeros(x)` | `ctz` | count of zero bits below the lowest set bit |
| `count_ones(x)` | `popcnt` | count of set bits |
| `swap_bytes(x)` | `bswap` | bytes in reverse order, for big-endian data |

You don't have to use the rotate builtins. An optimized build recognizes a rotate written with shifts, such as `(x << 7) | (x >> 25)` on a `u32` or `(x << n) | (x >>> (32 - n))` on an `i32`, and emits one rotate instruction.

Two more rewrites save an instruction each, so the plain form costs nothing. `(a & b) ^ (a & c)` reads `a` once, as `a & (b ^ c)`, and so do the same shape with `|`, and `(a | b) & (a | c)`; SHA-2's majority function `(a & b) ^ (a & c) ^ (b & c)` is one of these. A table or view index cut from a word, such as `te[(x >> 16) & 255]` with 4-byte entries, takes the entry size into the shift and the mask, `(x >> 14) & 1020`, instead of shifting the index again.

`select(c, a, b)` is `a` when `c` is true and `b` otherwise. It is the same choice as an `if` that gives a value, but it evaluates both `a` and `b` and then picks one, without a branch. That is faster in a tight loop when the condition is unpredictable. Use `if` when one side is expensive or has an effect.

`min(a, b)`, `max(a, b)`, and `abs(x)` work on every number type, `f64` and `f32` included. They compare `u32` and `u64` as unsigned. `abs` of the smallest `i32` is itself, because its positive value does not fit. `clamp(x, low, high)` keeps `x` between two values: it is `min(max(x, low), high)`. `mod(a, b)` is what is left of `a` with the sign of `b`, where `%` keeps the sign of `a`: `mod(-1, 5)` is `4`, so `xs[mod(i, xs.len)]` goes round at both ends. `min`, `max` and `clamp` also take any other type that `<` compares, such as strings, tuples, and a struct with a `cmp`: `max("pear", "apple")` is `"pear"`.

`sqrt(x)`, `floor(x)`, `ceil(x)`, `trunc(x)`, and `round(x)` take an `f64` or an `f32` and give the same type, and each is one WebAssembly instruction. `trunc` drops the fraction, so `trunc(-1.7)` is `-1.0`. `round` goes to the nearest whole number, and a half goes to the even one: `round(2.5)` is `2.0` and `round(3.5)` is `4.0`. The rest of the usual math has no instruction, so each calls JavaScript's `Math`. They need no declaration and take an `f64` or an `f32` too; an `f32` is worked out as an `f64` and rounded back:

| Function | Gives |
|---|---|
| `sin(x)`, `cos(x)`, `tan(x)`, `asin(x)`, `acos(x)`, `atan(x)` | trigonometry, in radians |
| `sinh(x)`, `cosh(x)`, `tanh(x)`, `asinh(x)`, `acosh(x)`, `atanh(x)` | the hyperbolic ones |
| `exp(x)`, `expm1(x)`, `log(x)`, `log1p(x)`, `log2(x)`, `log10(x)`, `cbrt(x)` | powers and logarithms: `expm1(x)` is `exp(x) - 1` and `log1p(x)` is `log(1 + x)`, exact for a small `x` |
| `pow(x, y)`, `atan2(y, x)`, `hypot(x, y)` | `x` to the power `y`, the angle of the point `(x, y)`, and its distance from `(0, 0)` |
| `random()` | an `f64` from `0` up to but not including `1` |

`PI` is `3.141592653589793`: `sin(PI / 2.0)` is `1.0`.

A function, `extern fn` or const of the same name in your program takes the place of one of these.

`n.pow(e)` raises an integer to a whole power: `two.pow(10)` is `1024`. It works on `i32`, `i64`, `u32` and `u64`, takes an `i32` exponent, and wraps on overflow as `*` does. A negative exponent panics. For floats, use `pow(x, y)`. `n ** e` is the same as `n.pow(e)`, and `x ** y` the same as `pow(x, y)`.

To read an `i32` or `i64` as unsigned for one operation, convert it: `u32(x) / u32(y)`, `u32(a) < u32(b)`. When a value is always unsigned, declare it `u32` or `u64` and use the ordinary operators.

### Updating a value

These are statements. They require a `mut` name, an array slot, a struct field, or a memory-view slot. The place on the left is computed once, then read, combined, and written back.

```text
mut x = 10
x += 2          # x = x + 2
x -= 1
x *= 3
x /= 3
x %= 5

mut bits = 1
bits <<= 2
bits >>>= 1
bits |= 1
bits &= 7
bits ^= 1

x++             # add 1
++x             # same thing
x--             # subtract 1
```

`+= -= *= /= %= **=` follow the same type rules as `+ - * / % **`. `n ??= 30` gives `n` the value 30 if it was missing (see [Missing values](#missing-values)). `&= |= ^= <<= >>= >>>=` are integers only. `s += "!"` appends text when `s` is a string, and `s += 3` or `s += p` the text of any other value. `xs += ys` on a `List` makes a new one, as `xs = xs + ys` does; `xs.extend(ys)` adds to the one there is.

`++` and `--` are statements, not expressions. `x++` and `++x` both mean "add one". You cannot write `print(x++)`. Write `x++` on its own line, then `print(x)`.

`=` itself is also a statement, not an expression. You cannot write `if x = 1`. Write `x = 1` and then `if x == 1`.

## Text

```text
let name = "Indy"
print("hello, " + name)
print("n=\{n}")
```

A string is written in double quotes. Inside a string:

| Sequence | Result |
|---|---|
| `\n` | new line |
| `\t` | tab |
| `\r` | carriage return |
| `\0` | the character with code 0 |
| `\"`, `\'` | a quote character |
| `\\` | a backslash |
| `\u{1F600}` | the character with that code point, in hex: 😀 |
| `\{expr}` | the value of `expr`, turned into text |

Any other letter after a backslash is an error.

Text of several lines starts on the line after a `"""` and ends on the line before another. The spaces before the closing quotes are how much of the indentation is not part of the text, so the text can be indented with the code around it. The line end before them is not part of it either. Quotes need no backslash there; the other sequences mean the same.

```text
fn page(title: string) -> string
  """
    <h1 class="big">\{title}</h1>
      <p>indented by two</p>
    """
```

`+` joins strings. If either side is a string, the other becomes text as `print` shows it: `"n=" + 3`, `"at " + p`.

An interpolation can end in a format after a colon: `\{x:spec}`. The spec is, in order and each optional: an alignment `<` (left), `>` (right) or `^` (centre); `0` to pad with zeros after any sign; a width; `.digits` for a fixed number of digits after the point; and `x`, `X`, `b` or `o` to show an integer in base 16, 2 or 8.

```text
print("\{3.14159:.2}")    # 3.14
print("[\{42:5}]")        # [   42]   numbers go right, text goes left
print("[\{"ab":^6}]")     # [  ab  ]
print("\{-42:06}")        # -00042
print("\{255:x} \{255:04X} \{5:b}")   # ff 00FF 101
print("\{-255:x} \{-5:05b}")          # -ff -0101
```

Text longer than the width is left as it is. `.digits` takes any number; a base takes only an integer. A negative number keeps its sign in any base, as JavaScript's `toString(16)` does; to see the bits of an `i32`, convert it first: `\{u32(-1):x}` is `ffffffff`.

### Characters

`'a'` is the number of one character, an `i32` (`'a'` is `97`). It takes the same escapes as a string, so `'\u{1F600}'` is `128512`. Use it to compare and compute with characters:

```text
if c >= 'a' and c <= 'z'
  out += chr(c - 'a' + 'A')
```

`chr(n)` is the one-character string for a number.

A character's number has methods that sort it: `c.is_digit()`, `c.is_alpha()` (a letter), `c.is_alnum()` (either), `c.is_upper()`, `c.is_lower()`, and `c.is_space()` (a space, tab, or line break). They cover ASCII, so `'é'.is_alpha()` is `false`.

### Working with text

| Expression | Result |
|---|---|
| `s.len` | number of UTF-16 units (letters, for most text) |
| `s[i]` | the unit at `i`, an `i32`. Past the end stops the program. |
| `s.at(i)` | the unit at `i`, or `-1` past either end: for looking ahead, `s.at(i + 1) == '='` |
| `s[a..b]` | the text from `a` up to but not including `b`. `s[a..=b]` includes `b`, `s[a..]` goes to the end and `s[..b]` starts at `0`. |
| `for c in s` | each unit in turn, as an `i32`. An emoji is two units, so `c == '😀'` is never true, and gives a warning; loop over `s.chars()` for whole characters. |
| `s.find(part)` | first index of `part`, or `-1` |
| `s.find_from(part, i)` | first index at or after `i`, or `-1` |
| `s.find_last(part)` | last index, or `-1` |
| `s.contains(part)` | `true` if `part` appears |
| `s.starts_with(part)`, `s.ends_with(part)` | `true` or `false` |
| `s.upper()`, `s.lower()` | the text in upper or lower case |
| `s.trim()`, `s.trim_start()`, `s.trim_end()` | without spaces and line breaks at the ends |
| `s.replace(old, new)` | every `old` replaced with `new` |
| `s.repeat(n)` | `n` copies joined |
| `s.split(sep)` | a `string[]` of the pieces between each `sep`. `""` splits into characters. |
| `s.lines()` | the lines, without `\n` or `\r\n` |
| `parts.join(sep)` | a `string[]` joined with `sep` between |
| `s.count(part)` | how many times `part` appears, without overlaps: `"aaaa".count("aa")` is `2` |
| `s.strip_prefix(part)`, `s.strip_suffix(part)` | `s` without `part` at the start or end, or `s` as it is when `part` is not there |
| `s.pad_start(width, fill)`, `s.pad_end(width, fill)` | `s` made `width` long with copies of `fill` before or after it. `fill` is `" "` when left out. |
| `s.reverse()` | the characters in reverse order; an emoji stays whole |
| `s.split_once(sep)` | `Some((before, after))` around the first `sep`, or `None` when `sep` is not there |
| `s.chars()` | a `List[i32]` of the number of each character: an emoji is one number, not two units |
| `s.utf8()` | a `List[i32]` of the text's UTF-8 bytes. A lone half of a UTF-16 pair becomes U+FFFD. |
| `s.utf8_len()` | how many bytes `s.utf8()` gives, without making the list |
| `a < b`, `a <= b`, ... | dictionary order by unit |

```text
for row in "x 1\ny 2".lines()
  let cells = row.split(" ")
  print(cells[0] + " = " + str(i32(cells[1]) * 10))

match "name: Ada".split_once(": ")
  Some((key, value)) => print("\{key} is \{value}")
  None => print("no colon")
```

A string cannot be changed in place. Every method gives a new string.

### Reading numbers from text

The number conversions also read text. `i32("42")` is `42`. Spaces at the ends, a sign, `_` between digits, and `0x`, `0b`, `0o` prefixes are allowed. When the text is not a number, or the number does not fit, the program stops with a message:

```text
panic: "12x" is not an i32
```

Give a second value to get that value instead: `i32(text, -1)` is `-1` for bad text. This works for `i32`, `u32`, `i64`, and `f64`. `f64` also reads `2.5`, `1e3`, and `Infinity`.

To handle bad text yourself, use `s.parse_i32()`, `s.parse_u32()`, `s.parse_i64()`, or `s.parse_f64()`. Each gives a `Result`: `Ok(42)`, or `Err` with the message above. See [Errors: Option and Result](#errors-option-and-result).

## Arrays

An array holds a fixed number of values. The first index is `0` and the last is `xs.len - 1`. Reading or writing outside them stops the program.

```text
let xs = [3, 1, 4]       # i32[], length 3
print(xs[0])             # 3
print(xs.len)            # 3

mut zeros = i32[4]       # length 4, each slot 0
zeros[0] = 10

for x in xs
  print(x)
```

`[1, 2, 3]` takes its element type from the values unless an array type is expected. For example, `let values: i64[] = [1, 2]` uses `i64` elements, and `let values: i32[] = []` creates an empty array. `i32[n]` builds an array of `n` default numbers (zeros). `f64[n]` is the float version. Array lengths and indices are `i32` values.

Array slots can be assigned when the array lives in a `mut` or `let` binding. The binding's `let` stops you from replacing the array itself; it does not freeze the slots. `let xs = [1, 2]` then `xs[0] = 9` is allowed. `xs = [0, 0]` is not.

`xs[a..b]` is a new array with a copy of the values from `a` up to but not including `b`; `xs[a..=b]` includes it, `xs[a..]` goes to the end and `xs[..b]` starts at `0`. `xs.copy()` copies all of it. Changing the copy leaves `xs` alone. `xs.fill(7)` makes every value `7`. A range outside `0..xs.len` stops the program with a message. `print(xs)` shows `[3, 1, 4]`.

An array cannot grow: its length is chosen when it is created. For a list that grows, use a [List](#lists-and-maps). For a buffer whose size changes in bytes, use [memory](#memory).

## Lists and maps

`List[T]` is a list that grows as you add to it. `Map[K, V]` looks values up by key. Both come with Indy; there is nothing to import.

```text
let names: List[string] = ["Ada", "Grace"]
names.push("Linus")
print(names[0])          # Ada
names[1] = "Barbara"
print(names.len)         # 3
print(names)             # [Ada, Barbara, Linus]

for name in names
  print(name)

let ages = Map[string, i32]()
ages["Ada"] = 36
ages["Linus"] = 21
ages["Ada"] += 1
print(ages["Ada"])       # 37
print(ages)              # {Ada: 37, Linus: 21}
```

A list of pairs where a `Map` is expected makes one, and `..` puts another map's pairs in it, as a list or a `Set` does with its values:

```text
let prices: Map[string, i32] = [("tea", 3), ("milk", 2)]
let sale: Map[string, i32] = [..prices, ("tea", 1)]
```

`List[i32]()` makes an empty list; `List`, `Map` and `Set` take no values in their parentheses. `..xs` puts all the values of a list, an array, a `Set`, a range or a struct of yours that `for` walks, or the pairs of a `Map`, in a new list: `[first, ..rest]`, `[..a, 0, ..b]`. `[1, 2, 3]` makes a list wherever a `List` is expected, so `let xs: List[i32] = [1, 2, 3]` and `total([1, 2])` with `fn total(xs: List[i32])` both work. An array has the methods of `List` that keep its length, without becoming one: `[3, 1, 2].map(f)`, `arr.sum()`, `arr.sort()`, `arr.contains(x)`. `map`, `filter`, and others that give new values give a `List`. An array already made becomes a list with `arr.to_list()`, which copies its values, so changing one does not change the other. `xs[i]` and `xs[i] = v` check `i` against `xs.len` and stop the program with a message when it is outside, as an array does.

| List | What it does |
|---|---|
| `xs.len` | the number of values. It changes as you add and remove; you cannot set it. |
| `xs.push(v)` | adds `v` at the end |
| `xs.pop()` | removes the last value and returns it. The list must have one. |
| `xs.try_pop()` | the same as a `T?`, which is `None` when the list is empty: `while let x = todo.try_pop()` |
| `xs[i]`, `xs.get(i)` | the value at `i` |
| `xs[i] = v`, `xs.set(i, v)` | replaces the value at `i` |
| `xs.first()`, `xs.last()` | the first or last value |
| `xs.get_or(i, fallback)` | the value at `i`, or `fallback` where the list has none, as before its start |
| `xs.insert(i, v)` | puts `v` at `i`, moving later values up. `i` can be `xs.len`. |
| `xs.remove(i)` | takes out the value at `i` and returns it, moving later values down |
| `xs.index_of(v)` | where `v` first is, or `-1` |
| `xs.contains(v)` | whether `v` is in the list |
| `xs == ys` | whether both hold equal values in the same order |
| `xs.sort()` | sorts from smallest to largest with `<`. Equal values keep their order. |
| `xs.reverse()` | reverses the order |
| `xs.clear()` | removes every value |
| `xs.truncate(n)` | keeps the first `n` values and drops the rest |
| `xs.to_array()` | a `T[]` with the values |
| `xs[a..b]`, `xs.slice(a, b)` | a new `List` of the values from `a` up to but not including `b`. `xs[a..]` goes to the end and `xs[..b]` starts at `0`. Stops the program if the range is outside `0..xs.len`. |
| `xs.to_set()` | a `Set` of the values |
| `xs.sort_by(less)` | sorts so that `less(a, b)` is true when `a` goes before `b`. Equal values keep their order. |
| `xs.each(f)` | calls `f` with each value |
| `xs.map(f)` | a new `List` of `f(x)` for each value |
| `xs.filter(keep)` | a new `List` of the values where `keep(x)` is true |
| `xs.reduce(start, f)` | `f(f(start, xs[0]), xs[1])`, and so on through the list |
| `xs.find(test)` | `Some(x)` for the first value where `test(x)` is true, or `None` |
| `xs.find_index(test)` | the index of the first value where `test(x)` is true, or `-1` |
| `xs.any(test)`, `xs.all(test)` | whether `test(x)` is true for some value, or for every value |
| `xs.count(test)` | how many values pass `test` |
| `xs.filter_map(f)` | a new `List` of the values `f(x)` gives, without the missing ones: `words.filter_map(fn(w) => w.parse_i32().ok())` |
| `xs.flat_map(f)` | a new `List` of the values of each list `f(x)` gives, one after another |
| `xs.sum()` | the values added up; `0` for an empty list |
| `xs.min()`, `xs.max()` | the smallest or largest value, by `<`. Stops the program on an empty list. |
| `xs.min_by_key(key)`, `xs.max_by_key(key)` | the first value whose `key(x)` is smallest or largest |
| `xs.sort_by_key(key)` | sorts by `key(x)`, smallest first, working out each key once. Equal keys keep their order. |
| `xs.sorted()`, `xs.sorted_by(less)`, `xs.sorted_by_key(key)`, `xs.reversed()` | a new `List` in that order; `xs` stays as it is |
| `xs + ys`, `xs.concat(ys)` | a new `List` of the values of `xs`, then those of `ys` |
| `xs.extend(ys)` | adds the values of `ys` at the end of `xs` |
| `xs.copy()` | a new `List` of the same values; `let ys = xs` is the same list under two names |
| `xs.take(n)`, `xs.skip(n)` | a new `List` of the first `n` values, or of all but the first `n` |
| `xs.take_while(test)`, `xs.skip_while(test)` | a new `List` of the values before the first that fails `test`, or of those from it on |
| `xs.chunks(n)` | a `List` of the values `n` at a time, with those left over in the last: `[1, 2, 3].chunks(2)` is `[[1, 2], [3]]` |
| `xs.windows(n)` | a `List` of each `n` values side by side: `[1, 2, 3].windows(2)` is `[[1, 2], [2, 3]]` |
| `xs.partition(test)` | two lists, of the values that pass `test` and of those that do not: `let (even, odd) = xs.partition(fn(x) => x % 2 == 0)` |
| `xs.repeat(n)` | a new `List` of the values `n` times over: `[0].to_list().repeat(8)` |
| `xs.swap(i, j)` | swaps the values at `i` and `j` |
| `xs.fill(value)` | makes every value `value` |
| `xs.retain(keep)` | removes the values `keep` says no to: `xs.retain(fn(x) => x > 0)` |
| `xs.dedup()` | removes each value equal to the one before it, so a sorted list keeps one of each |
| `xs.binary_search(v)` | in a list sorted with `<`, an index where `v` is, or `-1` |
| `xs.join(sep)` | each value as text, with `sep` between: `[1, 2].to_list().join(", ")` is `"1, 2"` |
| `xs.zip(ys)` | a new `List` of pairs `(xs[i], ys[i])`, as long as the shorter list |
| `xs.enumerate()` | a new `List` of pairs `(i, xs[i])` |
| `xs.to_map(f)` | a `Map` of the `(key, value)` that `f` gives for each value: `users.to_map(fn(u) => (u.id, u))`. `pairs.to_map()` takes pairs as they are |
| `xs.group_by(f)` | a `Map` from each key `f` gives to the `List` of the values with that key: `words.group_by(fn(w) => w.len)` |

`for x in xs` visits each value; `for i, x in xs` also gives the index. The loop checks `xs.len` each time round, so values pushed inside the loop are visited too.

A `Map` remembers the order keys were first set in. Printing it, `m.keys()`, and `m.values()` follow that order. Setting a key that is already there changes its value and keeps its place.

| Map | What it does |
|---|---|
| `m.len` | the number of keys |
| `m[k] = v`, `m.set(k, v)` | sets the value for `k` |
| `m[k]`, `m.get(k)` | the value for `k`. Stops the program if `k` is not there. |
| `m.get_or(k, fallback)` | the value for `k`, or `fallback` |
| `m.find(k)` | `Some(value)` for `k`, or `None` |
| `m.has(k)` | whether `k` is there |
| `m == other` | whether both have the same keys, each with an equal value |
| `m.remove(k)` | takes `k` out; `false` if it was not there |
| `m.keys()`, `m.values()` | a `List` of the keys or the values |
| `m.entries()` | a `List` of pairs `(key, value)` |
| `m.any(test)`, `m.all(test)`, `m.count(test)` | whether `test(k, v)` is true for any or every key and its value, and for how many |
| `m.clear()` | removes every key |
| `m.copy()` | a new `Map` with the same keys and values |
| `m.get_or_add(k, value)` | the value for `k`; when `k` is not there, `value`, which is then there: `groups.get_or_add(key, []).push(x)` |
| `m.update(k, start, f)` | sets the value for `k` to `f` of the value there, or of `start` when `k` is not there, and gives the new value: `counts.update(word, 0, fn(n) => n + 1)` |

`for k in m` visits each key, and `for k, v in m` each key with its value, in the same order (`for k, (a, b) in m` when the values are pairs, and `for (a, b), v in m` when the keys are). Changing values inside the loop is fine; adding or removing keys there can make the loop skip or repeat a key.

```text
for name, age in ages
  print("\{name} is \{age}")
```

`m[k] += 1` reads and writes the value once each, and works out `m` and `k` only once. A key can be a number, `bool`, `string`, or a struct, enum, tuple or `T?` made of those: `m[Point(3, 4)]` finds what was set for another `Point(3, 4)`, as `==` finds them equal. Do not change a struct while it is a key, or the `Map` no longer finds it. A type with arrays, `List`s, `Map`s or `Set`s in it is no key by itself.

A type can also say what makes it the same key, with `hash(self) -> i32` and `eq(self, other: Self) -> bool` methods (see [Interfaces](#interfaces)). Two keys that are `eq` must have the same `hash`, so a type with its own `eq` needs its own `hash` too.

```text
fn Name.hash(self) -> i32 => hash(self.text.lower())
fn Name.eq(self, other: Name) -> bool => self.text.lower() == other.text.lower()
```

`Set[T]` holds each value once, in the order they were first added. Its values can be anything a `Map` key can be. `[1, 2, 3]` makes a `Set` wherever one is expected, and `Set[string]()` an empty one.

```text
let seen: Set[i32] = [3, 1, 3]
print(seen)              # {3, 1}
seen.add(2)
if seen.has(1)
  print("got 1")
for v in seen
  print(v)
```

| Set | What it does |
|---|---|
| `s.len` | the number of values |
| `s.add(v)` | adds `v`; `true` if it was new |
| `s.extend(t)` | adds every value of `t` |
| `s.has(v)` | whether `v` is there |
| `s == other` | whether both hold the same values, in any order |
| `s.remove(v)` | takes `v` out; `true` if it was there |
| `s.clear()` | removes every value |
| `s.values()`, `s.to_list()` | a `List` of the values. A method of `List` that leaves it as it is works on a set too: `s.sorted()`, `s.map(f)`. |
| `s.any(test)`, `s.all(test)`, `s.count(test)`, `s.find(test)` | as on a `List` |
| `s.copy()` | a new `Set` of the same values |
| `s.union(t)`, `s.intersect(t)`, `s.difference(t)` | a new `Set` of the values in either, in both, or in `s` but not `t` |

All three are written in Indy, as generic structs (see [Generics](#generics)). A `List[i32]` keeps its values in an `i32[]` that it replaces with a bigger one when full, so `push` is quick on average. A `Map` is a hash table: finding a key takes about the same time however many keys there are.

### Bytes

`Bytes()` is a run of bytes that grows as you add to it, for writing a binary format such as a Wasm module, an image, or a network message. It keeps four bytes to an `i32`, so it takes a quarter of the room a `List[i32]` of the same bytes would.

```text
let b = Bytes()
b.push_utf8("\u{0}asm")   # the start of every Wasm module
b.push_u32_le(1)          # its version
print(b)                  # Bytes(00 61 73 6d 01 00 00 00)
```

| Call | Does |
|---|---|
| `b.push(byte)` | adds one byte: the low 8 bits of an `i32` |
| `b[i]`, `b[i] = byte` | reads a byte as 0 through 255, or changes one; an index outside `0..b.len` panics |
| `b.len` | how many bytes it holds |
| `b.push_uleb(n)`, `b.push_uleb64(n)` | `n` as an unsigned LEB128 number: 7 bits a byte, the top bit set on all but the last. `-1` counts as the largest unsigned value |
| `b.push_sleb(n)`, `b.push_sleb64(n)` | `n` as a signed LEB128 number, as Wasm writes `i32.const` and `i64.const` |
| `b.push_u16_le(n)`, `b.push_u32_le(n)`, `b.push_u64_le(n)` | a number in 2, 4 or 8 bytes, least significant first |
| `b.push_f32(x)`, `b.push_f64(x)` | a float's bits in 4 or 8 bytes, least significant first |
| `b.push_utf8(s)` | the UTF-8 bytes of a string, without its length; a lone surrogate becomes U+FFFD |
| `b.push_bytes(other)` | the bytes of another `Bytes` |
| `b.clear()` | empties it, keeping the room for reuse |
| `b.to_list()` | a `List[i32]` of the bytes |
| `b.copy_to(slice)` | copies the bytes into a `slice_u8` in [linear memory](#arena-allocation), where JavaScript can read them; panics if the slice is too short |
| `b == other` | whether both hold the same bytes |

`for byte in b` goes through the bytes in order. The bits of a float, as `Bytes` writes them, are `x.to_bits()`: an `i64` for an `f64`, an `i32` for an `f32`. `f64_from_bits(n)` and `f32_from_bits(n)` turn bits back into a float. Nothing is converted: `1.5.to_bits()` is `0x3FF8_0000_0000_0000`.

### Names

`Names()` gives each distinct string a number, counting from 0 in the order it first sees them, and gives the string back for a number. Tables can then key on an `i32`, or be a `List` indexed by it, as a compiler's tables of variables and types are.

```text
let names = Names()
print(names.intern("width"))    # 0
print(names.intern("height"))   # 1
print(names.intern("width"))    # 0 again
print(names[1])                 # height
```

| Call | Does |
|---|---|
| `names.intern(s)` | the number of `s`, giving it the next one if it is new |
| `names.intern_part(s, start, end)` | the same for `s[start..end]`, without making that string unless the name is new; a range outside `s` panics |
| `names.find(s)` | `Some(number)` if `s` has one, else `None`; gives none out |
| `names[n]` | the string with number `n`; a number outside `0..names.len` panics |
| `names.len` | how many distinct strings it holds |

`for name in names` goes through them in the order they were numbered. `intern_part` suits a lexer, which finds a name as a range of the source: reading the same name again costs a hash and a compare, not a new string.

### Your own types in [ ] and for

`xs[i]` is short for `xs.get(i)`, and `xs[i] = v` for `xs.set(i, v)`. That works for any struct with those methods:

```text
struct Grid
  width: i32
  cells: i32[]

fn Grid.get(self, i: i32) -> i32
  self.cells[i]

fn Grid.set(self, i: i32, value: i32)
  self.cells[i] = value
```

`for x in v` works for a struct with a `len: i32` field and a `get(i: i32)` method. It also works for one with a `next(self) -> T?` method, which gives the next value each time and `null` at the end, and for one whose `iter(self)` gives such a struct, a `List`, a `Map`, or anything else `for` walks. `for i, x in v` counts the values too:

```text
struct Countdown
  n: i32

fn Countdown.next(self) -> i32?
  if self.n == 0
    return null
  self.n -= 1
  self.n + 1

fn main()
  for n in Countdown(3)
    print(n)       # 3, 2, 1
```

### hash

`hash(x)` turns a number, `bool`, `string`, or a struct, enum, tuple or `T?` made of those into a well-mixed `i32`. Equal values give equal hashes. `Map` uses it. For a type with a `hash` method, `hash(x)` calls that method. It is the same in every run, so do not use it where an attacker chooses the keys.

## Structs

A struct is a value with named fields. It can have none: `struct Quiet` alone on its line.

```text
struct Point
  x: i32
  y: i32

fn main()
  let p = Point(3, 4)
  let q = Point(x: 1, y: 2)
  print(p.x)
```

Fields are listed in order, indented under `struct`. Build one with `Point(3, 4)` (same order as the fields) or `Point(x: 1, y: 2)` (names, in any order, each field once). The two can mix, as in a function call: values in order first, then by name, so `Point(3, y: 4)` is `Point(3, 4)`. A value without a name cannot come after a named one.

Fields of one type can share a line: `x, y: i32`.

A field can have a default, written after its type. A constructor can leave that field out:

```text
struct Window
  title: string = "untitled"
  width: i32 = 800
  height: i32 = 600

fn main()
  let a = Window()                 # untitled, 800, 600
  let b = Window(width: 1024)      # untitled, 1024, 600
  let c = Window("Paint")          # Paint, 800, 600
```

Positional arguments fill the fields from the top, so only fields at the end can be left out that way. Named arguments can leave out any field with a default. A default is computed each time a value is built, so `items: i32[] = []` gives every value its own array. It can call functions, but it cannot read other fields.

`let Point(x, y) = p` names the fields in their order, as `let (a, b) = ...` does for a tuple. Every field gets a name or `_`, and the parts can nest: `let Line(Point(x1, _), end) = line`. It works in `for` too: `for Point(x, y) in points`. An enum cannot be taken apart this way, because its value may be another variant; use `if let` or `match`.

`Point(..p, y: 0)` is a copy of `p` with `y` changed. The fields after `..p` are named, and every field not named comes from `p`. `p` is evaluated once, before the new values:

```text
let base = Window(title: "Paint")
let wide = Window(..base, width: 1920)
```

`p.x` reads a field. `p.x = 1` writes a field. Assigning to a field is allowed on a struct you can reach; you do not mark fields `mut` separately. `let p = Point(1, 2)` still allows `p.x = 9`. It does not allow `p = Point(0, 0)`, because the name `p` is `let`.

### Methods

A method is a function whose first parameter is the struct. You write it as `Type.name`, and you call it on a value.

```text
struct Enemy
  x: f64
  y: f64

fn Enemy.move(self, dx: f64, dy: f64)
  self.x += dx
  self.y += dy

fn main()
  let e = Enemy(1.0, 2.0)
  e.move(3.0, 4.0)
  print(e.x)
```

`self` has type `Enemy`. You do not write that type again. `e.move(3.0, 4.0)` passes `e` as `self` and then the other arguments. There is no inheritance and no virtual call. A method on a private struct stays in that module unless the method is `pub`.

`e.move` without parentheses is an error. Call it.

Enums, numbers and `string` can have methods of yours too:

```text
enum Turn
  Left
  Right

fn Turn.back(self) -> Turn
  if self == Turn.Left then Turn.Right else Turn.Left

fn i32.double(self) -> i32
  self * 2

fn main()
  print(Turn.Left.back())   # Right
  print(21.double())        # 42
```

A type from another module gets methods the same way, named as you name the type: `fn geo.Point.area(self)`, or `fn Point.area(self)` after `from geo import Point`.

Mutating `self.x` changes the struct value the caller holds, because a struct is a reference. `self` itself cannot be assigned, like any other parameter.

`print`, `str`, and `"\{p}"` show a struct as it is made, `Point(x: 1, y: 2)`, whichever file or module it is from. Give it a `to_str` method to show it another way. An enum can have one too.

```text
fn Point.to_str(self) -> string
  "(\{self.x}, \{self.y})"
```

A field's type can name any type in the same file, earlier or later. That is how `Node` can contain `next: Node?`.

## Generics

A generic function works for more than one type. Its type parameters go in brackets after its name:

```text
fn largest[T](xs: T[]) -> T
  mut best = xs[0]
  for x in xs
    if x > best
      best = x
  best

fn main()
  print(largest([3, 9, 2]))              # 9
  print(largest(["pear", "zoo"]))        # zoo
  print(largest[u32]([1, 4000000000]))   # 4000000000
```

Indy works out `T` from the arguments, and from the type the result goes into. When it cannot, write the types yourself: `largest[u32](...)`. A plain whole number like `200` takes the type the other values settle on, so for `fn bigger[T](a: T, b: T) -> T` with `n: i64`, `bigger(n, 200)` uses `i64`. Where nothing else says it, the number has the type the result goes into, or else the one that a function given beside it works with: with an `xs` of `i64`, `xs.reduce(0, max)` starts from an `i64`. A string and a `string?` make `T` a `string?`.

A struct can have type parameters too, and so can its methods. A method can also have type parameters of its own, after its name: `fn List[T].map[U](self, f: fn(T) -> U) -> List[U]`. The names in front of the dot are the method's own: `fn Stack[E].peek(self) -> E` is the same as writing it with `T`. A method of a struct without type parameters can have its own too. A parser can keep its first error and give back `null` as whatever its caller returns:

```text
struct Parser
  error: string = ""

fn Parser.fail[T](self, message: string) -> T?
  if self.error.len == 0
    self.error = message
  null

fn Parser.number(self, n: i32) -> i32?
  if n < 0
    return self.fail("negative")   # T is i32, from the result
  n

fn main()
  let p = Parser()
  print(p.number(-1) ?? 0)   # 0
  print(p.error)             # negative
```

```text
struct Pair[A, B]
  first: A
  second: B

struct Stack[T]
  items: T[] = []
  size: i32 = 0

fn Stack[T].push(self, x: T)
  if self.size == self.items.len
    let bigger = T[self.items.len * 2 + 1]
    for i in 0..self.size
      bigger[i] = self.items[i]
    self.items = bigger
  self.items[self.size] = x
  self.size += 1

fn main()
  let p = Pair(first: 1, second: "one")    # Pair[i32, string]
  let s = Stack[string]()
  s.push("a")
```

`Pair(first: 1, second: "one")` works out `A` and `B` from the fields. `Stack[string]()` names the type, because nothing else says what `T` is. A type is written the same way: `fn f(p: Pair[i32, string])`.

Each set of types gets its own copy of the function, compiled as if you had written it out for those types. So a generic function is exactly as fast as a hand-written one, and there is nothing to look up at run time. The body is checked for each copy. If it does something a type cannot do, such as `+` on `bool`, the error names the copy and the call that asked for it:

```text
operator + type mismatch: bool and bool (in add[bool], used at line 5:9)
```

Enums can take type parameters too; see [Enums](#enums). A generic function cannot be `export`ed, because JavaScript has no way to say which copy it wants.

### Interfaces

An interface lists methods. Write it after a type parameter, `T: Shape`, to say that `T` must have them:

```text
interface Shape
  fn area(self) -> f64
  fn name(self) -> string

fn biggest[T: Shape](xs: List[T]) -> string
  mut best = xs[0]
  for x in xs
    if x.area() > best.area()
      best = x
  best.name()
```

Any type with those methods fits: there is nothing to declare on the type. `Self` in an interface's method stands for the type itself, as in `fn eq(self, other: Self) -> bool`. A type parameter can have several interfaces: `T: Shape + Named`. A struct's type parameters can have them too: `struct Labeled[T: Shape]`.

The check happens where the generic is used, so a missing method is named at your call, not somewhere inside the function:

```text
Blob cannot be the T in biggest: Shape needs fn area(self) -> f64, which Blob does not have
```

The body is held to the same promise. Inside `fn total[T: Shape]`, a `T` has the methods `Shape` lists and nothing else, so calling another method on it is an error even if every type you pass happens to have it:

```text
T has no method 'perimeter': T is only known to have what Shape asks for: area
```

A method in an interface can have a body. A type that has the other methods then gets that one too, unless it has its own:

```text
interface Animal
  fn name(self) -> string
  fn speak(self) -> string => "\{self.name()} makes a sound"

struct Dog

struct Cat

fn Dog.name(self) -> string => "The dog"

fn Cat.name(self) -> string => "The cat"

fn Cat.speak(self) -> string => "Meow"

fn main()
  print(Dog().speak())     # The dog makes a sound
  print(Cat().speak())     # Meow
```

Inside the body, `self` has what the interface lists. What a type gets this way is as good as its own: `cmp`, `eq`, `hash` and `to_str` work for `<`, `==`, `Map` keys and `\{x}`. A type that would get the same method from two interfaces has to have its own.

A type parameter without an interface may be any type, so its body is checked for each copy, as above. Every generic function is also checked once on its own, even if nothing calls it: a mistake that has nothing to do with its type parameters, such as a misspelled name, is reported straight away.

Copies are still made for each type, so an interface after a type parameter costs nothing at run time.

An interface can also be a type of its own. A `Shape` then holds any value that has the methods, so one `List` can hold several types, and a field or a result can be any of them:

```text
interface Shape
  fn area(self) -> f64

struct Circle
  r: f64

fn Circle.area(self) -> f64
  3.0 * self.r * self.r

struct Square
  side: f64

fn Square.area(self) -> f64
  self.side * self.side

fn main()
  let shapes: List[Shape] = [Circle(1.0), Square(2.0)]
  for s in shapes
    print(s.area())      # 3, then 4
```

A value becomes a `Shape` where one is wanted. That makes a small object with a function value for each method, and each call goes through one, so prefer `T: Shape` in a loop that must be fast. A struct is still the same struct inside: changing it through the `Shape` changes it everywhere. You can only call the interface's methods on a `Shape`. To find out which type is inside, use an [enum](#enums) instead. Two `Shape`s do not compare with `==`. An interface that names `Self`, such as `Ord`, compares two values of one type, and cannot be a type.

A method an interface asks for can be called by the generic code that asked, even from another module, without `pub`.

`Key` comes with Indy. It is what a `Map` key needs, and you can use it too: `fn count[K: Key](xs: List[K])`. Numbers, `bool`, `string`, and structs, enums and tuples of keys are keys already.

```text
interface Key
  fn hash(self) -> i32
  fn eq(self, other: Self) -> bool
```

`Ord` and `Eq` come with Indy too. They are what `<` and `==` need:

```text
interface Ord
  fn cmp(self, other: Self) -> i32     # negative: self goes first; 0: equal; positive: other goes first

interface Eq
  fn eq(self, other: Self) -> bool
```

What compares with `<` or `==` as it is needs no method: numbers, `string`, plain enums and tuples of those have an order (`5.cmp(9)` is `-1`), and every type that `==` takes fits `Eq`. Give a struct or an enum `cmp` and it can use `<`, `<=`, `>`, and `>=`, and `xs.sort()` sorts a `List` of it. Give it `eq` and `==` and `!=` use it; without `eq`, `==` compares what two values hold.

```text
fn Version.cmp(self, other: Version) -> i32
  if self.major != other.major
    return self.major.cmp(other.major)
  self.minor.cmp(other.minor)

fn biggest[T: Ord](xs: List[T]) -> T    # works for numbers, strings, tuples, and Version
  mut best = xs[0]
  for x in xs
    if x > best
      best = x
  best
```

Arithmetic works the same way, without an interface. `a + b` calls `a.add(b)` when `a` is a struct or enum of yours with that method, and `-`, `*`, `/`, and `%` call `sub`, `mul`, `div`, and `rem`. `-a` calls `neg`, and `a += b` is `a = a + b`. The other value can have any type; the struct is always the one on the left:

```text
struct Vec
  x: f64
  y: f64

fn Vec.add(self, other: Vec) -> Vec
  Vec(self.x + other.x, self.y + other.y)

fn Vec.mul(self, k: f64) -> Vec
  Vec(self.x * k, self.y * k)

fn main()
  mut at = Vec(1.0, 2.0)
  at += Vec(0.5, 0.5) * 2.0
  print(at.x)      # 2
```

## Enums

An enum is a value that is one of a fixed set of variants.

```text
enum Color
  Red
  Green
  Blue

let c = Color.Green
if c == Color.Green
  print(c)            # Green
```

A variant can carry values. Each variant has its own:

```text
enum Shape
  Circle(radius: f64)
  Rect(w: f64, h: f64)
  Empty

let shapes = [Shape.Circle(2.0), Shape.Rect(w: 3.0, h: 4.0), Shape.Empty]
```

Give the values in order, or by name like a struct. The names are optional: `Pair(i32, i32)` is fine.

`match` is how you look inside. A pattern names the variant, and names for its values in parentheses. `_` skips a value.

```text
fn area(s: Shape) -> f64
  match s
    Circle(r) => PI * r * r
    Rect(w, h) => w * h
    Empty => 0.0
```

A match that gives a value must cover every variant, or end with `_ =>`. If you add a variant later, the compiler points at every match that misses it. A name in small letters that is no variant matches the rest and names the value: `other => other`. A pattern may also be written in full, `Shape.Circle(r)`, and an arm can add a guard: `Circle(r) if r > 10.0 => "big"`.

Patterns nest. In place of a name, a variant's value can be matched by another pattern: a variant, a number, a string, `true` or `false`, or `_`. The arm is taken only when all of it matches.

```text
match parsed
  Ok(Some(0)) => print("zero")
  Ok(Some(n)) => print("got \{n}")
  Ok(None) => print("empty")
  Err("timeout") => retry()
  Err(e) => print(e)
```

The compiler checks nested patterns for missing cases too: `Some(Circle(_))` and `Some(Rect(_, _))` together cover `Some`.

`==` and `!=` compare two enum values whole: the same variant with equal values. The values inside compare as `==` compares them anywhere. So `opt == None`, `r == Ok(3)`, and comparing two trees all work.

An enum can contain itself, which makes trees:

```text
enum Expr
  Num(i64)
  Add(Expr, Expr)
  Neg(Expr)

fn eval(e: Expr) -> i64
  match e
    Num(n) => n
    Add(a, b) => eval(a) + eval(b)
    Neg(a) => -eval(a)
```

`print` and `str` show a variant by name, with its values: `Circle(2)`, `Add(Num(1), Num(2))`.

A value that every variant has, with the same name and type, can be read without a `match`, like a struct's field. A tree whose nodes all know where they are in the source can ask any node:

```text
enum Node
  Num(value: i64, line: i32)
  Add(left: Node, right: Node, line: i32)
  Neg(inner: Node, line: i32)

fn main()
  let n = Node.Add(Node.Num(1, 3), Node.Neg(Node.Num(2, 4), 4), 3)
  print(n.line)                   # 3
  if let Add(_, right, _) = n
    print(right.line)             # 4
```

Like every value of an enum, it cannot be set: make a new value instead.

An enum without values is stored as a number, so it costs nothing, and `==` compares it. The variants are numbered from 0 in the order they are written: `i32(c)` gives the number, `Color(n)` the variant (a number with no variant stops the program), and `<`, `<=`, `>`, `>=` compare by it, so `level >= Level.Warn` asks for the later ones. `Color.all()` is an array of the variants in that order: `for c in Color.all()`. An enum with values is a reference, like a struct, and `==` compares it whole, as above. Enums can be `pub` in a module, and used as `module.Enum.Variant`.

An enum can take type parameters, as a struct can (see [Generics](#generics)):

```text
enum Tree[T]
  Leaf
  Node(left: Tree[T], value: T, right: Tree[T])

let t: Tree[i32] = Tree.Node(Tree.Leaf, 5, Tree.Leaf)
let empty = Tree[string].Leaf
```

`Tree.Node(...)` works out `T` from the values it carries, or from where it goes. A variant with no values, such as `Tree.Leaf`, has nothing to go on by itself, so it needs a place that says the type, or the type written out: `Tree[string].Leaf`.

`if let` also takes a pattern. The block runs only when the value matches, with the names bound:

```text
if let Circle(r) = shape
  print(r)
else
  print("not a circle")
```

To ask only which variant a value is, write `is`. It gives a `bool`, names nothing, and `is not` is its opposite:

```text
if shape is Circle or shape is Dot
  draw_round(shape)
let flat = shapes.filter(fn(s) => s is not Sphere)
```

## Errors: Option and Result

Two generic enums come with Indy:

```text
enum Option[T]
  Some(value: T)
  None

enum Result[T, E]
  Ok(value: T)
  Err(error: E)
```

An `Option` is a value that may be missing. A `Result` is a value, or the reason there is none. Their variants can be written alone, as `Some(5)`, `None`, `Ok(x)`, and `Err("too big")`. Where nothing else tells the types, write them: `Some[i64](1)`, `Option[i64].None`. Use `match` or `if let` to look inside, or these methods:

| Method | What it gives |
|---|---|
| `o.is_some()`, `o.is_none()` | whether the `Option` holds a value |
| `r.is_ok()`, `r.is_err()` | whether the `Result` is `Ok` |
| `o.unwrap()`, `r.unwrap()` | the value. Stops the program on `None` or `Err`. |
| `o.unwrap_or(v)`, `r.unwrap_or(v)` | the value, or `v` |
| `o.unwrap_or_else(f)`, `r.unwrap_or_else(f)` | the value, or what `f()` (for a `Result`, `f(error)`) gives; `f` runs only when needed |
| `o.expect("why")`, `r.expect("why")` | the value. Stops the program with your message on `None` or `Err`. |
| `o.map(f)`, `r.map(f)` | `f` applied to the value inside, if there is one: `Some(2).map(fn(x) => x * 10)` is `Some(20)` |
| `o.and_then(f)`, `r.and_then(f)` | like `map`, for an `f` that gives an `Option` (or `Result`) itself, so it is not wrapped twice |
| `o.filter(keep)` | the `Option`, or `None` if `keep(value)` is false |
| `o.or_else(f)` | the `Option` if it is `Some`, or else `f()` |
| `o.ok_or(e)` | `Ok(value)`, or `Err(e)` for `None` |
| `r.map_err(f)` | the `Result` with `f` applied to its error |
| `r.ok()` | `Some(value)` for `Ok`, `None` for `Err` |
| `r.unwrap_err()` | the error. Stops the program on `Ok`. |

The lambdas these take are expanded in place, so `find(id).map(fn(u) => u.name)` costs no more than the `match` it stands for.

When the branches of an `if` or `match` are a bare `Ok` and `Err` (or `Some` and `None`), each tells part of the type and together they give all of it: `if n < 0 then Err("negative") else Ok(n)` is a `Result[i32, string]`.

```text
fn parse_size(text: string) -> Result[Size, string]
  let parts = text.split("x")
  if parts.len != 2
    return Err("expected WxH, got \{text}")
  let w = parts[0].parse_i32()?
  let h = parts[1].parse_i32()?
  Ok(Size(w, h))

match parse_size("3x4")
  Ok(s) => print(s.w * s.h)
  Err(e) => print("error: \{e}")
```

`x?` is the value inside `x` when `x` is `Ok` or `Some`. When `x` is `Err` or `None`, the function returns it straight away. So `?` only works in a function that returns a `Result` with the same error type, or an `Option`. In a lambda, it returns from the lambda.

When the error types differ, `?` converts the error in two cases. If the function's errors are `string`, the error is turned into its text. If they are an enum with exactly one variant that holds just that error type, the error goes into that variant:

```text
enum AppError
  Parse(message: string)
  Missing(key: i32)

fn load(text: string) -> Result[i32, AppError]
  let n = text.parse_i32()?          # an Err(string) becomes Err(AppError.Parse(...))
  Ok(n)
```

A `None` on its own does not say which `Option` it is. Give it a place with a type, as in `let o: Option[string] = None`, or return it from a function. The same goes for an `Ok` or `Err` that carries only one of its two types.

`Option[T]` works for any `T`, including numbers, and `T?` is a shorter way to write it: see [Missing values](#missing-values). When `T` is a `string`, an array, a struct (`List` and `Map` included), a function value, or an `Extern`, an `Option[T]` costs nothing extra: it is stored as a reference that may be null, so `Some(x)` is just `x` and `None` is null. `Option[i32]` and other `Option`s of numbers are a small struct, which the optimizer often keeps in locals instead.

## Missing values

Some values might not be there: the next node in a list, an optional string, a reading that was never taken. The type `T?` means "a `T`, or nothing", for any type: `i32?`, `string?`, `Node?`. `null` is the nothing value. `null` is only allowed where a `T?` is expected, so write the type when the context does not say it: `let empty: Node? = null`.

`T?` is another way to write `Option[T]`, from [Errors: Option and Result](#errors-option-and-result), and `null` is another way to write `None`. Everything that works on one works on the other: `match` with `Some` and `None`, `?`, and methods such as `unwrap_or` and `map`. A `T` can go wherever a `T?` is wanted, and becomes `Some` of it:

```text
fn half(n: i32) -> i32?
  if n % 2 != 0
    return null
  n / 2                  # Some(n / 2)

fn main()
  print(half(10) ?? 0)   # 5
  print(half(3) ?? 0)    # 0
  print(half(8))         # Some(4)
```

```text
struct Node
  value: i32
  next: Node?

fn tip(n: Node?) -> i32
  if let x = n
    x.value
  else
    -1
```

You cannot read a field or index through a `T?`. `n.value` is an error when `n` has type `Node?`. Three tools narrow it:

`if let x = n` runs the indented block only when `n` is present. Inside that block, `x` has type `Node`, not `Node?`.

`a ?? b` is the value inside `a` when `a` is present, and evaluates `b` otherwise. If `b` is a `T?` too, so is the result. A fallback that is a plain `T` gives you a plain `T`. After a `Result`, `??` gives the fallback in place of the error: `text.parse_i32() ?? 0`.

```text
let leaf: Node? = null
let a = Node(1, leaf)
print((leaf ?? a).value)     # 1
```

A test for `null` narrows `n` itself. Inside `if n != null`, and after an `if n == null` that returns, breaks, continues, or panics, `n` is the value itself:

```text
fn describe(name: string?, age: i32?) -> string
  if name == null
    return "nobody"
  if age != null and age > 17
    return "\{name}, \{age + 1} next year"
  name
```

It works on a local or a parameter, wherever the test stands: in a chain of `and`, `or`, and `not`, as `is_some()` or `is_none()`, in `if ... then ... else`, and in the guard of a match arm. After `assert(n != null)` it is the value too. And where a test has asked about `n`, giving it a plain value settles it:

```text
fn wait_time(given: i32?) -> i32
  mut seconds = given
  if seconds == null
    seconds = 30
  seconds * 1000
```

`??=` does that in one line: `seconds ??= 30`. The right side runs only when there is nothing there. It also fills in a field or an element, as in `self.cache ??= compute()`.

It lasts until `n` gets a new value that may be `null`, so a loop can walk a chain:

```text
fn total(first: Node?) -> i32
  mut n = first
  mut sum = 0
  while n != null
    sum += n.value
    n = n.next      # n may be null again from here
  sum
```

Where code uses `n` as a `T?` anyway, with `n.unwrap()` or `n ?? 0`, it still is one there. `mut m = n` makes `m` a `T?` only if the code after it tests `m` for `null` or gives it a `T?`, such as `m = null`; to choose, write the type: `mut m: i32? = n`. A test on a field, `if a.next != null`, does not narrow, since any call could change the field; use `if let next = a.next`. Nor does a test on a `mut` say anything inside a lambda that uses it, or after one that changes it, when the lambda may run later.

When one side of an `if` or `match` that gives a value is `null` or a bare `None`, the others' `T` becomes a `T?`: `if found then n else null` and `if found then n else None` are both an `i32?`. The values of an array join the same way: `[null, 4]` is an `i32?[]`.

A number literal where a `T?` of a number is wanted is that number, as it would be where the `T` is wanted: `return 0` in a function that returns `i64?` gives `Some` of the `i64` 0, and `let scale: f32? = 0.5` holds an `f32`.

`== null` and `!= null` test presence, as `is_none()` and `is_some()` do.

A `T?` of a string, struct, array, function value, or `Extern` is stored as a reference that may be null, so it costs nothing over the `T`. A `T?` of a number is a small struct, unless the optimizer can keep it in locals. Only the reference kinds can cross to JavaScript, where a missing value is `null`.

## Memory

Indy has one optional byte buffer, shared with JavaScript as the Wasm memory. Use it for pixels, audio, meshes, and other bulk data. Use arrays and structs for ordinary values. Arrays live on the Wasm garbage-collected heap. Memory is a raw sequence of bytes.

```text
memory 1            # 1 page
memory 4..16        # 4 pages now, growable up to 16
```

A page is 64 × 1024 bytes. The first number is at least 1. When you write `4..16`, the second number is the maximum and must be at least the first. Both numbers are limited to 65,536 pages. A program has at most one main `memory` line, in the file you compile, not in an imported file or a `module` block. [More memories](#more-memories) can sit beside it, each with a name.

`memory64 1..N` makes the main memory 64-bit, for data past 4 GiB: then `load_*`, `store_*`, the atomics, `memory_size`, `memory_grow`, `memory_fill` and `memory_copy` take and give `i64` addresses, sizes and page counts, while the values stored stay as they are. Views, slices, the arena and so the vector loads hold 32-bit offsets, so a `memory64` main memory has none of them; use [a named memory](#more-memories) beside it for those. A `memory64` memory cannot be `shared` yet. Engines run `memory64` from Chrome 133, Firefox 134 and Node 26.

```indy
memory64 1..131072                 # up to 8 GiB

export fn put(i: i64, v: f64)
  store_f64(i * 8, v)
```

Otherwise addresses are byte offsets of type `i32`. You pick the layout yourself, usually with `const` bases, or let the [arena](#arena-allocation) hand out space.

```text
const HEADER: i32 = 0
const PIXELS: i32 = 64

store_i32(HEADER, 320)       # write 4 bytes
print(load_i32(HEADER))

store_u8(PIXELS, 255)        # one byte, 0..255
store_f64(PIXELS + 16, 1.5)
store_f32(PIXELS + 32, 1.5)  # a 4-byte f32

print(memory_size())         # current page count
memory_grow(1)               # add one page, or fail if that would pass the max
```

| Call | What it does |
|---|---|
| `load_i32(ptr)` / `store_i32(ptr, n)` | 4-byte signed integer |
| `load_i64(ptr)` / `store_i64(ptr, n)` | 8-byte integer |
| `load_u32(ptr)` / `store_u32(ptr, n)` | 4-byte `u32` |
| `load_u64(ptr)` / `store_u64(ptr, n)` | 8-byte `u64` |
| `load_u16(ptr)` / `store_u16(ptr, n)` | 2 bytes, value 0..65535, held in a `u32` |
| `load_u8(ptr)` / `store_u8(ptr, byte)` | 1 byte, value 0..255, held in a `u32` |
| `load_i16(ptr)` / `store_i16(ptr, n)` | 2 bytes, value -32768..32767, held in an `i32` |
| `load_i8(ptr)` / `store_i8(ptr, n)` | 1 byte, value -128..127, held in an `i32` |
| `load_f64(ptr)` / `store_f64(ptr, v)` | 8-byte float |
| `load_f32(ptr)` / `store_f32(ptr, v)` | 4-byte `f32` |
| `memory_size()` | page count |
| `memory_grow(pages)` | add pages |
| `memory_fill(dst, byte, n)` | set `n` bytes at `dst` to the low 8 bits of `byte` |
| `memory_copy(dst, src, n)` | copy `n` bytes; overlapping regions are safe |

An integer store takes a signed or unsigned value of its width, since the bits written are the same: `store_u8(p, n)` with an `i32` `n` writes its low byte, `store_u32(p, -1)` writes `0xFFFF_FFFF`, and `store_u64` takes an `i64`. Assigning to a view or slice element works the same way. Loads still give the type in their name.

Memory is little-endian. Use `bswap` to read big-endian words.

A load or store that falls outside the buffer traps the WebAssembly instance. Do not rely on an address wrapping around past 4 GiB: an optimized build moves a constant part of the address, such as `+ 16`, into the instruction, and then the access traps instead of wrapping.

### Arena allocation

A program with a `memory` declaration can allocate from an arena: a block of pages it grows once and then hands out in pieces. The allocator is written in Indy and compiled into the module only when the program calls it.

```text
memory 1..2

fn main()
  if not arena_init(1)
    return
  let offset = arena_alloc(16, 4)
  if offset == 0
    return
  let samples = view_f32(offset)
  samples[0] = 2.5
  print(samples[0])
  arena_reset()
```

| Call | Behavior |
|---|---|
| `arena_init(pages)` | Reserve a fixed arena in newly grown memory. Returns `false` if the page count is invalid, growth fails, or the arena was already initialized. A failed attempt can be retried. |
| `arena_alloc(bytes, alignment)` | Allocate a positive byte count at a positive power-of-two alignment. Returns an `i32` byte offset, or zero if the arena has no space, the arguments are invalid, or initialization is still needed. |
| `arena_reset()` | Rewind the arena so all its bytes can be reused. Discard the old offsets and views before reusing the memory. |

The initial memory and pages grown separately are outside the arena. New pages start zeroed. Reused bytes retain their previous contents. Keep track of each buffer's length when indexing a view. Arena allocation does not change how Indy arrays and structs are managed.

#### Checked slices

A slice is a run of numbers of one type in the arena, with its length. `arena_f32(length)` reserves space for that many 32-bit floats and returns a `slice_f32`. There is one for every type a [memory view](#memory-views) can hold:

| Call | Gives | An element reads as |
|---|---|---|
| `arena_u8(n)`, `arena_u16(n)`, `arena_u32(n)` | `slice_u8`, `slice_u16`, `slice_u32` | `u32` |
| `arena_i8(n)`, `arena_i16(n)`, `arena_i32(n)` | `slice_i8`, `slice_i16`, `slice_i32` | `i32` |
| `arena_i64(n)`, `arena_u64(n)` | `slice_i64`, `slice_u64` | `i64`, `u64` |
| `arena_f32(n)` | `slice_f32` | `f32` |
| `arena_f64(n)` | `slice_f64` | `f64` |

An invalid size, allocation failure, or zero-length request returns an empty slice. Its `.len` is the number of elements. Indexing outside that range panics with the index and the length (`slice index 5 is outside 0..4`), even if the address would be inside the same Wasm memory. Writing keeps the bits that fit: a `slice_u8` or `slice_i8` stores the low 8 bits, so 200 written to a `slice_i8` reads back as -56.

```text
fn fill_first(samples: slice_f32)
  if samples.len > 0
    samples[0] = 1.5
```

A slice can be passed to Indy functions or stored in a struct. Use scalar byte offsets and lengths when handing raw buffers to JavaScript. Arena reset invalidates slices from the previous allocation round. The bounds check only checks the element index, so keep old slices out of use after reset; the compiler [warns](#warnings) where it sees one used.

```text
let window = samples[64..128]
for i, sample in window
  print("sample \{i}: \{sample}")
```

`samples[start..end]` returns an alias of the elements from `start` up to but excluding `end`. `samples[start..]`, `samples[..end]` and `samples[start..=last]` work as they do on an array. The bounds are `i32` values satisfying `0 <= start <= end <= samples.len`, and each is evaluated once. Equal bounds give an empty slice. Invalid bounds panic (`slice range 1..9 is outside 0..4`). The result shares storage with the original slice and its indices start at zero.

`samples.sub(start, length)` is the same kind of view, by start and length. It returns an empty slice instead of panicking when the range does not fit, so it suits ranges computed at run time:

```text
let rows = arena_i32(64 * 64)
let third = rows.sub(2 * 64, 64)   # row 2
if third.len == 0
  print("no such row")
```

`samples.offset` is the byte offset where the slice starts, or zero for an empty slice. Keep `samples.len` with it when passing the buffer to JavaScript. Converting the offset to an ordinary memory view with `view_f32` or `view_i32` gives you Wasm memory bounds checks without the slice's element bounds.

The older spellings `subslice_f32(samples, start, length)`, `subslice_i32(...)` and so on, and `slice_offset(samples)`, still work and do the same.

The optimizer can use a range loop's bounds to omit redundant element checks. For example, `for i in 0..samples.len / 4` provides enough information for `samples[i * 4 + 3]` when the slice binding is immutable.

#### SIMD

A vector is 128 bits of linear-memory data held in a local: several lanes of one number type, processed by one instruction. There are six shapes, and a mask for each lane width. A mask holds the result of comparing two vectors lane by lane. Vectors and masks stay inside Indy functions. Use slices and linear memory to exchange vector data with JavaScript.

| Shape | Lanes | Lane value | Loads from | Comparisons give |
|---|---|---|---|---|
| `f32x4` | 4 | `f32` | `slice_f32` | `mask32x4` |
| `f64x2` | 2 | `f64` | `slice_f64` | `mask64x2` |
| `i32x4` | 4 | `i32` | `slice_i32`, `slice_u32` | `mask32x4` |
| `i64x2` | 2 | `i64` | `slice_i64`, `slice_u64` | `mask64x2` |
| `i16x8` | 8 | `i32` | `slice_i16`, `slice_u16` | `mask16x8` |
| `i8x16` | 16 | `i32` | `slice_i8`, `slice_u8` | `mask8x16` |

Every builtin starts with its shape, as in `i16x8_add_sat`. An integer lane holds bits, not a sign: the operation decides. The plain name treats a lane as signed and the name ending in `_u` treats it as unsigned, so `i32x4_lt` and `i32x4_lt_u` compare the same lanes two ways.

Use `+`, `-` and `*` between two vectors of one shape, `/` between two float vectors, and `&`, `|` and `^` between two integer vectors. `i8x16` has no `*`. Each has its update form, such as `+=`; `-v` negates each lane, and `~v` flips the bits of an integer vector. To combine a vector with a scalar, use the shape's `splat` on the scalar first. For example, `velocity * f32x4_splat(dt)` multiplies each lane by the same time step.

The builtins every shape has, shown for `f32x4`:

| Operation | Behavior |
|---|---|
| `f32x4_load(samples, index)` | Loads four elements starting at the given element index in a `slice_f32`. |
| `f32x4_store(samples, index, value)` | Stores four elements at that index. |
| `f32x4(a, b, c, d)` | A vector of these values, one for each lane. |
| `f32x4_splat(value)` | Copies one value to every lane. An `i8x16` or `i16x8` lane keeps the low bits of the `i32`. |
| `f32x4_extract_lane(v, lane)` / `f32x4_replace_lane(v, lane, x)` | Reads one lane, or returns a vector with one lane replaced. The lane must be an integer literal, from 0 to 3 here. `i8x16_extract_lane` and `i16x8_extract_lane` sign-extend the lane; `_extract_lane_u` does not. |
| `f32x4_add`, `f32x4_sub`, `f32x4_mul` | Arithmetic in each lane. Integer lanes wrap. |
| `f32x4_neg`, `f32x4_abs` | Negates each lane, or takes its absolute value. |
| `f32x4_eq`, `f32x4_ne` | Compare two vectors and return a mask. |
| `f32x4_select(yes, no, mask)` | Chooses a lane from `yes` where the mask is true and from `no` elsewhere. |
| `f32x4_bits(v)` | The same 128 bits read as this shape, from a vector of any shape. Nothing is converted: `i32x4_bits(f32x4_splat(1.0))` has lanes of 1065353216. |

Float shapes, `f32x4` and `f64x2`, also have:

| Operation | Behavior |
|---|---|
| `f32x4_div`, `f32x4_min`, `f32x4_max` | Per lane. `min` and `max` give NaN if either lane is NaN. |
| `f32x4_lt`, `f32x4_le`, `f32x4_gt`, `f32x4_ge` | Compare two vectors and return a mask. |
| `f32x4_sqrt`, `f32x4_floor`, `f32x4_ceil`, `f32x4_trunc`, `f32x4_round` | Apply the function to each lane. `round` rounds a half to the even neighbor. |
| `f32x4_pmin(a, b)`, `f32x4_pmax(a, b)` | `b < a ? b : a` and `a < b ? b : a` in each lane, the way C and JavaScript often write min and max: no special rule for NaN or for 0 against -0. Faster than `min` and `max` on x86. |

Integer shapes also have:

| Operation | Behavior |
|---|---|
| `i32x4_and`, `i32x4_or`, `i32x4_xor`, `i32x4_and_not(a, b)`, `i32x4_not` | Bitwise. `and_not` is `a & ~b`. |
| `i32x4_shl(v, n)`, `i32x4_shr(v, n)`, `i32x4_shr_u(v, n)` | Shift every lane by the same `i32`, modulo the lane width. `shr` copies the sign bit in; `shr_u` shifts in zeros. |
| `i32x4_lt`, `i32x4_le`, `i32x4_gt`, `i32x4_ge`, and each with `_u` | Compare two vectors and return a mask. `i64x2` has only the signed comparisons. |
| `i32x4_min`, `i32x4_max`, and each with `_u` | The smaller or larger lane. Not on `i64x2`. |
| `i32x4_all_true(v)` | `true` when no lane is zero. |
| `i32x4_bitmask(v)` | An `i32` with bit `i` set when lane `i` is negative. |
| `i8x16_add_sat`, `i8x16_sub_sat`, and each with `_u` | On `i8x16` and `i16x8`: arithmetic that stops at the ends of the lane's range instead of wrapping. |
| `i8x16_avgr_u(a, b)` | On `i8x16` and `i16x8`: the unsigned average of each lane, rounded up. |
| `i16x8_q15mulr_sat(a, b)` | Multiplies Q15 fixed-point lanes, where 32767 stands for almost 1: `(a * b + 16384) >> 15`, saturating. |

Builtins that change the shape:

| Operation | Behavior |
|---|---|
| `i16x8_extend_low(v)`, `i16x8_extend_high(v)`, and each with `_u` | Widens the low or high half of an `i8x16`'s lanes. `i32x4_extend_*` widens an `i16x8`, and `i64x2_extend_*` an `i32x4`. |
| `i8x16_narrow(a, b)`, `i8x16_narrow_u(a, b)` | Packs the lanes of two `i16x8` into one `i8x16`, saturating to the signed or unsigned range. `i16x8_narrow` packs two `i32x4`. |
| `i16x8_extmul_low(a, b)`, `i16x8_extmul_high(a, b)`, and each with `_u` | Multiplies the low or high half of two `i8x16` at the wider width, so no product wraps. `i32x4_extmul_*` multiplies `i16x8`, and `i64x2_extmul_*` `i32x4`. |
| `i16x8_extadd_pairwise(v)`, `i16x8_extadd_pairwise_u(v)` | Adds each neighboring pair of `i8x16` lanes at the wider width. `i32x4_extadd_pairwise` adds the pairs of an `i16x8`. |
| `i32x4_dot_i16x8(a, b)` | Multiplies the `i16x8` lanes and adds each neighboring pair: four `i32` sums. |
| `i8x16_popcnt(v)` | The number of set bits in each byte. |
| `i8x16_shuffle(a, b, l0, …, l15)` | Builds a vector from bytes of `a` and `b`: lane `i` is byte `li`, where 0 to 15 pick from `a` and 16 to 31 from `b`. All 16 lanes are integer literals. |
| `i8x16_swizzle(a, s)` | Lane `i` is byte `s[i]` of `a`, or 0 where that is 16 or more. The lanes of `s` can be computed. |
| `f32x4_convert_i32x4(v)`, `f32x4_convert_i32x4_u(v)` | Integer lanes to the nearest `f32`. |
| `i32x4_trunc_sat_f32x4(v)`, `i32x4_trunc_sat_f32x4_u(v)` | Float lanes to integers, rounding toward zero and saturating; NaN gives 0. |
| `i32x4_trunc_sat_f64x2(v)`, `i32x4_trunc_sat_f64x2_u(v)` | The same for two `f64` lanes, into lanes 0 and 1; lanes 2 and 3 are zero. |
| `f64x2_convert_low_i32x4(v)`, `f64x2_convert_low_i32x4_u(v)`, `f64x2_promote_low_f32x4(v)` | The low two lanes, as `f64`. |
| `f32x4_demote_f64x2(v)` | Two `f64` lanes to `f32`, in lanes 0 and 1; lanes 2 and 3 are zero. |

Masks combine with `mask32x4_and(a, b)`, `mask32x4_or(a, b)` and `mask32x4_not(m)`. `mask32x4_any(m)` and `mask32x4_all(m)` are `true` when any lane, or every lane, is true; use `any` to skip work no lane needs. `mask32x4_bitmask(m)` gives one bit per lane. The other masks, `mask64x2`, `mask16x8` and `mask8x16`, have the same six.

Loads and stores check that every lane fits in the slice. The index does not need to be a multiple of the lane count. Process complete groups in a vector loop and handle any remaining elements separately, as in the [SIMD particle example](../examples/lab/arena_particles_simd.indy).

##### Relaxed SIMD

Each relaxed builtin is faster than its exact twin on some machines, and for some inputs its result depends on the machine. Every name contains `relaxed`, and the compiler never chooses one for you. Use one where any of the allowed answers is fine, as in graphics, audio, and machine learning.

| Operation | Behavior | What depends on the machine |
|---|---|---|
| `f32x4_relaxed_fma(a, b, c)`, `f64x2_relaxed_fma` | `a * b + c` in each lane. | Whether the product is rounded before the add. |
| `f32x4_relaxed_fnma(a, b, c)`, `f64x2_relaxed_fnma` | `-(a * b) + c` in each lane. | The same. |
| `f32x4_relaxed_min(a, b)`, `f32x4_relaxed_max`, and the `f64x2` pair | The smaller or larger lane. | The answer when a lane is NaN, or for 0 against -0. |
| `i32x4_relaxed_select(yes, no, mask)` and the same for every shape | The same as `_select`. | Nothing, since a mask lane is all ones or all zeros. |
| `i8x16_relaxed_swizzle(a, s)` | The same as `i8x16_swizzle`. | Lanes of `s` from 16 to 127 give 0 or a byte of `a`. |
| `i32x4_relaxed_trunc_f32x4(v)`, `_u`, and `i32x4_relaxed_trunc_f64x2(v)`, `_u` | Float lanes to integers, rounding toward zero. | NaN, and lanes out of the `i32` or `u32` range. |
| `i16x8_relaxed_q15mulr(a, b)` | The same as `i16x8_q15mulr_sat`. | -32768 times -32768 gives 32767 or -32768. |
| `i16x8_relaxed_dot_i8x16(a, b)` | Multiplies the bytes and adds each neighboring pair: eight `i16` sums. | Lanes of `b` past 127. |
| `i32x4_relaxed_dot_i8x16_add(a, b, c)` | Multiplies the bytes, adds each group of four, and adds `c`'s lane. | The same. |

### Memory views

A view is a typed window onto that buffer. It remembers a byte base and a stride. Index `i` means byte `base + i * stride`. A view is not an array: it has no `.len`, and it does not allocate.

```text
memory 1

const VERTS: i32 = 0

fn main()
  let v = view_f32(VERTS)
  v[0] = 1.5
  v[1] = -2.0
  print(v[0])
```

| Constructor | Element type you read and write | Bytes per element |
|---|---|---|
| `view_i32(ptr)` | `i32` | 4 |
| `view_i64(ptr)` | `i64` | 8 |
| `view_u32(ptr)` | `u32` | 4 |
| `view_u64(ptr)` | `u64` | 8 |
| `view_u16(ptr)` | `u32` in 0..65535 | 2 |
| `view_u8(ptr)` | `u32` in 0..255 | 1 |
| `view_i16(ptr)` | `i32` in -32768..32767 | 2 |
| `view_i8(ptr)` | `i32` in -128..127 | 1 |
| `view_f32(ptr)` | `f32` | 4 |
| `view_f64(ptr)` | `f64` | 8 |

You can name these types on parameters and `let` annotations: `px: view_u8`. Indexing past the buffer traps, the same as `load_*`.

### Writing bytes

A view writes when you assign to an index. `store_u8` is the same write without a view. `memory_fill` sets a whole range. `memory_copy` copies bytes that are already in the buffer.

```text
memory 1

const PIXELS: i32 = 0

fn main()
  let px = view_u8(PIXELS)
  px[0] = 255          # red
  px[1] = 128          # green
  px[2] = 0            # blue
  px[3] = 255          # alpha
  store_u8(PIXELS + 4, 10)
  memory_fill(PIXELS + 8, 0, 16)     # 16 zero bytes
  memory_copy(PIXELS + 32, PIXELS, 4)
  print(px[0])
  print(px[32])
```

`view_u8` stores the low 8 bits, so the value you assign is a `u32` from 0 through 255. There is no `u8` or `u16` local. A byte read through `view_u8` or `load_u8` is a `u32`, so it combines with other unsigned values without a conversion: `h = (h ^ bytes[i]) * 16777619`. To use one with an `i32`, convert it with `i32(...)`.

```text
memory_fill(16, 0, 8)
memory_copy(24, VERTS, 8)     # copy the first two f32 values as raw bytes
```

Worked examples: [`examples/lab/web_frame`](../examples/lab/web_frame.indy) (one `step()` and a byte buffer), [`examples/lab/web_particles`](../examples/lab/web_particles.indy), and [`examples/lab/web_spectrum`](../examples/lab/web_spectrum.indy).

### A frame

The usual split is: JavaScript owns the canvas and the clock, Indy owns the simulation. Keep the positions in `global mut` or in the byte buffer. Build arrays and structs when the level loads, not inside `step`.

[`lib/game.indy`](../lib/game.indy) is an ordinary module (`import game`) with `clamp`, `lerp`, and a `Vec2` whose `add`, `scale`, `dot`, and `length` are methods. A file named `game.indy` next to yours is used instead of this one.

[`lib/buffers.indy`](../lib/buffers.indy) is a module (`import buffers`) with `fill_f32`, `gain_f32`, and `peak_f32`. See the [audio buffer](../examples/lab/audio_buffer.indy), [grid buffer](../examples/lab/grid_buffer.indy), and [SIMD particle](../examples/lab/arena_particles_simd.indy) examples for ways to work with arena buffers.

### Threads

`memory 1..N shared` makes the memory one that several threads use at once: the page or Node program starts workers that each run the same module over it. Every thread has an instance of its own, with its own globals, structs, lists and arena; the memory is the only thing they have in common. A shared memory needs a maximum, so it is written with `..`. [HOST.md](HOST.md#threads) starts the workers and says what a browser page needs.

Threads agree through memory. Pass byte offsets and lengths, and rebuild a slice in each thread with `slice_f32(offset, length)` (there is one for every slice type). It panics if the slice would reach past the memory. Then use atomics, so two threads never act on half of each other's work:

| Operation | Behavior |
|---|---|
| `atomic_load_i32(ptr)`, `atomic_store_i32(ptr, v)` | Read or write four bytes as one step. |
| `atomic_add_i32(ptr, v)`, `_sub`, `_and`, `_or`, `_xor`, `_swap` | Change the value as one step, and give the value it had before. |
| `atomic_cas_i32(ptr, expected, replacement)` | Writes `replacement` only if the value is `expected`, as one step, and gives the value it had. |
| `atomic_wait_i32(ptr, expected, timeout_ns)` | Sleeps while the value is `expected`, until another thread calls `atomic_notify` here or the timeout passes (`-1` waits for ever). Gives 0 when woken, 1 if the value was not `expected`, 2 on a timeout. |
| `atomic_notify(ptr, count)` | Wakes up to `count` threads waiting at `ptr`, and gives how many it woke. |
| `atomic_fence()` | Orders the memory reads and writes before it before those after it. |

Each has an `i64` twin on eight bytes, such as `atomic_add_i64` and `atomic_wait_i64`; `atomic_notify` and `atomic_fence` work for both. The address must be a multiple of the size, four or eight, or the program traps. A program without `shared` can use atomics too, but nothing can wake a wait there, and the main thread of a browser page is not allowed to wait at all.

A common pattern hands out work through a counter, so a thread that finishes early takes more:

```text
memory 1..64 shared

const NEXT: i32 = 0      # the next row no thread has taken
const ROWS: i32 = 64     # where the rows start

fn shade(row: i32)
  store_i32(ROWS + row * 4, row * row)

export fn work(thread: i32, rows: i32)
  mut row = atomic_add_i32(NEXT, 1)
  while row < rows
    shade(row)
    row = atomic_add_i32(NEXT, 1)
```

The [swarm](../examples/lab/web_swarm.indy) finds its forces this way, 64 particles at a time, on every core.

### More memories

A named `memory` line adds a memory beside the main one. A named memory keeps data apart: a bug that writes past the end of one cannot spoil the other. JavaScript gets each one as its own `WebAssembly.Memory`, exported under its name. `memory64` makes a memory whose addresses are `i64`, for buffers past 4 GiB.

```indy
memory 1
memory scratch 1..16     # exported as "scratch"
memory64 big 1..131072   # up to 8 GiB, addressed with i64

export fn stash(n: i32)
  scratch.copy_in(0, 0, n)              # n bytes from the main memory
  scratch.store_i32(n, n)

export fn far(i: i64) -> f64
  big.store_f64(i * 8, 1.5)
  big.load_f64(i * 8)
```

Code reaches a named memory through methods on its name. They have the same meanings as the main memory's builtins:

| Method | Behavior |
|---|---|
| `scratch.load_i32(p)`, `scratch.store_i32(p, v)` | A load or store, for every type `load_*` and `store_*` have: `i32`, `u32`, `i64`, `u64`, `f32`, `f64`, `i8`, `u8`, `i16`, `u16`. |
| `scratch.size()`, `scratch.grow(pages)` | Like `memory_size` and `memory_grow`. |
| `scratch.fill(dst, byte, n)`, `scratch.copy(dst, src, n)` | Like `memory_fill` and `memory_copy`, inside this memory. |
| `scratch.copy_in(dst, src, n)` | Copies `n` bytes from the main memory at `src` into this one at `dst`. |
| `scratch.copy_out(dst, src, n)` | Copies `n` bytes from this memory at `src` into the main memory at `dst`. |
| `scratch.atomic_add_i32(p, v)` | An [atomic](#threads), for every one but `atomic_fence`: loads, stores, read-modify-writes, `atomic_cas_*`, `atomic_wait_*` and `atomic_notify`. `atomic_fence()` orders every memory, so it has no named form. |
| `scratch.view_f32(p)` | A [view](#memory-views) of this memory, for every type `view_*` has. Its type is `scratch.view_f32`. |
| `scratch.slice_f32(offset, length)` | A [slice](#checked-slices) of this memory at a byte offset, for every slice type. It panics if the slice would reach past the memory. Its type is `scratch.slice_f32`. |

A view or slice of a named memory works like one of the main memory: index it, take `.len`, `.sub` and `s[a..b]`, loop over it, and load vectors from it with `f32x4_load`. Every access goes to its memory. Its type says which memory that is, so a function that takes a `scratch.slice_f32` cannot be given a `slice_f32` of the main memory by mistake:

```indy
memory scratch 1..16

fn total(samples: scratch.slice_f32) -> f32
  mut sum: f32 = 0.0
  for x in samples
    sum += x
  sum

export fn mean(offset: i32, n: i32) -> f32
  total(scratch.slice_f32(offset, n)) / f32(n)
```

In a `memory64` memory, addresses, sizes, page counts and byte counts are `i64`. The one exception is the count for `copy_in` and `copy_out`: it has the narrower of the two memories' types, so it is `i32` unless both are `memory64`. With a [`memory64` main memory](#memory), the main memory's side of `copy_in` and `copy_out` is an `i64` address. A `memory64` memory has no views or slices, since they hold 32-bit offsets. The arena works on the main memory only.

A named memory can be `shared` too, so that [threads](#threads) see it: `memory counts 1..4 shared`. It needs a maximum, like a shared main memory, and the main memory, if there is one, must be shared as well, so that every thread sees the same data in both. A `memory64` memory cannot be shared yet. Threads coordinate through a named memory's own atomics:

```indy
memory 1..16 shared
memory counts 1..2 shared

export fn tally(thread: i32, n: i32)
  for i in 0..n
    counts.atomic_add_i32(4 * (i % 8), 1)
```

A name cannot be one that a function, global or module in the file already has. A local variable of the same name hides the memory.

Engines added these late. Multiple memories need Chrome 120, Firefox 125 or Node 26. `memory64` needs Chrome 133, Firefox 134 or Node 26. A program that declares neither runs where it did before.

## Calling JavaScript, and being called

`extern fn` declares a function that JavaScript provides. The default Wasm import module is `"env"`. You can name another one with `extern "module" fn`.

```text
extern fn now_ms() -> f64
extern "canvas" fn width() -> i32

extern fn
  draw(x, y: i32)
  play(note: i32)
```

Parameter and result types on an `extern fn` must be a number type, `bool`, `string`, or `Extern`. JavaScript sees a `u32` or `u64` as the same bits read as signed, the way WebAssembly passes them: `4294967295` arrives as `-1`. Use `x >>> 0` or `BigInt.asUintN(64, x)` on the JavaScript side to read it as unsigned. Results can also be omitted. The host has to pass a function of that name when it instantiates the module, or instantiation fails.

`Extern` is an opaque JavaScript value (`externref`). Indy can receive one, hold it, and pass it back. It cannot inspect it.

A function value can cross too. An Indy function reaches JavaScript as a plain JS function, and a JS function reaches Indy as a function value. One that came from JavaScript goes back as the same function, so `removeEventListener` still finds it. What a function value takes and gives can be any of those types, a plain enum (a number), or a struct or array: JavaScript holds a struct as an opaque object it can keep and pass back, not look inside, just as with an exported function that returns one. A JavaScript function that should give a `Point` and gives something else stops the program with a TypeError. A function value cannot take or give another function value or a tuple.

```text
extern fn every(ms: i32, tick: fn(f64))
extern fn easing(name: string) -> fn(f64) -> f64

export fn adder(n: i32) -> fn(i32) -> i32
  fn(x) => x + n
```

The calls go through the `"indy:fn"` import module, which `load` in `src/indy-runtime.js` and the loaders in `src/host.js` supply. Code that instantiates the module itself passes `functionValueImports().module` as `"indy:fn"`, and calls `bind(instance)` on the same object afterwards. A module that uses `catch_panic` also imports `"indy:panic"`: pass `panicImports` from `src/indy-runtime.js`.

### Waiting for JavaScript: extern async fn

`extern async fn` declares a JavaScript function that returns a promise, such as one that fetches a file. Indy calls it like any other function and gets the value the promise resolves to. While the promise is pending, the Indy code waits, and JavaScript goes on running.

```indy
extern async fn fetch_text(url: string) -> string
extern async fn sleep(ms: i32)

export fn word_count(url: string) -> i32
  let text = fetch_text(url)
  sleep(100)
  text.split(" ").len
```

An exported function that can reach such a call, directly or through other functions, returns a promise to JavaScript, so the caller writes `await word_count(url)`. Exports that cannot wait stay plain functions. A promise that rejects is a panic at the call, and `catch_panic` catches it.

A function value that JavaScript calls, such as an event handler, can wait as well, and JavaScript then gets a promise from it. That goes by the function's type: if one function value of a type can wait, JavaScript gets a promise from every function value of that type. A global's starting value cannot wait, because the module starts before anything can be awaited: compute it in a function instead. This uses JavaScript Promise Integration, which Chrome 137 and Node 26 have and Firefox and Safari do not yet. On those a module with `extern async fn` fails to load with a message that says so. A module without one loads everywhere. [HOST.md](HOST.md#waiting-for-javascript) has the details.

`export fn` is the opposite direction: JavaScript can call it. `fn main` is exported even without the keyword.

`src/indy-stdlib.js` holds `now_ms`, the time. It is not linked unless the host passes it in; the matching `extern fn` line is in that file as `indyStdlibExterns`. The math is built in (see [Integer builtins](#integer-builtins)). Details and `memViews` are in [HOST.md](HOST.md).

## Warnings

Some code compiles but is likely a mistake. The compiler says so and makes the module anyway: `warning:` on the command line, an underline in the editor.

| Warning | Why |
|---|---|
| this Result is not looked at | `save()` on a line of its own hides an error. Use `?` or `match`, or `let _ = save()` to ignore it on purpose. |
| this value is not used, this comparison does nothing | `x + 1` or `x == 2` on a line of its own. The second was often meant as `x = 2`. |
| this never runs | Code after `return`, `break`, `continue` or `panic`. |
| this loop never runs | A range of written numbers that goes the wrong way: `3..0` counts up. Write `2..=0 by -1`. |
| this match does nothing for Green | A `match` on an enum with no arm for that variant. Add one, or `_ => pass`. |
| this arm is never reached | The arms before it take every value it could. |
| this default is never used | The left side of the `??` has a type that is never missing. |
| 'size' has no value yet here | A variable's starting value reads one that is written further down, which is not set by then. |
| 'samples' is from before arena_reset() | A slice or view made before the reset, and used after it. Its memory is handed out again, so it may hold something else. The compiler sees this within one function; a slice kept in a struct or global is yours to watch. |
| 'total' is never used | A name for a value nothing reads. Remove it, or write `_` in its place: `let _ = f()`, `Circle(_)`. Loop variables and parameters are left alone, and so is a name that starts with `_`. |
| 'total' is set, but nothing reads it | Every line with it only stores into it. |
| 'n' never changes | It is a `mut` that could be a `let`. |
| the function 'area' is never used | Nothing in the file uses a function, struct, enum, type, const, variable or import, and it is not `pub` or `export`. |
| this is 1000000000000, which no i32 holds | `1000000 * 1000000` on written `i32` numbers wraps around. Write `i64(1000000) * 1000000`, or give the `let` the type `i64`. |
| i32 has 32 bits, so this shifts by 8 | `1 << 40` wraps the count around. Shift an `i64`: `i64(1) << 40`. |
| x ?? 0 + n is x ?? (0 + n) | `m.find(k) ?? 0 + 1` adds the 1 to the 0 alone. Write `(m.find(k) ?? 0) + 1`. |
| 9 / 5 of whole numbers is 1 | `/` on two `i32` drops the rest. Write `9.0 / 5.0`, or `c * 9 / 5`. |
| nothing is done with what .upper() gives | `s.upper()`, `xs.sorted()` and `xs.map(f)` leave `s` and `xs` as they are. Write `s = s.upper()`, `xs.sort()`, `xs.each(f)`. |
| both sides are the same | `x == x`, or `x = x`, which sets it to itself. Often `self.x = x` was meant. |
| a u32 is never below 0 | `u >= 0` is always true. Count down on an `i32`. |
| this is always true: a value is never both | `x != 1 or x != 2`. Write `x not in [1, 2]`. |
| this is never reached: line 3 asks the same | An `elif` with the condition of a branch above it. |
| the key "a" is in this Map twice | `[("a", 1), ("a", 2)]` as a `Map` keeps the last value. |
| ^ is exclusive or | `2 ^ 3` is `1`. A power is `2 ** 3`. |
| this puts the character's number in the text | `text + s[i]` adds `97`, not `a`. Write `chr(s[i])`, or `"\{s[i]}"` for the number on purpose. |
| no Node can be made | A struct whose field needs another of the same struct first. Write `next: Node?`. |

## Mistakes the compiler names directly

The compiler checks every function, and reports the first mistake in each, so one run shows them all. A mistake in how a struct or a function's parameters are written stops it sooner, because the rest depends on them.

| You wrote | What it means |
|---|---|
| A tab character | Indent with spaces. |
| `x = 1` when `x` is `let` | Use `mut x`, or `const` is never assignable. |
| `x = 1` with no `let` or `mut` before | A variable is made with `mut x = 1`; `=` alone only changes one. |
| `if 1` | The condition must be `true` or `false`, not a number. |
| `1 + 1.0` | `i32` and `f64` are different types. Pick one. |
| `n.value` when `n` is `Node?` | Use `if let` or `??` first. |
| `memory` missing | `load_*`, `store_*`, and views need a `memory` line. |
| An unknown name | It is misspelled, or it was declared in a block that has ended. |
| `inc(x)` when `inc` takes `mut x` | Write `inc(mut x)`, and declare `x` with `mut`. |
| `a + b` with a `u32` and an `i32` | Number types do not mix. The message names the conversion, such as `u32(b)`. |
| `K[0] = 1` for a const array | Const arrays are read-only. Copy into a `mut` array first. |
| `s.length` or `s.len()` | The length is the field `.len`, for strings, arrays, slices and lists. A hint shows a field as `.len` and a method as `.push()`. |
| `1 < x < 10` | Comparisons do not chain. Write `1 < x and x < 10`. |
| `2 \| 3 => ...` in a `match` | Separate the values with commas: `2, 3 => ...`. |
| `f(x, times = 2)` | A named argument takes a colon: `times: 2`. |
| `fn helper(...)` inside a function | Functions are declared at the top level. Inside one, name a lambda: `let helper = fn(x: i32) -> i32 => x * 2`. |
| `assert x == 1`, `print "hi"` | These are functions: `assert(x == 1)`. |
| `i = 5` inside `for i in ...` | The loop owns `i`. Copy it, or count with `while`. |
| `"\q"` | An unknown escape. The message lists the ones there are. |
| `s[0] == "a"` | Indexing a string gives a character's number. Compare with `'a'`. |

The message starts with `line:column:` so an editor can jump there.
