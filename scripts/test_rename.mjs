#!/usr/bin/env node
/**
 * Renames names in the programs of tests/lang and examples/, as an editor
 * would, and compiles what comes out. Another name changes nothing: a local's
 * gives the very same module (or one that prints the same, when another local
 * has that name), and any other still compiles. So a use that the
 * language server misses, or one it takes for another, shows. Half of the new
 * names are ones the program has already, which must be refused where that
 * would change what it means. Go to definition must land on one of the places
 * renamed.
 *
 *   node scripts/test_rename.mjs [--names N] [--seed S] [--root main.indy] [file...]
 *
 * With --root, the files are of that one program, and it is what must compile.
 */
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { IndyLanguageServer } from "../src/lsp/server.js";
import { diskFiles } from "../src/lsp/stdio.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values, positionals } = parseArgs({
  options: { names: { type: "string", default: "3" }, seed: { type: "string", default: "1" }, root: { type: "string" } },
  allowPositionals: true,
});
let state = 0;
// Each file has a row of its own: a new file changes nothing for the others.
const startRow = (file) => {
  state = Number(values.seed);
  for (const c of basename(file)) state = (Math.imul(state, 31) + c.charCodeAt(0)) >>> 0;
};
const below = (n) => {
  state = (Math.imul(state, 1103515245) + 12345) >>> 0;
  return Math.floor(((state >>> 8) / 2 ** 24) * n);
};
const read = (path) => readFileSync(path, "utf8");
const indyIn = (dir) => readdirSync(join(root, dir), { recursive: true }).filter((f) => f.endsWith(".indy")).map((f) => join(root, dir, f));
// A bare Ok is there of an own enum only while that is called Result.
const BY_NAME = "own_option_enum.indy";
const files = positionals.length ? positionals.map((f) => resolve(f)) : [...indyIn("tests/lang"), ...indyIn("examples")].filter((f) => !f.endsWith(BY_NAME));
// These import each other: every name is tried, and every file must compile.
const filesWith = (file) => (/files_\w+$/.test(dirname(file)) ? files.filter((f) => dirname(f) === dirname(file)) : null);

/** The module of a file; texts holds those files that differ from the disk's. */
const build = (file, texts = new Map()) => {
  const text = (path) => texts.get(path) ?? read(path);
  try {
    const { bytes, neededEnv } = compile(text(file), { file, readFile: text, optimize: false });
    return { bytes: Buffer.from(bytes), neededEnv };
  } catch (error) {
    return { error: error.message.split("\n")[0] };
  }
};

/** What a module prints, and how it ends. */
async function printed({ bytes, neededEnv }) {
  const lines = [];
  try {
    await runMain(await instantiateIndy(bytes, (line) => lines.push(String(line)), neededEnv));
  } catch (error) {
    lines.push(error.message);
  }
  return lines.join("\n");
}

/** Text with the edits, last first, so that each still fits. */
const edited = (source, edits) => {
  const lines = source.split("\n");
  const at = (e) => [e.range.start.line, e.range.start.character];
  for (const e of [...edits].sort((a, b) => at(b)[0] - at(a)[0] || at(b)[1] - at(a)[1])) {
    const { line, character } = e.range.start;
    lines[line] = lines[line].slice(0, character) + e.newText + lines[line].slice(e.range.end.character);
  }
  return lines.join("\n");
};

let tried = 0;
const wrong = [];
for (const file of files) {
  startRow(file);
  const source = read(file);
  const main = values.root ? resolve(values.root) : file;
  const before = build(main);
  if (before.error) continue;
  let answer;
  const server = new IndyLanguageServer((m) => (answer = m), diskFiles);
  const uri = pathToFileURL(file).href;
  server.handle({ id: 1, method: "initialize", params: {} });
  server.handle({ method: "textDocument/didOpen", params: { textDocument: { uri, text: source, version: 1 } } });
  for (const timer of server.timers.values()) clearTimeout(timer);
  server.check(uri);
  const lines = source.split("\n");
  const words = lines.flatMap((text, line) => [...text.replace(/#.*/, "").matchAll(/[A-Za-z_]\w*/g)].map((m) => ({ line, character: m.index, word: m[0] })));
  const all = [...new Set(words.map((w) => w.word))];
  const together = filesWith(file);
  for (let n = together ? words.length : Math.min(Number(values.names), words.length); n > 0; n--) {
    const { line, character, word } = words.splice(below(words.length), 1)[0];
    // The host calls main by its name, and an export too.
    if (word === "main") continue;
    const fresh = `${word.startsWith("_") ? "_z" : /^[A-Z]/.test(word) ? "Z" : "z"}q9`;
    const sameCase = all.filter((w) => /^[A-Z]/.test(w) === /^[A-Z]/.test(word) && w !== word && w !== "main");
    const newName = sameCase.length && below(2) ? sameCase[below(sameCase.length)] : fresh;
    server.handle({ id: 2, method: "textDocument/rename", params: { textDocument: { uri }, position: { line, character }, newName } });
    const changes = answer.result?.changes;
    // Names of the language and the library, and words in texts, have no other.
    if (!changes) continue;
    tried++;
    // Its declaration is one of the places renamed.
    server.handle({ id: 3, method: "textDocument/definition", params: { textDocument: { uri }, position: { line, character } } });
    const found = answer.result ?? [];
    if (!found.length || !found.every((d) => changes[d.uri]?.some((e) => e.range.start.line === d.range.start.line))) {
      wrong.push(`${basename(file)}:${line + 1}:${character + 1}: '${word}' is declared at ${found.map((d) => `${basename(d.uri)}:${d.range.start.line + 1}`).join(", ") || "no place"}`);
    }
    const texts = new Map(Object.entries(changes).map(([at, edits]) => [fileURLToPath(at), edited(read(fileURLToPath(at)), edits)]));
    const after = build(main, texts);
    for (const other of values.root ? [] : (together ?? texts.keys())) if (!after.error && other !== file && !build(other).error) after.error = build(other, texts).error;
    const isLocal = !!server.localAt(uri, line + 1, character + 1);
    const same = () => after.bytes.equals(before.bytes);
    if (after.error || (isLocal && !same() && (newName === fresh || (await printed(after)) !== (await printed(before))))) {
      wrong.push(`${basename(file)}:${line + 1}:${character + 1}: '${word}' renamed ${newName}: ${after.error ?? "another module"}`);
    }
  }
}
if (wrong.length) {
  console.error(wrong.join("\n"));
  console.error(`${wrong.length} of ${tried} renames go wrong`);
  process.exit(1);
}
console.log(`all ${tried} renames leave the program as it was`);
