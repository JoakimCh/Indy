#!/usr/bin/env node
/**
 * The parts of the compiler ported to Indy (selfhost/) must agree with the
 * JavaScript compiler: selfhost/lexer.indy must give the same tokens as
 * src/compiler/lexer.js for every .indy file in the repository, and the
 * same error where lexing fails; selfhost/parser.indy the same tree as
 * parser.js, or the same error; and selfhost/format.indy the same text as
 * format.js. Changed copies of the files, cut short and with characters or
 * tokens put in, compare the error paths too.
 *
 *   node scripts/test_selfhost.mjs
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { compile, instantiateIndy } from "../src/indy.js";
import { lex } from "../src/compiler/lexer.js";
import { parseSource } from "../src/compiler/parser.js";
import { formatIndy } from "../src/compiler/format.js";

const root = new URL("..", import.meta.url).pathname;

/** Compiles a selfhost/ program, whose imports are read next to it. */
export function compileSelfhost(name, { optimize = true } = {}) {
  const file = join(root, "selfhost", name);
  return compile(readFileSync(file, "utf8"), { optimize, file, readFile: (path) => readFileSync(path, "utf8") });
}

export async function loadIndyLexer({ optimize = true } = {}) {
  const result = compileSelfhost("lex_main.indy", { optimize });
  const { exports } = await instantiateIndy(result.bytes, () => {}, result.neededEnv);
  return exports;
}

export async function loadIndyParser({ optimize = true } = {}) {
  const result = compileSelfhost("parse_main.indy", { optimize });
  const { exports } = await instantiateIndy(result.bytes, () => {}, result.neededEnv);
  return exports;
}

export async function loadIndyFormatter({ optimize = true } = {}) {
  const result = compileSelfhost("fmt_main.indy", { optimize });
  const { exports } = await instantiateIndy(result.bytes, () => {}, result.neededEnv);
  return exports;
}

/** The first difference between the two formatters on source, or null. */
export function compareFormatters(formatter, source) {
  let js;
  try {
    js = formatIndy(source);
  } catch (e) {
    if (e.detail === undefined) throw e;
    js = `error ${e.line}:${e.col}: ${e.detail}`;
  }
  const indy = formatter.format_text(source);
  if (js === indy) return null;
  const a = js.split("\n");
  const b = indy.split("\n");
  const at = a.findIndex((line, i) => line !== b[i]);
  return `line ${at + 1}: JavaScript ${JSON.stringify(a[at])}, Indy ${JSON.stringify(b[at])}`;
}

/**
 * A tree of parser.js as text, as parse_main.indy prints one: (Kind key=value
 * ...) with the keys sorted and those that are null or false left out,
 * strings as JSON, spans as line:col-end.
 */
export function dumpTree(root) {
  const isSpan = (key) => key === "span" || /Spans?$/.test(key);
  const value = (v, key) => {
    if (typeof v === "string") return JSON.stringify(v);
    if (typeof v === "number") return String(v);
    if (typeof v === "bigint") return String(BigInt.asIntN(64, v));
    if (v === true) return "true";
    if (Array.isArray(v)) return `[${v.map((x) => value(x, key)).join(" ")}]`;
    if (isSpan(key)) return v.endCol === undefined ? `${v.line}:${v.col}` : `${v.line}:${v.col}-${v.endCol}`;
    return node(v);
  };
  const node = (o) => {
    const parts = o.kind !== undefined ? [o.kind] : [];
    for (const key of Object.keys(o).sort()) {
      let v = o[key];
      if (key === "kind" || key === "file" || v === undefined || v === null || v === false) continue;
      if ((o.kind === "IntLit" || o.kind === "int") && key === "value") continue;
      if (o.kind === "IntLit" && key === "raw") v = BigInt(v);
      parts.push(`${key}=${value(v, key)}`);
    }
    return `(${parts.join(" ")})`;
  };
  return value(root, "");
}

/** The first difference between the two parsers on source, or null. */
export function compareParsers(parser, source) {
  let js;
  try {
    js = dumpTree(parseSource(source));
  } catch (e) {
    if (e.detail === undefined) throw e;
    js = `error ${e.line}:${e.col}: ${e.detail}`;
  }
  const indy = parser.parse_text(source);
  if (js === indy) return null;
  let at = 0;
  while (js[at] === indy[at]) at++;
  const show = (s) => s.slice(Math.max(0, at - 160), at + 80);
  return `trees differ at ${at}:\n  JavaScript: ...${show(js)}\n  Indy:       ...${show(indy)}`;
}

/** Every .indy file under the given folders. */
export function indyFiles(dirs = ["tests", "examples", "selfhost"]) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".indy")) out.push(path);
    }
  };
  for (const dir of dirs) walk(dir);
  return out.sort();
}

/** The JavaScript lexer's tokens as the Indy lexer's text form, or its error. */
function jsTokens(source) {
  let tokens;
  try {
    tokens = lex(source);
  } catch (e) {
    if (e.name !== "Error" && !e.detail) throw e;
    return { error: `${e.line}:${e.col}: ${e.detail}` };
  }
  return {
    tokens: tokens.map((t) => {
      let value = "";
      if (t.kind === "IDENT" || /^[A-Z]+$/.test(t.kind) && typeof t.value === "string" && /^[a-z]+$/.test(t.value)) value = t.value;
      if (t.kind === "INT") value = String(BigInt.asIntN(64, BigInt(t.raw)));
      if (t.kind === "INDENT" || t.kind === "DEDENT") value = String(t.value ?? "");
      if (t.kind === "FLOAT") value = t.value;
      if (t.kind === "STRING") value = t.value.map((p) => (p.kind === "text" ? p.value : `\u0001${p.origin.line}:${p.origin.col}:${p.value}\u0001`)).join("") + `@${t.endLine}:${t.endCol}`;
      return { kind: t.kind, line: t.line, col: t.col, endCol: t.endCol, value };
    }),
  };
}

function indyTokens(lexer, source) {
  const n = lexer.lex_text(source);
  if (n < 0) return { error: lexer.error_text() };
  const tokens = [];
  for (let k = 0; k < n; k++) {
    const kind = lexer.token_kind(k);
    let value = lexer.token_value(k);
    if (kind === "FLOAT") value = Number(value);
    tokens.push({ kind, line: lexer.token_line(k), col: lexer.token_col(k), endCol: lexer.token_end_col(k), value });
  }
  return { tokens };
}

/** The first difference between the two lexers on source, or null. */
export function compareLexers(lexer, source) {
  const js = jsTokens(source);
  const indy = indyTokens(lexer, source);
  if (js.error || indy.error) {
    if (js.error === indy.error) return null;
    return `JavaScript: ${js.error ?? "no error"}; Indy: ${indy.error ?? "no error"}`;
  }
  const n = Math.max(js.tokens.length, indy.tokens.length);
  for (let k = 0; k < n; k++) {
    const a = js.tokens[k];
    const b = indy.tokens[k];
    const show = (t) => (t ? `${t.kind} ${JSON.stringify(t.value)} at ${t.line}:${t.col}-${t.endCol}` : "nothing");
    if (!a || !b || a.kind !== b.kind || a.line !== b.line || a.col !== b.col || a.endCol !== b.endCol || a.value !== b.value) {
      return `token ${k}: JavaScript gives ${show(a)}, Indy ${show(b)}`;
    }
  }
  return null;
}

/**
 * Changed copies of a source: cut at a point, or one of `swaps` put in at a
 * point, replacing a character or added. The same seed gives the same copies.
 */
function variantsOf(file, source, swaps, count, random, insert) {
  const out = [];
  for (let k = 0; k < count; k++) {
    const at = random(source.length + 1);
    out.push([`${file} cut at ${at}`, source.slice(0, at)]);
    const swap = swaps[random(swaps.length)];
    const rest = insert ? source.slice(at) : source.slice(at + 1);
    out.push([`${file} with ${JSON.stringify(swap)} at ${at}`, source.slice(0, at) + swap + rest]);
  }
  return out;
}

function seeded(seed) {
  return (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed % n;
  };
}

// Characters that start a token or break one, for the lexer; tokens and
// lines that start or end a construct, for the parser.
const LEXER_SWAPS = ["\"", "'", "\\", "\t", "\r", "\n", "(", ")", "0x", "0b2", "1e", ".", "_", "#", "\\{", "\\u{110000}", "\\q", "é", "😀", "!", "@", "    "];
// What the formatter changes or keeps: spaces, tabs, line ends, comments.
const FORMAT_SWAPS = ["  ", " ", "\t", "\r\n", "\r", "\n\n\n", " ,", "( ", " )", "[ ", " ]", " . ", "-", "- ", "--", "# c", "  # c", "\"a\nb\"", "\" \"", "x?", " ?", " ? ", "then -", "by -", "\u00a0", "\n  ", "\n\t", "a ( b )", "x[ 1 ]"];
// Whole files written another way, for the formatter to put back.
const RESPACED = [
  (s) => s.replace(/^( +)/gm, (m) => "\t".repeat(m.length >> 1) + " ".repeat(m.length & 1)),
  (s) => s.replace(/([,(\[]) ?/g, "$1  ").replace(/ ([+*<=])/g, "  $1"),
  (s) => s.replace(/, /g, ",").replace(/ ([-+*\/]|==|=) /g, "$1").replace(/\n/g, "  \r\n"),
  (s) => `\n\n${s.replace(/\n\n/g, "\n\n\n\n")}\n\n`,
  (s) => `  # fmt: off  \r\n${s}`,
  (s) => `# fmt: off for now\n${s.replace(/ = /g, "=")}`,
];
const PARSER_SWAPS = ["(", ")", "[", "]", ",", " => ", " then ", "\n", "\n  ", "\n    ", " = ", "..", "?", ":", "fn ", "fn(x) ", "match x\n", "if ", " in ", "not ", "\\{x:", "mut ", "let ", "(a, b)", "_", "-", ".0", "else", "elif ", "for ", "return ", "\"\\{", "x: ", "|", "x =>"];

if (import.meta.url === `file://${process.argv[1]}`) {
  let failed = 0;
  let checked = 0;
  const report = (what, optimize, name, diff) => {
    failed++;
    if (failed <= 10) console.error(`${what}, ${optimize ? "optimized" : "plain"}, ${name}: ${diff}`);
  };
  const files = indyFiles();
  for (const optimize of [true, false]) {
    const lexer = await loadIndyLexer({ optimize });
    const parser = await loadIndyParser({ optimize });
    const formatter = await loadIndyFormatter({ optimize });
    const formatRandom = seeded(31337);
    const lexRandom = seeded(12345);
    const parseRandom = seeded(54321);
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      const lexVariants = optimize ? variantsOf(file, source, LEXER_SWAPS, 6, lexRandom, false) : [];
      for (const [name, text] of [[file, source], ...lexVariants]) {
        checked++;
        const diff = compareLexers(lexer, text);
        if (diff) report("lexer", optimize, name, diff);
      }
      const parseVariants = variantsOf(file, source, PARSER_SWAPS, optimize ? 8 : 2, parseRandom, true);
      for (const [name, text] of [[file, source], ...parseVariants]) {
        checked++;
        const diff = compareParsers(parser, text);
        if (diff) report("parser", optimize, name, diff);
      }
      const respaced = (optimize ? RESPACED : RESPACED.slice(0, 1)).map((f, k) => [`${file} written way ${k}`, f(source)]);
      const formatVariants = variantsOf(file, source, FORMAT_SWAPS, optimize ? 4 : 1, formatRandom, true);
      for (const [name, text] of [[file, source], ...respaced, ...formatVariants]) {
        checked++;
        const diff = compareFormatters(formatter, text);
        if (diff) report("formatter", optimize, name, diff);
      }
    }
  }
  if (failed) {
    console.error(`${failed} of ${checked} sources lex, parse or format differently`);
    process.exit(1);
  }
  console.log(`the Indy lexer, parser and formatter agree with lexer.js, parser.js and format.js on ${checked} sources`);
}
