// Every SIMD builtin, checked lane by lane against a JavaScript model.
// The test reads the compiler's own table, so a new builtin without a
// model here fails instead of going untested. Each builtin gets one
// exported function: its vector arguments come from memory that the test
// fills with edge values, and its result goes back to memory or is returned.
import assert from "node:assert/strict";
import { compile, instantiateIndy } from "../src/indy.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The table in selfhost/simd.indy, printed by a program that imports it.
const printed = [];
const printer = compile(`
from simd import SIMD_BUILTINS, shapes
from types import Type, type_name

fn main()
  for name, b in SIMD_BUILTINS
    let params = b.params.map(fn(t) => type_name(t)).join(",")
    print("\\{name} \\{b.op} \\{params} \\{type_name(b.ret)} \\{b.loads} \\{b.lanes} \\{b.slices.join(",")} \\{b.lane} \\{b.any_vector} \\{b.shuffle}")
  for s in shapes()
    print("shape \\{s.name} \\{s.mask}")
`, { file: fileURLToPath(new URL("../selfhost/print_simd.indy", import.meta.url)), readFile: (path) => readFileSync(path, "utf8") });
(await instantiateIndy(printer.bytes, (line) => printed.push(line.split(" ")))).exports.main();
const SIMD_BUILTINS = new Map();
const SHAPES = [];
const MASKS = [];
const list = (text) => (text ? text.split(",") : []);
for (const [name, op, params, ret, loads, lanes, slices, lane, anyVector, shuffle] of printed) {
  if (name === "shape") {
    SHAPES.push(op);
    MASKS.push(params);
  } else {
    SIMD_BUILTINS.set(name, {
      op: op || null, params: list(params).map((kind) => ({ kind })), returnType: { kind: ret },
      memory: loads === "true", lanes: Number(lanes), slices: list(slices), lane: lane === "true", anyVector: anyVector === "true", shuffle: shuffle === "true",
    });
  }
}

const LANE_ARRAYS = {
  i8x16: [Int8Array, Uint8Array, 8],
  i16x8: [Int16Array, Uint16Array, 16],
  i32x4: [Int32Array, Uint32Array, 32],
  i64x2: [BigInt64Array, BigUint64Array, 64],
  f32x4: [Float32Array, Float32Array, 32],
  f64x2: [Float64Array, Float64Array, 64],
};
const MASK_SHAPE = { mask8x16: "i8x16", mask16x8: "i16x8", mask32x4: "i32x4", mask64x2: "i64x2" };
const shapeOf = (kind) => MASK_SHAPE[kind] ?? kind;

// --- Inputs -----------------------------------------------------------

let seed = 12345;
const random = () => {
  seed = (seed * 1103515245 + 12345) >>> 0;
  return seed / 2 ** 32;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const FLOATS = [NaN, -Infinity, Infinity, -0, 0, 0.5, -0.5, 1.5, 2.5, -2.5, 3, -7.25, 1e10, -3e9, 4294967296, 2147483647.5, 1e-40, 0.1];
function laneValue(shape, kind) {
  const bits = LANE_ARRAYS[shape][2];
  if (shape.startsWith("f")) return random() < 0.7 ? pick(FLOATS) : (random() - 0.5) * 2 ** Math.floor(random() * 40);
  if (bits === 64) {
    const edges = [0n, 1n, -1n, 2n ** 63n - 1n, -(2n ** 63n), 7n, -300n, 2n ** 32n];
    return random() < 0.5 ? pick(edges) : BigInt.asIntN(64, BigInt(Math.floor(random() * 2 ** 32)) * BigInt(Math.floor(random() * 2 ** 32)));
  }
  const max = 2 ** (bits - 1);
  // A mask input is a lane that is zero or not.
  if (kind === "mask") return random() < 0.5 ? 0 : 1;
  const edges = [0, 1, -1, max - 1, -max, 2, -2, 3, 100, -100, 127, -128, 255, 32767, -32768, 65535];
  return random() < 0.5 ? pick(edges) : Math.floor((random() - 0.5) * 2 * max);
}

function vectorInput(kind) {
  const shape = shapeOf(kind);
  const [Signed] = LANE_ARRAYS[shape];
  const lanes = new Signed(16 / Signed.BYTES_PER_ELEMENT);
  for (let i = 0; i < lanes.length; i++) lanes[i] = laneValue(shape, kind === shape ? "value" : "mask");
  const bytes = new Uint8Array(lanes.buffer);
  if (kind === shape) return bytes;
  // The test builds a mask with a comparison against zero: every bit of a lane is set or none is.
  const mask = new Signed(16 / Signed.BYTES_PER_ELEMENT);
  for (let i = 0; i < lanes.length; i++) mask[i] = lanes[i] ? (shape === "i64x2" ? -1n : -1) : (shape === "i64x2" ? 0n : 0);
  return { bytes, mask: new Uint8Array(mask.buffer) };
}

function scalarInput(type, shape, role) {
  if (role === "shift") return pick([0, 1, 3, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, -1, 100]);
  if (type.kind === "i64") return laneValue("i64x2");
  if (type.kind === "f32" || type.kind === "f64") return laneValue("f64x2");
  // An i32 lane of a narrow shape keeps the low bits, so try values past its range too.
  return random() < 0.3 ? pick([200, -129, 70000, -70000, 2 ** 31 - 1]) : laneValue(shape === "i8x16" || shape === "i16x8" ? shape : "i32x4");
}

// --- The JavaScript model ---------------------------------------------

const lanesOf = (shape, bytes, unsigned = false) => new LANE_ARRAYS[shape][unsigned ? 1 : 0](bytes.slice().buffer);
const blank = (shape) => new LANE_ARRAYS[shape][0](16 / LANE_ARRAYS[shape][0].BYTES_PER_ELEMENT);
const bytesOf = (lanes) => new Uint8Array(lanes.buffer);

function lanewise(shape, inputs, f, { unsigned = false } = {}) {
  const args = inputs.map((bytes) => lanesOf(shape, bytes, unsigned));
  const out = blank(shape);
  for (let i = 0; i < out.length; i++) out[i] = f(...args.map((lanes) => lanes[i]));
  return bytesOf(out);
}

function maskwise(shape, inputs, test, unsigned = false) {
  const wide = shape === "i64x2" || shape === "f64x2";
  const resultShape = { f32x4: "i32x4", f64x2: "i64x2" }[shape] ?? shape;
  const args = inputs.map((bytes) => lanesOf(shape, bytes, unsigned));
  const out = blank(resultShape);
  for (let i = 0; i < out.length; i++) out[i] = test(...args.map((lanes) => lanes[i])) ? (wide ? -1n : -1) : (wide ? 0n : 0);
  return bytesOf(out);
}

const roundEven = (x) => {
  if (!Number.isFinite(x)) return x;
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : Object.is(r, 0) && x < 0 ? -0 : r;
};
const saturate = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const truncSat = (x, lo, hi) => (Number.isNaN(x) ? 0 : saturate(Math.trunc(x), lo, hi));
const range = (bits, unsigned) => (unsigned ? [0, 2 ** bits - 1] : [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1]);
const wrap = (shape, x) => (shape === "i64x2" ? BigInt.asIntN(64, x) : x);
const bitwise = (inputs, f) => {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = f(...inputs.map((b) => b[i]));
  return out;
};

/** A check that each lane of the result passes accept(lane, i): for relaxed ops, which allow more than one answer. */
const eachLane = (shape, accept) => (actual) => [...lanesOf(shape, actual)].every((x, i) => accept(x, i));
const sameFloat = (x, y) => (Number.isNaN(x) && Number.isNaN(y)) || Object.is(x, y);
/** Whether two floats are within n units in the last place. */
function nearFloat(shape, x, y, n) {
  if (sameFloat(x, y)) return true;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const [Float, Int] = shape === "f32x4" ? [Float32Array, Int32Array] : [Float64Array, BigInt64Array];
  const bits = new Int(new Float([x, y]).buffer);
  const distance = BigInt(bits[0]) - BigInt(bits[1]);
  return (distance < 0n ? -distance : distance) <= BigInt(n) && Math.sign(x) === Math.sign(y);
}
/** a * b + c rounded once, close enough to tell it from the twice-rounded answer. */
function fusedMultiplyAdd(shape, a, b, c) {
  if (shape === "f32x4") return Math.fround(a * b + c);
  // Dekker: a * b is exactly p + e, so the sum is close to correctly rounded.
  const p = a * b;
  if (!Number.isFinite(p)) return p + c;
  const split = (x) => {
    const t = 134217729 * x;
    const hi = t - (t - x);
    return [hi, x - hi];
  };
  const [ah, al] = split(a);
  const [bh, bl] = split(b);
  const e = ah * bh - p + ah * bl + al * bh + al * bl;
  const sum = p + c;
  const bp = sum - p;
  const t = p - (sum - bp) + (c - bp);
  return sum + (t + e);
}

function relaxed(op, v) {
  const [shape, name] = op.split(".");
  switch (name) {
    case "relaxed_madd":
    case "relaxed_nmadd": {
      const [a, b, c] = v.map((bytes) => lanesOf(shape, bytes));
      const round = shape === "f32x4" ? Math.fround : (x) => x;
      const sign = name === "relaxed_madd" ? 1 : -1;
      return eachLane(shape, (x, i) => {
        const twice = round(round(sign * a[i] * b[i]) + c[i]);
        return sameFloat(x, twice) || nearFloat(shape, x, fusedMultiplyAdd(shape, sign * a[i], b[i], c[i]), 2);
      });
    }
    case "relaxed_min":
    case "relaxed_max": {
      const [a, b] = v.map((bytes) => lanesOf(shape, bytes));
      const exact = name === "relaxed_min" ? Math.min : Math.max;
      return eachLane(shape, (x, i) => {
        if (Number.isNaN(a[i]) || Number.isNaN(b[i]) || (a[i] === 0 && b[i] === 0)) return Number.isNaN(x) || Object.is(x, a[i]) || Object.is(x, b[i]);
        return Object.is(x, exact(a[i], b[i]));
      });
    }
    case "relaxed_swizzle":
      return (actual) => [...actual].every((x, i) => {
        const lane = v[1][i];
        if (lane < 16) return x === v[0][lane];
        if (lane >= 128) return x === 0;
        return x === 0 || x === v[0][lane % 16];
      });
    case "relaxed_trunc_f32x4_s":
    case "relaxed_trunc_f32x4_u":
    case "relaxed_trunc_f64x2_s_zero":
    case "relaxed_trunc_f64x2_u_zero": {
      const from = lanesOf(name.includes("f32x4") ? "f32x4" : "f64x2", v[0]);
      const unsigned = name.includes("_u");
      const [lo, hi] = range(32, unsigned);
      return (actual) => [...lanesOf("i32x4", actual, unsigned)].every((x, i) => {
        if (i >= from.length) return x === 0;
        const t = Math.trunc(from[i]);
        return Number.isNaN(t) || t < lo || t > hi || x === t;
      });
    }
    case "relaxed_q15mulr_s": {
      const [a, b] = v.map((bytes) => lanesOf("i16x8", bytes));
      return eachLane("i16x8", (x, i) => (a[i] === -32768 && b[i] === -32768 ? x === 32767 || x === -32768 : x === saturate((a[i] * b[i] + 0x4000) >> 15, -32768, 32767)));
    }
    case "relaxed_dot_i8x16_i7x16_s":
    case "relaxed_dot_i8x16_i7x16_add_s": {
      const a = lanesOf("i8x16", v[0]);
      const b = lanesOf("i8x16", v[1]);
      const group = shape === "i16x8" ? 2 : 4;
      const add = shape === "i32x4" ? lanesOf("i32x4", v[2]) : null;
      return eachLane(shape, (x, i) => {
        let sum = add ? add[i] : 0;
        for (let j = i * group; j < (i + 1) * group; j++) {
          // A lane of b past 127 is read signed or unsigned, by machine.
          if (b[j] < 0) return true;
          sum += a[j] * b[j];
        }
        return x === (shape === "i16x8" ? sum : sum | 0);
      });
    }
  }
  throw new Error(`no model for ${op}`);
}

/** The result of the instruction op: bytes for a vector, or a number. */
function model(op, args, spec) {
  const [shape, name] = op.split(".");
  const v = args.filter((a) => a instanceof Uint8Array);
  const bits = LANE_ARRAYS[shape]?.[2];
  const big = shape === "i64x2";
  const float = shape === "f32x4" || shape === "f64x2";
  const round = shape === "f32x4" ? Math.fround : (x) => x;
  switch (op) {
    case "v128.and": return bitwise(v, (a, b) => a & b);
    case "v128.or": return bitwise(v, (a, b) => a | b);
    case "v128.xor": return bitwise(v, (a, b) => a ^ b);
    case "v128.andnot": return bitwise(v, (a, b) => a & ~b);
    case "v128.not": return bitwise(v, (a) => ~a);
    case "v128.bitselect": return bitwise(v, (a, b, c) => (a & c) | (b & ~c));
    case "v128.any_true": return v[0].some((b) => b) ? 1 : 0;
    case "i8x16.popcnt": return lanewise("i8x16", v, (a) => [...a.toString(2)].filter((d) => d === "1").length, { unsigned: true });
    case "i8x16.shuffle": {
      const both = [...v[0], ...v[1]];
      return Uint8Array.from(args.slice(2), (lane) => both[lane]);
    }
    case "i8x16.swizzle": return Uint8Array.from(v[1], (s) => (s < 16 ? v[0][s] : 0));
    case "i32x4.dot_i16x8_s": {
      const a = lanesOf("i16x8", v[0]);
      const b = lanesOf("i16x8", v[1]);
      const out = blank("i32x4");
      for (let i = 0; i < 4; i++) out[i] = a[2 * i] * b[2 * i] + a[2 * i + 1] * b[2 * i + 1];
      return bytesOf(out);
    }
    case "f32x4.convert_i32x4_s": return bytesOf(Float32Array.from(lanesOf("i32x4", v[0])));
    case "f32x4.convert_i32x4_u": return bytesOf(Float32Array.from(lanesOf("i32x4", v[0], true)));
    case "i32x4.trunc_sat_f32x4_s": return bytesOf(Int32Array.from(lanesOf("f32x4", v[0]), (x) => truncSat(x, ...range(32, false))));
    case "i32x4.trunc_sat_f32x4_u": return bytesOf(Uint32Array.from(lanesOf("f32x4", v[0]), (x) => truncSat(x, ...range(32, true))));
    case "f64x2.convert_low_i32x4_s": return bytesOf(Float64Array.from(lanesOf("i32x4", v[0]).slice(0, 2)));
    case "f64x2.promote_low_f32x4": return bytesOf(Float64Array.from(lanesOf("f32x4", v[0]).slice(0, 2)));
    case "f32x4.demote_f64x2_zero": return bytesOf(Float32Array.from([...lanesOf("f64x2", v[0]), 0, 0]));
    case "i32x4.trunc_sat_f64x2_s_zero": return bytesOf(Int32Array.from([...lanesOf("f64x2", v[0]), 0, 0], (x) => truncSat(x, ...range(32, false))));
    case "i32x4.trunc_sat_f64x2_u_zero": return bytesOf(Uint32Array.from([...lanesOf("f64x2", v[0]), 0, 0], (x) => truncSat(x, ...range(32, true))));
    case "f64x2.convert_low_i32x4_u": return bytesOf(Float64Array.from(lanesOf("i32x4", v[0], true).slice(0, 2)));
    case "i16x8.q15mulr_sat_s": return lanewise("i16x8", v, (a, b) => saturate((a * b + 0x4000) >> 15, -32768, 32767));
    case "f32x4.pmin":
    case "f64x2.pmin": return lanewise(shape, v, (a, b) => (b < a ? b : a));
    case "f32x4.pmax":
    case "f64x2.pmax": return lanewise(shape, v, (a, b) => (a < b ? b : a));
  }
  if (name.startsWith("relaxed_")) {
    // Lanes of a mask are all ones or all zeros: exactly a bitselect.
    if (name === "relaxed_laneselect") return bitwise(v, (a, b, c) => (a & c) | (b & ~c));
    return relaxed(op, v);
  }
  const unsigned = name.endsWith("_u");
  const base = name.replace(/_[su]$/, "");
  const extend = /^extend_(low|high)_(i\w+)$/.exec(base);
  if (extend) {
    const from = lanesOf(extend[2], v[0], unsigned);
    const out = blank(shape);
    const start = extend[1] === "low" ? 0 : out.length;
    for (let i = 0; i < out.length; i++) out[i] = big ? BigInt(from[start + i]) : from[start + i];
    return bytesOf(out);
  }
  const extmul = /^extmul_(low|high)_(i\w+)$/.exec(base);
  if (extmul) {
    const [a, b] = v.map((bytes) => lanesOf(extmul[2], bytes, unsigned));
    const out = blank(shape);
    const start = extmul[1] === "low" ? 0 : out.length;
    for (let i = 0; i < out.length; i++) out[i] = big ? BigInt(a[start + i]) * BigInt(b[start + i]) : a[start + i] * b[start + i];
    return bytesOf(out);
  }
  const pairwise = /^extadd_pairwise_(i\w+)$/.exec(base);
  if (pairwise) {
    const from = lanesOf(pairwise[1], v[0], unsigned);
    const out = blank(shape);
    for (let i = 0; i < out.length; i++) out[i] = from[2 * i] + from[2 * i + 1];
    return bytesOf(out);
  }
  const narrow = /^narrow_(i\w+)$/.exec(base);
  if (narrow) {
    const wide = [...lanesOf(narrow[1], v[0]), ...lanesOf(narrow[1], v[1])];
    const out = new LANE_ARRAYS[shape][unsigned ? 1 : 0](wide.length);
    for (let i = 0; i < wide.length; i++) out[i] = saturate(wide[i], ...range(bits, unsigned));
    return bytesOf(out);
  }
  const scalar = args.find((a) => !(a instanceof Uint8Array));
  switch (base) {
    case "splat": {
      const out = blank(shape);
      return bytesOf(out.fill(big ? BigInt.asIntN(64, scalar) : scalar));
    }
    case "extract_lane": {
      const lanes = lanesOf(shape, v[0], unsigned);
      return lanes[args[1]];
    }
    case "replace_lane": {
      const lanes = lanesOf(shape, v[0]);
      lanes[args[1]] = args[2];
      return bytesOf(lanes);
    }
    case "load":
    case "store":
      return v[0];
    case "add": return lanewise(shape, v, (a, b) => (big ? wrap(shape, a + b) : round(a + b)));
    case "sub": return lanewise(shape, v, (a, b) => (big ? wrap(shape, a - b) : round(a - b)));
    case "mul": return lanewise(shape, v, (a, b) => (big ? wrap(shape, a * b) : shape === "i32x4" ? Math.imul(a, b) : round(a * b)));
    case "div": return lanewise(shape, v, (a, b) => round(a / b));
    case "neg": return lanewise(shape, v, (a) => (big ? wrap(shape, -a) : -a));
    case "abs": return lanewise(shape, v, (a) => (big ? wrap(shape, a < 0n ? -a : a) : Math.abs(a)));
    case "sqrt": return lanewise(shape, v, (a) => round(Math.sqrt(a)));
    case "floor": return lanewise(shape, v, Math.floor);
    case "ceil": return lanewise(shape, v, Math.ceil);
    case "trunc": return lanewise(shape, v, Math.trunc);
    case "nearest": return lanewise(shape, v, roundEven);
    case "min": return lanewise(shape, v, (a, b) => (float ? Math.min(a, b) : a < b ? a : b), { unsigned });
    case "max": return lanewise(shape, v, (a, b) => (float ? Math.max(a, b) : a > b ? a : b), { unsigned });
    case "add_sat": return lanewise(shape, v, (a, b) => saturate(a + b, ...range(bits, unsigned)), { unsigned });
    case "sub_sat": return lanewise(shape, v, (a, b) => saturate(a - b, ...range(bits, unsigned)), { unsigned });
    case "avgr": return lanewise(shape, v, (a, b) => (a + b + 1) >> 1, { unsigned: true });
    case "eq": return maskwise(shape, v, (a, b) => a === b);
    case "ne": return maskwise(shape, v, (a, b) => a !== b);
    case "lt": return maskwise(shape, v, (a, b) => a < b, unsigned);
    case "le": return maskwise(shape, v, (a, b) => a <= b, unsigned);
    case "gt": return maskwise(shape, v, (a, b) => a > b, unsigned);
    case "ge": return maskwise(shape, v, (a, b) => a >= b, unsigned);
    case "shl":
    case "shr": {
      const count = ((scalar % bits) + bits) % bits;
      return lanewise(shape, v, (a) => {
        if (big) return name === "shl" ? a << BigInt(count) : a >> BigInt(count);
        if (name === "shl") return a << count;
        return unsigned ? a >>> count : a >> count;
      }, { unsigned });
    }
    case "all_true": return lanesOf(shape, v[0]).every((a) => a !== (big ? 0n : 0)) ? 1 : 0;
    case "bitmask": return [...lanesOf(shape, v[0])].reduce((m, a, i) => m | ((a < 0 ? 1 : 0) << i), 0);
  }
  throw new Error(`no model for ${op} (${spec.name})`);
}

// --- Indy source, one function per builtin --------------------------------

const SLOT_SLICE = { i8x16: "i8", i16x8: "i16", i32x4: "i32", i64x2: "i64", f32x4: "f32", f64x2: "f64" };

const sliceOf = (shape, type = SLOT_SLICE[shape]) => `arena_${type}(${16 / (LANE_ARRAYS[shape][2] / 8)})`;

function plan(name, spec) {
  const shape = name.slice(0, name.indexOf("_"));
  const lines = ["  arena_reset()"];
  if (spec.memory) {
    // Through memory and back: a load from, or a store to, each slice type it accepts.
    const variant = spec.slices[Math.floor(random() * spec.slices.length)];
    lines.push(`  let s0 = ${sliceOf(shape, spec.op === "v128.load" ? variant : undefined)}`);
    lines.push(`  let out = ${sliceOf(shape, spec.op === "v128.store" ? variant : undefined)}`);
    lines.push(`  ${shape}_store(out, 0, ${shape}_load(s0, 0))`);
    return { lines, params: [], roles: [{ role: "vector", kind: shape }], returns: null, result: "vector", slots: 1 };
  }
  let slots = 0;
  const params = [];
  const callArgs = [];
  const roles = [];
  spec.params.forEach((type, i) => {
    if (type.kind in LANE_ARRAYS || type.kind in MASK_SHAPE) {
      const kind = spec.anyVector ? pick(Object.keys(LANE_ARRAYS)) : type.kind;
      const vectorShape = shapeOf(kind);
      const slot = `s${slots++}`;
      lines.push(`  let ${slot} = ${sliceOf(vectorShape)}`);
      // A mask comes from comparing a vector with zero.
      callArgs.push(kind === vectorShape ? `${vectorShape}_load(${slot}, 0)` : `${vectorShape}_ne(${vectorShape}_load(${slot}, 0), ${vectorShape}_splat(0))`);
      roles.push({ role: "vector", kind });
    } else if ((spec.lane && i === 1) || (spec.shuffle && i >= 2)) {
      const lane = Math.floor(random() * (spec.shuffle ? 32 : spec.lanes));
      callArgs.push(String(lane));
      roles.push({ role: "literal", value: lane });
    } else {
      params.push(`p${i}: ${type.kind}`);
      callArgs.push(`p${i}`);
      roles.push({ role: /_sh[lr]/.test(name) ? "shift" : "scalar", type });
    }
  });
  const call = `${name}(${callArgs.join(", ")})`;
  const result = spec.returnType.kind;
  if (result in LANE_ARRAYS || result in MASK_SHAPE) {
    lines.push(`  let out = arena_i8(16)`);
    lines.push(`  i8x16_store(out, 0, i8x16_bits(${call}))`);
    return { lines, params, roles, returns: null, result: "vector", slots };
  }
  lines.push(`  ${call}`);
  return { lines, params, roles, returns: result, result: "scalar", slots };
}

const plans = new Map();
let source = "memory 1\n\nexport fn reserve() -> bool\n  arena_init(1)\n\nexport fn base() -> i32\n  arena_reset()\n  arena_i8(16).offset\n";
const exportName = (i) => `t${i}`;
[...SIMD_BUILTINS].forEach(([name, spec], i) => {
  const p = plan(name, { ...spec, name });
  plans.set(exportName(i), { name, spec, ...p });
  source += `\nexport fn ${exportName(i)}(${p.params.join(", ")})${p.returns ? ` -> ${p.returns}` : ""}\n${p.lines.join("\n")}\n`;
});

// --- Running it ------------------------------------------------------

function sameBytes(shape, actual, expected) {
  if (shape === "f32x4" || shape === "f64x2") {
    const a = lanesOf(shape, actual);
    const e = lanesOf(shape, expected);
    // A NaN's sign and payload are not fixed by Wasm: any NaN matches.
    return [...a].every((x, i) => (Number.isNaN(x) && Number.isNaN(e[i])) || Object.is(x, e[i]));
  }
  return actual.every((b, i) => b === expected[i]);
}

const TRIALS = 40;
for (const optimize of [false, true]) {
  const compiled = compile(source, { optimize });
  assert.ok(WebAssembly.validate(compiled.bytes));
  const { exports: wasm } = await instantiateIndy(compiled.bytes);
  assert.equal(wasm.reserve(), 1);
  const base = wasm.base();
  for (const [exported, p] of plans) {
    const { name, spec } = p;
    for (let trial = 0; trial < TRIALS; trial++) {
      const memory = new Uint8Array(wasm.memory.buffer, base, 16 * (p.slots + 1));
      memory.fill(0);
      const args = [];
      const jsArgs = [];
      let slot = 0;
      for (const role of p.roles) {
        if (role.role === "vector") {
          const input = vectorInput(role.kind);
          let bytes = input instanceof Uint8Array ? input : input.bytes;
          // The relaxed dot products are exact only while b's lanes fit in 7 bits: mostly keep them there.
          if (/relaxed_dot/.test(name) && slot === 1 && trial % 4 !== 0) bytes = bytes.map((b) => b & 0x7f);
          memory.set(bytes, 16 * slot++);
          args.push(input instanceof Uint8Array ? bytes : input.mask);
        } else if (role.role === "literal") args.push(role.value);
        else {
          const value = scalarInput(role.type, name.slice(0, name.indexOf("_")), role.role);
          const passed = role.type.kind === "f32" ? Math.fround(value) : value;
          args.push(passed);
          jsArgs.push(passed);
        }
      }
      const returned = wasm[exported](...jsArgs);
      const shape = name.slice(0, name.indexOf("_"));
      const op = spec.op ?? "bits";
      const label = `${name}${optimize ? " (optimized)" : ""}, inputs ${args.map((a) => (a instanceof Uint8Array ? `[${a}]` : String(a))).join(" ")}`;
      if (op === "bits") {
        assert.deepEqual([...memory.slice(16 * slot, 16 * slot + 16)], [...args[0]], label);
        continue;
      }
      let expected = model(op, args, { name });
      if (p.result === "vector") {
        const actual = memory.slice(16 * slot, 16 * slot + 16);
        const resultShape = spec.memory ? shape : shapeOf(spec.returnType.kind);
        if (typeof expected === "function") assert.ok(expected(actual), `${label}\n  got [${actual}], which is not an allowed answer`);
        else assert.ok(sameBytes(resultShape, actual, expected), `${label}\n  got      [${actual}]\n  expected [${expected}]`);
      } else {
        if (typeof expected === "number" && spec.returnType.kind === "f32") expected = Math.fround(expected);
        const ok = Number.isNaN(expected) ? Number.isNaN(returned) : Object.is(returned, expected);
        assert.ok(ok, `${label}\n  got ${returned}, expected ${expected}`);
      }
    }
  }
}

// Masks and every shape are covered: no builtin is left without a function.
assert.ok(SIMD_BUILTINS.size >= 296 && SHAPES.length === 6, `the table read from the compiler has ${SIMD_BUILTINS.size} builtins`);
assert.equal(plans.size, SIMD_BUILTINS.size);
for (const shape of SHAPES) assert.ok([...SIMD_BUILTINS.keys()].some((n) => n.startsWith(`${shape}_`)));
for (const mask of new Set(MASKS)) assert.ok(SIMD_BUILTINS.has(`${mask}_any`));
console.log(`all ${SIMD_BUILTINS.size} SIMD builtins agree with the JavaScript model, ${TRIALS} inputs each, plain and optimized`);
