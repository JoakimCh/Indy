#!/usr/bin/env node
/**
 * The parts of the compiler ported to Indy (selfhost/) must agree with the
 * JavaScript compiler. For now that is the lexer: selfhost/lexer.indy must
 * give the same tokens as src/compiler/lexer.js for every .indy file in the
 * repository, and the same error where lexing fails. Also lexes changed
 * copies of the files, cut short and with characters swapped in, so the
 * error paths are compared too.
 *
 *   node scripts/test_selfhost.mjs
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { compile, instantiateIndy } from "../src/indy.js";
import { lex } from "../src/compiler/lexer.js";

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
      return { kind: t.kind, line: t.line, col: t.col, value };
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
    tokens.push({ kind, line: lexer.token_line(k), col: lexer.token_col(k), value });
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
    const show = (t) => (t ? `${t.kind} ${JSON.stringify(t.value)} at ${t.line}:${t.col}` : "nothing");
    if (!a || !b || a.kind !== b.kind || a.line !== b.line || a.col !== b.col || a.value !== b.value) {
      return `token ${k}: JavaScript gives ${show(a)}, Indy ${show(b)}`;
    }
  }
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let failed = 0;
  let checked = 0;
  for (const optimize of [true, false]) {
    const lexer = await loadIndyLexer({ optimize });
    const files = indyFiles();
    // Changed copies: cut at a point, or one character replaced by one that
    // starts a token or breaks one.
    let seed = 12345;
    const random = (n) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const swaps = ["\"", "'", "\\", "\t", "\r", "\n", "(", ")", "0x", "0b2", "1e", ".", "_", "#", "\\{", "\\u{110000}", "\\q", "é", "😀", "!", "@", "    "];
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      const variants = [[file, source]];
      if (optimize) {
        for (let k = 0; k < 6; k++) {
          const at = random(source.length + 1);
          variants.push([`${file} cut at ${at}`, source.slice(0, at)]);
          const swap = swaps[random(swaps.length)];
          variants.push([`${file} with ${JSON.stringify(swap)} at ${at}`, source.slice(0, at) + swap + source.slice(at + 1)]);
        }
      }
      for (const [name, text] of variants) {
        checked++;
        const diff = compareLexers(lexer, text);
        if (diff) {
          failed++;
          if (failed <= 10) console.error(`${optimize ? "optimized" : "plain"} ${name}: ${diff}`);
        }
      }
    }
  }
  if (failed) {
    console.error(`${failed} of ${checked} sources lex differently`);
    process.exit(1);
  }
  console.log(`the Indy lexer agrees with lexer.js on ${checked} sources`);
}
