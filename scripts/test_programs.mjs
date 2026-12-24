/**
 * The programs that plant_bugs.mjs and coverage.mjs compile: those of tests/,
 * and some of each fuzzer. Each is { name, source, options, loops }.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { effectsProgram } from "./fuzz_effects.mjs";
import { failingProgram } from "./fuzz_failures.mjs";
import { loopProgram } from "./fuzz_loops.mjs";
import { Program } from "./fuzz_program.mjs";
import { structProgram } from "./fuzz_structs.mjs";
import { casesOf, programOf } from "./fuzz_wraps.mjs";

const tests = join(dirname(fileURLToPath(import.meta.url)), "../tests");
const read = (path) => readFileSync(path, "utf8");

/** The programs of tests/compile_fail/messages.txt: { expected, source }. */
export const messagePrograms = () =>
  read(join(tests, "compile_fail/messages.txt"))
    .split(/^=== /m)
    .slice(1)
    .map((text) => ({ expected: text.slice(0, text.indexOf("\n")), source: text.slice(text.indexOf("\n") + 1) }));

/** `fuzz` is how many programs of the larger fuzzers to add. */
export function testPrograms(fuzz) {
  const programs = [];
  for (let seed = 1; seed <= fuzz; seed++) {
    programs.push({ name: `fuzz program ${seed}`, source: new Program(seed).build().indy, options: {} });
    programs.push({ name: `loop program ${seed}`, source: loopProgram(seed), options: {}, loops: true });
    if (seed % 2) programs.push({ name: `struct program ${seed}`, source: structProgram(seed), options: {} });
    if (seed % 2) programs.push({ name: `failure program ${seed}`, source: failingProgram(seed), options: {} });
    if (seed % 3 === 1) programs.push({ name: `effects program ${seed}`, source: effectsProgram(seed), options: {} });
    if (seed % 4 === 1) programs.push({ name: `wrap program ${seed}`, source: programOf(casesOf(seed)), options: {} });
  }
  for (const dir of ["lang", "compile_fail"]) {
    for (const name of readdirSync(join(tests, dir))) {
      // A program of several files is a folder with its main.indy.
      const file = join(tests, dir, name, name.startsWith("files_") ? "main.indy" : "");
      if (file.endsWith(".indy")) programs.push({ name: `${dir}/${name}`, source: read(file), options: { file, readFile: read } });
    }
  }
  for (const { expected, source } of messagePrograms()) programs.push({ name: `messages.txt: ${expected}`, source, options: {} });
  return programs;
}
