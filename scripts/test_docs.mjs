#!/usr/bin/env node
/**
 * Runs the programs in docs/TUTORIAL.md: each ```indy block runs, and prints
 * what the ```output block after it says.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const text = readFileSync(join(root, "docs/TUTORIAL.md"), "utf8");
const blocks = [...text.matchAll(/```(\w+)\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1], body: m[2], at: text.slice(0, m.index).split("\n").length }));

let failed = 0;
let ran = 0;
for (let i = 0; i < blocks.length; i++) {
  const block = blocks[i];
  if (block.lang !== "indy") continue;
  const expected = blocks[i + 1]?.lang === "output" ? blocks[i + 1].body : null;
  ran++;
  const lines = [];
  try {
    const { bytes, neededEnv } = compile(block.body, { tests: true });
    const instance = await instantiateIndy(bytes, (line) => lines.push(line), neededEnv);
    runMain(instance);
    const got = lines.join("\n") + "\n";
    if (expected !== null && got !== expected) {
      failed++;
      console.error(`FAIL TUTORIAL.md:${block.at}: printed\n${got}instead of\n${expected}`);
    } else console.log(`OK  TUTORIAL.md:${block.at}`);
  } catch (error) {
    failed++;
    console.error(`FAIL TUTORIAL.md:${block.at}: ${error.message}`);
  }
}
if (!ran) {
  console.error("FAIL no programs found in TUTORIAL.md");
  failed++;
}
console.log(failed ? `\n${failed} failed` : `\nall ${ran} tutorial programs passed`);
process.exit(failed ? 1 : 0);
