#!/usr/bin/env node
/**
 * Syntax fuzzing: text that is broken, strange, huge or nested to the limit,
 * given to the compiler, the formatter and the language server. Whatever
 * the text, the compiler must finish in time and either give errors that
 * each have a line and column inside the text, or a valid module, the same
 * way with and without the optimizer. The formatter may only refuse text it
 * cannot read; what it gives must format to itself and compile as the text
 * did. The language server must answer every request without throwing.
 *
 * Five kinds of input, from each seed:
 *   chars    a program from tests, examples or the fuzzer's generator, with
 *            characters inserted, removed, copied or moved: odd Unicode,
 *            tabs, \r, NUL, quotes, cut-off strings, a file cut short
 *   nesting  brackets, operators, calls, lambdas, strings, types and blocks
 *            nested around the limit, mixed, typed so most of them compile
 *            and reach the optimizer
 *   huge     long names, strings, numbers and lines, many statements,
 *            functions, fields, arms and parameters
 *   tokens   random tokens of the language on random lines
 *   grammar  items and statements from the grammar, put together without
 *            regard for where they belong
 *
 *   node scripts/test_syntax_fuzz.mjs                  (the fixed seeds CI runs)
 *   node scripts/test_syntax_fuzz.mjs --seeds 20000    (more, from seed 1)
 *   node scripts/test_syntax_fuzz.mjs --kind nesting   (only one kind)
 *   node scripts/test_syntax_fuzz.mjs --seed 1234      (one, printing its text)
 *   node scripts/test_syntax_fuzz.mjs --jobs 2         (2 checkers at once; the
 *                                                      default is one per core
 *                                                      but one)
 *
 * Each distinct problem is printed once, made as small as it will go, and
 * written to syntax-<seed>.indy.
 */
import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { jobsFrom, ordered } from "./fuzz_pool.mjs";

const KINDS = ["chars", "nesting", "huge", "tokens", "grammar"];
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// A compile slower than this is a problem too; one slower than the timeout is a hang.
const SLOW_MS = 8000;
const TIMEOUT_MS = 30000;

// --- the checks, in a worker so that a hang can be stopped --------------------

async function checkerThread() {
  const { compile, format, IndyError } = await import("../src/compiler/index.js");
  const { IndyLanguageServer } = await import("../src/lsp/server.js");
  const { compileOptions } = await import("../src/indy-runtime.js");

  const userError = (e) => e instanceof IndyError;
  // Words that mean the compiler showed its own insides rather than the program's.
  const LEAK = /\bundefined\b(?! variable)|\bNaN\b|\[object |\$(std|param|arena|tmp)\b/;
  const frameOf = (e) => (e?.stack ?? "").split("\n").find((l) => /\/src\//.test(l))?.trim().replace(/:\d+:\d+\)?$/, "") ?? "";

  /** "ok" with the module, "error" with the first message, or a problem. */
  function verdict(source, options, lines) {
    let bytes;
    try {
      ({ bytes } = compile(source, { ...options, readFile: () => { throw Object.assign(new Error("no files here"), { code: "ENOENT" }); } }));
    } catch (e) {
      if (e?.code === "ENOENT") return { ok: false, message: "import" };
      if (e instanceof RangeError) return { problem: { kind: "stack overflow", message: e.message, frame: frameOf(e) } };
      if (!userError(e)) return { problem: { kind: "crash", message: `${e?.constructor?.name}: ${e?.message}`, frame: frameOf(e) } };
      for (const one of e.errors ?? [e]) {
        const line = one.span?.line ?? one.line;
        const col = one.span?.col ?? one.col;
        if (!(line >= 1 && col >= 1)) return { problem: { kind: "no location", message: one.message } };
        if (line > lines + 1) return { problem: { kind: "location past the end", message: `line ${line} of ${lines}: ${one.message}` } };
        if (LEAK.test(one.detail ?? one.message)) return { problem: { kind: "message shows compiler insides", message: one.message } };
      }
      return { ok: false, message: e.message };
    }
    if (!WebAssembly.validate(bytes, compileOptions)) {
      let message = "invalid module";
      try {
        new WebAssembly.Module(bytes, compileOptions);
      } catch (e) {
        message = e.message.replace(/@\+\d+/g, "@+N");
      }
      return { problem: { kind: "invalid wasm", message } };
    }
    return { ok: true, bytes };
  }

  function compileAll(source) {
    const lines = source.split(/\r\n|\r|\n/).length;
    const results = [];
    for (const options of [{ optimize: true }, { optimize: false }, { optimize: false, tests: true }]) {
      const r = verdict(source, options, lines);
      if (r.problem) return { problem: { ...r.problem, options: JSON.stringify(options) } };
      results.push(r);
    }
    if (results[0].ok !== results[1].ok) {
      return { problem: { kind: "builds differ", message: `optimized ${results[0].ok ? "compiles" : results[0].message}; unoptimized ${results[1].ok ? "compiles" : results[1].message}` } };
    }
    return { ok: results[0].ok, bytes: results[0].bytes };
  }

  function checkFormat(source, compiled) {
    let once;
    try {
      once = format(source);
    } catch (e) {
      if (userError(e)) return null;
      return { kind: "formatter crash", message: `${e?.constructor?.name}: ${e?.message}`, frame: frameOf(e) };
    }
    if (typeof once !== "string") return { kind: "formatter", message: `gave ${typeof once}` };
    let twice;
    try {
      twice = format(once);
    } catch (e) {
      return { kind: "formatter rejects its own output", message: e?.message };
    }
    if (twice !== once) return { kind: "formatter not stable", message: "formatting the formatted text changes it" };
    if (once === source) return null;
    const after = compileAll(once);
    if (after.problem) return { ...after.problem, kind: `after formatting: ${after.problem.kind}` };
    // Formatting may mend text that did not compile (tabs become spaces), but must not change what did.
    if (!compiled.ok) return null;
    if (!after.ok) return { kind: "formatter changes meaning", message: "the formatted text no longer compiles" };
    const same = after.bytes.length === compiled.bytes.length && after.bytes.every((b, i) => b === compiled.bytes[i]);
    if (!same) return { kind: "formatter changes meaning", message: "the formatted text compiles to a different module" };
    return null;
  }

  function checkServer(source, random) {
    const uri = "untitled:fuzz.indy";
    const server = new IndyLanguageServer(() => {});
    const lines = source.split("\n");
    let method = "initialize";
    let params;
    let id = 1;
    try {
      server.handle({ id: id++, method, params: {} });
      method = "textDocument/didOpen";
      server.handle({ method, params: { textDocument: { uri, text: source, version: 1 } } });
      for (const timer of server.timers.values()) clearTimeout(timer);
      method = "check";
      server.check(uri);
      for (let n = 0; n < 4; n++) {
        const line = Math.floor(random() * (lines.length + 1));
        const character = Math.floor(random() * ((lines[line]?.length ?? 0) + 2));
        const textDocument = { uri };
        const position = { line, character };
        for ([method, params] of [
          ["textDocument/hover", { textDocument, position }],
          ["textDocument/definition", { textDocument, position }],
          ["textDocument/completion", { textDocument, position }],
          ["textDocument/references", { textDocument, position, context: { includeDeclaration: true } }],
          ["textDocument/rename", { textDocument, position, newName: "renamed" }],
          ["textDocument/signatureHelp", { textDocument, position }],
        ]) server.handle({ id: id++, method, params });
      }
      for ([method, params] of [
        ["textDocument/documentSymbol", { textDocument: { uri } }],
        ["textDocument/inlayHint", { textDocument: { uri }, range: { start: { line: 0, character: 0 }, end: { line: lines.length, character: 0 } } }],
        ["textDocument/formatting", { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } }],
      ]) server.handle({ id: id++, method, params });
    } catch (e) {
      return { kind: "language server crash", message: `${method}: ${e?.constructor?.name}: ${e?.message}`, frame: frameOf(e) };
    } finally {
      for (const timer of server.timers.values()) clearTimeout(timer);
    }
    return null;
  }

  parentPort.on("message", ({ id, source, seed, server }) => {
    const started = performance.now();
    let problem = null;
    const compiled = compileAll(source);
    if (compiled.problem) problem = compiled.problem;
    else problem = checkFormat(source, compiled);
    // The server compiles again: huge texts skip it, to keep the run short.
    if (!problem && server) problem = checkServer(source, mulberry32(seed));
    const ms = performance.now() - started;
    if (!problem && ms > SLOW_MS) problem = { kind: "slow", message: `took ${Math.round(ms)} ms for ${source.length} characters` };
    parentPort.postMessage({ id, problem });
  });
}

// --- making the inputs --------------------------------------------------------

function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function indyFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...indyFiles(path));
    else if (name.endsWith(".indy")) out.push(path);
  }
  return out;
}

const ODD = ["\t", "\r", "\r\n", "\0", " ", "é", "Ω", "😀", "​", "﻿", " ", "\ud800", "\udc00", "\\", '"', "'", "{", "}", "\\{", "#", "`", "$", "@", "\x7f", "́", "ﬁ", "١"];
const VOCAB = [
  "fn", "let", "mut", "const", "global", "pub", "struct", "enum", "interface", "module", "import", "type", "extern", "async", "test",
  "memory", "if", "elif", "else", "then", "while", "for", "in", "by", "match", "return", "break", "continue", "and", "or", "not",
  "true", "false", "null", "None", "Some", "Ok", "Err", "self", "Self", "print", "assert", "panic", "catch_panic",
  "i32", "i64", "u8", "u32", "u64", "f32", "f64", "bool", "string", "List", "Map", "Set", "Option", "Result", "f32x4", "slice_f32",
  "x", "y", "xs", "main", "f", "S", "E", "a", "b", "_",
  "0", "1", "-1", "2147483648", "0xff", "0b102", "1.5", "1e400", "3.", ".5", '"s"', '"\\{x}"', '"\\{x:>5}"', "'a'", "''", '"',
  "(", ")", "[", "]", ",", ".", ":", "=", "==", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "%", "&", "|", "^", "~", "<<", ">>", ">>>",
  "+=", "-=", "++", "--", "->", "=>", "..", "..=", "?", "??", "??=", "**=", "!", "#",
];

class Maker {
  constructor(seed, corpus, makeGenerated) {
    this.random = mulberry32(seed);
    this.corpus = corpus;
    this.makeGenerated = makeGenerated;
    this.limit = 256;
  }
  below(n) {
    return Math.floor(this.random() * n);
  }
  chance(p) {
    return this.random() < p;
  }
  pick(xs) {
    return xs[this.below(xs.length)];
  }

  program() {
    if (this.chance(0.3)) return this.makeGenerated(1 + this.below(1000000));
    return this.pick(this.corpus);
  }

  chars() {
    let text = this.program();
    for (let n = 1 + this.below(this.chance(0.7) ? 2 : 6); n > 0; n--) {
      const at = this.below(text.length + 1);
      const span = 1 + this.below(this.chance(0.8) ? 4 : 60);
      const choice = this.below(9);
      if (choice <= 1) text = text.slice(0, at) + this.pick(ODD) + text.slice(at);
      else if (choice === 2) text = text.slice(0, at) + String.fromCharCode(32 + this.below(95)) + text.slice(at);
      else if (choice === 3) text = text.slice(0, at) + text.slice(at + span);
      else if (choice === 4) text = text.slice(0, at) + this.pick(ODD) + text.slice(at + 1);
      else if (choice === 5) text = text.slice(0, at + span) + text.slice(at, at + span) + text.slice(at + span);
      else if (choice === 6) {
        const piece = text.slice(at, at + span);
        const rest = text.slice(0, at) + text.slice(at + span);
        const to = this.below(rest.length + 1);
        text = rest.slice(0, to) + piece + rest.slice(to);
      } else if (choice === 7) text = text.slice(0, at);
      else text = this.chance(0.5) ? text.replace(/\n/g, "\r\n") : text.replace(/^( +)/gm, (s) => (this.chance(0.1) ? s.replace("  ", "\t") : s));
    }
    return text;
  }

  // An i32 expression nested `depth` levels, from wrappers that keep it an
  // i32, so that most compile; or from any wrappers at all.
  nestedExpr(depth, typed) {
    let e = this.pick(["1", "a", "xs[0]", "p.a"]);
    const wrappers = typed
      ? ["(X)", "-X", "X + 1", "2 * X", "f(X)", "[X][0]", '"\\{X}".len', "(if a > 0 then X else 0)", "(if let v = Some(X) then v else 0)", "Some(X).unwrap_or(0)", "abs(X)", "g(fn(t: i32) => X)", "P(X, 1).a", "(X, 2).0", "X ?? 0", "id[i32](X)", "~X", "(X) << 1"]
      : ["(X)", "[X]", "{X}", "X(", "f(X, X)", "not X", "-X", "X?", "X.len", "fn(x) => X", "fn((x, y)) => X", "fn(P(x, _), y) => X", '"\\{X}"', "X[0]", "if X then X", "if let X = X then X", "X..X", "(X,)", "X ?? X", "Some(X)", "X as i32", "match X"];
    for (let n = 0; n < depth; n++) {
      const w = this.pick(wrappers);
      // ?? needs an Option on its left.
      e = w === "X ?? 0" ? `Some(${e}) ?? 0` : w.split("X").join(e.length > 2000 && w.split("X").length > 2 ? "1" : e);
    }
    return e;
  }

  nesting() {
    const near = this.pick([this.limit - 2, this.limit, this.limit + 2, 1 + this.below(this.limit), this.limit * 2, 3000]);
    const prelude = [
      "struct P", "  a: i32", "  b: i32", "",
      "fn f(x: i32) -> i32", "  x + 1", "",
      "fn g(h: fn(i32) -> i32) -> i32", "  h(3)", "",
      "fn id[T](x: T) -> T", "  x", "",
      "fn main()", "  let a = 3", "  let xs: List[i32] = [4, 5]", "  let p = P(1, 2)",
    ];
    const shape = this.below(5);
    if (shape <= 1) {
      // Mixed wrappers: each counts one level or more, so this stays below the limit or crosses it.
      const depth = shape === 0 ? Math.min(near, 400) : Math.floor(near / 3);
      return [...prelude, `  print(${this.nestedExpr(depth, this.chance(0.8))})`, ""].join("\n");
    }
    if (shape === 2) {
      // Blocks inside blocks, of every kind.
      const lines = [...prelude];
      const depth = Math.min(near, 600);
      for (let k = 0; k < depth; k++) {
        const pad = "  ".repeat(k + 1);
        lines.push(pad + this.pick(["if a > 0", "while a < 0", "for i in 0..2", "if let Some(v) = Some(a)", "match a", "else", "elif a == 1"]));
        if (lines.at(-1).endsWith("match a")) lines.push(pad + "  _");
        if (lines.at(-1).endsWith("  _")) k++;
      }
      lines.push("  ".repeat(depth + 2) + "print(a)");
      return lines.join("\n") + "\n";
    }
    if (shape === 3) {
      // A type nested deeply.
      const wraps = ["List[X]", "X?", "Option[X]", "Map[i32, X]", "fn(X) -> X", "(X, i32)", "X[]", "Result[X, string]"];
      let t = "i32";
      for (let n = 0; n < Math.min(near, 300); n++) {
        const w = this.pick(wraps);
        t = w.split("X").join(t.length > 3000 ? "i32" : t);
      }
      return ["fn main()", `  let x: ${t} = ${this.pick(["List()", "None", "0", "[]"])}`, "  print(1)", ""].join("\n");
    }
    // Patterns nested in a match.
    let pat = "_";
    for (let n = 0; n < Math.min(near, 400); n++) pat = this.pick(["Some(X)", "Ok(X)", "Err(X)", "Neg(X)"]).replace("X", pat);
    return ["enum E", "  Neg(E)", "  Leaf", "", "fn main()", "  let o: Option[i32] = None", "  match o", `    ${pat} => print(1)`, "    _ => print(2)", ""].join("\n");
  }

  huge() {
    const n = this.pick([1000, 5000, 20000]);
    const choice = this.below(16);
    const main = (body) => `fn main()\n${body}\n`;
    switch (choice) {
      case 0: return main(`  let ${"x".repeat(n * 10)} = 1\n  print(${"x".repeat(n * 10)})`);
      case 1: return main(`  print("${"ab".repeat(n * 20)}")`);
      case 2: return main(`  print(${"9".repeat(n)})`);
      case 3: return main(`  print(0x${"f".repeat(n)} + 1.${"5".repeat(n)} + 1e${"9".repeat(this.below(8) + 1)})`);
      case 4: return main("  print(1)\n".repeat(n));
      case 5: return Array.from({ length: n / 5 }, (_, k) => `fn f${k}(x: i32) -> i32\n  x + ${k}\n`).join("\n") + main("  print(f0(1))");
      case 6: return `struct S\n${Array.from({ length: n / 5 }, (_, k) => `  a${k}: i32`).join("\n")}\n\n` + main("  print(1)");
      case 7: return main(`  let a = 3\n  print(match a\n${Array.from({ length: n / 5 }, (_, k) => `    ${k} => ${k}`).join("\n")}\n    _ => 0)`);
      case 8: return main(`  let a = 3\n  let v = match a\n${Array.from({ length: n / 5 }, (_, k) => `    ${k} => ${k}`).join("\n")}\n    _ => 0\n  print(v)`);
      case 9: return `fn f(${Array.from({ length: n / 20 }, (_, k) => `a${k}: i32`).join(", ")}) -> i32\n  a0\n\n` + main(`  print(f(${Array.from({ length: n / 20 }, (_, k) => k).join(", ")}))`);
      case 10: return main(`  let xs: List[i32] = [${Array.from({ length: n }, (_, k) => k).join(", ")}]\n  print(xs.len)`);
      case 11: return main(`  print("${"\\{1}".repeat(n / 5)}")`);
      case 12: return main(`${" ".repeat(n * 10)}print(1)`);
      case 13: return main(`  print(1)${"\n".repeat(n * 5)}  print(2)`);
      case 14: return `enum E\n${Array.from({ length: n / 5 }, (_, k) => `  V${k}`).join("\n")}\n\n` + main("  print(E.V0)");
      default: return main(`  mut s = 0\n${Array.from({ length: n / 5 }, (_, k) => `  s += ${k}\n  if s > ${k}\n    s -= 1`).join("\n")}\n  print(s)`);
    }
  }

  tokens() {
    const words = this.chance(0.5) ? this.pick(this.corpus).match(/[A-Za-z_]\w*/g) ?? [] : [];
    const lines = [];
    for (let n = 1 + this.below(40); n > 0; n--) {
      const tokens = Array.from({ length: this.below(12) }, () => (words.length && this.chance(0.3) ? this.pick(words) : this.pick(VOCAB)));
      lines.push("  ".repeat(this.below(4)) + tokens.join(this.chance(0.8) ? " " : ""));
    }
    return lines.join("\n") + (this.chance(0.8) ? "\n" : "");
  }

  // --- grammar: pieces of real syntax in places they may not belong ---------

  name() {
    return this.pick(["x", "y", "xs", "f", "g", "S", "E", "P", "main", "self", "it", "Some", "None", "List", "print", "a", "b", "m"]);
  }
  type(depth = 2) {
    if (depth <= 0 || this.chance(0.5)) return this.pick(["i32", "i64", "u8", "f64", "f32", "bool", "string", "S", "E", "T", "Self", "i32[]", "f32x4", "slice_u8", "Extern", "void"]);
    const t = () => this.type(depth - 1);
    return this.pick([`List[${t()}]`, `Map[${t()}, ${t()}]`, `${t()}?`, `fn(${t()}) -> ${t()}`, `(${t()}, ${t()})`, `Option[${t()}]`, `Result[${t()}, ${t()}]`, `${t()}[]`]);
  }
  expr(depth = 3) {
    if (depth <= 0 || this.chance(0.3)) return this.pick([this.name(), "1", "0", "-1", "2.5", "true", '"s"', "null", "None", "[]", "'c'", "2147483648", "1e999"]);
    const e = () => this.expr(depth - 1);
    return this.pick([
      () => `${e()} ${this.pick(["+", "-", "*", "/", "%", "==", "<", "and", "or", "&", "<<", "??", ".."])} ${e()}`,
      () => `${this.name()}(${e()}, ${e()})`,
      () => `${e()}.${this.pick(["len", "push", "map", "unwrap", "0", "a", "get"])}(${e()})`,
      () => `${e()}.${this.pick(["len", "0", "a", "first"])}`,
      () => `[${e()}, ${e()}]`,
      () => `[..${e()}, ${e()}]`,
      () => `${this.name()}.map(.${this.pick(["a", "len", "map(.a)", "get(0)"])})`,
      () => `${e()} ?? ${this.pick(["return", "break", "continue", `return ${e()}`])}`,
      () => `(${e()}, ${e()})`,
      () => `fn(${this.name()}) => ${e()}`,
      () => `fn(x: ${this.type()}) -> ${this.type()} => ${e()}`,
      () => `if ${e()} then ${e()} else ${e()}`,
      () => `if let ${this.pattern()} = ${e()} then ${e()} ${this.pick(["else", "elif", "elif let _ ="])} ${e()}`,
      () => `${e()}[${e()}]`,
      () => `${this.name()}[${this.type()}](${e()})`,
      () => `not ${e()}`,
      () => `${e()} is ${this.pick(["", "not "])}${this.pick(["A", "E.B", "Some", "None", "null", "x"])}`,
      () => `if ${e()} and let ${this.pattern()} = ${e()} and let x = ${e()} then ${e()} else ${e()}`,
      () => `-${e()}`,
      () => `${e()}?`,
      () => `"a\\{${e()}}b"`,
      () => `S(a: ${e()}, b: ${e()})`,
      () => `${this.type()}(${e()})`,
      () => `catch_panic(fn() => ${e()})`,
      () => `Some(${e()})`,
    ])();
  }
  pattern(depth = 2) {
    if (depth <= 0 || this.chance(0.4)) return this.pick(["_", "x", "0", "1..3", '"s"', "true", "None", "-1", "1, 2"]);
    if (this.chance(0.3)) return `[${Array.from({ length: this.below(4) }, () => (this.chance(0.3) ? this.pick(["..", "..rest", "..x", "..0"]) : this.pattern(depth - 1))).join(", ")}${this.pick(["]", "]", "]", "]", "", ","])}`;
    return this.pick(["Some", "Ok", "Err", "Leaf", "Node", "E.A"]) + `(${this.pattern(depth - 1)})`;
  }
  // A statement or item, as lines without their indent: [relative indent, text].
  piece(depth) {
    const e = () => this.expr();
    const block = () => (depth > 0 && this.chance(0.7) ? this.pieces(depth - 1, 1 + this.below(3)).map(([i, t]) => [i + 1, t]) : [[1, `print(${e()})`]]);
    const choices = [
      () => [[0, `let ${this.name()} = ${e()}`]],
      () => [[0, `mut ${this.name()}: ${this.type()} = ${e()}`]],
      () => [[0, `${this.name()} ${this.pick(["=", "+=", "-=", "<<=", "??="])} ${e()}`]],
      () => [[0, `let (${this.name()}, ${this.name()}) = ${e()}`]],
      () => [[0, this.pick(["return", "break", "continue", `return ${e()}`, "pass", "else", "elif x"])]],
      () => [[0, `print(${e()})`]],
      () => [[0, `${this.pick(["assert", "panic", "print"])}(${e()})`]],
      () => [[0, `if ${e()}`], ...block(), ...(this.chance(0.4) ? [[0, "else"], ...block()] : [])],
      () => [[0, `while ${e()}`], ...block()],
      () => [[0, `for ${this.name()} in ${e()}${this.chance(0.2) ? " by 2" : ""}`], ...block()],
      () => [[0, `for ${this.name()}, ${this.name()} in ${e()}`], ...block()],
      () => [[0, `if let ${this.pattern()} = ${e()}`], ...block(), ...(this.chance(0.4) ? [[0, `elif let ${this.pattern()} = ${e()}`], ...block()] : [])],
      () => [[0, `while let ${this.pattern()} = ${e()}`], ...block()],
      () => [[0, `${this.pick(["if", "while", "elif"])} ${this.pick(["", `${e()} and `])}let ${this.pattern()} = ${e()} and ${this.pick(["", `${e()} and `])}let ${this.pattern()} = ${e()}`], ...block()],
      () => [[0, `match ${e()}`], ...Array.from({ length: this.below(4) }, () => [1, `${this.pattern()}${this.chance(0.3) ? `, ${this.pattern()}` : ""}${this.chance(0.2) ? ` if ${e()}` : ""} => ${e()}`])],
      () => [[0, `${this.pick(["let x =", "return", "y =", "x +"])} match ${e()}`], ...Array.from({ length: 1 + this.below(3) }, () => [[1, this.pattern()], ...block().map(([i, t]) => [i + 1, t])]).flat()],
      () => [[0, `${this.pick(["let x =", "return", "y =", "x +", "_ =>"])} if ${this.chance(0.3) ? `let ${this.pattern()} = ` : ""}${e()}`], ...block(), ...(this.chance(0.3) ? [[0, `elif ${e()}`], ...block()] : []), ...(this.chance(0.8) ? [[0, "else"], ...block()] : [])],
      () => [[0, `${this.pick(["print(", "let x = xs.map(fn(c) => ", "f(1, [", "("])}match ${e()}`], ...Array.from({ length: 1 + this.below(3) }, () => (this.chance(0.7) ? [[1, `${this.pattern()} => ${e()}`]] : [[1, this.pattern()], ...block().map(([i, t]) => [i + 1, t])])).flat(), [0, this.pick([")", "])", ", 2)", ").len", ""])]],
      () => [[0, `fn ${this.pick(["", "S."])}${this.name()}(x: ${this.type()}) -> ${this.type()} => ${e()}`]],
      () => [[0, `let ${this.name()} = fn(x: ${this.type()}) -> ${this.type()}`], ...block()],
      () => [[0, `fn ${this.name()}(${this.chance(0.5) ? `x: ${this.type()}` : `self, y: ${this.type()} = ${e()}`}) -> ${this.type()}`], ...block()],
      () => [[0, `${this.pick(["", "pub "])}fn ${this.pick(["S.", "E.", "", "T."])}${this.name()}[T${this.chance(0.5) ? ": Ord" : ""}](x: T) -> T`], ...block()],
      () => [[0, `struct ${this.pick(["S", "P", "Box[T]"])}`], [1, `a: ${this.type()}`], [1, `b: ${this.type()}`]],
      () => [[0, `enum ${this.pick(["E", "Tree[T]"])}`], [1, "A"], [1, `B(${this.type()})`], [1, `C(x: ${this.type()}, y: ${this.type()})`]],
      () => [[0, `interface ${this.pick(["I", "Ord"])}`], [1, `fn m(self) -> ${this.type()}${this.chance(0.4) ? ` => ${e()}` : ""}`], ...(this.chance(0.3) ? block().map(([i, t]) => [i + 2, t]) : [])],
      () => [[0, `module ${this.pick(["m", "lib"])}`], ...block()],
      () => [[0, `test "${this.name()}"`], ...block()],
      () => [[0, this.pick(["memory 1", "memory 1..4 shared", "memory scratch 1", "memory64 big 1", "memory 0"])]],
      () => [[0, `${this.pick(["", "pub "])}extern ${this.pick(["", "async "])}fn ${this.name()}(x: ${this.type()}) -> ${this.type()}`]],
      () => [[0, `${this.pick(["const", "global mut", "pub const", "pub mut"])} ${this.pick(["K", "x", "g"])} = ${e()}`]],
      () => [[0, `type ${this.pick(["A", "T", "i32"])} = ${this.type()}`]],
      () => [[0, `import ${this.pick(["foo", "lib", "math"])}`]],
      () => [[0, `${e()}`]],
    ];
    return this.pick(choices)();
  }
  pieces(depth, count) {
    const out = [];
    for (let n = 0; n < count; n++) out.push(...this.piece(depth));
    return out;
  }
  grammar() {
    const items = this.pieces(3, 2 + this.below(6));
    if (this.chance(0.7)) items.push([0, "fn main()"], ...this.pieces(3, 1 + this.below(5)).map(([i, t]) => [i + 1, t]));
    // Most keep their indents; some lines move.
    const shaky = this.chance(0.3);
    return items.map(([i, t]) => "  ".repeat(Math.max(0, shaky && this.chance(0.15) ? i + this.pick([-1, 1, 2]) : i)) + t).join("\n") + "\n";
  }
}

// --- running -------------------------------------------------------------------

async function mainThread() {
  const { values } = parseArgs({
    options: {
      seeds: { type: "string" },
      start: { type: "string" },
      seed: { type: "string" },
      kind: { type: "string" },
      jobs: { type: "string" },
    },
  });
  if (values.kind && !KINDS.includes(values.kind)) {
    console.error(`unknown kind '${values.kind}': choose from ${KINDS.join(", ")}`);
    process.exit(2);
  }
  // As in selfhost/parser.indy.
  const MAX_NESTING = 256;
  const { Program } = await import("./fuzz_program.mjs");
  const corpus = [...indyFiles(join(root, "tests")), ...indyFiles(join(root, "examples"))].sort().map((p) => readFileSync(p, "utf8"));
  const makeGenerated = (n) => new Program(n).build().indy;

  // One checker worker for each job, started again after a hang.
  const jobs = values.seed ? 1 : jobsFrom(values.jobs);
  const workers = new Array(jobs).fill(null);
  const pending = new Map();
  let nextId = 1;
  const start = (slot) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { checker: true } });
    worker.on("message", ({ id, problem }) => {
      pending.get(id)?.resolve(problem);
      pending.delete(id);
    });
    worker.on("error", (e) => {
      for (const [id, entry] of pending) {
        if (entry.slot !== slot) continue;
        entry.resolve({ kind: "checker died", message: e.message });
        pending.delete(id);
      }
      workers[slot] = null;
    });
    return (workers[slot] = worker);
  };
  const stopAll = () => workers.forEach((w) => w?.terminate());
  const check = (source, seed, server, slot = 0) => {
    const worker = workers[slot] ?? start(slot);
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        worker.terminate();
        workers[slot] = null;
        resolve({ kind: "hang", message: `no answer in ${TIMEOUT_MS} ms for ${source.length} characters` });
      }, TIMEOUT_MS);
      pending.set(id, {
        slot,
        resolve: (problem) => {
          clearTimeout(timer);
          resolve(problem);
        },
      });
      worker.postMessage({ id, source, seed, server });
    });
  };
  const keyOf = (p) => `${p.kind}|${String(p.message).split("\n")[0].replace(/\d+/g, "N").slice(0, 160)}|${p.frame ?? ""}`;

  const make = (seed) => {
    const maker = new Maker(seed, corpus, makeGenerated);
    maker.limit = MAX_NESTING;
    const kind = values.kind ?? maker.pick(["chars", "chars", "chars", "nesting", "nesting", "huge", "tokens", "tokens", "grammar", "grammar", "grammar"]);
    return { kind, source: maker[kind]() };
  };

  // Smaller text with the same problem: lines, then runs of characters, taken out while it stays.
  async function shrink(source, key, seed) {
    let best = source;
    let tries = 0;
    const same = async (text) => {
      tries++;
      const p = await check(text, seed, true);
      return p && keyOf(p) === key;
    };
    for (const unit of ["\n", ""]) {
      let parts = unit ? best.split("\n") : [...best];
      for (let size = Math.max(1, parts.length >> 1); size >= 1 && tries < 400; size >>= 1) {
        for (let at = 0; at < parts.length && tries < 400; ) {
          const candidate = [...parts.slice(0, at), ...parts.slice(at + size)];
          if (candidate.length && (await same(candidate.join(unit)))) parts = candidate;
          else at += size;
        }
      }
      best = parts.join(unit);
      if (best.length > 20000) break;
    }
    return best;
  }

  if (values.seed) {
    const seed = Number(values.seed);
    const { kind, source } = make(seed);
    console.log(source.length > 4000 ? `${source.slice(0, 4000)}\n... (${source.length} characters)` : source);
    const problem = await check(source, seed, source.length < 200000);
    console.log(`(${kind})`, problem ? `${problem.kind}: ${problem.message}\n  ${problem.frame ?? ""}` : "no problem");
    stopAll();
    process.exit(problem ? 1 : 0);
  }

  // Texts that once went wrong, checked on every run before the seeds.
  const main = (body) => `fn main()\n${body}\n`;
  const regressions = values.kind || values.start
    ? []
    : [
        // A function of 12000 lines took 19 s: each block copied every local's slot.
        main(`  mut s = 0\n${Array.from({ length: 4000 }, (_, k) => `  s += ${k}\n  if s > ${k}\n    s -= 1`).join("\n")}\n  print(s)`),
        // array.new_fixed takes at most 10000 values.
        main(`  let xs: List[i32] = [${Array.from({ length: 20001 }, (_, k) => k).join(", ")}]\n  print(xs.len)`),
        main(`  let xs = [${Array.from({ length: 12000 }, (_, k) => `"s${k}"`).join(", ")}]\n  print(xs[11999])`),
        // References built a pattern from a 50000-character name, too big for a regular expression.
        main(`  let ${"x".repeat(50000)} = 1\n  print(${"x".repeat(50000)})`),
        // A generic method of a type that does not exist, and of string.
        `fn Stk.first[U](self, a: U) -> U\n  a\n`,
        main(`  print("k".pair(1))`) + `\nfn string.pair[T](self, a: T) -> T\n  a\n`,
        // A ; in a value that is not closed, with the call it is in asked for.
        `pub fn main()\n\\{  let a = [0; 5]\n`,
        // The formatter took quadratic time on trailing spaces.
        main(`${" ".repeat(150000)}print(1)`),
        main(`  print(1)${" ".repeat(150000)}`),
        // The formatter moved the last line of a text that ends in an open bracket.
        " (fn()\n  0\n t",
        // Nesting past the limit overflowed the stack instead of giving an error.
        main(`  print(${"(".repeat(400)}1${")".repeat(400)})`),
        main(`  print(${Array.from({ length: 1000 }, (_, k) => k).join(" + ")})`),
        main(`  print(${"-".repeat(400)}1)`),
        main(`  let x: ${"List[".repeat(400)}i32${"]".repeat(400)} = []`),
      ];
  let failed = false;
  await ordered([...regressions.keys()], jobs, (n, slot) => check(regressions[n], n, true, slot), (n, problem) => {
    if (!problem) return;
    console.log(`FAIL regression ${n + 1}: ${problem.kind}: ${String(problem.message).split("\n")[0].slice(0, 300)}`);
    if (problem.frame) console.log(`  ${problem.frame}`);
    failed = true;
  });
  if (failed) {
    stopAll();
    process.exit(1);
  }
  if (regressions.length) console.log(`all ${regressions.length} regression texts pass`);

  const first = Number(values.start ?? 1);
  const count = Number(values.seeds ?? 300);
  const found = new Map();
  const tally = Object.fromEntries(KINDS.map((k) => [k, 0]));
  const seeds = Array.from({ length: count }, (_, k) => first + k);
  const checkSeed = async (seed, slot) => {
    const { kind, source } = make(seed);
    const problem = await check(source, seed, source.length < 200000, slot);
    return { kind, source: problem ? source : "", problem };
  };
  await ordered(seeds, jobs, checkSeed, (seed, { kind, source, problem }) => {
    tally[kind]++;
    if (!problem) return;
    const key = keyOf(problem);
    const prev = found.get(key);
    if (prev) prev.count++;
    else found.set(key, { seed, kind, source, problem, count: 1 });
  });
  for (const entry of found.values()) {
    const small = entry.problem.kind === "hang" || entry.problem.kind === "slow" ? entry.source : await shrink(entry.source, keyOf(entry.problem), entry.seed);
    writeFileSync(`syntax-${entry.seed}.indy`, small);
    console.log(`FAIL seed ${entry.seed} (${entry.count}×, ${entry.kind}): ${entry.problem.kind}: ${String(entry.problem.message).split("\n")[0].slice(0, 300)}`);
    if (entry.problem.frame) console.log(`  ${entry.problem.frame}`);
    if (entry.problem.options) console.log(`  compiled with ${entry.problem.options}`);
    console.log(`  ${small.length} characters in syntax-${entry.seed}.indy`);
  }
  stopAll();
  console.log(`inputs: ${KINDS.map((k) => `${tally[k]} ${k}`).join(", ")}`);
  if (found.size) {
    console.log(`\n${found.size} distinct problems in ${count} inputs`);
    process.exit(1);
  }
  console.log(`all ${count} inputs compiled, formatted and served without a problem`);
}

// test_quick.mjs runs this whole file in a worker too, so a checker is told that it is one.
if (!workerData?.checker) await mainThread();
else await checkerThread();
