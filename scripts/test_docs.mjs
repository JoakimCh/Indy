#!/usr/bin/env node
/**
 * The docs' programs, checked.
 *
 * - docs/TUTORIAL.md: each ```indy block runs, and prints what the ```output
 *   block after it says.
 * - Every doc: each whole program (one with fn main or export fn) compiles. A
 *   block that builds on the one before it, as a reader reads them, compiles
 *   with that one in front. Blocks that import files are left out.
 * - Every doc: where a snippet says what a print shows, in a comment such as
 *   print(1 + 2 * 3)    # 7, it shows that. A snippet of statements alone runs
 *   inside fn main. Only snippets whose prints each run once are checked.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
const fail = (message) => {
  failed++;
  console.error(`FAIL ${message}`);
};
const blocksOf = (text) => [...text.matchAll(/```(\w*)\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1], body: m[2], at: text.slice(0, m.index).split("\n").length }));

/** A block's declarations, without its fn main, to put in front of the block after it. */
const withoutMain = (body) => body.replace(/^fn main\(\)\n(?:(?:[ \t]+.*)?\n)*/m, "");

async function run(source) {
  const lines = [];
  const { bytes, neededEnv } = compile(source, { tests: true });
  const instance = await instantiateIndy(bytes, (line) => lines.push(String(line)), neededEnv);
  runMain(instance);
  return lines;
}

// --- the tutorial: whole programs and what they print
const tutorial = blocksOf(readFileSync(join(root, "docs/TUTORIAL.md"), "utf8"));
let tutorialRan = 0;
for (let i = 0; i < tutorial.length; i++) {
  const block = tutorial[i];
  if (block.lang !== "indy") continue;
  const expected = tutorial[i + 1]?.lang === "output" ? tutorial[i + 1].body : null;
  tutorialRan++;
  try {
    const got = (await run(block.body)).join("\n") + "\n";
    if (expected !== null && got !== expected) fail(`TUTORIAL.md:${block.at}: printed\n${got}instead of\n${expected}`);
  } catch (error) {
    fail(`TUTORIAL.md:${block.at}: ${error.message}`);
  }
}
if (!tutorialRan) fail("no programs found in TUTORIAL.md");

// --- every doc: programs compile, and printed values match their comments
const DECLARATION = /^(pub |fn |struct |enum |import |module |export |extern |const |type |interface |test |profile |memory |global )/;
const docs = [...readdirSync(join(root, "docs")).filter((f) => f.endsWith(".md") && f !== "TUTORIAL.md").map((f) => `docs/${f}`), "README.md"];
let compiled = 0;
let values = 0;
for (const doc of docs) {
  const blocks = blocksOf(readFileSync(join(root, doc), "utf8")).filter((b) => b.lang === "text" || b.lang === "indy");
  let previous = null;
  for (const block of blocks) {
    const lines = block.body.split("\n");
    const declares = lines.some((l) => DECLARATION.test(l));
    const whole = /^(fn main\(\)|export fn )/m.test(block.body);
    const checksValues = /^\s*print\(.*\)\s+#\s*\S/m.test(block.body);
    if (/^import /m.test(block.body) || (!whole && !(checksValues && !declares))) {
      if (declares) previous = block;
      continue;
    }
    const source = whole ? block.body : `fn main()\n${lines.map((l) => (l ? `  ${l}` : l)).join("\n")}`;
    // As a reader would: alone, or after the block before it.
    let program = source;
    try {
      compile(program, {});
    } catch (error) {
      program = previous ? `${withoutMain(previous.body)}\n${source}` : null;
      try {
        if (!program) throw error;
        compile(program, {});
      } catch {
        fail(`${doc}:${block.at}: ${(error.errors?.[0] ?? error).message.split("\n")[0]}`);
        continue;
      }
    }
    compiled++;
    if (declares) previous = block;
    if (!checksValues || /^\s*(extern |for |while )/m.test(program)) continue;
    const prints = program.split("\n").filter((l) => /^\s*print\(/.test(l));
    let out;
    try {
      out = await run(program);
    } catch (error) {
      fail(`${doc}:${block.at}: ${error.message.split("\n")[0]}`);
      continue;
    }
    if (out.length !== prints.length) continue;
    prints.forEach((line, i) => {
      const said = line.match(/#\s*(.*)$/)?.[1];
      // A comment in words, such as "# the shared score", says no value.
      if (said === undefined || /^[a-z]{3,} [a-z]/.test(said)) return;
      values++;
      const got = out[i];
      if (said !== got && ![" ", ":", ","].some((sep) => said.startsWith(got + sep))) {
        fail(`${doc}:${block.at}: ${line.trim()} printed ${JSON.stringify(got)}`);
      }
    });
  }
}
if (compiled < 25) fail(`only ${compiled} doc programs compiled; the docs hold more`);

console.log(failed
  ? `\n${failed} failed`
  : `all ${tutorialRan} tutorial programs passed; ${compiled} doc programs compile, and ${values} printed values match the docs`);
process.exit(failed ? 1 : 0);
