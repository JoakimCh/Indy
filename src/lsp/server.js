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
import { compile, format, locals, callBefore, parameterRanges, builtins } from "../compiler/index.js";
import { STD_SOURCE } from "../compiler/std.js";
import { linesOf, movedBy, ownerName, symbolsIn, wordAt } from "./text.js";
import { declarationOf, usesOf } from "./uses.js";
import { namedMemoryMethods } from "../compiler/memories.js";

const KEYWORDS = [
  "fn", "let", "mut", "const", "struct", "enum", "interface", "type", "if", "elif", "else", "while",
  "for", "in", "is", "by", "match", "return", "break", "continue", "true", "false", "null", "and", "or",
  "not", "then", "pass", "import", "module", "pub", "export", "extern", "async", "inline", "test", "memory", "memory64", "global", "as",
];

// Methods that code uses without writing their name: a + b, x == y, for x in v,
// xs[i], and the text of a value. Under another name they would not be found.
// Each with how many parameters it has after self.
const CALLED_BY_LANGUAGE = new Map(Object.entries({ add: 1, sub: 1, mul: 1, div: 1, rem: 1, neg: 0, eq: 1, cmp: 1, hash: 0, get: 1, set: 2, next: 0, iter: 0, to_str: 0 }));

// The built-in types, with what hover says of them.
const TYPE_WORDS = {
  __proto__: null,
  i32: "A whole number of 32 bits, from -2147483648 to 2147483647. It wraps around.",
  i64: "A whole number of 64 bits, a BigInt in JavaScript. It wraps around.",
  u32: "A whole number of 32 bits without a sign, from 0 to 4294967295.",
  u64: "A whole number of 64 bits without a sign, a BigInt in JavaScript.",
  f32: "A number with a fraction, of 32 bits: about 7 digits.",
  f64: "A number with a fraction, of 64 bits: about 16 digits, as JavaScript's.",
  bool: "true or false.",
  string: "Text that does not change, in UTF-16 units as in JavaScript.",
  Extern: "A value from JavaScript. Indy can keep it and hand it back.",
};
for (const [shape, count, lane] of [["i8x16", 16, "i32"], ["i16x8", 8, "i32"], ["i32x4", 4, "i32"], ["i64x2", 2, "i64"], ["f32x4", 4, "f32"], ["f64x2", 2, "f64"]]) {
  TYPE_WORDS[shape] = `A vector: ${count} lanes of ${lane}, worked on together.`;
}
for (const bits of [8, 16, 32, 64]) TYPE_WORDS[`mask${bits}x${128 / bits}`] = "What comparing two vectors gives: yes or no for each lane.";
for (const kind of ["i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64"]) TYPE_WORDS[`slice_${kind}`] = `Numbers of ${kind} side by side in linear memory.`;
const TYPES = Object.keys(TYPE_WORDS);

const BUILTINS = {
  // Looked up by names from the program: no toString or __proto__ inherited.
  __proto__: null,
  print: ["fn print(value)", "Prints a value on its own line."],
  str: ["fn str(value) -> string", "A value as text, as print shows it."],
  panic: ["fn panic(message: string)", "Stops the program with a message."],
  assert: ["fn assert(condition: bool, message: string = ...)", "Stops the program when the condition is false."],
  assert_eq: ["fn assert_eq(actual, expected)", "Stops the program when the two differ, and says both."],
  hash: ["fn hash(value) -> i32", "A well-mixed i32 for a number, bool, string, plain enum, or a struct with hash and eq methods."],
  catch_panic: ["fn catch_panic(f: fn() -> T) -> Result[T, string]", "Calls f, and gives the message of a panic in it as an Err."],
  len: ["len", "The number of values in an array, List, or Map, or of UTF-16 units in a string."],
  Some: ["Option.Some(value: T)", "An Option that holds a value."],
  None: ["Option.None", "An Option with no value."],
  Ok: ["Result.Ok(value: T)", "A Result that worked."],
  PI: ["const PI: f64", "3.141592653589793, the ratio of a circle's circumference to its diameter."],
  Err: ["Result.Err(error: E)", "A Result that failed, with why."],
};

/** What is known of a built-in function: [signature, about]. */
let allBuiltins = null;
function builtinNames() {
  allBuiltins ??= { __proto__: null, ...Object.fromEntries(builtins().map(([name, signature]) => [name, [signature, ""]])), ...BUILTINS };
  return allBuiltins;
}

// List's methods that an array has not, for its length is fixed, and those
// that a range and a Set have not either, for they do not change.
const GROWS = ["push", "pop", "clear", "truncate", "insert", "remove", "extend", "dedup", "retain", "try_pop"];
const REORDERS = ["sort", "sort_by", "sort_by_key", "reverse", "swap", "set", "fill"];

/** The module block a line is in, or null. */
function moduleAt(text, line) {
  const lines = linesOf(text);
  let at = line;
  while (at > 0 && !/^[^\s#]/.test(lines[at] ?? "")) at--;
  return /^module\s+(\w+)/.exec(lines[at] ?? "")?.[1] ?? null;
}

/** Whether a member in the index is one that a value of a type has. */
function memberOf(type) {
  const plain = String(type).replace(/\?$/, "");
  const owner = ownerName(type);
  const isArray = plain.endsWith("[]");
  // An i32? has the methods of Option, and what an i32 has once it is known to be there.
  const own = (s) => !isArray && s.member && (ownerName(s.owner) === owner || (plain !== String(type) && s.owner?.startsWith("Option") && !s.uri));
  const missing = isArray ? GROWS : ["Range", "Set"].includes(owner) ? [...GROWS, ...REORDERS] : null;
  if (!missing) return own;
  return (s) => own(s) || (s.member && s.kind === "method" && s.owner?.startsWith("List") && !s.uri && !missing.includes(s.name));
}

/** The methods a type has from the interfaces it fits: those with a body there. */
function givenBy(all, own) {
  const has = new Set(own.filter((s) => s.kind === "method").map((s) => s.name));
  const fits = (i) => all.every((s) => s.owner !== ownerName(i.name) || s.uri !== i.uri || s.given || has.has(s.name));
  // A method given by one can be what another asks for.
  for (;;) {
    const fitted = all.filter((s) => s.kind === "interface" && fits(s));
    const given = all.filter((s) => s.given && fitted.some((i) => ownerName(i.name) === s.owner && i.uri === s.uri));
    const more = given.filter((s) => !has.has(s.name));
    if (!more.length) return given;
    for (const s of more) has.add(s.name);
  }
}

/**
 * What a dot can be followed by after the name of an enum, a module or a
 * number's type: [name, kind, about]. Null when path names none of them.
 */
function namesIn(path, all, inside, indexed) {
  for (let hops = 0; hops < 8; hops++) {
    // type C = Color goes by the names of Color.
    const alias = all.find((s) => s.kind === "type" && s.name === path);
    const target = alias?.detail.split("\n")[0].match(/= *([\w.]+)/)?.[1];
    if (!target) break;
    const module = path.includes(".") ? path.slice(0, path.lastIndexOf(".") + 1) : "";
    path = all.some((s) => s.name === module + target) ? module + target : target;
  }
  if (indexed && /^[iuf](32|64)$/.test(path)) return null;
  if (/^[iu](32|64)$/.test(path)) return ["MAX", "MIN"].map((name) => [name, 21, `${path}.${name}: ${path}`]);
  if (/^f(32|64)$/.test(path)) return ["MAX", "INFINITY"].map((name) => [name, 21, `${path}.${name}: ${path}`]);
  const own = all.find((s) => s.kind === "enum" && s.name === path);
  if (own) {
    const variants = all.filter((s) => s.kind === "variant" && s.owner === ownerName(path) && s.uri === own.uri);
    const names = variants.map((s) => [s.name, 20, s.detail.split("\n")[0]]);
    // An enum whose variants hold nothing can be walked.
    if (!variants.some((s) => s.detail.includes("("))) names.push(["all", 2, `fn all() -> ${path}[]`]);
    return names;
  }
  if (path === "Option") return [["Some", 20, "Option.Some(value: T)"], ["None", 20, "Option.None"]];
  if (path === "Result") return [["Ok", 20, "Result.Ok(value: T)"], ["Err", 20, "Result.Err(error: E)"]];
  if (path === "global") return all.filter((s) => s.kind === "variable" && !s.member && !s.name.includes(".")).map((s) => [s.name, 6, s.detail.split("\n")[0]]);
  if (!all.some((s) => s.name.startsWith(`${path}.`))) return null;
  const KIND = { function: 3, struct: 22, enum: 13, interface: 8, type: 25, const: 21 };
  return all.filter((s) => s.name.startsWith(`${path}.`) && (s.pub || inside === path)).map((s) => [s.name.slice(path.length + 1), KIND[s.kind] ?? 6, s.detail.split("\n")[0]]);
}

/** The types in `i32, Map[string, i32]`. */
function splitTypes(text) {
  const out = [""];
  let depth = 0;
  for (const c of text) {
    if ("([".includes(c)) depth++;
    if (")]".includes(c)) depth--;
    if (c === "," && !depth) out.push("");
    else out[out.length - 1] += c;
  }
  return out.map((t) => t.trim());
}

/** What closes the brackets, strings and \\{ that a line leaves open. */
function openBrackets(line) {
  const open = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (open.at(-1) === '"') {
      if (c === "\\" && line[++i] === "{") open.push("}");
      else if (c === '"') open.pop();
    } else if (c === '"') open.push(c);
    else if (c === "(") open.push(")");
    else if (c === "[") open.push("]");
    else if (c === open.at(-1)) open.pop();
  }
  return open.reverse().join("");
}

/** The end of a line, from the innermost bracket or comma that is open there. */
function argumentAt(line) {
  const from = [0];
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if ("([".includes(c)) from.push(i + 1);
    else if (")]".includes(c) && from.length > 1) from.pop();
    else if (c === ",") from[from.length - 1] = i + 1;
  }
  return line.slice(from.at(-1)).trim();
}

/** A name nothing has, and how the compiler says of which type it is missing. */
const PROBE = "zz_what_is_here_zz";
const WITHOUT_PROBE = [
  new RegExp(`^(.+?) has no (?:method|field|variant) '${PROBE}'`),
  new RegExp(`^no field '${PROBE}' on ([^;]+?)(?:, which might be missing.*|;.*|\\. .*)?$`),
  new RegExp(`^(.+?) might be missing; reach \\.${PROBE} `),
  /^a (\(.+\)) has fields \.0 to /,
];

/** The members of a type that are written nowhere: [name, about]. */
function builtinMembers(type) {
  const plain = String(type).replace(/\?$/, "");
  if (plain.endsWith("[]")) return [["len", "len: i32"], ["to_list", `fn to_list(self) -> List[${plain.slice(0, -2)}]`]];
  if (plain === "string") return [["len", "len: i32"]];
  if (/^(Set|Range)\b/.test(plain)) return [["to_list", `fn to_list(self) -> List[${plain === "Range" ? "i32" : plain.slice(4, -1)}]`]];
  if (plain.startsWith("(")) return splitTypes(plain.slice(1, -1)).map((t, i) => [String(i), `${i}: ${t}`]);
  if (plain.startsWith("slice_")) return [["len", "len: i32"], ["offset", "offset: i32"], ["sub", `fn sub(self, start: i32, length: i32) -> ${plain}`]];
  return [];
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
    // What typeBeforeDot last found, per file.
    this.probed = new Map();
    // What uses.js knows of each file, until its text is another.
    this.views = new Map();
    // And what the compiler says of each program's files.
    this.compiled = new Map();
  }

  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  textOf(path) {
    const uri = this.files.uriOf(path);
    if (this.docs.has(uri)) return this.docs.get(uri);
    return this.files.read(path);
  }

  /** Moves what is known of a document from its text before to where that is in the next. */
  keepUp(uri, text) {
    const before = this.docs.get(uri);
    if (before === undefined || before === text) return;
    const { moved, line } = movedBy(before, text);
    const move = (thing, length) => {
      const to = moved(thing.line, thing.col, length);
      return to ? [{ ...thing, ...to, ...(thing.endCol && { endCol: thing.endCol + to.col - thing.col }) }] : [];
    };
    const types = this.types.get(uri);
    if (types) this.types.set(uri, types.flatMap((t) => move(t, t.endCol ? t.endCol - t.col : (t.name?.length ?? 1))));
    const symbols = this.symbols.get(uri);
    if (symbols) this.symbols.set(uri, symbols.flatMap((s) => (s.uri === uri ? move(s, 0) : [s])));
    const scopes = this.locals.get(uri);
    if (!scopes) return;
    const bindings = scopes.whole.bindings.flatMap((b) => {
      const at = b.at.map(([l, c]) => moved(l, c, b.name.length));
      return at[0] ? [{ ...b, at: at.filter(Boolean).map((p) => [p.line, p.col]), until: line(b.until) }] : [];
    });
    this.locals.set(uri, { ...scopes, text: null, whole: { ...scopes.whole, bindings } });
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
          if (!im.names.length && !im.all) {
            const detail = `import ${im.name}${im.alias === im.name ? "" : ` as ${im.alias}`}`;
            symbols.push({ uri: this.files.uriOf(path), name: im.alias, kind: "module", detail, doc: "", line: 1, col: 1, pub: false, member: false });
          }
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

  /** One tested for null is an i32 on some lines, and keeps the methods of an i32?. */
  withMissing(uri, local, type) {
    return local && this.localTypes(uri, local).includes(`${type}?`) ? `${type}?` : type;
  }

  /** The type the compiler found for a local name, or null. */
  localTypes(uri, binding) {
    const at = new Set(binding.at.map(([l, c]) => `${l}:${c}`));
    return (this.types.get(uri) ?? []).filter((t) => t.name === binding.name && t.type && at.has(`${t.line}:${t.col}`)).map((t) => t.type);
  }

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

  /** The types of what typeAt found: a generic function's names have one for each type it is used with. */
  typesAt(uri, position, { name, line, col }) {
    const all = (this.types.get(uri) ?? []).filter((t) => t.line === line && t.col === col && t.name === name && t.type).map((t) => t.type);
    return [...new Set(all)].slice(0, 4).join(" or ");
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
    if (found) return this.withMissing(uri, local, found.type);
    const seen = (this.types.get(uri) ?? []).filter((t) => t.name === qualifier && t.type && t.line <= position.line + 1);
    seen.sort((a, b) => b.line - a.line || b.col - a.col);
    return seen[0]?.type ?? null;
  }

  /**
   * The interfaces a name's type has to fit, for x: T in a function with
   * [T: Shape + Named], or null when its type is no type parameter.
   */
  boundsOf(uri, position, name) {
    const scope = this.localsInScope(uri, position);
    const local = scope.find((b) => b.name === name && b.kind === "local");
    const lines = linesOf(this.docs.get(uri) ?? "");
    const after = (b) => (lines[b.at[0][0] - 1] ?? "").slice(b.at[0][1] - 1 + b.name.length);
    // a, b: T gives both the type.
    const written = local && name !== "self" && /^(?:\s*,\s*\w+)*\s*:\s*(\w+)\s*(?:[,)=]|$)/.exec(after(local))?.[1];
    const parameter = written && scope.find((b) => b.name === written && b.kind === "type");
    if (!parameter) return null;
    const bounds = /^:\s*([^,\]]+(?:\[[^\]]*\])?(?:\s*\+\s*\w+)*)/.exec(after(parameter))?.[1] ?? "";
    return bounds.split("+").map((b) => ownerName(b.trim())).filter(Boolean);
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
        const has = memberOf(known);
        const owned = all.filter((s) => s.name === word && has(s));
        if (owned.length) return owned;
      }
    }
    const inside = afterDot ? null : moduleAt(text, position.line);
    const local = inside ? all.filter((s) => s.uri === uri && s.name === `${inside}.${word}`) : [];
    if (local.length) return local;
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
   * The type of whatever stands before the dot at a position, such as
   * xs.map(f)[0] or a line above: what the compiler calls it when a member it
   * cannot have is written there. Null when that says nothing.
   */
  typeBeforeDot(uri, position) {
    const lines = [...linesOf(this.docs.get(uri) ?? "")];
    const { word, start } = wordAt(lines.join("\n"), position.line, position.character);
    const line = lines[position.line] ?? "";
    const typed = line.slice(0, start) + PROBE;
    lines[position.line] = typed + line.slice(start + word.length);
    const text = lines.join("\n");
    if (this.probed.get(uri)?.text === text) return this.probed.get(uri).type;
    const ask = (source) => {
      try {
        compile(source, { file: this.files.pathOf(uri) ?? undefined, readFile: (p) => this.textOf(p), tests: true, optimize: false });
      } catch (error) {
        const here = (error.errors ?? []).filter((e) => e.span?.line === position.line + 1);
        // In a generic function it says for which type: (in largest[i32], used at line 9:3).
        const said = (e) => e.detail.replace(/ \(in [^']* used at line [\d:]+\)$/, "");
        return here.map((e) => WITHOUT_PROBE.map((way) => said(e).match(way)?.[1]).find((t) => t)).find((t) => t) ?? null;
      }
      return null;
    };
    const began = performance.now();
    let type = ask(text);
    const head = line.match(/^( *)(if|elif|while|for|match)\b/);
    // The block under it is not written yet, or the brackets on the line are not closed.
    const block = head && `${head[1]}  ${head[2] === "match" ? "_ => pass" : "pass"}`;
    const closed = typed + openBrackets(typed);
    const above = lines.slice(0, position.line);
    const below = lines.slice(position.line + 1);
    const indent = (l) => l.search(/\S/);
    // Or they are, and what follows under it was part of the line before.
    let after = below.findIndex((l) => l.trim() && indent(l) <= indent(line));
    if (after < 0) after = below.length;
    while (/^ *[)\]]/.test(below[after] ?? "")) after++;
    const alone = " ".repeat(indent(typed)) + argumentAt(typed);
    for (const now of [
      block && [lines[position.line], block, ...below],
      [closed, ...below],
      block && [closed, block, ...below],
      [closed, ...(block ? [block] : []), ...below.slice(after)],
      // Or the call around it wants more than there is.
      [alone, ...below.slice(after)],
    ]) {
      if (!type && now) type = ask([...above, ...now].join("\n"));
    }
    this.probed.set(uri, { text, type, took: performance.now() - began });
    return type;
  }

  /** What the compiler says of the names in a file and those it imports, and whether it got through; or what check last said of this one, when it says nothing. */
  notesOf(uri, text) {
    const typeInfo = [];
    const path = this.files.pathOf(uri);
    let whole = true;
    try {
      compile(text, { file: path ?? undefined, readFile: (p) => this.textOf(p), tests: true, optimize: false, typeInfo });
    } catch {
      // Its mistakes are shown by check.
      whole = false;
    }
    const notes = typeInfo.filter((t) => !t.name?.startsWith("$"));
    return { notes: notes.length ? notes : (this.types.get(uri) ?? []), whole };
  }

  /** Where the name at a position is written, in every file: see uses.js. */
  occurrences(uri, position, newName) {
    const text = this.docs.get(uri) ?? "";
    const { word } = wordAt(text, position.line, position.character);
    if (!word || KEYWORDS.includes(word)) return null;
    return usesOf(this, uri, position, newName);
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
        // Shape.Rect(...): a variant, by its enum's name.
        found = all.find((s) => s.kind === "variant" && s.name === call.name && ownerName(s.owner) === call.qualifier);
      }
      if (!found) {
        const known = this.receiverType(uri, position, call.qualifier);
        const has = known ? memberOf(known) : (s) => s.member;
        found = all.find((s) => s.name === call.name && s.kind === "method" && has(s))
          ?? all.find((s) => s.member && s.name === call.name && s.kind === "method");
      }
    } else if (!call.afterDot && (label = this.lambdaLabel(uri, position, call.name))) {
      // A local hides a function of its name.
    } else if (!call.afterDot) {
      found = all.find((s) => !s.member && s.name === call.name);
      if (found?.kind === "struct") {
        // A struct is made by naming its fields in order.
        const fields = found.detail.split("\n").slice(1).map((f) => f.trim());
        label ??= `${call.name}(${fields.join(", ")})`;
      }
      // Rect(w, h) in a pattern, or where the enum says what a Rect is.
      if (!found && !builtinNames()[call.name]) {
        const variants = all.filter((s) => s.kind === "variant" && s.name === call.name && s.uri === uri);
        found = variants.find((s) => s.line === call.line) ?? variants[0];
      }
    }
    if (found && !["struct", "enum", "interface"].includes(found.kind)) {
      label ??= found.detail;
      doc = found.doc ?? "";
    }
    if (!label && !call.afterDot && builtinNames()[call.name]) [label, doc] = builtinNames()[call.name];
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

  /** How to call a local that holds a function, as in visit(at: i32) -> i32: as its lambda is written, or by its type. */
  lambdaLabel(uri, position, name) {
    const local = this.localsInScope(uri, position).find((b) => b.name === name && b.kind === "local");
    if (!local) return null;
    const [line, col] = local.at[0];
    const written = new RegExp(`^${name} = fn(\\(.*?\\)(?: -> .*?)?)(?: =>.*)?$`).exec((linesOf(this.docs.get(uri))[line - 1] ?? "").slice(col - 1).trimEnd());
    if (written) return `${name}${written[1]}`;
    const type = this.localType(uri, local)?.type;
    return type?.startsWith("fn(") ? `${name}${type.slice(2)}` : null;
  }

  /** The parameters of the call at a position, as [name, name: type]. */
  argumentNames(uri, position) {
    const help = this.signatureHelp(uri, position)?.signatures[0];
    return (help?.parameters ?? []).flatMap(({ label: [from, to] }) => {
      const written = help.label.slice(from, to).replace(/^mut /, "");
      const name = /^(\w+):/.exec(written)?.[1];
      return name ? [[name, written]] : [];
    });
  }

  check(uri) {
    // What it declares, for when a mistake hides some of it.
    if (this.docs.has(uri)) this.index(uri);
    const text = this.docs.get(uri);
    if (text === undefined) return;
    const path = this.files.pathOf(uri);
    const byUri = new Map([[uri, []]]);
    const typeInfo = [];
    // The lines of this file where the compiler gave up on a function.
    const stops = [];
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
      for (const error of thrown.errors ?? [thrown]) {
        this.addDiagnostic(error, uri, path, byUri);
        if (error.span && (error.span.file ?? null) === path) stops.push(error.span.line);
      }
    }
    const mine = typeInfo.filter((t) => (t.file ?? null) === path && !t.name?.startsWith("$"));
    if (mine.length) this.types.set(uri, [...mine, ...this.unreached(uri, mine, stops)]);
    // Files that had an error last time and have none now are cleared.
    for (const old of this.published.get(uri) ?? []) if (!byUri.has(old)) byUri.set(old, []);
    for (const [target, diagnostics] of byUri) this.notify("textDocument/publishDiagnostics", { uri: target, diagnostics });
    this.published.set(uri, [...byUri.keys()].filter((u) => byUri.get(u).length));
  }

  /** What was known, before a mistake, of the rest of each function that has one. */
  unreached(uri, found, stops) {
    if (!stops.length) return [];
    const lines = linesOf(this.docs.get(uri));
    const rest = new Set();
    for (const stop of stops) for (let n = stop; n <= lines.length && (n === stop || !/^[a-z]/.test(lines[n - 1])); n++) rest.add(n);
    const have = new Set(found.map((t) => `${t.line}:${t.col}`));
    return (this.types.get(uri) ?? []).filter((t) => rest.has(t.line) && !have.has(`${t.line}:${t.col}`));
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
        this.keepUp(params.textDocument.uri, change.text);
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
        const [declared] = declarationOf(this, uri, params.position);
        const found = declared?.symbol ? [declared.symbol] : this.lookup(uri, params.position).slice(0, 4);
        if (declared?.binding?.kind === "type") {
          const line = linesOf(text)[declared.line - 1].trim();
          return reply({ contents: { kind: "markdown", value: `\`\`\`indy\n${line}\n\`\`\`\nA type parameter: any type${new RegExp(`\\b${word}: `).test(line) ? " that fits what is written after it" : ""}.` } });
        }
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
          return reply({ contents: { kind: "markdown", value: `\`\`\`indy\n${typed.name}: ${this.typesAt(uri, params.position, typed)}\n\`\`\`${field?.doc ? `\n${field.doc}` : ""}` } });
        }
        const argument = !afterDot && /^\w*\s*:/.test((linesOf(text)[params.position.line] ?? "").slice(wordAt(text, params.position.line, params.position.character).start))
          && this.argumentNames(uri, params.position).find(([name]) => name === word);
        if (argument) return reply({ contents: { kind: "markdown", value: `\`\`\`indy\n${argument[1]}\n\`\`\`` } });
        const builtin = !afterDot && !found.length && ((TYPE_WORDS[word] && [word, TYPE_WORDS[word]]) || builtinNames()[word]);
        if (builtin) return reply({ contents: { kind: "markdown", value: `\`\`\`indy\n${builtin[0]}\n\`\`\`${builtin[1] ? `\n${builtin[1]}` : ""}` } });
        if (!found.length) return reply(null);
        const value = found.map((s) => `\`\`\`indy\n${s.detail}\n\`\`\`${s.doc ? `\n${s.doc}` : ""}`).join("\n\n---\n\n");
        return reply({ contents: { kind: "markdown", value } });
      }
      case "textDocument/definition": {
        const { uri } = params.textDocument;
        const exact = declarationOf(this, uri, params.position);
        // With a mistake in the file, by name.
        const found = exact.length ? exact : this.lookup(uri, params.position).filter((s) => s.uri);
        return reply(found.map((s) => ({
          uri: s.uri,
          range: { start: { line: s.line - 1, character: s.col - 1 }, end: { line: s.line - 1, character: s.col - 1 } },
        })));
      }
      case "textDocument/documentSymbol": {
        const KIND = { function: 12, method: 6, struct: 23, enum: 10, interface: 11, type: 26, const: 14, variable: 13, module: 2, memory: 13 };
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
        const { afterDot, qualifier, start } = wordAt(text, pos.line, pos.character);
        const typed = (linesOf(text)[pos.line] ?? "").slice(0, start);
        const all = [...this.index(uri), ...standardSymbols()];
        const seen = new Set();
        const items = [];
        const push = (label, kind, detail, builtIn = false) => {
          if (seen.has(label)) return;
          seen.add(label);
          items.push({ label, kind, detail, sortText: `${builtIn ? 1 : 0}${label}` });
        };
        const inside = moduleAt(text, pos.line);
        // scratch.: the methods of a named memory.
        const memoryLine = afterDot && qualifier && [...text.matchAll(/^memory(64)?[ \t]+(\w+)[ \t]/gm)].find((m) => m[2] === qualifier);
        const path = typed.match(/([A-Za-z_][\w.]*)(?:\[[^()]*\])?\.$/)?.[1];
        // fn Color.name(self) declares a method: any name will do.
        const declares = /^\s*(?:(?:pub|global|inline) +)*fn +[\w.]+(?:\[[^\]]*\])?\.$/.test(typed);
        const variable = path && this.localsInScope(uri, pos).find((b) => b.name === path.split(".")[0] && b.kind === "local");
        const names = path && !variable && !declares ? namesIn(path, all, inside, typed.endsWith("].")) : null;
        const apart = !afterDot || names || declares || (memoryLine && !variable);
        // The compiler knows best what stands there, where it answers while someone types.
        const quick = !(this.probed.get(uri)?.took > 100);
        const last = () => (qualifier && this.receiverType(uri, pos, qualifier)) || null;
        const seenAs = apart ? null : quick ? this.typeBeforeDot(uri, pos) ?? last() : last() ?? this.typeBeforeDot(uri, pos);
        const known = seenAs && variable && variable.name === path ? this.withMissing(uri, variable, seenAs) : seenAs;
        const bounds = known || (afterDot && qualifier) ? this.boundsOf(uri, pos, qualifier) : null;
        if (memoryLine && !known) {
          const addr = memoryLine[1] ? "i64" : "i32";
          for (const method of namedMemoryMethods(addr === "i64")) push(method, 2, `${qualifier}.${method} (${addr} addresses)`);
        } else if (names) {
          for (const [name, kind, about] of names) push(name, kind, about);
        } else if (bounds) {
          const named = bounds.map((b) => all.find((s) => s.kind === "type" && s.name === b)?.detail.match(/= *(?:\w+\.)*(\w+)/)?.[1] ?? b);
          for (const s of all) if (s.member && named.includes(s.owner)) push(s.name, 2, s.detail.split("\n")[0]);
        } else if (known && (all.some(memberOf(known)) || builtinMembers(known).length)) {
          // Only what a value of that type has.
          const has = memberOf(known);
          for (const [name, about] of builtinMembers(known)) push(name, about.startsWith("fn") ? 2 : 5, about);
          // A name that starts with _ is for the module its struct is in.
          const here = (s) => s.uri === uri && all.some((o) => o.uri === uri && o.kind === "struct" && o.name === (inside ? `${inside}.` : "") + ownerName(s.owner));
          const own = all.filter((s) => has(s) && s.kind !== "variant" && (!s.name.startsWith("_") || here(s)));
          for (const s of [...own, ...givenBy(all, own)]) push(s.name, s.kind === "field" ? 5 : 2, s.detail.split("\n")[0]);
        } else if (afterDot) {
          for (const s of all) {
            if (qualifier && s.name.startsWith(`${qualifier}.`)) push(s.name.slice(qualifier.length + 1), 3, s.detail.split("\n")[0]);
            else if (s.member && !s.name.startsWith("_")) push(s.name, s.kind === "field" ? 5 : s.kind === "variant" ? 20 : 2, s.detail.split("\n")[0]);
          }
        } else {
          // break and continue take the name of a loop.
          const leaves = /\b(break|continue)\s+$/.test(typed);
          for (const b of this.localsInScope(uri, pos)) if ((b.kind === "label") === leaves) push(b.name, b.kind === "type" ? 25 : 6, this.localType(uri, b)?.type);
          // f(size: 3): the names a call's values can be given by.
          if (/[(,]\s*$/.test(typed)) for (const [name, about] of this.argumentNames(uri, pos)) push(name, 5, about);
          for (const k of KEYWORDS) push(k, 14);
          for (const t of TYPES) push(t, 25);
          // A pattern names a variant alone: Circle(r) => ...
          for (const s of all) if (s.kind === "variant" && s.uri === uri) push(s.name, 20, s.detail.split("\n")[0]);
          // In a module, its own names stand without it.
          if (inside) for (const s of all) if (!s.member && s.uri === uri && s.name.startsWith(`${inside}.`)) push(s.name.slice(inside.length + 1), 6, s.detail.split("\n")[0]);
          for (const s of all) if (!s.member && !s.name.includes(".")) push(s.name, s.kind === "function" ? 3 : s.kind === "struct" ? 22 : 6, s.detail.split("\n")[0]);
          // Last, as the program's own names come before them.
          for (const [name, [detail]] of Object.entries(builtinNames())) push(name, 3, detail, true);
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
        if (!/^[A-Za-z_]\w*$/.test(newName) || ["_", "self", "Some", "None", "Ok", "Err"].includes(newName) || KEYWORDS.includes(newName) || TYPES.includes(newName)) {
          return refuse(`'${newName}' is not a name Indy allows`);
        }
        // A half-written item could hold a name that would be missed.
        if (!this.localsOf(uri).complete) return refuse("fix the syntax error in this file first, then rename");
        if (word === "self") return refuse("self is the value a method is called on, and has no other name");
        const { start } = wordAt(text, params.position.line, params.position.character);
        const local = this.localAt(uri, params.position.line + 1, start + 1);
        const called = (s) => s.uri === uri && s.kind === "method" && s.name === word && parameterRanges(s.detail).length === CALLED_BY_LANGUAGE.get(word) + 1;
        if (!local && CALLED_BY_LANGUAGE.has(word) && this.index(uri).some(called)) {
          return refuse(`the language calls '${word}' by its name, for an operator, a loop, or a value's text`);
        }
        const isMethod = (s) => s.uri === uri && s.kind === "method" && s.name === word;
        if (!local && CALLED_BY_LANGUAGE.has(newName) && this.index(uri).some(isMethod)) return refuse(`the language would call a method named '${newName}' by itself`);
        const found = this.occurrences(uri, params.position, newName);
        if (!found?.length) {
          return refuse(`'${word}' is not declared in this file, so it cannot be renamed here`);
        }
        if (found.clash) return refuse(found.clash);
        const library = (at) => this.files.inLibrary?.(at) ?? false;
        if (!library(uri) && found.some((o) => library(o.uri))) return refuse(`'${word}' is in Indy's own library`);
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
        // In a generic function used with several types it has one in each, and
        // none is said.
        const lets = new Map();
        for (const t of this.types.get(params.textDocument.uri) ?? []) {
          if (t.decl !== "let" || t.line - 1 < start.line || t.line - 1 > end.line) continue;
          const at = `${t.line}:${t.col}`;
          lets.set(at, lets.has(at) && lets.get(at)?.type !== t.type ? null : t);
        }
        const hints = [...lets.values()].filter(Boolean)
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
