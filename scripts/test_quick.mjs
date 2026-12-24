#!/usr/bin/env node
/**
 * A quick run of the test suite, for while you work. It runs every suite
 * test_all runs, several at a time, and three of the fuzzers on fewer seeds
 * (the first seeds of the fixed set CI runs). It prints a line per suite and
 * the output of any that fail. Before a commit, run the full suite:
 * `node scripts/test_all.mjs`.
 *
 *   node scripts/test_quick.mjs                 (everything, quickly)
 *   node scripts/test_quick.mjs lang optimizer  (only suites whose names hold one of these)
 *   node scripts/test_quick.mjs --full          (what test_all runs: every seed)
 *   node scripts/test_quick.mjs --jobs 2        (two suites at a time; the default is one per core)
 */
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect, parseArgs } from "node:util";
import { Worker } from "node:worker_threads";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values, positionals } = parseArgs({ options: { jobs: { type: "string" }, full: { type: "boolean" } }, allowPositionals: true });

// The longest first, so that none of them is left to run alone at the end.
// Each runs on one thread, since the suites already run side by side.
const SUITES = [
  ["rewrites", "scripts/test_rewrites.mjs"],
  ["rename", "scripts/test_rename.mjs"],
  ["typing", "scripts/test_typing.mjs"],
  ["crash_fuzz", "scripts/test_crash_fuzz.mjs", "--seeds", "300", "--jobs", "1"],
  ["syntax_fuzz", "scripts/test_syntax_fuzz.mjs", "--seeds", "60", "--jobs", "1"],
  ["fuzz", "scripts/test_fuzz.mjs", "--seeds", "40", "--jobs", "1"],
  // What the usual mix has too little of.
  ["fuzz_focus", "scripts/test_fuzz.mjs", "--seeds", "40", "--jobs", "1", "--focus", "panics,slices,shared,tables"],
  ["struct_fuzz", "scripts/test_struct_fuzz.mjs"],
  ["null_fuzz", "scripts/test_null_fuzz.mjs"],
  ["number_fuzz", "scripts/test_number_fuzz.mjs"],
  ["effects_fuzz", "scripts/test_effects_fuzz.mjs", "--jobs", "1"],
  ["boundary_fuzz", "scripts/test_boundary_fuzz.mjs"],
  ["types_fuzz", "scripts/test_types_fuzz.mjs"],
  ["loop_fuzz", "scripts/test_loop_fuzz.mjs"],
  ["failure_fuzz", "scripts/test_failure_fuzz.mjs"],
  ["wrap_fuzz", "scripts/test_wrap_fuzz.mjs", "--jobs", "1"],
  ["address_fuzz", "scripts/test_address_fuzz.mjs"],
  ["grid", "scripts/test_grid.mjs"],
  ["pairs", "scripts/test_pairs.mjs"],
  ["values", "scripts/test_values.mjs"],
  ["nesting", "scripts/test_nesting.mjs"],
  ["const_fuzz", "scripts/test_const_fuzz.mjs", "--jobs", "1"],
  ["library", "scripts/test_library.mjs"],
  ["lang", "scripts/test_lang.mjs"],
  ["cli", "scripts/test_cli.mjs"],
  ["compare", "scripts/test_compare.mjs"],
  ["optimizer", "scripts/test_optimizer.mjs"],
  ["optimized", "scripts/test_optimized.mjs"],
  ["capitals", "scripts/test_capitals.mjs"],
  ["compile_fail", "scripts/test_compile_fail.mjs"],
  ["arena", "scripts/test_arena.mjs"],
  ["simd", "scripts/test_simd.mjs"],
  ["simd_shapes", "scripts/test_simd_shapes.mjs"],
  ["threads", "scripts/test_threads.mjs"],
  ["jspi", "scripts/test_jspi.mjs"],
  ["memories", "scripts/test_memories.mjs"],
  ["selfhost_build", "scripts/test_selfhost_build.mjs"],
  ["generated", "scripts/test_generated.mjs"],
  ["warnings", "scripts/test_warnings.mjs"],
  ["host", "scripts/test_host.mjs"],
  ["lsp", "scripts/test_lsp.mjs"],
  ["lsp_fuzz", "scripts/test_lsp_fuzz.mjs"],
  ["locals", "scripts/test_locals.mjs"],
  ["format", "scripts/test_format.mjs"],
  ["docs", "scripts/test_docs.mjs"],
  ["playground", "scripts/test_playground.mjs"],
  ["smoke", "scripts/smoke_all.mjs"],
];

// The full run gives the fuzzers their whole fixed set.
if (values.full) for (const suite of SUITES) if (suite.includes("--seeds")) suite.splice(suite.indexOf("--seeds"), 2);
// The compiler is built once, before the suites that would each build it.
await (await import("../src/compiler/build.js")).compilerBytes();

const chosen = positionals.length ? SUITES.filter(([name]) => positionals.some((p) => name.includes(p))) : SUITES;
if (!chosen.length) {
  console.error(`no suite matches ${positionals.join(", ")}; the suites are ${SUITES.map(([name]) => name).join(", ")}`);
  process.exit(2);
}
process.chdir(root);
const jobs = values.jobs ? Number(values.jobs) : availableParallelism();
if (!Number.isInteger(jobs) || jobs < 1) {
  console.error(`--jobs takes a whole number of at least 1, not '${values.jobs}'`);
  process.exit(2);
}

// Each suite is a thread of this process, not a process of its own: V8 then
// makes fast code of the compiler once for all of them, which halves the
// time. A suite still has its own globals, and its process.exit ends only it.
function run([name, script, ...argv]) {
  return new Promise((resolve) => {
    const started = performance.now();
    const worker = new Worker(join(root, script), { argv, stdout: true, stderr: true });
    let output = "";
    worker.stdout.on("data", (chunk) => (output += chunk));
    worker.stderr.on("data", (chunk) => (output += chunk));
    let thrown = "";
    worker.on("error", (error) => (thrown = inspect(error)));
    worker.on("exit", (code) => {
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const ok = code === 0 && !thrown;
      console.log(`${ok ? "ok  " : "FAIL"} ${name.padEnd(13)} ${seconds.padStart(5)} s`);
      resolve({ name, ok, output: ok ? "" : `${output}${thrown}` });
    });
  });
}

const started = performance.now();
const queue = [...chosen];
const results = [];
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (queue.length) results.push(await run(queue.shift()));
  }),
);
const failed = results.filter((r) => !r.ok);
for (const { name, output } of failed) console.log(`\n>>> ${name}\n${output.trimEnd()}`);
const seconds = ((performance.now() - started) / 1000).toFixed(1);
if (failed.length) {
  console.log(`\n${failed.length} of ${results.length} suites failed (${seconds} s): ${failed.map((r) => r.name).join(", ")}`);
  process.exit(1);
}
console.log(`\nall ${results.length} suites passed in ${seconds} s ${values.full ? "" : " (quick run; node scripts/test_all.mjs is the full one)"}`);
