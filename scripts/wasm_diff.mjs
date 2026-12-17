/**
 * Where two modules' bytes first differ, as text: the section, and for the
 * code section the function and its instructions side by side. The
 * instructions are read with src/wasm/ops.js, the table the assembler
 * writes them from, so this reads every instruction the compiler makes.
 * WABT cannot read GC types yet, so the comparison tests use this.
 */
import { OP_LIST, IMM } from "../src/wasm/ops.js";

const SECTION_NAMES = ["custom", "type", "import", "function", "table", "memory", "global", "export", "start", "element", "code", "data", "data count", "tag"];

const ops = new Map();
for (const op of OP_LIST) {
  const key = (code) => (op.prefix === null ? `${code}` : `${op.prefix}.${code}`);
  if (!ops.has(key(op.code))) ops.set(key(op.code), op);
  if (op.imm === IMM.CAST && !ops.has(key(op.code + 1))) ops.set(key(op.code + 1), { ...op, name: `${op.name} null` });
}

class Reader {
  constructor(bytes, at = 0, end = bytes.length) {
    this.b = bytes;
    this.at = at;
    this.end = end;
  }
  byte() {
    return this.b[this.at++];
  }
  u() {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const b = this.byte();
      result |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      if (!(b & 0x80)) return result;
    }
  }
  u32() {
    return Number(this.u());
  }
  s() {
    let result = 0n;
    let shift = 0n;
    let b;
    do {
      b = this.byte();
      result |= BigInt(b & 0x7f) << shift;
      shift += 7n;
    } while (b & 0x80);
    if (b & 0x40) result -= 1n << shift;
    return result;
  }
}

const HEAP = { 0x70: "func", 0x6f: "extern", 0x6e: "any", 0x6d: "eq", 0x6c: "i31", 0x6b: "struct", 0x6a: "array", 0x71: "none", 0x72: "noextern", 0x73: "nofunc", 0x74: "noexn", 0x69: "exn" };
const VAL = { 0x7f: "i32", 0x7e: "i64", 0x7d: "f32", 0x7c: "f64", 0x7b: "v128", 0x70: "funcref", 0x6f: "externref", 0x6e: "anyref", 0x6d: "eqref", 0x6c: "i31ref" };

function heapType(r) {
  const at = r.at;
  const b = r.byte();
  if (HEAP[b] && !(b & 0x80)) return HEAP[b];
  r.at = at;
  return `$${r.s()}`;
}

function valType(r) {
  const b = r.byte();
  if (b === 0x63) return `(ref null ${heapType(r)})`;
  if (b === 0x64) return `(ref ${heapType(r)})`;
  return VAL[b] ?? `?${b.toString(16)}`;
}

function blockType(r) {
  const b = r.b[r.at];
  if (b === 0x40) {
    r.at++;
    return "";
  }
  if (VAL[b] || b === 0x63 || b === 0x64) return ` (result ${valType(r)})`;
  return ` (type ${r.s()})`;
}

/** One instruction's text, read at r. */
function instruction(r) {
  const first = r.byte();
  let op;
  if (first === 0xfb || first === 0xfc || first === 0xfd || first === 0xfe) op = ops.get(`${first}.${r.u32()}`);
  else op = ops.get(`${first}`);
  if (!op) return `?? 0x${first.toString(16)}`;
  let name = op.name === "call_import" ? "call" : op.name === "string.const" ? "global.get" : op.name;
  switch (op.imm) {
    case IMM.NONE:
      return name;
    case IMM.I32:
    case IMM.I64:
      return `${name} ${r.s()}`;
    case IMM.F32: {
      const v = new DataView(r.b.buffer, r.b.byteOffset + r.at, 4).getFloat32(0, true);
      r.at += 4;
      return `${name} ${v}`;
    }
    case IMM.F64: {
      const v = new DataView(r.b.buffer, r.b.byteOffset + r.at, 8).getFloat64(0, true);
      r.at += 8;
      return `${name} ${v}`;
    }
    case IMM.LOCAL:
    case IMM.DEPTH:
    case IMM.TYPE:
    case IMM.GLOBAL:
    case IMM.STRING:
    case IMM.FUNC:
    case IMM.IMPORT:
    case IMM.MEMORY:
      return `${name} ${r.u32()}`;
    case IMM.TYPE_FIELD:
    case IMM.TYPE_ARITY:
    case IMM.ARRAY_COPY:
    case IMM.MEMORY_COPY:
      return `${name} ${r.u32()} ${r.u32()}`;
    case IMM.CAST:
      return `${name} ${heapType(r)}`;
    case IMM.REF_NULL:
      return `${name} ${heapType(r)}`;
    case IMM.MEMARG:
    case IMM.MEMARG_EXACT: {
      const align = r.u32();
      const mem = align & 0x40 ? r.u32() : 0;
      const offset = r.u();
      return `${name} mem=${mem} offset=${offset} align=${align & ~0x40}`;
    }
    case IMM.LANE:
      return `${name} ${r.byte()}`;
    case IMM.SHUFFLE: {
      const lanes = [];
      for (let i = 0; i < 16; i++) lanes.push(r.byte());
      return `${name} ${lanes.join(" ")}`;
    }
    case IMM.SELECT:
      if (first === 0x1c) {
        const n = r.u32();
        const types = [];
        for (let i = 0; i < n; i++) types.push(valType(r));
        return `select (result ${types.join(" ")})`;
      }
      return name;
    case IMM.BLOCK:
    case IMM.LOOP:
    case IMM.IF:
      return `${name}${blockType(r)}`;
    case IMM.BR_TABLE: {
      const n = r.u32();
      const depths = [];
      for (let i = 0; i <= n; i++) depths.push(r.u32());
      return `${name} ${depths.join(" ")}`;
    }
    case IMM.TRY_TABLE: {
      const result = blockType(r);
      const n = r.u32();
      const catches = [];
      for (let i = 0; i < n; i++) {
        const kind = r.byte();
        const tag = kind === 0 || kind === 1 ? r.u32() : null;
        catches.push(`(catch${kind ? kind : ""} ${tag ?? ""} ${r.u32()})`);
      }
      return `${name}${result} ${catches.join(" ")}`;
    }
    case IMM.FENCE:
      r.byte();
      return name;
    default:
      return `${name} ?`;
  }
}

/** A function body's locals and instructions, one per line. */
export function bodyText(bytes) {
  const r = new Reader(bytes);
  const lines = [];
  const groups = r.u32();
  for (let i = 0; i < groups; i++) {
    const n = r.u32();
    lines.push(`local ${n} x ${valType(r)}`);
  }
  let depth = 1;
  while (r.at < r.end) {
    const at = r.at;
    const text = instruction(r);
    if (text === "end" || text === "else") depth--;
    lines.push(`${String(at).padStart(5)}  ${"  ".repeat(Math.max(depth, 0))}${text}`);
    if (text === "else" || /^(block|loop|if|try_table)\b/.test(text)) depth++;
    if (text.startsWith("??")) break;
  }
  return lines;
}

/** A module's sections: [{ id, start, end }]. */
function sections(bytes) {
  const r = new Reader(bytes, 8);
  const out = [];
  while (r.at < bytes.length) {
    const id = r.byte();
    const size = r.u32();
    out.push({ id, start: r.at, end: r.at + size });
    r.at += size;
  }
  return out;
}

function bodies(bytes, section) {
  const r = new Reader(bytes, section.start, section.end);
  const n = r.u32();
  const out = [];
  for (let i = 0; i < n; i++) {
    const size = r.u32();
    out.push(bytes.subarray(r.at, r.at + size));
    r.at += size;
  }
  return out;
}

function importedFuncs(bytes, section) {
  if (!section) return 0;
  const r = new Reader(bytes, section.start, section.end);
  const n = r.u32();
  let funcs = 0;
  const name = () => {
    const len = r.u32();
    r.at += len;
  };
  for (let i = 0; i < n; i++) {
    name();
    name();
    const kind = r.byte();
    if (kind === 0) {
      funcs++;
      r.u32();
    } else if (kind === 1) {
      valType(r);
      const flags = r.byte();
      r.u32();
      if (flags & 1) r.u32();
    } else if (kind === 2) {
      const flags = r.byte();
      r.u();
      if (flags & 1) r.u();
    } else if (kind === 3) {
      valType(r);
      r.byte();
    } else if (kind === 4) {
      r.byte();
      r.u32();
    }
  }
  return funcs;
}

/** The type section's entries as text, one line for each type. */
function typeTexts(bytes, section) {
  const r = new Reader(bytes, section.start, section.end);
  const out = [];
  const field = () => {
    const t = valType(r);
    return r.byte() ? `(mut ${t})` : t;
  };
  const vec = (read) => {
    const n = r.u32();
    const xs = [];
    for (let i = 0; i < n; i++) xs.push(read());
    return xs.join(" ");
  };
  const composite = () => {
    const form = r.byte();
    if (form === 0x60) return `(func (param ${vec(() => valType(r))}) (result ${vec(() => valType(r))}))`;
    if (form === 0x5f) return `(struct ${vec(field)})`;
    if (form === 0x5e) return `(array ${field()})`;
    return `?${form.toString(16)}`;
  };
  const sub = () => {
    const b = r.b[r.at];
    if (b === 0x50 || b === 0x4f) {
      r.at++;
      const supers = vec(() => r.u32());
      return `(sub ${b === 0x4f ? "final " : ""}${supers} ${composite()})`;
    }
    return composite();
  };
  const n = r.u32();
  for (let i = 0; i < n; i++) {
    if (r.b[r.at] === 0x4e) {
      r.at++;
      const m = r.u32();
      for (let k = 0; k < m; k++) out.push(`rec[${k}/${m}] ${sub()}`);
    } else out.push(sub());
  }
  return out;
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Text that says where `expected` and `actual` first differ. funcName
 * names a function by its index among the defined ones, when known.
 */
export function describeDifference(expected, actual, funcName = () => null, context = 6) {
  const a = sections(expected);
  const b = sections(actual);
  const lines = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || x.id !== y.id) {
      lines.push(`section ${i}: ${x ? SECTION_NAMES[x.id] : "none"} vs ${y ? SECTION_NAMES[y.id] : "none"}`);
      break;
    }
    const xs = expected.subarray(x.start, x.end);
    const ys = actual.subarray(y.start, y.end);
    if (same(xs, ys)) continue;
    if (x.id === 1) {
      const ta = typeTexts(expected, x);
      const tb = typeTexts(actual, y);
      let k = 0;
      while (k < ta.length && ta[k] === tb[k]) k++;
      lines.push(`the type section differs at entry ${k}`);
      lines.push("  expected:");
      for (let j = Math.max(0, k - 2); j < Math.min(ta.length, k + context); j++) lines.push(`    ${j}: ${ta[j]}`);
      lines.push("  actual:");
      for (let j = Math.max(0, k - 2); j < Math.min(tb.length, k + context); j++) lines.push(`    ${j}: ${tb[j]}`);
      break;
    }
    if (x.id !== 10) {
      let at = 0;
      while (at < xs.length && xs[at] === ys[at]) at++;
      lines.push(`the ${SECTION_NAMES[x.id]} section differs at byte ${at} of ${xs.length} vs ${ys.length}`);
      lines.push(`  expected ${[...xs.subarray(Math.max(0, at - 8), at + 24)].join(" ")}`);
      lines.push(`  actual   ${[...ys.subarray(Math.max(0, at - 8), at + 24)].join(" ")}`);
      break;
    }
    const imports = importedFuncs(expected, a.find((s) => s.id === 2));
    const fa = bodies(expected, x);
    const fb = bodies(actual, y);
    if (fa.length !== fb.length) lines.push(`${fa.length} functions vs ${fb.length}`);
    for (let f = 0; f < Math.min(fa.length, fb.length); f++) {
      if (same(fa[f], fb[f])) continue;
      lines.push(`function ${imports + f} ${funcName(f) ?? ""} differs`);
      const ta = bodyText(fa[f]).map((l) => l.replace(/^ *\d+  /, ""));
      const tb = bodyText(fb[f]).map((l) => l.replace(/^ *\d+  /, ""));
      let k = 0;
      while (k < ta.length && ta[k] === tb[k]) k++;
      const from = Math.max(0, k - context);
      lines.push("  expected:");
      for (const l of ta.slice(from, k + context)) lines.push(`    ${l}`);
      lines.push("  actual:");
      for (const l of tb.slice(from, k + context)) lines.push(`    ${l}`);
      break;
    }
    break;
  }
  return lines.join("\n");
}
