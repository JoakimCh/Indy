#!/usr/bin/env node
/**
 * Random programs that do little but pass small structs around: between
 * functions, branches, loops, nullable locals and lists. The optimizer takes
 * such structs apart, so the optimized and small builds must print what the
 * plain one does.
 *
 *   node scripts/test_struct_fuzz.mjs [--seeds 1000] [--start 1]   (prints the program when --seeds is 1)
 */
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const { values } = parseArgs({ options: { seeds: { type: "string" }, start: { type: "string" } } });

function program(seed) {
  let state = (seed * 2654435761) >>> 0;
  const below = (n) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % n;
  };
  const pick = (xs) => xs[below(xs.length)];
  const TYPES = { A: ["i32", "i32"], B: ["f64", "i32", "bool"], C: ["i64"] };
  const lines = [
    "struct A", "  p: i32", "  q: i32", "", "struct B", "  p: f64", "  q: i32", "  r: bool", "", "struct C", "  p: i64", "",
    "fn say(n: i32) -> i32", "  print(n)", "  n", "",
  ];
  // Each function takes structs and a count that recursion lowers.
  const functions = Array.from({ length: 2 + below(4) }, (_, k) => ({
    name: `f${k}`,
    params: Array.from({ length: 1 + below(3) }, () => pick(["A", "A", "B", "C"])),
    gives: pick(["A", "A", "B", "C", "i32"]),
  }));
  let names = 0;
  let vars = [];
  const of = (t) => vars.filter((v) => v.t === t);
  const int = (d) => {
    const v = vars.filter((x) => x.t !== "C" && !x.n);
    const c = below(d > 0 ? 7 : 3);
    if (c < 2 && v.length) return `${pick(v).name}.q`;
    if (c === 3) return `(${int(d - 1)} ${pick(["+", "-", "*", "^"])} ${int(d - 1)})`;
    if (c === 4) return `say(${int(d - 1)})`;
    if (c === 5 && of("C").some((x) => !x.n)) return `i32(${pick(of("C").filter((x) => !x.n)).name}.p)`;
    if (c === 6) return `(if ${test()} then ${int(d - 1)} else ${int(d - 1)})`;
    return pick(["1", "2", "7", "n", "-3"]);
  };
  const test = () => {
    const a = of("A").filter((v) => !v.n);
    if (a.length > 1 && below(6) === 0) return `${pick(a).name} == ${pick(a).name}`;
    const b = of("B").filter((v) => !v.n);
    if (b.length && below(4) === 0) return `${pick(b).name}.r`;
    return `(${int(0)} & 1) == ${below(2)}`;
  };
  const call = (f, d) => `${f.name}(${[...f.params.map((t) => make(t, d - 1)), "n - 1"].join(", ")})`;
  function make(t, d) {
    if (t === "i32") return int(d);
    const have = of(t).filter((v) => !v.n);
    const c = below(d > 0 ? 7 : 3);
    if (have.length && c < 2) return pick(have).name;
    if (c === 3) return `(if ${test()} then ${make(t, d - 1)} else ${make(t, d - 1)})`;
    const makers = functions.filter((f) => f.gives === t);
    if (c === 4 && makers.length) return call(pick(makers), d);
    const maybe = of(t).filter((v) => v.n);
    if (c === 5 && maybe.length) return `(${pick(maybe).name} ?? ${make(t, d - 1)})`;
    return `${t}(${TYPES[t].map((x) => (x === "i32" ? int(d - 1) : x === "f64" ? `f64(${int(d - 1)})` : x === "i64" ? `i64(${int(d - 1)})` : test())).join(", ")})`;
  }
  const block = (depth, count, gives, loop) => {
    const outer = vars.slice();
    const put = (text) => lines.push("  ".repeat(depth) + text);
    for (let k = 0; k < count; k++) {
      const c = below(11);
      const changing = vars.filter((v) => v.m);
      if (c < 3) {
        const t = pick(["A", "B", "C"]);
        const name = `v${names++}`;
        const n = below(5) === 0;
        put(`${n ? "mut " : pick(["let ", "mut "])}${name}${n ? `: ${t}?` : ""} = ${n && below(2) ? "null" : make(t, 2)}`);
        vars.push({ name, t, n, m: n || lines.at(-1).trim().startsWith("mut") });
      } else if (c < 5 && changing.length) {
        const v = pick(changing);
        put(`${v.name} = ${v.n && below(3) === 0 ? "null" : make(v.t, 2)}`);
      } else if (c === 5 && depth < 4) {
        put(`if ${test()}`);
        block(depth + 1, 1 + below(3), gives, loop);
        if (below(2)) {
          put("else");
          block(depth + 1, 1 + below(3), gives, loop);
        }
      } else if (c === 6 && depth < 3) {
        put(`for i${names++} in 0..${1 + below(3)}`);
        block(depth + 1, 1 + below(3), gives, true);
      } else if (c === 7 && loop) {
        put(`if ${test()}`);
        lines.push("  ".repeat(depth + 1) + pick(["break", "continue"]));
      } else if (c === 8 && gives) {
        put(`if ${test()}`);
        lines.push(`${"  ".repeat(depth + 1)}return ${make(gives, 1)}`);
      } else if (c === 9 && of("A").some((v) => !v.n)) {
        put(`all.push(${pick(of("A").filter((v) => !v.n)).name})`);
      } else {
        put(`print(${make(pick(["A", "B", "C", "i32"]), 2)})`);
      }
    }
    vars = outer;
  };
  for (const f of functions) {
    vars = f.params.map((t, k) => ({ name: `p${k}`, t }));
    lines.push(`fn ${f.name}(${[...f.params.map((t, k) => `p${k}: ${t}`), "n: i32"].join(", ")}) -> ${f.gives}`);
    lines.push("  if n <= 0", `    return ${f.gives === "i32" ? "n" : `${f.gives}(${TYPES[f.gives].map((x) => ({ i32: "n", f64: "0.5", i64: "9", bool: "true" })[x]).join(", ")})`}`);
    if (below(2)) lines.push("  let all = List[A]()");
    else lines.push("  let all = [A(n, 1)].to_list()");
    block(1, 2 + below(5), f.gives, false);
    lines.push("  print(all.len)", `  ${make(f.gives, 2)}`, "");
  }
  vars = [];
  lines.push("pub fn main()", "  let n = 4");
  for (const f of functions) lines.push(`  print(${call(f, 1)})`);
  return `${lines.join("\n")}\n`;
}

// What a program prints, up to a limit that stops those that recurse too much.
async function run(source, optimize) {
  const out = [];
  const print = (s) => {
    out.push(String(s));
    if (out.length > 3000) throw new Error("enough");
  };
  const { bytes, neededEnv } = compile(source, { optimize });
  const instance = await instantiateIndy(bytes, print, neededEnv, {});
  try {
    runMain(instance);
  } catch (e) {
    if (e.message !== "enough") out.push(`error: ${e.name}`);
  }
  return out.join("\n");
}

const seeds = Number(values.seeds ?? 100);
const start = Number(values.start ?? 50200);
let bad = 0;
for (let seed = start; seed < start + seeds; seed++) {
  const source = program(seed);
  try {
    const plain = await run(source, false);
    for (const optimize of [true, "size"]) {
      if ((await run(source, optimize)) !== plain) {
        throw new Error(`the ${optimize === true ? "optimized" : "small"} build prints something else`);
      }
    }
  } catch (e) {
    bad++;
    console.error(`seed ${seed}: ${String(e.message).split("\n")[0]}`);
    if (values.seeds === "1") console.error(source);
  }
}
if (bad) {
  console.error(`${bad} of ${seeds} struct programs failed`);
  process.exit(1);
}
console.log(`all ${seeds} struct programs agree in all three builds`);
