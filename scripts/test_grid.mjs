#!/usr/bin/env node
/**
 * Every case of a kind, where a fuzzer tries some of them at random:
 *
 * - each library method on values of each type. Every result is turned back
 *   into which of three sample values it holds, so each type must print what
 *   i32 prints.
 * - each update (+=, **=, ++ ...) of each place that keeps a value, in each
 *   number type, against JavaScript's answer, and how often the parts of the
 *   place are worked out: once.
 * - a value of each type written in each place that says its type.
 * - each kind of pattern in each construct that takes one, with a value it
 *   matches and one it does not.
 * - each kind of loop body over each thing a loop walks.
 *
 * Each type is one program, with a function for each case. The plain, fast
 * and small builds must all print it.
 */
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const failures = [];
let cases = 0;

/** What each case of a program prints, by build. */
async function outputs(name, head, bodies) {
  const names = [...bodies.keys()];
  const functions = names.map((n, i) => `fn case${i}()\n${indent(bodies.get(n))}\n`).join("\n");
  const source = `${head}\n${functions}\nfn main()\n${names.map((_, i) => `  print("=${i}")\n  case${i}()\n`).join("")}`;
  const results = [];
  for (const optimize of [false, true, "size"]) {
    const got = new Map();
    try {
      const built = compile(source, { optimize });
      let lines;
      const instance = await instantiateIndy(built.bytes, (text) => (/^=\d+$/.test(text) ? got.set(names[text.slice(1)], (lines = [])) : lines.push(String(text))), built.neededEnv);
      runMain(instance);
    } catch (e) {
      const line = source.split("\n")[(e.span?.line ?? 0) - 1] ?? "";
      failures.push(`${name}, ${optimize || "plain"}: ${e.message}\n    ${line.trim()}`);
    }
    results.push(got);
  }
  return results;
}

const indent = (text) => text.replace(/^(?=.)/gm, "  ");
/** Text with the names T, A, B and C replaced. */
const fill = (text, names) => text.replace(/\b[TABC]\b/g, (n) => names[n] ?? n);

function check(name, results, want) {
  for (const got of results) for (const [key, expected] of want) {
    cases++;
    const lines = got.get(key)?.join("\n");
    if (lines !== undefined && lines !== expected) failures.push(`${name}, ${key}:\n    got  ${lines}\n    want ${expected}`);
  }
}

const DECLS = `
struct Point
  n: i32
  s: string
struct Real
  x: f64
struct Wrap[X]
  x: X
enum Color
  Red
  Green
  Blue
enum Shape
  One(n: i32)
  Two(s: string, m: i32?)
`;

/** Each type, three values of it in order, and what the type has. */
const TYPES = [
  [`i32`, [`1`, `2`, `3`], `hash order`],
  [`i64`, [`-5000000000`, `2`, `5000000000`], `hash order`],
  [`u32`, [`1`, `2`, `4000000000`], `hash order`],
  [`u64`, [`1`, `2`, `18446744073709551615`], `hash order`],
  [`f32`, [`-0.5`, `0.25`, `1.5`], `hash order`],
  [`f64`, [`-1e300`, `0.0`, `0.1`], `hash order`],
  [`string`, [`"a"`, `"ab"`, `"b"`], `hash order`],
  [`(i32, string)`, [`(1, "a")`, `(1, "b")`, `(2, "a")`], `hash order`],
  [`(f64, (i64, bool))`, [`(0.5, (1, true))`, `(0.5, (2, false))`, `(0.75, (0, true))`], `hash`],
  [`Point`, [`Point(1, "a")`, `Point(1, "b")`, `Point(2, "a")`], `hash`],
  [`Real`, [`Real(0.5)`, `Real(1.5)`, `Real(2.5)`], `hash`],
  [`Color`, [`Color.Red`, `Color.Green`, `Color.Blue`], `hash`],
  [`Shape`, [`Shape.One(1)`, `Shape.One(2)`, `Shape.Two("a", null)`], `hash`],
  [`i32?`, [`null`, `Some(1)`, `Some(2)`], `hash`],
  [`string?`, [`null`, `Some("a")`, `Some("b")`], `hash`],
  [`Point?`, [`null`, `Some(Point(1, "a"))`, `Some(Point(2, "a"))`], `hash`],
  [`List[i32]`, [`[1].to_list()`, `[1, 2].to_list()`, `[2].to_list()`], ``],
  [`Wrap[i64]`, [`Wrap(1)`, `Wrap(2)`, `Wrap(5000000000)`], `hash`],
];

const ANY = [
  `print(xs.index_of(c))`,
  `print(xs.contains(c))`,
  `let y = xs.copy()
y[0] = c
print("\\{y == xs} \\{xs == xs.copy()} \\{y != xs}")`,
  `let y = xs.copy()
y.dedup()
print(tags(y))`,
  `print(tags(xs.map(fn(x) => x)))`,
  `print(tags(xs.reversed()))`,
  `print(tags(xs.filter(fn(x) => x == b)))`,
  `print(opt(xs.find(fn(x) => x == c)))`,
  `print(opt(xs.find(fn(x) => x != b)))`,
  `print(xs.count(fn(x) => x == a))`,
  `print("\\{xs.any(fn(x) => x == c)} \\{xs.all(fn(x) => x == c)}")`,
  `print(xs.find_index(fn(x) => x == c))`,
  `let (p, q) = xs.partition(fn(x) => x == b)
print("\\{tags(p)} \\{tags(q)}")`,
  `print(tags(xs.take_while(fn(x) => x != c)))`,
  `print(tags(xs.skip_while(fn(x) => x != c)))`,
  `print(tags(xs.take(2)) + tags(xs.skip(4)) + tags(xs.repeat(2)))`,
  `print(xs.chunks(4).map(tags))`,
  `print(xs.windows(4).map(tags))`,
  `print(xs.zip(xs.reversed()).map(fn(p) => tag(p.0) * 10 + tag(p.1)))`,
  `print(xs.enumerate().map(fn(p) => p.0 * 10 + tag(p.1)))`,
  `let y = xs.copy()
y.fill(c)
y.swap(0, 1)
y.push(a)
y.insert(1, b)
print("\\{tag(y.remove(0))} \\{tags(y)} \\{tag(y.pop())} \\{opt(y.try_pop())}")`,
  `let y = xs.copy()
y.retain(fn(x) => x != b)
y.reverse()
y.extend(xs)
y.truncate(5)
print(tags(y))`,
  `print("\\{tag(xs.first())} \\{tag(xs.last())} \\{tag(xs[2])} \\{tag(xs.get_or(9, c))}")`,
  `print(tags(xs.flat_map(fn(x) => [x, a].to_list())))`,
  `print(tags(xs.filter_map(fn(x) => if x == b then None else Some(x))))`,
  `print(tag(xs.reduce(a, fn(s, x) => if x == c then x else s)))`,
  `let y = xs.to_array()
print("\\{tags(y.to_list())} \\{y.len}")`,
  `print("\\{tags(xs[1..3])} \\{tags([..xs, c, ..xs[4..]])}")`,
  `match xs
  [f, .., l] => print("\\{tag(f)} \\{tag(l)}")
  _ => print("none")`,
  `for i, x in xs
  print("\\{i}\\{tag(x)}")`,
  `let e = List[T]()
print("\\{opt(e.try_pop())} \\{e.len} \\{tags(e)}")`,
  `print("\\{a == a} \\{a == b} \\{b != c}")`,
  `mut z = a
let f = fn()
  z = c
f()
print(tag(z))`,
  `let p = (a, c)
let (q, r) = p
print("\\{tag(q)} \\{tag(r)} \\{p == (a, c)} \\{p == (a, b)}")`,
  `let o: Option[T] = Some(b)
print("\\{opt(o)} \\{o.is_some()} \\{tag(o.unwrap_or(c))} \\{opt(o.filter(fn(x) => x == c))} \\{opt(o.map(fn(x) => c))}")`,
  `let r: Result[T, string] = Ok(b)
let e: Result[T, string] = Err("x")
print("\\{tag(r.unwrap())} \\{tag(e.unwrap_or(c))} \\{opt(r.ok())} \\{e.unwrap_err()} \\{r == Ok(b)} \\{r == e}")`,
  `let r: Result[i32, T] = Err(b)
match r
  Ok(_) => print("no")
  Err(q) => print(tag(q))`,
  `print(xs.contains(b) and b in xs and c not in xs[..2])`,
  `let bx = Held(c)
bx.v = a
bx.xs.push(b)
print("\\{tag(bx.v)} \\{tags(bx.xs)}")`,
  `let m: Map[i32, T] = [(1, a), (2, c)]
m[3] = b
m.remove(1)
print("\\{tags(m.values())} \\{opt(m.find(1))} \\{tag(m.get_or(9, b))} \\{tag(m[2])} \\{m == m.copy()}")`,
  `let m: Map[i32, List[T]] = xs.group_by(fn(x) => tag(x) % 2)
print("\\{tags(m[0])} \\{tags(m[1])}")`,
];

const WITH_HASH = [
  `let s = xs.to_set()
print("\\{s.len} \\{tags(s.values())} \\{s.has(c)} \\{s.remove(c)} \\{s.has(c)} \\{s.add(c)} \\{s.add(c)}")`,
  `let m = Map[T, i32]()
for x in xs
  m[x] = m.get_or(x, 0) + 1
print("\\{tags(m.keys())} \\{m.values()} \\{m[b]} \\{m.has(c)} \\{m.remove(a)} \\{m.has(a)} \\{m.len}")`,
  `print("\\{hash(a) == hash(a)} \\{hash(b) != hash(c)}")`,
  `let s: Set[T] = [a, b], u: Set[T] = [b, c]
print("\\{tags(s.union(u).values())} \\{tags(s.intersect(u).values())} \\{tags(s.difference(u).values())} \\{s == u} \\{a in s} \\{c in s}")`,
  `let m = Map[T, T]()
m[a] = b
m[a] = c
m[b] = a
for k, v in m
  print("\\{tag(k)}\\{tag(v)}")
print(m.count(fn(k, v) => k != v))`,
  `print(tags(xs.to_map(fn(x) => (x, tag(x))).keys()))`,
];

const WITH_ORDER = [
  `print("\\{tags(xs.sorted())} \\{tag(xs.min())} \\{tag(xs.max())}")`,
  `let y = xs.copy()
y.sort()
print("\\{tags(y)} \\{y.binary_search(c)}")`,
  `print("\\{a < b} \\{b < a} \\{b <= b} \\{c > b} \\{a >= c}")`,
  `print("\\{tag(max(a, c))} \\{tag(min(b, c))} \\{tag(clamp(a, b, c))}")`,
  `print(tags(xs.sorted_by(fn(p, q) => p > q)))`,
  `print(tags(xs.sorted_by_key(fn(x) => x)))`,
  `print("\\{tag(xs.min_by_key(fn(x) => x))} \\{tag(xs.max_by_key(fn(x) => (x, 1)))}")`,
];

async function libraryGrid() {
  const head = `${DECLS}
struct Held
  v: T
  xs: List[T] = []
fn tag(x: T) -> i32
  let all: List[T] = [A, B, C]
  all.index_of(x)
fn tags(xs: List[T]) -> string => xs.map(tag).to_str()
fn opt(x: Option[T]) -> string
  match x
    Some(v) => str(tag(v))
    None => "-"
`;
  const start = "let a: T = A, b: T = B, c: T = C\nlet xs: List[T] = [b, a, c, a, b, b]\n";
  let want;
  for (const [T, [A, B, C], has] of TYPES) {
    const names = { T, A, B, C };
    const bodies = new Map();
    for (const body of [...ANY, ...(has.includes("hash") ? WITH_HASH : []), ...(has.includes("order") ? WITH_ORDER : [])]) bodies.set(body, fill(start + body, names));
    const results = await outputs(`the library with ${T}`, fill(head, names), bodies);
    want ??= new Map([...results[0]].map(([key, lines]) => [key, lines.join("\n")]));
    check(`the library with ${T}`, results, [...want].filter(([key]) => bodies.has(key)));
  }
}

const NUMBERS = { i32: ["7", "3"], i64: ["7", "3"], u32: ["7", "3"], u64: ["7", "3"], f32: ["7.5", "1.5"], f64: ["7.5", "1.5"], string: ['"a"', '"b"'] };

/** a, updated with b, as text. */
function updated(op, a, b, T) {
  if (T === "string") return "ab";
  const number = T[0] === "f" ? Number : BigInt;
  const [x, y] = [number(a), number(b)];
  const one = number(1);
  return String({ "+=": () => x + y, "-=": () => x - y, "*=": () => x * y, "/=": () => x / y, "%=": () => x % y, "**=": () => x ** y, "&=": () => x & y, "|=": () => x | y, "^=": () => x ^ y, "<<=": () => x << y, ">>=": () => x >> y, ">>>=": () => x >> y, "++": () => x + one, "--": () => x - one }[op]());
}

/** Each place: what makes it, how the update names it, and how it is read back. */
const PLACES = {
  local: ["mut x: T = A", "x", "x"],
  field: ["let h = Held(A)", "h.v", "h.v"],
  "field of a call": ["let h = Held(A)", "same(h).v", "h.v"],
  array: ["let xs: T[] = [B, A]", "xs[at(1)]", "xs[1]"],
  list: ["let xs: List[T] = [B, A]", "xs[at(1)]", "xs[1]"],
  "list with a capital": ["let Xs: List[T] = [B, A]", "Xs[at(1)]", "Xs[1]"],
  map: ['let m: Map[string, T] = [("k", A)]', 'm[key("k")]', 'm["k"]'],
  "field in a list": ["let hs: List[Held] = [Held(B), Held(A)]", "hs[at(1)].v", "hs[1].v"],
  "field in a map": ["let m: Map[i32, Held] = [(1, Held(A))]", "m[at(1)].v", "m[1].v"],
  "list in a list": ["let xs: List[List[T]] = [[A]]", "xs[at(0)][at(0)]", "xs[0][0]"],
  "list in a field": ["let h = Held(B, [B, A])", "same(h).xs[at(1)]", "h.xs[1]"],
  tuple: ["mut t: (T, i32) = (A, 1)", "t.0", "t.0"],
  "tuple in a tuple": ["mut t: (i32, (i32, T)) = (1, (2, A))", "t.1.1", "t.1.1"],
  "tuple in a list": ["let xs: List[(i32, T)] = [(1, B), (2, A)]", "xs[at(1)].1", "xs[1].1"],
  "tuple in a list with a capital": ["let Xs: List[(i32, T)] = [(1, B), (2, A)]", "Xs[at(1)].1", "Xs[1].1"],
  "tuple in a map": ["let m: Map[i64, (T, i32)] = [(1, (A, 2))]", "m[1].0", "m[1].0"],
  "tuple in a field": ["let h = Held(B, [], (1, A))", "same(h).pair.1", "h.pair.1"],
  global: ["best = A", "best", "best"],
  "tuple in a global": ["ends = (A, 1)", "ends.0", "ends.0"],
  "global of a module": ["mo.g = A", "mo.g", "mo.g"],
  captured: ["mut x: T = A\nlet see = fn() => x", "x", "see()"],
};

/** Where the update stands. */
const STANDS = [(u) => u, (u) => `if at(0) == 0 then ${u}`, (u) => `match at(0)\n  0 => ${u}\n  _ => pass`, (u) => `for _ in 0..1\n  ${u}`, (u) => `let go = fn()\n  ${u}\ngo()`];

async function updateGrid() {
  const head = `
module mo
  pub mut g: T = B
struct Held
  v: T
  xs: List[T] = []
  pair: (i32, T)? = null
mut calls = 0
mut best: T = B
mut ends: (T, i32) = (B, 1)
fn at(i: i32) -> i32
  calls++
  i
fn key(s: string) -> string
  calls++
  s
fn same(h: Held) -> Held
  calls++
  h
fn val(x: T) -> T => x
fn amount(x: i32) -> i32 => x
`.replace("pair: (i32, T)? = null", "pair: (i32, T) = (0, ZERO)");
  for (const [T, [A, B]] of Object.entries(NUMBERS)) {
    const names = { T, A, B };
    const zero = { string: '""', f32: "0.0", f64: "0.0" }[T] ?? "0";
    const ops = T === "string" ? ["+="] : ["+=", "-=", "*=", "/=", "%=", "++", "--", ...(T[0] === "f" ? [] : ["**=", "&=", "|=", "^=", "<<=", ">>=", ">>>="])];
    const bodies = new Map();
    const want = new Map();
    let turn = 0;
    for (const [place, [make, target, read]] of Object.entries(PLACES)) for (const op of ops) {
      const stand = STANDS[turn++ % STANDS.length];
      const update = op === "++" || op === "--" ? target + op : `${target} ${op} ${["**=", "<<=", ">>=", ">>>="].includes(op) ? "amount" : "val"}(B)`;
      const key = `${place} ${op}`;
      const does = stand(update);
      bodies.set(key, fill(`calls = 0\n${make}\n${does}\nprint("\\{${read}} \\{calls}")`, names));
      want.set(key, `${updated(op, A.replaceAll('"', ""), B, T)} ${(does.match(/\b(at|key|same)\(/g) ?? []).length}`);
    }
    check(`updates of ${T}`, await outputs(`updates of ${T}`, fill(head, names).replace("ZERO", zero), bodies), want);
  }
}

/** A type, a value that only fits it when the type is known, and another value. */
const WRITTEN = [
  [`i64`, `5000000000`, `7`],
  [`u32`, `4000000000`, `7`],
  [`f32`, `0.1`, `2.5`],
  [`i64?`, `5000000000`, `null`],
  [`(i64, f32)`, `(5000000000, 0.1)`, `(1, 2.0)`],
  [`List[i64]`, `[5000000000]`, `[]`],
  [`Map[string, i64]`, `[("a", 5000000000)]`, `[]`],
  [`Set[u32]`, `[4000000000]`, `[]`],
  [`i64[]`, `[5000000000]`, `[]`],
  [`(i32, i64?)`, `(1, 5000000000)`, `(2, null)`],
  [`Result[i64, string]`, `Ok(5000000000)`, `Err("x")`],
  [`List[(i64, f32)]`, `[(5000000000, 0.1)]`, `[]`],
  [`List[i64?]`, `[5000000000, null]`, `[null]`],
  [`Pair`, `Pair(5000000000, 0.1)`, `Pair(1, 2.0)`],
  [`Wrap[i64]`, `Wrap(5000000000)`, `Wrap(1)`],
  [`fn(i64) -> i64`, `fn(x) => x + 5000000000`, `fn(x) => 1`],
  [`Named`, `Dog("a")`, `Cat(1)`],
  [`Named?`, `Dog("a")`, `null`],
  [`List[Named]`, `[Dog("a"), Cat(1)]`, `[]`],
  [`(i32, Named)`, `(1, Dog("a"))`, `(1, Cat(1))`],
  [`Map[string, Named]`, `[("k", Dog("a"))]`, `[]`],
  [`Result[Named, string]`, `Ok(Dog("a"))`, `Err("x")`],
  [`Wrap[Named]`, `Wrap(Dog("a"))`, `Wrap(Cat(1))`],
  [`fn(i64) -> Named`, `fn(_) => Dog("a")`, `fn(_) => Cat(1)`],
];

/** Places that say the type T of the value V written there. */
const WANTED = {
  "let": `let r: T = V`,
  "in ( )": `let r: T = (V)`,
  "if": `let r: T = if yes then V else W`,
  "else": `let r: T = if not yes then W else V`,
  "an if block": `let r: T = if yes
  V
else
  W`,
  "an arm": `let r: T = match k
  1 => W
  _ => V`,
  "an arm block": `let r: T = match k
  1 => W
  _
    let _ = 1
    V`,
  "assignment": `mut r: T = W
r = V`,
  "assignment of an if": `mut r: T = W
r = if yes then V else W`,
  "result": `let r = give()`,
  "field": `let r = Held(V).v`,
  "field with an if": `let r = Held(if yes then V else W).v`,
  "argument": `let r = take(V)`,
  "argument with an if": `let r = take(if yes then V else W)`,
  "named argument": `let r = take(v: V)`,
  "lambda": `let f: fn() -> T = fn() => V
let r = f()`,
  "lambda with a type": `let f = fn() -> T => V
let r = f()`,
  "lambda block": `let f = fn() -> T
  if yes
    return V
  W
let r = f()`,
  "??": `let o: T? = null
let r = o ?? V`,
  "Some": `let o: T? = Some(V)
let r = o.unwrap()`,
  "T?": `let o: T? = V
let r = o.unwrap()`,
  "Ok": `let o: Result[T, i32] = Ok(V)
let r = o.unwrap()`,
  "list": `let o: List[T] = [V, W]
let r = o[0]`,
  "push": `let o = List[T]()
o.push(V)
let r = o[0]`,
  "list item": `let o: List[T] = [W]
o[0] = V
let r = o[0]`,
  "tuple": `let o: (i32, T) = (1, V)
let r = o.1`,
  "tuple item": `let o: List[(i32, T)] = [(1, W)]
o[0].1 = V
let r = o[0].1`,
  "map": `let o: Map[i32, T] = [(1, V)]
let r = o[1]`,
  "map item": `let o = Map[i32, T]()
o[1] = V
let r = o[1]`,
  "get_or": `let o = Map[i32, T]()
let r = o.get_or(1, V)`,
  "global": `let r = top`,
  "if let": `let o: T? = V
let r: T = if let q = o then q else W`,
  "field set": `let h = Held(W)
h.v = V
let r = h.v`,
  "variant": `let r: T = match Kept.Full(V)
  Full(q) => q
  Empty => W`,
  "generic struct": `let r = Wrap[T](V).x`,
  "copy with": `let r = Held(..Held(W), v: V).v`,
  "names": `let (r, _): (T, i32) = (V, 1)`,
  "unwrap_or": `let o: T? = null
let r = o.unwrap_or(V)`,
  "spread": `let e: List[T] = []
let o: List[T] = [..e, V]
let r = o[0]`,
  "repeat": `let o: List[T] = [V].repeat(2)
let r = o[1]`,
  "array": `let o: T[] = [V, V]
let r = o[1]`,
};

async function wantedGrid() {
  for (const [T, V, W] of WRITTEN) {
    const put = (text) => text.replace(/\b[TVW]\b/g, (n) => ({ T: T.startsWith("fn") ? `(${T})` : T, V, W })[n]);
    const head = put(`${DECLS}
interface Named
  fn name(self) -> string
  fn to_str(self) -> string
struct Dog
  s: string
fn Dog.name(self) -> string => self.s
fn Dog.to_str(self) -> string => "dog \\{self.s}"
struct Cat
  n: i32
fn Cat.name(self) -> string => "cat"
fn Cat.to_str(self) -> string => "cat \\{self.n}"
struct Pair
  a: i64
  b: f32
struct Held
  v: T
enum Kept
  Full(v: T)
  Empty
mut top: T = V
fn give() -> T => V
fn take(v: T) -> T => v
`);
    const show = T.startsWith("fn") ? "print(r(1))" : "print(r)";
    const bodies = new Map();
    for (const [place, body] of Object.entries(WANTED)) {
      if (T.endsWith("?") && body.includes("T?")) continue;
      bodies.set(place, `mut yes = true, k = 3\n${put(body)}\n${show}`);
    }
    const results = await outputs(`a ${T} where one is wanted`, head, bodies);
    const plain = results[0].get("let")?.join("\n");
    check(`a ${T} where one is wanted`, results, [...bodies.keys()].map((place) => [place, plain]));
  }
}

/** A type, a pattern, what to show of what it names, a value it matches, what that shows, and a value it does not match. */
const PATTERNS = [
  [`i32`, `5`, `"y"`, `5`, `y`, `6`],
  [`i32`, `1..5`, `"y"`, `4`, `y`, `5`],
  [`i32`, `1..=5`, `"y"`, `5`, `y`, `6`],
  [`i32`, `..0`, `"y"`, `-1`, `y`, `0`],
  [`i32`, `7..`, `"y"`, `7`, `y`, `6`],
  [`i32`, `1, 3`, `"y"`, `3`, `y`, `2`],
  [`i32`, `-2`, `"y"`, `-2`, `y`, `2`],
  [`i32`, `K`, `"y"`, `42`, `y`, `41`],
  [`i64`, `5000000000`, `"y"`, `5000000000`, `y`, `705032704`],
  [`u32`, `4000000000`, `"y"`, `4000000000`, `y`, `5`],
  [`u64`, `18446744073709551615`, `"y"`, `18446744073709551615`, `y`, `0`],
  [`bool`, `true`, `"y"`, `1 < 2`, `y`, `1 > 2`],
  [`string`, `"a"`, `"y"`, `"a"`, `y`, `"b"`],
  [`string`, `"a", "b"`, `"y"`, `"b"`, `y`, `"c"`],
  [`i32`, `'x'`, `"y"`, `'x'`, `y`, `'z'`],
  [`i32?`, `Some(n)`, `n`, `Some(3)`, `3`, `null`],
  [`i32?`, `None`, `"y"`, `null`, `y`, `Some(1)`],
  [`i32?`, `Some(3)`, `"y"`, `Some(3)`, `y`, `Some(4)`],
  [`i32?`, `Some(1..=3)`, `"y"`, `Some(3)`, `y`, `null`],
  [`string?`, `Some(s)`, `s`, `Some("q")`, `q`, `null`],
  [`i32?`, `Some(1), None`, `"y"`, `null`, `y`, `Some(4)`],
  [`Color`, `Color.Green`, `"y"`, `Color.Green`, `y`, `Color.Red`],
  [`Color`, `Green`, `"y"`, `Color.Green`, `y`, `Color.Blue`],
  [`Color`, `Red, Green`, `"y"`, `Color.Red`, `y`, `Color.Blue`],
  [`Shape`, `One(n)`, `n`, `Shape.One(3)`, `3`, `Shape.Two("a", null)`],
  [`Shape`, `Two(s, Some(m))`, `s + str(m)`, `Shape.Two("a", Some(4))`, `a4`, `Shape.Two("a", null)`],
  [`Shape`, `Two`, `"y"`, `Shape.Two("a", null)`, `y`, `Shape.One(1)`],
  [`Shape`, `One(n), Two(_, Some(n))`, `n`, `Shape.Two("a", Some(6))`, `6`, `Shape.Two("a", null)`],
  [`Shape`, `Two("a", _)`, `"y"`, `Shape.Two("a", null)`, `y`, `Shape.Two("b", null)`],
  [`Result[i32, string]`, `Ok(n)`, `n`, `Ok(3)`, `3`, `Err("x")`],
  [`Result[i32, string]`, `Err(s)`, `s`, `Err("x")`, `x`, `Ok(1)`],
  [`(i32, string)`, `(1, s)`, `s`, `(1, "a")`, `a`, `(2, "a")`],
  [`(i32, (i64, bool))`, `(n, (_, true))`, `n`, `(8, (1, true))`, `8`, `(8, (1, false))`],
  [`(i32?, i32?)`, `(Some(a), Some(b))`, `a + b`, `(Some(1), Some(2))`, `3`, `(Some(1), null)`],
  [`Point`, `Point(1, s)`, `s`, `Point(1, "a")`, `a`, `Point(2, "a")`],
  [`List[i32]`, `[]`, `"y"`, `[]`, `y`, `[1]`],
  [`List[i32]`, `[a, b]`, `a * 10 + b`, `[1, 2]`, `12`, `[1]`],
  [`List[i32]`, `[a, ..]`, `a`, `[7, 2, 3]`, `7`, `[]`],
  [`List[i32]`, `[.., z]`, `z`, `[7, 2, 3]`, `3`, `[]`],
  [`List[i32]`, `[1, ..r]`, `r`, `[1, 2, 3]`, `[2, 3]`, `[2]`],
  [`List[i32]`, `[a, .., 9]`, `a`, `[1, 5, 9]`, `1`, `[9]`],
  [`string[]`, `["x", s]`, `s`, `["x", "w"]`, `w`, `["y", "w"]`],
  [`Tree`, `Node(Leaf(a), Leaf(b))`, `a + b`, `Tree.Node(Tree.Leaf(1), Tree.Leaf(2))`, `3`, `Tree.Leaf(1)`],
  [`Point?`, `Some(Point(n, _))`, `n`, `Some(Point(4, "a"))`, `4`, `null`],
  [`List[(i32, i32)]`, `[(a, _), ..]`, `a`, `[(3, 4)]`, `3`, `[]`],
  [`i32`, `n if n > 3`, `n`, `4`, `4`, `3`],
  [`Shape`, `One(n) if n > 3`, `n`, `Shape.One(4)`, `4`, `Shape.One(3)`],
];

/** Each construct that takes a pattern. */
const TAKES = {
  "match": `match x
  PAT => print("yes \\{SHOW}")
  _ => print("no")`,
  "match as a value": `let r = match x
  PAT => "yes \\{SHOW}"
  _ => "no"
print(r)`,
  "arm with a block": `match x
  PAT
    print("yes \\{SHOW}")
  _
    print("no")`,
  "if let": `if let PAT = x
  print("yes \\{SHOW}")
else
  print("no")`,
  "if let as a value": `print(if let PAT = x then "yes \\{SHOW}" else "no")`,
  "if let after and": `if x == x and let PAT = x and yes()
  print("yes \\{SHOW}")
else
  print("no")`,
  "let else": `let PAT = x else
  print("no")
  return
print("yes \\{SHOW}")`,
  "while let": `mut hit = false
while let PAT = x
  print("yes \\{SHOW}")
  hit = true
  break
if not hit
  print("no")`,
  "in a tuple": `match (0, x)
  (0, PAT) => print("yes \\{SHOW}")
  _ => print("no")`,
  "in Some": `let o: Option[T] = Some(x)
match o
  Some(PAT) => print("yes \\{SHOW}")
  _ => print("no")`,
  "in a list": `let o: List[T] = [x]
match o
  [PAT] => print("yes \\{SHOW}")
  _ => print("no")`,
  "read by a lambda": `match x
  PAT
    let f = fn() => "yes \\{SHOW}"
    print(f())
  _ => print("no")`,
};

async function patternGrid() {
  const head = `${DECLS}
const K = 42
enum Tree
  Leaf(v: i32)
  Node(l: Tree, r: Tree)
fn yes() -> bool => true
`;
  const bodies = new Map();
  const want = new Map();
  for (const [T, pattern, show, match, shown, other] of PATTERNS) for (const [taker, body] of Object.entries(TAKES)) {
    // Two patterns for one arm, and a test after one, are for the arms of a match.
    const arms = pattern.includes(" if ") || /^[^([]+, |\), /.test(pattern);
    if (arms && !body.startsWith("match x") && !body.startsWith("let r = match x")) continue;
    for (const [value, expected] of [[match, `yes ${shown}`], [other, "no"]]) {
      const key = `${pattern}, ${taker}, ${value}`;
      const code = body.replace("PAT", () => pattern).replace("SHOW", () => show).replace(/\bT\b/g, () => T);
      bodies.set(key, `let x: ${T} = ${value}\n${code}`);
      want.set(key, expected);
    }
  }
  check("patterns", await outputs("patterns", head, bodies), want);
}

/** What a loop needs first, what it walks, the values that gives, and whether it gives them without an index. */
const WALKED = [
  [``, `0..5`, `0 1 2 3 4`],
  [``, `0..=4`, `0 1 2 3 4`],
  [``, `0..5 by 2`, `0 2 4`],
  [``, `5..0`, ``],
  [``, `4..=0 by -1`, `4 3 2 1 0`],
  [``, `4..-1 by -2`, `4 2 0`],
  [`let low = 3`, `low - 3..low + 2`, `0 1 2 3 4`],
  [`let k = -1`, `3..0 by k`, `3 2 1`],
  [`let r = 1..4`, `r`, `1 2 3`],
  [`let r = 1..4`, `r.rev()`, `3 2 1`],
  [`let a: i64 = 5000000000`, `a..a + 3`, `5000000000 5000000001 5000000002`, true],
  [`let u: u32 = 4294967293`, `u..4294967295`, `4294967293 4294967294`, true],
  [`let u: u64 = 18446744073709551613`, `u..=18446744073709551615`, `18446744073709551613 18446744073709551614 18446744073709551615`, true],
  [``, `2147483645..=2147483647`, `2147483645 2147483646 2147483647`],
  [`let xs = [7, 8, 9]`, `xs`, `7 8 9`],
  [`let xs: List[i32] = [7, 8, 9]`, `xs`, `7 8 9`],
  [`let xs: List[i32] = [7, 8, 9]`, `xs[1..]`, `8 9`],
  [`let xs = [7, 8, 9]`, `xs[..2]`, `7 8`],
  [`let xs: List[i32] = []`, `xs`, ``],
  [`let xs: List[i32] = [7, 8, 9]`, `xs.map(fn(x) => x * 2)`, `14 16 18`],
  [`let xs: List[i32] = [7, 8, 9]`, `xs.filter(fn(x) => x != 8)`, `7 9`],
  [`let xs: List[i32] = [7, 8, 9]`, `xs.reversed()`, `9 8 7`],
  [`let s: Set[i32] = [3, 1, 3]`, `s`, `3 1`, true],
  [`let s: Set[i32] = [3, 1]`, `s.values()`, `3 1`],
  [`let m: Map[i32, i32] = [(4, 5), (6, 7)]`, `m.keys()`, `4 6`],
  [`let m: Map[i32, i32] = [(4, 5), (6, 7)]`, `m.values()`, `5 7`],
  [``, `"a-b"`, `97 45 98`],
  [``, `"a b c".split(" ")`, `a b c`],
  [``, `[1.5, 2.5]`, `1.5 2.5`],
  [`let xs: List[string] = ["p", "q"]`, `xs`, `p q`],
  [``, `[Color.Red, Color.Green]`, `Red Green`],
  [``, `up(3)`, `0 1 2`],
  [``, `Lists([4, 5].to_list()).xs`, `4 5`],
];

/** A loop over ITEMS, and what it prints for the values xs. */
const LOOPS = [
  [`for x in ITEMS
  print(x)`, (xs) => xs],
  [`for i, x in ITEMS
  print("\\{i}:\\{x}")`, (xs) => xs.map((x, i) => `${i}:${x}`)],
  [`mut count = 0
for _ in ITEMS
  count++
print(count)`, (xs) => [xs.length]],
  [`for i, x in ITEMS
  if i == 1
    break
  print(x)
print("end")`, (xs) => [...xs.slice(0, 1), "end"]],
  [`for i, x in ITEMS
  if i == 1 then continue
  print(x)`, (xs) => xs.filter((_, i) => i !== 1)],
  [`outer: for x in ITEMS
  for j in 0..3
    if j == 1 then continue outer
    print("\\{x}\\{j}")`, (xs) => xs.map((x) => `${x}0`)],
  [`outer: for x in ITEMS
  for j in 0..3
    if j == 1 then break outer
    print("\\{x}\\{j}")`, (xs) => xs.slice(0, 1).map((x) => `${x}0`)],
  [`let fs = List[fn() -> string]()
for i, x in ITEMS
  fs.push(fn() => "\\{i}\\{x}")
for f in fs
  print(f())`, (xs) => xs.map((x, i) => `${i}${x}`)],
  [`let fs = List[fn() -> i32]()
for x in ITEMS
  mut c = 0
  fs.push(fn() -> i32
    c++
    c
  )
  fs[0]()
for f in fs
  print(f())`, (xs) => xs.map((_, i) => (i ? 1 : xs.length + 1))],
  [`let f = fn() -> string
  for i, x in ITEMS
    if i == 1 then return "\\{x}"
  "none"
print(f())`, (xs) => [xs[1] ?? "none"]],
  [`for x in ITEMS
  for i, y in ITEMS
    if i > 0 then break
    print("\\{x}\\{y}")`, (xs) => xs.map((x) => `${x}${xs[0]}`)],
  [`for x in ITEMS
  let t = match "\\{x}"
    "8" => continue
    "9" => break
    _ => "ok"
  print(t)`, (xs) => (xs.includes("9") ? xs.slice(0, xs.indexOf("9")) : xs).filter((x) => x !== "8").map(() => "ok")],
  [`for x in ITEMS
  let r = catch_panic(fn() -> i32
    if "\\{x}" == "8"
      panic("p")
    1
  )
  print(r.is_ok())`, (xs) => xs.map((x) => x !== "8")],
  [`mut c = 0
let g = fn() -> i32
  c++
  0
for x in ITEMS
  g()
print(c)`, (xs) => [xs.length]],
];

async function loopGrid() {
  const head = `${DECLS}
struct Lists
  xs: List[i32]
struct Up
  n: i32
  at: i32
fn up(n: i32) -> Up => Up(n, 0)
fn Up.next(self) -> i32?
  if self.at == self.n
    return null
  self.at++
  self.at - 1
`;
  const bodies = new Map();
  const want = new Map();
  for (const [first, items, values, noIndex] of WALKED) for (const [loop, prints] of LOOPS) {
    if (noIndex && /for i, \w+ in ITEMS/.test(loop)) continue;
    const key = `${first}, ${loop.replaceAll("ITEMS", () => items)}`;
    bodies.set(key, `${first}\n${loop.replaceAll("ITEMS", () => items)}`.trim());
    want.set(key, prints(values ? values.split(" ") : []).join("\n"));
  }
  check("loops", await outputs("loops", head, bodies), want);
}

await libraryGrid();
await updateGrid();
await wantedGrid();
await patternGrid();
await loopGrid();

if (failures.length) {
  console.error(failures.slice(0, 20).join("\n"));
  console.error(`\n${failures.length} of ${cases} cases failed`);
  process.exit(1);
}
console.log(`ok  ${cases} cases: library methods, updates, values where a type is known, patterns and loops`);
