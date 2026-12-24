#!/usr/bin/env node
/**
 * Every pair of small pieces of code in one function: each must print what it
 * prints alone, whatever stands before it, after it or around it. This is
 * where hidden locals, narrowed types and reused slots would clash.
 *
 * The suite tries two forms, one in the fast build and one in the small one.
 * --all tries every form in every build, in under a minute.
 */
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const HEAD = `memory 1..4

struct Pt
  x: i32
  y: i32 = 7

fn Pt.add(self, o: Pt) -> Pt => Pt(self.x + o.x, self.y + o.y)

fn Pt.twice(self) -> i32 => self.x * 2

struct Down
  n: i32

fn Down.next(self) -> i32?
  if self.n == 0
    return null
  self.n -= 1
  self.n

enum Sh
  Dot
  Ci(r: i32)
  Re(w: i32, h: i64)

interface Named
  fn label(self) -> string

fn Pt.label(self) -> string => "pt\\{self.x}"

mut G = 0
mut GL: List[i32] = []

fn tick() -> i32
  G += 1
  G

fn half(n: i32) -> i32? => if n % 2 == 0 then n / 2 else null

fn parse(s: string) -> Result[i32, string]
  let n = s.parse_i32()?
  Ok(n + 1)

fn inc(mut x: i32)
  x += 5

fn two(n: i32) -> (i32, string) => (n, "t\\{n}")

fn times[T](x: T, n: i32) -> List[T] => [x].repeat(n)
`;
// $ is a suffix for the names; p(x) logs; v is a value the compiler cannot see through (3).
const P = {
  let: `let a$ = v + 1\np("\\{a$}")`,
  mut: `mut a$ = v\na$ *= 2\na$++\np("\\{a$}")`,
  tuple: `let (a$, b$) = two(v)\np("\\{a$}\\{b$}")`,
  tupleset: `mut (a$, b$) = (v, 2)\n(a$, b$) = (b$, a$)\np("\\{a$} \\{b$}")`,
  struct: `let q$ = Pt(v)\nq$.y += v\np("\\{q$}")`,
  structcopy: `let q$ = Pt(..Pt(v), y: 1) + Pt(2)\np("\\{q$}")`,
  destruct: `let Pt(a$, _) = Pt(v)\np("\\{a$}")`,
  array: `let r$ = [v, 2, 5]\nr$[1] += 4\np("\\{r$}")`,
  arraynew: `let r$ = i32[v]\nfor i$ in 0..r$.len\n  r$[i$] = i$ * i$\np("\\{r$}")`,
  strarr: `let r$ = ["a", "b"]\nr$[0] += "z"\np(r$.join("+"))`,
  f32arr: `let r$: f32[] = [1.5, 2.0]\nr$[1] *= 2.0\np("\\{r$}")`,
  list: `let l$ = [v, 1].to_list()\nl$.push(9)\nl$.sort()\np("\\{l$}")`,
  pipe: `p("\\{[1, 2, v, 4].to_list().map(fn(x) => x * v).filter(fn(x) => x > 3).sum()}")`,
  pipecap: `mut n$ = 0\n[1, 2, v].to_list().each(fn(x) => n$ += x)\np("\\{n$}")`,
  map: `let m$: Map[string, i32] = [("a", v)]\nm$["b"] = 2\nm$["a"] += 1\np("\\{m$}")`,
  mapfor: `let m$: Map[i32, i32] = [(1, v), (2, 5)]\nfor k$, w$ in m$\n  p("\\{k$}\\{w$}")`,
  set: `let s$: Set[i32] = [v, 1, v]\np("\\{s$} \\{v in s$}")`,
  forrange: `for i$ in 0..v\n  p("\\{i$}")`,
  forstep: `for i$ in 10..=v by -v\n  p("\\{i$}")`,
  for64: `let e$ = i64(v)\nfor i$ in 0..e$\n  p("\\{i$}")`,
  forpairs: `for i$, x$ in [v, 8]\n  p("\\{i$}:\\{x$}")`,
  fornest: `for i$ in 0..2\n  for j$ in 0..v\n    if j$ == 1\n      continue\n    if i$ == 1 and j$ == 2\n      break\n    p("\\{i$}\\{j$}")`,
  label: `outer$: for i$ in 0..3\n  for j$ in 0..3\n    if j$ == 1\n      continue outer$\n    if i$ == 2\n      break outer$\n    p("\\{i$}\\{j$}")`,
  iter: `for d$ in Down(v)\n  p("\\{d$}")`,
  chars: `for c$ in "ab"\n  p("\\{c$ + v}")`,
  while: `mut w$ = v\nwhile w$ > 0\n  w$ -= 2\n  p("\\{w$}")`,
  whilelet: `let l$ = [1, v].to_list()\nwhile let x$ = l$.try_pop()\n  p("\\{x$}")`,
  if: `if v > 2 and v < 9\n  p("yes")\nelse\n  p("no")`,
  ifexpr: `let a$ = if v == 3 then "three" else "other"\np(a$)`,
  iflet: `if let h$ = half(v + 1)\n  p("\\{h$}")\nelse\n  p("odd")`,
  ifletenum: `let e$ = Sh.Re(v, 5000000000)\nif let Re(w$, h$) = e$\n  p("\\{w$} \\{h$}")`,
  letelse: `for i$ in [v, 8]\n  let h$ = half(i$) else continue\n  p("\\{h$}")`,
  narrow: `let o$ = half(v * 2)\nif o$ != null\n  p("\\{o$ + 1}")`,
  narrowmut: `mut o$: i32? = null\nif o$ == null\n  o$ = v\np("\\{o$ + 1}")`,
  coalesce: `mut o$ = half(v)\no$ ??= 6\np("\\{o$} \\{half(v) ?? 1}")`,
  match: `match v\n  0, 1 => p("low")\n  2..=5 => p("mid")\n  _ => p("high")`,
  matchexpr: `let a$ = match v\n  3 => 1.5\n  _ => 2.5\np("\\{a$}")`,
  matchenum: `for e$ in [Sh.Dot, Sh.Ci(v), Sh.Re(1, 2)]\n  match e$\n    Dot => p("dot")\n    Ci(r$) if r$ > 5 => p("big")\n    Ci(r$) => p("ci\\{r$}")\n    Re(w$, h$) => p("\\{i64(w$) + h$}")`,
  matchtuple: `match (v, half(v))\n  (3, Some(n$)) => p("\\{n$}")\n  (n$, None) => p("none\\{n$}")\n  _ => p("else")`,
  matchstr: `match "k\\{v}"\n  "k2" => p("two")\n  "k3" => p("three")\n  o$ => p(o$)`,
  matchlist: `match [1, v, 5]\n  [a$, ..r$, z$] => p("\\{a$}\\{r$}\\{z$}")\n  _ => p("short")`,
  result: `match parse("4\\{v}")\n  Ok(n$) => p("\\{n$}")\n  Err(e$) => p(e$)`,
  resulterr: `match parse("x")\n  Ok(n$) => p("\\{n$}")\n  Err(e$) => p(e$)`,
  lambda: `let f$ = fn(x: i32) => x + v\np("\\{f$(2)}")`,
  lambdamut: `mut c$ = v\nlet f$ = fn() -> i32\n  c$ += 1\n  c$\np("\\{f$()} \\{f$()} \\{c$}")`,
  lambdastore: `mut c$ = v\nlet fs$: List[fn() -> i32] = []\nfor i$ in 0..2\n  fs$.push(fn() => c$ * 10 + i$)\nc$ += 1\nfor f$ in fs$\n  p("\\{f$()}")`,
  mutarg: `mut a$ = v\ninc(mut a$)\np("\\{a$}")`,
  iface: `let n$: Named = Pt(v)\np(n$.label())`,
  generic: `p("\\{times("ab", 2)} \\{times(v, 2)}")`,
  global: `G += v\np("\\{G}")\nG = 0`,
  globallist: `GL.push(v)\np("\\{GL.pop()} \\{GL.len}")`,
  mem: `store_i32(16, v)\nstore_u8(20, 300)\np("\\{load_i32(16)} \\{load_u8(20)}")`,
  view: `let w$ = view_f32(64)\nw$[1] = 1.5\nw$[1] += 1.0\np("\\{w$[1]}")`,
  catch: `let c$ = catch_panic(fn() => if v == 3 then panic("boom") else 1)\np("\\{c$}")`,
  catchok: `let c$ = catch_panic(fn() => v)\np("\\{c$}")`,
  simd: `let q$ = f32x4_splat(1.5) + f32x4(1.0, 2.0, 3.0, 4.0)\np("\\{f32x4_extract_lane(q$, 2)}")`,
  i64: `let a$ = i64(v) << 33\np("\\{a$ / 7} \\{a$ % 1000}")`,
  u64: `let a$: u64 = u64(v) - 4\np("\\{a$ >> 60} \\{a$}")`,
  float: `let a$ = f64(v) / 7.0\np("\\{a$:.3} \\{f32(a$)}")`,
  pow: `mut a$ = v\na$ **= 3\np("\\{a$} \\{2.0 ** 0.5}")`,
  in: `p("\\{v in [1, 3..=4]} \\{v in 5..9} \\{tick() in [7, 1]}")\nG = 0`,
  str: `mut s$ = ""\nfor i$ in 0..v\n  s$ += "\\{i$},"\np(s$)`,
  bytes: `let b$ = Bytes()\nb$.push_uleb(300 + v)\np("\\{b$}")`,
  ignore: `let _ = tick()\nlet _ = parse("1")\np("\\{G}")\nG = 0`,
  block: `let a$ = (match v\n  3\n    let k$ = v * 2\n    k$ + 1\n  _ => 0\n)\np("\\{a$}")`,
  tryblk: `let f$ = fn(s: string) -> Result[i32, string]\n  let n$ = s.parse_i32()?\n  Ok(n$ * v)\np("\\{f$("2")} \\{f$("q")}")`,
};
const ind = (t, n = 1) => t.replace(/^(?=.)/gm, "  ".repeat(n));
const inst = (k, s) => P[k].replaceAll("$", s);
// Whether every p() of a piece is on a line of its own. G is one for all.
const nests = (k) => !/[^ \n] *p\(/.test(P[k]) && !/\bG\b|tick/.test(P[k]);
// How two pieces are put together, and what that prints, given the lines of each.
const FORMS = {
  // b after each line a prints, inside its loops, arms and branches.
  inside: [(a, b) => nests(a) ? inst(a, "1").replace(/^( *)p\(.*$/gm, (line, by) => `${line}\n${ind(inst(b, "2"), by.length / 2)}`) : inst(b, "2"), (A, B, a) => nests(a) ? A.flatMap((line) => [line, ...B]) : B],
  row: [(a, b) => `${inst(a, "1")}\n${inst(b, "2")}`, (A, B) => [...A, ...B]],
  arm: [(a, b) => `for t in 0..2\n  match t\n    0\n${ind(inst(a, "1"), 3)}\n    _\n${ind(inst(b, "1"), 3)}`, (A, B) => [...A, ...B]],
  lambda: [(a, b) => `let g = fn(k: i32)\n${ind(inst(a, "1"))}\n  if k == 1\n${ind(inst(b, "2"), 2)}\ng(1)\ng(0)`, (A, B) => [...A, ...B, ...A]],
  loop: [(a, b) => `for t in 0..2\n${ind(inst(a, "1"))}\n  if t == 0\n    continue\n${ind(inst(b, "2"))}`, (A, B) => [...A, ...A, ...B]],
  catch: [(a, b) => `let r = catch_panic(fn()\n${ind(inst(a, "1"))}\n  if v == 3\n${ind(inst(b, "2"), 2)}\n    panic("end")\n  1\n)\np("\\{r}")`, (A, B) => [...A, ...B, "Err(end)"]],
};
async function run(bodies, optimize) {
  const src = HEAD + bodies.map((b, i) => `\nfn case${i}(v: i32, p: fn(string))\n${ind(b)}\n`).join("") + `\nfn main()\n  let v = "3".parse_i32().unwrap()\n${bodies.map((_, i) => `  print("=${i}")\n  case${i}(v, fn(s) => print(s))\n`).join("")}`;
  const out = [];
  const built = compile(src, { optimize });
  const m = await instantiateIndy(built.bytes, (t) => (/^=\d+$/.test(t) ? out.push([]) : out.at(-1).push(String(t))), built.neededEnv);
  runMain(m);
  return out;
}
const names = Object.keys(P);
const alone = new Map((await run(names.map((k) => inst(k, "1")), false)).map((lines, i) => [names[i], lines]));
const all = process.argv.includes("--all");
const tries = all ? Object.keys(FORMS).flatMap((form) => [false, true, "size"].map((optimize) => [form, optimize])) : [["inside", true], ["lambda", "size"]];
let cases = 0;
const failures = [];
for (const [form, optimize] of tries) for (const a of names) {
  const [make, want] = FORMS[form];
  const report = (b, text) => failures.push(`${form}, ${a} and ${b}, ${optimize || "plain"}: ${text}`);
  const compare = (b, got) => {
    cases++;
    const wanted = want(alone.get(a), alone.get(b), a).join("|");
    if (got.join("|") !== wanted) report(b, `got ${got.join("|")}, want ${wanted}`);
  };
  try {
    (await run(names.map((b) => make(a, b)), optimize)).forEach((got, i) => compare(names[i], got));
  } catch {
    // One at a time, to see which.
    for (const b of names) {
      try { compare(b, (await run([make(a, b)], optimize))[0]); } catch (e) { report(b, e.message); }
    }
  }
}
for (const f of failures.slice(0, 20)) console.log(`FAIL ${f}`);
if (failures.length > 0) {
  console.log(`${failures.length} of ${cases} failed`);
  process.exit(1);
}
console.log(`ok   ${cases} pairs`);
