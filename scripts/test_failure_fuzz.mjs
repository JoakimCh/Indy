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
import { failingProgram } from "./fuzz_failures.mjs";

const option = (name, or) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? or : Number(process.argv[at + 1]);
};
const seeds = option("seeds", 150);
const start = option("start", 1);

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
