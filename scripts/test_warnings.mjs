#!/usr/bin/env node
/**
 * What compiles but is likely a mistake: the warnings a program gives, each
 * at its line, and once however the program is built. No test, example or
 * library file has one, apart from those listed.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "../src/indy.js";

const root = fileURLToPath(new URL("..", import.meta.url));

/** The program's warnings are these: [line, pattern]. */
function warns(what, source, expected) {
  for (const optimize of [false, true, "size"]) {
    const { warnings } = compile(source, { optimize, tests: true });
    const got = warnings.map((w) => `${w.line}: ${w.message}`);
    assert.equal(got.length, expected.length, `${what}: ${JSON.stringify(got)}`);
    for (const [i, [line, pattern]] of expected.entries()) {
      assert.equal(warnings[i].line, line, `${what}: ${got[i]}`);
      assert.match(warnings[i].message, pattern, what);
      // One that starts with a name points at that name.
      const [, name] = /^'([^']+)'/.exec(warnings[i].message) ?? [];
      if (name) assert.ok(source.split("\n")[line - 1].startsWith(name, warnings[i].col - 1), `${what}: ${got[i]} is not at column ${warnings[i].col}`);
    }
  }
}

// The names a pattern gives, each at its place.
warns("names in patterns", `enum Shape
  Rect(w: i32, h: i32)
  Dot

fn main()
  let (a, b) = (1, 2)
  let some: i32? = 5
  if let c = some
    print("there")
  let d = some else return
  mut e = some else return
  match Shape.Dot
    Rect(f, g) => print("rect")
    Dot => print("dot")
  mut h = some else return
  print(h)
`, [[6, /^'a' is never used/], [6, /^'b' is never used/], [8, /^'c' is never used/], [10, /^'d' is never used/], [11, /^'e' is never used/],
  [13, /^'f' is never used/], [13, /^'g' is never used/], [15, /^'h' never changes/]]);

const enums = `enum Color
  Red
  Green
  Blue
`;

warns("a default that is never used", `fn at(s: string?, t: string) -> string
  print(s ?? t)
  t ?? "none"

fn main()
  print(at("a", "b"))
`, [[3, /never used: string/]]);

warns("a Result nobody looks at", `fn save() -> Result[i32, string]
  Err("full")
fn main()
  save()
  let _ = save()
  if let Ok(n) = save()
    print(n)
`, [[4, /this Result is not looked at/]]);
warns("a value that goes nowhere", `fn main()
  mut x = 1
  x == 2
  x + 1
  [x]
  x
  let xs = [1].to_list()
  xs.pop()
  x = 3
  print(x)
`, [[3, /comparison does nothing; to store a value, write =/], [4, /value is not used/], [5, /value is not used/], [6, /value is not used/]]);
warns("code that never runs", `fn f(n: i32) -> i32
  return n
  print(1)
  print(2)
fn main()
  for i in 0..3
    if i == 1
      continue
      print(i)
    print(f(i))
  panic("end")
  print(3)
`, [[3, /never runs/], [9, /never runs/], [12, /never runs/], [4, /never runs/]].sort((a, b) => a[0] - b[0]));
warns("a match that skips a variant", `${enums}fn main()
  let c = Color.Red
  match c
    Red => print("red")
  match c
    Red => print("red")
    _ => pass
  match c
    Red, Green => print("red")
    Blue => pass
`, [[7, /does nothing for Green, Blue; add an arm, or _/]]);
warns("an arm that is never reached", `${enums}fn name(c: Color) -> string
  match c
    Red => "red"
    Green => "green"
    Red => "again"
    Blue => "blue"
    _ => "other"
fn main()
  print(name(Color.Red))
  match 3
    1 => print("one")
    2, 1 => print("two")
    _ => print("other")
  match Some(4)
    Some(n) if n > 5 => print("big")
    Some(n) => print(n)
    None => print("none")
`, [[9, /never reached: an arm before it/], [11, /never reached: the ones before it cover every Color/], [16, /never reached/]]);
warns("a struct that cannot be made", `struct A
  b: B
struct B
  a: A
struct Fine
  next: Fine?
  all: Fine[]
fn main()
  print(1)
`, [[1, /no A can be made: its field b needs a B, which needs an A/]]);
warns("a character that is two units", `fn main()
  for c in "a😀"
    if c == '😀'
      print(1)
  let s = "😀"
  print(s[0] == '😀')
  print(s.chars()[0] == '😀')
`, [[3, /takes two of a string's units/], [6, /takes two of a string's units/]]);
warns("a generic function, once for all its copies", `fn show[T](x: T)
  1 + 1
  print(x)
fn main()
  show(1)
  show("a")
`, [[2, /value is not used/]]);

// A last line may have been meant as the result.
warns("a result without its type", `fn twice(n: i32) => n * 2

fn main()
  twice(2)
`, [[1, /says its type: write -> i32 after its/]]);

// A syntax error in each item is told, not only the first; past a bracket
// nobody closed there is nothing to read.
const places = (source) => {
  try {
    compile(source);
  } catch (e) {
    return e.errors.map((x) => `${x.span?.line ?? x.line}`);
  }
  return [];
};
assert.deepEqual(places("fn a()\n  let x = = 3\n\nstruct P\n  x i32\n\nfn empty()\nfn ok()\n  print(1)\n\nfn main()\n  print(1 +)\n"), ["2", "5", "8", "12"]);
assert.deepEqual(places("fn a(\n  print(1)\n\nfn main()\n  print(1 +)\n").length, 1);

// On an error the warnings are there too.
assert.throws(() => compile("fn main()\n  1 + 1\n  nope()\n"), (e) => e.errors.length === 1 && e.warnings.length === 1);

// `pass` is a name like any other when the program has one.
warns("a function named pass", `fn pass(n: i32) -> i32
  n
fn main()
  print(pass(3))
`, []);

// A variable's start that reads one set after it.
warns("a variable read before its start", `mut b: i32 = a.len + n + first()
mut a: string = "x\\{1 + 1}"
mut n: i32 = 3
mut me: i32 = me + 1
let f: fn() -> i32 = fn() => last
let last: i32 = first() + n

fn first() -> i32 => last

fn main()
  print(b + me + f())
`, [[1, /'a' has no value yet here: variables start in the order they are written, so put it above this one/], [4, /'me' has no value yet here: this is what gives it one/]]);

// A slice from before arena_reset().
const arena = (body) => `memory 1..4\nfn main()\n  if not arena_init(1)\n    return\n${body}`;
warns("a slice used after a reset", arena(`  let a = arena_i32(4)
  let b = a[1..3]
  let v = view_f32(arena_alloc(16, 4))
  a[0] = 1
  arena_reset()
  print(a.len)
  print(a[0])
  print(a[1])
  b[0] = 2
  v[0] = 1.0
`), [[11, /'a' is from before arena_reset/], [13, /'b' is/], [14, /'v' is/]]);
warns("a slice allocated again", arena(`  mut a = arena_i32(4)
  mut b = arena_i32(4)
  arena_reset()
  a = arena_i32(4)
  a[0] = 1
  if a.len > 2
    b = a
  b[0] = 1
  let c = slice_i32(0, 4)
  if a[0] == 5
    arena_reset()
    return
  a[0] = 2
  arena_reset()
  c[0] = 1
  for a in 0..3
    print(a)
`), []);
warns("a slice from the round before", arena(`  let a = arena_i32(4)
  for i in 0..3
    a[0] = i
    let b = arena_i32(4)
    b[0] = i
    arena_reset()
  while true
    a[1] = 1
    arena_reset()
    break
`), [[7, /'a' is from before/]]);

warns("names nothing uses", `from geo import area
module geo
  pub fn area(n: i32) -> i32 => n
  fn hidden() -> i32 => 2
enum E
  A(x: i32, y: i32)
  B
struct Idle
  x: i32
const K = 3
fn helper() -> i32 => 1
fn bump(mut n: i32)
  n += 1
interface Loud
  fn shout(self) -> string => "AH"
fn i32.half(self) -> i32 => self / 2
fn main()
  let a = 1
  mut b = 2
  mut c = 3
  print(c)
  b = 4
  mut d = 3
  bump(mut d)
  match E.A(1, 2)
    A(x, y) => print(x)
    B => pass
  let (p, q) = (1, 2)
  print(q)
  for i in 0..2
    print("x")
  mut t = (1, 2)
  t.0 = 4
  print(t)
  if let z = Some(3)
    print("z")
  let _spare = 1
  let _ = helped()
  mut n = 0
  let add = fn(k: i32) => n += k
  add(3)
  print(n)
fn helped() -> i32 => 4.half()
`, [[1, /import 'area' is never used/], [4, /function 'hidden' is never used/], [8, /struct 'Idle' is never used/], [10, /const 'K' is never used/],
  [11, /function 'helper' is never used/], [18, /'a' is never used; remove it, or name it _/], [19, /'b' is set, but nothing reads it/], [20, /'c' never changes/],
  [26, /'y' is never used; write _ in its place/], [28, /'p' is never used/], [35, /'z' is never used/]]);
warns("a name in braces shows nothing", `fn main()
  let n = 1
  let who = "you"
  print("n is \${n}, hi {who}")
`, [[2, /'n' is never used: a string shows its value with \\\{n\}/], [3, /shows its value with \\\{who\}/]]);
warns("a file with nothing to start it has nothing unused", `const SIDE = 3
fn area(n: i32) -> i32
  let twice = n * 2
  n * n
`, [[3, /'twice' is never used/]]);
warns("a range that goes the wrong way", `fn main()
  let xs = [1, 2]
  for i in 3..0
    print(i)
  for i in 0..xs.len by -1
    print(i)
  for i in 1..=5 by -1
    print(i)
  for i in 5..5
    print(i)
  for i in 3..=0 by -1
    print(i)
`, [[3, /never runs: it counts up; 2..=0 by -1/], [5, /counts down from 0; xs.len - 1..=0 by -1/], [7, /never runs: it counts down; 5..=1 by -1/]]);
warns("a range with an end below zero", `fn main()
  for i in 3..-2
    print(i)
  for i in -5..-3 by -1
    print(i)
  for i in -5..-3
    print(i)
`, [[2, /never runs: it counts up; 2..=-2 by -1/], [4, /never runs: it counts down; -4..=-5 by -1/]]);
warns("a lambda that only calls itself", `fn main()
  let go = fn(n: i32)
    if n > 0
      go(n - 1)
  let used = fn(n: i32)
    if n > 0
      used(n - 1)
  used(3)
`, [[2, /'go' is never used/]]);
warns("a sum of written numbers past 32 bits", `const K = 31
fn main()
  print(1_000_000 * 1_000_000)
  let big: i64 = 1_000_000 * 1_000_000
  print(big + i64(1000000) * 1000000)
  print(K * 100000000)
  print(u32(100000) * 100000)
`, [[3, /this is 1000000000000, which no i32 holds, so it becomes -727379968/], [6, /this is 3100000000/]]);
warns("a shift past the bits of its type", `fn main()
  print(1 << 40)
  let a: i64 = 1 << 40
  print(a >> 64)
  let u = u32(7)
  mut m = u >> 32
  m <<= 33
  print(m)
  print(1 << 31)
`, [[2, /i32 has 32 bits, so this shifts by 8; an i64 has 64/], [4, /i64 has 64 bits, so this shifts by 0$/], [6, /u32 has 32 bits, so this shifts by 0; a u64/], [7, /shifts by 1/]]);
warns("consts past 32 bits", `const A = 65536 * 65536
const D: i64 = 65536 * 65536
const E = 1 << 40
const F: i64 = 1 << 40
const T = [65536 * 65536, 1]
let g = 65536 * 65536
fn main()
  print((A, D, E, F, T[0], g))
`, [[1, /this is 4294967296/], [3, /shifts by 8/], [5, /this is 4294967296/], [6, /this is 4294967296/]]);
warns("a sum after ??", `fn main()
  let m = Map[string, i32]()
  let n = 3
  m["a"] = m.find("a") ?? 0 + 1
  m["b"] = m.find("a") ?? 0 - n
  m["c"] = (m.find("a") ?? 0) + 1
  m["d"] = m.find("a") ?? n + 1
  m["e"] = m.find("a") ?? 10 - n
  let s: string? = null
  print(s ?? "" + "x")
  print(m)
`, [[4, /x \?\? 0 \+ n is x \?\? \(0 \+ n\)/], [5, /0 - n/], [10, /gets nothing added/]]);
warns("a division of written whole numbers", `const HALF = 1 / 2
const DOZENS = 144 / 12
fn main()
  let c = 100
  print(c * (9 / 5) + HALF + DOZENS)
  print(c * 9 / 5)
  print(1.0 / 2.0)
  print(8 / 2)
`, [[1, /1 \/ 2 of whole numbers is 0, without the rest; 1.0 \/ 2.0 is 0.500/], [5, /9 \/ 5 of whole numbers is 1/]]);
warns("a line that only looks", `struct Bag
  items: List[i32]
fn Bag.sorted(self) -> i32 => self.items.len
fn main()
  mut s = "abc"
  s.upper()
  s = s.trim()
  let xs = [3, 1].to_list()
  xs.sorted()
  xs.map(fn(x) => x + 1)
  xs.filter(fn(x) => x > 1)
  xs.reversed()
  xs.pop()
  xs.sort()
  Bag(xs).sorted()
  print("\\{xs} \\{s}")
`, [[6, /\.upper\(\) gives, and it changes nothing; a string does not change/], [9, /\.sort\(/], [10, /\.each\(f\)/], [11, /\.retain\(f\)/], [12, /\.reverse\(\)/]]);
warns("a test whose answer is known", `struct P
  x: i32
fn low[T: Ord](a, b: T) -> bool => a < b
fn main()
  mut p = P(1)
  p.x = p.x
  mut n = [1, 2].len
  n = n
  let u = u32(n)
  let f = f64(n)
  print([n == n, p.x < p.x, f == f, n in 0..=n, u in 0..5, u == 0, u > 0, low(n, n)])
  print([u >= 0, u < 0, 0 <= u, 0 > u])
  print([n != 1 or n != 2, n == 1 and n == 2, n == 1 or n == 2, n != 1 and n != 2, n != 1 or p.x != 2])
  let s = "a"
  print(s != "a" or s != "b")
`, [[6, /sets \.x to itself/], [8, /sets n to itself/], [11, /always true/], [11, /always false/], [12, /never below 0, so this is always true/], [12, /always false/], [12, /always true/], [12, /always false/], [13, /always true: a value is never both; x not in/], [13, /always false: .*x in/], [15, /always true/]]);
warns("the same condition or key twice", `fn next() -> i32 => 1
fn f(n: i32, s: string) -> i32
  if n == 1
    return 1
  elif n == 2 or s == "a"
    return 2
  elif n == 1
    return 3
  if next() == 1
    return 4
  elif next() == 1
    return 5
  if n == 3 then 6 elif n == 4 then 7 elif n == 3 then 8 else 9
fn main()
  let m: Map[string, i32] = [("a", 1), ("b", 2), ("a", 3)]
  let k: Map[i32, i32] = [(1, 1), (2, 1), (1, 1)]
  print("\\{m} \\{k} \\{f(1, "a")}")
`, [[7, /line 3 asks the same/], [13, /line 13 asks the same/], [15, /key "a" is in this Map twice/], [16, /key 1 is/]]);
warns("^ for a power", `fn main()
  let a = 10 ^ 3
  print(a ^ 3)
`, [[2, /gives 9 here; a power is 10 \*\* 3/]]);
warns("a character's number in a text", `fn main()
  let s = "abc"
  mut out = ""
  for c in s
    out += c
    out = out + chr(c)
    out += "\\{c}"
  out += s[0]
  print(out + 'a')
  print(s[1] + 1)
`, [[5, /the character's number/], [8, /the character's number/], [9, /the character's number/]]);
warns("a const only a default or a type names", `const SIDE = 3
struct Box
  w: i32 = SIDE
type Boxes = List[Box]
fn area(n: i32 = SIDE) -> i32 => n
fn main()
  let bs: Boxes = List()
  print(bs.len + area())
`, []);

// They do on purpose what a warning is about.
const ALLOWED = ["tests/lang/function_results.indy", "tests/lang/match_table.indy"];
const list = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "examples/*.indy", "tests/lang/*.indy", "tests/modules/*.indy", "lib/*.indy"], { cwd: root, encoding: "utf8" });
const found = [];
// The compiler itself: its main file brings in all the others.
for (const file of [...list.trim().split("\n"), "selfhost/compile_main.indy"]) {
  if (ALLOWED.includes(file)) continue;
  let warnings;
  try {
    ({ warnings } = compile(readFileSync(root + file, "utf8"), { file: root + file, readFile: (p) => readFileSync(p, "utf8"), tests: true, optimize: false }));
  } catch (e) {
    warnings = e.warnings ?? [];
  }
  // A test may name what it does not use: that is not what it is about.
  const all = file.startsWith("tests/") ? warnings.filter((w) => !/ is never used| never changes/.test(w.message)) : warnings;
  for (const w of all) found.push(`${w.file ?? file}:${w.line}: ${w.message}`);
}
assert.deepEqual(found, [], found.join("\n"));
console.log("the warnings are as expected");
