#!/usr/bin/env node
/**
 * Random functions full of tests for null: in chains of and, or and not, in
 * if, elif, while, match guards and if expressions, and in ifs that leave.
 * Where a test says that a value is there the program uses it as one, and
 * elsewhere as the T? it is, with assignments between that end what a test
 * said. The same function runs in JavaScript, and every build must print what
 * it does. Every other program also uses values that may well be missing: the
 * compiler must refuse it, or be right that they are there. A copy of a value
 * known to be there is a T or a T?, by what the code after it gives the copy.
 *
 *   node scripts/test_null_fuzz.mjs [--seeds 1000] [--start 1]   (prints the program when --seeds is 1)
 */
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain } from "../src/indy.js";

const { values } = parseArgs({ options: { seeds: { type: "string" }, start: { type: "string" } } });

/** A program: { indy, js }, the second a function body that returns the lines printed. */
function nullProgram(seed) {
  let state = (seed * 2654435761) >>> 0;
  const below = (n) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % n;
  };
  const pick = (xs) => xs[below(xs.length)];
  const indy = [];
  const js = [];
  const line = (depth, i, j) => {
    if (i !== null) indy.push("  ".repeat(depth) + i);
    if (j !== null) js.push(j);
  };
  // The variables that may be null, those that can change, and the i32s.
  const MAYBE = { a: "int", b: "int", c: "int", s: "text", t: "text", n: "node", m: "node", g: "function", xs: "list" };
  const CHANGES = ["c", "t", "m"];
  let ints = ["j", "k"];
  let names = 0;
  let loops = 0;
  const daring = seed % 2 === 1;
  const both = (x) => ({ i: x, j: x });

  // known holds the names that are surely there.
  function int(known, d) {
    const c = below(d > 0 ? 11 : 6);
    const name = pick(Object.keys(MAYBE));
    const type = MAYBE[name];
    if (c < 4) {
      const uses = { text: { i: `${name}.len`, j: `${name}.length` }, node: both(`${name}.value`), list: { i: `${name}[0]`, j: `${name}[0]` } };
      if (type === "function") {
        const e = int(known, 0);
        uses.function = { i: `${name}(${e.i})`, j: `${name}(${e.j})` };
      }
      if (daring && below(12) === 0) return type === "int" ? { i: `(${name} + 0)`, j: `there(${name})` } : uses[type];
      if (known.has(name) && below(5)) return type === "int" ? both(name) : uses[type];
      if (type === "int") {
        const e = int(known, 0);
        return { i: `(${name} ?? ${e.i})`, j: `(${name} ?? ${e.j})` };
      }
      if (type === "text") return { i: `(${name} ?? "none").len`, j: `(${name} ?? "none").length` };
    }
    if (c < 5) return both(pick(ints));
    if (c < 6) return both(String(below(6)));
    if (c < 8) {
      const op = pick(["+", "-", "*"]);
      const [x, y] = [int(known, d - 1), int(known, d - 1)];
      return { i: `(${x.i} ${op} ${y.i})`, j: op === "*" ? `Math.imul(${x.j}, ${y.j})` : `((${x.j} ${op} ${y.j}) | 0)` };
    }
    if (c < 9) {
      const e = int(known, d - 1);
      return { i: `say(${e.i})`, j: `say(${e.j})` };
    }
    const q = test(known, 2);
    const x = int(new Set([...known, ...q.yes]), d - 1);
    const y = int(new Set([...known, ...q.no]), d - 1);
    return { i: `(if ${q.i} then ${x.i} else ${y.i})`, j: `(${q.j} ? ${x.j} : ${y.j})` };
  }

  // A condition; yes and no are the names it says are there when it holds
  // and when it does not.
  function test(known, d) {
    const c = below(d > 0 ? 10 : 6);
    if (c < 4) {
      const name = pick(Object.keys(MAYBE));
      const there = { i: pick([`${name} != null`, `${name} != null`, `null != ${name}`, `${name}.is_some()`, `not (${name} == null)`]), j: `${name} !== null`, yes: [name], no: [] };
      const gone = { i: pick([`${name} == null`, `${name} == null`, `${name}.is_none()`, `not (${name} != null)`]), j: `${name} === null`, yes: [], no: [name] };
      return below(3) ? there : gone;
    }
    if (c < 6) {
      const op = pick(["<", ">", "==", "!="]);
      const [x, y] = [int(known, 1), int(known, 1)];
      return { i: `${x.i} ${op} ${y.i}`, j: `${x.j} ${{ "==": "===", "!=": "!==" }[op] ?? op} ${y.j}`, yes: [], no: [] };
    }
    if (c < 7) {
      const e = test(known, d - 1);
      return { i: `not (${e.i})`, j: `!(${e.j})`, yes: e.no, no: e.yes };
    }
    // Each test of a chain sees what those before it say.
    const op = pick(["and", "and", "or"]);
    const side = op === "and" ? "yes" : "no";
    const said = new Set();
    const parts = Array.from({ length: 2 + below(3) }, () => {
      const p = test(new Set([...known, ...said]), d - 1);
      for (const name of p[side]) said.add(name);
      return p;
    });
    const out = { i: parts.map((p) => `(${p.i})`).join(` ${op} `), j: parts.map((p) => `(${p.j})`).join(op === "and" ? " && " : " || "), yes: [], no: [] };
    out[side] = [...said];
    return out;
  }

  // Puts statements out and gives the names that are there after them, or
  // null when they never go on.
  function block(known, depth, count, inLoop) {
    const before = ints;
    let now = known;
    for (let n = 0; n < count && now; n++) now = statement(now, depth, inLoop);
    ints = before;
    return now;
  }

  // What holds after branches that may have changed something.
  const after = (known, ...ends) => {
    const open = ends.filter((e) => e);
    return open.length ? new Set([...known].filter((name) => open.every((e) => e.has(name)))) : null;
  };

  // mut q = a, with a known to be there, and a loop that gives q new values:
  // some that may be missing, or none, and then q is used as the i32 it is.
  // Now and then a second copy trades values with the first.
  function copy(from, known, depth) {
    const q = `q${names++}`;
    const missing = below(3) > 0;
    const loop = pick(["i", "each", "both", "while"]);
    line(depth, `mut ${q} = ${from}`, `let ${q} = ${from};`);
    const r = below(3) === 0 && `r${names}`;
    if (r) line(depth, `mut ${r} = ${from}`, `let ${r} = ${from};`);
    const before = ints;
    const still = new Set([...known].filter((x) => !CHANGES.includes(x)));
    const [n, at] = [`n${names}`, `at${names++}`];
    if (loop === "while") {
      line(depth, `mut ${n} = 0`, `let ${n} = 0;`);
      line(depth, `while ${n} < 3`, `while (${n} < 3) {`);
      line(depth + 1, `${n} += 1`, `${n}++;`);
    } else if (loop === "i") line(depth, `for ${n} in 0..3`, `for (let ${n} = 0; ${n} < 3; ${n}++) {`);
    else if (loop === "each") line(depth, `for ${n} in [4, 0, 2].to_list()`, `for (const ${n} of [4, 0, 2]) {`);
    else line(depth, `for ${at}, ${n} in [3, 1]`, `for (const [${at}, ${n}] of [3, 1].entries()) {`);
    ints = loop === "both" ? [n, at, n, at] : [n, n, ...ints];
    if (below(2)) {
      const v = `v${names++}`;
      const e = int(still, 1);
      line(depth + 1, `let ${v} = ${e.i}`, `const ${v} = ${e.j};`);
      ints = [v, ...ints];
    }
    if (r) {
      const e = int(still, 1);
      const gives = missing && below(2) ? both(`part(${n})`) : pick([both(q), { i: `(${q} * 2 + ${e.i})`, j: `((Math.imul(${q}, 2) + ${e.j}) | 0)` }, e]);
      if (missing && gives.i.includes("*")) gives.i = gives.j = q;
      if (below(2)) line(depth + 1, `(${q}, ${r}) = (${r}, ${gives.i})`, `[${q}, ${r}] = [${r}, ${gives.j}];`);
      else {
        line(depth + 1, `let old${q} = ${gives.i}`, `const old${q} = ${gives.j};`);
        line(depth + 1, `${q} = ${r}`, `${q} = ${r};`);
        line(depth + 1, `${r} = old${q}`, `${r} = old${q};`);
      }
    }
    for (let k = 0; k < 1 + below(2); k++) {
      const e = int(still, 1);
      const way = missing ? below(6) : 6 + below(3);
      const w = `w${names++}`;
      if (way === 0) line(depth + 1, `${q} = part(${e.i})`, `${q} = part(${e.j});`);
      else if (way === 1) {
        line(depth + 1, `let ${w} = part(${e.i})`, `const ${w} = part(${e.j});`);
        line(depth + 1, `${q} = ${w}`, `${q} = ${w};`);
      } else if (way === 2) {
        line(depth + 1, `let (${w}, z${w}) = pair(${e.i})`, `const [${w}, z${w}] = pair(${e.j});`);
        line(depth + 1, `${q} = z${w}`, `${q} = z${w};`);
        ints = [w, ...ints];
      } else if (way === 3) {
        line(depth + 1, `mut ${w} = 0`, `let ${w} = 0;`);
        line(depth + 1, `(${w}, ${q}) = pair(${e.i})`, `[${w}, ${q}] = pair(${e.j});`);
        ints = [w, ...ints];
      } else if (way === 4) line(depth + 1, `${q} = if ${e.i} > 2 then null else part(${n})`, `${q} = ${e.j} > 2 ? null : part(${n});`);
      else if (way === 5) {
        line(depth + 1, `if ${e.i} > 2`, `if (${e.j} > 2) {`);
        line(depth + 2, `${q} = null`, `${q} = null; }`);
      } else if (way === 6) line(depth + 1, `${q} += ${e.i}`, `${q} = (${q} + ${e.j}) | 0;`);
      else if (way === 7) line(depth + 1, `${q} = ${q} * 2 - ${e.i}`, `${q} = (Math.imul(${q}, 2) - ${e.j}) | 0;`);
      else line(depth + 1, `${q} = ${e.i}`, `${q} = ${e.j};`);
    }
    line(depth, null, "}");
    if (r) line(depth, `print(shown(${r}))`, `print(shown(${r}));`);
    if (missing || below(2)) line(depth, `print(shown(${q}))`, `print(shown(${q}));`);
    else line(depth, `print(${q} + 1)`, `print((${q} + 1) | 0);`);
    ints = before;
    return known;
  }

  function statement(known, depth, inLoop) {
    const c = below(depth < 4 ? 14 : 6);
    if (c < 2) {
      const e = int(known, 2);
      line(depth, `print(${e.i})`, `print(${e.j});`);
      return known;
    }
    const sure = ["a", "b", "c"].filter((x) => known.has(x));
    if (c < 3 && sure.length && below(2)) return copy(pick(sure), known, depth);
    if (c < 3) {
      const name = `v${names++}`;
      const e = int(known, 2);
      line(depth, `let ${name} = ${e.i}`, `const ${name} = ${e.j};`);
      ints = [...ints, name];
      return known;
    }
    if (c < 6) {
      const name = pick(CHANGES);
      if (known.has("c") && below(4) === 0) {
        const e = int(known, 1);
        line(depth, `c += ${e.i}`, `c = (c + ${e.j}) | 0;`);
        return known;
      }
      const e = int(known, 1);
      const value = below(3) === 0 ? both("null") : { int: () => e, text: () => ({ i: `str(${e.i})`, j: `String(${e.j})` }), node: () => (known.has("m") ? both("m.next") : known.has("n") ? both("n.next") : { i: `N(${e.i}, m)`, j: `node(${e.j}, m)` }) }[MAYBE[name]]();
      if (below(3) === 0) {
        line(depth, `${name} ??= ${value.i}`, `${name} ??= ${value.j};`);
        return /^null$|next$/.test(value.i) ? known : new Set([...known, name]);
      }
      line(depth, `${name} = ${value.i}`, `${name} = ${value.j};`);
      return new Set([...known].filter((x) => x !== name));
    }
    if (c < 7) {
      const name = pick(CHANGES);
      if (below(3) === 0) {
        // A failing assert would end the program, so it asks for no more than is so.
        const e = int(new Set([...known, name]), 1);
        line(depth, `if ${name} != null`, `if (${name} !== null) {`);
        line(depth + 1, `assert(${name} != null and k >= 0, "gone")`, "");
        line(depth + 1, `print(${e.i})`, `print(${e.j}); }`);
        return known;
      }
      // A default: a test, and a value of its own where there is none.
      const still = [...known].filter((x) => !CHANGES.includes(x));
      const e = int(new Set(still), 1);
      const value = { int: e, text: { i: `str(${e.i})`, j: `String(${e.j})` }, node: { i: `N(${e.i}, null)`, j: `node(${e.j}, null)` } }[MAYBE[name]];
      line(depth, `if ${pick([`${name} == null`, `not (${name} != null)`, `${name}.is_none()`])}`, `if (${name} === null) {`);
      if (below(2)) block(new Set([...known].filter((x) => x !== name)), depth + 1, 1, false);
      line(depth + 1, `if ${name} == null`, `if (${name} === null) {`);
      line(depth + 2, `${name} = ${value.i}`, `${name} = ${value.j};`);
      const now = new Set([...still, name]);
      const f = int(now, 1);
      line(depth + 1, `print(${f.i})`, `} print(${f.j}); }`);
      return now;
    }
    if (c < 9) {
      const q = test(known, 2);
      line(depth, `if ${q.i}`, `if (${q.j}) {`);
      const yes = block(new Set([...known, ...q.yes]), depth + 1, 1 + below(3), inLoop);
      let no = new Set([...known, ...q.no]);
      if (below(3) === 0) {
        const r = test(no, 1);
        line(depth, `elif ${r.i}`, `} else if (${r.j}) {`);
        const second = block(new Set([...no, ...r.yes]), depth + 1, 1 + below(2), inLoop);
        line(depth, "else", "} else {");
        no = after(no, second, block(new Set([...no, ...r.no]), depth + 1, 1 + below(2), inLoop));
      } else if (below(2)) {
        line(depth, "else", "} else {");
        no = block(no, depth + 1, 1 + below(3), inLoop);
      }
      line(depth, null, "}");
      return after(known, yes, no);
    }
    if (c < 11) {
      // An if that leaves.
      const q = test(known, 2);
      const e = int(new Set([...known, ...q.yes]), 1);
      const [i, j] = inLoop && below(3) ? pick([["break", "break;"], ["continue", "continue;"]]) : [`return ${e.i}`, `return ${e.j};`];
      line(depth, `if ${q.i}`, `if (${q.j}) {`);
      line(depth + 1, i, `${j} }`);
      return new Set([...known, ...q.no]);
    }
    if (c < 12) {
      if (loops > 2) {
        line(depth, "print(0)", "print(0);");
        return known;
      }
      // Any turn of a loop may come after one that changed something.
      const left = `left${loops++}`;
      const still = new Set([...known].filter((x) => !CHANGES.includes(x)));
      line(depth, `mut ${left} = 4`, `let ${left} = 4;`);
      const q = test(still, 1);
      const counted = below(2);
      line(depth, counted ? `while ${left} > 0 and (${q.i})` : `while (${q.i}) and ${left} > 0`, counted ? `while (${left} > 0 && (${q.j})) {` : `while ((${q.j}) && ${left} > 0) {`);
      line(depth + 1, `${left} -= 1`, `${left}--;`);
      block(new Set([...still, ...q.yes]), depth + 1, 1 + below(3), true);
      line(depth, null, "}");
      return still;
    }
    const on = int(known, 1);
    const subject = `on${names++}`;
    line(depth, `match ${on.i}`, `const ${subject} = ${on.j};`);
    const ends = [];
    for (let n = 0; n < 1 + below(3); n++) {
      const pattern = pick([0, 1, 2, "_"]);
      const q = test(known, 2);
      line(depth + 1, `${pattern} if ${q.i}`, `${n ? "} else " : ""}if (${pattern === "_" ? "true" : `${subject} === ${pattern}`} && (${q.j})) {`);
      ends.push(block(new Set([...known, ...q.yes]), depth + 2, 1 + below(2), inLoop));
    }
    line(depth + 1, "_", "} else {");
    ends.push(block(known, depth + 2, 1, inLoop));
    line(depth, null, "}");
    return after(known, ...ends);
  }

  for (const text of [
    "struct N", "  value: i32", "  next: N?", "",
    "fn say(n: i32) -> i32", "  print(n)", "  n", "",
    "fn part(n: i32) -> i32? => if n % 2 == 0 then Some(n + 7) else null", "",
    "fn pair(n: i32) -> (i32, i32?) => (n, part(n))", "",
    "fn shown(n: i32?) -> i32 => n ?? -9", "",
    "fn f(j, k: i32, a, b: i32?, s: string?, n: N?, g: (fn(i32) -> i32)?, xs: List[i32]?) -> i32",
    "  mut c: i32? = b", "  mut t: string? = s", "  mut m: N? = n",
  ]) line(0, text, null);
  line(0, null, "function f(j, k, a, b, s, n, g, xs) { let c = b, t = s, m = n;");
  if (block(new Set(), 1, 2 + below(9), false)) {
    const e = int(new Set(), 1);
    line(1, `return ${e.i}`, `return ${e.j};`);
  }
  line(0, null, "}");
  line(0, "", null);
  line(0, "fn main()", null);
  line(1, "let twice = fn(x: i32) => x * 2", "const twice = (x) => (x * 2) | 0;");
  line(1, "let list = N(1, N(2, N(3, null)))", "const list = node(1, node(2, node(3, null)));");
  for (const args of ['0, 1, 1, 2, "one", list, twice, null', "1, 0, null, 2, null, list, null, [7]", '2, 3, 4, null, "three", null, twice, [8, 9]', "3, 2, null, null, null, null, null, null"]) line(1, `print(f(${args}))`, `print(f(${args}));`);
  return {
    indy: `${indy.join("\n")}\n`,
    js: `const out = []; const print = (x) => { out.push(String(x)); }; const say = (n) => { print(n); return n; }; const there = (x) => { if (x === null) throw new Error("null taken for a value"); return x; }; const node = (value, next) => ({ value, next }); const part = (n) => (n % 2 === 0 ? (n + 7) | 0 : null); const pair = (n) => [n, part(n)]; const shown = (n) => n ?? -9;\n${js.join("\n")}\nreturn out;`,
  };
}

async function run(source, optimize) {
  const out = [];
  const { bytes, neededEnv } = compile(source, { optimize });
  runMain(await instantiateIndy(bytes, (s) => out.push(String(s)), neededEnv, {}));
  return out.join("\n");
}

const seeds = Number(values.seeds ?? 300);
const start = Number(values.start ?? 60300);
let bad = 0;
let refused = 0;
for (let seed = start; seed < start + seeds; seed++) {
  const { indy, js } = nullProgram(seed);
  if (values.seeds === "1") console.log(indy);
  try {
    let wanted;
    try {
      wanted = new Function(js)().join("\n");
    } catch (e) {
      wanted = e.message;
    }
    for (const optimize of [false, true, "size"]) {
      const got = await run(indy, optimize);
      if (got !== wanted) throw new Error(`the ${{ false: "plain", true: "optimized", size: "small" }[optimize]} build prints something else`);
    }
  } catch (e) {
    if (seed % 2 === 1 && /might be missing|values support only|\? and /.test(e.message)) {
      refused++;
      continue;
    }
    bad++;
    console.error(`seed ${seed}: ${String(e.message).split("\n")[0]}`);
  }
}
if (bad) {
  console.error(`${bad} of ${seeds} programs full of null failed`);
  process.exit(1);
}
console.log(`all ${seeds} programs full of null print what JavaScript does, or are refused (${refused})`);
