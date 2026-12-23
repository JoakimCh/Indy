#!/usr/bin/env node
/**
 * Types in the test programs as a person does: a line too many, half a line, a
 * dot with nothing after it. The language server answers from what it knew of
 * the text before, and each answer must be about a place in the text as it is.
 * After a change that moves lines and nothing else, the types it shows must be
 * those that a new check gives.
 *
 *   node scripts/test_typing.mjs [--programs N] [--seed N]
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { IndyLanguageServer } from "../src/lsp/server.js";
import { diskFiles } from "../src/lsp/stdio.js";

const { values } = parseArgs({ options: { programs: { type: "string", default: "150" }, seed: { type: "string", default: "1" } } });
let state = Number(values.seed);
const below = (n) => {
  state = (Math.imul(state, 1103515245) + 12345) >>> 0;
  return Math.floor(((state >>> 8) / 2 ** 24) * n);
};
const dir = join(dirname(fileURLToPath(import.meta.url)), "../tests/lang");
const files = readdirSync(dir).filter((f) => f.endsWith(".indy"));

const EDITS = [
  (lines, i) => lines.splice(i, 0, "  let zz = foo("),
  (lines, i) => lines.splice(i, 1),
  (lines, i) => (lines[i] = lines[i].slice(0, below(lines[i].length + 1))),
  (lines, i) => (lines[i] += "."),
  (lines, i) => lines.splice(i, 0, "  "),
];
const wrong = [];
let answers = 0;
for (let n = 0; n < Number(values.programs); n++) {
  const name = files[below(files.length)];
  const uri = pathToFileURL(join(dir, name)).href;
  let text = readFileSync(join(dir, name), "utf8");
  let answer;
  const server = new IndyLanguageServer((m) => "id" in m && (answer = m.result), diskFiles);
  const ask = (method, params) => {
    answer = undefined;
    server.handle({ id: 1, method: `textDocument/${method}`, params: { textDocument: { uri }, ...params } });
    answers++;
    return answer;
  };
  const hints = () => ask("inlayHint", { range: { start: { line: 0, character: 0 }, end: { line: 1e6, character: 0 } } });
  const change = (to) => {
    text = to;
    server.handle({ method: "textDocument/didChange", params: { textDocument: { uri }, contentChanges: [{ text }] } });
    clearTimeout(server.timers.get(uri));
  };
  const say = (what) => wrong.push(`${name}: ${what}`);
  try {
    server.handle({ method: "textDocument/didOpen", params: { textDocument: { uri, text } } });
    const lines = text.split("\n");
    lines.splice(below(lines.length), 0, "# a note", "");
    change(lines.join("\n"));
    const moved = JSON.stringify(hints());
    server.check(uri);
    // (A line inside a text of many lines is no comment.)
    if (!text.includes('"""') && moved !== JSON.stringify(hints())) say("types moved to other places than a check gives");
    for (let step = 0; step < 5; step++) {
      const now = text.split("\n");
      EDITS[below(EDITS.length)](now, below(now.length));
      change(now.join("\n"));
      if (below(2)) server.check(uri);
      const word = ({ start, end }) => (now[start.line] ?? "").slice(start.character, end.character);
      for (const { position } of hints()) {
        const line = now[position.line] ?? "";
        if (!/\w$/.test(line.slice(0, position.character)) || /^\w/.test(line.slice(position.character)) || position.character > line.length) say(`a type at ${position.line + 1}:${position.character} of '${line}'`);
      }
      for (let k = 0; k < 4; k++) {
        const line = below(now.length);
        const at = { position: { line, character: below(now[line].length + 1) } };
        for (const method of ["hover", "completion", "signatureHelp"]) ask(method, at);
        for (const place of ask("definition", at) ?? []) {
          if (place.uri === uri && place.range.end.character > (now[place.range.start.line] ?? "").length) say(`a definition past the end of line ${place.range.start.line + 1}`);
        }
        for (const edit of ask("rename", { ...at, newName: "zz" })?.changes?.[uri] ?? []) {
          if (!/^[A-Za-z_]\w*$/.test(word(edit.range))) say(`a rename of '${word(edit.range)}'`);
        }
      }
      ask("documentSymbol");
    }
  } catch (error) {
    say(error.stack.split("\n").slice(0, 3).join(" "));
  }
}
if (wrong.length) {
  console.error(`${wrong.slice(0, 10).join("\n")}\n${wrong.length} wrong answers`);
  process.exit(1);
}
console.log(`all ${answers} answers while typing are about the text as it is`);
