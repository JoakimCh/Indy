#!/usr/bin/env node
/**
 * Fuzzing by wrapping: a value of some type is put through constructs that
 * must give it back as it was, [v][0], id(v), (v, 1).0, a field, a map, a
 * lambda, an if, a loop, nested at random. Each case must compile and print
 * the value it started from, in all three builds. test_fuzz checks what
 * programs compute; this checks that every kind of expression works in every
 * kind of place, for every type, which nothing else goes through.
 *
 *   node scripts/test_wrap_fuzz.mjs                (the fixed seeds CI runs)
 *   node scripts/test_wrap_fuzz.mjs --seeds 2000   (more, from seed 1)
 *   node scripts/test_wrap_fuzz.mjs --seed 12      (one, printing its program)
 *
 * A failure prints the case, alone in a program of its own.
 */
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { inWorker, jobsFrom, runSeeds, serveSeeds } from "./fuzz_pool.mjs";

const { values } = parseArgs({ options: { seeds: { type: "string" }, start: { type: "string" }, seed: { type: "string" }, jobs: { type: "string" } } });

const CASES = 24;

// A type, a value of it, another value, and how the first prints.
const TYPES = [
  { t: "i32", a: "5", b: "9", text: "5", key: true, num: true },
  { t: "i32", a: "-3", b: "0", text: "-3", key: true, num: true },
  { t: "u32", a: "4000000000", b: "1", text: "4000000000", key: true, num: true },
  { t: "i64", a: "5000000000", b: "1", text: "5000000000", key: true, num: true },
  { t: "u64", a: "18446744073709551615", b: "1", text: "18446744073709551615", key: true, num: true },
  { t: "f64", a: "2.5", b: "0.5", text: "2.5", key: true, num: true },
  { t: "f32", a: "1.5", b: "0.5", text: "1.5", num: true },
  { t: "bool", a: "true", b: "false", text: "true", key: true, bool: true },
  { t: "string", a: '"hé"', b: '""', text: "hé", key: true, str: true },
  { t: "Color", a: "Color.Green", b: "Color.Red", text: "Green", key: true },
  { t: "Shape", a: "Shape.Dot(3, \"d\")", b: "Shape.Empty", text: "Dot(3, d)" },
  { t: "Point", a: "Point(1, \"p\")", b: "Point(0, \"\")", text: "Point(x: 1, name: p)" },
  { t: "(i32, string)", a: '(7, "t")', b: '(0, "")', text: "(7, t)", key: true, tuple: true },
  { t: "(f64, (bool, i32))", a: "(0.5, (true, 2))", b: "(0.0, (false, 0))", text: "(0.5, (true, 2))", tuple: true },
  { t: "i32[]", a: "[1, 2]", b: "[0]", text: "[1, 2]" },
  { t: "List[string]", a: '["x", "y"].to_list()', b: "List[string]()", text: "[x, y]" },
  { t: "Map[string, i32]", a: 'given_map("k", 1)', b: "Map[string, i32]()", text: "{k: 1}" },
  { t: "Option[i32]", a: "Some(4)", b: "None", text: "Some(4)", option: true },
  { t: "Option[(i32, i32)]", a: "Some((4, 5))", b: "None", text: "Some((4, 5))", option: true },
  { t: "Result[i32, string]", a: 'Err("no")', b: "Ok(1)", text: "Err(no)" },
  { t: "string?", a: '"maybe"', b: "null", text: "Some(maybe)", option: true, nullable: true },
  { t: "Point?", a: 'Point(2, "q")', b: "null", text: "Some(Point(x: 2, name: q))", option: true, nullable: true },
];

const PRELUDE = `
enum Color
  Red
  Green

enum Shape
  Dot(size: i32, name: string)
  Empty

struct Point
  x: i32
  name: string

struct Box[T]
  v: T
  n: i32 = 0

fn Box[T].get(self) -> T => self.v
fn Box[T].swap(self, v: T) -> T
  let old = self.v
  self.v = v
  old

fn given_map(k: string, v: i32) -> Map[string, i32]
  let m = Map[string, i32]()
  m[k] = v
  m

fn id[T](x: T) -> T => x
fn second[A, B](a: A, b: B) -> B => b
fn call[T](f: fn() -> T) -> T => f()
fn apply[T](x: T, f: fn(T) -> T) -> T => f(x)
fn maybe[T](x: T) -> Option[T] => Some(x)
fn okay[T](x: T) -> Result[T, string] => Ok(x)
fn early[T](x, other: T, yes: bool) -> T
  if yes
    return x
  other
`;

const mulberry = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** One case: statements, and an expression that holds the value. */
class Case {
  constructor(random, type, k) {
    this.random = random;
    this.type = type;
    this.k = k;
    this.lines = [];
    this.names = 0;
  }
  below(n) {
    return Math.floor(this.random() * n);
  }
  pick(list) {
    return list[this.below(list.length)];
  }
  name() {
    return `v${this.names++}`;
  }
  add(...lines) {
    this.lines.push(...lines);
  }
  /** The value, written afresh. */
  leaf() {
    const { t, a } = this.type;
    return this.pick([() => "given", () => "own", () => "changed", () => `made${this.k}()`, () => `global${this.k}`, () => `id[${t}](${a})`])();
  }
  wrap(e) {
    const { t, b, key, num, bool, str, tuple, option } = this.type;
    const v = this.name();
    const w = this.name();
    const forms = [
      () => `(${e})`,
      () => `id(${e})`,
      () => `id[${t}](${e})`,
      () => `second(1, ${e})`,
      () => `second(${this.leaf()}, b: ${e})`,
      () => `Box[${t}](${e}).v`,
      () => `Box[${t}](n: 3, v: ${e}).get()`,
      () => `Box[${t}](..Box[${t}](${this.leaf()}, 4), v: ${e}).v`,
      () => `Box[${t}](${e}).swap(${this.leaf()})`,
      () => `(${e}, 1).0`,
      () => `("s", ${e}).1`,
      () => `[${e}][0]`,
      () => `[${this.leaf()}, ${e}][one]`,
      () => `[${e}].to_list()[one - 1]`,
      () => `[${e}, ${this.leaf()}].to_list()[..one][0]`,
      () => `[${e}].to_list().map(fn(q) => q)[0]`,
      () => `[1].to_list().map(fn(q) => ${e})[0]`,
      () => `[${e}].to_list().filter(fn(q) => yes)[0]`,
      () => `[${e}].to_list().pop()`,
      () => (this.add(`let ${v}: Map[string, ${t}] = [("k", ${e})]`), `${v}["k"]`),
      () => `(if yes then ${e} else ${this.leaf()})`,
      () => `(if not yes then ${this.leaf()} else ${e})`,
      () => `early(${e}, ${this.leaf()}, yes)`,
      () => `call(fn() => ${e})`,
      () => `apply(${e}, fn(q) => q)`,
      () => `apply(${this.leaf()}, fn(q) => ${e})`,
      () => `okay(${e}).unwrap()`,
      () => `okay(${e}).unwrap_or(${this.leaf()})`,
      () => `maybe[${t}](${e}).unwrap()`,
      () => (this.add(`let ${v} = ${e}`), v),
      () => (this.add(`let ${v}: ${t} = ${e}`), v),
      () => (this.add(`mut ${v}: ${t} = ${b}`, `${v} = ${e}`), v),
      () => (this.add(`mut ${v}: ${t} = ${b}`, `if yes`, `  ${v} = ${e}`), v),
      () => (this.add(`mut ${v}: ${t} = ${b}`, `for ${w} in 0..2`, `  ${v} = ${e}`), v),
      () => (this.add(`mut ${v}: ${t} = ${b}, ${w} = 0`, `while ${w} < 2`, `  ${w} += 1`, `  ${v} = ${e}`), v),
      () => (this.add(`mut ${v}: ${t} = ${b}`, `for ${w} in [${e}]`, `  ${v} = ${w}`), v),
      () => (this.add(`mut ${v}: ${t} = ${b}`, `for _, ${w} in [${e}].to_list()`, `  ${v} = ${w}`), v),
      () => (this.add(`mut ${v}: ${t} = ${b}`, `let ${w} = fn()`, `  ${v} = ${e}`, `${w}()`), v),
      () => (this.add(`mut ${v}: ${t} = ${b}`, `[1].to_list().each(fn(q)`, `  ${v} = ${e}`, ")"), v),
      () => (this.add(`mut ${v}: ${t} = ${b}, ${w} = 0`, `(${v}, ${w}) = (${e}, 1)`), v),
      () => (this.add(`let (${v}, ${w}) = (${e}, 1)`), v),
      () => (this.add(`mut (${v}, ${w}): (${t}, i32) = (${b}, 1)`, `let ${w}f = fn()`, `  ${v} = ${e}`, `${w}f()`), v),
      () => (this.add(`let (_, ${v}) = second(0, ("z", ${e}))`), v),
      () => (this.add(`let ${v} = if yes`, `  ${e}`, "else", `  ${this.leaf()}`), v),
      () => (this.add(`let ${v} = match one`, `  0 => ${this.leaf()}`, `  1 => ${e}`, `  _ => ${this.leaf()}`), v),
      () => (this.add(`let ${v} = match maybe[${t}](${e})`, `  Some(q) => q`, `  None => ${this.leaf()}`), v),
      () => (this.add(`let ${v} = match (${e}, one)`, `  (q, 1) => q`, `  (q, _) => ${this.leaf()}`), v),
      () => (this.add(`let ${v} = match [${e}].to_list()`, `  [q] => q`, `  _ => ${this.leaf()}`), v),
      () => (this.add(`let ${v} = Box[${t}](${b})`, `${v}.v = ${e}`), `${v}.v`),
      () => (this.add(`let ${v} = Box[${t}](${b})`, `Box[Box[${t}]](${v}).v.v = ${e}`), `${v}.v`),
      () => (this.add(`let ${v} = [${this.leaf()}, ${this.leaf()}]`, `${v}[one] = ${e}`), `${v}[1]`),
      () => (this.add(`let ${v} = [${this.leaf()}].to_list()`, `${v}[0] = ${e}`), `${v}[one - 1]`),
      () => (this.add(`let ${v} = List[${t}]()`, `${v}.push(${e})`), `${v}[0]`),
      () => (this.add(`let ${v} = Map[(i32, i32), ${t}]()`, `${v}[(one, one)] = ${e}`), `${v}[(one, one)]`),
      () => (this.add(`let ${v} = [fn() => ${this.leaf()}, fn() => ${e}]`), `${v}[one]()`),
      () => (this.add(`let ${v} = Box[fn(i32) -> ${t}](fn(q) => ${e})`), `${v}.v(one)`),
      () => (this.add(`let ${v} = fn(q: ${t}) => q`), `${v}(${e})`),
      () => (this.add(`let ${v} = fn(q: i32) -> ${t}`, `  if q == 1`, `    return ${e}`, `  ${this.leaf()}`), `${v}(one)`),
      () => (this.add(`global${this.k} = ${e}`), `global${this.k}`),
      () => `made${this.k}(${e})`,
      () => `made${this.k}(q: ${e})`,
    ];
    if (key) forms.push(() => (this.add(`let ${v} = Map[${t}, i32]()`, `${v}[${e}] = 1`, `${v}[${this.leaf()}] += 1`), `${v}.keys()[0]`), () => `[${e}, ${this.leaf()}].to_list().to_set().to_list()[0]`, () => `(if ${e} == ${this.leaf()} then ${this.leaf()} else ${b})`);
    if (num) forms.push(() => `(${e} + ${b} - ${b})`, () => `min(${e}, ${this.leaf()})`, () => (this.add(`mut ${v} = ${e}`, `${v} += ${b}`, `${v} -= ${b}`), v), () => `(if ${e} != ${b} then ${e} else ${b})`);
    if (bool) forms.push(() => `(${e} and yes)`, () => `(not yes or ${e})`, () => `not not ${e}`, () => `(${e} == yes)`, () => (this.add(`mut ${v} = ${b}`, `if ${e}`, `  ${v} = true`), v));
    if (str) forms.push(() => `"\\{${e}}"`, () => `(${e} + "")`, () => `${e}.replace("zz", "")`, () => (this.add(`mut ${v} = ""`, `${v} += ${e}`), v), () => `[${e}, ""].to_list().join("")`);
    if (tuple) forms.push(() => (this.add(`let (${v}, ${w}) = ${e}`), `(${v}, ${w})`), () => (this.add(`let ${v} = ${e}`), `(${v}.0, ${v}.1)`));
    if (option) forms.push(() => (this.type.nullable ? `(${e} ?? ${this.type.a})` : `Some(${e} ?? ${this.type.a.slice(5, -1)})`));
    return this.pick(forms)();
  }
  build() {
    const { t, a, b, option, nullable } = this.type;
    let e = this.leaf();
    for (let n = 1 + this.below(4); n > 0; n--) e = this.wrap(e);
    const k = this.k;
    return [
      `mut global${k}: ${t} = ${a}`,
      option ? `fn made${k}(q: ${t} = ${nullable ? "null" : "None"}) -> ${t} => if q == ${nullable ? "null" : "None"} then ${a} else q` : `fn made${k}(q: ${t}? = null) -> ${t} => q ?? ${a}`,
      `fn case${k}(given: ${t}, one: i32, yes: bool)`,
      `  let own: ${t} = ${a}`,
      `  mut changed: ${t} = ${b}`,
      `  changed = ${a}`,
      ...this.lines.map((l) => `  ${l}`),
      `  let shown: ${t} = ${e}`,
      `  print("${k}: \\{shown}")`,
      "",
    ];
  }
}

function casesOf(seed) {
  const random = mulberry(seed);
  return Array.from({ length: CASES }, (_, k) => {
    const type = TYPES[Math.floor(random() * TYPES.length)];
    return { type, k, lines: new Case(random, type, k).build() };
  });
}

function programOf(cases) {
  const main = ["fn main()", ...cases.map((c) => `  case${c.k}(${c.type.a}, 1, true)`)];
  return [...PRELUDE.trim().split("\n"), "", ...cases.flatMap((c) => c.lines), ...main, ""].join("\n");
}

/** Why these cases fail together in one build, or null. */
async function fails(cases, optimize) {
  const lines = [];
  try {
    const { bytes, neededEnv } = compile(programOf(cases), { optimize });
    runMain(await instantiateIndy(bytes, (s) => lines.push(String(s)), neededEnv));
  } catch (error) {
    return error.message.split("\n")[0];
  }
  const at = cases.findIndex((c, i) => lines[i] !== `${c.k}: ${c.type.text}`);
  return at < 0 ? null : `printed ${lines[at]}, not ${cases[at].k}: ${cases[at].type.text}`;
}

async function check(seed) {
  const cases = casesOf(seed);
  const failures = [];
  for (const optimize of [true, false, "size"]) {
    if (!(await fails(cases, optimize))) continue;
    for (const c of cases) {
      const why = failures.some((f) => f.k === c.k) ? null : await fails([c], optimize);
      if (why) failures.push({ k: c.k, why: `optimize ${optimize}: ${why}`, program: programOf([c]).slice(PRELUDE.trim().length + 2) });
    }
    if (!failures.length) failures.push({ k: -1, why: `optimize ${optimize}: only together: ${await fails(cases, optimize)}`, program: "" });
  }
  return failures;
}

if (inWorker) {
  serveSeeds(check);
} else {
  const count = values.seed ? 1 : Number(values.seeds ?? 60);
  const first = Number(values.seed ?? values.start ?? 1);
  if (values.seed) console.log(programOf(casesOf(first)));
  const jobs = values.seed ? 1 : jobsFrom(values.jobs);
  let failed = 0;
  await runSeeds(import.meta.url, Array.from({ length: count }, (_, k) => first + k), jobs, check, (seed, failures) => {
    for (const f of failures) {
      failed++;
      console.error(`FAIL seed ${seed}, case ${f.k}: ${f.why}\n${f.program}`);
    }
    return failed < 20;
  });
  if (failed) {
    console.error(`${failed} wrapped values came out wrong`);
    process.exit(1);
  }
  console.log(`all ${count * CASES} wrapped values come out as they went in, in all three builds`);
}
