#!/usr/bin/env node
/**
 * Compares the library with JavaScript: one Indy program calls its functions,
 * and JavaScript says what each should give for thousands of small random
 * strings, lists, maps, tuples, ranges and byte buffers.
 *
 *   node scripts/test_library.mjs
 *   node scripts/test_library.mjs --seed 5 --rounds 20000
 */
import { parseArgs } from "node:util";
import { compile } from "../src/indy.js";
import { PARTS, disagreements } from "./fuzz_library.mjs";

const { values } = parseArgs({ options: { seed: { type: "string", default: "1" }, rounds: { type: "string", default: "1500" } } });
const found = await disagreements(compile, { seed: Number(values.seed), rounds: Number(values.rounds) });
for (const f of found) console.error(`FAIL ${f}`);
if (found.length) process.exit(1);
console.log(`the library agrees with JavaScript on ${values.rounds} inputs for each of ${PARTS.length} parts, in all three builds`);
