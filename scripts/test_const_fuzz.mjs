#!/usr/bin/env node
/**
 * The compiler works out constants itself, with code of its own. This writes
 * random expressions twice: as a const, and over variables whose values the
 * compiler cannot know. Both must print the same, and a const may be refused
 * only when the program would panic or trap at it, or for not being finite.
 *
 *   node scripts/test_const_fuzz.mjs                (the fixed seeds CI runs)
 *   node scripts/test_const_fuzz.mjs --seeds 2000   (more, from seed 1)
 */
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { inWorker, jobsFrom, runSeeds, serveSeeds } from "./fuzz_pool.mjs";

const { values } = parseArgs({ options: { seeds: { type: "string" }, start: { type: "string" }, jobs: { type: "string" } } });

const CASES = 24;
const VALUES = {
  i32: ["0", "1", "-1", "2", "7", "-7", "31", "32", "33", "255", "65536", "-2147483648", "2147483647"],
  u32: ["0", "1", "2", "7", "31", "33", "2147483648", "4294967295"],
  i64: ["0", "1", "-1", "3", "-9", "63", "65", "4294967296", "-9223372036854775808", "9223372036854775807"],
  u64: ["0", "1", "3", "63", "64", "9223372036854775808", "18446744073709551615"],
  f64: ["0.0", "-0.0", "1.0", "-1.5", "0.1", "2.5", "1e300", "1e-300", "4294967296.5", "-3000000000.0", "1e19"],
  bool: ["true", "false"],
  string: ['""', '"a"', '"b"', '"ab"', '"é"'],
};
const INTS = ["i32", "u32", "i64", "u64"];
const NUMBERS = [...INTS, "f64"];

const mulberry = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

class Maker {
  constructor(random) {
    this.random = random;
  }
  below(n) {
    return Math.floor(this.random() * n);
  }
  pick(list) {
    return list[this.below(list.length)];
  }
  /** An expression of type t over names like i32_3, the fourth value of i32. */
  make(t, depth) {
    if (depth <= 0 || this.random() < 0.15) return `${t}_${this.below(VALUES[t].length)}`;
    const e = (u = t) => this.make(u, depth - 1);
    if (t === "bool") {
      const u = this.pick([...NUMBERS, ...NUMBERS, "string"]);
      return this.pick([
        () => `(${e(u)} ${this.pick(["==", "!=", "<", "<=", ">", ">="])} ${e(u)})`,
        () => `(${e(u)} ${this.pick(["==", "!=", "<", "<=", ">", ">="])} ${e(u)})`,
        () => `(${e()} ${this.pick(["and", "or", "==", "!="])} ${e()})`,
        () => `(not ${e()})`,
      ])();
    }
    if (t === "string") return `(${e()} + ${e()})`;
    if (t === "f64") return this.pick([() => `(${e()} ${this.pick(["+", "-", "*", "/", "%"])} ${e()})`, () => `(-${e()})`, () => `f64(${e(this.pick(INTS))})`])();
    return this.pick([
      () => `(${e()} ${this.pick(["+", "-", "*", "/", "%", "&", "|", "^"])} ${e()})`,
      () => `(${e()} ${this.pick(["+", "-", "*", "/", "%", "&", "|", "^"])} ${e()})`,
      () => `(${e()} ${this.pick(["<<", ">>"])} ${e()})`,
      () => `(${this.pick(["-", "~"])}${e()})`,
      () => `(${e()} ** ${this.pick(["i32_0", "i32_1", "i32_3", "i32_4"])})`,
      () => `${t}(${e(this.pick(NUMBERS.filter((u) => u !== t)))})`,
    ])();
  }
}

const NAMES = Object.entries(VALUES).flatMap(([t, list]) => list.map((v, i) => ({ t, v, name: `${t}_${i}` })));
const written = (t, i) => (VALUES[t][i].startsWith("-") ? `(${VALUES[t][i]})` : VALUES[t][i]);
// 5 < u64_3: a value itself takes its type from the other side, when that is
// more than a number. Shifts take theirs from what is wanted.
const besideAnother = (e, random) =>
  e
    .replace(/\((u32|i64|u64)_(\d+) (?!<<|>>)(\S+) (?=\(|\1\()/g, (all, t, i, op) => (random() < 0.5 ? `(${written(t, i)} ${op} ` : all))
    .replace(/\((u32|i64|u64)_(\d+) (?!<<|>>)(\S+) \1_(\d+)\)/g, (all, t, i, op, j) => (random() < 0.4 ? `(${written(t, i)} ${op} C_${t}_${j})` : random() < 0.6 ? `(C_${t}_${i} ${op} ${written(t, j)})` : all));
// In a const, a name is another const or the value itself.
const inConst = (e, random) => besideAnother(e, random).replace(/\b(i32|u32|i64|u64|f64|bool|string)_(\d+)\b/g, (name, t, i) => (random() < 0.5 || (t !== "i32" && t !== "bool" && t !== "string") ? `C_${name}` : written(t, i)));

function programOf(cases, how) {
  return [
    ...NAMES.map((n) => (how === "const" ? `const C_${n.name}: ${n.t} = ${n.v}` : `mut ${n.name}: ${n.t} = ${n.v}`)),
    ...(how === "const" ? cases.map((c) => `const K${c.k}: ${c.t} = ${c.folded}`) : cases.map((c) => `fn k${c.k}() -> ${c.t} => ${c.e}`)),
    "fn main()",
    ...cases.map((c) => `  print("\\{${how === "const" ? `K${c.k}` : `k${c.k}()`}}")`),
    "",
  ].join("\n");
}

async function run(source, optimize) {
  const lines = [];
  try {
    const { bytes, neededEnv } = compile(source, { optimize });
    const instance = await instantiateIndy(bytes, (s) => lines.push(String(s)), neededEnv);
    try {
      runMain(instance);
    } catch (error) {
      return { stopped: error.message.split("\n")[0] };
    }
  } catch (error) {
    return { refused: error.message.split("\n")[0] };
  }
  return { lines };
}

async function check(seed) {
  const random = mulberry(seed);
  const maker = new Maker(random);
  const cases = Array.from({ length: CASES }, (_, k) => {
    const t = maker.pick(Object.keys(VALUES));
    const e = maker.make(t, 1 + maker.below(3));
    return { k, t, e, folded: inConst(e, random) };
  });
  const failures = [];
  const compare = async (some, optimize) => {
    const [folded, made] = [await run(programOf(some, "const"), optimize), await run(programOf(some, "run"), optimize)];
    if (folded.lines && made.lines) {
      const at = some.findIndex((_, i) => folded.lines[i] !== made.lines[i]);
      return at < 0 ? null : `const ${folded.lines[at]}, at run time ${made.lines[at]}: ${some[at].t} ${some[at].folded}`;
    }
    // A const works out both sides of and and or.
    if (some.length === 1 && / (and|or) /.test(some[0].e) && /division by zero|division overflows/.test(folded.refused)) return null;
    if (some.length === 1 && folded.refused && (made.stopped || folded.refused.endsWith("this const is not a finite number"))) return null;
    return `const ${JSON.stringify(folded).slice(0, 160)}, at run time ${JSON.stringify(made).slice(0, 160)}: ${some[0].t} ${some[0].folded}`;
  };
  for (const optimize of [true, false]) {
    if (!(await compare(cases, optimize))) continue;
    for (const c of cases) {
      const why = await compare([c], optimize);
      if (why) failures.push(`optimize ${optimize}: ${why}`);
    }
  }
  return failures;
}

if (inWorker) {
  serveSeeds(check);
} else {
  const count = Number(values.seeds ?? 60);
  const first = Number(values.start ?? 1);
  let failed = 0;
  await runSeeds(import.meta.url, Array.from({ length: count }, (_, k) => first + k), jobsFrom(values.jobs), check, (seed, failures) => {
    for (const f of failures) console.error(`FAIL seed ${seed}: ${f}`);
    failed += failures.length;
    return failed < 40;
  });
  if (failed) {
    console.error(`${failed} constants differ from what the program computes`);
    process.exit(1);
  }
  console.log(`all ${count * CASES} constants are what the program computes`);
}
