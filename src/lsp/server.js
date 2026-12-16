/**
 * A language server for Indy, over stdio (the Language Server Protocol).
 *
 *   node scripts/indy.mjs lsp
 *
 * It gives editors:
 * - errors as you type, from the compiler itself;
 * - hover: a function's signature, a struct's fields, an enum's variants, with
 *   the comment written above them (List, Map, and string methods included);
 * - go to definition, for names in the file, its modules, and its imports;
 * - completion of keywords, names, and methods after a dot;
 * - references and rename: of a local in its function, of a top-level name
 *   in the file and the files it imports, of a field, method, or variant of
 *   the type the compiler found it on;
 * - the parameters of the call being typed, and the types of let names;
 * - an outline of the file, and formatting (as indy fmt).
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compile } from "../compiler/compile.js";
import { parseSource } from "../compiler/parser.js";
import { formatIndy } from "../compiler/format.js";
import { STD_SOURCE } from "../compiler/std.js";
import { namedMemoryMethods } from "../compiler/memories.js";
import { identTokens, enclosingItem, declaredIn, callAt, parameterRanges } from "./analysis.js";

const KEYWORDS = [
  "fn", "let", "mut", "const", "struct", "enum", "interface", "type", "if", "elif", "else", "while",
  "for", "in", "by", "match", "return", "break", "continue", "true", "false", "null", "and", "or",
  "not", "then", "import", "module", "pub", "export", "extern", "inline", "test", "memory", "memory64", "global",
];

const BUILTINS = {
  // Looked up by names from the program: no toString or __proto__ inherited.
  __proto__: null,
  print: ["fn print(value)", "Prints a value on its own line."],
  str: ["fn str(value) -> string", "A value as text, as print shows it."],
  panic: ["fn panic(message: string)", "Stops the program with a message."],
  assert: ["fn assert(condition: bool, message: string = ...)", "Stops the program when the condition is false."],
  assert_eq: ["fn assert_eq(actual, expected)", "Stops the program when the two differ, and says both."],
  hash: ["fn hash(value) -> i32", "A well-mixed i32 for a number, bool, string, plain enum, or a struct with hash and eq methods."],
  len: ["len", "The number of values in an array, List, or Map, or of UTF-16 units in a string."],
  Some: ["Option.Some(value: T)", "An Option that holds a value."],
  None: ["Option.None", "An Option with no value."],
  Ok: ["Result.Ok(value: T)", "A Result that worked."],
  Err: ["Result.Err(error: E)", "A Result that failed, with why."],
};

function typeText(node) {
  if (!node) return "";
  switch (node.kind) {
    case "TypeNamed":
      return node.args ? `${node.name}[${node.args.map(typeText).join(", ")}]` : node.name;
    case "TypeArray":
      return `${typeText(node.element)}[]`;
    case "TypeNullable":
      return `${typeText(node.inner)}?`;
    case "TypeTuple":
      return `(${node.elements.map(typeText).join(", ")})`;
    case "TypeFn":
      return `fn(${node.params.map(typeText).join(", ")})${node.returnType ? ` -> ${typeText(node.returnType)}` : ""}`;
    default:
      return "";
  }
}

function typeParamText(params, bounds) {
  if (!params?.length) return "";
  return `[${params.map((p) => (bounds?.[p] ? `${p}: ${bounds[p].map(typeText).join(" + ")}` : p)).join(", ")}]`;
}

/** The comment lines right above line `line` (1-based), as text. */
function commentAbove(lines, line) {
  const out = [];
  for (let i = line - 2; i >= 0; i--) {
    const text = lines[i].trim();
    if (!text.startsWith("#")) break;
    out.unshift(text.replace(/^#\s?/, ""));
  }
  return out.join("\n");
}

function fnSignature(fn) {
  const owner = fn.methodOf ? `${fn.methodOf.replace(/^\$std\./, "")}${fn.ownerParams ? `[${fn.ownerParams.join(", ")}]` : ""}.` : "";
  const params = fn.params.map((p) => (p.name === "self" && fn.methodOf ? "self" : `${p.mutable ? "mut " : ""}${p.name}: ${typeText(p.type)}`));
  const ret = fn.returnType ? ` -> ${typeText(fn.returnType)}` : "";
  const short = fn.shortName ?? fn.name.split(".").pop();
  return `fn ${owner}${short}${typeParamText(fn.typeParams, fn.typeBounds)}(${params.join(", ")})${ret}`;
}

function structSignature(s) {
  const head = `${s.interface ? "interface" : s.variants ? "enum" : "struct"} ${s.shortName ?? s.name}${typeParamText(s.typeParams, s.typeBounds)}`;
  if (s.interface) return `${head}\n${s.methods.map((m) => `  fn ${m.name}(${["self", ...m.params.map((p) => `${p.name}: ${typeText(p.type)}`)].join(", ")})${m.returnType ? ` -> ${typeText(m.returnType)}` : ""}`).join("\n")}`;
  if (s.variants) return `${head}\n${s.variants.map((v) => `  ${v.name}${v.fields.length ? `(${v.fields.map((f) => (/^\d+$/.test(f.name) ? typeText(f.type) : `${f.name}: ${typeText(f.type)}`)).join(", ")})` : ""}`).join("\n")}`;
  return `${head}\n${s.fields.filter((f) => !f.name.startsWith("_")).map((f) => `  ${f.name}: ${typeText(f.type)}`).join("\n")}`;
}

/**
 * The names a file declares: { name, kind, detail, doc, line, col, uri,
 * member }. `member` is set for what follows a dot: methods, fields, variants.
 */
function indexProgram(program, text, uri, prefix = "") {
  const lines = text.split(/\r\n?|\n/);
  const symbols = [];
  const at = (span) => ({ line: span?.line ?? 1, col: span?.col ?? 1 });
  const add = (s) => symbols.push({ uri, ...s });
  const items = (bucket, pre) => {
    for (const fn of bucket.funcs ?? []) {
      if (fn.testName) continue;
      const short = fn.shortName ?? fn.name.split(".").pop();
      const loc = at(fn.span);
      const detail = fnSignature(fn);
      const doc = commentAbove(lines, loc.line);
      if (fn.methodOf) add({ name: short, kind: "method", owner: fn.methodOf, detail, doc, ...loc, member: true });
      else add({ name: pre + short, kind: "function", detail, doc, ...loc });
    }
    for (const s of bucket.structs ?? []) {
      const short = s.shortName ?? s.name;
      const loc = at(s.span);
      const doc = commentAbove(lines, loc.line);
      add({ name: pre + short, kind: s.interface ? "interface" : s.variants ? "enum" : "struct", detail: structSignature(s), doc, ...loc });
      for (const f of s.fields ?? []) {
        if (!f.name.startsWith("_")) add({ name: f.name, kind: "field", owner: short, detail: `${short}.${f.name}: ${typeText(f.type)}`, doc: "", ...at(f.span), member: true });
      }
      for (const v of s.variants ?? []) {
        add({ name: v.name, kind: "variant", owner: short, detail: `${short}.${v.name}${v.fields.length ? `(${v.fields.map((f) => typeText(f.type)).join(", ")})` : ""}`, doc: "", ...at(v.span), member: true });
      }
    }
    for (const a of bucket.aliases ?? []) add({ name: pre + a.name, kind: "type", detail: `type ${a.name} = ${typeText(a.type)}`, doc: commentAbove(lines, at(a.span).line), ...at(a.span) });
    for (const c of bucket.consts ?? []) add({ name: pre + c.name, kind: "const", detail: `const ${c.name}${c.type ? `: ${typeText(c.type)}` : ""}`, doc: commentAbove(lines, at(c.span).line), ...at(c.span) });
    for (const v of bucket.vars ?? []) add({ name: pre + v.name, kind: "variable", detail: `mut ${v.name}${v.type ? `: ${typeText(v.type)}` : ""}`, doc: commentAbove(lines, at(v.span).line), ...at(v.span) });
  };
  items(program, prefix);
  for (const mod of program.modules ?? []) {
    add({ name: prefix + mod.name, kind: "module", detail: `module ${mod.name}`, doc: "", ...at(mod.span) });
    items(mod, `${prefix}${mod.name}.`);
  }
  return symbols;
}

/** List, Map, Option, Result, and string methods, from the standard library. */
let stdSymbols = null;
function standardSymbols() {
  if (stdSymbols) return stdSymbols;
  try {
    const program = parseSource(STD_SOURCE, null);
    const pub = { ...program, funcs: program.funcs.filter((f) => f.pub), structs: program.structs.filter((s) => s.pub) };
    stdSymbols = indexProgram(pub, STD_SOURCE, null).map((s) => {
      // string_find is s.find(...).
      if (s.kind === "function" && s.name.startsWith("string_")) {
        const name = s.name.slice("string_".length);
        return { ...s, name, kind: "method", owner: "string", member: true, detail: s.detail.replace(/^fn string_\w+\(s: string,? ?/, `fn string.${name}(self, `).replace("(self, )", "(self)") };
      }
      return s;
    }).filter((s) => !s.name.startsWith("_") && !s.name.startsWith("hash_"));
  } catch {
    stdSymbols = [];
  }
  return stdSymbols;
}

/** A type's name without its type arguments or module: List[i32] → List, geo.Point → Point. */
function ownerName(type) {
  return String(type ?? "").replace(/\?$/, "").replace(/\[.*$/, "").replace(/^\$std\./, "").split(".").pop();
}

/** The identifier at a position, and whether a dot comes right before it. */
function wordAt(text, line, character) {
  const lineText = text.split(/\r\n?|\n/)[line] ?? "";
  let start = character;
  let end = character;
  while (start > 0 && /\w/.test(lineText[start - 1])) start--;
  while (end < lineText.length && /\w/.test(lineText[end])) end++;
  const word = lineText.slice(start, end);
  let before = start;
  while (before > 0 && lineText[before - 1] === " ") before--;
  // ..p and 1..n are no member access.
  const afterDot = lineText[before - 1] === "." && lineText[before - 2] !== ".";
  // The name before the dot, for module members: geo.area.
  let qualifier = null;
  if (afterDot) {
    let q = before - 1;
    while (q > 0 && /\w/.test(lineText[q - 1])) q--;
    qualifier = lineText.slice(q, before - 1);
  }
  return { word, afterDot, qualifier, start, end };
}

export class IndyLanguageServer {
  constructor(send) {
    this.send = send;
    this.docs = new Map();
    this.symbols = new Map();
    this.timers = new Map();
    this.published = new Map();
    // What the compiler found each name to be, per document, from the last
    // compile that got far enough to say.
    this.types = new Map();
  }

  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  textOf(path) {
    const uri = pathToFileURL(path).href;
    if (this.docs.has(uri)) return this.docs.get(uri);
    return readFileSync(path, "utf8");
  }

  /** Symbols of a document and of the files it imports. */
  index(uri) {
    const text = this.docs.get(uri) ?? "";
    let program;
    try {
      program = parseSource(text, null);
    } catch {
      return this.symbols.get(uri) ?? [];
    }
    const symbols = indexProgram(program, text, uri);
    if (uri.startsWith("file:")) {
      const dir = dirname(fileURLToPath(uri));
      for (const im of program.imports ?? []) {
        const path = join(dir, `${im.name}.indy`);
        try {
          const other = this.textOf(path);
          symbols.push(...indexProgram(parseSource(other, null), other, pathToFileURL(path).href, `${im.alias}.`));
        } catch {
          // An import that does not parse yet: its names are left out.
        }
      }
    }
    this.symbols.set(uri, symbols);
    return symbols;
  }

  /** What the compiler found at a position: { name, type } or { name, signature, owner }. */
  typeAt(uri, position) {
    const hits = (this.types.get(uri) ?? []).filter((t) =>
      t.line === position.line + 1 && t.col - 1 <= position.character && position.character < (t.endCol ?? t.col + 1) - 1);
    // Several things at one place, as in let Point(x, y) = p, where the
    // name x also reads the field: the one named as the word under the
    // cursor, and a call's signature, which says more than a type.
    const { word } = wordAt(this.docs.get(uri) ?? "", position.line, position.character);
    const named = hits.filter((t) => t.name === word);
    const pool = named.length ? named : hits;
    return pool.find((t) => t.signature) ?? pool[0] ?? null;
  }

  /**
   * The type of a local where it is declared, as in for (k, v) in pairs or
   * Some(x) => ...: what the compiler found at its next use in the same
   * function, when it noted nothing where the name is bound.
   */
  declaredType(uri, position) {
    const text = this.docs.get(uri) ?? "";
    const { word, afterDot } = wordAt(text, position.line, position.character);
    if (!word || afterDot) return null;
    const line = position.line + 1;
    const item = enclosingItem(text, line);
    if (!declaredIn(text, word, item)) return null;
    const notes = (this.types.get(uri) ?? []).filter((t) => t.name === word && t.type && !t.owner && t.line <= item.end);
    const after = notes.filter((t) => t.line > line || (t.line === line && t.col > position.character + 1));
    after.sort((a, b) => a.line - b.line || a.col - b.col);
    return after[0] ?? null;
  }

  /** A loop label at a position: the line of the loop it names, or null. */
  labelAt(uri, position) {
    const text = this.docs.get(uri) ?? "";
    const { word, start } = wordAt(text, position.line, position.character);
    if (!word) return null;
    const lines = text.split(/\r\n?|\n/);
    const lineText = lines[position.line] ?? "";
    // One expression for every name: a name can be longer than an
    // expression made from it is allowed to be.
    const declares = (text) => {
      const m = /^(\s*)(\w+)\s*:\s*(for|while)\b/.exec(text ?? "");
      return m && m[2] === word ? m[1].length : -1;
    };
    const isLabel = declares(lineText) === start || /\b(break|continue)\s+$/.test(lineText.slice(0, start));
    if (!isLabel) return null;
    // The loop of that name around this line, from here up.
    for (let i = position.line; i >= 0; i--) {
      if (declares(lines[i]) >= 0) return lines[i].trim();
    }
    return null;
  }

  /**
   * The type of the value before a dot at a position: the type the compiler
   * last found for that name, at or above this line.
   */
  receiverType(uri, position, qualifier) {
    const seen = (this.types.get(uri) ?? []).filter((t) => t.name === qualifier && t.type && t.line <= position.line + 1);
    seen.sort((a, b) => b.line - a.line || b.col - a.col);
    return seen[0]?.type ?? null;
  }

  lookup(uri, position) {
    const text = this.docs.get(uri) ?? "";
    const { word, afterDot, qualifier } = wordAt(text, position.line, position.character);
    if (!word) return [];
    const all = [...this.index(uri), ...standardSymbols()];
    if (afterDot && qualifier) {
      const qualified = all.filter((s) => s.name === `${qualifier}.${word}`);
      if (qualified.length) return qualified;
      // xs.find: only the find of the type xs has, when that is known; and
      // Shape.Circle: the Circle of Shape.
      const typeNamed = all.some((s) => !s.member && s.name === qualifier && ["enum", "struct"].includes(s.kind));
      const known = this.typeAt(uri, position)?.owner ?? (typeNamed ? qualifier : this.receiverType(uri, position, qualifier));
      if (known) {
        const owner = ownerName(known);
        const owned = all.filter((s) => s.name === word && s.member && ownerName(s.owner) === owner);
        if (owned.length) return owned;
      }
    }
    const matches = all.filter((s) => s.name === word && (afterDot ? s.member : !s.member));
    if (matches.length) return matches;
    // Color.Red: a variant after its enum's name.
    if (afterDot) return all.filter((s) => s.name === word);
    // Circle(r) => ...: a variant in a pattern, of the enum the compiler matched.
    const variants = all.filter((s) => s.name === word && s.kind === "variant");
    const declared = variants.filter((s) => s.uri === uri && s.line === position.line + 1 && s.col - 1 <= position.character && position.character < s.col - 1 + word.length);
    if (declared.length) return declared;
    const seen = this.typeAt(uri, position);
    const owned = seen?.variant ? variants.filter((s) => ownerName(s.owner) === ownerName(seen.owner)) : [];
    return owned.length ? owned : variants;
  }

  /**
   * Where the name at a position is written: [{ uri, line, col }] (1-based),
   * or null when it is not a name this file can rename.
   */
  occurrences(uri, position) {
    const text = this.docs.get(uri) ?? "";
    const { word, afterDot, qualifier, start } = wordAt(text, position.line, position.character);
    if (!word || KEYWORDS.includes(word)) return null;
    const symbols = this.index(uri);
    const tokens = identTokens(text);
    const at = (u) => (t) => ({ uri: u, line: t.line, col: t.col });
    const line = position.line + 1;

    // geo.area: the name in the imported file, and each geo.area here.
    const imported = afterDot && qualifier ? symbols.find((s) => s.name === `${qualifier}.${word}` && s.uri !== uri) : null;
    if (imported) {
      const other = this.textOf(fileURLToPath(imported.uri));
      return [
        ...tokens.filter((t) => t.name === word && t.afterDot && t.qualifier === qualifier).map(at(uri)),
        ...identTokens(other).filter((t) => t.name === word && !t.afterDot).map(at(imported.uri)),
      ];
    }

    // A field, a method, or a variant: of the type it belongs to, wherever
    // the compiler saw that type's member used, and where it is declared.
    // A method's symbol is where its fn is; the name is further along the line.
    const memberDecls = symbols.filter((s) => s.member && s.name === word && s.uri === uri).map((s) => {
      const name = tokens.find((t) => t.name === word && t.line === s.line && t.col >= s.col);
      return name ? { ...s, col: name.col } : s;
    });
    const declHere = memberDecls.filter((s) => s.line === line && s.col - 1 <= position.character && position.character < s.col - 1 + word.length);
    const notes = (this.types.get(uri) ?? []).filter((n) => n.name === word && n.owner);
    const notesAt = (l, c) => notes.filter((n) => n.line === l && n.col === c);
    const labeledHere = !afterDot && notesAt(line, start + 1).some((n) => n.field || n.variant);
    // Shape.Circle: a variant or method written after its type's name.
    const typeNames = new Set(symbols.filter((s) => !s.member && ["enum", "struct"].includes(s.kind)).map((s) => s.name));
    const typeBefore = (t) => (t.afterDot && typeNames.has(t.qualifier) ? t.qualifier : null);
    if (declHere.length || afterDot || labeledHere) {
      // Whose member it is: the declaration's type, the type the compiler
      // found here, or the type written before the dot.
      const owners = new Set((declHere.length ? declHere : notesAt(line, start + 1)).map((n) => ownerName(n.owner)));
      if (!owners.size && afterDot && typeNames.has(qualifier)) owners.add(qualifier);
      const decls = owners.size ? memberDecls.filter((d) => owners.has(ownerName(d.owner))) : memberDecls;
      // A member of a type from elsewhere, such as List.push, is not renamed here.
      if (!decls.length) return null;
      const variant = decls.some((s) => s.kind === "variant");
      // Where the compiler saw nothing (code it has not reached), a use counts
      // only when no other type here has a member of this name.
      const alone = new Set(memberDecls.map((d) => ownerName(d.owner))).size === 1;
      const found = tokens.filter((t) => {
        if (t.name !== word) return false;
        const seen = notesAt(t.line, t.col);
        if (seen.length) return seen.some((n) => owners.has(ownerName(n.owner))) || (!owners.size && alone);
        if (typeBefore(t) && owners.size) return owners.has(typeBefore(t));
        return (t.afterDot || variant) && (alone || !owners.size);
      }).map(at(uri));
      for (const d of decls) if (!found.some((f) => f.line === d.line && f.col === d.col)) found.push({ uri, line: d.line, col: d.col });
      return found;
    }

    // A local: in its own function only.
    const item = enclosingItem(text, line);
    if (declaredIn(text, word, item)) {
      return tokens.filter((t) => t.name === word && !t.afterDot && t.line >= item.start && t.line <= item.end).map(at(uri));
    }

    // A top-level name of this file: everywhere it is not hidden by a local.
    if (!symbols.some((s) => !s.member && s.name === word && s.uri === uri)) return null;
    const hidden = new Map();
    const shadowed = (t) => {
      const it = enclosingItem(text, t.line);
      if (!hidden.has(it.start)) hidden.set(it.start, declaredIn(text, word, it));
      return hidden.get(it.start);
    };
    return tokens.filter((t) => t.name === word && !t.afterDot && !shadowed(t)).map(at(uri));
  }

  /** The signature of the call at a position, with the argument the cursor is at. */
  signatureHelp(uri, position) {
    const text = this.docs.get(uri) ?? "";
    const call = callAt(text, position.line, position.character);
    if (!call) return null;
    const all = [...this.index(uri), ...standardSymbols()];
    let label = null;
    let doc = "";
    const typed = this.typeAt(uri, { line: call.line, character: call.col });
    if (typed?.signature && typed.name === call.name) label = typed.signature;
    let found = null;
    if (call.afterDot && call.qualifier) {
      found = all.find((s) => s.name === `${call.qualifier}.${call.name}`);
      if (!found) {
        const known = this.receiverType(uri, position, call.qualifier);
        const owner = known ? ownerName(known) : null;
        found = all.find((s) => s.member && s.name === call.name && s.kind === "method" && (!owner || ownerName(s.owner) === owner))
          ?? all.find((s) => s.member && s.name === call.name && s.kind === "method");
      }
    } else if (!call.afterDot) {
      found = all.find((s) => !s.member && s.name === call.name);
      if (found && ["struct", "enum"].includes(found.kind) && found.kind === "struct") {
        // A struct is made by naming its fields in order.
        const fields = found.detail.split("\n").slice(1).map((f) => f.trim());
        label ??= `${call.name}(${fields.join(", ")})`;
      }
    }
    if (found && !["struct", "enum", "interface"].includes(found.kind)) {
      label ??= found.detail;
      doc = found.doc ?? "";
    }
    if (!label && BUILTINS[call.name]) [label, doc] = BUILTINS[call.name];
    if (!label || !label.includes("(")) return null;
    const ranges = parameterRanges(label);
    // A method's self is the value before the dot, not an argument.
    const skip = call.afterDot && label.slice(...(ranges[0] ?? [0, 0])).trim() === "self" ? 1 : 0;
    return {
      signatures: [{ label, documentation: doc || undefined, parameters: ranges.slice(skip).map((r) => ({ label: r })) }],
      activeSignature: 0,
      activeParameter: Math.min(call.argument, Math.max(0, ranges.length - skip - 1)),
    };
  }

  check(uri) {
    const text = this.docs.get(uri);
    if (text === undefined) return;
    const path = uri.startsWith("file:") ? fileURLToPath(uri) : null;
    const byUri = new Map([[uri, []]]);
    const typeInfo = [];
    try {
      compile(text, {
        file: path ?? undefined,
        readFile: (p) => this.textOf(p),
        tests: true,
        optimize: false,
        typeInfo,
      });
    } catch (thrown) {
      for (const error of thrown.errors ?? [thrown]) this.addDiagnostic(error, uri, path, byUri);
    }
    const mine = typeInfo.filter((t) => (t.file ?? null) === path && !t.name?.startsWith("$"));
    if (mine.length) this.types.set(uri, mine);
    // Files that had an error last time and have none now are cleared.
    for (const old of this.published.get(uri) ?? []) if (!byUri.has(old)) byUri.set(old, []);
    for (const [target, diagnostics] of byUri) this.notify("textDocument/publishDiagnostics", { uri: target, diagnostics });
    this.published.set(uri, [...byUri.keys()].filter((u) => byUri.get(u).length));
  }

  /** One compiler error as a diagnostic, in the file it is in. */
  addDiagnostic(error, uri, path, byUri) {
    {
      const span = error.span ?? { line: error.line, col: error.col, file: error.file };
      const message = error.detail ?? String(error.message ?? error);
      const line = Math.max(0, (span.line ?? 1) - 1);
      const col = Math.max(0, (span.col ?? 1) - 1);
      const end = Math.max(col + 1, (span.endCol ?? col + 2) - 1);
      const errorUri = span.file && path && span.file !== path && existsSync(span.file) ? pathToFileURL(span.file).href : uri;
      const diagnostic = { range: { start: { line, character: col }, end: { line, character: end } }, severity: 1, source: "indy", message };
      if (errorUri === uri) byUri.get(uri).push(diagnostic);
      else {
        if (!byUri.has(errorUri)) byUri.set(errorUri, []);
        byUri.get(errorUri).push(diagnostic);
        // The importing file says where to look.
        byUri.get(uri).push({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, source: "indy", message: `in ${span.file.split(/[\\/]/).pop()}:${span.line}: ${message}` });
      }
    }
  }

  scheduleCheck(uri) {
    clearTimeout(this.timers.get(uri));
    this.timers.set(uri, setTimeout(() => this.check(uri), 150));
  }

  handle(message) {
    const { id, method, params } = message;
    const reply = (result) => id !== undefined && this.send({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "initialize":
        return reply({
          capabilities: {
            textDocumentSync: 1,
            hoverProvider: true,
            definitionProvider: true,
            documentSymbolProvider: true,
            documentFormattingProvider: true,
            completionProvider: { triggerCharacters: ["."] },
            referencesProvider: true,
            renameProvider: true,
            signatureHelpProvider: { triggerCharacters: ["(", ","] },
            inlayHintProvider: true,
          },
          serverInfo: { name: "indy-lsp" },
        });
      case "initialized":
        return;
      case "shutdown":
        return reply(null);
      case "exit":
        process.exit(0);
        return;
      case "textDocument/didOpen":
        this.docs.set(params.textDocument.uri, params.textDocument.text);
        this.check(params.textDocument.uri);
        return;
      case "textDocument/didChange": {
        const change = params.contentChanges[params.contentChanges.length - 1];
        this.docs.set(params.textDocument.uri, change.text);
        this.scheduleCheck(params.textDocument.uri);
        return;
      }
      case "textDocument/didSave":
        this.check(params.textDocument.uri);
        return;
      case "textDocument/didClose":
        this.docs.delete(params.textDocument.uri);
        this.notify("textDocument/publishDiagnostics", { uri: params.textDocument.uri, diagnostics: [] });
        return;
      case "textDocument/hover": {
        const uri = params.textDocument.uri;
        const text = this.docs.get(uri) ?? "";
        const { word, afterDot } = wordAt(text, params.position.line, params.position.character);
        const label = this.labelAt(uri, params.position);
        if (label) {
          const about = `A loop label: \`break ${word}\` leaves this loop, and \`continue ${word}\` goes on with its next round.`;
          return reply({ contents: { kind: "markdown", value: `\`\`\`indy\n${label}\n\`\`\`\n${about}` } });
        }
        const found = this.lookup(uri, params.position).slice(0, 4);
        let typed = this.typeAt(uri, params.position);
        if (!typed || (typed.name !== word && !typed.signature)) typed = this.declaredType(uri, params.position) ?? typed;
        if (typed?.signature) {
          // The call as made, with its types filled in, and the comment above the method.
          const doc = found.find((s) => s.doc && (s.kind === "method" || s.kind === "function"))?.doc;
          return reply({ contents: { kind: "markdown", value: `\`\`\`indy\n${typed.signature}\n\`\`\`${doc ? `\n${doc}` : ""}` } });
        }
        if (typed?.type && !found.some((s) => ["function", "struct", "enum", "interface", "module", "type"].includes(s.kind))) {
          const field = afterDot ? found.find((s) => s.kind === "field") : null;
          return reply({ contents: { kind: "markdown", value: `\`\`\`indy\n${typed.name}: ${typed.type}\n\`\`\`${field?.doc ? `\n${field.doc}` : ""}` } });
        }
        const builtin = !afterDot && !found.length && BUILTINS[word];
        if (builtin) return reply({ contents: { kind: "markdown", value: `\`\`\`indy\n${builtin[0]}\n\`\`\`\n${builtin[1]}` } });
        if (!found.length) return reply(null);
        const value = found.map((s) => `\`\`\`indy\n${s.detail}\n\`\`\`${s.doc ? `\n${s.doc}` : ""}`).join("\n\n---\n\n");
        return reply({ contents: { kind: "markdown", value } });
      }
      case "textDocument/definition": {
        const found = this.lookup(params.textDocument.uri, params.position).filter((s) => s.uri);
        return reply(found.map((s) => ({
          uri: s.uri,
          range: { start: { line: s.line - 1, character: s.col - 1 }, end: { line: s.line - 1, character: s.col - 1 } },
        })));
      }
      case "textDocument/documentSymbol": {
        const KIND = { function: 12, method: 6, struct: 23, enum: 10, interface: 11, type: 26, const: 14, variable: 13, module: 2 };
        const symbols = this.index(params.textDocument.uri).filter((s) => s.uri === params.textDocument.uri && KIND[s.kind]);
        return reply(symbols.map((s) => ({
          name: s.kind === "method" ? `${s.owner}.${s.name}` : s.name,
          detail: s.detail.split("\n")[0],
          kind: KIND[s.kind],
          location: { uri: s.uri, range: { start: { line: s.line - 1, character: s.col - 1 }, end: { line: s.line - 1, character: s.col - 1 } } },
        })));
      }
      case "textDocument/completion": {
        const uri = params.textDocument.uri;
        const text = this.docs.get(uri) ?? "";
        const pos = params.position;
        const { afterDot, qualifier } = wordAt(text, pos.line, pos.character);
        const all = [...this.index(uri), ...standardSymbols()];
        const seen = new Set();
        const items = [];
        const push = (label, kind, detail) => {
          if (seen.has(label)) return;
          seen.add(label);
          items.push({ label, kind, detail });
        };
        const known = afterDot && qualifier ? this.receiverType(uri, pos, qualifier) : null;
        // scratch.: the methods of a named memory.
        const memoryLine = afterDot && qualifier && [...text.matchAll(/^memory(64)?[ \t]+(\w+)[ \t]/gm)].find((m) => m[2] === qualifier);
        if (memoryLine && !known) {
          const addr = memoryLine[1] ? "i64" : "i32";
          for (const method of namedMemoryMethods(addr === "i64")) push(method, 2, `${qualifier}.${method} (${addr} addresses)`);
        } else if (known) {
          // Only what a value of that type has.
          const owner = ownerName(known);
          if (/\[\]\??$/.test(known) || known === "string") push("len", 5, "len: i32");
          for (const s of all) if (s.member && ownerName(s.owner) === owner) push(s.name, s.kind === "field" ? 5 : 2, s.detail.split("\n")[0]);
        } else if (afterDot) {
          for (const s of all) {
            if (qualifier && s.name.startsWith(`${qualifier}.`)) push(s.name.slice(qualifier.length + 1), 3, s.detail.split("\n")[0]);
            else if (s.member) push(s.name, s.kind === "field" ? 5 : s.kind === "variant" ? 20 : 2, s.detail.split("\n")[0]);
          }
        } else {
          for (const k of KEYWORDS) push(k, 14);
          for (const [name, [detail]] of Object.entries(BUILTINS)) push(name, 3, detail);
          for (const s of all) if (!s.member && !s.name.includes(".")) push(s.name, s.kind === "function" ? 3 : s.kind === "struct" ? 22 : 6, s.detail.split("\n")[0]);
        }
        return reply(items);
      }
      case "textDocument/references": {
        const found = this.occurrences(params.textDocument.uri, params.position) ?? [];
        const text = this.docs.get(params.textDocument.uri) ?? "";
        const { word } = wordAt(text, params.position.line, params.position.character);
        return reply(found.map((o) => ({
          uri: o.uri,
          range: { start: { line: o.line - 1, character: o.col - 1 }, end: { line: o.line - 1, character: o.col - 1 + word.length } },
        })));
      }
      case "textDocument/rename": {
        const uri = params.textDocument.uri;
        const text = this.docs.get(uri) ?? "";
        const { word } = wordAt(text, params.position.line, params.position.character);
        const newName = params.newName;
        if (!/^[A-Za-z_]\w*$/.test(newName) || KEYWORDS.includes(newName)) {
          return this.send({ jsonrpc: "2.0", id, error: { code: -32602, message: `'${newName}' is not a name Indy allows` } });
        }
        const found = this.occurrences(uri, params.position);
        if (!found?.length) {
          return this.send({ jsonrpc: "2.0", id, error: { code: -32602, message: `'${word}' is not declared in this file, so it cannot be renamed here` } });
        }
        const changes = {};
        for (const o of found) {
          (changes[o.uri] ??= []).push({
            range: { start: { line: o.line - 1, character: o.col - 1 }, end: { line: o.line - 1, character: o.col - 1 + word.length } },
            newText: newName,
          });
        }
        return reply({ changes });
      }
      case "textDocument/signatureHelp":
        return reply(this.signatureHelp(params.textDocument.uri, params.position));
      case "textDocument/inlayHint": {
        // The type the compiler gave each let that does not say it.
        const { start, end } = params.range;
        const hints = (this.types.get(params.textDocument.uri) ?? [])
          .filter((t) => t.decl === "let" && t.line - 1 >= start.line && t.line - 1 <= end.line)
          .map((t) => ({ position: { line: t.line - 1, character: t.col - 1 + t.name.length }, label: `: ${t.type}`, kind: 1 }));
        return reply(hints);
      }
      case "textDocument/formatting": {
        const text = this.docs.get(params.textDocument.uri) ?? "";
        let formatted;
        try {
          formatted = formatIndy(text);
        } catch {
          return reply([]);
        }
        if (formatted === text) return reply([]);
        const lines = text.split("\n");
        return reply([{ range: { start: { line: 0, character: 0 }, end: { line: lines.length, character: 0 } }, newText: formatted }]);
      }
      default:
        if (id !== undefined) this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no method ${method}` } });
    }
  }
}

/** Runs the server on a pair of streams, as an editor starts it. */
export function startServer(input = process.stdin, output = process.stdout) {
  const server = new IndyLanguageServer((message) => {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    output.write(`Content-Length: ${body.length}\r\n\r\n`);
    output.write(body);
  });
  let buffer = Buffer.alloc(0);
  input.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(/Content-Length: *(\d+)/i.exec(header)?.[1]);
      if (buffer.length < headerEnd + 4 + length) return;
      const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
      buffer = buffer.subarray(headerEnd + 4 + length);
      try {
        server.handle(JSON.parse(body));
      } catch (error) {
        process.stderr.write(`indy-lsp: ${error.stack ?? error}\n`);
      }
    }
  });
  return server;
}
