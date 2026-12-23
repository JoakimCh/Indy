#!/usr/bin/env node
/**
 * Lists the parts of the compiler that no test program reaches. It builds, in
 * memory, a compiler that notes which of its blocks run, and gives it the
 * programs of tests/ and of the fuzzers, in every kind of build. A block that
 * never ran is dead, or has no test: write a program that reaches it.
 *
 *   node scripts/coverage.mjs                       (about a minute)
 *   node scripts/coverage.mjs --files narrow,sink   (only those of selfhost/)
 *   node scripts/coverage.mjs --errors              (the error messages too)
 *   node scripts/coverage.mjs --programs 500        (more fuzz programs)
 *
 * No file changes. It prints the line that a block is under, and its first line.
 */
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadCompiler } from "../src/compiler/compiler.js";
import { compile } from "../src/compiler/index.js";
import { testPrograms } from "./test_programs.mjs";

const { values } = parseArgs({ options: { files: { type: "string" }, errors: { type: "boolean" }, programs: { type: "string", default: "100" } } });
const selfhost = join(dirname(fileURLToPath(import.meta.url)), "../selfhost");
const main = join(selfhost, "compile_main.indy");
const read = (path) => readFileSync(path, "utf8");
const indent = (line) => /^ */.exec(line)[0].length;

/** A line without its comment, and with nothing inside its strings and characters. */
function bare(line) {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "#") break;
    const char = /^'(\\.|[^\\'])'/.exec(line.slice(i));
    if (char) {
      out += "0";
      i += char[0].length - 1;
    } else if (line[i] === '"') {
      out += '""';
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] !== "\\") continue;
        i++;
        // \{...} may hold strings of its own.
        for (let depth = line[i] === "{" ? 1 : 0; depth; ) depth += { "{": 1, "}": -1 }[line[++i]] ?? 0;
      }
    } else out += line[i];
  }
  return out.trimEnd();
}

// Every place an indented block starts in a function: [{ file, at, body }].
const blocks = [];
// The lines to add, by file: under line `at`, a call that notes block `n`.
const notes = new Map();
for (const name of readdirSync(selfhost).filter((f) => f.endsWith(".indy"))) {
  const lines = read(join(selfhost, name)).split("\n");
  const own = [];
  let inside = false;
  lines.forEach((line, at) => {
    const code = bare(line);
    if (!code.trim()) return;
    if (indent(line) === 0 && !/^[)\]]/.test(code)) inside = /^(pub |export |inline )*fn /.test(code);
    const next = lines.findIndex((l, k) => k > at && bare(l).trim());
    // A line that ends so goes on in the next, which is no block of its own.
    if (!inside || next < 0 || indent(lines[next]) <= indent(line) || /(=>|=|\bthen|[,([+])$/.test(code)) return;
    own.push({ at, n: blocks.length, by: indent(lines[next]) });
    blocks.push({ file: name, at, line: line.trim(), body: lines[next].trim() });
  });
  notes.set(name, own);
}

const withNotes = (path) => {
  const name = basename(path);
  const lines = read(path).split("\n");
  for (const { at, n, by } of notes.get(name) ?? []) lines[at] += `\n${" ".repeat(by)}cover(${n})`;
  const text = lines.join("\n");
  return path === main ? text.replace("extern fn ", "extern fn cover(n: i32)\nextern fn ") : text;
};

// Some lines take no statement under them, such as a match: the compiler says
// which, and those are left out.
let bytes;
for (;;) {
  try {
    ({ bytes } = compile(withNotes(main), { file: main, readFile: withNotes }));
    break;
  } catch (error) {
    if (!error.errors) throw error;
    let dropped = 0;
    for (const { span } of error.errors) {
      const name = basename(span?.file ?? main);
      const own = notes.get(name);
      // Where each note is in the changed text.
      const from = name === basename(main) ? 2 : 1;
      const near = own.map((note, k) => [Math.abs(note.at + 1 + k + from - (span?.line ?? 0)), k]).sort((a, b) => a[0] - b[0])[0];
      if (!near || near[0] > 6) continue;
      own.splice(near[1], 1);
      dropped++;
    }
    if (!dropped) throw error;
  }
}

const ran = new Uint8Array(blocks.length);
const compiler = await loadCompiler(bytes, undefined, { cover: (n) => (ran[n] = 1) });
const attempt = (work) => {
  try {
    return work();
  } catch {
    // A program with a mistake covers what finds it.
  }
};
for (const { source, options } of testPrograms(Number(values.programs))) {
  for (const optimize of [true, false, "size"]) attempt(() => compiler.compile(source, { ...options, optimize, ...(!optimize && { typeInfo: [], tests: true, debug: true }) }).wat);
  attempt(() => compiler.format(source));
  attempt(() => compiler.outline(source));
  attempt(() => compiler.locals(source));
}

const isError = ({ body }) => /^(return )?(err|rethrow|panic|(self|a|t)\.(fail|fail_at|fail_span|bad))\(/.test(body);
const wanted = values.files?.split(",").map((f) => `${f}.indy`);
const noted = [...notes].flatMap(([name, own]) => (!wanted || wanted.includes(name) ? own.map(({ n }) => n) : []));
const missed = noted.filter((n) => !ran[n]);
for (const n of missed) {
  const block = blocks[n];
  if (values.errors || !isError(block)) console.log(`selfhost/${block.file}:${block.at + 1}  ${block.line}\n    ${block.body}`);
}
const errors = missed.filter((n) => isError(blocks[n])).length;
console.log(`${noted.length} blocks; ${missed.length - errors} never ran, and ${errors} that give an error`);
