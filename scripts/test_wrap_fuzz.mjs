#!/usr/bin/env node
/**
 * Fuzzing by wrapping: a value of some type is put through constructs that
 * must give it back as it was, [v][0], id(v), (v, 1).0, a field, a map, a
 * lambda, an if, a loop, nested at random. Each case must compile and print
 * the value it started from, in all three builds. test_fuzz checks what
 * programs compute; this checks that every kind of expression works in every
 * kind of place, for every type, which nothing else goes through.
 *
 *   node scripts/test_wrap_fuzz.mjs                (the fixed seeds CI runs)
 *   node scripts/test_wrap_fuzz.mjs --seeds 2000   (more, from seed 1)
 *   node scripts/test_wrap_fuzz.mjs --seed 12      (one, printing its program)
 *
 * A failure prints the case, alone in a program of its own.
 */
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { inWorker, jobsFrom, runSeeds, serveSeeds } from "./fuzz_pool.mjs";
import { CASES, PRELUDE, casesOf, programOf } from "./fuzz_wraps.mjs";

const { values } = parseArgs({ options: { seeds: { type: "string" }, start: { type: "string" }, seed: { type: "string" }, jobs: { type: "string" } } });

/** Why these cases fail together in one build, or null. */
async function fails(cases, optimize) {
  const lines = [];
  try {
    const { bytes, neededEnv } = compile(programOf(cases), { optimize });
    runMain(await instantiateIndy(bytes, (s) => lines.push(String(s)), neededEnv));
  } catch (error) {
    return error.message.split("\n")[0];
  }
  const at = cases.findIndex((c, i) => lines[i] !== `${c.k}: ${c.type.text}`);
  return at < 0 ? null : `printed ${lines[at]}, not ${cases[at].k}: ${cases[at].type.text}`;
}

async function check(seed) {
  const cases = casesOf(seed);
  const failures = [];
  for (const optimize of [true, false, "size"]) {
    if (!(await fails(cases, optimize))) continue;
    for (const c of cases) {
      const why = failures.some((f) => f.k === c.k) ? null : await fails([c], optimize);
      if (why) failures.push({ k: c.k, why: `optimize ${optimize}: ${why}`, program: programOf([c]).slice(PRELUDE.trim().length + 2) });
    }
    if (!failures.length) failures.push({ k: -1, why: `optimize ${optimize}: only together: ${await fails(cases, optimize)}`, program: "" });
  }
  return failures;
}

if (inWorker) {
  serveSeeds(check);
} else {
  const count = values.seed ? 1 : Number(values.seeds ?? 60);
  const first = Number(values.seed ?? values.start ?? 1);
  if (values.seed) console.log(programOf(casesOf(first)));
  const jobs = values.seed ? 1 : jobsFrom(values.jobs);
  let failed = 0;
  await runSeeds(import.meta.url, Array.from({ length: count }, (_, k) => first + k), jobs, check, (seed, failures) => {
    for (const f of failures) {
      failed++;
      console.error(`FAIL seed ${seed}, case ${f.k}: ${f.why}\n${f.program}`);
    }
    return failed < 20;
  });
  if (failed) {
    console.error(`${failed} wrapped values came out wrong`);
    process.exit(1);
  }
  console.log(`all ${count * CASES} wrapped values come out as they went in, in all three builds`);
}
