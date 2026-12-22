#!/usr/bin/env node
/**
 * Differential fuzzing: random Indy programs, each written twice, once in Indy
 * and once as the JavaScript that means the same. A program passes when the
 * optimized build, the unoptimized build, the build for small code and the
 * JavaScript print the same lines. The programs mix what the optimizer rewrites: small functions it
 * inlines, Options it keeps in locals, List pipelines it fuses, mut variables
 * that lambdas capture, structs, generics, loops of every form, bools compared
 * with == and !=, formatted text, i64 and u64 arithmetic (as BigInt in the
 * JavaScript), f64 and f32 arithmetic, constant divisors, rotates, bit counts,
 * loads and stores in linear memory, vectors of every shape, arena slices,
 * a module block that holds the helpers, and the language features of
 * fuzz_features.mjs (match, enums, tuples, List and Set methods, while let,
 * catch_panic, tests for null that narrow, interface values, own iterators). A few indices reach past the end on purpose: both sides
 * then panic with the same message. The generator is in fuzz_program.mjs.
 *
 *   node scripts/test_fuzz.mjs                  (the fixed seeds CI runs)
 *   node scripts/test_fuzz.mjs --seeds 2000     (more, from seed 1)
 *   node scripts/test_fuzz.mjs --seed 1234      (one, printing its program)
 *   node scripts/test_fuzz.mjs --jobs 2         (on 2 threads; the default is
 *                                               one per core but one)
 *   node scripts/test_fuzz.mjs --focus f32x4,panics --seeds 2000
 *                                               (more of some areas: simd, a
 *                                               vector shape, slices, panics,
 *                                               modules, features, match, enums,
 *                                               tuples, lists, sets, catch,
 *                                               options, shared, tables)
 *
 * A failure prints the seed and writes the program to fuzz-<seed>.indy.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain, COMPILE_OPTIONS } from "../src/indy.js";
import { Program, FOCUS_AREAS, setFocus } from "./fuzz_program.mjs";
import { inWorker, jobsFrom, runSeeds, serveSeeds } from "./fuzz_pool.mjs";

const { values } = parseArgs({
  options: {
    seeds: { type: "string" },
    start: { type: "string" },
    seed: { type: "string" },
    keep: { type: "boolean" },
    focus: { type: "string" },
    jobs: { type: "string" },
  },
});

const focus = (values.focus ?? "").split(",").map((a) => a.trim()).filter(Boolean);
for (const area of focus) {
  if (!FOCUS_AREAS.includes(area)) {
    console.error(`unknown focus '${area}': choose from ${FOCUS_AREAS.join(", ")}`);
    process.exit(2);
  }
}
setFocus(focus);

async function runIndy(source, optimize) {
  const { bytes, neededEnv } = compile(source, { optimize });
  if (!WebAssembly.validate(bytes, COMPILE_OPTIONS)) throw new Error("the module does not validate");
  const lines = [];
  const instance = await instantiateIndy(bytes, (s) => lines.push(String(s)), neededEnv);
  try {
    runMain(instance);
  } catch (error) {
    // A panic ends the program; the twin records it the same way.
    if (error?.name !== "IndyPanic") throw error;
    lines.push(`panic: ${error.message}`);
  }
  return lines;
}

/** null when the program agrees, or what went wrong; panicked when it ended in a panic. */
async function check(seed) {
  const { indy, js } = new Program(seed).build();
  const expected = new Function(js)();
  const results = {};
  const modes = { optimized: true, unoptimized: false, small: "size" };
  for (const [mode, optimize] of Object.entries(modes)) {
    try {
      results[mode] = await runIndy(indy, optimize);
    } catch (error) {
      return { seed, indy, js, why: `${mode} build failed: ${error.message.split("\n")[0]}` };
    }
  }
  for (const [mode, lines] of Object.entries(results)) {
    const at = Math.max(lines.length, expected.length);
    for (let i = 0; i < at; i++) {
      if (lines[i] !== expected[i]) {
        return { seed, indy, js, why: `${mode} line ${i + 1}: got ${lines[i]}, JavaScript gives ${expected[i]}` };
      }
    }
  }
  return { panicked: expected.at(-1)?.startsWith("panic: ") ?? false };
}

if (inWorker) {
  serveSeeds(check);
} else {
  let panics = 0;
  const first = Number(values.seed ?? values.start ?? 1);
  const count = values.seed ? 1 : Number(values.seeds ?? 150);
  const jobs = values.seed ? 1 : jobsFrom(values.jobs);
  const seeds = Array.from({ length: count }, (_, k) => first + k);
  let failures = 0;
  await runSeeds(import.meta.url, seeds, jobs, check, (seed, failure) => {
    if (values.seed) console.log(new Program(seed).build().indy);
    if (failure.panicked !== undefined) {
      if (failure.panicked) panics++;
      return;
    }
    failures++;
    const file = `fuzz-${seed}.indy`;
    writeFileSync(file, failure.indy);
    if (values.keep) writeFileSync(`fuzz-${seed}.js`, failure.js);
    console.error(`FAIL seed ${seed}: ${failure.why} (program in ${file})`);
    if (failures >= 5) return false;
  });
  if (failures) {
    console.error(`\n${failures} fuzz programs disagree`);
    process.exit(1);
  }
  console.log(`all ${count} fuzz programs agree in all three builds and with JavaScript (${panics} end in a panic, ${jobs} ${jobs === 1 ? "thread" : "threads"})`);
}
