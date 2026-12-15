#!/usr/bin/env node
/**
 * Differential fuzzing: random Indy programs, each written twice, once in Indy
 * and once as the JavaScript that means the same. A program passes when the
 * optimized build, the unoptimized build, and the JavaScript print the same
 * lines. The programs mix what the optimizer rewrites: small functions it
 * inlines, Options it keeps in locals, List pipelines it fuses, mut variables
 * that lambdas capture, structs, generics, loops of every form, bools compared
 * with == and !=, and formatted text.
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
const sat32 = (f) => (Number.isNaN(f) ? 0 : f >= 2147483647 ? 2147483647 : f <= -2147483648 ? -2147483648 : Math.trunc(f) | 0);
const area = (s) => (s.t === 0 ? Math.imul(Math.imul(s.r, s.r), 3) : s.t === 1 ? Math.imul(s.w, s.h) : 0);
const checked = (n) => (n < 0 ? { ok: false, e: "negative" } : { ok: true, v: div(n, 2) });
const both = (a, b) => {
  const x = checked(a);
  if (!x.ok) return x;
  const y = checked(b);
  if (!y.ok) return y;
  return { ok: true, v: (x.v + y.v) | 0 };
};
const tri = (n) => (n <= 0 ? 0 : (n + tri(n - 1)) | 0);
const adder = (k) => (x) => (x + k) | 0;
const fmt = (v, { zero, width, base, align }) => {
  const sign = v < 0 ? "-" : "";
  let digits = Math.abs(v).toString(base);
  if (zero && !align && digits.length + sign.length < width) digits = "0".repeat(width - sign.length - digits.length) + digits;
  return pad(sign + digits, width, align ?? ">");
};
`;

const emptyScope = () => ({ ints: [], bools: [], lists: [], points: [], lambdas: [], pushable: [], maps: [], mutableMaps: [], strings: [] });
const copyScope = (scope) => Object.fromEntries(Object.entries(scope).map(([k, v]) => [k, [...v]]));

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
    const name = `${prefix}${this.counter++}`;
    // i32, u64 and the like are conversions, and a local of that name would hide one.
    return /^[iuf](8|16|32|64)$/.test(name) ? this.fresh(prefix) : name;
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
    if (scope.lists.length && this.chance(0.12)) return this.listInt(scope, depth - 1);
    const choice = this.below(34);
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
    if (choice === 24) {
      // u32: unsigned division, remainder, and shift.
      const x = a();
      const y = a();
      const op = this.pick(["/", "%", ">>"]);
      if (op === ">>") return { i: `i32(u32(${x.i}) >> u32(${y.i} & 31))`, j: `((${x.j} >>> (${y.j} & 31)) | 0)` };
      return {
        i: `i32(u32(${x.i}) ${op} u32((${y.i} & 7) + 1))`,
        j: op === "/" ? `(Math.floor((${x.j} >>> 0) / ((${y.j} & 7) + 1)) | 0)` : `(((${x.j} >>> 0) % ((${y.j} & 7) + 1)) | 0)`,
      };
    }
    if (choice === 25) {
      // i64: a full product, shifted, then narrowed.
      const x = a();
      const y = a();
      const shift = this.below(40);
      return { i: `i32(i64(${x.i}) * i64(${y.i}) >> ${shift})`, j: `Number(BigInt.asIntN(32, (BigInt(${x.j}) * BigInt(${y.j})) >> ${shift}n))` };
    }
    if (choice === 26) {
      const x = a();
      const k = this.pick(["0.5", "1.5", "(-2.25)", "3.0", "1000000.0"]);
      return { i: `i32(f64(${x.i}) * ${k})`, j: `sat32(${x.j} * ${k})` };
    }
    if (choice === 27) {
      const x = a();
      return { i: `str(${x.i}).len`, j: `String(${x.j}).length` };
    }
    if (choice === 28 && scope.maps.length) {
      const m = this.pick(scope.maps);
      if (this.chance(0.3)) return { i: `${m}.len`, j: `${m}.size` };
      const k = a();
      const d = a();
      return { i: `${m}.get_or(${k.i} & 15, ${d.i})`, j: `(${m}.has(${k.j} & 15) ? ${m}.get(${k.j} & 15) : ${d.j})` };
    }
    if (choice === 29) {
      const kind = this.below(3);
      const x = a();
      const y = a();
      if (kind === 0) return { i: `area(Shape.Circle(${x.i}))`, j: `area({ t: 0, r: ${x.j} })` };
      if (kind === 1) return { i: `area(Shape.Rect(${x.i}, ${y.i}))`, j: `area({ t: 1, w: ${x.j}, h: ${y.j} })` };
      return { i: "area(Shape.Empty)", j: "area({ t: 2 })" };
    }
    if (choice === 30) {
      const x = a();
      const y = a();
      const d = a();
      return { i: `both(${x.i}, ${y.i}).unwrap_or(${d.i})`, j: `((r) => (r.ok ? r.v : ${d.j}))(both(${x.j}, ${y.j}))` };
    }
    if (choice === 31) {
      const x = a();
      return { i: `tri(${x.i} & 31)`, j: `tri(${x.j} & 31)` };
    }
    if (choice === 32) {
      const x = a();
      const y = a();
      return { i: `adder(${x.i})(${y.i})`, j: `adder(${x.j})(${y.j})` };
    }
    if (choice === 33) {
      const x = a();
      const y = a();
      return { i: `Pair(${x.i}, ${y.i}).swap().first`, j: `((p) => p.second)({ first: ${x.j}, second: ${y.j} })` };
    }
    if (choice < 24) {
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
    const choice = this.below(16);
    if (choice >= 13) {
      // bools compared with == and !=, and bool locals.
      if (choice === 13) {
        if (scope.bools.length && this.chance(0.6)) {
          const v = this.pick(scope.bools);
          return { i: v.name, j: v.name };
        }
        const x = this.int(scope, d);
        return { i: `odd(${x.i})`, j: `odd(${x.j})` };
      }
      const op = this.pick(["==", "!="]);
      const x = choice === 15 && scope.bools.length ? (() => { const v = this.pick(scope.bools); return { i: v.name, j: v.name }; })() : this.bool(scope, d);
      const y = this.chance(0.3) ? (this.chance(0.5) ? { i: "true", j: "true" } : { i: "false", j: "false" }) : this.bool(scope, d);
      return { i: `(${x.i} ${op} ${y.i})`, j: `(${x.j} ${op === "==" ? "===" : "!=="} ${y.j})` };
    }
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
    if (choice === 9 && scope.lists.length) {
      const xs = this.pick(scope.lists);
      const [pi, pj] = this.lambdaBool(scope, d);
      const m = this.pick(["any", "all"]);
      return { i: `${xs}.${m}(${pi})`, j: `${xs}.${m === "any" ? "some" : "every"}(${pj})` };
    }
    if (choice === 10) {
      const x = this.int(scope, d);
      const y = this.int(scope, d);
      return { i: `(u32(${x.i}) < u32(${y.i}))`, j: `((${x.j} >>> 0) < (${y.j} >>> 0))` };
    }
    if (choice === 11) {
      const x = this.int(scope, d);
      const y = this.int(scope, d);
      return { i: `(str(${x.i}) < str(${y.i}))`, j: `(String(${x.j}) < String(${y.j}))` };
    }
    if (choice === 12 && scope.maps.length) {
      const m = this.pick(scope.maps);
      const k = this.int(scope, d);
      return { i: `${m}.has(${k.i} & 15)`, j: `${m}.has(${k.j} & 15)` };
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
    scope = copyScope(scope);
    const before = this.indy.length;
    for (let n = 0; n < count; n++) this.statement(scope, depth, { inHelper, inLoop });
    // A block needs a line, and a helper's statements may all have been prints it skips.
    if (this.indy.length === before) {
      const v = this.fresh("v");
      this.line(depth, `let ${v} = 0`, `let ${v} = 0;`);
    }
  }

  statement(scope, depth, flags) {
    const choice = this.below(45);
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
    if (choice < 32) {
      const name = this.fresh("m");
      this.line(depth, `let ${name} = Map[i32, i32]()`, `const ${name} = new Map();`);
      scope.maps.push(name);
      scope.mutableMaps.push(name);
      return;
    }
    if (choice < 34 && scope.mutableMaps.length) {
      const m = this.pick(scope.mutableMaps);
      const k = this.int(scope, 2);
      if (this.chance(0.25)) {
        this.line(depth, `${m}.remove(${k.i} & 15)`, `${m}.delete(${k.j} & 15);`);
        return;
      }
      const e = this.int(scope, 2);
      this.line(depth, `${m}[${k.i} & 15] = ${e.i}`, `${m}.set(${k.j} & 15, ${e.j});`);
      return;
    }
    if (choice < 35 && scope.maps.length && nest) {
      // for over a Map, in the order keys were first set; no keys come or go meanwhile.
      const m = this.pick(scope.maps);
      const k = this.fresh("k");
      const v = this.fresh("v");
      this.line(depth, `for ${k}, ${v} in ${m}`, `for (const [${k}, ${v}] of [...${m}]) {`);
      const inner = { ...copyScope(scope), mutableMaps: scope.mutableMaps.filter((x) => x !== m) };
      inner.ints.push({ name: k, mut: false }, { name: v, mut: false });
      this.block(inner, depth + 1, 1 + this.below(2), { ...flags, inLoop: true });
      this.line(depth, "", "}");
      this.indy.pop();
      return;
    }
    if (choice < 36) {
      const name = this.fresh("s");
      this.line(depth, `mut ${name} = "s"`, `let ${name} = "s";`);
      scope.strings.push(name);
      return;
    }
    if (choice < 37 && scope.strings.length) {
      const t = this.pick(scope.strings);
      if (this.chance(0.3) && !flags.inHelper) {
        this.line(depth, `print(${t} + "|" + str(${t}.len))`, `print(${t} + "|" + String(${t}.length));`);
        return;
      }
      const e = this.int(scope, 2);
      this.line(depth, `${t} += str(${e.i}) + ","`, `${t} += String(${e.j}) + ",";`);
      return;
    }
    if (choice < 38 && !flags.inHelper) {
      const x = this.int(scope, 2);
      const kind = this.below(3);
      if (kind === 0) this.line(depth, `print(u32(${x.i}))`, `print(${x.j} >>> 0);`);
      else if (kind === 1) {
        const y = this.int(scope, 2);
        this.line(depth, `print(i64(${x.i}) * i64(${y.i}))`, `print(BigInt(${x.j}) * BigInt(${y.j}));`);
      } else this.line(depth, `print(f64(${x.i}) / 8.0)`, `print(${x.j} / 8);`);
      return;
    }
    if (choice < 39 && flags.inHelper) {
      // A helper that returns early, perhaps from inside a loop.
      const c = this.bool(scope, 2);
      const e = this.int(scope, 2);
      this.line(depth, `if ${c.i}`, `if (${c.j}) return ${e.j};`);
      this.line(depth + 1, `return ${e.i}`, null);
      return;
    }
    if (choice < 40 && !flags.inHelper && nest) {
      const x = this.int(scope, 2);
      const y = this.int(scope, 2);
      const v = this.fresh("r");
      const tmp = this.fresh("t");
      this.line(depth, `match both(${x.i}, ${y.i})`, `{ const ${tmp} = both(${x.j}, ${y.j});`);
      this.line(depth + 1, `Ok(${v}) => print(${v})`, `if (${tmp}.ok) print(${tmp}.v);`);
      this.line(depth + 1, `Err(${v}) => print("error: " + ${v})`, `else print("error: " + ${tmp}.e); }`);
      return;
    }
    if (choice === 40 || choice === 41) {
      // A bool local, sometimes mut and sometimes typed.
      const mut = this.chance(0.5);
      const name = this.fresh("flag");
      const b = this.bool(scope, 2);
      const typed = this.chance(0.3) ? ": bool" : "";
      this.line(depth, `${mut ? "mut" : "let"} ${name}${typed} = ${b.i}`, `let ${name} = ${b.j};`);
      scope.bools.push({ name, mut });
      return;
    }
    const mutBools = scope.bools.filter((v) => v.mut);
    if (choice === 43 && scope.bools.length && !flags.inHelper) {
      const v = this.pick(scope.bools);
      const b = this.bool(scope, 2);
      const op = this.pick(["==", "!="]);
      this.line(depth, `print(${v.name} ${op} ${b.i})`, `print(${v.name} ${op}= ${b.j});`);
      return;
    }
    if (choice >= 42 && mutBools.length) {
      const v = this.pick(mutBools);
      const b = this.bool(scope, 2);
      if (this.chance(0.5)) this.line(depth, `${v.name} = ${b.i}`, `${v.name} = ${b.j};`);
      else this.line(depth, `${v.name} = ${v.name} != ${b.i}`, `${v.name} = ${v.name} !== ${b.j};`);
      return;
    }
    const e = this.int(scope, 3);
    if (!flags.inHelper) this.line(depth, `print(${e.i})`, `print(${e.j});`);
  }

  // --- the whole program ------------------------------------------------------

  build() {
    const empty = emptyScope();
    for (const text of [
      "enum Shape", "  Circle(r: i32)", "  Rect(w: i32, h: i32)", "  Empty", "",
      "fn area(s: Shape) -> i32", "  match s", "    Circle(r) => r * r * 3", "    Rect(w, h) => w * h", "    Empty => 0", "",
      "fn checked(n: i32) -> Result[i32, string]", "  if n < 0", '    return Err("negative")', "  Ok(n / 2)", "",
      "fn both(a: i32, b: i32) -> Result[i32, string]", "  let x = checked(a)?", "  let y = checked(b)?", "  Ok(x + y)", "",
      "fn tri(n: i32) -> i32", "  if n <= 0", "    return 0", "  n + tri(n - 1)", "",
      "fn adder(k: i32) -> fn(i32) -> i32", "  fn(x) => x + k", "",
      "struct Pair[T]", "  first: T", "  second: T", "",
      "fn Pair[T].swap(self) -> Pair[T]", "  Pair(self.second, self.first)", "",
    ]) this.line(0, text, null);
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
    this.line(0, "fn odd(n: i32) -> bool", null);
    this.line(1, "(n & 1) != 0", null);
    this.line(0, "", null);
    this.js.push("const odd = (n) => (n & 1) !== 0;");
    this.line(0, "fn twice[T](f: fn(T) -> T, x: T) -> T", null);
    this.line(1, "f(f(x))", null);
    this.line(0, "", null);
    this.js.push("const twice = (f, x) => f(f(x));");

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

    // Small functions the optimizer inlines, each calling only those before it.
    for (let h = this.below(4); h >= 0; h--) {
      const name = this.fresh("f");
      const params = ["a", "b"].slice(0, 1 + this.below(2));
      this.line(0, `fn ${name}(${params.map((p) => `${p}: i32`).join(", ")}) -> i32`, `function ${name}(${params.join(", ")}) {`);
      const inner = { ...emptyScope(), ints: params.map((p) => ({ name: p, mut: false })) };
      for (let n = this.below(3); n > 0; n--) {
        const v = this.fresh("v");
        const e = this.int(inner, 2);
        const mut = this.chance(0.4);
        this.line(1, `${mut ? "mut" : "let"} ${v} = ${e.i}`, `let ${v} = ${e.j};`);
        inner.ints.push({ name: v, mut });
      }
      // Some have control flow: branches, loops, and early returns.
      for (let n = this.chance(0.5) ? this.below(4) : 0; n > 0; n--) this.statement(inner, 1, { inHelper: true, inLoop: false });
      const r = this.int(inner, 3);
      this.line(1, r.i, `return ${r.j};`);
      this.line(0, "", "}");
      this.helpers.push({ name, params });
    }

    this.line(0, "fn main()", "function main() {");
    // Most programs start with a List, so pipelines are common.
    const start = emptyScope();
    if (this.chance(0.7)) {
      const items = Array.from({ length: 2 + this.below(6) }, () => this.literal());
      this.line(1, `mut xs: List[i32] = [${items.map((x) => x.i).join(", ")}]`, `const xs = [${items.map((x) => x.j).join(", ")}];`);
      start.lists.push("xs");
      start.pushable.push("xs");
    }
    // Many have a bool, so bool comparisons are common too.
    if (this.chance(0.5)) {
      const b = this.bool(start, 2);
      this.line(1, `mut flag = ${b.i}`, `let flag = ${b.j};`);
      start.bools.push({ name: "flag", mut: true });
    }
    this.block(start, 1, 6 + this.below(10));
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
