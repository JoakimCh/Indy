# Indy in an afternoon

This tutorial builds one small program, a reading list, one idea at a time. Each step is a whole program you can run. The [language guide](LANGUAGE.md) has every detail; this page is the path through it.

You need Node.js 26 or newer and this repository. Save a step as `books.indy` and run it:

```bash
node scripts/indy.mjs run books.indy
```

You can also paste any step into the [playground](https://joakimch.github.io/Indy/playground/) and press Run.

## 1. A first program

```indy
fn main()
  let title = "Dune"
  let pages = 412
  print("\{title} has \{pages} pages")
```

```output
Dune has 412 pages
```

`fn main()` is where a program starts. A block is the lines indented under it, two spaces deeper. `let` gives a name to a value. Indy works out that `title` is a `string` and `pages` is an `i32`, a 32-bit integer. `"\{...}"` puts a value into text.

## 2. Functions and types

```indy
fn hours(pages: i32, pages_per_hour: f64) -> f64
  f64(pages) / pages_per_hour

fn main()
  let h = hours(412, 40.0)
  print("about \{h:.1} hours")
  if h > 8.0
    print("a long read")
  else
    print("a weekend read")
```

```output
about 10.3 hours
a long read
```

A function names the type of each parameter and, after `->`, of its result. The last line of a function is its result, so `hours` needs no `return`. Numbers do not mix by themselves: `f64(pages)` turns the `i32` into an `f64` before it is divided. `\{h:.1}` shows one digit after the point.

## 3. Structs and methods

```indy
struct Book
  title: string
  pages: i32
  read: bool = false

fn Book.describe(self) -> string
  let mark = if self.read then "x" else " "
  "[\{mark}] \{self.title} (\{self.pages})"

fn main()
  let dune = Book("Dune", 412)
  let hobbit = Book("The Hobbit", 310)
  hobbit.read = true
  print(dune.describe())
  print(hobbit.describe())
```

```output
[ ] Dune (412)
[x] The Hobbit (310)
```

A `struct` groups values under one name. `Book("Dune", 412)` makes one; `read` has a default, so it can be left out. `fn Book.describe(self)` is a method, called with a dot. A `let` name cannot be given another book, but the book it names can change: `hobbit.read = true` works. A name you give new values, such as a counter, is `mut`.

## 4. Lists and lambdas

```indy
struct Book
  title: string
  pages: i32
  read: bool = false

fn main()
  let books: List[Book] = [
    Book("Dune", 412),
    Book("The Hobbit", 310, true),
    Book("Piranesi", 272),
  ]
  let unread = books.filter(fn(b) => not b.read)
  let pages = unread.map(fn(b) => b.pages).reduce(0, fn(sum, p) => sum + p)
  print("\{unread.len} unread, \{pages} pages to go")
  for b in books
    print("\{b.title:<12} \{b.pages:>4}")
```

```output
2 unread, 684 pages to go
Dune          412
The Hobbit    310
Piranesi      272
```

A `List` grows as you add to it; `[...]` makes one when the type says `List`. `fn(b) => not b.read` is a lambda, a small function written where it is used. `filter`, `map`, and `reduce` take one each. The optimizer turns such a chain into one loop, so writing it this way costs nothing extra. `\{b.title:<12}` pads the title on the right to 12 characters, and `\{b.pages:>4}` lines numbers up on the right.

## 5. Enums and match

```indy
enum Status
  Unread
  Reading(page: i32)
  Done(stars: i32)

fn summary(s: Status) -> string
  match s
    Unread => "not started"
    Reading(page) => "on page \{page}"
    Done(stars) if stars >= 4 => "loved it"
    Done(_) => "finished"

fn main()
  let shelf = [Status.Unread, Status.Reading(120), Status.Done(5), Status.Done(2)]
  for s in shelf
    print(summary(s))
```

```output
not started
on page 120
loved it
finished
```

An `enum` is a value that is one of several variants, and a variant can carry values. A variant is made with its enum's name, `Status.Reading(120)`; in a pattern the variant's name is enough. `match` picks the first arm whose pattern fits, and names what the variant carries. `if` after a pattern is a guard. The compiler checks that every variant is handled: leave out `Unread` and it says so.

## 6. Missing values and errors

```indy
fn parse_pages(text: string) -> Result[i32, string]
  let n = text.parse_i32()?
  if n <= 0
    return Err("a book has at least one page, not \{n}")
  Ok(n)

fn find(titles: List[string], wanted: string) -> Option[i32]
  for i, t in titles
    if t == wanted
      return Some(i)
  None

fn main()
  print(parse_pages("412"))
  print(parse_pages("-3"))
  print(parse_pages("many"))
  let titles: List[string] = ["Dune", "Piranesi"]
  if let Some(i) = find(titles, "Piranesi")
    print("found at \{i}")
  print(find(titles, "Emma").unwrap_or(-1))
```

```output
Ok(412)
Err(a book has at least one page, not -3)
Err("many" is not an i32)
found at 1
-1
```

There is no exception to forget to catch. A function that can fail returns a `Result`: `Ok` with the value or `Err` with why. One that may have nothing to give returns an `Option`: `Some` or `None`. `?` takes the value out of an `Ok`, or returns the `Err` to the caller at once. `if let` runs its block only when the pattern fits.

A mistake the program cannot go on from, such as an index past the end of a list, is a panic instead. It stops the program and names the line. When one part of a program may panic and the rest should carry on, `catch_panic` runs that part and gives a `Result`:

```indy
fn main()
  let pages: List[i32] = [412, 96]
  for i in [1, 2]
    match catch_panic(fn() => pages[i])
      Ok(n) => print("book \{i}: \{n} pages")
      Err(why) => print("book \{i}: \{why}")
```

```output
book 1: 96 pages
book 2: list index 2 is outside 0..2
```

## 7. Maps

```indy
fn main()
  let words = "the cat and the hat and the bat".split(" ")
  let counts = Map[string, i32]()
  for w in words
    counts[w] = counts.get_or(w, 0) + 1
  print("the: \{counts["the"]}, and: \{counts["and"]}")
  for word, n in counts
    if n == 1
      print(word)
```

```output
the: 3, and: 2
cat
hat
bat
```

A `Map` finds a value by its key. `counts[w]` reads and writes it; `get_or` gives a fallback for a key that is not there yet. `for word, n in counts` goes through the pairs in the order the keys were first added.

## 8. Generics and interfaces

```indy
interface Sized
  fn size(self) -> i32

struct Book
  title: string
  pages: i32

fn Book.size(self) -> i32
  self.pages

struct Album
  title: string
  minutes: i32

fn Album.size(self) -> i32
  self.minutes

fn biggest[T: Sized](items: List[T]) -> T
  mut best = items[0]
  for x in items
    if x.size() > best.size()
      best = x
  best

fn main()
  let books: List[Book] = [Book("Dune", 412), Book("Emma", 474)]
  let albums: List[Album] = [Album("Blue", 36), Album("Kid A", 50)]
  print(biggest(books).title)
  print(biggest(albums).title)
```

```output
Emma
Kid A
```

`biggest[T: Sized]` works for any type `T` that has what the interface `Sized` asks for, here a `size` method. A struct does not say that it implements an interface; having the methods is enough. The compiler makes a copy of `biggest` for each type it is used with, so the call is as fast as one written by hand. A method in an interface can have a body too, for the types that have none of their own.

## 9. Tests

```indy
fn hours(pages: i32, pages_per_hour: f64) -> f64
  f64(pages) / pages_per_hour

test "an hour at 40 pages an hour"
  assert_eq(hours(40, 40.0), 1.0)

test "no pages take no time"
  assert(hours(0, 30.0) == 0.0)

fn main()
  print(hours(80, 40.0))
```

```output
2
```

A `test` block checks the code above it. `node scripts/indy.mjs test books.indy` runs each one and says `ok` or `FAIL` with the line that failed; the playground's Tests button does the same. `run` leaves the tests out, so they cost the program nothing.

## 10. From JavaScript

An Indy program is a WebAssembly module, and a page can call it. Mark what JavaScript may call with `export`, and declare what JavaScript provides with `extern`:

```text
extern fn now() -> f64

export fn reading_time(pages: i32) -> f64
  f64(pages) / 40.0

export fn on_each(f: fn(i32), n: i32)
  for i in 0..n
    f(i)
```

```bash
node scripts/indy.mjs compile books.indy -o books.wasm
```

```js
import { load } from "./src/indy-runtime.js";

const books = await load("books.wasm", { now: () => performance.now() });
console.log(books.reading_time(412)); // 10.3
books.on_each((i) => console.log(i), 3); // 0, 1, 2
```

Numbers, bools, strings, and functions cross over as themselves. [HOST.md](HOST.md) covers loading, memory, and errors with line numbers.

A JavaScript function that returns a promise, such as one around `fetch`, is declared `extern async fn`. Indy calls it like any other and waits for the answer, while the page keeps running. An export that can wait gives JavaScript a promise, so the page writes `await`:

```text
extern async fn fetch_text(url: string) -> string

export fn word_count(url: string) -> i32
  fetch_text(url).split(" ").len
```

```js
const books = await load("books.wasm", { fetch_text: async (url) => (await fetch(url)).text() });
console.log(await books.word_count("dune.txt"));
```

This needs a browser with JavaScript Promise Integration, such as Chrome 137, or Node 26.

## Where next

- The [language guide](LANGUAGE.md) has the rest: tuples, ranges, `while let`, sets, slices, modules, and arenas and SIMD for work on raw memory.
- For speed: [SIMD](LANGUAGE.md#simd) works on 16 bytes or 4 floats per instruction, [threads](LANGUAGE.md#threads) run one module on every core over a shared memory, and [named memories](LANGUAGE.md#more-memories) keep scratch data apart from the main memory, or go past 4 GiB with `memory64`.
- The [playground](https://joakimch.github.io/Indy/playground/) has examples for each part, and runs pages that use Indy.
- [EDITORS.md](EDITORS.md) sets up an editor with errors as you type, hover, rename, and formatting.
