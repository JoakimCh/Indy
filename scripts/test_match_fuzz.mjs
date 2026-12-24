#!/usr/bin/env node
/**
 * Random matches on whole numbers, alone, in pairs and in lists, with numbers
 * and ranges that lie at the ends of their type. A model in BigInt says which
 * arm each value takes, and whether the arms leave any value out: then the
 * compiler must ask for one more, and otherwise it must not.
 *
 *   node scripts/test_match_fuzz.mjs [--seeds 1500] [--start 1]   (prints the program when --seeds is 1)
 */
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const { values } = parseArgs({ options: { seeds: { type: "string" }, start: { type: "string" } } });

const TYPES = { i32: [-(2n ** 31n), 2n ** 31n - 1n], u32: [0n, 2n ** 32n - 1n], i64: [-(2n ** 63n), 2n ** 63n - 1n], u64: [0n, 2n ** 64n - 1n] };

/** One program: { source, covered, expected }, expected the arm that each printed value takes. */
function matchProgram(seed) {
  let state = (seed * 2654435761) >>> 0;
  const below = (n) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % n;
  };
  const pick = (xs) => xs[below(xs.length)];
  const type = pick(Object.keys(TYPES));
  const [least, most] = TYPES[type];
  // Few points, so that ranges meet, lie in each other and leave gaps of one.
  const middle = pick([0n, 5n, most / 2n, least / 2n]);
  const points = [least, least + 1n, middle - 1n, middle, middle + 1n, middle + 2n, most - 1n, most].filter((n) => n >= least && n <= most);
  const width = pick([1, 1, 1, 2, 2, 3]);
  const shape = width === 1 ? "one" : pick(["tuple", "list"]);

  /** { text, takes } for one number. */
  function part() {
    const form = below(8);
    if (form === 0) return { text: "_", takes: () => true };
    const a = pick(points);
    if (form === 1) return { text: `${a}`, takes: (n) => n === a };
    if (form === 2) return { text: `..${a}`, takes: (n) => n < a };
    if (form === 3) return { text: `${a}..`, takes: (n) => n >= a };
    const b = pick(points);
    const [lo, hi] = a <= b || below(12) === 0 ? [a, b] : [b, a];
    if (form < 6) return { text: `${lo}..=${hi}`, takes: (n) => n >= lo && n <= hi };
    return { text: `${lo}..${hi}`, takes: (n) => n >= lo && n < hi };
  }
  const arms = Array.from({ length: 1 + below(6) }, () => {
    const patterns = Array.from({ length: below(4) === 0 ? 2 : 1 }, () => Array.from({ length: width }, part));
    return { patterns, never: below(9) === 0 };
  });
  const text = (parts) => (shape === "one" ? parts[0].text : shape === "tuple" ? `(${parts.map((p) => p.text).join(", ")})` : `[${parts.map((p) => p.text).join(", ")}]`);
  const armOf = (value) => arms.findIndex((arm) => !arm.never && arm.patterns.some((parts) => parts.every((p, i) => p.takes(value[i]))));

  // Every kind of value there is: each end that a pattern has, and its neighbours.
  const near = [...new Set(points.flatMap((n) => [n - 1n, n, n + 1n]))].filter((n) => n >= least && n <= most);
  let all = [[]];
  for (let i = 0; i < width; i++) all = all.flatMap((v) => near.map((n) => [...v, n]));
  const covered = all.every((v) => armOf(v) >= 0);
  const names = ["a", "b", "c"].slice(0, width);
  const subject = shape === "one" ? "a" : shape === "tuple" ? `(${names.join(", ")})` : "xs";
  // A list has other lengths too, so there the rest always has an arm.
  const rest = shape === "list" || (!covered && below(2) === 0);
  const shown = Array.from({ length: Math.min(all.length, 40) }, () => pick(all));
  const literal = (n) => (n < 0n && type === "i64" && n === least ? "i64.MIN" : n < 0n && n === least ? "i32.MIN" : `${n}`);
  const source = `fn arm(${names.map((n) => `${n}: ${type}`).join(", ")}) -> i32
${shape === "list" ? `  let xs: List[${type}] = [${names.join(", ")}]\n` : ""}  match ${subject}
${arms.map((arm, i) => `    ${arm.patterns.map(text).join(", ")}${arm.never ? " if a != a" : ""} => ${i}`).join("\n")}
${rest ? "    _ => -1\n" : ""}
fn main()
${shown.map((v) => `  print(arm(${v.map(literal).join(", ")}))`).join("\n")}
`;
  return { source, covered: covered && !rest, needsRest: !covered && !rest, expected: shown.map((v) => armOf(v)) };
}

const start = Number(values.start ?? 1);
const count = Number(values.seeds ?? 1500);
let failed = 0;
let refused = 0;
let whole = 0;
const fail = (seed, why) => {
  if (failed++ < 5) console.log(`FAIL seed ${seed}: ${why}`);
};
for (let seed = start; seed < start + count; seed++) {
  const program = matchProgram(seed);
  if (count === 1) console.log(program.source);
  if (program.covered) whole++;
  for (const optimize of [false, true, "size"]) {
    let module;
    try {
      module = compile(program.source, { optimize });
    } catch (e) {
      if (program.needsRest && /needs a `_ =>` arm/.test(e.message)) {
        refused++;
        break;
      }
      fail(seed, e.message);
      break;
    }
    if (program.needsRest) {
      fail(seed, "some values have no arm, and the compiler takes it");
      break;
    }
    const out = [];
    try {
      runMain(await instantiateIndy(module.bytes, (line) => out.push(Number(line)), module.neededEnv, {}));
    } catch (e) {
      fail(seed, `optimize ${optimize}: ${e.message}`);
      break;
    }
    if (out.join() !== program.expected.join()) {
      fail(seed, `optimize ${optimize}: ${out.join()}, and should be ${program.expected.join()}`);
      break;
    }
  }
}
if (failed > 0) {
  console.log(`${failed} matches go wrong`);
  process.exit(1);
}
console.log(`OK  ${count} matches on numbers take the right arm in every build; ${whole} of them have one for every number, and ${refused} were refused for leaving some out`);
