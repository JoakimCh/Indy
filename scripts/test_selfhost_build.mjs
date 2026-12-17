#!/usr/bin/env node
/**
 * The self-build. The JavaScript compiler builds the Indy compiler
 * (selfhost/compile_main.indy) into stage 1; stage 1 builds the same
 * source into stage 2, and stage 2 builds it into stage 3. All three must
 * be the same bytes: the compiler written in Indy makes what the one
 * written in JavaScript makes, of itself too, and the module it makes
 * works.
 *
 *   node scripts/test_selfhost_build.mjs
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileSelfhost } from "./test_selfhost.mjs";
import { indyCompile, instantiateCompiler } from "./test_selfhost_compile.mjs";
import { describeDifference } from "./wasm_diff.mjs";

const root = new URL("..", import.meta.url).pathname;
const path = join(root, "selfhost/compile_main.indy");
const source = readFileSync(path, "utf8");

const first = compileSelfhost("compile_main.indy");
const stages = [first.bytes];
let compiler = await instantiateCompiler(first.bytes, first.neededEnv);
for (const stage of [2, 3]) {
  const start = performance.now();
  const made = indyCompile(compiler, source, path, true);
  if (made.error) {
    console.error(`stage ${stage - 1} could not build the compiler: ${made.error}`);
    process.exit(1);
  }
  const previous = stages[stages.length - 1];
  const same = previous.length === made.bytes.length && previous.every((b, i) => b === made.bytes[i]);
  if (!same) {
    console.error(`stage ${stage} differs from stage ${stage - 1}`);
    console.error(describeDifference(previous, made.bytes));
    process.exit(1);
  }
  console.log(`stage ${stage - 1} built stage ${stage} in ${((performance.now() - start) / 1000).toFixed(1)} s: ${made.bytes.length} bytes, the same as stage ${stage - 1}`);
  stages.push(made.bytes);
  compiler = await instantiateCompiler(made.bytes, first.neededEnv);
}
console.log("the self-build reaches a fixed point: the Indy compiler builds itself into the same bytes");
