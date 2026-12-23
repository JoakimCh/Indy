/**
 * A language server for Indy (the Language Server Protocol). It takes and
 * gives messages as objects, and runs anywhere: stdio.js connects it to an
 * editor (node scripts/indy.mjs lsp), and playground/assist-worker.js to the
 * playground's page.
 *
 * It gives editors:
 * - errors as you type, from the compiler itself;
 * - hover: a function's signature, a struct's fields, an enum's variants, with
 *   the comment written above them (List, Map, and string methods included);
 * - go to definition, for names in the file, its modules, and its imports;
 * - completion of keywords, names, and methods after a dot;
 * - references and rename: of a local in its scope, of a top-level name
 *   in the file and the files it imports, of a field, method, or variant of
 *   the type the compiler found it on;
 * - the parameters of the call being typed, and the types of let names;
 * - an outline of the file, and formatting (as indy fmt).
 */
import { compile, format, outline, names, locals, callBefore, parameterRanges } from "../compiler/index.js";
import { STD_SOURCE } from "../compiler/std.js";
import { namedMemoryMethods } from "../compiler/memories.js";

const KEYWORDS = [
  "fn", "let", "mut", "const", "struct", "enum", "interface", "type", "if", "elif", "else", "while",
  "for", "in", "is", "by", "match", "return", "break", "continue", "true", "false", "null", "and", "or",
  "not", "then", "pass", "import", "module", "pub", "export", "extern", "inline", "test", "memory", "memory64", "global",
];

// Methods that code uses without writing their name: a + b, x == y, for x in v,
// xs[i], and the text of a value. Under another name they would not be found.
// Each with how many parameters it has after self.
const CALLED_BY_LANGUAGE = new Map(Object.entries({ add: 1, sub: 1, mul: 1, div: 1, rem: 1, neg: 0, eq: 1, cmp: 1, hash: 0, get: 1, set: 2, next: 0, iter: 0, to_str: 0 }));

const TYPES = ["i32", "i64", "u32", "u64", "f32", "f64", "bool", "string", "Extern", "i8x16", "i16x8", "i32x4", "i64x2", "f32x4", "f64x2"];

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
  PI: ["const PI: f64", "3.141592653589793, the ratio of a circle's circumference to its diameter."],
  Err: ["Result.Err(error: E)", "A Result that failed, with why."],
};

/** What a source declares, as compiler.outline gives it, in a file. */
function symbolsIn(text, uri, prefix = "") {
  const found = outline(text);
  // A member follows a dot, whatever module its type is in.
  const symbols = found.symbols.map((s) => ({ uri, ...s, name: s.member ? s.name : prefix + s.name }));
  return { complete: found.complete, symbols, imports: found.imports };
}

/** List, Map, Option, Result, and string methods, from the standard library. */
let stdSymbols = null;
function standardSymbols() {
  if (stdSymbols) return stdSymbols;
  try {
    stdSymbols = symbolsIn(STD_SOURCE, null).symbols.filter((s) => s.pub).flatMap((s) => {
      if (s.name.startsWith("_")) return [];
      if (s.kind !== "function") return [s];
      // string_find is s.find(...). No program can call it by its own name,
      // nor any other function of the library.
      const [, type, name = s.name] = s.name.match(/^(string|bool|[iu]32|[iu]64|f32|f64)_(\w+)$/) ?? [];
      const [head, first] = s.detail.match(/^fn \w+\(\w+: (\w+)(?:, )?/) ?? [];
      if (!type || first !== type) return [];
      return [{ ...s, name, kind: "method", owner: type, member: true, detail: s.detail.replace(head, `fn ${type}.${name}(self, `).replace("(self, )", "(self)") }];
    });
  } catch {
    stdSymbols = [];
  }
  return stdSymbols;
}

/** A type's name without its type arguments or module: List[i32] → List, geo.Point → Point. */
function ownerName(type) {
  return String(type ?? "").replace(/\?$/, "").replace(/\[.*$/, "").replace(/^\$std\./, "").split(".").pop();
}

/** make(text), remembered for the last text asked about: one request asks often. */
function lastOf(make) {
  let last = null;
  let value;
  return (text) => {
    if (text !== last) [value, last] = [make(text), text];
    return value;
  };
}
const linesOf = lastOf((text) => text.split(/\r\n?|\n/));
const namesOf = lastOf(names);

/** The identifier at a position, and whether a dot comes right before it. */
function wordAt(text, line, character) {
  const lineText = linesOf(text)[line] ?? "";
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

/**
 * Which top-level name of its file a word is: resolve(word, line, qualifier)
 * gives "geo.Kind" for the Kind that module geo in the file has, written so or
 * inside the module, and null for a word that is none. qualifier is what is
 * before its dot, if it has one.
 */
function resolver(text, symbols, uri) {
  const own = symbols.filter((s) => s.uri === uri && !s.member);
  const known = new Set(own.map((s) => s.name));
  const lines = linesOf(text);
  const modules = own.filter((s) => s.kind === "module").map((s) => {
    let end = s.line;
    while (end < lines.length && !/^[^\s#]/.test(lines[end])) end++;
    return { name: s.name, from: s.line, to: end };
  });
  return (word, line, qualifier) => {
    if (qualifier) return known.has(`${qualifier}.${word}`) ? `${qualifier}.${word}` : null;
    const inside = modules.find((m) => line > m.from && line <= m.to);
    if (inside && known.has(`${inside.name}.${word}`)) return `${inside.name}.${word}`;
    return known.has(word) ? word : null;
  };
}

/** What to look up a name after a dot by, with no name before that: null for global.score. */
const globalAt = (text, token) => (/\bglobal\s*\.\s*$/.test((linesOf(text)[token.line - 1] ?? "").slice(0, token.col - 1)) ? null : "?");

/** Without files, a document stands alone: what it imports is not found. */
const NO_FILES = {
  pathOf: () => null,
  uriOf: (path) => path,
  beside: (path, name) => name,
  exists: () => false,
  read(path) {
    throw new Error(`cannot read ${path}`);
  },
};

export class IndyLanguageServer {
  /**
   * send(message) takes each answer and notice. files is how it reads what
   * a document imports: see stdio.js.
   */
  constructor(send, files = NO_FILES) {
    this.send = send;
    this.files = files;
    this.docs = new Map();
    this.symbols = new Map();
    this.timers = new Map();
    this.published = new Map();
    // The local names of each document, of its text now and of the last
    // text that had no syntax error.
    this.locals = new Map();
    // What the compiler found each name to be, per document, from the last
    // compile that got far enough to say.
    this.types = new Map();
  }

  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  textOf(path) {
    const uri = this.files.uriOf(path);
    if (this.docs.has(uri)) return this.docs.get(uri);
    return this.files.read(path);
  }

  /** Symbols of a document and of the files it imports. */
  index(uri) {
    const text = this.docs.get(uri) ?? "";
    const { complete, symbols, imports } = symbolsIn(text, uri);
    if (!complete) {
      // The items with a mistake in them, as they were before it.
      const id = (s) => `${s.uri} ${s.owner ?? ""} ${s.kind} ${s.name}`;
      const have = new Set(symbols.map(id));
      const old = this.symbols.get(uri) ?? [];
      symbols.push(...old.filter((s) => !have.has(id(s)) && (s.uri === uri || !imports.length)));
    }
    const here = this.files.pathOf(uri);
    if (here) {
      for (const im of imports) {
        const path = this.files.beside(here, `${im.name}.indy`);
        try {
          const theirs = symbolsIn(this.textOf(path), this.files.uriOf(path), `${im.alias}.`).symbols;
          symbols.push(...theirs);
          // from geo import area: area, without geo.
          for (const name of im.names) {
            const it = theirs.find((s) => !s.member && s.name === `${im.alias}.${name}`);
            if (it) symbols.push({ ...it, name });
          }
          if (im.all) {
            const own = new Set(symbols.filter((s) => s.uri === uri).map((s) => s.name));
            for (const it of theirs) {
              const name = it.name.slice(im.alias.length + 1);
              if (!it.member && it.pub && !own.has(name)) symbols.push({ ...it, name });
            }
          }
        } catch {
          // An import that cannot be read: its names are left out.
        }
      }
    }
    this.symbols.set(uri, symbols);
    return symbols;
  }

  /** The local names of a document as it is: see locals in the compiler. */
  localsOf(uri) {
    const text = this.docs.get(uri) ?? "";
    const known = this.locals.get(uri);
    if (known?.text === text) return known.now;
    const now = locals(text);
    // With a mistake in it, what the scopes were before says more.
    const whole = now.complete || !known ? now : known.whole;
    this.locals.set(uri, { text, now, whole });
    return now;
  }

  /** The local name written at a 1-based place, or null. */
  localAt(uri, line, col) {
    return this.localsOf(uri).bindings.find((b) => b.at.some(([l, c]) => l === line && c === col)) ?? null;
  }

  /** The local names in scope at a position, the innermost of each name. */
  localsInScope(uri, position) {
    this.localsOf(uri);
    const found = new Map();
    for (const b of this.locals.get(uri).whole.bindings) {
      const [line, col] = b.at[0];
      if (line > position.line + 1 || (line === position.line + 1 && col > position.character) || b.until < position.line + 1) continue;
      const other = found.get(b.name)?.at[0];
      if (!other || line > other[0] || (line === other[0] && col > other[1])) found.set(b.name, b);
    }
    return [...found.values()];
  }

  /** The type the compiler found for a local name, or null. */
  localType(uri, binding) {
    const at = new Set(binding.at.map(([l, c]) => `${l}:${c}`));
    return (this.types.get(uri) ?? []).find((t) => t.name === binding.name && t.type && at.has(`${t.line}:${t.col}`)) ?? null;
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

  /** A loop label at a position: the line of the loop it names, or null. */
  labelAt(uri, position) {
    const text = this.docs.get(uri) ?? "";
    const { word, start } = wordAt(text, position.line, position.character);
    const label = word && this.localAt(uri, position.line + 1, start + 1);
    if (label?.kind !== "label") return null;
    return linesOf(text)[label.at[0][0] - 1].trim();
  }

  /**
   * The type of the value before a dot at a position: that of the local in
   * scope there, or the type the compiler last found for that name, at or
   * above this line.
   */
  receiverType(uri, position, qualifier) {
    const local = this.localsInScope(uri, position).find((b) => b.name === qualifier && b.kind === "local");
    const found = local && this.localType(uri, local);
    if (found) return found.type;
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
    const tokens = namesOf(text);
    const at = (u) => (t) => ({ uri: u, line: t.line, col: t.col });
    const line = position.line + 1;

    // A local: each place its variable is written.
    const local = this.localAt(uri, line, start + 1);
    if (local) return local.at.map(([l, c]) => ({ uri, line: l, col: c }));

    const seenHere = this.types.get(uri) ?? [];
    // The places a top-level name of a text is written, where no local or
    // member has its name. whole is that name with its module's, or null for
    // one that this file imports.
    const topLevel = (u, text, name, whole = name) => {
      const { bindings, members } = u === uri ? this.localsOf(uri) : locals(text);
      const other = new Set([...bindings.filter((b) => b.name === name).flatMap((b) => b.at), ...members].map(([l, c]) => `${l}:${c}`));
      // Err(e) in a pattern is a variant, whatever else has that name.
      if (u === uri) for (const n of seenHere) if (n.variant && n.name === name) other.add(`${n.line}:${n.col}`);
      const resolve = resolver(text, u === uri ? symbols : symbolsIn(text, u).symbols, u);
      return namesOf(text).filter((t) => {
        if (t.name !== name || other.has(`${t.line}:${t.col}`)) return false;
        return resolve(name, t.line, t.afterDot ? (t.qualifier ?? globalAt(text, t)) : null) === whole;
      }).map(at(u));
    };

    // geo.area, or area after from geo import area: the name in the imported
    // file, and each use here.
    const imported = symbols.find((s) => !s.member && s.uri !== uri && s.name === (afterDot && qualifier ? `${qualifier}.${word}` : afterDot ? null : word));
    if (imported) {
      const other = symbols.find((s) => s.uri === imported.uri && s.line === imported.line && s.name.endsWith(`.${word}`));
      const alias = other?.name.slice(0, -word.length - 1);
      return [
        ...tokens.filter((t) => t.name === word && t.afterDot && t.qualifier === alias).map(at(uri)),
        ...(symbols.some((s) => s.name === word && s.uri === imported.uri && !s.member) ? topLevel(uri, text, word, null) : []),
        ...topLevel(imported.uri, this.textOf(this.files.pathOf(imported.uri)), word),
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
    const notes = seenHere.filter((n) => n.name === word && n.owner);
    const notesAt = (l, c) => notes.filter((n) => n.line === l && n.col === c);
    // Where the word is a name of its own, as x is in let Point(x, y) = p, or
    // belongs to a type of the language, as the len of an array does.
    const places = (list) => new Set(list.map(([l, c]) => `${l}:${c}`));
    const localPlaces = places(this.localsOf(uri).bindings.filter((b) => b.name === word).flatMap((b) => b.at));
    const builtIn = places(seenHere.filter((n) => n.name === word && !n.owner && !n.signature && !notesAt(n.line, n.col).length).map((n) => [n.line, n.col]));
    const labeledHere = !afterDot && notesAt(line, start + 1).some((n) => n.field || n.variant);
    // Shape.Circle: a variant or method written after its type's name.
    const typeNames = new Set(symbols.filter((s) => !s.member && ["enum", "struct"].includes(s.kind)).map((s) => s.name));
    const typeBefore = (t) => (t.afterDot && typeNames.has(t.qualifier) ? t.qualifier : null);
    const resolved = resolver(text, symbols, uri)(word, line, afterDot && qualifier !== "global" ? qualifier || "?" : null);
    if (declHere.length || (afterDot && !resolved) || labeledHere) {
      if (afterDot && builtIn.has(`${line}:${start + 1}`)) return null;
      // Whose member it is: the declaration's type, the type the compiler
      // found here, or the type written before the dot.
      const owners = new Set((declHere.length ? declHere : notesAt(line, start + 1)).map((n) => ownerName(n.owner)));
      if (!owners.size && afterDot && typeNames.has(qualifier)) owners.add(qualifier);
      let decls = owners.size ? memberDecls.filter((d) => owners.has(ownerName(d.owner))) : memberDecls;
      // A method an interface has is one name for every type that has it: a
      // type fits the interface by that name.
      const interfaces = new Set(symbols.filter((s) => s.kind === "interface").map((s) => ownerName(s.name)));
      const shared = memberDecls.some((d) => interfaces.has(ownerName(d.owner))) && decls.every((d) => d.kind === "method");
      // An interface in another file has it too, under this name.
      if (decls.some((d) => d.kind === "method") && symbols.some((s) => s.member && s.name === word && s.uri !== uri && interfaces.has(ownerName(s.owner)))) return null;
      if (shared) decls = memberDecls.filter((d) => d.kind === "method");
      // A member of a type from elsewhere, such as List.push, is not renamed here.
      if (!decls.length) return null;
      const variant = decls.some((s) => s.kind === "variant");
      // Where the compiler saw nothing (code it has not reached), a use counts
      // only when no other type here has a member of this name.
      const alone = new Set(memberDecls.map((d) => ownerName(d.owner))).size === 1;
      const found = tokens.filter((t) => {
        if (t.name !== word) return false;
        const place = `${t.line}:${t.col}`;
        if (localPlaces.has(place) || builtIn.has(place)) return false;
        const seen = notesAt(t.line, t.col);
        if (shared) return t.afterDot && (!seen.length || seen.some((n) => n.signature));
        if (seen.length) return seen.some((n) => owners.has(ownerName(n.owner))) || (!owners.size && alone);
        if (typeBefore(t) && owners.size) return owners.has(typeBefore(t));
        return (t.afterDot || variant) && (alone || !owners.size);
      }).map(at(uri));
      for (const d of decls) if (!found.some((f) => f.line === d.line && f.col === d.col)) found.push({ uri, line: d.line, col: d.col });
      return found;
    }

    // A top-level name of this file, or of a module in it.
    return resolved ? topLevel(uri, text, word, resolved) : null;
  }

  /** The signature of the call at a position, with the argument the cursor is at. */
  signatureHelp(uri, position) {
    const text = this.docs.get(uri) ?? "";
    const before = linesOf(text).slice(0, position.line + 1);
    before[position.line] = (before[position.line] ?? "").slice(0, position.character);
    const call = callBefore(before.join("\n"));
    if (!call) return null;
    const all = [...this.index(uri), ...standardSymbols()];
    let label = null;
    let doc = "";
    const typed = this.typeAt(uri, { line: call.line - 1, character: call.col - 1 });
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
    const shown = ranges.slice(skip);
    // f(size: 3): the parameter named, wherever it is in the order.
    const named = call.label ? shown.findIndex(([from, to]) => new RegExp(`^(mut )?${call.label.slice(0, 100)}:`).test(label.slice(from, to))) : -1;
    return {
      signatures: [{ label, documentation: doc || undefined, parameters: shown.map((r) => ({ label: r })) }],
      activeSignature: 0,
      activeParameter: named >= 0 ? named : Math.min(call.argument, Math.max(0, shown.length - 1)),
    };
  }

  check(uri) {
    const text = this.docs.get(uri);
    if (text === undefined) return;
    const path = this.files.pathOf(uri);
    const byUri = new Map([[uri, []]]);
    const typeInfo = [];
    try {
      const { warnings } = compile(text, {
        file: path ?? undefined,
        readFile: (p) => this.textOf(p),
        tests: true,
        optimize: false,
        typeInfo,
      });
      this.addWarnings(warnings, uri, path, byUri);
    } catch (thrown) {
      this.addWarnings(thrown.warnings ?? [], uri, path, byUri);
      for (const error of thrown.errors ?? [thrown]) this.addDiagnostic(error, uri, path, byUri);
    }
    const mine = typeInfo.filter((t) => (t.file ?? null) === path && !t.name?.startsWith("$"));
    if (mine.length) this.types.set(uri, mine);
    // Files that had an error last time and have none now are cleared.
    for (const old of this.published.get(uri) ?? []) if (!byUri.has(old)) byUri.set(old, []);
    for (const [target, diagnostics] of byUri) this.notify("textDocument/publishDiagnostics", { uri: target, diagnostics });
    this.published.set(uri, [...byUri.keys()].filter((u) => byUri.get(u).length));
  }

  /** What compiles but is likely a mistake: only this file's, since another file shows its own. */
  addWarnings(warnings, uri, path, byUri) {
    for (const { message, line, col, endCol, file } of warnings) {
      if ((file ?? null) !== path) continue;
      const range = { start: { line: line - 1, character: col - 1 }, end: { line: line - 1, character: Math.max(col, endCol - 1) } };
      byUri.get(uri).push({ range, severity: 2, source: "indy", message });
    }
  }

  /** One compiler error as a diagnostic, in the file it is in. */
  addDiagnostic(error, uri, path, byUri) {
    {
      const span = error.span ?? { line: error.line, col: error.col, file: error.file };
      const message = error.detail ?? String(error.message ?? error);
      const line = Math.max(0, (span.line ?? 1) - 1);
      const col = Math.max(0, (span.col ?? 1) - 1);
      const end = Math.max(col + 1, (span.endCol ?? col + 2) - 1);
      const errorUri = span.file && path && span.file !== path && this.files.exists(span.file) ? this.files.uriOf(span.file) : uri;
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
        this.locals.delete(params.textDocument.uri);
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
        if (!typed || (typed.name !== word && !typed.signature)) {
          // Where a pattern binds a name, the type is known at its uses.
          const { start } = wordAt(text, params.position.line, params.position.character);
          const local = this.localAt(uri, params.position.line + 1, start + 1);
          typed = (local && this.localType(uri, local)) ?? typed;
        }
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
          for (const b of this.localsInScope(uri, pos)) if (b.kind !== "label") push(b.name, b.kind === "type" ? 25 : 6, this.localType(uri, b)?.type);
          for (const k of KEYWORDS) push(k, 14);
          for (const t of TYPES) push(t, 25);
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
        const refuse = (message) => this.send({ jsonrpc: "2.0", id, error: { code: -32602, message } });
        if (!/^[A-Za-z_]\w*$/.test(newName) || KEYWORDS.includes(newName)) {
          return refuse(`'${newName}' is not a name Indy allows`);
        }
        // A half-written item could hold a name that would be missed.
        if (!this.localsOf(uri).complete) return refuse("fix the syntax error in this file first, then rename");
        if (word === "self") return refuse("self is the value a method is called on, and has no other name");
        const { start } = wordAt(text, params.position.line, params.position.character);
        const local = this.localAt(uri, params.position.line + 1, start + 1);
        if (local) {
          // A name already there would take over some of its uses, or lose its own.
          const [from] = local.at[0];
          const other = this.localsOf(uri).bindings.find((b) => b !== local && b.name === newName && b.kind === local.kind && b.at[0][0] <= local.until && b.until >= from);
          if (other) return refuse(`'${newName}' is already a name here, from line ${other.at[0][0]}`);
        }
        const called = (s) => s.uri === uri && s.kind === "method" && s.name === word && parameterRanges(s.detail).length === CALLED_BY_LANGUAGE.get(word) + 1;
        if (!local && CALLED_BY_LANGUAGE.has(word) && this.index(uri).some(called)) {
          return refuse(`the language calls '${word}' by its name, for an operator, a loop, or a value's text`);
        }
        const found = this.occurrences(uri, params.position);
        if (!found?.length) {
          return refuse(`'${word}' is not declared in this file, so it cannot be renamed here`);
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
          formatted = format(text);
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
