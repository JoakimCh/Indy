#!/usr/bin/env node
/**
 * The language server while someone types: it opens a program, takes small
 * edits that mostly break it, and is asked everything at random places after
 * each, before and after its check. It must answer, and with places that are
 * in the text: a reference is where the name is written, and an inlay hint
 * stands after a name.
 *
 *   node scripts/test_lsp_fuzz.mjs                       (the seeds CI runs)
 *   node scripts/test_lsp_fuzz.mjs --seeds 200 --start 1000
 */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { names } from "../src/compiler/index.js";
import { IndyLanguageServer } from "../src/lsp/server.js";
import { diskFiles } from "../src/lsp/stdio.js";
import { corpus, mulberry32 } from "./fuzz_mutate.mjs";

const { values } = parseArgs({ options: { seeds: { type: "string", default: "12" }, start: { type: "string", default: "1" } } });
const INSERTED = ["(", ".", "x", " ", '"', ")", "[", ","];
const problems = [];
let asked = 0;

const files = corpus.filter((c) => c.source.length < 6000);
for (let seed = Number(values.start); seed < Number(values.start) + Number(values.seeds); seed++) {
  const random = mulberry32(seed);
  const pick = (n) => Math.floor(random() * n);
  const { path, source } = files[pick(files.length)];
  const uri = pathToFileURL(path).href;
  const textDocument = { uri };
  let text = source;
  let step = 0;
  let answer;
  let diagnostics = [];
  const server = new IndyLanguageServer((m) => {
    if (!m.method) answer = m.result;
    else if (m.params.uri === uri) ({ diagnostics } = m.params);
  }, diskFiles);
  // Checks only when told to.
  server.scheduleCheck = () => {};
  const problem = (what) => problems.push(`seed ${seed}, ${path.split("/").slice(-2).join("/")}, edit ${step}: ${what}`);
  const ask = (method, params) => {
    answer = undefined;
    asked++;
    try {
      server.handle({ id: 1, method: `textDocument/${method}`, params: { textDocument, ...params } });
    } catch (error) {
      problem(`${method} throws ${error.stack.split("\n").slice(0, 3).join(" ")}`);
    }
    return answer;
  };
  const within = ({ start, end }, what) => {
    const lines = text.split("\n");
    for (const { line, character } of [start, end]) {
      if (line < 0 || line > lines.length || character < 0 || character > (lines[line] ?? "").length + 1) problem(`${what} at ${line + 1}:${character + 1} is outside the text`);
    }
  };

  ask("didOpen", { textDocument: { uri, text } });
  for (step = 1; step <= 6; step++) {
    const lines = text.split("\n");
    const at = pick(lines.length);
    const line = lines[at];
    const col = pick(line.length + 1);
    [
      () => lines.splice(at, 1),
      () => (lines[at] = line.slice(0, col)),
      () => lines.splice(at, 0, ""),
      () => lines.splice(at, 0, lines[pick(lines.length)]),
      () => (lines[at] = line.slice(0, col) + INSERTED[pick(INSERTED.length)] + line.slice(col)),
      () => (lines[at] = line.slice(0, col) + line.slice(col + 1)),
      () => lines.splice(0, lines.length, ...source.split("\n")),
    ][pick(7)]();
    text = lines.join("\n");
    ask("didChange", { contentChanges: [{ text }] });
    for (const checked of [false, true]) {
      if (checked) {
        ask("didSave");
        for (const d of diagnostics) within(d.range, "a mistake");
      }
      const now = text.split("\n");
      for (const { position: p, label } of ask("inlayHint", { range: { start: { line: 0 }, end: { line: 1e6 } } }) ?? []) {
        const on = now[p.line] ?? "";
        if (!/\w$/.test(on.slice(0, p.character)) || /^\w/.test(on.slice(p.character))) problem(`the hint '${label}' stands in ${JSON.stringify(on)} at ${p.character}`);
      }
      ask("documentSymbol");
      ask("formatting", { options: {} });
      const all = names(text);
      for (let i = 0; i < 8; i++) {
        const token = all.length && random() < 0.7 ? all[pick(all.length)] : null;
        const row = token ? token.line - 1 : pick(now.length);
        const position = { line: row, character: token ? token.col - 1 + pick(token.name.length) : pick(now[row].length + 2) };
        for (const method of ["hover", "completion", "signatureHelp"]) ask(method, { position });
        for (const d of ask("definition", { position }) ?? []) if (d.uri === uri) within(d.range, "a definition");
        for (const { uri: file, range } of ask("references", { position, context: { includeDeclaration: true } }) ?? []) {
          if (file !== uri) continue;
          within(range, "a reference");
          const found = now[range.start.line]?.slice(range.start.character, range.end.character);
          if (token && found !== token.name) problem(`a reference to ${token.name} is at ${JSON.stringify(found)}`);
        }
        ask("rename", { position, newName: "fresh_name" });
      }
    }
  }
}
for (const p of problems.slice(0, 20)) console.error(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} problems` : `the language server answered ${asked} times while programs were typed`);
process.exit(problems.length ? 1 : 0);
