#!/usr/bin/env node
/**
 * Differential fuzzing: random Indy programs, each written twice, once in Indy
 * and once as the JavaScript that means the same. A program passes when the
 * optimized build, the unoptimized build, and the JavaScript print the same
 * lines. The programs mix what the optimizer rewrites: small functions it
 * inlines, Options it keeps in locals, List pipelines it fuses, mut variables
 * that lambdas capture, structs, generics, loops of every form, and formatted
 * text.
 *
 *   node scripts/test_fuzz.mjs                  (the fixed seeds CI runs)
 *   node scripts/test_fuzz.mjs --seeds 2000     (more, from seed 1)
 *   node scripts/test_fuzz.mjs --seed 1234      (one, printing its program)
 *
 * A failure prints the seed and writes the program to fuzz-<seed>.indy.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { compile, instantiateIndy, runMain, COMPILE_OPTIONS } from "../src/indy.js";

const { values } = parseArgs({
  options: {
    seeds: { type: "string" },
    start: { type: "string" },
    seed: { type: "string" },
    keep: { type: "boolean" },
  },
});

function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The JavaScript twin's helpers: Indy's i32 and text rules.
const PRELUDE = `
const out = [];
const print = (v) => out.push(String(v));
const div = (a, b) => (a / b) | 0;
const P = (a, b) => ({ a, b });
const P_sum = (p) => (p.a + p.b) | 0;
const P_scaled = (p, k) => P(Math.imul(p.a, k), Math.imul(p.b, k));
const pad = (text, width, align) => {
  const n = width - text.length;
  if (n <= 0) return text;
  if (align === "<") return text + " ".repeat(n);
  if (align === "^") return " ".repeat(n >> 1) + text + " ".repeat(n - (n >> 1));
  return " ".repeat(n) + text;
};
const fmt = (v, { zero, width, base, align }) => {
  const sign = v < 0 ? "-" : "";
  let digits = Math.abs(v).toString(base);
  if (zero && !align && digits.length + sign.length < width) digits = "0".repeat(width - sign.length - digits.length) + digits;
  return pad(sign + digits, width, align ?? ">");
};
`;

class Program {
  constructor(seed) {
    this.random = mulberry32(seed);
    this.counter = 0;
    this.indy = [];
    this.js = [];
    this.helpers = [];
    this.maybes = [];
  }
  below(n) {
    return Math.floor(this.random() * n);
  }
  chance(p) {
    return this.random() < p;
  }
  pick(items) {
    return items[this.below(items.length)];
  }
  fresh(prefix) {
    return `${prefix}${this.counter++}`;
  }
  // A line in both languages, at an indent depth.
  line(depth, indy, js) {
    this.indy.push("  ".repeat(depth) + indy);
    if (js !== null) this.js.push("  ".repeat(depth) + js);
  }

  // --- expressions: { i: Indy text, j: JavaScript text } -----------------

  literal() {
    const v = this.pick([0, 1, 2, 3, 5, 7, 10, 100, -1, -3, -100, 255, 1000003, 2147483647, -2147483648, 65535]);
    if (v === -2147483648) return { i: "(-2147483647 - 1)", j: "(-2147483647 - 1)" };
    return v < 0 ? { i: `(${v})`, j: `(${v})` } : { i: String(v), j: String(v) };
  }

  int(scope, depth) {
    const vars = scope.ints;
    if (depth <= 0 || this.chance(0.25)) {
      if (vars.length && this.chance(0.7)) {
        const v = this.pick(vars);
        return { i: v.name, j: v.name };
      }
      return this.literal();
    }
    const d = depth - 1;
    const choice = this.below(24);
    const a = () => this.int(scope, d);
    if (choice < 6) {
      const op = this.pick(["+", "-", "*", "&", "|", "^"]);
      const x = a();
      const y = a();
      const j = op === "+" ? `((${x.j} + ${y.j}) | 0)` : op === "-" ? `((${x.j} - ${y.j}) | 0)` : op === "*" ? `Math.imul(${x.j}, ${y.j})` : `(${x.j} ${op} ${y.j})`;
      return { i: `(${x.i} ${op} ${y.i})`, j };
    }
    if (choice < 8) {
      // A divisor from 1 to 8, so nothing traps.
      const x = a();
      const y = a();
      const op = this.pick(["/", "%"]);
      const di = `((${y.i} & 7) + 1)`;
      const dj = `((${y.j} & 7) + 1)`;
      return { i: `(${x.i} ${op} ${di})`, j: op === "/" ? `div(${x.j}, ${dj})` : `(${x.j} % ${dj})` };
    }
    if (choice < 10) {
      const x = a();
      const y = a();
      const op = this.pick(["<<", ">>", ">>>"]);
      return { i: `(${x.i} ${op} ${y.i})`, j: `((${x.j} ${op} ${y.j}) | 0)` };
    }
    if (choice < 11) {
      const x = a();
      return this.chance(0.5) ? { i: `(-${x.i})`, j: `((-${x.j}) | 0)` } : { i: `(~${x.i})`, j: `(~${x.j})` };
    }
    if (choice < 12) {
      const f = this.pick(["min", "max", "abs"]);
      const x = a();
      if (f === "abs") return { i: `abs(${x.i})`, j: `(Math.abs(${x.j}) | 0)` };
      const y = a();
      return { i: `${f}(${x.i}, ${y.i})`, j: `Math.${f}(${x.j}, ${y.j})` };
    }
    if (choice < 13) {
      const c = this.bool(scope, d);
      const x = a();
      const y = a();
      return this.chance(0.5)
        ? { i: `(if ${c.i} then ${x.i} else ${y.i})`, j: `(${c.j} ? ${x.j} : ${y.j})` }
        : { i: `select(${c.i}, ${x.i}, ${y.i})`, j: `(${c.j} ? ${x.j} : ${y.j})` };
    }
    if (choice < 15 && this.helpers.length) {
      const h = this.pick(this.helpers);
      const args = h.params.map(() => a());
      return { i: `${h.name}(${args.map((x) => x.i).join(", ")})`, j: `${h.name}(${args.map((x) => x.j).join(", ")})` };
    }
    if (choice < 16 && scope.lambdas.length) {
      const f = this.pick(scope.lambdas);
      const x = a();
      return { i: `${f}(${x.i})`, j: `${f}(${x.j})` };
    }
    if (choice < 18 && this.maybes.length) return this.optionInt(scope, d);
    if (choice < 20 && scope.lists.length) return this.listInt(scope, d);
    if (choice < 22) return this.pointInt(scope, d);
    if (choice < 23) {
      // Generic functions, given i32.
      const c = this.bool(scope, d);
      const x = a();
      const y = a();
      if (this.chance(0.5)) return { i: `pick(${c.i}, ${x.i}, ${y.i})`, j: `(${c.j} ? ${x.j} : ${y.j})` };
      const k = this.literal();
      return { i: `twice(fn(t) => t * ${k.i} + 1, ${x.i})`, j: `twice((t) => (Math.imul(t, ${k.j}) + 1) | 0, ${x.j})` };
    }
    return this.literal();
  }

  bool(scope, depth) {
    const d = depth - 1;
    if (depth <= 0 || this.chance(0.2)) {
      const v = this.chance(0.5);
      return { i: String(v), j: String(v) };
    }
    const choice = this.below(10);
    if (choice < 6) {
      const op = this.pick(["<", "<=", ">", ">=", "==", "!="]);
      const x = this.int(scope, d);
      const y = this.int(scope, d);
      return { i: `(${x.i} ${op} ${y.i})`, j: `(${x.j} ${op === "==" ? "===" : op === "!=" ? "!==" : op} ${y.j})` };
    }
    if (choice < 8) {
      const op = this.pick(["and", "or"]);
      const x = this.bool(scope, d);
      const y = this.bool(scope, d);
      return { i: `(${x.i} ${op} ${y.i})`, j: `(${x.j} ${op === "and" ? "&&" : "||"} ${y.j})` };
    }
    if (choice < 9) {
      const x = this.bool(scope, d);
      return { i: `(not ${x.i})`, j: `(!${x.j})` };
    }
    if (scope.lists.length) {
      const xs = this.pick(scope.lists);
      const [pi, pj] = this.lambdaBool(scope, d);
      const m = this.pick(["any", "all"]);
      return { i: `${xs}.${m}(${pi})`, j: `${xs}.${m === "any" ? "some" : "every"}(${pj})` };
    }
    return { i: "true", j: "true" };
  }

  // A lambda of one i32 that gives an i32 or a bool; it may read the variables around it.
  lambdaInt(scope, depth) {
    const x = this.fresh("x");
    const inner = { ...scope, ints: [...scope.ints, { name: x, mut: false }] };
    const body = this.int(inner, depth);
    return [`fn(${x}) => ${body.i}`, `(${x}) => ${body.j}`];
  }
  lambdaBool(scope, depth) {
    const x = this.fresh("x");
    const inner = { ...scope, ints: [...scope.ints, { name: x, mut: false }] };
    const body = this.bool(inner, depth);
    return [`fn(${x}) => ${body.i}`, `(${x}) => ${body.j}`];
  }

  // A List pipeline, or a read from a List.
  listInt(scope, depth) {
    const xs = this.pick(scope.lists);
    const choice = this.below(4);
    if (choice === 0) return { i: `${xs}.len`, j: `${xs}.length` };
    if (choice === 1) {
      const k = this.int(scope, depth);
      return { i: `${xs}[(${k.i} & 1023) % ${xs}.len]`, j: `${xs}[(${k.j} & 1023) % ${xs}.length]` };
    }
    let i = xs;
    let j = xs;
    for (let n = this.below(3); n > 0; n--) {
      if (this.chance(0.5)) {
        const [li, lj] = this.lambdaInt(scope, depth);
        i += `.map(${li})`;
        j += `.map(${lj})`;
      } else {
        const [li, lj] = this.lambdaBool(scope, depth);
        i += `.filter(${li})`;
        j += `.filter(${lj})`;
      }
    }
    const sink = this.below(4);
    if (sink === 0) {
      const a = this.fresh("acc");
      const x = this.fresh("x");
      const inner = { ...scope, ints: [...scope.ints, { name: a, mut: false }, { name: x, mut: false }] };
      const body = this.int(inner, depth);
      const seed = this.literal();
      return { i: `${i}.reduce(${seed.i}, fn(${a}, ${x}) => ${body.i})`, j: `${j}.reduce((${a}, ${x}) => ${body.j}, ${seed.j})` };
    }
    if (sink === 1) {
      const [li, lj] = this.lambdaBool(scope, depth);
      return { i: `${i}.count(${li})`, j: `${j}.filter(${lj}).length` };
    }
    if (sink === 2) {
      const [li, lj] = this.lambdaBool(scope, depth);
      const d = this.literal();
      return { i: `${i}.find(${li}).unwrap_or(${d.i})`, j: `(${j}.find(${lj}) ?? ${d.j})` };
    }
    return { i: `${i}.len`, j: `${j}.length` };
  }

  // What the Option helpers give.
  optionInt(scope, depth) {
    const m = this.pick(this.maybes);
    const x = this.int(scope, depth);
    const d = this.int(scope, depth);
    const call = { i: `${m}(${x.i})`, j: `${m}(${x.j})` };
    const choice = this.below(3);
    if (choice === 0) return { i: `${call.i}.unwrap_or(${d.i})`, j: `(${call.j} ?? ${d.j})` };
    if (choice === 1) {
      const [li, lj] = this.lambdaInt(scope, depth);
      return { i: `${call.i}.map(${li}).unwrap_or(${d.i})`, j: `((o) => o === null ? ${d.j} : (${lj})(o))(${call.j})` };
    }
    return { i: `chain(${x.i}).unwrap_or(${d.i})`, j: `(chain(${x.j}) ?? ${d.j})` };
  }

  pointInt(scope, depth) {
    if (scope.points.length && this.chance(0.7)) {
      const p = this.pick(scope.points);
      const choice = this.below(4);
      if (choice === 0) return { i: `${p}.a`, j: `${p}.a` };
      if (choice === 1) return { i: `${p}.b`, j: `${p}.b` };
      if (choice === 2) return { i: `${p}.sum()`, j: `P_sum(${p})` };
      const k = this.int(scope, depth);
      return { i: `${p}.scaled(${k.i}).b`, j: `P_scaled(${p}, ${k.j}).b` };
    }
    const x = this.int(scope, depth);
    const y = this.int(scope, depth);
    return { i: `P(a: ${x.i}, b: ${y.i}).sum()`, j: `P_sum(P(${x.j}, ${y.j}))` };
  }

  text(scope) {
    const v = this.int(scope, 2);
    const base = this.pick([10, 10, 16, 2, 8]);
    const letter = { 10: "", 16: "x", 2: "b", 8: "o" }[base];
    const align = this.pick([null, null, "<", ">", "^"]);
    const zero = !align && this.chance(0.4);
    const width = this.chance(0.7) ? 1 + this.below(12) : 0;
    const spec = `${align ?? ""}${zero && width ? "0" : ""}${width || ""}${letter}`;
    const opts = JSON.stringify({ zero: zero && width > 0, width, base, align });
    if (!spec) return { i: `"v=\\{${v.i}}"`, j: `("v=" + ${v.j})` };
    return { i: `"v=\\{${v.i}:${spec}}"`, j: `("v=" + fmt(${v.j}, ${opts}))` };
  }

  // --- statements -----------------------------------------------------------

  block(scope, depth, count, { inHelper = false, inLoop = false } = {}) {
    scope = { ...scope, ints: [...scope.ints], lists: [...scope.lists], points: [...scope.points], lambdas: [...scope.lambdas], pushable: [...scope.pushable] };
    for (let n = 0; n < count; n++) this.statement(scope, depth, { inHelper, inLoop });
  }

  statement(scope, depth, flags) {
    const choice = this.below(30);
    const muts = scope.ints.filter((v) => v.mut);
    const nest = depth < 3;
    if (choice < 5) {
      const mut = this.chance(0.5);
      const name = this.fresh("v");
      const e = this.int(scope, 3);
      this.line(depth, `${mut ? "mut" : "let"} ${name} = ${e.i}`, `let ${name} = ${e.j};`);
      scope.ints.push({ name, mut });
      return;
    }
    if (choice < 9 && muts.length) {
      const v = this.pick(muts);
      const e = this.int(scope, 3);
      const op = this.pick(["=", "+=", "-=", "*=", "^=", "|=", "<<="]);
      const j = op === "=" ? e.j : op === "*=" ? `Math.imul(${v.name}, ${e.j})` : `((${v.name} ${op.slice(0, -1)} ${e.j}) | 0)`;
      this.line(depth, `${v.name} ${op} ${e.i}`, `${v.name} = ${j};`);
      return;
    }
    if (choice < 10 && muts.length) {
      const v = this.pick(muts);
      const op = this.pick(["++", "--"]);
      this.line(depth, `${v.name}${op}`, `${v.name} = (${v.name} ${op[0]} 1) | 0;`);
      return;
    }
    if (choice < 14 && !flags.inHelper) {
      if (this.chance(0.3)) {
        const t = this.text(scope);
        this.line(depth, `print(${t.i})`, `print(${t.j});`);
      } else if (this.chance(0.2)) {
        const b = this.bool(scope, 2);
        this.line(depth, `print(${b.i})`, `print(${b.j});`);
      } else {
        const e = this.int(scope, 3);
        this.line(depth, `print(${e.i})`, `print(${e.j});`);
      }
      return;
    }
    if (choice < 16 && nest) {
      const c = this.bool(scope, 2);
      this.line(depth, `if ${c.i}`, `if (${c.j}) {`);
      this.block(scope, depth + 1, 1 + this.below(3), flags);
      if (this.chance(0.5)) {
        this.line(depth, "else", "} else {");
        this.block(scope, depth + 1, 1 + this.below(3), flags);
      }
      this.line(depth, "", "}");
      this.indy.pop();
      return;
    }
    if (choice < 18 && nest) {
      // for over a range, in one of its forms.
      const i = this.fresh("i");
      const start = this.below(9) - 3;
      const form = this.below(4);
      const step = form === 2 ? this.pick([2, 3]) : form === 3 ? this.pick([-1, -2]) : 1;
      const inclusive = this.chance(0.4);
      const limit = this.int(scope, 2);
      const end = step > 0 ? { i: `(${limit.i} & 7)`, j: `(${limit.j} & 7)` } : { i: `(0 - (${limit.i} & 7))`, j: `(0 - (${limit.j} & 7))` };
      const endName = this.fresh("end");
      const range = `${start}${inclusive ? "..=" : ".."}${end.i}${step !== 1 ? ` by ${step}` : ""}`;
      const test = step > 0 ? (inclusive ? "<=" : "<") : (inclusive ? ">=" : ">");
      this.line(depth, `for ${i} in ${range}`, `{ const ${endName} = ${end.j}; for (let ${i} = ${start}; ${i} ${test} ${endName}; ${i} += ${step}) {`);
      this.block({ ...scope, ints: [...scope.ints, { name: i, mut: false }] }, depth + 1, 1 + this.below(3), { ...flags, inLoop: true });
      this.line(depth, "", "} }");
      this.indy.pop();
      return;
    }
    if (choice < 19 && nest) {
      const w = this.fresh("w");
      const k = 1 + this.below(4);
      this.line(depth, `mut ${w} = 0`, `let ${w} = 0;`);
      this.line(depth, `while ${w} < ${k}`, `while (${w} < ${k}) {`);
      this.line(depth + 1, `${w} += 1`, `${w} += 1;`);
      this.block(scope, depth + 1, 1 + this.below(3), { ...flags, inLoop: true });
      this.line(depth, "", "}");
      this.indy.pop();
      return;
    }
    if (choice < 20 && flags.inLoop) {
      const c = this.bool(scope, 2);
      const word = this.pick(["break", "continue"]);
      this.line(depth, `if ${c.i}`, `if (${c.j}) ${word};`);
      this.line(depth + 1, word, null);
      return;
    }
    if (choice < 22) {
      const name = this.fresh("xs");
      const items = Array.from({ length: 1 + this.below(5) }, () => this.int(scope, 2));
      this.line(depth, `mut ${name}: List[i32] = [${items.map((x) => x.i).join(", ")}]`, `const ${name} = [${items.map((x) => x.j).join(", ")}];`);
      scope.lists.push(name);
      scope.pushable.push(name);
      return;
    }
    if (choice < 23 && scope.pushable.length) {
      const xs = this.pick(scope.pushable);
      const e = this.int(scope, 2);
      this.line(depth, `${xs}.push(${e.i})`, `${xs}.push(${e.j});`);
      return;
    }
    if (choice < 24 && scope.lists.length && nest) {
      // for over a List; it is not grown while it is walked.
      const xs = this.pick(scope.lists);
      const x = this.fresh("x");
      const withIndex = this.chance(0.3);
      const k = this.fresh("k");
      this.line(depth, withIndex ? `for ${k}, ${x} in ${xs}` : `for ${x} in ${xs}`, withIndex ? `for (const [${k}, ${x}] of ${xs}.entries()) {` : `for (const ${x} of [...${xs}]) {`);
      const ints = [...scope.ints, { name: x, mut: false }, ...(withIndex ? [{ name: k, mut: false }] : [])];
      this.block({ ...scope, ints, pushable: scope.pushable.filter((p) => p !== xs) }, depth + 1, 1 + this.below(2), { ...flags, inLoop: true });
      this.line(depth, "", "}");
      this.indy.pop();
      return;
    }
    if (choice < 25) {
      const name = this.fresh("p");
      const x = this.int(scope, 2);
      const y = this.int(scope, 2);
      this.line(depth, `let ${name} = P(${x.i}, ${y.i})`, `const ${name} = P(${x.j}, ${y.j});`);
      scope.points.push(name);
      return;
    }
    if (choice < 26 && scope.points.length) {
      const p = this.pick(scope.points);
      const f = this.pick(["a", "b"]);
      const e = this.int(scope, 2);
      const op = this.pick(["=", "+="]);
      this.line(depth, `${p}.${f} ${op} ${e.i}`, op === "=" ? `${p}.${f} = ${e.j};` : `${p}.${f} = (${p}.${f} + ${e.j}) | 0;`);
      return;
    }
    if (choice < 27) {
      // A lambda kept in a variable; it may read mut variables around it.
      const name = this.fresh("g");
      const [li, lj] = this.lambdaInt(scope, 2);
      const typed = li.replace(/^fn\((\w+)\)/, "fn($1: i32) -> i32");
      this.line(depth, `let ${name} = ${typed}`, `const ${name} = ${lj};`);
      scope.lambdas.push(name);
      return;
    }
    if (choice < 28 && muts.length && !flags.inHelper) {
      // A lambda that changes a captured mut variable, called a few times.
      const v = this.pick(muts);
      const name = this.fresh("bump");
      const x = this.fresh("x");
      const e = this.int({ ...scope, ints: [...scope.ints, { name: x, mut: false }] }, 2);
      this.line(depth, `let ${name} = fn(${x}: i32)`, `const ${name} = (${x}) => {`);
      this.line(depth + 1, `${v.name} += ${e.i}`, `${v.name} = (${v.name} + ${e.j}) | 0;`);
      this.line(depth, "", "};");
      this.indy.pop();
      for (let n = this.below(3) + 1; n > 0; n--) {
        const a = this.int(scope, 2);
        this.line(depth, `${name}(${a.i})`, `${name}(${a.j});`);
      }
      return;
    }
    if (choice < 30 && this.maybes.length && nest) {
      const m = this.pick(this.maybes);
      const x = this.int(scope, 2);
      const v = this.fresh("o");
      const tmp = this.fresh("t");
      if (this.chance(0.5)) {
        this.line(depth, `if let Some(${v}) = ${m}(${x.i})`, `{ const ${tmp} = ${m}(${x.j}); if (${tmp} !== null) { const ${v} = ${tmp};`);
        this.block({ ...scope, ints: [...scope.ints, { name: v, mut: false }] }, depth + 1, 1 + this.below(2), flags);
        this.line(depth, "else", "} else {");
        this.block(scope, depth + 1, 1, flags);
        this.line(depth, "", "} }");
        this.indy.pop();
      } else {
        const target = muts.length ? this.pick(muts) : null;
        this.line(depth, `match ${m}(${x.i})`, `{ const ${tmp} = ${m}(${x.j}); if (${tmp} !== null) { const ${v} = ${tmp};`);
        const some = this.int({ ...scope, ints: [...scope.ints, { name: v, mut: false }] }, 2);
        const none = this.int(scope, 2);
        if (target) {
          this.line(depth + 1, `Some(${v}) => ${target.name} += ${some.i}`, `${target.name} = (${target.name} + ${some.j}) | 0; } else {`);
          this.line(depth + 1, `None => ${target.name} -= ${none.i}`, `${target.name} = (${target.name} - ${none.j}) | 0; } }`);
        } else if (!flags.inHelper) {
          this.line(depth + 1, `Some(${v}) => print(${some.i})`, `print(${some.j}); } else {`);
          this.line(depth + 1, `None => print(${none.i})`, `print(${none.j}); } }`);
        } else {
          this.line(depth + 1, `Some(${v}) => ${v}`, `} else {`);
          this.line(depth + 1, `None => 0`, `} }`);
        }
      }
      return;
    }
    const e = this.int(scope, 3);
    if (!flags.inHelper) this.line(depth, `print(${e.i})`, `print(${e.j});`);
  }

  // --- the whole program ------------------------------------------------------

  build() {
    const empty = { ints: [], lists: [], points: [], lambdas: [], pushable: [] };
    this.line(0, "struct P", null);
    this.line(1, "a: i32", null);
    this.line(1, "b: i32", null);
    this.line(0, "", null);
    this.line(0, "fn P.sum(self) -> i32", null);
    this.line(1, "self.a + self.b", null);
    this.line(0, "", null);
    this.line(0, "fn P.scaled(self, k: i32) -> P", null);
    this.line(1, "P(self.a * k, self.b * k)", null);
    this.line(0, "", null);
    this.line(0, "fn pick[T](c: bool, a: T, b: T) -> T", null);
    this.line(1, "if c then a else b", null);
    this.line(0, "", null);
    this.line(0, "fn twice[T](f: fn(T) -> T, x: T) -> T", null);
    this.line(1, "f(f(x))", null);
    this.line(0, "", null);
    this.js.push("const twice = (f, x) => f(f(x));");

    // Small functions the optimizer inlines, each calling only those before it.
    for (let h = this.below(4); h >= 0; h--) {
      const name = this.fresh("f");
      const params = ["a", "b"].slice(0, 1 + this.below(2));
      this.line(0, `fn ${name}(${params.map((p) => `${p}: i32`).join(", ")}) -> i32`, `function ${name}(${params.join(", ")}) {`);
      const scope = { ...empty, ints: params.map((p) => ({ name: p, mut: false })) };
      const inner = { ...scope, ints: [...scope.ints] };
      for (let n = this.below(3); n > 0; n--) {
        const v = this.fresh("v");
        const e = this.int(inner, 2);
        const mut = this.chance(0.4);
        this.line(1, `${mut ? "mut" : "let"} ${v} = ${e.i}`, `let ${v} = ${e.j};`);
        inner.ints.push({ name: v, mut });
      }
      const r = this.int(inner, 3);
      this.line(1, r.i, `return ${r.j};`);
      this.line(0, "", "}");
      this.helpers.push({ name, params });
    }

    // Functions that give an Option, and one that passes None on with ?.
    for (let m = this.below(2); m >= 0; m--) {
      const name = this.fresh("maybe");
      const scope = { ...empty, ints: [{ name: "n", mut: false }] };
      const c = this.bool(scope, 2);
      const v = this.int(scope, 2);
      this.line(0, `fn ${name}(n: i32) -> Option[i32]`, `function ${name}(n) {`);
      this.line(1, `if ${c.i} then Some(${v.i}) else None`, `return ${c.j} ? ${v.j} : null;`);
      this.line(0, "", "}");
      this.maybes.push(name);
    }
    const first = this.maybes[0];
    this.line(0, "fn chain(n: i32) -> Option[i32]", "function chain(n) {");
    this.line(1, `let v = ${first}(n)?`, `const v = ${first}(n); if (v === null) return null;`);
    this.line(1, `Some(v * 3 + 1)`, "return (Math.imul(v, 3) + 1) | 0;");
    this.line(0, "", "}");

    this.line(0, "fn main()", "function main() {");
    this.block(empty, 1, 6 + this.below(10));
    this.line(0, "", "}");
    this.indy.pop();
    this.js.push("main();");
    return { indy: this.indy.join("\n") + "\n", js: PRELUDE + this.js.join("\n") + "\nreturn out;" };
  }
}

async function runIndy(source, optimize) {
  const { bytes, neededEnv } = compile(source, { optimize });
  if (!WebAssembly.validate(bytes, COMPILE_OPTIONS)) throw new Error("the module does not validate");
  const lines = [];
  const instance = await instantiateIndy(bytes, (s) => lines.push(String(s)), neededEnv);
  runMain(instance);
  return lines;
}

async function check(seed) {
  const { indy, js } = new Program(seed).build();
  const expected = new Function(js)();
  const results = {};
  for (const optimize of [true, false]) {
    try {
      results[optimize ? "optimized" : "unoptimized"] = await runIndy(indy, optimize);
    } catch (error) {
      return { seed, indy, js, why: `${optimize ? "optimized" : "unoptimized"} build failed: ${error.message.split("\n")[0]}` };
    }
  }
  for (const [mode, lines] of Object.entries(results)) {
    const at = Math.max(lines.length, expected.length);
    for (let i = 0; i < at; i++) {
      if (lines[i] !== expected[i]) {
        return { seed, indy, js, why: `${mode} line ${i + 1}: got ${lines[i]}, JavaScript gives ${expected[i]}` };
      }
    }
  }
  return null;
}

const first = Number(values.seed ?? values.start ?? 1);
const count = values.seed ? 1 : Number(values.seeds ?? 150);
let failures = 0;
for (let seed = first; seed < first + count; seed++) {
  const failure = await check(seed);
  if (values.seed) console.log(new Program(seed).build().indy);
  if (!failure) continue;
  failures++;
  const file = `fuzz-${seed}.indy`;
  writeFileSync(file, failure.indy);
  if (values.keep) writeFileSync(`fuzz-${seed}.js`, failure.js);
  console.error(`FAIL seed ${seed}: ${failure.why} (program in ${file})`);
  if (failures >= 5) break;
}
if (failures) {
  console.error(`\n${failures} fuzz programs disagree`);
  process.exit(1);
}
console.log(`all ${count} fuzz programs agree in both builds and with JavaScript`);
