# What the compiler's code asked for

The compiler is the largest Indy program there is: 27,000 lines in `selfhost/`. This list came from reading it for places longer or harder to read than they should be. All of it is done, and [LANGUAGE.md](LANGUAGE.md) describes each feature.

## In the language

- **Several `let`s in a condition:** `if let Struct(name) = t and let def = structs.find(name) and def.generic`.
- **`value is Variant`** and `is not`, for asking without taking apart.
- **`.name` for a small lambda:** `people.map(.name)`.
- **Longer imports:** `from ops import *`, and names in `( )` over several lines.
- **Spread in a list:** `[first, ..rest]`.
- **Leaving in place of a value:** `return`, `break` and `continue` in a `match` arm, an `if` that gives a value, and after `??`.
- **`any`, `all`, `count` on `Set` and `Map`,** and `find` on `Set`.
- **Patterns that name the same value:** `Struct(name), Enum(name) => name`.
- **List patterns:** `[]`, `[a, 0]`, `[first, ..rest]`.
- **Parameters taken apart in a lambda:** `fn((name, n)) => n`.
- **Blocks as values:** the arms of `let x = match ...` and the branches of `let x = if ...` can be indented blocks.
- **One-line functions:** `fn square(n: i32) -> i32 => n * n`.
- **Methods on every type:** enums without values had none, and a generic method worked only on structs and enums with values.

## In the compiler's code

- **`Code`,** what the emitters write into: `body.get(x)` where it was `body.push(ins.get(x))`, 1,110 times.
- **The checker as `Env`'s methods:** `env.type_of(e)` where it was `type_of(e, env, ctx)`, 347 times.
- **`unwrap()`** where a missing node was replaced by another one. It found one place that relied on it.
- **`null` for values, `None` in patterns.**

## Looked at, and not proposed

- **Bare variants outside patterns,** `kind == Call` for `K.Call`. A short enum name costs two letters, and a bare one can clash with a local.
- **`x => x + 1` for lambdas.** `fn(x) => x + 1` is clear, and `.name` covers the shortest ones.
- **A test for null that narrows a field,** `if n.next != null`. Any call in between may change the field, so it would be wrong or fail for reasons hard to see. `if let next = n.next` is as short.
- **`m?.wide`.** `if let` in a row covers it.
