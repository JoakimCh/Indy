/**
 * Small changes to Indy programs for the crash fuzzer and the comparison of
 * the two compilers: a line dropped, an operator or type swapped, a name
 * changed. `mutant(seed)` picks a program from the tests and examples (or,
 * one time in four, the differential fuzzer's generator) and changes it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Program } from "./fuzz_program.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function indyFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...indyFiles(path));
    else if (name.endsWith(".indy")) out.push(path);
  }
  return out;
}

// The corpus: every program in the tests and examples, in a fixed order.
export const corpus = [...indyFiles(join(root, "tests")), ...indyFiles(join(root, "examples"))]
  .sort()
  .map((path) => ({ path, source: readFileSync(path, "utf8") }));

export function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKEN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*|\d[\w.]*|\.\.=?|->|=>|[=!<>]=|<<=?|>>>?=?|[-+*/%&|^]=|\?\?|\+\+|--|\s+|./g;
const OPERATORS = ["+", "-", "*", "/", "%", "==", "!=", "<", "<=", ">", ">=", "&", "|", "^", "<<", ">>", ">>>", "and", "or", "??", "..", "..="];
const TYPES = ["i32", "i64", "u32", "u64", "f32", "f64", "bool", "string", "Extern", "i32[]", "List[i32]", "Map[string, i32]", "Option[i32]", "i32?", "f32x4", "(i32, i32)", "fn(i32) -> i32"];
const TYPE_NAMES = /^(i32|i64|u32|u64|f32|f64|bool|string|Extern|List|Map|Set|Option|Result|[fi]\d+x\d+|slice_\w+|view_\w+)$/;
const VALUES = ["0", "1", "-1", "2147483647", "-2147483648", "0.5", "true", "false", "null", "None", "Some(1)", '""', '"x"', "[]", "[1, 2]", "'a'", "(1, 2)", "x", "self", "fn(x) => x"];
const KEYWORDS = ["mut", "let", "pub", "return", "break", "continue", "not", "if", "else", "match", "for", "while", "fn", "struct", "enum", "global", "memory 1", "?", "!", "@", "\\"];

export class Mutator {
  constructor(seed) {
    this.random = mulberry32(seed);
  }
  below(n) {
    return Math.floor(this.random() * n);
  }
  pick(xs) {
    return xs[this.below(xs.length)];
  }

  /** Another token of the same kind: an operator, a type, a literal, or a name from the program. */
  sameKind(t, literal, lines) {
    if (OPERATORS.includes(t)) return this.pick(OPERATORS);
    if (TYPE_NAMES.test(t)) return this.pick(TYPES);
    if (literal) return this.pick(VALUES);
    if (/^[A-Za-z_]/.test(t)) return this.pick(lines.join("\n").match(/[A-Za-z_]\w*/g) ?? [t]);
    return this.pick(["(", ")", "[", "]", ",", ".", ":", "=", "?", "=>", "->"]);
  }

  mutate(source) {
    let lines = source.split("\n");
    for (let n = this.below(3) ? 1 : 2 + this.below(2); n > 0; n--) lines = this.once(lines);
    return lines.join("\n");
  }

  once(lines) {
    if (!lines.length) return [""];
    const i = this.below(lines.length);
    const line = lines[i];
    const choice = this.below(10);
    if (choice === 0) return lines.filter((_, k) => k !== i);
    if (choice === 1) return [...lines.slice(0, i), line, ...lines.slice(i)];
    if (choice === 2) {
      // Copy another line here, at this line's indentation.
      const other = this.pick(lines).trimStart();
      const indent = line.match(/^\s*/)[0];
      return [...lines.slice(0, i), indent + other, ...lines.slice(i)];
    }
    if (choice === 3) {
      const delta = this.pick([-2, 2, -1]);
      const next = delta > 0 ? " ".repeat(delta) + line : line.replace(new RegExp(`^ {1,${-delta}}`), "");
      return lines.map((l, k) => (k === i ? next : l));
    }
    // The rest change one token of the line, mostly for one of its kind, so
    // that the program still parses and the later stages see it.
    const tokens = line.match(TOKEN) ?? [];
    const spots = tokens.map((t, k) => k).filter((k) => !/^\s+$/.test(tokens[k]) && !tokens[k].startsWith("#"));
    if (!spots.length) return lines;
    const k = this.pick(spots);
    const t = tokens[k];
    const literal = /^(\d|"|'|true$|false$|null$|None$)/.test(t);
    let replacement;
    if (choice === 4) replacement = this.below(4) ? this.sameKind(t, literal, lines) : "";
    else if (choice === 8) replacement = this.below(3) ? this.sameKind(t, literal, lines) : this.pick(KEYWORDS) + (this.below(2) ? " " : "") + t;
    else if (choice === 5 && !OPERATORS.includes(t)) replacement = this.pick(OPERATORS);
    else if (choice === 6 && !TYPE_NAMES.test(t)) replacement = this.pick(TYPES);
    else if (choice === 7 && !literal) replacement = this.pick(VALUES);
    else replacement = this.sameKind(t, literal, lines);
    tokens[k] = replacement;
    return lines.map((l, j) => (j === i ? tokens.join("") : l));
  }
}

/** The program seed picks, changed: { path, mutant }. */
export function mutant(seed) {
  const m = new Mutator(seed);
  let { path, source } = corpus[m.below(corpus.length)];
  if (m.below(4) === 0) {
    const n = 1 + m.below(1000000);
    path = join(root, `generated-${n}.indy`);
    source = new Program(n).build().indy;
  }
  return { path, mutant: m.mutate(source) };
}
