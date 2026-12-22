/** Checks that the optimizer still removes what it can: see optimized_cases.mjs. */
import { compile } from "../src/indy.js";
import { CASES, shortfall } from "./optimized_cases.mjs";

const wrong = CASES.map((c) => shortfall(compile, c)).filter(Boolean);
for (const w of wrong) console.error(w);
if (wrong.length) process.exit(1);
console.log(`the optimizer does its work in all ${CASES.length} programs`);
