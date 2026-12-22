#!/usr/bin/env node
/** Run language, diagnostics, assembler, host, and lab smoke. */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;

function run(script, ...args) {
  console.log(`\n>>> ${[script, ...args].join(" ")}`);
  const r = spawnSync(node, [join(root, script), ...args], { stdio: "inherit" });
  if (r.error || r.signal) console.error(r.error ?? `${script} terminated by ${r.signal}`);
  if (r.status !== 0) process.exit(r.status ?? 1);
}

run("scripts/test_lang.mjs");
run("scripts/test_compile_fail.mjs");
run("scripts/test_assemble.mjs");
run("scripts/test_optimizer.mjs");
run("scripts/test_arena.mjs");
run("scripts/test_simd.mjs");
run("scripts/test_simd_shapes.mjs");
run("scripts/test_threads.mjs");
run("scripts/test_jspi.mjs");
run("scripts/test_memories.mjs");
run("scripts/test_selfhost.mjs");
run("scripts/test_selfhost_asm.mjs");
run("scripts/test_selfhost_passes.mjs");
run("scripts/test_selfhost_link.mjs");
run("scripts/test_selfhost_analyze.mjs");
run("scripts/test_selfhost_compile.mjs", "--all", "--strict");
run("scripts/test_selfhost_compile.mjs", "--all", "--fuzz", "100");
run("scripts/test_selfhost_compile.mjs", "--mutants", "500");
run("scripts/test_selfhost_build.mjs");
run("scripts/test_wasm_compiler.mjs");
run("scripts/test_generated.mjs");
run("scripts/test_fuzz.mjs");
run("scripts/test_crash_fuzz.mjs");
run("scripts/test_syntax_fuzz.mjs");
run("scripts/test_host.mjs");
run("scripts/test_cli.mjs");
run("scripts/test_lsp.mjs");
run("scripts/test_format.mjs");
run("scripts/test_docs.mjs");
run("scripts/test_playground.mjs");
run("scripts/test_playground.mjs", "--built");
run("scripts/test_compare.mjs");
run("scripts/smoke_all.mjs");
console.log("\nall test suites passed");
