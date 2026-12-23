#!/usr/bin/env node
/**
 * Random programs in which most values may stop the program: an index outside
 * an array or a List, a division or remainder by zero, a load outside memory.
 * The plain, fast and small builds must stop for the same reason, with the
 * same things done before it. The optimizer moves values to where they are
 * used, and may not move one that fails past another that fails differently.
 *
 *   node scripts/test_failure_fuzz.mjs [--seeds N] [--start M] [--show]
 */
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { mulberry32 } from "./fuzz_mutate.mjs";

const option = (name, or) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? or : Number(process.argv[at + 1]);
};
const seeds = option("seeds", 150);
const start = option("start", 1);

function failingProgram(seed) {
  const random = mulberry32(seed);
  const below = (n) => Math.floor(random() * n);
  const pick = (...options) => options[below(options.length)];

  const helper = (n) => {
    const [a, b, c] = pick(["a", "b", "c"], ["b", "a", "c"], ["c", "b", "a"], ["b", "c", "a"]);
    const op = () => pick("+", "-", "*", "^");
    const value = pick(`${a} ${op()} ${b} ${op()} ${c}`, `${a} - ${b} * ${a}`, `if ${a} > 1 then ${b} else ${c}`, `${a} / ${b} + ${c}`, `${a} % (${b} | 1)`);
    return `${pick("inline fn", "fn")} f${n}(a, b, c: i32) -> i32 => ${value}`;
  };

  // Values that may fail, and ones made of others, up to depth deep.
  const value = (depth, names) => {
    const inner = () => value(depth - 1, names);
    switch (below(depth > 0 ? 15 : 9)) {
      case 0: return `xs[${pick("i", "z", "i + 1", "1", "k")}]`;
      case 1: return `(9 / ${pick("z", "i", "k")})`;
      case 2: return `(9 % ${pick("z", "i", "2")})`;
      case 3: return `ys[${pick("i", "z", "2", "k")}]`;
      case 4: return `load_i32(${pick("k * 4", "far", "i * 8")})`;
      case 5: return pick("i", "k", "z", "3", "count");
      case 6: case 7: return names.length ? pick(...names) : "i";
      case 8: return "p.x";
      case 9: case 10: case 11: return `f${below(4)}(${inner()}, ${inner()}, ${inner()})`;
      case 12: return `(${inner()} + ${inner()})`;
      case 13: return `(if ${inner()} > 2 then ${inner()} else ${inner()})`;
      default: return `(${inner()} * ${inner()})`;
    }
  };

  const body = (by, depth, outer) => {
    const names = [...outer];
    let out = "";
    for (let i = 0, n = 2 + below(4); i < n; i++) {
      const kind = below(depth > 0 ? 9 : 7);
      if (kind < 3) {
        const name = `v${by.length}_${i}`;
        out += `${by}let ${name} = ${value(2, names)}\n`;
        names.push(name);
      } else if (kind === 3) out += `${by}count += ${value(1, names)}\n`;
      else if (kind === 4) out += `${by}xs[${pick("i", "1", "k")}] = ${value(1, names)}\n`;
      else if (kind === 5) out += `${by}store_i32(${pick("k * 4", "8", "far")}, ${value(1, names)})\n`;
      else if (kind === 6) out += `${by}p.x = ${value(1, names)}\n`;
      else if (kind === 7) out += `${by}if ${value(1, names)} > 2\n${body(`${by}  `, depth - 1, names)}`;
      else out += `${by}for j${depth} in 0..${pick("2", "z", "k")}\n${body(`${by}  `, depth - 1, [...names, `j${depth}`])}`;
    }
    return out;
  };

  const parts = ["memory 1\n\nstruct P\n  x: i32\n\nmut count = 0\n"];
  for (let n = 0; n < 4; n++) parts.push(helper(n));
  const calls = [];
  for (let n = 0; n < 4; n++) {
    parts.push(`
fn g${n}(xs: i32[], ys: List[i32], p: P, i, k, z, far: i32) -> i32
${body("  ", 2, [])}  ${value(1, [])}

fn try${n}(i, k, z, far: i32)
  let xs = [4, 5, 6], ys: List[i32] = [1, 2, 3], p = P(2)
  count = 0
  store_i32(4, 77)
  print(catch_panic(fn() => g${n}(xs, ys, p, i, k, z, far)))
  print("\\{xs} \\{p} \\{count} \\{load_i32(4)} \\{load_i32(8)}")`);
    for (const given of ["0, 1, 0", "1, 2, 1", "2, 1, 1", "5, 3, 2"]) calls.push(`  try${n}(${given}, ${pick(400000, 64)})`);
  }
  return `${parts.join("\n")}\n\nfn main()\n${calls.join("\n")}\n`;
}

async function printed(source, optimize) {
  const lines = [];
  const { bytes, neededEnv } = compile(source, { optimize });
  runMain(await instantiateIndy(bytes, (line) => lines.push(line), neededEnv));
  return lines;
}

let wrong = 0;
let failures = 0;
for (let seed = start; seed < start + seeds && wrong < 3; seed++) {
  const source = failingProgram(seed);
  if (process.argv.includes("--show")) console.log(source);
  try {
    const plain = await printed(source, false);
    failures += plain.filter((line) => line.startsWith("Err(")).length;
    for (const optimize of [true, "size"]) {
      const got = await printed(source, optimize);
      const at = plain.findIndex((line, i) => line !== got[i]);
      if (at < 0) continue;
      wrong++;
      console.error(`FAIL seed ${seed}, optimize: ${optimize}: ${got[at]}, but the plain build: ${plain[at]}\n${source}`);
    }
  } catch (error) {
    wrong++;
    console.error(`FAIL seed ${seed}: ${error.message}\n${source}`);
  }
}
if (wrong) process.exit(1);
console.log(`OK  ${seeds} programs stop ${failures} times for the same reason in the plain, fast and small builds`);
