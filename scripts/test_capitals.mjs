/**
 * A capital changes nothing. TABLE[i] is read as a type is, a new array of
 * TABLE, until TABLE is known to be a variable, so a part of the compiler that
 * looks at the syntax alone misses it. This gives the variables of every test
 * program a capital, and then its functions, and expects the same code. It
 * also does so with a second name, type QPoint = Point, for each type.
 */
import { readFileSync, readdirSync } from "node:fs";
import { compile } from "../src/indy.js";

const DIR = new URL("../tests/lang/", import.meta.url);
const NOT_NAMES = new Set(["self", "is"]);

/** Calls name(text) for each name in the code of src, also inside \{ } in a text, and puts what it gives in its place. */
function mapNames(src, name) {
  let out = "";
  let i = 0;
  const code = (nested) => {
    for (let depth = 0; i < src.length; ) {
      const c = src[i];
      if (c === "#") {
        while (i < src.length && src[i] !== "\n") out += src[i++];
      } else if (c === '"' || c === "'") text(c);
      else if (/\w/.test(c)) {
        const word = /^\w+/.exec(src.slice(i, i + 200))[0];
        const before = src[i - 1];
        i += word.length;
        const label = /^: *\S/.test(src.slice(i, i + 5)) && /[(,] *$/.test(out.slice(-3));
        out += before === "." && src[i - word.length - 2] !== "." ? word : name(word, label);
      } else {
        if (c === "{") depth++;
        if (c === "}" && depth-- === 0 && nested) return;
        out += c;
        i++;
      }
    }
  };
  const text = (quote) => {
    const mark = quote === '"' && src.startsWith('"""', i) ? '"""' : quote;
    out += mark;
    i += mark.length;
    while (i < src.length && !src.startsWith(mark, i)) {
      if (src.startsWith("\\{", i)) {
        out += "\\{";
        i += 2;
        code(true);
      } else if (src[i] === "\\") {
        out += src.slice(i, i + 2);
        i += 2;
      } else out += src[i++];
    }
    out += mark;
    i += mark.length;
  };
  code(false);
  return out;
}

/** The code without the names in it: only those may differ. */
const bare = (wat) => wat.replace(/\$[^\s()]*/g, "$");

/** The names of variables in src, and those of functions that nothing else there is called. */
const variables = (src) => {
  const names = new Set([...src.matchAll(/^ +(?:let|mut) ([a-z]\w*)\b(?! *,? *\w+\()/gm)].map((m) => m[1]));
  // A name that is also a function, a field or a parameter stays as it is.
  for (const m of src.matchAll(/\bfn (\w+)|[(,] *(?:mut )?(\w+):|^  (\w+(?:, \w+)*):|^(?:let|mut|memory\w*) (\w+)/gm)) for (const n of (m[1] ?? m[2] ?? m[3] ?? m[4]).split(", ")) names.delete(n);
  return names;
};
const functions = (src) => {
  const names = new Set([...src.matchAll(/^(?:pub )?(?:inline )?fn ([a-z]\w*)[[(]/gm)].map((m) => m[1]));
  names.delete("main");
  for (const n of names) if (new RegExp(`\\.${n}\\b|\\b${n}(?:, \\w+)*:|(?:let|mut|for|by) \\(?(?:\\w+, )*${n}\\b|(?<!fn )\\b${n}\\[[A-Za-z]`).test(src)) names.delete(n);
  return names;
};
/** Those of its structs and enums. */
const types = (src) => new Set([...src.matchAll(/^(?:pub )?(?:struct|enum) ([A-Z]\w*)$/gm)].map((m) => m[1]).filter((n) => !new RegExp(`\\.${n}\\b`).test(src)));
/** The types declared as they were, with their new names as other names of them. */
const aliased = (src, names) => [...names].reduce((s, n) => s.replace(new RegExp(`^((?:pub )?(?:struct|enum) )Q${n}$`, "m"), `$1${n}`) + `\ntype Q${n} = ${n}\n`, src);

let compared = 0;
const wrong = [];
for (const file of readdirSync(DIR).filter((f) => f.endsWith(".indy"))) for (const kind of [variables, functions, types]) {
  const src = readFileSync(new URL(file, DIR), "utf8");
  if (/^from |^import .*"\.|^module /m.test(src)) continue;
  const names = kind(src);
  for (const n of NOT_NAMES) names.delete(n);
  // In a pattern a capital means a const or a variant, so such a name keeps its small letter.
  let seen;
  for (let tries = 0; names.size && tries < 12; tries++) {
    const renamed = mapNames(src, (word, label) => (names.has(word) && !label ? `Q${word}` : word));
    const changed = kind === types ? aliased(renamed, names) : renamed;
    seen = null;
    for (const optimize of [false, true]) {
      let want;
      try {
        want = compile(src, { optimize }).wat;
      } catch {
        break;
      }
      try {
        const got = compile(changed, { optimize }).wat;
        compared++;
        if (bare(got) !== bare(want)) seen = "makes other code";
      } catch (e) {
        seen = e.message.split("\n")[0];
      }
      if (seen) break;
    }
    const pattern = /(?:there is no const|has no variant) 'Q(\w+)'/.exec(seen ?? "");
    if (!pattern) break;
    names.delete(pattern[1]);
  }
  if (seen && names.size) wrong.push(`${file}: with a capital on ${[...names].join(", ")}: ${seen}`);
}
for (const w of wrong) console.error(w);
if (wrong.length) process.exit(1);
console.log(`a capital changes nothing in ${compared} builds`);
