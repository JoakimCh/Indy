# What to add next

The compiler is the largest Indy program there is: 25,900 lines. These are the places where its code is longer or harder to read than it should be, and what would fix them, best first. The numbers are counts in `selfhost/`.

## Features

### 1. Several `if let` in a row

57 places have an `if let` directly inside another, only to reach the next value.

```
# now
if let Struct(name) = t
  if let def = ctx.structs.find(name)
    if let tpl = def.template and tpl.name == "$std.Option"
      return tpl.args[0]

# then
if let Struct(name) = t and let def = ctx.structs.find(name) and let tpl = def.template and tpl.name == "$std.Option"
  return tpl.args[0]
```

A line may break after `and`, so long ones stay readable. The same in `while let` and in `if` expressions. It builds on `if let ... and cond`, which exists.

### 2. `value is Variant`

42 `if let` bind nothing, and 5 end in `then true else false`: they only ask which variant a value is.

```
# now
let is_struct = if let Struct(_) = left then true else false
if let Slice(_, _) = t

# then
let is_struct = left is Struct
if t is Slice
```

It gives a `bool` and names nothing; `if let` stays the way to take a value apart. `is not` is its opposite.

### 3. `.name` for a small lambda

45 `if let` expressions only read a field of something that may be missing.

```
# now
let wide = if let m = ctx.main_memory then m.wide else false
let names = def.fields.map(fn(f) => f.name)

# then
let wide = ctx.main_memory.map(.wide) ?? false
let names = def.fields.map(.name)
```

`.name` where a function is wanted means `fn(x) => x.name`, and `.name()` calls a method. Not `m?.wide`: `?` already means "leave the function if this is missing", so `m?.wide` has a meaning today.

### 4. Imports that fit on the screen

293 import lines, 28 of them longer than 120 characters, the longest 1,193.

```
from node import *
from types import (
  Type, type_name, type_equals,
  is_int, is_float,
)
```

Both forms: brackets for a list over several lines, and `*` for a module's public names. Two modules with the same name is an error at the place that uses it, and the editor still shows where a name is from.

### 5. Smaller ones

- **Spread in a list:** `[first, ..rest]`, as `..base` in a struct.
- **`return`, `break` and `continue` as a match arm's value:** `None => return -1`.
- **`any`, `all`, `count` and `find` on `Set` and `Map`,** which only `List` has.

## Better code with what is there

- **Methods for making instructions.** 1,043 lines say `body.push(ins.get(x))`. A `Code` struct with methods makes that `body.get(x)`, `body.i32(1)`, `body.call(f)`. This would change the look of the emitters more than any feature here.
- **`unwrap()` instead of stand-ins.** 43 lines say `stmt.b ?? stmt` where `b` is always there. If it ever is not, the compiler goes on with the wrong node; `stmt.b.unwrap()` stops at the mistake.
- **The checker as a struct.** 66 functions take `env: Env, ctx: Ctx`, and 297 lines pass them on. As methods of a `Checker` that holds both, calls lose two arguments.
- **One word for nothing.** `None` 648 times, `null` 325 times, for the same thing. `null` for values, `None` in patterns.

## Looked at, and not proposed

- **Bare variants outside patterns,** `kind == Call` for `K.Call`. A short enum name costs two letters, and a bare one can clash with a local.
- **`x => x + 1` for lambdas.** `fn(x) => x + 1` is clear, and `.name` covers the shortest ones.
- **A test for null that narrows a field,** `if n.next != null`. Any call in between may change the field, so it would be wrong or fail for reasons hard to see. `if let next = n.next` is as short.

## Order

1 and 2 first: they touch the most code and need nothing else. Then a new seed, and `selfhost/` moves to them. Then the `Code` methods, 3, 4, and the smaller ones, with one more seed at the end.
