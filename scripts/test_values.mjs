#!/usr/bin/env node
/**
 * Every way to write a value (a call, an if, a match, ??, an index ...) in
 * every place a value can stand (an argument, an operand, an index, a
 * branch, a lambda's body ...). First with an i32, then with values of
 * other types, where a literal has to take its type from what is around it.
 *
 * The suite tries a few types in the fast build. --all tries every one in
 * every build, in about a minute.
 */
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const all = process.argv.includes("--all");
const builds = all ? [false, true, "size"] : [true];
const failures = [];
let cases = 0;

const indent = (text) => text.replace(/^(?=.)/gm, "  ");
/** The place with the value where its # is, further lines indented alike. */
const put = (place, value) => place.replace(/^( *)(.*)$/gm, (line, by) => line.replaceAll("#", () => value.replace(/\n/g, "\n" + by)));

/** What each body prints. */
async function run(head, setup, bodies, optimize) {
  const source = `${head}${bodies.map((b, i) => `\nfn case${i}(n: i32)\n${indent(setup + b)}\n`).join("")}\nfn main()\n  let n = "3".parse_i32().unwrap()\n${bodies.map((_, i) => `  print("=${i}")\n  case${i}(n)\n`).join("")}`;
  const printed = [];
  const built = compile(source, { optimize });
  const instance = await instantiateIndy(built.bytes, (t) => (/^=\d+$/.test(t) ? printed.push([]) : printed.at(-1).push(String(t))), built.neededEnv);
  runMain(instance);
  return printed.map((lines) => lines.join("\n"));
}

/** Tries every value in one place, each to print want. */
async function check(name, head, setup, place, values, want) {
  for (const optimize of builds) {
    const compare = (key, got) => {
      cases++;
      if (got !== want) failures.push(`${name}, ${key}, ${optimize || "plain"}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    };
    try {
      (await run(head, setup, values.map(([, v]) => put(place, v)), optimize)).forEach((got, i) => compare(values[i][0], got));
    } catch {
      // One at a time, to see which.
      for (const [key, value] of values) {
        try { compare(key, (await run(head, setup, [put(place, value)], optimize))[0]); } catch (e) { failures.push(`${name}, ${key}, ${optimize || "plain"}: ${e.message}`); }
      }
    }
  }
}

// --- An i32 -----------------------------------------------------------

const HEAD = `memory 1

struct Pt
  x: i32
  y: i32 = 7

fn Pt.get(self, i: i32) -> i32 => self.x + i

fn Pt.neg(self) -> Pt => Pt(-self.x)

enum Sh
  Dot
  Ci(r: i32)

mut G = 3
const K = 3
const KS = [1, 3]

fn id[T](x: T) -> T => x

fn opt(n: i32) -> i32? => if n > 0 then n else null

fn res(n: i32) -> Result[i32, string] => if n > 0 then Ok(n) else Err("neg")

fn add(a: i32, b: i32 = 0) -> i32 => a + b

fn early(n: i32) -> i32
  return n
  0

fn pair(n: i32) -> (i32, i32) => (n, n + 1)
`;

// Each is worth 3. v is 3, xs is [1, 3], l the same as a List, p is Pt(3), o is 3 as an i32?.
const VALUES = {
  lit: "3", name: "v", paren: "(v)", sum: "v + 0", mix: "v * 2 - v", neg: "-(-v)", neg2: "- -v", bits: "v & 7 | 1", shift: "v << 1 >> 1", pow: "v ** 1", not: "~~v",
  call: "add(v)", named: "add(b: 1, a: v - 1)", generic: "id(v)", generict: "id[i32](v)", method: "p.get(0)", index: "xs[1]", list: "l[1]", sub: "p[0]", field: "p.x", made: "Pt(v).x", copied: "Pt(..p, y: 2).x", tuple: "pair(v).0", tuplelit: "(1, v).1", global: "G", konst: "K", karr: "KS[1]",
  ifx: "if v > 2 then v else 0", ifpar: "(if v > 2 then v else 0)", elif: "if v == 0 then 0 elif v == 3 then v else 9", iflet: "if let q = o then q else 0", ifis: "if s is Ci then v else 0", ifletpat: "if let Ci(r) = s then r else 0",
  match: "(match v\n  3 => v\n  _ => 0\n)", matchlet: "(match s\n  Ci(r) => r\n  Dot => 0\n)",
  coal: "o ?? 0", coal2: "opt(-1) ?? v", coalres: "res(-1) ?? v", unwrap: "o.unwrap()", chain: "res(v).ok().unwrap_or(1)", lam: "f(v)", lamnow: "(fn(x: i32) => x)(v)", lamblk: "id(fn(x: i32) -> i32\n  let y = x\n  y\n)(v)",
  len: "\"abc\".len", chr: "\"\\u{3}\"[0]", slice: "xs[1..][0]", red: "l.reduce(-1, fn(a, b) => a + b)", pipe: "l.filter(fn(x) => x == v)[0]", conv: "i32(3.7)", max: "max(1, v)", sel: "select(v > 1, v, 0)", load: "load_i32(8)", catchx: "catch_panic(fn() => v).unwrap()", parse: "\"3\".parse_i32().unwrap()", early: "early(v)", in: "if v in [1, 3] then v else 0", newarr: "i32[v].len", rng: "(0..v).len",
};

// What each prints when its # is 3. A 1 at the end: only for a value of one line.
const PLACES = {
  let: ["let a = #\nprint(a)", "3"], letty: ["let a: i32 = #\nprint(a)", "3"], letopt: ["let a: i32? = #\nprint(a)", "Some(3)"], assign: ["mut a = 0\na = #\nprint(a)", "3"], upd: ["mut a = 1\na += #\nprint(a)", "4"], updf: ["let q = Pt(1)\nq.x *= #\nprint(q.x)", "3"],
  arg: ["print(add(#, 1))", "4"], arg2: ["print(add(1, #))", "4"], argn: ["print(add(b: #, a: 1))", "4"], gen: ["print(id(#))", "3"], recv: ["print((#).cmp(1))", "1"], some: ["print(Some(#))", "Some(3)"], variant: ["print(Sh.Ci(#))", "Ci(3)"], ctor: ["print(Pt(#))", "Pt(x: 3, y: 7)"], ctorn: ["print(Pt(y: #, x: 0))", "Pt(x: 0, y: 3)"], copy: ["print(Pt(..p, y: #))", "Pt(x: 3, y: 3)"],
  interp: ["print(\"<\\{#}>\")", "<3>", 1], fmt: ["print(\"<\\{(#):4}>\")", "<   3>", 1], arr: ["print([#, 1])", "[3, 1]"], arr2: ["print([1, #])", "[1, 3]"], list: ["let q: List[i64?] = [i64(#), null]\nprint(q)", "[Some(3), None]"], spread: ["print([..[#], 2])", "[3, 2]"], tup: ["print((#, \"a\"))", "(3, a)"], tup2: ["print((\"a\", #))", "(a, 3)"],
  idx: ["print([5, 6, 7, 8][#])", "8"], idxset: ["let q = [5, 6, 7, 8]\nq[#] = 1\nprint(q)", "[5, 6, 7, 1]"], idxupd: ["let q = [5, 6, 7, 8]\nq[#] += 1\nprint(q)", "[5, 6, 7, 9]"], from: ["print([5, 6, 7, 8][#..])", "[8]"], to: ["print([5, 6, 7, 8][..#])", "[5, 6, 7]"], mapkey: ["let q = Map[i32, i32]()\nq[#] = 1\nprint(q)", "{3: 1}"], mapval: ["let q = Map[i32, i32]()\nq[1] = #\nprint(q)", "{1: 3}"],
  addl: ["print((#) + 1)", "4"], addr: ["print(1 + (#))", "4"], sub: ["print(10 - (#) * 2)", "4"], negp: ["print(-(#))", "-3"], cmp: ["print((#) == 3)", "true"], cmp2: ["print(3 == (#) and 1 < (#))", "true"], inl: ["print((#) in [2, 3])", "true"], inr: ["print(3 in [2, #])", "true"], conv: ["print(f64(#) / 2.0)", "1.5"],
  if: ["if (#) > 2\n  print(\"y\")", "y"], while: ["mut k = 0\nwhile k < (#)\n  k++\nprint(k)", "3"], forto: ["mut k = 0\nfor i in 0..(#)\n  k += i\nprint(k)", "3"], forfrom: ["for i in (#)..5\n  print(i)", "3\n4"], forby: ["for i in 0..7 by (#)\n  print(i)", "0\n3\n6"], forin: ["for i in [#]\n  print(i)", "3"],
  match: ["match (#)\n  3 => print(\"y\")\n  _ => print(\"n\")", "y"], guard: ["match 1\n  _ if (#) == 3 => print(\"y\")\n  _ => print(\"n\")", "y"], arm: ["let a = match v\n  3 => #\n  _ => 0\nprint(a)", "3", 1], armblk: ["let a = match v\n  3\n    print(1)\n    #\n  _ => 0\nprint(a)", "1\n3"],
  then: ["let a = if v == 3 then (#) else 0\nprint(a)", "3"], else: ["let a = if v != 3 then 0 else (#)\nprint(a)", "3"], coalr: ["print(opt(-1) ?? (#))", "3"], coalopt: ["let a: i32? = opt(-1) ?? opt(#)\nprint(a)", "Some(3)"],
  lamb: ["let q = fn() => #\nprint(q())", "3"], lamblk: ["let q = fn() -> i32\n  #\nprint(q())", "3"], lamret: ["let q = fn() -> i32\n  return #\nprint(q())", "3"], lamopt: ["let q = fn() -> i32?\n  #\nprint(q())", "Some(3)"], ret: ["let q = fn(b: bool) -> i32\n  if b\n    return #\n  0\nprint(q(true))", "3"], cat: ["print(catch_panic(fn() => #))", "Ok(3)"], map: ["print([1, 2].to_list().map(fn(_) => #))", "[3, 3]"], fold: ["mut k = 0\n[1, 2].to_list().each(fn(x) => k += x * (#))\nprint(k)", "9"], assert: ["assert_eq(#, 3)\nprint(1)", "1"], store: ["store_i32(16, #)\nprint(load_i32(16))", "3"], glob: ["G = #\nprint(G)\nG = 3", "3"], and: ["print(v == 3 and (#) == 3 or (#) == 1)", "true"], str: ["mut t = \"a\"\nt += #\nprint(t + (#))", "a33"], setop: ["let q: Set[i32] = [#, 3]\nprint(q)", "{3}"], tupset: ["mut (a, b) = (0, 0)\n(a, b) = (#, 1)\nprint(a + b)", "4"], ptset: ["let q = Pt(1)\nq.x = #\nprint(q.x)", "3"],
};
const SETUP = `let v = n\nlet xs = [1, 3]\nlet l = xs.to_list()\nlet p = Pt(v)\nlet o = opt(v)\nlet s = Sh.Ci(v)\nlet f = fn(x: i32) => x\nstore_i32(8, v)\n`;

for (const [name, [place, want, oneLine]] of Object.entries(PLACES)) {
  await check(`i32, ${name}`, HEAD, SETUP, place, Object.entries(VALUES).filter(([, v]) => !(oneLine && v.includes("\n"))), want);
}

// --- Other types ------------------------------------------------------

// c and z: the type's 3 and 0 as literals. dyn: the 3, from an n that is 3.
const TYPES = {
  i64: { c: "3", z: "0", dyn: "i64(n)", show: "3" }, u64: { c: "3", z: "0", dyn: "u64(n)", show: "3" }, u32: { c: "3", z: "0", dyn: "u32(n)", show: "3" },
  f32: { c: "3.0", z: "0.0", dyn: "f32(n)", show: "3" }, f64: { c: "3.0", z: "0.0", dyn: "f64(n)", show: "3" }, bool: { c: "true", z: "false", dyn: "n > 1", show: "true" },
  string: { c: "\"3\"", z: "\"\"", dyn: "\"\\{n}\"", show: "3" }, "i64?": { c: "Some(3)", z: "null", dyn: "Some(i64(n))", show: "Some(3)" }, "string?": { c: "\"3\"", z: "null", dyn: "Some(\"\\{n}\")", show: "Some(3)" },
  "List[i64]": { c: "[3]", z: "[]", dyn: "[i64(n)]", show: "[3]" }, "(i64, f32)": { c: "(3, 1.5)", z: "(0, 0.0)", dyn: "(i64(n), 1.5)", show: "(3, 1.5)" }, "i64[]": { c: "[3]", z: "[]", dyn: "[i64(n)]", show: "[3]" },
  Pq: { c: "Pq(3)", z: "Pq(0)", dyn: "Pq(i64(n))", show: "Pq(n: 3)" }, Sh: { c: "Sh.Ci(3)", z: "Sh.Dot", dyn: "Sh.Ci(i64(n))", show: "Ci(3)" }, "Box[u64]": { c: "Box(3)", z: "Box(0)", dyn: "Box(u64(n))", show: "Box(t: 3)" }, "Result[i64, string]": { c: "Ok(3)", z: "Err(\"\")", dyn: "Ok(i64(n))", show: "Ok(3)" }, "Set[i64]": { c: "[3, 3]", z: "[]", dyn: "[i64(n)]", show: "{3}" },
};
const TYPED_HEAD = (T, t) => `struct Pq
  n: i64

struct Box[A]
  t: A

enum Sh
  Dot
  Ci(r: i64)

struct Pt
  x: ${T}
  y: i32 = 7

fn Pt.get(self, i: i32) -> ${T} => self.x

fn Pt.two(self) -> (${T}, i32) => (self.x, self.y)

enum Ho
  Nil
  Of(r: ${T}, k: i32)

fn id[A](x: A) -> A => x

fn dyn(n: i32) -> ${T} => ${t.dyn}

fn opt(n: i32) -> Option[${T}] => if n > 0 then Some(dyn(n)) else None

fn res(n: i32) -> Result[${T}, string] => if n > 0 then Ok(dyn(n)) else Err("neg")

fn add(a: ${T}, b: i32 = 0) -> ${T} => a

fn early(n: i32) -> ${T}
  if n > 0
    return ${t.c}
  ${t.z}

fn que(n: i32) -> Result[${T}, string]
  let a = res(n)?
  Ok(a)
`;

// @C and @Z are the literals of the type @T, v its 3 in a variable.
const TYPED_VALUES = {
  lit: "@C", name: "v", paren: "(@C)", call: "add(@C)", named: "add(b: 1, a: v)", early: "early(3)", generic: "id(v)", generict: "id[@T](@C)", method: "p.get(0)", index: "xs[1]", list: "l[1]", sub: "p[0]", field: "p.x", made: "Pt(@C).x", copied: "Pt(..p, y: 2).x", tuple: "p.two().0",
  ifx: "if n > 2 then @C else @Z", ifx2: "if n < 2 then @Z else v", ifx3: "if n > 2 then @C else v", elif: "if n == 0 then @Z elif n == 3 then @C else v", iflet: "if let Some(q) = o then q else @Z", ifletpat: "if let Of(r, _) = s then r else @Z",
  match: "(match n\n  3 => @C\n  _ => @Z\n)", match2: "(match n\n  0 => @Z\n  _ => v\n)", matchlet: "(match s\n  Of(r, _) => r\n  Nil => @Z\n)", coal: "o ?? @Z", coal2: "opt(-1) ?? @C", coalres: "res(-1) ?? @C", unwrap: "o.unwrap()", uwor: "opt(-1).unwrap_or(@C)", que: "que(3).unwrap()", lam: "f(@C)", lamblk: "id(fn(x: @T) -> @T\n  let y = x\n  y\n)(v)",
  slice: "xs[1..][0]", catchx: "catch_panic(fn() => v).unwrap()", sel: "last(n)",
};

const TYPED_PLACES = {
  letty: "let a: @T = #\nprint(a)", assign: "mut a: @T = @Z\na = #\nprint(a)", field: "let q = Pt(@Z)\nq.x = #\nprint(q.x)", elem: "let q: Array[@T] = [@Z]\nq[0] = #\nprint(q[0])", lelem: "let q: List[@T] = [@Z]\nq[0] = #\nprint(q[0])",
  arg: "print(add(#, 1))", argn: "print(add(b: 1, a: #))", gen: "print(id[@T](#))", ctor: "print(Pt(#).x)", ctorn: "print(Pt(y: 1, x: #).x)", copy: "print(Pt(..p, x: #).x)", variant: "print(Ho.Of(#, 1) == Ho.Of(v, 1))", tupty: "let q: (@T, i32) = (#, 1)\nprint(q.0)", opt: "let q: Option[@T] = Some(#)\nprint(q.unwrap())", listty: "let q: List[@T] = [v, #]\nprint(q[1])", arrty: "let q = [v, #]\nprint(q[1])", arrty2: "let q = [#, v]\nprint(q[0])", push: "let q = List[@T]()\nq.push(#)\nprint(q[0])", mapval: "let q = Map[i32, @T]()\nq[1] = #\nprint(q[1])", getor: "let q = Map[i32, @T]()\nprint(q.get_or(1, #))",
  ret: "let q = fn(b: bool) -> @T\n  if b\n    return #\n  @Z\nprint(q(true))", lam: "let q = fn() -> @T => #\nprint(q())", lamblk: "let q = fn() -> @T\n  #\nprint(q())", lamty: "let q: fn() -> @T = fn() => #\nprint(q())", arm: "let a: @T = match n\n  3\n    #\n  _ => @Z\nprint(a)", then: "let a: @T = if n == 3 then (#) else @Z\nprint(a)", else: "let a: @T = if n != 3 then @Z else (#)\nprint(a)", then2: "let a = if n == 3 then (#) else v\nprint(a)", else2: "let a = if n != 3 then v else (#)\nprint(a)", coalr: "print(opt(-1) ?? (#))", coalset: "let a: @T = opt(-1) ?? (#)\nprint(a)", glob: "GG = #\nprint(GG)", eq: "print(if (#) == v then v else @Z2)", eq2: "print(if v == (#) then v else @Z2)", tupset: "mut (a, b) = (v, 0)\n(a, b) = (#, 1)\nprint(a)", interp: "let a: @T = #\nprint(\"\\{a}\")", okr: "let q: Result[@T, i32] = Ok(#)\nprint(q.unwrap())", cat: "print(catch_panic(fn() -> @T => #).unwrap())", red: "print([1, 2].to_list().reduce(v, fn(a, b) => #))", mapl: "let q: List[@T] = [1].to_list().map(fn(_) -> @T => #)\nprint(q[0])",
};

const QUICK = ["i64", "f32", "i64?", "List[i64]", "Result[i64, string]"];
for (const T of all ? Object.keys(TYPES) : QUICK) {
  const t = TYPES[T];
  const fill = (s) => s.replaceAll("Array[@T]", `${T}[]`).replaceAll("@T", T).replaceAll("@C", t.c).replaceAll("@Z2", "early(-1)").replaceAll("@Z", t.z);
  const head = `mut GG: ${T} = ${t.z}\n\n${TYPED_HEAD(T, t)}`;
  const setup = fill(`let v = dyn(n)\nlet xs = [early(0), v]\nlet l = xs.to_list()\nlet p = Pt(v)\nlet o = opt(n)\nlet s = Ho.Of(v, 1)\nlet f = fn(x: @T) => x\nlet last = fn(k: i32) => xs[1]\n`);
  const values = Object.entries(TYPED_VALUES).map(([k, v]) => [k, fill(v)]);
  for (const [name, place] of Object.entries(TYPED_PLACES)) await check(`${T}, ${name}`, head, setup, fill(place), values, name === "variant" ? "true" : t.show);
}

for (const f of failures.slice(0, 20)) console.log(`FAIL ${f}`);
if (failures.length > 0) {
  console.log(`${failures.length} of ${cases} failed`);
  process.exit(1);
}
console.log(`ok   ${cases} values in a place`);
