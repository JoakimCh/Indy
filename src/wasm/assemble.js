import { u32, s32, s64, f64, bytes, vec, name, section, concatBytes } from "./encode.js";
import { typeName } from "../compiler/types.js";

const TYPE_I32 = 0x7f;
const TYPE_I64 = 0x7e;
const TYPE_F64 = 0x7c;
const TYPE_EXTERNREF = 0x6f;
const REF = 0x64;
const REF_NULL = 0x63;
const HEAP_EXTERN = 0x6f;

function sanitize(s) {
  return s.replace(/\[\]/g, "A").replace(/[^A-Za-z0-9_]/g, "_");
}

function encodeValType(t, heapTypes) {
  if (!t || typeof t === "string") {
    switch (t) {
      case "i32":
        return [TYPE_I32];
      case "i64":
        return [TYPE_I64];
      case "f64":
        return [TYPE_F64];
      case "externref":
        return [TYPE_EXTERNREF];
      case "ref_extern":
        return bytes(REF, HEAP_EXTERN);
      default:
        throw new Error(`bad valtype ${t}`);
    }
  }
  if (t.kind === "i32" || t.kind === "bool" || t.kind === "memview") return [TYPE_I32];
  if (t.kind === "i64") return [TYPE_I64];
  if (t.kind === "f64") return [TYPE_F64];
  if (t.kind === "string" || t.kind === "Extern") return [TYPE_EXTERNREF];
  if (t.kind === "nullable") {
    const inner = t.inner;
    if (inner.kind === "string" || inner.kind === "Extern") return [TYPE_EXTERNREF];
    if (inner.kind === "struct") {
      const idx = heapTypes.findIndex((h) => h.kind === "struct" && h.name === inner.name);
      return bytes(REF_NULL, ...s32(idx));
    }
    if (inner.kind === "array") {
      const key = `array:${typeName(inner.element)}`;
      const idx = heapTypes.findIndex((h) => h.kind === "array" && h.name === key);
      return bytes(REF_NULL, ...s32(idx));
    }
  }
  if (t.kind === "struct") {
    const idx = heapTypes.findIndex((h) => h.kind === "struct" && h.name === t.name);
    return bytes(REF, ...s32(idx));
  }
  if (t.kind === "array") {
    const key = `array:${typeName(t.element)}`;
    const idx = heapTypes.findIndex((h) => h.kind === "array" && h.name === key);
    return bytes(REF, ...s32(idx));
  }
  throw new Error(`cannot encode type ${JSON.stringify(t)}`);
}

function encodeHeapValType(t, heapTypes) {
  return encodeValType(t, heapTypes);
}

function encodeFieldType(field, heapTypes) {
  const storage = encodeHeapValType(field.type, heapTypes);
  const mut = field.mutable ? 0x01 : 0x00;
  return bytes(...storage, mut);
}

function encodeFuncType(params, results, heapTypes) {
  return bytes(
    0x60,
    ...vec(params, (p) => encodeValType(p, heapTypes)),
    ...vec(results, (r) => encodeValType(r, heapTypes))
  );
}

/** One rec-group with a single final subtype (no supers). */
function encodeHeapDef(ht, heapTypes) {
  let comp;
  if (ht.kind === "struct") {
    comp = bytes(0x5f, ...vec(ht.fields, (f) => encodeFieldType(f, heapTypes)));
  } else {
    // array (mut T)
    const storage = encodeHeapValType(ht.element, heapTypes);
    comp = bytes(0x5e, ...storage, 0x01);
  }
  // rec { sub final [] comptype }
  return bytes(0x4e, ...u32(1), 0x50, ...u32(0), ...comp);
}

export function assemble(ir) {
  const heapTypes = ir.heapTypes;
  const funcTypes = [];
  const funcTypeIndex = new Map();

  const internFuncType = (params, results) => {
    const key = JSON.stringify({ params: params.map(typeKey), results: results.map(typeKey) });
    if (funcTypeIndex.has(key)) return funcTypeIndex.get(key);
    const idx = heapTypes.length + funcTypes.length;
    // We'll put heap types first, then func types as separate rec/func entries.
    funcTypeIndex.set(key, idx);
    funcTypes.push({ params, results });
    return idx;
  };

  // Actually type indices: all types in one type section in order.
  // Order: heap types (0..n-1), then function types for imports and defined funcs.
  const typeSectionEntries = [];
  for (const ht of heapTypes) {
    typeSectionEntries.push(encodeHeapDef(ht, heapTypes));
  }

  const addFuncTypeAtEnd = (params, results) => {
    const key = JSON.stringify({ params: params.map(typeKey), results: results.map(typeKey) });
    if (funcTypeIndex.has(key)) return funcTypeIndex.get(key);
    const idx = typeSectionEntries.length;
    funcTypeIndex.set(key, idx);
    // Use bare functype (0x60). Wrapping in `sub final` breaks js-string builtin matching.
    typeSectionEntries.push(encodeFuncType(params, results, heapTypes));
    return idx;
  };

  for (const im of ir.imports) {
    const params = im.params.map((p) => (p === "externref" ? "externref" : p));
    const results = im.results.map((r) => (r === "externref" ? "externref" : r));
    im.typeIdx = addFuncTypeAtEnd(params, results);
  }
  for (const fn of ir.functions) {
    const params = fn.params.map((p) => p);
    const results = fn.returnType.kind === "void" ? [] : [fn.returnType];
    fn.typeIdx = addFuncTypeAtEnd(params, results);
  }

  // --- Import section ---
  const importEntries = [];
  // string constant globals first or after? Order doesn't matter for linking by name.
  for (const text of ir.stringConsts) {
    importEntries.push(
      bytes(
        ...name(""), // importedStringConstants namespace (keep in sync with host.js)
        ...name(text),
        0x03, // global
        TYPE_EXTERNREF,
        0x00 // const
      )
    );
  }
  for (const im of ir.imports) {
    importEntries.push(
      bytes(...name(im.module), ...name(im.name), 0x00, ...u32(im.typeIdx))
    );
  }

  const funcImportCount = ir.imports.length;
  const globalImportCount = ir.stringConsts.length;

  // Map string -> global import index
  const stringGlobalIndex = new Map(ir.stringConsts.map((t, i) => [t, i]));

  // --- Function section ---
  const funcSection = vec(
    ir.functions.map((fn) => fn.typeIdx),
    (idx) => u32(idx)
  );

  // --- Memory section ---
  let memorySection = null;
  if (ir.memory) {
    const lim =
      ir.memory.max == null
        ? bytes(0x00, ...u32(ir.memory.initial))
        : bytes(0x01, ...u32(ir.memory.initial), ...u32(ir.memory.max));
    memorySection = vec([lim], (b) => b);
  }

  // --- Export section ---
  const exportSection = vec(
    ir.exports.map((ex) => {
      if (ex.kind === "memory") {
        return bytes(...name(ex.name), 0x02, ...u32(ex.index));
      }
      return bytes(...name(ex.name), 0x00, ...u32(funcImportCount + ex.index));
    }),
    (b) => b
  );

  const definedGlobals = ir.globals ?? [];
  const globalIndex = new Map();
  definedGlobals.forEach((g, i) => globalIndex.set(g.gid, globalImportCount + i));

  // --- Code section ---
  const bodies = ir.functions.map((fn) =>
    encodeBody(fn, {
      heapTypes,
      funcImportCount,
      importIndex: Object.fromEntries(ir.imports.map((im, i) => [`${im.module}.${im.name}`, i])),
      stringGlobalIndex,
      globalIndex,
      funcIndex: Object.fromEntries(ir.functions.map((f, i) => [f.name, funcImportCount + i])),
    })
  );
  const codeSection = vec(bodies, (b) => b);

  const typeSection = vec(typeSectionEntries, (e) => e);
  const importSection = vec(importEntries, (e) => e);

  const parts = [
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    new Uint8Array(section(1, typeSection)),
    new Uint8Array(section(2, importSection)),
    new Uint8Array(section(3, funcSection)),
  ];
  if (memorySection) parts.push(new Uint8Array(section(5, memorySection)));

  if (definedGlobals.length) {
    const globalSection = vec(definedGlobals, (g) => {
      const mut = g.mutable ? 0x01 : 0x00;
      let init;
      if (g.literal.kind === "i32") init = bytes(0x41, ...s32(g.literal.value));
      else if (g.literal.kind === "i64") init = bytes(0x42, ...s64(g.literal.value));
      else if (g.literal.kind === "f64") init = bytes(0x44, ...f64(g.literal.value));
      else init = bytes(0x23, ...u32(stringGlobalIndex.get(g.literal.value)));
      return bytes(...encodeValType(g.type, heapTypes), mut, ...init, 0x0b);
    });
    parts.push(new Uint8Array(section(6, globalSection)));
  }

  parts.push(new Uint8Array(section(7, exportSection)));
  parts.push(new Uint8Array(section(10, codeSection)));

  return concatBytes(parts);
}

function typeKey(t) {
  if (typeof t === "string") return t;
  if (t.kind === "struct") return `struct:${t.name}`;
  if (t.kind === "array") return `array:${typeName(t.element)}`;
  if (t.kind === "nullable") return `null:${typeKey(t.inner)}`;
  return t.kind;
}

function encodeBody(fn, ctx) {
  // locals: group by type
  const extra = fn.locals;
  const groups = [];
  for (const l of extra) {
    const enc = encodeLocalType(l.type, ctx.heapTypes);
    const key = enc.join(",");
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.count++;
    else groups.push({ key, count: 1, enc });
  }
  const localsVec = bytes(
    ...u32(groups.length),
    ...groups.flatMap((g) => bytes(...u32(g.count), ...g.enc))
  );

  const code = [];
  for (const ins of fn.body) {
    code.push(...encodeInstr(ins, ctx));
  }
  code.push(0x0b); // end

  const body = bytes(...localsVec, ...code);
  return bytes(...u32(body.length), ...body);
}

function encodeLocalType(t, heapTypes) {
  return encodeValType(t, heapTypes);
}

function encodeInstr(ins, ctx) {
  const binop = {
    "i32.add": 0x6a,
    "i32.sub": 0x6b,
    "i32.mul": 0x6c,
    "i32.div_s": 0x6d,
    "i32.rem_s": 0x6f,
    "i32.and": 0x71,
    "i32.or": 0x72,
    "i32.xor": 0x73,
    "i32.shl": 0x74,
    "i32.shr_s": 0x75,
    "i32.eq": 0x46,
    "i32.ne": 0x47,
    "i32.lt_s": 0x48,
    "i32.gt_s": 0x4a,
    "i32.le_s": 0x4c,
    "i32.ge_s": 0x4e,
    "i32.eqz": 0x45,
    "i64.add": 0x7c,
    "i64.sub": 0x7d,
    "i64.mul": 0x7e,
    "i64.div_s": 0x7f,
    "i64.rem_s": 0x81,
    "i64.and": 0x83,
    "i64.or": 0x84,
    "i64.xor": 0x85,
    "i64.shl": 0x86,
    "i64.shr_s": 0x87,
    "i64.eq": 0x51,
    "i64.ne": 0x52,
    "i64.lt_s": 0x53,
    "i64.gt_s": 0x55,
    "i64.le_s": 0x57,
    "i64.ge_s": 0x59,
    "f64.add": 0xa0,
    "f64.sub": 0xa1,
    "f64.mul": 0xa2,
    "f64.div": 0xa3,
    "f64.eq": 0x61,
    "f64.ne": 0x62,
    "f64.lt": 0x63,
    "f64.gt": 0x64,
    "f64.le": 0x65,
    "f64.ge": 0x66,
    "f64.neg": 0x9a,
  };

  if (binop[ins.op] != null) return [binop[ins.op]];

  switch (ins.op) {
    case "i32.const":
      return bytes(0x41, ...s32(ins.value));
    case "i64.const":
      return bytes(0x42, ...s64(ins.value));
    case "f64.const":
      return bytes(0x44, ...f64(ins.value));
    case "global.get":
      return bytes(0x23, ...u32(ctx.globalIndex.get(ins.gid)));
    case "global.set":
      return bytes(0x24, ...u32(ctx.globalIndex.get(ins.gid)));
    case "local.get":
      return bytes(0x20, ...u32(ins.index));
    case "local.set":
      return bytes(0x21, ...u32(ins.index));
    case "local.tee":
      return bytes(0x22, ...u32(ins.index));
    case "drop":
      return [0x1a];
    case "return":
      return [0x0f];
    case "call":
      return bytes(0x10, ...u32(ctx.funcIndex[ins.func]));
    case "call_import":
      return bytes(0x10, ...u32(ctx.importIndex[ins.importKey]));
    case "string.const":
      return bytes(0x23, ...u32(ctx.stringGlobalIndex.get(ins.value)));
    case "block":
      return bytes(0x02, 0x40);
    case "loop":
      return bytes(0x03, 0x40);
    case "if":
      return bytes(0x04, 0x40);
    case "else":
      return [0x05];
    case "end":
      return [0x0b];
    case "br":
      return bytes(0x0c, ...u32(ins.depth));
    case "br_if":
      return bytes(0x0d, ...u32(ins.depth));
    case "ref.null": {
      if (ins.heap === "extern") return bytes(0xd0, HEAP_EXTERN);
      return bytes(0xd0, ...s32(ins.typeIdx));
    }
    case "ref.is_null":
      return [0xd1];
    case "ref.as_non_null":
      return [0xd4];
    case "unreachable":
      return [0x00];
    case "i32.load":
      return bytes(0x28, ...u32(ins.align ?? 2), ...u32(ins.offset ?? 0));
    case "i32.load8_u":
      return bytes(0x2d, ...u32(ins.align ?? 0), ...u32(ins.offset ?? 0));
    case "f32.load":
      return bytes(0x2a, ...u32(ins.align ?? 2), ...u32(ins.offset ?? 0));
    case "f64.load":
      return bytes(0x2b, ...u32(ins.align ?? 3), ...u32(ins.offset ?? 0));
    case "i32.store":
      return bytes(0x36, ...u32(ins.align ?? 2), ...u32(ins.offset ?? 0));
    case "i32.store8":
      return bytes(0x3a, ...u32(ins.align ?? 0), ...u32(ins.offset ?? 0));
    case "f32.store":
      return bytes(0x38, ...u32(ins.align ?? 2), ...u32(ins.offset ?? 0));
    case "f64.store":
      return bytes(0x39, ...u32(ins.align ?? 3), ...u32(ins.offset ?? 0));
    case "f32.demote_f64":
      return [0xb6];
    case "f64.promote_f32":
      return [0xbb];
    case "f64.convert_i32_s":
      return [0xb7];
    case "f64.convert_i64_s":
      return [0xb9];
    case "i64.extend_i32_s":
      return [0xac];
    case "i32.wrap_i64":
      return [0xa7];
    case "i32.trunc_sat_f64_s":
      return bytes(0xfc, 0x02);
    case "i64.trunc_sat_f64_s":
      return bytes(0xfc, 0x06);
    case "memory.size":
      return bytes(0x3f, 0x00);
    case "memory.grow":
      return bytes(0x40, 0x00);
    case "memory.copy":
      // 0xfc 0x0a destMem=0 srcMem=0
      return bytes(0xfc, 0x0a, 0x00, 0x00);
    case "memory.fill":
      // 0xfc 0x0b mem=0
      return bytes(0xfc, 0x0b, 0x00);
    case "struct.new":
      return bytes(0xfb, 0x00, ...u32(ins.typeIdx));
    case "struct.get":
      return bytes(0xfb, 0x02, ...u32(ins.typeIdx), ...u32(ins.fieldIdx));
    case "struct.set":
      return bytes(0xfb, 0x05, ...u32(ins.typeIdx), ...u32(ins.fieldIdx));
    case "array.new_default":
      return bytes(0xfb, 0x07, ...u32(ins.typeIdx));
    case "array.new_fixed":
      return bytes(0xfb, 0x08, ...u32(ins.typeIdx), ...u32(ins.arity));
    case "array.get":
      return bytes(0xfb, 0x0b, ...u32(ins.typeIdx));
    case "array.set":
      return bytes(0xfb, 0x0e, ...u32(ins.typeIdx));
    case "array.len":
      return bytes(0xfb, 0x0f);
    default:
      throw new Error(`unencoded instruction ${ins.op}`);
  }
}
