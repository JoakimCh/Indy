#!/usr/bin/env node
/**
 * Programs whose own eq, cmp, hash, to_str and operators keep a log: all
 * three builds must run them as often, and in the same order. See
 * fuzz_effects.mjs.
 *
 *   node scripts/test_effects_fuzz.mjs                          (the seeds CI runs)
 *   node scripts/test_effects_fuzz.mjs --seeds 700 --start 1000
 *   node scripts/test_effects_fuzz.mjs --seeds 1 --start 96     (one, and its program)
 */
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { effectsProgram } from "./fuzz_effects.mjs";
import { inWorker, jobsFrom, runSeeds, serveSeeds } from "./fuzz_pool.mjs";

const { values } = parseArgs({ options: { seeds: { type: "string", default: "60" }, start: { type: "string", default: "60" }, jobs: { type: "string" } } });

async function outcome(source, optimize) {
  const lines = [];
  try {
    const { bytes, neededEnv } = compile(source, { optimize });
    runMain(await instantiateIndy(bytes, (line) => lines.push(line), neededEnv));
  } catch (error) {
    lines.push(error.span ? `refused: ${error.message}` : `stopped: ${error.message}`);
  }
  return lines;
}

async function check(seed) {
  const source = effectsProgram(seed);
  const plain = await outcome(source, false);
  if (plain.at(-1).startsWith("refused")) return plain.at(-1);
  for (const optimize of [true, "size"]) {
    const lines = await outcome(source, optimize);
    const at = plain.findIndex((line, i) => line !== lines[i]);
    if (at >= 0) return `optimize ${optimize} prints ${lines[at]}, not ${plain[at]}`;
  }
  return null;
}

if (inWorker) {
  serveSeeds(check);
} else {
  const [count, first] = [Number(values.seeds), Number(values.start)];
  if (count === 1) console.log(effectsProgram(first));
  let failed = 0;
  await runSeeds(import.meta.url, Array.from({ length: count }, (_, k) => first + k), jobsFrom(values.jobs), check, (seed, failure) => {
    if (!failure) return;
    failed++;
    console.error(`FAIL seed ${seed}: ${failure}`);
  });
  console.log(failed ? `${failed} of ${count} programs differ` : `all ${count} programs run what they compare and show as often, in the same order, in every build`);
  process.exit(failed ? 1 : 0);
}
