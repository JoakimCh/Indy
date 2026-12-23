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
import { loopProgram, loopResults } from "./fuzz_loops.mjs";

const option = (name, or) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? or : Number(process.argv[at + 1]);
};
const seeds = option("seeds", 150);
const start = option("start", 1);

async function results(source, options) {
  const { bytes, neededEnv } = compile(source, options);
  const { exports } = await instantiateIndy(bytes, () => {}, neededEnv);
  return loopResults(exports);
}

let wrong = 0;
for (let seed = start; seed < start + seeds; seed++) {
  const source = loopProgram(seed);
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
