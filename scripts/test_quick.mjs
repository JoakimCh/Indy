#!/usr/bin/env node
/**
 * A quick run of the test suite, for while you work. It runs every suite
 * test_all runs, several at a time, and the three fuzzers on fewer seeds
 * (the first seeds of the fixed set CI runs). It prints a line per suite and
 * the output of any that fail. Before a commit, run the full suite:
 * `node scripts/test_all.mjs`.
 *
 *   node scripts/test_quick.mjs                 (everything, quickly)
 *   node scripts/test_quick.mjs lang optimizer  (only suites whose names hold one of these)
 *   node scripts/test_quick.mjs --jobs 2        (two suites at a time; the default is one per core)
 */
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values, positionals } = parseArgs({ options: { jobs: { type: "string" } }, allowPositionals: true });

// The fuzzers first: they are the longest, so they start while the rest run.
// Each runs on one thread, since the suites already run side by side.
const SUITES = [
  ["crash_fuzz", "scripts/test_crash_fuzz.mjs", "--seeds", "300", "--jobs", "1"],
  ["syntax_fuzz", "scripts/test_syntax_fuzz.mjs", "--seeds", "60", "--jobs", "1"],
  ["fuzz", "scripts/test_fuzz.mjs", "--seeds", "40", "--jobs", "1"],
  ["lang", "scripts/test_lang.mjs"],
  ["cli", "scripts/test_cli.mjs"],
  ["compare", "scripts/test_compare.mjs"],
  ["optimizer", "scripts/test_optimizer.mjs"],
  ["compile_fail", "scripts/test_compile_fail.mjs"],
  ["assemble", "scripts/test_assemble.mjs"],
  ["arena", "scripts/test_arena.mjs"],
  ["simd", "scripts/test_simd.mjs"],
  ["simd_shapes", "scripts/test_simd_shapes.mjs"],
  ["threads", "scripts/test_threads.mjs"],
  ["jspi", "scripts/test_jspi.mjs"],
  ["memories", "scripts/test_memories.mjs"],
  ["selfhost", "scripts/test_selfhost.mjs"],
  ["selfhost_asm", "scripts/test_selfhost_asm.mjs", "--quick"],
  ["selfhost_passes", "scripts/test_selfhost_passes.mjs", "--quick"],
  ["selfhost_link", "scripts/test_selfhost_link.mjs"],
  ["selfhost_analyze", "scripts/test_selfhost_analyze.mjs"],
  ["selfhost_compile", "scripts/test_selfhost_compile.mjs", "--all", "--strict", "--quick"],
  ["selfhost_fuzz", "scripts/test_selfhost_compile.mjs", "--all", "--fuzz", "40"],
  ["selfhost_mutants", "scripts/test_selfhost_compile.mjs", "--mutants", "200"],
  ["selfhost_build", "scripts/test_selfhost_build.mjs"],
  ["wasm_compiler", "scripts/test_wasm_compiler.mjs"],
  ["generated", "scripts/test_generated.mjs"],
  ["host", "scripts/test_host.mjs"],
  ["lsp", "scripts/test_lsp.mjs"],
  ["format", "scripts/test_format.mjs"],
  ["docs", "scripts/test_docs.mjs"],
  ["playground", "scripts/test_playground.mjs"],
  ["playground_wasm", "scripts/test_playground.mjs", "--built"],
  ["smoke", "scripts/smoke_all.mjs"],
];

const chosen = positionals.length ? SUITES.filter(([name]) => positionals.some((p) => name.includes(p))) : SUITES;
if (!chosen.length) {
  console.error(`no suite matches ${positionals.join(", ")}; the suites are ${SUITES.map(([name]) => name).join(", ")}`);
  process.exit(2);
}
const jobs = values.jobs ? Number(values.jobs) : availableParallelism();
if (!Number.isInteger(jobs) || jobs < 1) {
  console.error(`--jobs takes a whole number of at least 1, not '${values.jobs}'`);
  process.exit(2);
}

function run([name, script, ...args]) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(process.execPath, [join(root, script), ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code, signal) => {
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const ok = code === 0;
      console.log(`${ok ? "ok  " : "FAIL"} ${name.padEnd(13)} ${seconds.padStart(5)} s`);
      resolve({ name, ok, output: ok ? "" : `${output}${signal ? `\nterminated by ${signal}` : ""}` });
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
console.log(`\nall ${results.length} suites passed in ${seconds} s (quick run; node scripts/test_all.mjs is the full one)`);
