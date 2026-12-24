/**
 * Values and functions sent to JavaScript and back must be what they were:
 * programs with extern functions, function values of random types that JavaScript
 * keeps, wraps and calls, and exports that take and give functions.
 *
 *   node scripts/test_boundary_fuzz.mjs [--seeds N] [--start M]
 */

import { compile, instantiateIndy } from "../src/indy.js";
import { mulberry32 } from "./fuzz_mutate.mjs";

const option = (name, or) => (process.argv.includes(name) ? Number(process.argv[process.argv.indexOf(name) + 1]) : or);
const seeds = option("--seeds", 60);
const start = option("--start", 1);

const TYPES = `enum E
  A
  B

enum F
  X(n: i32)
  Y

struct P
  x: i32
  s: string
`;
/** Types that JavaScript can hold itself, with values of each. */
const PLAIN = {
  i32: ["0", "-1", "2147483647", "(-2147483647 - 1)"],
  u32: ["0", "4294967295", "2147483648"],
  i64: ["0", "-1", "9223372036854775807", "-9007199254740993"],
  u64: ["0", "18446744073709551615", "9223372036854775808"],
  f64: ["0.0", "-1.5", "1.0e300", "0.1"],
  f32: ["0.5", "-2.25", "1.0e10"],
  bool: ["true", "false"],
  string: ['""', '"héllo"', '"a\\nb"', '"😀"'],
};
/** And those a function value can take and give as well. */
const ANY = {
  ...PLAIN,
  E: ["E.A", "E.B"],
  F: ["F.X(3)", "F.Y"],
  P: ['P(1, "x")', 'P(-5, "")'],
  "P?": ['P(3, "q")', "null"],
  "string?": ['"s"', "null"],
  "i32?": ["5", "null"],
  "bool?": ["true", "null"],
  "i32[]": ["[1, 2, 3]", "[7]"],
  "string[]": ['["a", "b"]'],
  "List[i32]": ["[4, 5].to_list()"],
  "Map[string, i32]": ['[("a", 1)].to_map()'],
};

/** A program, the functions it needs, and what to check of its exports. */
function program(seed) {
  const random = mulberry32(seed);
  const below = (n) => Math.floor(random() * n);
  const pick = (xs) => xs[below(xs.length)];
  const top = [TYPES];
  const main = [];
  const env = {};
  const checks = [];
  const expect = (condition, what) => main.push(`if not (${condition})`, `  print("${what}")`);
  for (let k = 0; k < 6; k++) {
    const type = pick(Object.keys(PLAIN));
    top.push(`extern fn same_${k}(x: ${type}) -> ${type}\n`);
    env[`same_${k}`] = (x) => x;
    PLAIN[type].forEach((value, i) => {
      main.push(`let e${k}_${i}: ${type} = ${value}`);
      expect(`same_${k}(e${k}_${i}) == e${k}_${i}`, `same_${k} of value ${i}`);
    });

    const params = Array.from({ length: below(4) }, () => pick(Object.keys(ANY)));
    const ret = pick([...Object.keys(ANY), null]);
    const fn = `fn(${params.join(", ")})${ret ? ` -> ${ret}` : ""}`;
    const nullable = random() < 0.3;
    const held = nullable ? `(${fn})?` : fn;
    const given = params.map((p) => pick(ANY[p]));
    const from = params.indexOf(ret);
    const result = ret && (from >= 0 ? given[from] : pick(ANY[ret]));
    // JavaScript can call it with values of its own only when it can make them.
    const callable = params.every((p) => p in PLAIN);
    const extra = callable ? params.map((p, i) => `, a${i}: ${p}`).join("") : "";
    top.push(
      `extern fn\n  pass_${k}(f: ${held}) -> ${held}\n  wrap_${k}(f: ${held}) -> ${held}\n  call_${k}(f: ${held}${extra})\n`,
      `mut runs_${k} = 0\n`,
      `fn body_${k}(${params.map((p, i) => `a${i}: ${p}`).join(", ")})${ret ? ` -> ${ret}` : ""}\n  runs_${k} += 1${ret ? `\n  ${from >= 0 ? `a${from}` : result}` : ""}\n`,
      `export fn give_${k}() -> ${held} => body_${k}\n`,
      `export fn take_${k}(f: ${held}) -> ${held} => f\n`,
    );
    env[`pass_${k}`] = (f) => f;
    env[`wrap_${k}`] = (f) => f && ((...args) => f(...args));
    env[`call_${k}`] = (f, ...args) => callable && f(...args);
    params.forEach((p, i) => main.push(`let v${k}_${i}: ${p} = ${given[i]}`));
    const args = params.map((_, i) => `v${k}_${i}`);
    if (ret) main.push(`let w${k}: ${ret} = ${result}`);
    for (const how of ["pass", "wrap"]) {
      const f = `${how}_f${k}`;
      main.push(`let ${f}: ${held} = ${how}_${k}(body_${k})`);
      if (nullable) main.push(`let ${f}_there = ${f} else panic("${how}_${k} lost the function")`);
      const call = `${f}${nullable ? "_there" : ""}(${args.join(", ")})`;
      if (ret) expect(`${call} == w${k}`, `${how}_${k} gives something else`);
      else main.push(call);
    }
    main.push(`call_${k}(body_${k}${callable ? args.map((a) => `, ${a}`).join("") : ""})`);
    if (nullable) expect(`pass_${k}(null) == null and wrap_${k}(null) == null`, `null through ${k}`);
    expect(`runs_${k} == ${callable ? 3 : 2}`, `calls of body_${k}`);
    checks.push((exports) => {
      const mine = () => {};
      const its = exports[`give_${k}`]();
      if (typeof its !== "function") return `give_${k} gives ${typeof its}`;
      if (exports[`take_${k}`](mine) !== mine) return `take_${k} changes a JavaScript function`;
      if (exports[`take_${k}`](its) !== its) return `take_${k} changes an Indy function`;
      return null;
    });
  }
  main.push('print("done")');
  return { source: `${top.join("\n")}\nfn main()\n${main.map((line) => `  ${line}`).join("\n")}\n`, env, checks };
}

let failed = 0;
for (let seed = start; seed < start + seeds; seed++) {
  const { source, env, checks } = program(seed);
  for (const optimize of [false, true, "size"]) {
    const lines = [];
    try {
      const { bytes, neededEnv } = compile(source, { optimize });
      const { exports } = await instantiateIndy(bytes, (line) => lines.push(line), neededEnv, env);
      exports.main();
      for (const check of checks) lines.push(check(exports) ?? []);
    } catch (error) {
      lines.push(`stopped: ${error.message}`);
    }
    if (lines.flat().join() === "done") continue;
    failed++;
    if (failed <= 5) console.error(`FAIL seed ${seed}, optimize: ${optimize}: ${lines.flat().join("; ").slice(0, 300)}`);
  }
}
if (failed) {
  console.error(`${failed} builds failed; --seeds 1 --start SEED runs one`);
  process.exit(1);
}
console.log(`OK  ${seeds} programs get back from JavaScript what they sent, in the plain, fast and small builds`);
