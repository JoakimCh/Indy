#!/usr/bin/env node
/**
 * Random loops over linear memory, run in the plain, fast and small builds,
 * which must agree: what they leave in memory, and what they return. The
 * optimizer moves work out of loops, does two passes at a time and moves
 * values to where they are used, so the loops here have addresses made of
 * several parts, regions that overlap, and few, no or very many passes.
 *
 *   node scripts/test_loop_fuzz.mjs [--seeds N] [--start M]
 */
import { compile, instantiateIndy } from "../src/indy.js";

const option = (name, or) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? or : Number(process.argv[at + 1]);
};
const seeds = option("seeds", 150);
const start = option("start", 1);

function program(seed) {
  let x = Math.imul(seed, 2654435761) >>> 0 || 1;
  const next = (n) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
  const pick = (list) => list[next(list.length)];
  let names = 0;
  const TYPES = { bytes: "u32", ints: "i32", longs: "i64", floats: "f64" };
  // An i32 from the names in scope.
  const int = (scope, depth) => {
    if (depth <= 0 || next(3) === 0) return next(4) === 0 ? String(pick([0, 1, 2, 3, 7, 8, 24, 100, 4096, -1, -5])) : pick(scope);
    const a = int(scope, depth - 1);
    const b = int(scope, depth - 1);
    return pick([`(${a} + ${b})`, `(${a} + ${b})`, `(${a} - ${b})`, `(${a} * ${b})`, `(${a} * ${pick([2, 3, 4, 8, 24])})`, `(${a} << ${next(5)})`, `(${a} ^ ${b})`, `(${a} & ${b})`, `min(${a}, ${b})`, `(if ${a} < ${b} then 1 else 0)`, `(if ${a} == ${b} or ${a} > 3 then 0 else 1)`, `(if ${a} < ${b} then ${next(6)} else ${next(3)})`]);
  };
  const place = (scope) => `(${int(scope, 3)}) & 255`;
  const value = (scope, type) => {
    const n = int(scope, 2);
    const at = place(scope);
    if (type === "f64") return pick([`f64(${n})`, `floats[${at}]`, `floats[${at}] * 0.5 + f64(${n})`, `f64(${pick(scope)}) * f64(${pick(scope)})`]);
    if (type === "i64") return pick([`i64(${n})`, `longs[${at}]`, `longs[${at}] * 3 + i64(${n})`, `rotl(longs[${at}] ^ i64(${n}), 7)`]);
    if (type === "u32") return pick([`u32(${n})`, `bytes[${at}]`, `bytes[${at}] + 1`]);
    return pick([n, `ints[${at}]`, `ints[${at}] + ${n}`, `ints[${at}] / ((${n}) | 1)`, `i32(bytes[${at}])`]);
  };
  const block = (scope, vars, indent, depth) => {
    const pad = "  ".repeat(indent);
    const inside = [...scope];
    const out = [];
    for (let i = 1 + next(depth > 0 ? 4 : 5); i > 0; i--) {
      const what = next(12);
      if (what < 3) {
        const name = `t${names++}`;
        const near = vars.length && next(2) ? pick(vars) : null;
        out.push(`${pad}let ${name} = ${near ? `${near} + ${1 + next(9)}` : value(inside, "i32")}`);
        // The variable moves on, and the name keeps what it was.
        if (near && next(2)) out.push(`${pad}${near} += ${1 + next(9)}`, `${pad}ints[(${name} * 4 + m * n) & 255] = ${name}`);
        inside.push(name);
      } else if (what < 8) {
        const view = pick(Object.keys(TYPES));
        out.push(`${pad}${view}[${place(inside)}] ${next(3) === 0 && view !== "bytes" ? "+=" : "="} ${value(inside, TYPES[view])}`);
      } else if (what === 8 && vars.length) {
        out.push(`${pad}${pick(vars)} ${pick(["=", "+=", "^="])} ${value(inside, "i32")}`);
      } else if (what === 9 && depth > 0) {
        out.push(`${pad}if ${int(inside, 1)} > ${int(inside, 1)}`, ...block(inside, vars, indent + 1, depth - 1));
      } else if (depth > 0) {
        const name = `i${names++}`;
        const from = pick(["0", "0", "0", "1", "n - 3", "m", "-2"]);
        const to = pick(["n", "n", "m", "n - 1", "m + 1", "3", "9"]);
        const by = pick(["", "", "", " by 3", " by 2", " by -2", " by m"]);
        out.push(`${pad}for ${name} in ${from}..${to}${by}`, ...(next(2) ? block([...inside, name], vars, indent + 1, depth - 1) : block([...inside, name], [], indent + 1, 0)));
      }
    }
    if (out.length === 0) out.push(`${pad}ints[${place(inside)}] = ${int(inside, 1)}`);
    return out;
  };
  return `memory 1

fn work(n, m, base: i32) -> i32
  # They overlap, so the order of reads and writes shows.
  let bytes = view_u8(1024 + base), ints = view_i32(1024 + base * 4), longs = view_i64(1536), floats = view_f64(2048 + base * 8)
  mut a = 1, b = m
${block(["n", "m", "base", "a", "b"], ["a", "b"], 1, 3).join("\n")}
  for turn in 0..n
${block(["n", "m", "base", "a", "b", "turn"], ["a", "b"], 2, 2).join("\n")}
  a ^ b

export fn run(n, m, base: i32) -> i32
  for i in 0..2048
    store_i32(i * 4, i * 40503)
  work(n, m, base)

# The ends of the i32 range as bounds.
export fn edges(from, to: i32) -> i32
  mut passes = 0
  for i in from..to
    passes += 1
    if passes > 20
      break
  for i in from..to
    store_i32(4096 + (i & 7) * 4, load_i32(4096 + ((i + 1) & 7) * 4) + i)
  mut seen = 0
  for i in from..to by 1000000007
    seen = seen * 31 + i
  for i in to..=from by -1000000007
    seen = seen * 31 + i
  passes + seen
`;
}

const RUNS = [[0, 0, 0], [1, 2, 1], [5, 4, 2], [8, 7, 3], [-3, 11, 0]];
const LOW = -2147483648;
const HIGH = 2147483647;
const EDGES = [[HIGH, LOW], [HIGH - 1, HIGH], [HIGH - 2, HIGH], [HIGH - 5, HIGH], [LOW, LOW], [LOW, LOW + 1], [LOW, LOW + 4], [LOW, LOW + 7]];

async function results(source, options) {
  const { bytes, neededEnv } = compile(source, options);
  const { exports } = await instantiateIndy(bytes, () => {}, neededEnv);
  const seen = [];
  const note = (name, args) => {
    let got;
    try {
      got = exports[name](...args);
    } catch (e) {
      got = e.constructor.name;
    }
    let sum = 0;
    // NaNs may differ in their bits, so a NaN counts as one value.
    const f = new Float64Array(exports.memory.buffer);
    const u = new Int32Array(exports.memory.buffer);
    for (let i = 0; i < 2048; i++) sum = Math.imul(sum ^ (Number.isNaN(f[i >> 1]) ? 7 : u[i]), 16777619);
    seen.push(`${name}(${args}) ${got} ${sum}`);
  };
  for (const args of RUNS) note("run", args);
  for (const args of EDGES) note("edges", args);
  return seen;
}

let wrong = 0;
for (let seed = start; seed < start + seeds; seed++) {
  const source = program(seed);
  try {
    const [plain, ...others] = await Promise.all([{ optimize: false }, { optimize: true }, { optimize: "size" }].map((o) => results(source, o)));
    others.forEach((got, i) => {
      const at = got.findIndex((line, k) => line !== plain[k]);
      if (at < 0) return;
      wrong++;
      console.error(`FAIL seed ${seed}, ${["fast", "small"][i]} build: ${got[at]}, but the plain build: ${plain[at]}\n${source}`);
    });
  } catch (e) {
    wrong++;
    console.error(`FAIL seed ${seed}: ${e.message}\n${source}`);
  }
  if (wrong > 2) break;
}
if (wrong) process.exit(1);
console.log(`OK  ${seeds} programs of loops over memory agree in the plain, fast and small builds`);
