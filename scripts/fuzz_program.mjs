/**
 * The program generator of the differential fuzzer (scripts/test_fuzz.mjs):
 * a seed gives a random Indy program and the JavaScript that means the same.
 * The crash fuzzer (scripts/test_crash_fuzz.mjs) changes these programs too.
 */
import { FEATURE_INDY, FEATURE_JS, FEATURE_AREAS, featureMethods, lambdaScope } from "./fuzz_features.mjs";

// --focus asks for more of some areas. Without it every weight keeps its
// usual value, so a seed always gives the same program.
export const FOCUS_AREAS = ["simd", "i8x16", "i16x8", "i32x4", "i64x2", "f32x4", "f64x2", "slices", "panics", "modules", "features", ...FEATURE_AREAS];
let FOCUS = new Set();
let FOCUS_SHAPES = [];
const on = (area) => FOCUS.has(area);
let T;
let FEATURE_WEIGHTS;

/** Weights the areas named, from FOCUS_AREAS; with none, every weight has its usual value. */
export function setFocus(areas) {
  FOCUS = new Set(areas);
  FOCUS_SHAPES = [...FOCUS].filter((a) => /x\d/.test(a));
  const simdOn = on("simd") || FOCUS_SHAPES.length > 0;
  const slicesOn = on("slices") || on("panics");
  // The language features of fuzz_features.mjs, each weighted on its own.
  const featuresOn = on("features") || FEATURE_AREAS.some(on);
  FEATURE_WEIGHTS = Object.fromEntries(FEATURE_AREAS.map((a) => [a, on(a) || on("features") ? 6 : 1]));
  T = {
    simdProgram: simdOn ? 1 : 0.5,
    vecStatement: simdOn ? 0.4 : 0.15,
    vecExpr: simdOn ? 0.2 : 0.05,
    vecFloat: simdOn ? 0.3 : 0.1,
    mask64: on("f64x2") || on("i64x2") ? 0.4 : 0.15,
    i64Int: on("i64x2") ? 0.5 : 0.1,
    i64Bool: on("i64x2") ? 0.5 : 0.15,
    slicesProgram: slicesOn || simdOn ? 1 : 0.4,
    sliceKind: slicesOn || simdOn ? 1 : 0.6,
    sliceRead: slicesOn ? 0.2 : 0.06,
    sliceStatement: slicesOn ? 0.3 : 0.12,
    outsideRead: on("panics") ? 0.3 : 0.06,
    outsideWrite: on("panics") ? 0.3 : 0.05,
    overrun: on("panics") ? 0.6 : 0.2,
    module: on("modules") ? 1 : 0.4,
    libStatement: on("modules") ? 0.25 : 0.06,
    libLeaf: on("modules") ? 0.25 : 0.08,
    featExpr: featuresOn ? 0.15 : 0.04,
    featBool: featuresOn ? 0.2 : 0.06,
    featStatement: featuresOn ? 0.35 : 0.1,
  };
}
setFocus([]);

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
// SIMD: a vector is an array of its lanes, each kept as a signed value.
const sx = (w, x) => (w === 32 ? x | 0 : (x << (32 - w)) >> (32 - w));
const ux = (w, x) => (w === 32 ? x >>> 0 : x & ((1 << w) - 1));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const vsplat = (w, x) => new Array(128 / w).fill(sx(w, x));
const vload = (w, s, k) => Array.from(s.slice(k, k + 128 / w), (x) => sx(w, x));
const vstore = (s, k, v) => v.forEach((x, i) => { s[k + i] = x; });
const vzip = (w, a, b, f) => a.map((x, i) => sx(w, f(x, b[i], w)));
const vmap = (w, a, f) => a.map((x) => sx(w, f(x, w)));
const BIN = {
  add: (x, y) => x + y, sub: (x, y) => x - y, mul: (x, y) => Math.imul(x, y),
  and: (x, y) => x & y, or: (x, y) => x | y, xor: (x, y) => x ^ y, and_not: (x, y) => x & ~y,
  min: (x, y) => Math.min(x, y), max: (x, y) => Math.max(x, y),
  min_u: (x, y, w) => (ux(w, x) <= ux(w, y) ? x : y), max_u: (x, y, w) => (ux(w, x) >= ux(w, y) ? x : y),
  add_sat: (x, y, w) => clamp(x + y, -(2 ** (w - 1)), 2 ** (w - 1) - 1),
  sub_sat: (x, y, w) => clamp(x - y, -(2 ** (w - 1)), 2 ** (w - 1) - 1),
  add_sat_u: (x, y, w) => clamp(ux(w, x) + ux(w, y), 0, 2 ** w - 1),
  sub_sat_u: (x, y, w) => clamp(ux(w, x) - ux(w, y), 0, 2 ** w - 1),
  avgr_u: (x, y, w) => (ux(w, x) + ux(w, y) + 1) >>> 1,
  q15mulr_sat: (x, y) => clamp((x * y + 16384) >> 15, -32768, 32767),
};
const UN = { abs: (x) => Math.abs(x), neg: (x) => -x, not: (x) => ~x, popcnt: (x, w) => popcnt32(ux(w, x)) };
const vshift = (w, a, n, op) => a.map((x) => sx(w, op === "shl" ? x << (n & (w - 1)) : op === "shr" ? x >> (n & (w - 1)) : ux(w, x) >>> (n & (w - 1))));
const CMP = {
  eq: (x, y) => x === y, ne: (x, y) => x !== y, lt: (x, y) => x < y, le: (x, y) => x <= y, gt: (x, y) => x > y, ge: (x, y) => x >= y,
  lt_u: (x, y, w) => ux(w, x) < ux(w, y), le_u: (x, y, w) => ux(w, x) <= ux(w, y),
  gt_u: (x, y, w) => ux(w, x) > ux(w, y), ge_u: (x, y, w) => ux(w, x) >= ux(w, y),
};
const vcmp = (w, a, b, op) => a.map((x, i) => (CMP[op](x, b[i], w) ? -1 : 0));
const vselect = (a, b, m) => a.map((x, i) => (m[i] ? x : b[i]));
const vreplace = (w, a, k, x) => a.map((y, i) => (i === k ? sx(w, x) : y));
const toBytes = (w, a) => a.flatMap((x) => Array.from({ length: w / 8 }, (_, i) => (w === 64 ? Number(BigInt.asIntN(8, x >> BigInt(8 * i))) : sx(8, x >> (8 * i)))));
const fromBytes = (w, b) => Array.from({ length: 128 / w }, (_, i) => {
  if (w === 64) {
    let y = 0n;
    for (let k = 7; k >= 0; k--) y = (y << 8n) | BigInt(ux(8, b[i * 8 + k]));
    return W(y);
  }
  let x = 0;
  for (let k = w / 8 - 1; k >= 0; k--) x = (x << 8) | ux(8, b[i * (w / 8) + k]);
  return sx(w, x);
});
const vbits = (from, to, a) => fromBytes(to, toBytes(from, a));
const vextend = (hw, a, high, u) => a.slice(high ? a.length / 2 : 0, high ? a.length : a.length / 2).map((x) => (u ? ux(hw, x) : x));
const vextmul = (hw, a, b, high, u) => {
  const y = vextend(hw, b, high, u);
  return vextend(hw, a, high, u).map((x, i) => sx(2 * hw, x * y[i]));
};
const vextadd = (hw, a, u) => Array.from({ length: a.length / 2 }, (_, i) => (u ? ux(hw, a[2 * i]) + ux(hw, a[2 * i + 1]) : a[2 * i] + a[2 * i + 1]));
const vdot = (a, b) => Array.from({ length: 4 }, (_, i) => (a[2 * i] * b[2 * i] + a[2 * i + 1] * b[2 * i + 1]) | 0);
const vnarrow = (w, a, b, u) => [...a, ...b].map((x) => sx(w, u ? clamp(x, 0, 2 ** w - 1) : clamp(x, -(2 ** (w - 1)), 2 ** (w - 1) - 1)));
const vshuffle = (a, b, lanes) => lanes.map((l) => (l < 16 ? a[l] : b[l - 16]));
const vswizzle = (a, s) => s.map((x) => (ux(8, x) < 16 ? a[ux(8, x)] : 0));
// f64x2: an array of two numbers. Masks of 64-bit lanes are kept like
// 32-bit ones: -1 or 0 per lane.
const FBIN = {
  add: (x, y) => x + y, sub: (x, y) => x - y, mul: (x, y) => x * y, div: (x, y) => x / y,
  min: (x, y) => fmin(x, y), max: (x, y) => fmax(x, y),
  pmin: (x, y) => (y < x ? y : x), pmax: (x, y) => (x < y ? y : x),
};
const FUN = {
  sqrt: Math.sqrt, floor: Math.floor, ceil: Math.ceil, trunc: Math.trunc,
  round: (x) => nearest(x), abs: Math.abs, neg: (x) => -x,
};
const FCMP = { eq: (x, y) => x === y, ne: (x, y) => x !== y, lt: (x, y) => x < y, le: (x, y) => x <= y, gt: (x, y) => x > y, ge: (x, y) => x >= y };
const fzip = (a, b, f) => a.map((x, i) => f(x, b[i]));
const fcmp = (a, b, op) => a.map((x, i) => (FCMP[op](x, b[i]) ? -1 : 0));
const fbits = (w, a) => {
  const view = new DataView(new Uint8Array(toBytes(w, a)).buffer);
  return [view.getFloat64(0, true), view.getFloat64(8, true)];
};
const truncSat = (x, u) => (Number.isNaN(x) ? 0 : u ? sx(32, clamp(Math.trunc(x), 0, 4294967295)) : clamp(Math.trunc(x), -2147483648, 2147483647) | 0);
// i64x2: an array of two BigInts.
const pair = (x) => [x, x];
const lanes2 = (s, k) => Array.from(s.slice(k, k + 2));
const LBIN = {
  add: (x, y) => W(x + y), sub: (x, y) => W(x - y), mul: (x, y) => W(x * y),
  and: (x, y) => x & y, or: (x, y) => x | y, xor: (x, y) => x ^ y, and_not: (x, y) => x & ~y,
};
const LUN = { abs: (x) => (x < 0n ? W(-x) : x), neg: (x) => W(-x), not: (x) => ~x };
const lshift = (a, n, op) => a.map((x) => {
  const k = BigInt(n & 63);
  return op === "shl" ? W(x << k) : op === "shr" ? x >> k : W(U(x) >> k);
});
const lextend = (a, high, u) => a.slice(high ? 2 : 0, high ? 4 : 2).map((x) => BigInt(u ? x >>> 0 : x));
const lextmul = (a, b, high, u) => {
  const y = lextend(b, high, u);
  return lextend(a, high, u).map((x, i) => W(x * y[i]));
};
// f32x4: an array of four numbers, each already rounded to f32.
const R = Math.fround;
const quad = (x) => [x, x, x, x];
const lanes4 = (s, k) => Array.from(s.slice(k, k + 4));
const QBIN = {
  add: (x, y) => R(x + y), sub: (x, y) => R(x - y), mul: (x, y) => R(x * y), div: (x, y) => R(x / y),
  min: (x, y) => fmin(x, y), max: (x, y) => fmax(x, y),
  pmin: (x, y) => (y < x ? y : x), pmax: (x, y) => (x < y ? y : x),
};
const QUN = {
  sqrt: (x) => R(Math.sqrt(x)), floor: Math.floor, ceil: Math.ceil, trunc: Math.trunc,
  round: (x) => nearest(x), abs: Math.abs, neg: (x) => -x,
};
const qbits = (w, a) => {
  const view = new DataView(new Uint8Array(toBytes(w, a)).buffer);
  return [0, 1, 2, 3].map((i) => view.getFloat32(4 * i, true));
};
const vbitmask = (a) => a.reduce((m, x, i) => (x < 0 ? m | (1 << i) : m), 0);
// Indy evaluates every argument of a call, so the twin's pick and
// unwrap_or do too: a panic in an unused one must still happen.
const pick = (c, a, b) => (c ? a : b);
const orElse = (v, d) => v ?? d;
// A slice index outside the slice stops the program, as in Indy.
class Panic extends Error {}
const at = (s, i) => {
  if (i < 0 || i >= s.length) throw new Panic(\`slice index \${i} is outside 0..\${s.length}\`);
  return i;
};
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
// i64 values are BigInts, wrapped to 64 bits after each step.
const W = (x) => BigInt.asIntN(64, x);
const U = (x) => BigInt.asUintN(64, x);
const rotl32 = (x, k) => ((x << (k & 31)) | (x >>> ((32 - (k & 31)) & 31))) | 0;
const rotr32 = (x, k) => rotl32(x, 32 - (k & 31));
const ctz32 = (x) => (x === 0 ? 32 : 31 - Math.clz32(x & -x));
const popcnt32 = (x) => { let n = 0; for (let v = x >>> 0; v; v >>>= 1) n += v & 1; return n; };
const bswap32 = (x) => (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24)) | 0;
const rotl64 = (x, k) => { const s = BigInt(Number(U(k) & 63n)); return W((U(x) << s) | (U(x) >> ((64n - s) & 63n))); };
const rotr64 = (x, k) => rotl64(x, 64n - (U(k) & 63n));
const clz64 = (x) => { const u = U(x); return u === 0n ? 64n : BigInt(64 - u.toString(2).length); };
const ctz64 = (x) => { let u = U(x); if (u === 0n) return 64n; let n = 0n; while (!(u & 1n)) { u >>= 1n; n++; } return n; };
const popcnt64 = (x) => BigInt([...U(x).toString(2)].filter((c) => c === "1").length);
const bswap64 = (x) => { let u = U(x), r = 0n; for (let i = 0; i < 8; i++) { r = (r << 8n) | (u & 255n); u >>= 8n; } return W(r); };
const abs64 = (x) => W(x < 0n ? -x : x);
const min64 = (a, b) => (a < b ? a : b);
const max64 = (a, b) => (a > b ? a : b);
// Wasm's nearest rounds a half to the even neighbour.
const nearest = (x) => { if (!Number.isFinite(x)) return x; const f = Math.floor(x), d = x - f; const r = d < 0.5 ? f : d > 0.5 ? f + 1 : (f % 2 === 0 ? f : f + 1); return r === 0 && (x < 0 || Object.is(x, -0)) ? -0 : r; };
const fmin = (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : Math.min(a, b));
const fmax = (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : Math.max(a, b));
// Linear memory, little-endian like Wasm's.
const mem = new DataView(new ArrayBuffer(65536));
const fmt = (v, { zero, width, base, align }) => {
  const sign = v < 0 ? "-" : "";
  let digits = Math.abs(v).toString(base);
  if (zero && !align && digits.length + sign.length < width) digits = "0".repeat(width - sign.length - digits.length) + digits;
  return pad(sign + digits, width, align ?? ">");
};
`;

const emptyScope = () => ({ ints: [], wides: [], floats: [], bools: [], lists: [], points: [], lambdas: [], pushable: [], maps: [], mutableMaps: [], strings: [], slices: [], vecs: [], tuples: [], ops: [], sets: [], mutSets: [] });
// The integer vector shapes: lane width, mask, the slice they load from,
// and the shapes with half and double the lane width.
const SHAPES = {
  i32x4: { w: 32, mask: "mask32x4", slice: "i32", half: "i16x8", double: null },
  i16x8: { w: 16, mask: "mask16x8", slice: "i16", half: "i8x16", double: "i32x4" },
  i8x16: { w: 8, mask: "mask8x16", slice: "u8", half: null, double: "i16x8" },
};
const SHAPE_OF_MASK = { mask32x4: "i32x4", mask16x8: "i16x8", mask8x16: "i8x16", mask64x2: "f64x2" };

const copyScope = (scope) => Object.fromEntries(Object.entries(scope).map(([k, v]) => [k, [...v]]));

export class Program {
  constructor(seed) {
    this.random = mulberry32(seed);
    this.counter = 0;
    this.indy = [];
    this.js = [];
    this.helpers = [];
    this.maybes = [];
    // A module block around the helpers: lines inside are indented one
    // more, and inside it names are written without "lib.".
    this.base = 0;
    this.lib = null;
    this.inLib = false;
    this.featureWeights = FEATURE_WEIGHTS;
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
    if (indy !== null) this.indy.push("  ".repeat(depth + this.base) + indy);
    if (js !== null) this.js.push("  ".repeat(depth) + js);
  }

  // --- expressions: { i: Indy text, j: JavaScript text } -----------------

  literal() {
    const v = this.pick([0, 1, 2, 3, 5, 7, 10, 100, -1, -3, -100, 255, 1000003, 2147483647, -2147483648, 65535]);
    if (v === -2147483648) return { i: "(-2147483647 - 1)", j: "(-2147483647 - 1)" };
    return v < 0 ? { i: `(${v})`, j: `(${v})` } : { i: String(v), j: String(v) };
  }

  int(scope, depth) {
    if (this.inLib) return this.libInt(scope, depth);
    const vars = scope.ints;
    if (depth <= 0 || this.chance(0.25)) {
      if (this.lib && this.chance(T.libLeaf)) {
        // The module's const, or its shared counter.
        const name = this.pick(["K", "ticks"]);
        return { i: this.inLib ? name : `${this.lib}.${name}`, j: `lib_${name}` };
      }
      if (vars.length && this.chance(0.7)) {
        const v = this.pick(vars);
        return { i: v.name, j: v.name };
      }
      return this.literal();
    }
    const d = depth - 1;
    if (this.chance(T.featExpr)) return this.featureInt(scope, d);
    if (scope.lists.length && this.chance(0.12)) return this.listInt(scope, depth - 1);
    if (scope.slices.length && this.chance(T.sliceRead)) return this.sliceRead(scope, d);
    if (this.simd && depth >= 2 && this.chance(T.vecExpr)) return this.vecInt(scope, d);
    const choice = this.below(42);
    const a = () => this.int(scope, d);
    if (choice >= 34) return this.intMore(choice, scope, d);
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
      if (op === "%" && this.chance(0.4)) {
        // mod has the sign of the right side, a number or a constant.
        const k = this.pick([1, 2, 3, 7, 8, 10, 16, 255, 1000, -1, -3, -8]);
        const [bi, bj] = this.pick([[di, dj], [`(-${di})`, `(-${dj})`], [`${k}`, `(${k})`]]);
        return { i: `mod(${x.i}, ${bi})`, j: `(((${x.j} % ${bj}) + ${bj}) % ${bj} | 0)` };
      }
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
      if (this.chance(0.2)) {
        const [low, high] = [-this.below(100), this.below(100)];
        return { i: `clamp(${x.i}, ${low}, ${high})`, j: `Math.min(Math.max(${x.j}, ${low}), ${high})` };
      }
      if (this.chance(0.1)) return { i: `(if 97 + (${x.i} & 15) in "fkbn" then 1 else 0)`, j: `("fkbn".includes(String.fromCharCode(97 + (${x.j} & 15))) ? 1 : 0)` };
      const y = a();
      return { i: `${f}(${x.i}, ${y.i})`, j: `Math.${f}(${x.j}, ${y.j})` };
    }
    if (choice < 13) {
      const c = this.bool(scope, d);
      const x = a();
      const y = a();
      return this.chance(0.5)
        ? { i: `(if ${c.i} then ${x.i} else ${y.i})`, j: `(${c.j} ? ${x.j} : ${y.j})` }
        : { i: `select(${c.i}, ${x.i}, ${y.i})`, j: `pick(${c.j}, ${x.j}, ${y.j})` };
    }
    if (choice < 15 && this.helpers.length) {
      const h = this.pick(this.helpers);
      const args = h.params.map(() => a());
      const name = this.lib && !this.inLib ? `${this.lib}.${h.name}` : h.name;
      return { i: `${name}(${args.map((x) => x.i).join(", ")})`, j: `${h.name}(${args.map((x) => x.j).join(", ")})` };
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
      return { i: `${m}.get_or(${k.i} & 15, ${d.i})`, j: `((k, d) => (${m}.has(k) ? ${m}.get(k) : d))(${k.j} & 15, ${d.j})` };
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
      return { i: `both(${x.i}, ${y.i}).unwrap_or(${d.i})`, j: `((r, d) => (r.ok ? r.v : d))(both(${x.j}, ${y.j}), ${d.j})` };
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
      if (this.chance(0.5)) return { i: `pick(${c.i}, ${x.i}, ${y.i})`, j: `pick(${c.j}, ${x.j}, ${y.j})` };
      const k = this.literal();
      return { i: `twice(fn(t) => t * ${k.i} + 1, ${x.i})`, j: `twice((t) => (Math.imul(t, ${k.j}) + 1) | 0, ${x.j})` };
    }
    return this.literal();
  }

  // i32 forms the optimizer rewrites: constant divisors, rotates, bit
  // counts, and values from i64, floats and memory.
  intMore(choice, scope, d) {
    const a = () => this.int(scope, d);
    if (choice === 34) {
      const x = a();
      const k = this.pick([1, 2, 3, 4, 5, 7, 8, 10, 16, 100, 1000, 65536, 2147483647, -2, -3, -7, -8, -16, -1000]);
      const op = this.pick(["/", "%"]);
      if (this.chance(0.4) && k > 0) {
        // Unsigned, by a constant.
        return { i: `i32(u32(${x.i}) ${op} ${k})`, j: op === "/" ? `(Math.floor((${x.j} >>> 0) / ${k}) | 0)` : `(((${x.j} >>> 0) % ${k}) | 0)` };
      }
      const ki = k < 0 ? `(${k})` : String(k);
      return { i: `(${x.i} ${op} ${ki})`, j: op === "/" ? `div(${x.j}, ${k})` : `((${x.j} % ${k}) | 0)` };
    }
    if (choice === 35) {
      if (this.chance(0.3)) {
        // An operand both sides share, which the optimizer reads once:
        // (x & y) ^ (z & x) is x & (y ^ z).
        const v = scope.ints.length && this.chance(0.7) ? this.pick(scope.ints).name : null;
        const x = v ? { i: v, j: v } : a();
        const [y, z] = [a(), a()];
        const [outer, inner] = this.pick([["^", "&"], ["|", "&"], ["&", "|"]]);
        const side = (p, q, swap) => (swap ? `(${q} ${inner} ${p})` : `(${p} ${inner} ${q})`);
        const [s1, s2] = [this.chance(0.5), this.chance(0.5)];
        return {
          i: `(${side(x.i, y.i, s1)} ${outer} ${side(x.i, z.i, s2)})`,
          j: `(${side(x.j, y.j, s1)} ${outer} ${side(x.j, z.j, s2)})`,
        };
      }
      const x = a();
      if (this.chance(0.5)) {
        // The rotate idiom, by a constant.
        const k = 1 + this.below(31);
        return this.chance(0.5)
          ? { i: `((${x.i} << ${k}) | (${x.i} >>> ${32 - k}))`, j: `rotl32(${x.j}, ${k})` }
          : { i: `((${x.i} >>> ${k}) | (${x.i} << ${32 - k}))`, j: `rotr32(${x.j}, ${k})` };
      }
      const y = a();
      const f = this.pick(["rotl", "rotr"]);
      return { i: `${f}(${x.i}, ${y.i})`, j: `${f}32(${x.j}, ${y.j})` };
    }
    if (choice === 36) {
      const x = a();
      const f = this.pick(["clz", "ctz", "popcnt", "bswap"]);
      return { i: `${f}(${x.i})`, j: f === "clz" ? `Math.clz32(${x.j})` : `${f}32(${x.j})` };
    }
    if (choice === 37 || choice === 38) {
      const w = this.wide(scope, d + 1);
      if (this.chance(0.3)) {
        const f = this.pick(["clz", "ctz", "popcnt"]);
        return { i: `i32(${f}(${w.i}))`, j: `Number(${f}64(${w.j}))` };
      }
      return { i: `i32(${w.i})`, j: `Number(BigInt.asIntN(32, ${w.j}))` };
    }
    if (choice === 39) {
      const f = this.float(scope, d + 1);
      const g = this.pick(["", "floor", "ceil", "round", "trunc"]);
      return g ? { i: `i32(${g}(${f.i}))`, j: `sat32(${g === "round" ? "nearest" : `Math.${g}`}(${f.j}))` } : { i: `i32(${f.i})`, j: `sat32(${f.j})` };
    }
    // Linear memory.
    const x = a();
    const kind = this.pick(["i32", "u8", "i8", "u16", "i16", "view", "view", "table", "table"]);
    if (kind === "table") {
      const form = this.below(8);
      if (form >= 6) {
        // A bit field: the optimizer folds the scale into the shift, unless
        // the mask reaches the copies of the sign.
        const k = this.pick([2, 13, 29, 30, 30, 31, 31]);
        return { i: `TAB[(${x.i} >> ${k}) & 7]`, j: `TAB[(${x.j} >> ${k}) & 7]` };
      }
      if (form === 0) return { i: `TAB[${x.i} & 7]`, j: `TAB[${x.j} & 7]` };
      if (form === 1) return { i: `TAB[(${x.i} & 3) + 4]`, j: `TAB[(${x.j} & 3) + 4]` };
      if (form === 2) return { i: `TAB[${x.i} >>> 29]`, j: `TAB[${x.j} >>> 29]` };
      if (form === 3) return { i: `i32(TABF[${x.i} & 3] * 4.0)`, j: `sat32(TABF[${x.j} & 3] * 4)` };
      if (form === 4) return { i: `(poke(TAB, ${x.i}) + TAB[0])`, j: `((poke(TAB, ${x.j}) + TAB[0]) | 0)` };
      return { i: "TAB.len", j: "8" };
    }
    if (this.chance(kind === "view" ? 0.4 : 0.15) && /^(i32|view)$/.test(kind)) {
      // Counted from an address further on, so that the index or a part of the address is often negative.
      const k = this.pick([1, 4, 200, 255]);
      const at = `mem.getInt32(1024 + ((${x.j} & 255) - ${k}) * 4, true)`;
      const i = `(${x.i} & 255)`;
      return {
        i: this.pick([`view_i32(1024)[${i} - ${k}]`, `load_i32((${i} - ${k}) * 4 + 1024)`, `load_i32(1024 + (${i} - ${k}) * 4)`, `view_i32((${i} - ${k}) * 4)[256]`, `view_i32(${i} * 4 - ${k * 4} + 1000)[6]`]),
        j: at,
      };
    }
    if (kind === "i32") return { i: `load_i32((${x.i} & 1023) * 4)`, j: `mem.getInt32((${x.j} & 1023) * 4, true)` };
    if (kind === "view" && this.chance(0.5)) {
      const k = this.pick([2, 10, 22, 23, 24, 24, 30, 30]);
      const op = this.pick([">>", ">>>"]);
      return { i: `view_i32(0)[(${x.i} ${op} ${k}) & 1023]`, j: `mem.getInt32(((${x.j} ${op} ${k}) & 1023) * 4, true)` };
    }
    if (kind === "view") return { i: `view_i32(0)[${x.i} & 1023]`, j: `mem.getInt32((${x.j} & 1023) * 4, true)` };
    const getter = { u8: "Uint8", i8: "Int8", u16: "Uint16", i16: "Int16" }[kind];
    const call = `load_${kind}(${x.i} & 4095)`;
    return { i: kind.startsWith("u") ? `i32(${call})` : call, j: `mem.get${getter}(${x.j} & 4095, true)` };
  }

  // An element of an arena slice, by index, through sub(), or through a
  // range. Indices stay in range: the twin does not model panics.
  sliceRead(scope, d) {
    const s = this.pick(scope.slices);
    const x = this.int(scope, d);
    const half = s.length / 2;
    const form = this.below(4);
    let i, j;
    if (form === 0) {
      const k = this.below(half);
      i = `${s.name}.sub(${k}, ${half})[${x.i} & ${half - 1}]`;
      j = `${s.name}[${k} + (${x.j} & ${half - 1})]`;
    } else if (form === 1) {
      const k = this.below(half);
      i = `${s.name}[${k}..${k + half}][${x.i} & ${half - 1}]`;
      j = `${s.name}[${k} + (${x.j} & ${half - 1})]`;
    } else if (this.chance(T.outsideRead)) {
      // An index that can fall outside the slice, on either side.
      const wide = this.chance(0.5);
      i = wide ? `${s.name}[${x.i} & ${2 * s.length - 1}]` : `${s.name}[${x.i} % ${s.length}]`;
      j = `${s.name}[at(${s.name}, ${wide ? `${x.j} & ${2 * s.length - 1}` : `(${x.j} % ${s.length}) | 0`})]`;
    } else {
      i = `${s.name}[${x.i} & ${s.length - 1}]`;
      j = `${s.name}[${x.j} & ${s.length - 1}]`;
    }
    if (this.chance(0.1)) return { i: `${s.name}.len`, j: String(s.length) };
    if (s.kind === "u8") return { i: `i32(${i})`, j };
    if (s.kind === "i64") return { i: `i32(${i})`, j: `Number(BigInt.asIntN(32, ${j}))` };
    if (s.kind === "f64" || s.kind === "f32") return { i: `i32(${i})`, j: `sat32(${j})` };
    return { i, j };
  }

  // A write to an arena slice, a compound update, or a loop over one.
  sliceStatement(scope, depth) {
    const s = this.pick(scope.slices);
    const choice = this.below(4);
    if (choice === 0) {
      // The loop form whose bounds checks the optimizer can drop.
      const acc = this.fresh("acc");
      const i = this.fresh("i");
      // Two shapes: 0..s.len / 4 reading s[i * 4 + k], and 0..s.len - m
      // reading s[i + k]. Sometimes the loop overruns, by one step too many
      // or an offset past what the bound leaves, so a bounds check dropped
      // by mistake shows.
      const over = this.chance(T.overrun) ? this.pick(["step", "offset"]) : null;
      const strided = this.chance(0.5);
      const m = strided ? 4 : 1 + this.below(3);
      const k = over === "offset" ? m + this.below(2) : this.below(m);
      const conv = s.kind === "i32" || s.kind === "i16" ? null : s.kind;
      this.line(depth, `mut ${acc} = 0`, `let ${acc} = 0;`);
      if (s.kind === "f64" || s.kind === "f32") {
        const v = this.fresh("e");
        this.line(depth, `for ${v} in ${s.name}`, `for (const ${v} of ${s.name}) {`);
        this.line(depth + 1, `${acc} += i32(${v})`, `${acc} = (${acc} + sat32(${v})) | 0;`);
      } else {
        const index = strided ? `${i} * 4 + ${k}` : `${i} + ${k}`;
        const el = over ? `${s.name}[at(${s.name}, ${index})]` : `${s.name}[${index}]`;
        const trips = (strided ? s.length / 4 : s.length - m) + (over === "step" ? 1 : 0);
        const bound = (strided ? `${s.name}.len / 4` : `${s.name}.len - ${m}`) + (over === "step" ? " + 1" : "");
        this.line(depth, `for ${i} in 0..${bound}`, `for (let ${i} = 0; ${i} < ${trips}; ${i}++) {`);
        const indyEl = `${s.name}[${index}]`;
        const jv = conv === "i64" ? `Number(BigInt.asIntN(32, ${el}))` : el;
        this.line(depth + 1, `${acc} += ${conv ? `i32(${indyEl})` : indyEl}`, `${acc} = (${acc} + ${jv}) | 0;`);
      }
      this.line(depth, "", "}");
      this.indy.pop();
      scope.ints.push({ name: acc, mut: true });
      return;
    }
    const a = this.int(scope, 2);
    const outside = this.chance(T.outsideWrite);
    const at = outside
      ? { i: `${s.name}[${a.i} & ${2 * s.length - 1}]`, j: `at(${s.name}, ${a.j} & ${2 * s.length - 1})` }
      : this.chance(0.3)
      ? { i: `${s.name}[${s.length / 4}..${(3 * s.length) / 4}][${a.i} & ${s.length / 2 - 1}]`, j: `${s.length / 4} + (${a.j} & ${s.length / 2 - 1})` }
      : { i: `${s.name}[${a.i} & ${s.length - 1}]`, j: `${a.j} & ${s.length - 1}` };
    const float = () => {
      const f = this.float(scope, 2);
      return s.kind === "f32" ? { i: `f32(${f.i})`, j: f.j } : f;
    };
    const value = s.kind === "i64" ? this.wide(scope, 2) : s.kind === "f64" || s.kind === "f32" ? float() : this.int(scope, 2);
    const compound = choice === 1 && s.kind !== "f64" && s.kind !== "f32";
    if (!compound) {
      this.line(depth, `${at.i} = ${value.i}`, `${s.name}[${at.j}] = ${value.j};`);
      return;
    }
    const op = this.pick(["+=", "-=", "^=", "|="]);
    // The twin reads the index once, as Indy does; typed arrays wrap the result.
    const k = this.fresh("k");
    const next = `${s.name}[${k}] ${op.slice(0, -1)} ${value.j}`;
    this.line(depth, `${at.i} ${op} ${s.kind === "u8" ? `u32(${value.i})` : value.i}`, `{ const ${k} = ${at.j}; ${s.name}[${k}] = ${s.kind === "i64" ? `W(${next})` : `(${next})`}; }`);
  }

  // --- SIMD: integer vectors and masks; the twin is an array of lanes -----

  vec(shape, scope, depth) {
    const { w, half, double } = SHAPES[shape];
    const d = depth - 1;
    const v = () => this.vec(shape, scope, d);
    if (depth <= 0 || this.chance(0.2)) {
      const locals = scope.vecs.filter((x) => x.shape === shape);
      if (locals.length && this.chance(0.6)) {
        const x = this.pick(locals);
        return { i: x.name, j: x.name };
      }
      const slices = scope.slices.filter((s) => s.kind === SHAPES[shape].slice);
      const x = this.int(scope, 1);
      if (slices.length && this.chance(0.4)) {
        const s = this.pick(slices);
        return { i: `${shape}_load(${s.name}, ${x.i} & 31)`, j: `vload(${w}, ${s.name}, ${x.j} & 31)` };
      }
      return { i: `${shape}_splat(${x.i})`, j: `vsplat(${w}, ${x.j})` };
    }
    const choice = this.below(11);
    if (choice < 3) {
      const ops = ["add", "sub", "and", "or", "xor", "and_not", "min", "max", "min_u", "max_u"];
      if (shape !== "i8x16") ops.push("mul");
      if (shape !== "i32x4") ops.push("add_sat", "sub_sat", "add_sat_u", "sub_sat_u", "avgr_u");
      if (shape === "i16x8") ops.push("q15mulr_sat");
      const op = this.pick(ops);
      const a = v();
      const b = v();
      const sym = { add: "+", sub: "-", mul: "*", and: "&", or: "|", xor: "^" }[op];
      const i = sym && this.chance(0.5) ? `(${a.i} ${sym} ${b.i})` : `${shape}_${op}(${a.i}, ${b.i})`;
      return { i, j: `vzip(${w}, ${a.j}, ${b.j}, BIN.${op})` };
    }
    if (choice === 3) {
      const op = this.pick(shape === "i8x16" ? ["abs", "neg", "not", "popcnt"] : ["abs", "neg", "not"]);
      const a = v();
      return { i: `${shape}_${op}(${a.i})`, j: `vmap(${w}, ${a.j}, UN.${op})` };
    }
    if (choice === 4) {
      const op = this.pick(["shl", "shr", "shr_u"]);
      const a = v();
      const n = this.int(scope, 1);
      return { i: `${shape}_${op}(${a.i}, ${n.i})`, j: `vshift(${w}, ${a.j}, ${n.j}, "${op}")` };
    }
    if (choice === 5) {
      const a = v();
      const b = v();
      const m = this.mask(SHAPES[shape].mask, scope, d);
      return { i: `${shape}_select(${a.i}, ${b.i}, ${m.i})`, j: `vselect(${a.j}, ${b.j}, ${m.j})` };
    }
    if (choice === 6) {
      const a = v();
      const k = this.below(128 / w);
      const x = this.int(scope, 1);
      return { i: `${shape}_replace_lane(${a.i}, ${k}, ${x.i})`, j: `vreplace(${w}, ${a.j}, ${k}, ${x.j})` };
    }
    if (choice === 7 && shape === "i32x4" && this.chance(0.15)) {
      const u = this.chance(0.5);
      const a = this.qvec(scope, d);
      return { i: `i32x4_trunc_sat_f32x4${u ? "_u" : ""}(${a.i})`, j: `${a.j}.map((x) => truncSat(x, ${u}))` };
    }
    if (choice === 7 && shape === "i32x4" && this.chance(0.3)) {
      const u = this.chance(0.5);
      const a = this.fvec(scope, d);
      return { i: `i32x4_trunc_sat_f64x2${u ? "_u" : ""}(${a.i})`, j: `[...${a.j}.map((x) => truncSat(x, ${u})), 0, 0]` };
    }
    if (choice === 7) {
      const from = this.pick([...Object.keys(SHAPES), "i64x2"]);
      const a = from === "i64x2" ? this.lvec(scope, d) : this.vec(from, scope, d);
      return { i: `${shape}_bits(${a.i})`, j: `vbits(${from === "i64x2" ? 64 : SHAPES[from].w}, ${w}, ${a.j})` };
    }
    const u = this.chance(0.5);
    const us = u ? "_u" : "";
    if (choice === 8 && half) {
      // Wider lanes from a vector with half their width.
      const hw = w / 2;
      const a = this.vec(half, scope, d);
      const high = this.chance(0.5);
      const part = high ? "high" : "low";
      const kind = this.below(4);
      if (kind === 0) return { i: `${shape}_extend_${part}${us}(${a.i})`, j: `vextend(${hw}, ${a.j}, ${high}, ${u})` };
      if (kind === 3) return { i: `${shape}_extadd_pairwise${us}(${a.i})`, j: `vextadd(${hw}, ${a.j}, ${u})` };
      const b = this.vec(half, scope, d);
      if (kind === 2 && shape === "i32x4") return { i: `i32x4_dot_i16x8(${a.i}, ${b.i})`, j: `vdot(${a.j}, ${b.j})` };
      return { i: `${shape}_extmul_${part}${us}(${a.i}, ${b.i})`, j: `vextmul(${hw}, ${a.j}, ${b.j}, ${high}, ${u})` };
    }
    if (choice === 9 && double) {
      const a = this.vec(double, scope, d);
      const b = this.vec(double, scope, d);
      return { i: `${shape}_narrow${us}(${a.i}, ${b.i})`, j: `vnarrow(${w}, ${a.j}, ${b.j}, ${u})` };
    }
    if (shape === "i8x16" && choice >= 8) {
      const a = v();
      const b = v();
      if (this.chance(0.5)) return { i: `i8x16_swizzle(${a.i}, ${b.i})`, j: `vswizzle(${a.j}, ${b.j})` };
      const lanes = Array.from({ length: 16 }, () => this.below(32));
      return { i: `i8x16_shuffle(${a.i}, ${b.i}, ${lanes.join(", ")})`, j: `vshuffle(${a.j}, ${b.j}, [${lanes.join(", ")}])` };
    }
    return this.vec(shape, scope, 0);
  }

  // A mask: a comparison of two vectors, or masks combined.
  mask(mask, scope, depth) {
    const shape = SHAPE_OF_MASK[mask];
    const w = shape === "f64x2" ? 32 : SHAPES[shape].w;
    const d = depth - 1;
    const combine = depth > 0 && this.chance(0.3);
    if (shape === "f64x2" && !combine) {
      // Both f64x2 and i64x2 comparisons give a mask64x2.
      const op = this.pick(["eq", "ne", "lt", "le", "gt", "ge"]);
      const long = this.chance(0.5);
      const g = () => (long ? this.lvec(scope, d) : this.fvec(scope, d));
      const a = g();
      const b = g();
      return { i: `${long ? "i64x2" : "f64x2"}_${op}(${a.i}, ${b.i})`, j: `fcmp(${a.j}, ${b.j}, "${op}")` };
    }
    if (combine) {
      const op = this.pick(["and", "or", "not"]);
      const a = this.mask(mask, scope, d);
      if (op === "not") return { i: `${mask}_not(${a.i})`, j: `vmap(${w}, ${a.j}, UN.not)` };
      const b = this.mask(mask, scope, d);
      return { i: `${mask}_${op}(${a.i}, ${b.i})`, j: `vzip(${w}, ${a.j}, ${b.j}, BIN.${op})` };
    }
    if (shape === "i32x4" && this.chance(0.3)) {
      const op = this.pick(["eq", "ne", "lt", "le", "gt", "ge"]);
      const a = this.qvec(scope, d);
      const b = this.qvec(scope, d);
      return { i: `f32x4_${op}(${a.i}, ${b.i})`, j: `fcmp(${a.j}, ${b.j}, "${op}")` };
    }
    const op = this.pick(["eq", "ne", "lt", "le", "gt", "ge", "lt_u", "le_u", "gt_u", "ge_u"]);
    const a = this.vec(shape, scope, d);
    const b = this.vec(shape, scope, d);
    return { i: `${shape}_${op}(${a.i}, ${b.i})`, j: `vcmp(${w}, ${a.j}, ${b.j}, "${op}")` };
  }

  // An f64x2. Integer vectors may become one through bits, but never the
  // other way: Wasm leaves the sign of a computed NaN to the engine.
  fvec(scope, depth) {
    const d = depth - 1;
    const v = () => this.fvec(scope, d);
    if (depth <= 0 || this.chance(0.2)) {
      const locals = scope.vecs.filter((x) => x.shape === "f64x2");
      if (locals.length && this.chance(0.6)) {
        const x = this.pick(locals);
        return { i: x.name, j: x.name };
      }
      const slices = scope.slices.filter((s) => s.kind === "f64");
      if (slices.length && this.chance(0.4)) {
        const s = this.pick(slices);
        const x = this.int(scope, 1);
        return { i: `f64x2_load(${s.name}, ${x.i} & 15)`, j: `lanes2(${s.name}, ${x.j} & 15)` };
      }
      const x = this.float(scope, 1);
      return { i: `f64x2_splat(${x.i})`, j: `pair(${x.j})` };
    }
    const choice = this.below(8);
    if (choice < 3) {
      const op = this.pick(["add", "sub", "mul", "div", "min", "max", "pmin", "pmax"]);
      const a = v();
      const b = v();
      const sym = { add: "+", sub: "-", mul: "*", div: "/" }[op];
      const i = sym && this.chance(0.5) ? `(${a.i} ${sym} ${b.i})` : `f64x2_${op}(${a.i}, ${b.i})`;
      return { i, j: `fzip(${a.j}, ${b.j}, FBIN.${op})` };
    }
    if (choice === 3) {
      const op = this.pick(["sqrt", "floor", "ceil", "trunc", "round", "abs", "neg"]);
      const a = v();
      return { i: `f64x2_${op}(${a.i})`, j: `${a.j}.map(FUN.${op})` };
    }
    if (choice === 4) {
      const a = v();
      const b = v();
      const m = this.mask("mask64x2", scope, d);
      return { i: `f64x2_select(${a.i}, ${b.i}, ${m.i})`, j: `vselect(${a.j}, ${b.j}, ${m.j})` };
    }
    if (choice === 5) {
      const a = v();
      const k = this.below(2);
      const x = this.float(scope, 1);
      return { i: `f64x2_replace_lane(${a.i}, ${k}, ${x.i})`, j: `${a.j}.map((y, i) => (i === ${k} ? ${x.j} : y))` };
    }
    if (choice === 6 && this.chance(0.3)) {
      const a = this.qvec(scope, d);
      return { i: `f64x2_promote_low_f32x4(${a.i})`, j: `${a.j}.slice(0, 2)` };
    }
    if (choice === 6) {
      const u = this.chance(0.5);
      const a = this.vec("i32x4", scope, d);
      return { i: `f64x2_convert_low_i32x4${u ? "_u" : ""}(${a.i})`, j: `${a.j}.slice(0, 2).map((x) => ${u ? "x >>> 0" : "x"})` };
    }
    const from = this.pick([...Object.keys(SHAPES), "i64x2"]);
    const a = from === "i64x2" ? this.lvec(scope, d) : this.vec(from, scope, d);
    return { i: `f64x2_bits(${a.i})`, j: `fbits(${from === "i64x2" ? 64 : SHAPES[from].w}, ${a.j})` };
  }

  fvecStatement(scope, depth) {
    const slices = scope.slices.filter((s) => s.kind === "f64");
    const muts = scope.vecs.filter((x) => x.mut && x.shape === "f64x2");
    const choice = this.below(4);
    if (choice === 1 && muts.length) {
      const x = this.pick(muts);
      const e = this.fvec(scope, 2);
      if (this.chance(0.5)) this.line(depth, `${x.name} = ${e.i}`, `${x.name} = ${e.j};`);
      else this.line(depth, `${x.name} = ${x.name} * ${e.i}`, `${x.name} = fzip(${x.name}, ${e.j}, FBIN.mul);`);
      return;
    }
    if (choice === 2 && slices.length) {
      const s = this.pick(slices);
      const x = this.int(scope, 2);
      const e = this.fvec(scope, 2);
      this.line(depth, `f64x2_store(${s.name}, ${x.i} & 15, ${e.i})`, `vstore(${s.name}, ${x.j} & 15, ${e.j});`);
      return;
    }
    if (choice === 3 && slices.length) {
      const s = this.pick(slices);
      const acc = this.fresh("vacc");
      const i = this.fresh("i");
      const op = this.pick(["add", "max", "pmin"]);
      this.line(depth, `mut ${acc} = f64x2_splat(0.0)`, `let ${acc} = [0, 0];`);
      this.line(depth, `for ${i} in 0..${s.name}.len / 2`, `for (let ${i} = 0; ${i} < ${s.length / 2}; ${i}++) {`);
      this.line(depth + 1, `${acc} = f64x2_${op}(${acc}, f64x2_load(${s.name}, ${i} * 2))`, `${acc} = fzip(${acc}, Array.from(${s.name}.slice(${i} * 2, ${i} * 2 + 2)), FBIN.${op});`);
      this.line(depth, "", "}");
      this.indy.pop();
      scope.vecs.push({ name: acc, shape: "f64x2", mut: true });
      return;
    }
    const name = this.fresh("fvec");
    const mut = this.chance(0.5);
    const e = this.fvec(scope, 3);
    this.line(depth, `${mut ? "mut" : "let"} ${name} = ${e.i}`, `let ${name} = ${e.j};`);
    scope.vecs.push({ name, shape: "f64x2", mut });
  }

  // An i64x2: its twin is an array of two BigInts.
  lvec(scope, depth) {
    const d = depth - 1;
    const v = () => this.lvec(scope, d);
    if (depth <= 0 || this.chance(0.2)) {
      const locals = scope.vecs.filter((x) => x.shape === "i64x2");
      if (locals.length && this.chance(0.6)) {
        const x = this.pick(locals);
        return { i: x.name, j: x.name };
      }
      const slices = scope.slices.filter((s) => s.kind === "i64");
      if (slices.length && this.chance(0.4)) {
        const s = this.pick(slices);
        const x = this.int(scope, 1);
        return { i: `i64x2_load(${s.name}, ${x.i} & 15)`, j: `lanes2(${s.name}, ${x.j} & 15)` };
      }
      const x = this.wide(scope, 1);
      return { i: `i64x2_splat(${x.i})`, j: `pair(${x.j})` };
    }
    const choice = this.below(9);
    if (choice < 3) {
      const op = this.pick(["add", "sub", "mul", "and", "or", "xor", "and_not"]);
      const a = v();
      const b = v();
      const sym = { add: "+", sub: "-", mul: "*", and: "&", or: "|", xor: "^" }[op];
      const i = sym && this.chance(0.5) ? `(${a.i} ${sym} ${b.i})` : `i64x2_${op}(${a.i}, ${b.i})`;
      return { i, j: `fzip(${a.j}, ${b.j}, LBIN.${op})` };
    }
    if (choice === 3) {
      const op = this.pick(["abs", "neg", "not"]);
      const a = v();
      return { i: `i64x2_${op}(${a.i})`, j: `${a.j}.map(LUN.${op})` };
    }
    if (choice === 4) {
      const op = this.pick(["shl", "shr", "shr_u"]);
      const a = v();
      const n = this.int(scope, 1);
      return { i: `i64x2_${op}(${a.i}, ${n.i})`, j: `lshift(${a.j}, ${n.j}, "${op}")` };
    }
    if (choice === 5) {
      const a = v();
      const b = v();
      const m = this.mask("mask64x2", scope, d);
      return { i: `i64x2_select(${a.i}, ${b.i}, ${m.i})`, j: `vselect(${a.j}, ${b.j}, ${m.j})` };
    }
    if (choice === 6) {
      const a = v();
      const k = this.below(2);
      const x = this.wide(scope, 1);
      return { i: `i64x2_replace_lane(${a.i}, ${k}, ${x.i})`, j: `((a, x) => a.map((y, i) => (i === ${k} ? x : y)))(${a.j}, ${x.j})` };
    }
    if (choice === 7) {
      const from = this.pick(Object.keys(SHAPES));
      const a = this.vec(from, scope, d);
      return { i: `i64x2_bits(${a.i})`, j: `vbits(${SHAPES[from].w}, 64, ${a.j})` };
    }
    // From an i32x4, at double the width.
    const u = this.chance(0.5);
    const part = this.chance(0.5) ? "high" : "low";
    const a = this.vec("i32x4", scope, d);
    if (this.chance(0.5)) return { i: `i64x2_extend_${part}${u ? "_u" : ""}(${a.i})`, j: `lextend(${a.j}, ${part === "high"}, ${u})` };
    const b = this.vec("i32x4", scope, d);
    return { i: `i64x2_extmul_${part}${u ? "_u" : ""}(${a.i}, ${b.i})`, j: `lextmul(${a.j}, ${b.j}, ${part === "high"}, ${u})` };
  }

  lvecStatement(scope, depth) {
    const slices = scope.slices.filter((s) => s.kind === "i64");
    const muts = scope.vecs.filter((x) => x.mut && x.shape === "i64x2");
    const choice = this.below(5);
    if (choice === 1 && muts.length) {
      const x = this.pick(muts);
      const e = this.lvec(scope, 2);
      if (this.chance(0.5)) this.line(depth, `${x.name} = ${e.i}`, `${x.name} = ${e.j};`);
      else this.line(depth, `${x.name} = ${x.name} + ${e.i}`, `${x.name} = fzip(${x.name}, ${e.j}, LBIN.add);`);
      return;
    }
    if (choice === 2 && slices.length) {
      const s = this.pick(slices);
      const x = this.int(scope, 2);
      const e = this.lvec(scope, 2);
      this.line(depth, `i64x2_store(${s.name}, ${x.i} & 15, ${e.i})`, `vstore(${s.name}, ${x.j} & 15, ${e.j});`);
      return;
    }
    if (choice === 3 && slices.length) {
      const s = this.pick(slices);
      const acc = this.fresh("vacc");
      const i = this.fresh("i");
      const op = this.pick(["+", "^", "*"]);
      const fn = { "+": "add", "^": "xor", "*": "mul" }[op];
      this.line(depth, `mut ${acc} = i64x2_splat(i64(1))`, `let ${acc} = [1n, 1n];`);
      this.line(depth, `for ${i} in 0..${s.name}.len / 2`, `for (let ${i} = 0; ${i} < ${s.length / 2}; ${i}++) {`);
      this.line(depth + 1, `${acc} = ${acc} ${op} i64x2_load(${s.name}, ${i} * 2)`, `${acc} = fzip(${acc}, lanes2(${s.name}, ${i} * 2), LBIN.${fn});`);
      this.line(depth, "", "}");
      this.indy.pop();
      scope.vecs.push({ name: acc, shape: "i64x2", mut: true });
      return;
    }
    if (choice === 4) {
      const v = this.lvec(scope, 3);
      const k = this.below(2);
      this.line(depth, `print(i64x2_extract_lane(${v.i}, ${k}))`, `print(${v.j}[${k}]);`);
      return;
    }
    const name = this.fresh("lvec");
    const mut = this.chance(0.5);
    const e = this.lvec(scope, 3);
    this.line(depth, `${mut ? "mut" : "let"} ${name} = ${e.i}`, `let ${name} = ${e.j};`);
    scope.vecs.push({ name, shape: "i64x2", mut });
  }

  // An f32x4: four numbers, each rounded to f32. Like f64x2, integer
  // vectors may become one through bits but never the other way.
  qvec(scope, depth) {
    const d = depth - 1;
    const v = () => this.qvec(scope, d);
    if (depth <= 0 || this.chance(0.2)) {
      const locals = scope.vecs.filter((x) => x.shape === "f32x4");
      if (locals.length && this.chance(0.6)) {
        const x = this.pick(locals);
        return { i: x.name, j: x.name };
      }
      const slices = scope.slices.filter((s) => s.kind === "f32");
      if (slices.length && this.chance(0.4)) {
        const s = this.pick(slices);
        const x = this.int(scope, 1);
        return { i: `f32x4_load(${s.name}, ${x.i} & 15)`, j: `lanes4(${s.name}, ${x.j} & 15)` };
      }
      const x = this.float(scope, 1);
      return { i: `f32x4_splat(f32(${x.i}))`, j: `quad(R(${x.j}))` };
    }
    const choice = this.below(9);
    if (choice < 3) {
      const op = this.pick(["add", "sub", "mul", "div", "min", "max", "pmin", "pmax"]);
      const a = v();
      const b = v();
      const sym = { add: "+", sub: "-", mul: "*", div: "/" }[op];
      const i = sym && this.chance(0.5) ? `(${a.i} ${sym} ${b.i})` : `f32x4_${op}(${a.i}, ${b.i})`;
      return { i, j: `fzip(${a.j}, ${b.j}, QBIN.${op})` };
    }
    if (choice === 3) {
      const op = this.pick(["sqrt", "floor", "ceil", "trunc", "round", "abs", "neg"]);
      const a = v();
      return { i: `f32x4_${op}(${a.i})`, j: `${a.j}.map(QUN.${op})` };
    }
    if (choice === 4) {
      const a = v();
      const b = v();
      const m = this.mask("mask32x4", scope, d);
      return { i: `f32x4_select(${a.i}, ${b.i}, ${m.i})`, j: `vselect(${a.j}, ${b.j}, ${m.j})` };
    }
    if (choice === 5) {
      const a = v();
      const k = this.below(4);
      const x = this.float(scope, 1);
      return { i: `f32x4_replace_lane(${a.i}, ${k}, f32(${x.i}))`, j: `((a, x) => a.map((y, i) => (i === ${k} ? x : y)))(${a.j}, R(${x.j}))` };
    }
    if (choice === 6) {
      const u = this.chance(0.5);
      const a = this.vec("i32x4", scope, d);
      return { i: `f32x4_convert_i32x4${u ? "_u" : ""}(${a.i})`, j: `${a.j}.map((x) => R(${u ? "x >>> 0" : "x"}))` };
    }
    if (choice === 7) {
      const a = this.fvec(scope, d);
      return { i: `f32x4_demote_f64x2(${a.i})`, j: `[...${a.j}.map(R), 0, 0]` };
    }
    const from = this.pick([...Object.keys(SHAPES), "i64x2"]);
    const a = from === "i64x2" ? this.lvec(scope, d) : this.vec(from, scope, d);
    return { i: `f32x4_bits(${a.i})`, j: `qbits(${from === "i64x2" ? 64 : SHAPES[from].w}, ${a.j})` };
  }

  qvecStatement(scope, depth) {
    const slices = scope.slices.filter((s) => s.kind === "f32");
    const muts = scope.vecs.filter((x) => x.mut && x.shape === "f32x4");
    const choice = this.below(5);
    if (choice === 1 && muts.length) {
      const x = this.pick(muts);
      const e = this.qvec(scope, 2);
      if (this.chance(0.5)) this.line(depth, `${x.name} = ${e.i}`, `${x.name} = ${e.j};`);
      else this.line(depth, `${x.name} = ${x.name} * ${e.i}`, `${x.name} = fzip(${x.name}, ${e.j}, QBIN.mul);`);
      return;
    }
    if (choice === 2 && slices.length) {
      const s = this.pick(slices);
      const x = this.int(scope, 2);
      const e = this.qvec(scope, 2);
      this.line(depth, `f32x4_store(${s.name}, ${x.i} & 15, ${e.i})`, `vstore(${s.name}, ${x.j} & 15, ${e.j});`);
      return;
    }
    if (choice === 3 && slices.length) {
      const s = this.pick(slices);
      const acc = this.fresh("vacc");
      const i = this.fresh("i");
      const op = this.pick(["add", "max", "pmin", "mul"]);
      this.line(depth, `mut ${acc} = f32x4_splat(f32(1.0))`, `let ${acc} = [1, 1, 1, 1];`);
      this.line(depth, `for ${i} in 0..${s.name}.len / 4`, `for (let ${i} = 0; ${i} < ${s.length / 4}; ${i}++) {`);
      this.line(depth + 1, `${acc} = f32x4_${op}(${acc}, f32x4_load(${s.name}, ${i} * 4))`, `${acc} = fzip(${acc}, lanes4(${s.name}, ${i} * 4), QBIN.${op});`);
      this.line(depth, "", "}");
      this.indy.pop();
      scope.vecs.push({ name: acc, shape: "f32x4", mut: true });
      return;
    }
    if (choice === 4) {
      const v = this.qvec(scope, 3);
      const k = this.below(4);
      this.line(depth, `print(f64(f32x4_extract_lane(${v.i}, ${k})))`, `print(${v.j}[${k}]);`);
      return;
    }
    const name = this.fresh("qvec");
    const mut = this.chance(0.5);
    const e = this.qvec(scope, 3);
    this.line(depth, `${mut ? "mut" : "let"} ${name} = ${e.i}`, `let ${name} = ${e.j};`);
    scope.vecs.push({ name, shape: "f32x4", mut });
  }

  // An i32 inside the module, which sees only its own names: arithmetic,
  // its const and counter, its private mix, and the helpers before.
  libInt(scope, depth) {
    if (depth <= 0 || this.chance(0.3)) {
      if (scope.ints.length && this.chance(0.6)) {
        const v = this.pick(scope.ints);
        return { i: v.name, j: v.name };
      }
      if (this.chance(0.3)) {
        const name = this.pick(["K", "ticks"]);
        return { i: name, j: `lib_${name}` };
      }
      return this.literal();
    }
    const d = depth - 1;
    const a = () => this.libInt(scope, d);
    const choice = this.below(7);
    if (choice < 2) {
      const op = this.pick(["+", "-", "*", "&", "|", "^"]);
      const x = a();
      const y = a();
      return { i: `(${x.i} ${op} ${y.i})`, j: op === "*" ? `Math.imul(${x.j}, ${y.j})` : `((${x.j} ${op} ${y.j}) | 0)` };
    }
    if (choice === 2) {
      const op = this.pick(["<<", ">>", ">>>"]);
      const x = a();
      const k = this.below(32);
      return { i: `(${x.i} ${op} ${k})`, j: `((${x.j} ${op} ${k}) | 0)` };
    }
    if (choice === 3 && this.helpers.length) {
      const h = this.pick(this.helpers);
      const args = h.params.map(() => a());
      return { i: `${h.name}(${args.map((x) => x.i).join(", ")})`, j: `${h.name}(${args.map((x) => x.j).join(", ")})` };
    }
    if (choice === 4) {
      const x = a();
      return { i: `mix(${x.i})`, j: `lib_mix(${x.j})` };
    }
    const x = a();
    const y = a();
    const p = a();
    const q = a();
    return { i: `(if ${x.i} < ${y.i} then ${p.i} else ${q.i})`, j: `(${x.j} < ${y.j} ? ${p.j} : ${q.j})` };
  }

  // An i32 from a vector or a mask.
  vecInt(scope, d) {
    if (this.chance(T.mask64)) {
      const m = this.mask("mask64x2", scope, d);
      return { i: `mask64x2_bitmask(${m.i})`, j: `vbitmask(${m.j})` };
    }
    if (this.chance(T.i64Int)) {
      const a = this.lvec(scope, d);
      return { i: `i64x2_bitmask(${a.i})`, j: `vbitmask(${a.j})` };
    }
    const shape = this.intShape();
    const { w, mask } = SHAPES[shape];
    const choice = this.below(4);
    if (choice < 2) {
      const a = this.vec(shape, scope, d);
      const k = this.below(128 / w);
      const u = w < 32 && this.chance(0.4);
      return { i: `${shape}_extract_lane${u ? "_u" : ""}(${a.i}, ${k})`, j: u ? `ux(${w}, ${a.j}[${k}])` : `${a.j}[${k}]` };
    }
    if (choice === 2) {
      const a = this.vec(shape, scope, d);
      return { i: `${shape}_bitmask(${a.i})`, j: `vbitmask(${a.j})` };
    }
    const m = this.mask(mask, scope, d);
    return { i: `${mask}_bitmask(${m.i})`, j: `vbitmask(${m.j})` };
  }

  vecBool(scope, d) {
    if (this.chance(T.i64Bool)) {
      const a = this.lvec(scope, d);
      return { i: `i64x2_all_true(${a.i})`, j: `${a.j}.every((x) => x !== 0n)` };
    }
    const shape = this.intShape();
    const mask = this.chance(0.2) ? "mask64x2" : SHAPES[shape].mask;
    if (this.chance(0.4)) {
      const a = this.vec(shape, scope, d);
      return { i: `${shape}_all_true(${a.i})`, j: `${a.j}.every((x) => x !== 0)` };
    }
    const m = this.mask(mask, scope, d);
    const f = this.pick(["any", "all"]);
    return { i: `${mask}_${f}(${m.i})`, j: `${m.j}.${f === "any" ? "some" : "every"}((x) => x !== 0)` };
  }

  // A vector local, an update of one, a store, a vector loop over a slice,
  // or a print of something read from a vector.
  // The integer shape to use: a focused one, most of the time, if any.
  intShape() {
    const focused = FOCUS_SHAPES.filter((shape) => SHAPES[shape]);
    if (focused.length && this.chance(0.8)) return this.pick(focused);
    return this.pick(Object.keys(SHAPES));
  }

  vecStatement(scope, depth) {
    if (FOCUS_SHAPES.length && this.chance(0.85)) {
      const shape = this.pick(FOCUS_SHAPES);
      if (shape === "f64x2") this.fvecStatement(scope, depth);
      else if (shape === "i64x2") this.lvecStatement(scope, depth);
      else if (shape === "f32x4") this.qvecStatement(scope, depth);
      else this.intVecStatement(scope, depth, shape);
      return;
    }
    const kind = this.below(10);
    if (kind < 3) {
      this.fvecStatement(scope, depth);
      return;
    }
    if (kind < 5) {
      this.lvecStatement(scope, depth);
      return;
    }
    if (kind < 7) {
      this.qvecStatement(scope, depth);
      return;
    }
    this.intVecStatement(scope, depth, this.intShape());
  }

  intVecStatement(scope, depth, shape) {
    const { w } = SHAPES[shape];
    const lanes = 128 / w;
    const muts = scope.vecs.filter((x) => x.mut && SHAPES[x.shape]);
    const slices = scope.slices.filter((s) => s.kind === SHAPES[shape].slice);
    const choice = this.below(5);
    if (choice === 1 && muts.length) {
      const x = this.pick(muts);
      const xw = SHAPES[x.shape].w;
      const e = this.vec(x.shape, scope, 2);
      if (this.chance(0.5)) this.line(depth, `${x.name} = ${e.i}`, `${x.name} = ${e.j};`);
      else this.line(depth, `${x.name} = ${x.name} ^ ${e.i}`, `${x.name} = vzip(${xw}, ${x.name}, ${e.j}, BIN.xor);`);
      return;
    }
    if (choice === 2 && slices.length) {
      const s = this.pick(slices);
      const x = this.int(scope, 2);
      const e = this.vec(shape, scope, 2);
      this.line(depth, `${shape}_store(${s.name}, ${x.i} & 31, ${e.i})`, `vstore(${s.name}, ${x.j} & 31, ${e.j});`);
      return;
    }
    if (choice === 3 && slices.length) {
      // A loop the way vector code is written: a vector accumulator over a slice.
      const s = this.pick(slices);
      const acc = this.fresh("vacc");
      const i = this.fresh("i");
      const op = this.pick(["+", "^", "max"]);
      this.line(depth, `mut ${acc} = ${shape}_splat(0)`, `let ${acc} = vsplat(${w}, 0);`);
      this.line(depth, `for ${i} in 0..${s.name}.len / ${lanes}`, `for (let ${i} = 0; ${i} < ${s.length / lanes}; ${i}++) {`);
      const load = `${shape}_load(${s.name}, ${i} * ${lanes})`;
      const jload = `vload(${w}, ${s.name}, ${i} * ${lanes})`;
      const fn = { "+": "add", "^": "xor", max: "max" }[op];
      const next = op === "max" ? `${shape}_max(${acc}, ${load})` : `${acc} ${op} ${load}`;
      this.line(depth + 1, `${acc} = ${next}`, `${acc} = vzip(${w}, ${acc}, ${jload}, BIN.${fn});`);
      this.line(depth, "", "}");
      this.indy.pop();
      scope.vecs.push({ name: acc, shape, mut: true });
      return;
    }
    if (choice === 4) {
      const e = this.vecInt(scope, 3);
      this.line(depth, `print(${e.i})`, `print(${e.j});`);
      return;
    }
    const name = this.fresh("vec");
    const mut = this.chance(0.5);
    const e = this.vec(shape, scope, 3);
    this.line(depth, `${mut ? "mut" : "let"} ${name} = ${e.i}`, `let ${name} = ${e.j};`);
    scope.vecs.push({ name, shape, mut });
  }

  // An i64 expression; its JavaScript twin is a BigInt.
  wide(scope, depth) {
    const d = depth - 1;
    if (depth <= 0 || this.chance(0.25)) {
      if (scope.wides.length && this.chance(0.7)) {
        const v = this.pick(scope.wides);
        return { i: v.name, j: v.name };
      }
      const v = this.pick(["0", "1", "-1", "7", "-5", "4294967295", "4294967296", "1234567890123", "-987654321987", "9223372036854775807", "MIN"]);
      if (v === "MIN") return { i: "(i64(-9223372036854775807) - i64(1))", j: "(-9223372036854775808n)" };
      return { i: `i64(${v})`, j: `(${v}n)` };
    }
    if (this.simd && depth >= 2 && this.chance(T.vecExpr)) {
      const v = this.lvec(scope, d);
      const k = this.below(2);
      return { i: `i64x2_extract_lane(${v.i}, ${k})`, j: `${v.j}[${k}]` };
    }
    const w = () => this.wide(scope, d);
    const choice = this.below(13);
    if (choice < 3) {
      const op = this.pick(["+", "-", "*", "&", "|", "^"]);
      const x = w();
      const y = w();
      return { i: `(${x.i} ${op} ${y.i})`, j: `W(${x.j} ${op} ${y.j})` };
    }
    if (choice === 3) {
      const x = w();
      const op = this.pick(["<<", ">>", ">>>"]);
      const byVar = this.chance(0.4);
      const y = byVar ? w() : null;
      const si = byVar ? `(${y.i} & 63)` : String(this.below(64));
      const sj = byVar ? `(U(${y.j}) & 63n)` : `${si}n`;
      if (op === "<<") return { i: `(${x.i} << ${si})`, j: `W(${x.j} << ${sj})` };
      if (op === ">>") return { i: `(${x.i} >> ${si})`, j: `(${x.j} >> ${sj})` };
      return { i: `(${x.i} >>> ${si})`, j: `W(U(${x.j}) >> ${sj})` };
    }
    if (choice === 4) {
      const x = w();
      const k = this.pick([1, 2, 3, 7, 10, 16, 1000, 4294967296, -3, -16, -1000000007]);
      const op = this.pick(["/", "%"]);
      if (this.chance(0.4) && k > 0) return { i: `i64(u64(${x.i}) ${op} ${k})`, j: `W(U(${x.j}) ${op} ${k}n)` };
      return { i: `(${x.i} ${op} ${k < 0 ? `(${k})` : k})`, j: `(${x.j} ${op} ${k}n)` };
    }
    if (choice === 5) {
      // A divisor from 1 to 256.
      const x = w();
      const y = w();
      const op = this.pick(["/", "%"]);
      return { i: `(${x.i} ${op} ((${y.i} & 255) + 1))`, j: `(${x.j} ${op} ((${y.j} & 255n) + 1n))` };
    }
    if (choice === 6) {
      const x = this.int(scope, d);
      return this.chance(0.5) ? { i: `i64(${x.i})`, j: `BigInt(${x.j})` } : { i: `i64(u32(${x.i}))`, j: `BigInt(${x.j} >>> 0)` };
    }
    if (choice === 7) {
      const x = w();
      const f = this.pick(["clz", "ctz", "popcnt", "bswap", "abs", "neg", "not"]);
      if (f === "neg") return { i: `(-${x.i})`, j: `W(-${x.j})` };
      if (f === "not") return { i: `(~${x.i})`, j: `W(~${x.j})` };
      return { i: `${f}(${x.i})`, j: `${f}64(${x.j})` };
    }
    if (choice === 8) {
      const x = w();
      const y = w();
      const f = this.pick(["rotl", "rotr", "min", "max"]);
      return { i: `${f}(${x.i}, ${y.i})`, j: `${f}64(${x.j}, ${y.j})` };
    }
    if (choice === 9) {
      const c = this.bool(scope, d);
      const x = w();
      const y = w();
      return { i: `(if ${c.i} then ${x.i} else ${y.i})`, j: `(${c.j} ? ${x.j} : ${y.j})` };
    }
    if (choice === 10) {
      const x = this.int(scope, d);
      return { i: `load_i64((${x.i} & 511) * 8)`, j: `mem.getBigInt64((${x.j} & 511) * 8, true)` };
    }
    if (choice === 11) {
      // u64 comparison, as an i64 of 0 or 1.
      const x = w();
      const y = w();
      return { i: `(if u64(${x.i}) < u64(${y.i}) then i64(1) else i64(0))`, j: `(U(${x.j}) < U(${y.j}) ? 1n : 0n)` };
    }
    const x = this.float(scope, d);
    return { i: `i64(trunc(${x.i} * 1000.0))`, j: `((f) => (Number.isNaN(f) ? 0n : f >= 9223372036854775807 ? 9223372036854775807n : f <= -9223372036854775808 ? -9223372036854775808n : BigInt(Math.trunc(f))))(Math.trunc(${x.j} * 1000))` };
  }

  // An f64 expression. f32 steps round each result with Math.fround.
  float(scope, depth) {
    const d = depth - 1;
    if (depth <= 0 || this.chance(0.25)) {
      if (scope.floats.length && this.chance(0.7)) {
        const v = this.pick(scope.floats);
        return { i: v.name, j: v.name };
      }
      const v = this.pick(["0.0", "1.5", "(-2.25)", "0.1", "3.0", "1e300", "(-7.75)", "1000000.5", "0.3333", "(-0.0)"]);
      return { i: v, j: v };
    }
    if (this.simd && depth >= 2 && this.chance(T.vecFloat)) {
      const quad = on("f32x4") && !on("f64x2") ? true : on("f64x2") && !on("f32x4") ? false : this.chance(0.5);
      if (quad) {
        const v = this.qvec(scope, d);
        const k = this.below(4);
        return { i: `f64(f32x4_extract_lane(${v.i}, ${k}))`, j: `${v.j}[${k}]` };
      }
      const v = this.fvec(scope, d);
      const k = this.below(2);
      return { i: `f64x2_extract_lane(${v.i}, ${k})`, j: `${v.j}[${k}]` };
    }
    const f = () => this.float(scope, d);
    const choice = this.below(10);
    if (choice < 3) {
      const op = this.pick(["+", "-", "*", "/", "%"]);
      const x = f();
      const y = f();
      return { i: `(${x.i} ${op} ${y.i})`, j: `(${x.j} ${op} ${y.j})` };
    }
    if (choice === 3) {
      const x = f();
      const g = this.pick(["sqrt", "floor", "ceil", "trunc", "round", "abs", "neg"]);
      if (g === "neg") return { i: `(-${x.i})`, j: `(-${x.j})` };
      return { i: `${g}(${x.i})`, j: g === "round" ? `nearest(${x.j})` : `Math.${g}(${x.j})` };
    }
    if (choice === 4) {
      const x = f();
      const y = f();
      const g = this.pick(["min", "max"]);
      return { i: `${g}(${x.i}, ${y.i})`, j: `f${g}(${x.j}, ${y.j})` };
    }
    if (choice === 5) {
      const x = this.int(scope, d);
      return { i: `f64(${x.i})`, j: `(${x.j})` };
    }
    if (choice === 6) {
      // Through f32: each step rounds to single precision.
      const x = f();
      const y = f();
      const op = this.pick(["+", "-", "*", "/"]);
      return { i: `f64(f32(${x.i}) ${op} f32(${y.i}))`, j: `Math.fround(Math.fround(${x.j}) ${op} Math.fround(${y.j}))` };
    }
    if (choice === 7) {
      const c = this.bool(scope, d);
      const x = f();
      const y = f();
      return { i: `(if ${c.i} then ${x.i} else ${y.i})`, j: `(${c.j} ? ${x.j} : ${y.j})` };
    }
    if (choice === 8) {
      const x = this.int(scope, d);
      return { i: `load_f64((${x.i} & 511) * 8)`, j: `mem.getFloat64((${x.j} & 511) * 8, true)` };
    }
    const x = this.wide(scope, d);
    return { i: `f64(${x.i})`, j: `Number(${x.j})` };
  }

  bool(scope, depth) {
    const d = depth - 1;
    if (depth <= 0 || this.chance(0.2)) {
      const v = this.chance(0.5);
      return { i: String(v), j: String(v) };
    }
    if (this.simd && depth >= 2 && this.chance(T.vecExpr)) return this.vecBool(scope, d);
    if (!this.inLib && this.chance(T.featBool)) return this.featureBool(scope, d);
    const choice = this.below(18);
    if (choice === 16) {
      const op = this.pick(["<", "<=", ">", ">=", "==", "!="]);
      const x = this.wide(scope, d);
      const y = this.wide(scope, d);
      const jop = op === "==" ? "===" : op === "!=" ? "!==" : op;
      return this.chance(0.3)
        ? { i: `(u64(${x.i}) ${op} u64(${y.i}))`, j: `(U(${x.j}) ${jop} U(${y.j}))` }
        : { i: `(${x.i} ${op} ${y.i})`, j: `(${x.j} ${jop} ${y.j})` };
    }
    if (choice === 17) {
      const op = this.pick(["<", "<=", ">", ">=", "==", "!="]);
      const x = this.float(scope, d);
      const y = this.float(scope, d);
      return { i: `(${x.i} ${op} ${y.i})`, j: `(${x.j} ${op === "==" ? "===" : op === "!=" ? "!==" : op} ${y.j})` };
    }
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
    const inner = lambdaScope(scope, [x]);
    const body = this.int(inner, depth);
    return [`fn(${x}) => ${body.i}`, `(${x}) => ${body.j}`];
  }
  lambdaBool(scope, depth) {
    const x = this.fresh("x");
    const inner = lambdaScope(scope, [x]);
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
      return { i: `${xs}[(${k.i} & 1023) % max(${xs}.len, 1)]`, j: `lget(${xs}, (${k.j} & 1023) % Math.max(${xs}.length, 1))` };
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
      const inner = lambdaScope(scope, [a, x]);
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
      return { i: `${i}.find(${li}).unwrap_or(${d.i})`, j: `orElse(${j}.find(${lj}), ${d.j})` };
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
    if (choice === 0) return { i: `${call.i}.unwrap_or(${d.i})`, j: `orElse(${call.j}, ${d.j})` };
    if (choice === 1) {
      const [li, lj] = this.lambdaInt(scope, depth);
      return { i: `${call.i}.map(${li}).unwrap_or(${d.i})`, j: `orElse(((o) => (o === null ? null : (${lj})(o)))(${call.j}), ${d.j})` };
    }
    return { i: `chain(${x.i}).unwrap_or(${d.i})`, j: `orElse(chain(${x.j}), ${d.j})` };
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

  /** if c then break or continue, of this loop or one named around it. */
  jump(scope, depth, flags) {
    const c = this.bool(scope, 2);
    let word = this.pick(["break", "continue"]);
    if (flags.labels?.length && this.chance(0.7)) word += ` ${this.pick(flags.labels)}`;
    this.line(depth, `if ${c.i}`, `if (${c.j}) ${word};`);
    this.line(depth + 1, word, null);
  }

  /** Sometimes a name for a loop, so break and continue inside can name it. */
  loopLabel(flags) {
    if (!this.chance(0.5)) return { label: "", inner: { ...flags, inLoop: true } };
    const name = this.fresh("L");
    return { label: `${name}: `, inner: { ...flags, inLoop: true, labels: [...(flags.labels ?? []), name] } };
  }

  block(scope, depth, count, { inHelper = false, inLoop = false, labels = [] } = {}) {
    scope = copyScope(scope);
    const before = this.indy.length;
    for (let n = 0; n < count; n++) this.statement(scope, depth, { inHelper, inLoop, labels });
    // A block needs a line, and a helper's statements may all have been prints it skips.
    if (this.indy.length === before) {
      const v = this.fresh("v");
      this.line(depth, `let ${v} = 0`, `let ${v} = 0;`);
    }
  }

  // h = h * 31 + x in a loop, in many shapes: the optimizer does several
  // passes of it at a time. n trips, from none to a few times that many.
  recurrenceLoop(scope, depth) {
    const h = this.fresh("h");
    const wide = this.chance(0.3);
    const [type, wrap, mul, num] = wide
      ? ["i64", (x) => `W(${x})`, (a, b) => `W(${a} * ${b})`, (n) => `${n}n`]
      : ["i32", (x) => `((${x}) | 0)`, (a, b) => `Math.imul(${a}, ${b})`, String];
    const start = this.pick([0, 1, 5381, -7]);
    this.line(depth, `mut ${h}: ${type} = ${start}`, `let ${h} = ${num(start)};`);
    // The values a pass adds: of the counter, the item, a let of its own or outside.
    const names = [...scope.ints].slice(-3).map((v) => v.name);
    const list = scope.lists.length && this.chance(0.5) ? this.pick(scope.lists) : null;
    const x = this.fresh("x");
    const k = this.fresh("k");
    const indexed = list && this.chance(0.4);
    names.push(x);
    if (indexed) names.push(k);
    const plain = () => {
      const a = this.pick(names);
      const b = this.pick([...names, "3", "-5", "1000003"]);
      const e = this.pick([
        { i: a, j: a },
        { i: `(${a} ^ ${b})`, j: `(${a} ^ ${b})` },
        { i: `${a} * ${b}`, j: `Math.imul(${a}, ${b})` },
        { i: `(${a} >> 3)`, j: `(${a} >> 3)` },
        { i: `popcnt(${a})`, j: `popcnt32(${a})` },
      ]);
      return wide ? { i: `i64(${e.i})`, j: `BigInt(${e.j})` } : e;
    };
    const factor = () => this.pick([31, 33, 1, 2, -1, 0, 16777619, 65599, 1000000007]);
    // Something of h times a number, plus what has nothing to do with it.
    const linear = (d) => {
      if (d === 0) return { i: h, j: h };
      const a = linear(d - 1);
      const c = factor();
      const n = this.below(6);
      switch (this.below(7)) {
        case 0: return { i: `(${a.i}) * ${c}`, j: mul(a.j, num(c)) };
        case 1: return { i: `${c} * (${a.i})`, j: mul(num(c), a.j) };
        case 2: return { i: `((${a.i}) << ${n})`, j: wide ? wrap(`${a.j} << ${n}n`) : `(${a.j} << ${n})` };
        case 3: return { i: `(${a.i} - (${plain().i}) * 0)`, j: a.j };
        case 4: { const p = plain(); return { i: `(${p.i} - (${a.i}))`, j: wrap(`${p.j} - ${a.j}`) }; }
        case 5: { const b = linear(d - 1); return { i: `((${a.i}) + ${b.i})`, j: wrap(`${a.j} + ${b.j}`) }; }
        default: { const p = plain(); return { i: `(${a.i} + ${p.i})`, j: wrap(`${a.j} + ${p.j}`) }; }
      }
    };
    if (list) {
      this.line(depth, `for ${indexed ? `${k}, ` : ""}${x} in ${list}`, `for (const [${k}, ${x}] of [...${list}].entries()) {`);
    } else {
      const from = this.pick([0, 0, 1, -6, 2147483620]);
      const limit = this.int(scope, 1);
      const end = this.fresh("end");
      this.line(depth, `let ${end} = ${from} + (${limit.i} & 27)`, `const ${end} = (${from} + (${limit.j} & 27)) | 0;`);
      this.line(depth, `for ${x} in ${from}..${end}`, `for (let ${x} = ${from}; ${x} < ${end}; ${x}++) {`);
    }
    if (this.chance(0.4)) {
      const a = this.pick(names);
      const v = this.fresh("t");
      this.line(depth + 1, `let ${v} = ${a} * 7 ^ ${x}`, `const ${v} = Math.imul(${a}, 7) ^ ${x};`);
      names.push(v);
    }
    for (let n = this.pick([1, 1, 1, 2, 3]); n > 0; n--) {
      const c = this.pick([31, 33, -3, 1099511627]);
      const p = plain();
      const e = linear(1 + this.below(3));
      const [i, j] = this.pick([
        [`${h} = ${h} * ${c} + ${p.i}`, wrap(`${mul(h, num(c))} + ${p.j}`)],
        [`${h} = ${e.i}`, e.j],
        [`${h} *= ${c}`, mul(h, num(c))],
        [`${h} += ${p.i}`, wrap(`${h} + ${p.j}`)],
        [`${h} -= ${p.i}`, wrap(`${h} - ${p.j}`)],
        [`${h} <<= 3`, wide ? wrap(`${h} << 3n`) : `(${h} << 3)`],
      ]);
      this.line(depth + 1, i, `${h} = ${j};`);
    }
    this.line(depth, "", "}");
    this.indy.pop();
    (wide ? scope.wides : scope.ints).push({ name: h, mut: true });
  }

  statement(scope, depth, flags) {
    if (!flags.noFeature && this.chance(T.featStatement)) {
      this.featureStatement(scope, depth, flags);
      return;
    }
    if (scope.slices.length && this.chance(T.sliceStatement)) {
      this.sliceStatement(scope, depth);
      return;
    }
    if (this.simd && this.chance(T.vecStatement)) {
      this.vecStatement(scope, depth);
      return;
    }
    // The module's counter changes only in statements of main, never inside
    // an expression, so no lambda in a List pipeline sees it change.
    if (this.lib && !flags.inHelper && this.chance(T.libStatement)) {
      const e = this.int(scope, 2);
      const choice = this.below(4);
      if (choice === 0) {
        const v = this.fresh("v");
        this.line(depth, `let ${v} = lib.bump(${e.i})`, `let ${v} = lib_bump(${e.j});`);
        scope.ints.push({ name: v, mut: false });
      } else if (choice === 1) this.line(depth, `lib.ticks = ${e.i}`, `lib_ticks = ${e.j};`);
      else if (choice === 2) this.line(depth, `lib.ticks += ${e.i}`, `lib_ticks = (lib_ticks + ${e.j}) | 0;`);
      else this.line(depth, "print(lib.ticks)", "print(lib_ticks);");
      return;
    }
    const choice = this.below(53);
    if (choice >= 45) {
      this.statementMore(choice, scope, depth, flags);
      return;
    }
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
    if (choice < 18 && nest && this.chance(0.35)) {
      // Rounds, as of a hash: each variable gets the next one's value, and
      // the last a new one. The optimizer copies such a body.
      const vars = Array.from({ length: 3 + this.below(3) }, () => this.fresh("r"));
      for (const v of vars) {
        const e = this.int(scope, 1);
        this.line(depth, `mut ${v} = ${e.i}`, `let ${v} = ${e.j};`);
      }
      const i = this.fresh("i");
      const step = this.pick([1, 1, 1, 2, -1, -3]);
      const start = this.pick([0, 0, -5, 7, 2147483500]);
      const trips = this.pick([4, 4, 4, 5]) * vars.length + this.pick([0, 0, 0, 1]);
      const end = start + trips * step;
      this.line(depth, `for ${i} in ${start}..${end}${step !== 1 ? ` by ${step}` : ""}`, `for (let ${i} = ${start}; ${i} ${step > 0 ? "<" : ">"} ${end}; ${i} += ${step}) {`);
      const inner = { ...scope, ints: [...scope.ints, { name: i, mut: false }, ...vars.map((name) => ({ name, mut: false }))] };
      if (this.chance(0.4)) this.block(inner, depth + 1, 1, { ...flags, inLoop: false, labels: [] });
      const e = this.int(inner, 2);
      const t = this.fresh("t");
      this.line(depth + 1, `let ${t} = ${e.i} + ${vars[0]}`, `const ${t} = (${e.j} + ${vars[0]}) | 0;`);
      if (this.chance(0.25)) {
        this.line(depth + 1, `(${vars.join(", ")}) = (${[...vars.slice(1), t].join(", ")})`, `[${vars.join(", ")}] = [${[...vars.slice(1), t].join(", ")}];`);
      } else {
        const changed = this.chance(0.4) ? this.below(vars.length - 1) : -1;
        const from = [...vars.slice(1), t];
        vars.forEach((v, k) => {
          const x = k === changed ? { i: `rotl(${from[k]}, 7) ^ ${i}`, j: `((${from[k]} << 7 | ${from[k]} >>> 25) ^ ${i})` } : { i: from[k], j: from[k] };
          this.line(depth + 1, `${v} = ${x.i}`, `${v} = ${x.j};`);
        });
      }
      this.line(depth, "", "}");
      this.indy.pop();
      for (const v of vars) scope.ints.push({ name: v, mut: true });
      return;
    }
    if (choice < 18 && nest && this.chance(0.25)) return this.recurrenceLoop(scope, depth);
    if (choice < 18 && nest && this.chance(0.25)) {
      // for over a wider or unsigned range, now and then up to the type's own
      // end, where one more step would wrap. The twin counts in BigInts.
      const [type, bits, starts] = this.pick([
        ["i64", 64, ["0", "-3", "2147483645", "-9223372036854775808", "9223372036854775802"]],
        ["u32", 32, ["0", "8", "2147483645", "4294967290"]],
        ["u64", 64, ["0", "8", "4294967293", "9223372036854775805", "18446744073709551610"]],
      ]);
      const wrap = (x) => (type === "i64" ? `BigInt.asIntN(64, ${x})` : `BigInt.asUintN(${bits}, ${x})`);
      const [i, a, b, k] = ["i", "a", "b", "n"].map((x) => this.fresh(x));
      const step = this.pick([1, 1, 1, 2, 3, -1, -2]);
      const inclusive = this.chance(0.4);
      const start = this.pick(starts);
      const limit = this.int(scope, 2);
      this.line(depth, `let ${a}: ${type} = ${start}`, `{ const ${a} = ${start}n;`);
      this.line(depth, `let ${b} = ${a} ${step > 0 ? "+" : "-"} ${type}(${limit.i} & 7)`, `const ${b} = ${wrap(`${a} ${step > 0 ? "+" : "-"} BigInt(${limit.j} & 7)`)};`);
      const test = step > 0 ? (inclusive ? "<=" : "<") : (inclusive ? ">=" : ">");
      const { label, inner } = this.loopLabel(flags);
      this.line(depth, `${label}for ${i} in ${this.chance(0.5) ? start : a}${inclusive ? "..=" : ".."}${b}${step !== 1 ? ` by ${step}` : ""}`, `${label}for (let ${i} = ${a}; ${i} ${test} ${b}; ${i} += ${step}n) {`);
      this.line(depth + 1, `let ${k} = i32(${i})`, `const ${k} = Number(BigInt.asIntN(32, ${i}));`);
      const wides = type === "i64" ? [...scope.wides, { name: i, mut: false }] : scope.wides;
      this.block({ ...scope, wides, ints: [...scope.ints, { name: k, mut: false }] }, depth + 1, 1 + this.below(3), inner);
      if (inner.labels?.length && this.chance(0.5)) this.jump(scope, depth + 1, inner);
      this.line(depth, "", "} }");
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
      const { label, inner } = this.loopLabel(flags);
      this.line(depth, `${label}for ${i} in ${range}`, `{ const ${endName} = ${end.j}; ${label}for (let ${i} = ${start}; ${i} ${test} ${endName}; ${i} += ${step}) {`);
      this.block({ ...scope, ints: [...scope.ints, { name: i, mut: false }] }, depth + 1, 1 + this.below(3), inner);
      if (inner.labels?.length && this.chance(0.5)) this.jump(scope, depth + 1, inner);
      this.line(depth, "", "} }");
      this.indy.pop();
      return;
    }
    if (choice < 19 && nest) {
      const w = this.fresh("w");
      const k = 1 + this.below(4);
      this.line(depth, `mut ${w} = 0`, `let ${w} = 0;`);
      const { label, inner } = this.loopLabel(flags);
      this.line(depth, `${label}while ${w} < ${k}`, `${label}while (${w} < ${k}) {`);
      this.line(depth + 1, `${w} += 1`, `${w} += 1;`);
      this.block(scope, depth + 1, 1 + this.below(3), inner);
      if (inner.labels?.length && this.chance(0.5)) this.jump(scope, depth + 1, inner);
      this.line(depth, "", "}");
      this.indy.pop();
      return;
    }
    if (choice < 20 && flags.inLoop) {
      this.jump(scope, depth, flags);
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
      const { label, inner } = this.loopLabel(flags);
      this.line(depth, label + (withIndex ? `for ${k}, ${x} in ${xs}` : `for ${x} in ${xs}`), label + (withIndex ? `for (const [${k}, ${x}] of ${xs}.entries()) {` : `for (const ${x} of [...${xs}]) {`));
      const ints = [...scope.ints, { name: x, mut: false }, ...(withIndex ? [{ name: k, mut: false }] : [])];
      this.block({ ...scope, ints, pushable: scope.pushable.filter((p) => p !== xs) }, depth + 1, 1 + this.below(2), inner);
      if (inner.labels?.length && this.chance(0.5)) this.jump(scope, depth + 1, inner);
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
      const e = this.int(lambdaScope(scope, [x]), 2);
      this.line(depth, `let ${name} = fn(${x}: i32)`, `const ${name} = (${x}) => {`);
      this.line(depth + 1, `${v.name} += ${e.i}`, `${v.name} = (${v.name} + ${e.j}) | 0;`);
      if (this.chance(0.4)) {
        // It may call itself, a few times at most.
        this.line(depth + 1, `if (${x} & 7) > 0`, `if ((${x} & 7) > 0) {`);
        this.line(depth + 2, `${name}((${x} & 7) - 1)`, `${name}((${x} & 7) - 1); }`);
        if (this.chance(0.5)) this.line(depth + 1, `${v.name} ^= ${x}`, `${v.name} ^= ${x};`);
      }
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
      const target = muts.length ? this.pick(muts) : null;
      if (target && this.chance(0.25)) {
        // if let as an expression: the name alone stands for Some(name).
        const some = this.int({ ...scope, ints: [...scope.ints, { name: v, mut: false }] }, 2);
        const none = this.int(scope, 2);
        const pattern = this.chance(0.5) ? v : `Some(${v})`;
        this.line(depth, `${target.name} += if let ${pattern} = ${m}(${x.i}) then ${some.i} else ${none.i}`, `{ const ${tmp} = ${m}(${x.j}); if (${tmp} !== null) { const ${v} = ${tmp}; ${target.name} = (${target.name} + ${some.j}) | 0; } else { ${target.name} = (${target.name} + ${none.j}) | 0; } }`);
      } else if (this.chance(0.5)) {
        this.line(depth, `if let Some(${v}) = ${m}(${x.i})`, `{ const ${tmp} = ${m}(${x.j}); if (${tmp} !== null) { const ${v} = ${tmp};`);
        this.block({ ...scope, ints: [...scope.ints, { name: v, mut: false }] }, depth + 1, 1 + this.below(2), flags);
        this.line(depth, "else", "} else {");
        this.block(scope, depth + 1, 1, flags);
        this.line(depth, "", "} }");
        this.indy.pop();
      } else {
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

  // i64 and f64 locals, compound updates, and stores to memory.
  statementMore(choice, scope, depth, flags) {
    const muts = scope.ints.filter((v) => v.mut);
    if (choice === 45 || choice === 46) {
      const float = choice === 46;
      const mut = this.chance(0.5);
      const name = this.fresh(float ? "fl" : "w");
      const e = float ? this.float(scope, 3) : this.wide(scope, 3);
      this.line(depth, `${mut ? "mut" : "let"} ${name} = ${e.i}`, `let ${name} = ${e.j};`);
      (float ? scope.floats : scope.wides).push({ name, mut });
      return;
    }
    const mutWides = scope.wides.filter((v) => v.mut);
    if (choice === 47 && mutWides.length) {
      const v = this.pick(mutWides);
      const op = this.pick(["=", "+=", "-=", "*=", "^=", "&=", "|=", "<<=", ">>=", "/=", "%="]);
      if (op === "<<=" || op === ">>=") {
        const k = this.below(64);
        this.line(depth, `${v.name} ${op} ${k}`, `${v.name} = W(${v.name} ${op.slice(0, -1)} ${k}n);`);
      } else if (op === "/=" || op === "%=") {
        const k = this.pick([3, 10, -7, 256]);
        this.line(depth, `${v.name} ${op} ${k < 0 ? `(${k})` : k}`, `${v.name} = ${v.name} ${op[0]} ${k}n;`);
      } else {
        const e = this.wide(scope, 2);
        this.line(depth, `${v.name} ${op} ${e.i}`, op === "=" ? `${v.name} = ${e.j};` : `${v.name} = W(${v.name} ${op.slice(0, -1)} ${e.j});`);
      }
      return;
    }
    const mutFloats = scope.floats.filter((v) => v.mut);
    if (choice === 48 && mutFloats.length) {
      const v = this.pick(mutFloats);
      const op = this.pick(["=", "+=", "-=", "*=", "/=", "%="]);
      const e = this.float(scope, 2);
      this.line(depth, `${v.name} ${op} ${e.i}`, op === "=" ? `${v.name} = ${e.j};` : `${v.name} = ${v.name} ${op[0]} ${e.j};`);
      return;
    }
    if (choice === 49 && muts.length) {
      // i32 compound updates the rest of the generator leaves out.
      const v = this.pick(muts);
      const op = this.pick(["/=", "%=", ">>=", ">>>=", "&="]);
      if (op === "/=" || op === "%=") {
        const k = this.pick([3, 7, 16, -5, 1000]);
        this.line(depth, `${v.name} ${op} ${k < 0 ? `(${k})` : k}`, op === "/=" ? `${v.name} = div(${v.name}, ${k});` : `${v.name} = (${v.name} % ${k}) | 0;`);
      } else {
        const e = this.int(scope, 2);
        this.line(depth, `${v.name} ${op} ${e.i}`, `${v.name} = (${v.name} ${op.slice(0, -1)} ${e.j}) | 0;`);
      }
      return;
    }
    if (choice === 50) {
      const a = this.int(scope, 2);
      const kind = this.pick(["i32", "u8", "i8", "u16", "i16", "i64", "f64", "view"]);
      if (kind === "i64") {
        const w = this.wide(scope, 2);
        this.line(depth, `store_i64((${a.i} & 511) * 8, ${w.i})`, `mem.setBigInt64((${a.j} & 511) * 8, ${w.j}, true);`);
      } else if (kind === "f64") {
        const f = this.float(scope, 2);
        this.line(depth, `store_f64((${a.i} & 511) * 8, canon(${f.i}))`, `mem.setFloat64((${a.j} & 511) * 8, canon(${f.j}), true);`);
      } else {
        const x = this.int(scope, 2);
        if (kind === "i32") this.line(depth, `store_i32((${a.i} & 1023) * 4, ${x.i})`, `mem.setInt32((${a.j} & 1023) * 4, ${x.j}, true);`);
        else if (kind === "view" && this.chance(0.4)) this.line(depth, `view_i32(1024)[(${a.i} & 255) - 200] = ${x.i}`, `mem.setInt32(1024 + ((${a.j} & 255) - 200) * 4, ${x.j}, true);`);
        else if (kind === "view") this.line(depth, `view_i32(0)[${a.i} & 1023] = ${x.i}`, `mem.setInt32((${a.j} & 1023) * 4, ${x.j}, true);`);
        else {
          const setter = { u8: "Uint8", i8: "Int8", u16: "Uint16", i16: "Int16" }[kind];
          this.line(depth, `store_${kind}(${a.i} & 4095, ${x.i})`, `mem.set${setter}(${a.j} & 4095, ${x.j}, true);`);
        }
      }
      return;
    }
    if (flags.inHelper) return;
    if (choice === 51) {
      const w = this.wide(scope, 3);
      if (this.chance(0.3)) this.line(depth, `print(u64(${w.i}))`, `print(U(${w.j}));`);
      else this.line(depth, `print(${w.i})`, `print(${w.j});`);
      return;
    }
    const f = this.float(scope, 3);
    this.line(depth, `print(${f.i})`, `print(${f.j});`);
  }

  // --- the whole program ------------------------------------------------------

  build() {
    const empty = emptyScope();
    this.line(0, "memory 1", null);
    this.line(0, "", null);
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
    for (const text of FEATURE_INDY) this.line(0, text, null);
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
    // Wasm leaves the sign and payload of a computed NaN to the engine, so
    // a NaN is replaced before its bits reach memory, where load_i64 sees them.
    this.line(0, "fn canon(x: f64) -> f64", null);
    this.line(1, "if x != x then 0.5 else x", null);
    this.line(0, "", null);
    this.js.push("const canon = (x) => (Number.isNaN(x) ? 0.5 : x);");
    this.line(0, "fn odd(n: i32) -> bool", null);
    this.line(1, "(n & 1) != 0", null);
    this.line(0, "", null);
    this.js.push("const odd = (n) => (n & 1) !== 0;");
    this.line(0, "fn twice[T](f: fn(T) -> T, x: T) -> T", null);
    this.line(1, "f(f(x))", null);
    this.line(0, "", null);
    this.js.push("const twice = (f, x) => f(f(x));");
    // Const tables, read at indices known only at run time, and passed to a
    // function that writes into the copy it gets.
    const ints = Array.from({ length: 8 }, () => this.pick([0, 1, 7, -1, -100, 255, 1000003, 2147483647, -2147483647, 65535]));
    const floats = Array.from({ length: 4 }, () => this.pick([0.5, -2.25, 1000.125, 0, -0.75, 3]));
    this.line(0, `const TAB: i32[] = [${ints.join(", ")}]`, `const TAB = [${ints.join(", ")}];`);
    this.line(0, `const TABF: f64[] = [${floats.map((f) => (Number.isInteger(f) ? `${f}.0` : String(f))).join(", ")}]`, `const TABF = [${floats.join(", ")}];`);
    this.line(0, "", null);
    this.line(0, "fn poke(a: i32[], v: i32) -> i32", "const poke = (a, v) => (v + a.length) | 0;");
    this.line(1, "a[0] = v", null);
    this.line(1, "a[0] + a.len", null);
    this.line(0, "", null);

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

    // Sometimes the helpers live in a module, with a const, a counter that
    // main changes, and a private function only they can call.
    if (this.chance(T.module)) {
      this.lib = "lib";
      const k = this.literal();
      this.line(0, "module lib", null);
      this.base = 1;
      this.inLib = true;
      this.line(0, `pub const K: i32 = ${k.i}`, `const lib_K = ${k.j};`);
      this.line(0, "pub mut ticks: i32 = 0", "let lib_ticks = 0;");
      this.line(0, "", null);
      this.line(0, "fn mix(n: i32) -> i32", "function lib_mix(n) {");
      this.line(1, "(n ^ K) * 31 + ticks", "return (Math.imul(n ^ lib_K, 31) + lib_ticks) | 0;");
      this.line(0, "", "}");
      this.line(0, "pub fn bump(n: i32) -> i32", "function lib_bump(n) {");
      this.line(1, "ticks += n", "lib_ticks = (lib_ticks + n) | 0;");
      this.line(1, "ticks", "return lib_ticks;");
      this.line(0, "", "}");
    }
    // Small functions the optimizer inlines, each calling only those before it.
    for (let h = this.below(4); h >= 0; h--) {
      const name = this.fresh("f");
      const params = ["a", "b"].slice(0, 1 + this.below(2));
      this.line(0, `${this.lib ? "pub " : ""}fn ${name}(${params.map((p) => `${p}: i32`).join(", ")}) -> i32`, `function ${name}(${params.join(", ")}) {`);
      const inner = { ...emptyScope(), ints: params.map((p) => ({ name: p, mut: false })) };
      // mut a = a: a parameter copied under its own name.
      if (this.chance(0.3)) {
        const p = this.pick(inner.ints);
        const k = this.below(3);
        this.line(1, `mut ${p.name} = ${p.name}${k ? ` + ${k}` : ""}`, `${p.name} = (${p.name} + ${k}) | 0;`);
        p.mut = true;
      }
      for (let n = this.below(3); n > 0; n--) {
        const v = this.fresh("v");
        const e = this.int(inner, 2);
        const mut = this.chance(0.4);
        this.line(1, `${mut ? "mut" : "let"} ${v} = ${e.i}`, `let ${v} = ${e.j};`);
        inner.ints.push({ name: v, mut });
      }
      // Some have control flow: branches, loops, and early returns. Inside
      // the module, a counting loop instead.
      if (this.inLib) {
        if (this.chance(0.5)) {
          const acc = this.fresh("acc");
          const i = this.fresh("i");
          const n = this.libInt(inner, 1);
          this.line(1, `mut ${acc} = 0`, `let ${acc} = 0;`);
          this.line(1, `for ${i} in 0..(${n.i} & 7)`, `for (let ${i} = 0; ${i} < (${n.j} & 7); ${i}++) {`);
          const e = this.libInt({ ...inner, ints: [...inner.ints, { name: i, mut: false }, { name: acc, mut: false }] }, 2);
          this.line(2, `${acc} = ${e.i}`, `${acc} = ${e.j};`);
          this.line(1, "", "}");
          this.indy.pop();
          inner.ints.push({ name: acc, mut: false });
        }
      } else {
        for (let n = this.chance(0.5) ? this.below(4) : 0; n > 0; n--) this.statement(inner, 1, { inHelper: true, inLoop: false });
      }
      this.helperTail(inner);
      this.line(0, "", "}");
      this.helpers.push({ name, params });
    }
    this.base = 0;
    this.inLib = false;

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
    // Some have arena slices of several element types.
    if (this.chance(T.slicesProgram)) {
      this.line(1, "if not arena_init(1)", null);
      this.line(2, "return", null);
      for (const [kind, length, array] of [["i32", 64, "Int32Array"], ["u8", 64, "Uint8Array"], ["i16", 64, "Int16Array"], ["i64", 32, "BigInt64Array"], ["f64", 32, "Float64Array"], ["f32", 32, "Float32Array"]]) {
        if (!this.chance(T.sliceKind)) continue;
        const name = this.fresh("s");
        this.line(1, `let ${name} = arena_${kind}(${length})`, `const ${name} = new ${array}(${length});`);
        start.slices.push({ name, kind, length });
        // Varied contents, negative values included, so loads are not all zero.
        if (this.chance(0.8)) {
          const i = this.fresh("i");
          const fill = {
            i32: [`${i} * (-1640531535)`, `Math.imul(${i}, -1640531535)`],
            u8: [`${i} * 37`, `${i} * 37`],
            i16: [`${i} * 3001`, `${i} * 3001`],
            i64: [`i64(${i}) * i64(-7046029254386353131)`, `W(BigInt(${i}) * -7046029254386353131n)`],
            f64: [`f64(${i}) * 1.5 - 20.0`, `${i} * 1.5 - 20.0`],
            f32: [`f32(${i}) * f32(0.7) - f32(9.0)`, `Math.fround(Math.fround(${i} * Math.fround(0.7)) - 9)`],
          }[kind];
          this.line(1, `for ${i} in 0..${name}.len`, `for (let ${i} = 0; ${i} < ${length}; ${i}++) {`);
          this.line(2, `${name}[${i}] = ${fill[0]}`, `${name}[${i}] = ${fill[1]};`);
          this.line(1, "", "}");
          this.indy.pop();
        }
      }
    }
    // Some use integer vectors, in main only.
    this.simd = this.chance(T.simdProgram);
    this.block(start, 1, 6 + this.below(10));
    this.line(0, "", "}");
    this.indy.pop();
    this.js.push("try { main(); } catch (e) { if (!(e instanceof Panic)) throw e; out.push(`panic: ${e.message}`); }");
    return { indy: this.indy.join("\n") + "\n", js: PRELUDE + FEATURE_JS + "\n" + this.js.join("\n") + "\nreturn out;" };
  }
}

Object.assign(Program.prototype, featureMethods);
