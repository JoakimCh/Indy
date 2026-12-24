/**
 * Programs written another way: every program in tests/lang is changed in a
 * way that must not matter, and has to print what it printed before.
 *
 *   order    its declarations stand in the opposite order
 *   module   everything but main is in a module
 *   file     everything but main is in another file
 *   inline   every function is an inline fn
 *   lambda   every function's body is in a lambda that it calls
 *   loop     every body is in a loop that runs once
 *   match    every body is in the arm of a match
 *   hidden   it also has functions and types named like every built-in and
 *            every part of the library it does not mention
 *   shaded   every body starts with variables named like that
 *   mut      every let is a mut, but those of a lambda, which may call itself by it
 *   typed    every let says the type that an editor shows after it
 *   broken   every line goes on in the next at each operator and before each .name
 *   listed   a function is called as one of a list of functions
 *   mixed    a lambda in a match in a lambda, in an inline fn, in a module
 *   tuple, option, list, called, generic, branch, struct, method, map, iflet, orelse, chain, caught
 *            every value a line sets, returns or tests goes through a tuple,
 *            an Option, a list, a lambda, a generic function, an if, a generic
 *            struct or its method, a Map, an if let, a let ... else, a Result's map or
 *            catch_panic; a line the compiler refuses that way stays as it was
 *
 *   node scripts/test_rewrites.mjs            each in one of the three builds, and
 *                                             with one of the ways for values
 *   node scripts/test_rewrites.mjs --all      every way, in every build
 *   node scripts/test_rewrites.mjs --only lists --way module --show
 *   node scripts/test_rewrites.mjs --seeds 200 --start 5000
 *                                             the fuzzers' programs instead
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { builtins } from "../src/compiler/index.js";
import { STD_SOURCE } from "../src/compiler/std.js";
import { Program } from "./fuzz_program.mjs";
import { structProgram } from "./fuzz_structs.mjs";

const { values: options } = parseArgs({ options: { all: { type: "boolean" }, only: { type: "string" }, way: { type: "string" }, show: { type: "boolean" }, seeds: { type: "string" }, start: { type: "string", default: "1" } } });
const dir = join(dirname(fileURLToPath(import.meta.url)), "../tests/lang");
const BUILDS = [true, "size", false];

/** The top-level declarations, each with the comments above it. */
function declarations(source) {
  const out = [];
  let above = [];
  for (const line of source.split("\n")) {
    if (/^[^\s#@)\]}]/.test(line)) {
      out.push({ head: line, before: above, body: [] });
      above = [];
    } else if (!out.length || above.length || /^[#@]/.test(line)) above.push(line);
    else out.at(-1).body.push(line);
  }
  return out;
}
const written = (d, head = d.head) => [...d.before, head, ...d.body].join("\n");
const indent = (text, by) => text.replace(/^(?=.*\S)/gm, by);

const NAMED = /^(?:pub )?(?:inline )?(?:fn|struct|enum|interface|type|const|mut|let) ([A-Za-z_]\w*)(?:\[[^\]]*\])?(?!\w|\.|\[)/;

/** main and what else has to stay, the rest made pub, and its names. */
function apart(source) {
  const main = [];
  const rest = [];
  const names = [];
  for (const d of declarations(source)) {
    if (/^(export |test |extern |global |memory|module |import |from |(pub )?fn main\b)/.test(d.head) || /^(const|let|mut)$/.test(d.head)) {
      // An exported function stays; what it uses may not be in reach then.
      if (!/^(fn main\b|test )/.test(d.head)) return null;
      main.push(written(d));
      continue;
    }
    const name = NAMED.exec(d.head)?.[1];
    if (name) names.push(name);
    rest.push(written(d, d.head.startsWith("pub ") ? d.head : `pub ${d.head}`));
  }
  return names.length ? { main: main.join("\n"), rest: rest.join("\n"), names: [...new Set(names)] } : null;
}

/** Every function's indented body, changed by wrap(body, indentation, result). */
function eachBody(source, wrap) {
  const lines = source.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const head = /^(\s*)(?:pub |export |inline )*fn [\w.[\], :+]+?\(.*?\)(?: -> (?!.* -> )(.+))?$/.exec(lines[i]);
    const by = head && `${head[1]}  `;
    if (!head || / => |\bmut \w+\s*[:,)]|\) -> .*\) -> /.test(lines[i]) || !lines[i + 1]?.startsWith(by)) continue;
    const body = [];
    while (i + 1 < lines.length && (lines[i + 1].startsWith(by) || !lines[i + 1].trim())) body.push(lines[++i]);
    const result = head[2]?.replace(/\s+#.*/, "");
    // f: fn(i32) -> i32) ends the parameters: the function itself gives nothing.
    const own = result && result.split(")").length <= result.split("(").length;
    out.push(wrap(body.join("\n"), by, own ? result : undefined));
  }
  return out.join("\n");
}

const allowed = (text) => {
  try {
    compile(`${text}\nfn main()\n  print(1)\n`, { optimize: false });
    return true;
  } catch {
    return false;
  }
};
// A name of an instruction (v128_load, i32x4_add) is refused.
const libraryFunctions = [...new Set([...builtins().map(([name]) => name), ...[...STD_SOURCE.matchAll(/^(?:pub )?fn ([a-z]\w*)[([]/gm)].map((m) => m[1])])]
  .map((name) => [name, `fn ${name}(x: i32) -> i32 => x - 77\n`]).filter(([, text]) => allowed(text));
const libraryTypes = [...STD_SOURCE.matchAll(/^pub (?:struct|enum|interface) ([A-Z]\w*)/gm)].map((m) => [m[1], `struct ${m[1]}\n  hidden: bool\n`]);

/** The text with a new line after each operator and before each .name, outside strings and comments. */
function broken(source) {
  if (source.includes('"""')) return null;
  const lines = source.split("\n").map((line) => {
    if (/^\s*(import|from|module|memory)\b/.test(line)) return line;
    const deeper = `\n${line.match(/^ */)[0]}      `;
    // Where a string is, or a \\{ } in one: its text stays as it is.
    const inside = [];
    let out = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      const quoted = inside.at(-1) === '"';
      if (quoted) {
        if (c === "\\") {
          out += c + line[++i];
          if (line[i] === "{") inside.push("{");
          continue;
        }
        if (c === '"') inside.pop();
      } else if (c === '"' || c === "{") inside.push(c);
      else if (c === "}") inside.pop();
      else if (c === "#") return out + line.slice(i);
      else if (c === "'") {
        const end = line.indexOf("'", i + (line[i + 1] === "\\" ? 3 : 2));
        out += line.slice(i, end + 1);
        i = end;
        continue;
      } else if (!inside.length) {
        const op = line.slice(i).match(/^ (and|or|\?\?=?|[-+*/%]=?|\*\*|==|!=|<=?|>=?|&|\||\^|<<|>>>?|=) /);
        if (op && /\S/.test(out)) {
          out += ` ${op[1]}${deeper}`;
          i += op[0].length - 1;
          continue;
        }
        if (c === "." && /[\w)\]]$/.test(out) && /^\.[a-zA-Z_]/.test(line.slice(i))) out += deeper;
      }
      out += c;
    }
    return out;
  });
  return { source: lines.join("\n") };
}

const WAYS = {
  broken,
  // What starts a variable is worked out from the top down, so those stay.
  order(source) {
    const all = declarations(source);
    const fixed = all.filter((d) => /^(import|from|memory|module|global|pub (mut|let)|mut|let)\b/.test(d.head));
    return { source: [...fixed, ...all.filter((d) => !fixed.includes(d)).reverse()].map((d) => written(d)).join("\n") };
  },
  module(source) {
    const parts = apart(source);
    if (!parts) return null;
    const { main, rest, names } = parts;
    const outside = main.replace(new RegExp(`(?<![\\w"]|(?<!\\.)\\.)(${names.join("|")})\\b(?!\\s*:)`, "g"), "wrapped.$1");
    return { source: `module wrapped\n${indent(rest, "  ")}\n${outside}\n` };
  },
  file(source) {
    const parts = apart(source);
    return parts && { source: `from other import ${parts.names.join(", ")}\n${parts.main}\n`, other: `${parts.rest}\n` };
  },
  inline: (source) => ({ source: source.replace(/^((?:  )?(?:pub )?)(?=fn (?!main\b)(?!.*\bself\b))/gm, "$1inline ") }),
  lambda: (source) => ({ source: eachBody(source, (body, by, result) => `${by}let run_it = fn()${result ? ` -> ${result}` : ""}\n${indent(body, "  ")}\n${by}run_it()`) }),
  loop: (source) => ({ source: eachBody(source, (body, by, result) => (result ? body : `${by}for once in 0..1\n${indent(body, "  ")}`)) }),
  match: (source) => ({ source: eachBody(source, (body, by) => `${by}match (1, "a")\n${by}  (1, "a")\n${indent(body, "    ")}\n${by}  _\n${by}    panic("another arm")`) }),
  hidden(source) {
    const added = [...libraryFunctions, ...libraryTypes].filter(([name]) => !new RegExp(`\\b${name}\\b`).test(source));
    return { source: `${source}\n${added.map(([, text]) => text).join("\n")}` };
  },
  shaded(source) {
    const names = [...libraryFunctions, ["panic"], ...libraryTypes].map(([name]) => name).filter((name) => !new RegExp(`\\b${name}\\b`).test(source));
    const lets = (by) => names.map((name) => `${by}let ${name} = "shade"\n`).join("");
    return { source: eachBody(source, (body) => `${lets(/^\s*/.exec(body)[0])}${body}`) };
  },
  mut: (source) => ({ source: source.replace(/^( +)let (?=[a-z_(])(?!\w+(?:: .*)? = fn\()/gm, "$1mut ").replace(/( and)\n( +)mut /g, "$1\n$2let ") }),
  // The types an editor shows after the names of a let, written there.
  typed(source) {
    const typeInfo = [];
    try {
      compile(source, { optimize: false, typeInfo });
    } catch {
      return null;
    }
    const lines = source.split("\n");
    const at = new Map(typeInfo.filter((t) => t.decl === "let" && t.type).map((t) => [`${t.line}:${t.col}`, t]));
    // In a generic function it has a type for each it is used with.
    for (const t of typeInfo) if (t.decl === "let" && at.get(`${t.line}:${t.col}`)?.type !== t.type) at.delete(`${t.line}:${t.col}`);
    for (const t of [...at.values()].sort((a, b) => b.col - a.col)) {
      const line = lines[t.line - 1];
      const end = t.col - 1 + t.name.length;
      if (line?.slice(t.col - 1, end) === t.name && /^\s+(let|mut) $/.test(line.slice(0, t.col - 1)) && line.slice(end).startsWith(" = ") && !(/ else /.test(line) && !/ if /.test(line))) lines[t.line - 1] = `${line.slice(0, end)}: ${t.type}${line.slice(end)}`;
    }
    return { source: lines.join("\n") };
  },
  // Not where its name is that of a variable too, or it is no plain function.
  listed(source) {
    const plain = [...source.matchAll(/^(?:pub )?fn (\w+)\((?!.*\b(?:mut|inline)\b)(?!.*=.*\)(?: ->|$))/gm)].map((m) => m[1])
      .filter((name) => !new RegExp(`\\b(let|mut|for|import) ${name}\\b|\\b${name}\\s*[:,)]`).test(source));
    if (!plain.length) return null;
    const call = new RegExp(`(?<![\\w.]|fn )(${plain.join("|")})\\((?!\\w+: )`, "g");
    const lines = source.split("\n").map((line) => (/^\s/.test(line) && !/^\s*(fn|#)|"/.test(line) ? line.replace(call, "[$1][0](") : line));
    return { source: lines.join("\n") };
  },
  mixed(source) {
    for (const way of ["lambda", "match", "lambda", "inline"]) ({ source } = WAYS[way](source));
    return WAYS.module(source) ?? { source };
  },
};

const THROUGH = {
  tuple: (e) => `(0, ${e}).1`,
  option: (e) => `Some(${e}).unwrap()`,
  list: (e) => `[${e}].to_list()[0]`,
  called: (e) => `(fn() => ${e})()`,
  generic: (e) => `same_value(${e})`,
  branch: (e) => `(if same_value(1) == 1 then ${e} else panic("another branch"))`,
  struct: (e) => `HeldValue(${e}).held`,
  method: (e) => `HeldValue(${e}).get_held()`,
  map: (e) => `[(1, ${e})].to_map()[1]`,
  orelse: (e) => `Some(${e}) else panic("another branch")`,
  iflet: (e) => `(if let got_it = Some(${e}) then got_it else panic("another branch"))`,
  chain: (e) => `Ok[i32, string](1).map(fn(one_v) => ${e}).unwrap()`,
  caught: (e) => `rethrown(catch_panic(fn() => ${e}))`,
};
const HELPERS = `
fn same_value[T](x: T) -> T => x

struct HeldValue[T]
  held: T

fn HeldValue[T].get_held(self) -> T => self.held

fn rethrown[T](r: Result[T, string]) -> T
  match r
    Ok(x) => x
    Err(why) => panic(why)
`;

/** source with the values of its lines sent through something, but for the lines that are refused so. */
function through(source, way) {
  const lines = source.split("\n");
  const changed = new Map();
  for (const [i, line] of lines.entries()) {
    const found = /^(\s+(?:(?:let|mut) \w+ =|return|\w+ [-+*]?=|if|elif|while)) (?!let )([^#"]+|[^#"]*"[^"\\]*"[^#"]*)$/.exec(line);
    const next = lines.slice(i + 1).find((l) => l.trim()) ?? "";
    const deeper = /^\s*/.exec(next)[0].length > /^\s*/.exec(line)[0].length;
    if (!found || (deeper && !/^\s+(if|elif|while)/.test(line)) || / (then|and let) /.test(line)) continue;
    let depth = 0;
    for (const c of found[2]) depth += "([{".includes(c) ? 1 : ")]}".includes(c) ? -1 : 0;
    // A return in a lambda is the lambda's, and what is caught is no tail call.
    if (/^(called|caught|chain|map)$/.test(way) && (/\breturn\b/.test(found[2]) || /return$/.test(found[1]))) continue;
    if (depth === 0 && !/, \w+ = /.test(found[2])) changed.set(i, `${found[1]} ${THROUGH[way](found[2].trimEnd())}`);
  }
  for (;;) {
    const text = lines.map((line, i) => changed.get(i) ?? line).join("\n") + HELPERS;
    try {
      compile(text, { optimize: false });
      return { source: text };
    } catch (error) {
      const at = error.span ? error.span.line - 1 : 0;
      const back = changed.has(at) ? at : [...changed.keys()].filter((i) => i < at).at(-1) ?? [...changed.keys()][0];
      if (back === undefined) return null;
      changed.delete(back);
    }
  }
}
const throughs = Object.keys(THROUGH);
for (const way of throughs) WAYS[way] = (source) => through(source, way);
// A way that is refused everywhere would test nothing.
for (const way of throughs) {
  if (!through("fn main()\n  let x = 5\n  print(x)\n", way)?.source.includes(THROUGH[way]("5"))) throw new Error(`the way '${way}' is refused in the plainest program`);
}

// What these ways cannot say, with the compiler right to refuse.
const REFUSED = {
  // An interface's own type, and a type that hides one of the library's.
  typed: /its value is (?:Self|T)\b|takes no type arguments/,
  mixed: /is an inline fn|cannot be used as a value|private to module|is generic; give its types|undefined variable|nothing here says what it is|this function gives|expected => and a value|expected the end of the line after for|is not a Result|carries values: write/,
  module: /cannot be used as a value|is private to module|is not a Result|is generic; give its types|undefined variable|expected the end of the line after for|carries values: write/,
  file: /is private to module|undefined variable|is private|carries values: write/,
  inline: /is an inline fn/,
  lambda: /nothing here says what it is|this function gives|expected => and a value/,
};

async function outcome({ source, other }, optimize) {
  const lines = [];
  try {
    const readFile = (path) => {
      if (path.endsWith("other.indy")) return other;
      throw new Error(`no file ${path}`);
    };
    const made = compile(source, { optimize, file: "/program.indy", readFile });
    runMain(await instantiateIndy(made.bytes, (line) => lines.push(line), made.neededEnv));
  } catch (error) {
    if (error.span || error.errors) return { refused: error.message };
    lines.push(`stopped: ${error.message}`);
  }
  return { text: lines.join("\n") };
}

let checked = 0;
let refused = 0;
let failed = 0;
const files = options.seeds
  ? Array.from({ length: Number(options.seeds) }, (_, i) => `seed ${Number(options.start) + i}`)
  : readdirSync(dir).filter((f) => f.endsWith(".indy") && (!options.only || f.includes(options.only)));
const sourceOf = (file) => {
  if (!options.seeds) return readFileSync(join(dir, file), "utf8");
  const seed = Number(file.split(" ")[1]);
  return seed % 2 ? new Program(seed).build().indy : structProgram(seed);
};
for (const [i, file] of files.entries()) {
  const source = sourceOf(file);
  if (/"""|^import |^from /m.test(source)) continue;
  const ways = Object.keys(WAYS).filter((way) => (options.way ? way === options.way : options.all || !THROUGH[way] || way === throughs[i % throughs.length]));
  const asWritten = new Map();
  for (const [j, way] of ways.entries()) {
    const changed = WAYS[way](source);
    if (!changed || changed.source === source) continue;
    if (options.show) console.log(changed.other ? `# other.indy\n${changed.other}\n# program.indy\n${changed.source}` : changed.source);
    for (const optimize of options.all || options.way ? BUILDS : [BUILDS[(i + j) % 3]]) {
      if (!asWritten.has(optimize)) asWritten.set(optimize, await outcome({ source }, optimize));
      const before = asWritten.get(optimize);
      if (before.refused) break;
      const after = await outcome(changed, optimize);
      checked++;
      if (after.refused && REFUSED[way]?.test(after.refused)) refused++;
      // Its variables make each call take more of the stack.
      else if (way === "shaded" && after.text?.includes("Maximum call stack")) refused++;
      else if (after.text !== before.text) {
        failed++;
        const lines = (after.text ?? "").split("\n");
        const at = lines.findIndex((line, k) => line !== before.text.split("\n")[k]);
        console.error(`FAIL ${file}, ${way}, optimize: ${optimize}: ${after.refused ?? `printed ${lines[at]}, not ${before.text.split("\n")[at]}`}`);
      }
    }
  }
}
console.log(failed ? `${failed} of ${checked} failed` : `${checked} programs written another way print the same (${refused} cannot be written so)`);
process.exit(failed ? 1 : 0);
