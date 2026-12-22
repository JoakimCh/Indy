#!/usr/bin/env node
/**
 * Random programs that do little but pass small structs around: between
 * functions, branches, loops, nullable locals, lists, tuples, lambdas,
 * function values, mut parameters, enums, other structs and catch_panic. The
 * optimizer takes such structs apart, so the optimized and small builds must
 * print what the plain one does.
 *
 *   node scripts/test_struct_fuzz.mjs [--seeds 1000] [--start 1]   (prints the program when --seeds is 1)
 */
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { structProgram } from "./fuzz_structs.mjs";

const { values } = parseArgs({ options: { seeds: { type: "string" }, start: { type: "string" } } });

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
  const source = structProgram(seed);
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
