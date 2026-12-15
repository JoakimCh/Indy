#!/usr/bin/env node
/**
 * Checks that a change to the compiler leaves its output exactly as it was:
 * every test and example, and programs from the fuzzer's generator, are
 * compiled by the working tree and by the compiler of a git revision, with
 * and without the optimizer, and the modules, source maps and WAT compared.
 * For changes meant to make the compiler faster or its code clearer.
 *
 *   node scripts/check_same_output.mjs                    (against HEAD, 400 generated programs)
 *   node scripts/check_same_output.mjs --ref main --programs 3000
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Program } from "./fuzz_program.mjs";

const { values } = parseArgs({ options: { ref: { type: "string" }, programs: { type: "string" } } });
const ref = values.ref ?? "HEAD";
const programs = Number(values.programs ?? 400);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// The revision's compiler, in a directory of its own.
const old = mkdtempSync(join(tmpdir(), "indy-same-"));
try {
  const archive = execFileSync("git", ["archive", ref, "src", "lib"], { cwd: root, maxBuffer: 1 << 28 });
  execFileSync("tar", ["-x", "-C", old], { input: archive });
  const before = (await import(pathToFileURL(join(old, "src/compiler/compile.js")).href)).compile;
  const after = (await import("../src/compiler/compile.js")).compile;

  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "compile_fail") walk(path);
      } else if (name.endsWith(".indy")) {
        files.push(path);
      }
    }
  };
  walk(join(root, "tests"));
  walk(join(root, "examples"));
  const inputs = [
    ...files.map((path) => ({ name: relative(root, path), source: readFileSync(path, "utf8"), file: path })),
    ...Array.from({ length: programs }, (_, k) => ({ name: `generated program ${k + 1}`, source: new Program(k + 1).build().indy })),
  ];

  const digest = (compile, { source, file }, optimize) => {
    try {
      const r = compile(source, { file, optimize, readFile: (p) => readFileSync(p, "utf8") });
      return createHash("sha256").update(r.bytes).update(JSON.stringify(r.sourceMap ?? null)).update(r.wat ?? "").digest("hex");
    } catch (e) {
      return `error: ${String(e?.message).split("\n")[0]}`;
    }
  };
  const differ = [];
  for (const input of inputs) {
    for (const optimize of [true, false]) {
      const a = digest(before, input, optimize);
      const b = digest(after, input, optimize);
      if (a !== b) differ.push(`${input.name} (${optimize ? "optimized" : "unoptimized"})${a.startsWith("error") || b.startsWith("error") ? `: ${ref} ${a.slice(0, 80)}, now ${b.slice(0, 80)}` : ""}`);
    }
  }
  if (differ.length) {
    console.error(`${differ.length} outputs differ from ${ref}:\n  ${differ.slice(0, 30).join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log(`all ${inputs.length * 2} outputs are the same as ${ref}'s (${files.length} files and ${programs} generated programs, with and without the optimizer)`);
  }
} finally {
  rmSync(old, { recursive: true, force: true });
}
