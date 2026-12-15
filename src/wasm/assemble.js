import { u32, u64, s32, s64, f32, f64, bytes, vec, name, section, concatBytes } from "./encode.js";
import { typeName, isNullable, isVector, reprType } from "../compiler/types.js";
import { heapTypeKey, heapTypeGroups, heapTypeIndices } from "./heap-types.js";
import { SIMD_OPCODES, SIMD_LANE_OPCODES } from "../compiler/simd.js";

/** Where a module with `memory … shared` imports its memory from. */
export const SHARED_MEMORY = { module: "indy:thread", name: "memory" };

const TYPE_I32 = 0x7f;
const TYPE_I64 = 0x7e;
const TYPE_F32 = 0x7d;
const TYPE_F64 = 0x7c;
const TYPE_V128 = 0x7b;
const TYPE_EXTERNREF = 0x6f;
const REF = 0x64;
const REF_NULL = 0x63;
const HEAP_EXTERN = 0x6f;

function encodeValType(t, heapTypes) {
  if (!t || typeof t === "string") {
    switch (t) {
      case "i32":
        return [TYPE_I32];
      case "i64":
        return [TYPE_I64];
      case "f32":
        return [TYPE_F32];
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
  t = reprType(t);
  if (t.kind === "i32" || t.kind === "u32" || t.kind === "bool" || t.kind === "memview" || t.kind === "enum") return [TYPE_I32];
  if (t.kind === "i64" || t.kind === "u64" || t.kind === "memslice") return [TYPE_I64];
  if (t.kind === "f64") return [TYPE_F64];
  if (t.kind === "f32") return [TYPE_F32];
  if (isVector(t)) return [TYPE_V128];
  if (t.kind === "string" || t.kind === "Extern") return [TYPE_EXTERNREF];
  const heapKey = heapTypeKey(t);
  if (heapKey !== null) {
    const index = heapTypes.get(heapKey);
    if (index === undefined) throw new Error(`Missing Wasm heap type '${heapKey}'`);
    return bytes(isNullable(t) ? REF_NULL : REF, s32(index));
  }
  if (isNullable(t)) return encodeValType(t.inner, heapTypes);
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
    vec(params, (p) => encodeValType(p, heapTypes)),
    vec(results, (r) => encodeValType(r, heapTypes))
  );
}

function encodeHeapDef(ht, indices) {
  const supers = ht.supertype == null ? [0] : bytes(1, ...u32(ht.supertype));
  if (ht.kind === "struct") {
    // A final type (0x4f) is a type of its own even where another has the same fields.
    return bytes(ht.final ? 0x4f : 0x50, ...supers, 0x5f, vec(ht.fields, (field) => encodeFieldType(field, indices)));
  }
  if (ht.kind === "func") {
    return bytes(0x50, 0, ...encodeFuncType(ht.params, ht.results, indices));
  }
  return bytes(0x50, 0, 0x5e, encodeHeapValType(ht.element, indices), 1);
}

export function assemble(ir, options = {}) {
  const heapTypes = heapTypeIndices(ir.heapTypes);
  const typeSectionEntries = heapTypeGroups(ir.heapTypes, heapTypes).map(
    (group) => bytes(0x4e, vec(group, (heap) => encodeHeapDef(heap, heapTypes)))
  );
  const funcTypeIndex = new Map();
  let typeIndex = ir.heapTypes.length;

  const addFuncTypeAtEnd = (params, results) => {
    const key = JSON.stringify({ params: params.map(typeKey), results: results.map(typeKey) });
    if (funcTypeIndex.has(key)) return funcTypeIndex.get(key);
    const idx = typeIndex++;
    funcTypeIndex.set(key, idx);
    // Use bare functype (0x60). Wrapping in `sub final` breaks js-string builtin matching.
    typeSectionEntries.push(encodeFuncType(params, results, heapTypes));
    return idx;
  };

  for (const im of ir.imports) {
    im.typeIdx = addFuncTypeAtEnd(im.params, im.results);
  }
  const tags = ir.tags ?? [];
  for (const tag of tags) tag.typeIdx = addFuncTypeAtEnd(tag.params, []);
  const flat = (t) => (t.kind === "void" ? [] : t.kind === "tuple" ? t.elements : [t]);
  for (const fn of ir.functions) {
    const results = [...flat(fn.returnType), ...(fn.extraResults ?? [])];
    // A lambda's code has the signature type its closures name.
    fn.typeIdx = fn.sigKey ? heapTypes.get(fn.sigKey) : addFuncTypeAtEnd(fn.params, results);
    // An if that gives a tuple names a function type for its results.
    for (const ins of fn.body) {
      if (ins.op === "if" && ins.result?.kind === "tuple") ins.blockTypeIdx = addFuncTypeAtEnd([], ins.result.elements);
    }
  }

  // --- Import section ---
  const importEntries = [];
  // string constant globals first or after? Order doesn't matter for linking by name.
  for (const text of ir.stringConsts) {
    importEntries.push(
      bytes(
        name(""), // importedStringConstants namespace (keep in sync with host.js)
        name(text),
        0x03, // global
        TYPE_EXTERNREF,
        0x00 // const
      )
    );
  }
  for (const im of ir.imports) {
    importEntries.push(
      bytes(name(im.module), name(im.name), 0x00, u32(im.typeIdx))
    );
  }
  for (const tag of tags) importEntries.push(bytes(name(tag.module), name(tag.name), 0x04, 0x00, u32(tag.typeIdx)));
  // A shared memory is the same for every thread, so the module imports it.
  if (ir.memory?.shared) {
    importEntries.push(bytes(name(SHARED_MEMORY.module), name(SHARED_MEMORY.name), 0x02, 0x03, ...u32(ir.memory.initial), ...u32(ir.memory.max)));
  }
  // A shared named memory is imported as "memory.<name>", after the main one.
  for (const m of (ir.memories ?? []).filter((m) => m.shared)) {
    importEntries.push(bytes(name(SHARED_MEMORY.module), name(`${SHARED_MEMORY.name}.${m.name}`), 0x02, 0x03, ...u32(m.initial), ...u32(m.max)));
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
  // Limits: bit 0 says a maximum follows, bit 2 that addresses are i64.
  const limits = (m) =>
    bytes((m.max == null ? 0x00 : 0x01) | (m.wide ? 0x04 : 0x00), ...u64(m.initial), ...(m.max == null ? [] : u64(m.max)));
  const definedMemories = [...(ir.memory && !ir.memory.shared ? [ir.memory] : []), ...(ir.memories ?? []).filter((m) => !m.shared)];
  const memorySection = definedMemories.length ? vec(definedMemories.map(limits), (b) => b) : null;

  // --- Export section ---
  const exportSection = vec(
    ir.exports.map((ex) => {
      if (ex.kind === "memory") {
        return bytes(name(ex.name), 0x02, u32(ex.index));
      }
      return bytes(name(ex.name), 0x00, u32(funcImportCount + ex.index));
    }),
    (b) => b
  );

  const definedGlobals = ir.globals ?? [];
  const globalIndex = new Map();
  definedGlobals.forEach((g, i) => globalIndex.set(g.gid, globalImportCount + i));

  // All function bodies share the module's index spaces.
  const context = {
    heapTypes,
    stringGlobalIndex,
    globalIndex,
    importIndex: Object.fromEntries(ir.imports.map((im, i) => [`${im.module}.${im.name}`, i])),
    funcIndex: Object.fromEntries(ir.functions.map((f, i) => [f.name, funcImportCount + i])),
    tagIndex: Object.fromEntries(tags.map((tag, i) => [tag.key, i])),
  };
  const lineMarks = [];
  const bodies = ir.functions.map((fn) => encodeBody(fn, context, lineMarks));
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
      else if (g.literal.kind === "f32") init = bytes(0x43, ...f32(g.literal.value));
      else if (g.literal.kind === "null") {
        const key = heapTypeKey(g.storeType ?? g.type);
        init = key === null ? bytes(0xd0, HEAP_EXTERN) : bytes(0xd0, ...s32(heapTypes.get(key)));
      }
      else if (g.literal.kind === "array") {
        const { element, values, typeIdx } = g.literal;
        const enc = (v) => element === "i32" ? bytes(0x41, ...s32(v))
          : element === "i64" ? bytes(0x42, ...s64(v)) : element === "f32" ? bytes(0x43, ...f32(v)) : bytes(0x44, ...f64(v));
        init = bytes(...values.flatMap(enc), 0xfb, 0x08, ...u32(typeIdx), ...u32(values.length));
      }
      else init = bytes(0x23, ...u32(stringGlobalIndex.get(g.literal.value)));
      return bytes(...encodeValType(g.storeType ?? g.type, heapTypes), mut, ...init, 0x0b);
    });
    parts.push(new Uint8Array(section(6, globalSection)));
  }

  parts.push(new Uint8Array(section(7, exportSection)));
  if (ir.start) parts.push(new Uint8Array(section(8, u32(context.funcIndex[ir.start]))));
  // Functions used as values (ref.func) must be declared in an element segment.
  const referenced = [...new Set(ir.functions.flatMap((fn) => fn.body.filter((ins) => ins.op === "ref.func").map((ins) => ins.func)))];
  if (referenced.length) {
    const declared = bytes(0x03, 0x00, ...vec(referenced, (f) => u32(context.funcIndex[f])));
    parts.push(new Uint8Array(section(9, vec([declared], (b) => b))));
  }
  // Where the code section's bodies start, so line marks can be made into
  // offsets in the whole module, as a Wasm stack trace and a source map give them.
  const before = parts.reduce((n, p) => n + p.length, 0);
  const codeStart = before + 1 + u32(codeSection.length).length + u32(bodies.length).length;
  parts.push(new Uint8Array(section(10, codeSection)));
  if (options.lines) options.lines.push(...absoluteMarks(lineMarks, bodies, codeStart));
  // Debugging extras, only when asked for: function and local names, and
  // where the source map is.
  if (options.names) parts.push(new Uint8Array(nameSection(ir, funcImportCount)));
  // Which imports return promises and which exports can wait for one, for the host to wrap.
  if (ir.asyncImports?.length) {
    parts.push(new Uint8Array(customSection("indy.async", [...new TextEncoder().encode(JSON.stringify({ imports: ir.asyncImports, exports: ir.asyncExports }))])));
  }
  if (options.sourceMappingURL) parts.push(new Uint8Array(customSection("sourceMappingURL", name(options.sourceMappingURL))));

  return concatBytes(parts);
}

function typeKey(t) {
  if (typeof t === "string") return t;
  t = reprType(t);
  if (t.kind === "struct") return `struct:${t.name}`;
  if (t.kind === "array") return `array:${typeName(t.element)}`;
  if (t.kind === "nullable") return `null:${typeKey(t.inner)}`;
  if (t.kind === "func") return `func:${typeName(t)}`;
  return t.kind;
}

/** Line marks with offsets in the whole module: { offset, line, col, file }. */
function absoluteMarks(marks, bodies, codeStart) {
  const starts = [];
  let at = codeStart;
  for (const body of bodies) {
    starts.push(at);
    at += body.length;
  }
  return marks.map((m) => ({ offset: starts[m.fn] + m.offset, line: m.line, col: m.col, file: m.file }));
}

function customSection(title, payload) {
  const content = bytes(name(title), payload);
  return bytes(0x00, u32(content.length), content);
}

/** The standard "name" section: function names, and each function's local names. */
function nameSection(ir, funcImportCount) {
  const functions = [
    ...ir.imports.map((im, i) => [i, `${im.module}.${im.name}`]),
    ...ir.functions.map((fn, i) => [funcImportCount + i, fn.name]),
  ];
  const funcNames = vec(functions, ([index, text]) => bytes(u32(index), name(text)));
  const locals = vec(ir.functions.map((fn, i) => [funcImportCount + i, fn]), ([index, fn]) => {
    const names = [
      ...(fn.allLocals ?? []).slice(0, fn.params.length).map((l, j) => [j, l.name]),
      ...fn.locals.map((l, j) => [fn.params.length + j, l.name]),
    ].filter(([, n]) => n);
    return bytes(u32(index), vec(names, ([j, n]) => bytes(u32(j), name(n))));
  });
  return customSection("name", bytes(0x01, u32(funcNames.length), funcNames, 0x02, u32(locals.length), locals));
}

function encodeBody(fn, ctx, lineMarks = []) {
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
  const localsVec = vec(groups, (g) => bytes(u32(g.count), g.enc));

  const code = [];
  const fnIndex = ctx.bodyCount = (ctx.bodyCount ?? -1) + 1;
  const marks = [];
  let lastLine = 0;
  let lastFile = null;
  // Where each source line's code starts. Code with no line of its own (the
  // library's, copied in) counts as the line before it. Every function starts
  // at line 0, which sends a stack trace on to the caller.
  marks.push({ fn: fnIndex, offset: 0, line: 0, col: 0, file: null });
  let line = 0;
  let col = 0;
  let file = null;
  for (const ins of fn.body) {
    if (ins.line !== undefined) {
      line = ins.line;
      col = ins.col ?? 1;
      file = ins.file ?? null;
    }
    if (line !== lastLine || file !== lastFile) {
      marks.push({ fn: fnIndex, offset: code.length, line, col, file });
      lastLine = line;
      lastFile = file;
    }
    code.push(...encodeInstr(ins, ctx));
  }
  code.push(0x0b); // end

  const size = u32(localsVec.length + code.length);
  // Offsets from the body's start: past its size and its locals.
  for (const m of marks) m.offset += size.length + localsVec.length;
  // Line 0 covers the whole start, where a stack overflow is reported.
  marks[0].offset = 0;
  lineMarks.push(...marks);
  return bytes(size, localsVec, code);
}

function encodeLocalType(t, heapTypes) {
  return encodeValType(t, heapTypes);
}

const NUMERIC_OPCODES = {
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
  "i32.ge_u": 0x4f,
  "i32.gt_u": 0x4b,
  "i32.lt_u": 0x49,
  "i32.le_u": 0x4d,
  "i32.eqz": 0x45,
  "i32.clz": 0x67,
  "i32.ctz": 0x68,
  "i32.popcnt": 0x69,
  "i32.div_u": 0x6e,
  "i32.rem_u": 0x70,
  "i32.shr_u": 0x76,
  "i32.rotl": 0x77,
  "i32.rotr": 0x78,
  "i64.eqz": 0x50,
  "i64.clz": 0x79,
  "i64.ctz": 0x7a,
  "i64.popcnt": 0x7b,
  "i64.div_u": 0x80,
  "i64.rem_u": 0x82,
  "i64.shr_u": 0x88,
  "i64.rotl": 0x89,
  "i64.rotr": 0x8a,
  "i64.lt_u": 0x54,
  "i64.le_u": 0x58,
  "i64.ge_u": 0x5a,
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
  "i64.gt_u": 0x56,
  "i64.le_s": 0x57,
  "i64.ge_s": 0x59,
  "f32.add": 0x92,
  "f32.sub": 0x93,
  "f32.mul": 0x94,
  "f32.div": 0x95,
  "f32.eq": 0x5b,
  "f32.ne": 0x5c,
  "f32.lt": 0x5d,
  "f32.gt": 0x5e,
  "f32.le": 0x5f,
  "f32.ge": 0x60,
  "f32.abs": 0x8b,
  "f32.neg": 0x8c,
  "f32.ceil": 0x8d,
  "f32.floor": 0x8e,
  "f32.trunc": 0x8f,
  "f32.nearest": 0x90,
  "f32.sqrt": 0x91,
  "f32.min": 0x96,
  "f32.max": 0x97,
  "f32.copysign": 0x98,
  "f32.convert_i32_s": 0xb2,
  "f32.convert_i32_u": 0xb3,
  "f32.convert_i64_s": 0xb4,
  "f32.convert_i64_u": 0xb5,
  "i32.reinterpret_f32": 0xbc,
  "f32.reinterpret_i32": 0xbe,
  "f64.reinterpret_i64": 0xbf,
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
  "f64.abs": 0x99,
  "f64.neg": 0x9a,
  "f64.ceil": 0x9b,
  "f64.floor": 0x9c,
  "f64.trunc": 0x9d,
  "f64.nearest": 0x9e,
  "f64.sqrt": 0x9f,
  "f64.min": 0xa4,
  "f64.max": 0xa5,
  "f64.copysign": 0xa6,
};


/** Opcodes after the 0xfe prefix; each is followed by a memarg. */
const ATOMIC_OPCODES = {
  "memory.atomic.notify": 0x00,
  "memory.atomic.wait32": 0x01,
  "memory.atomic.wait64": 0x02,
  "i32.atomic.load": 0x10,
  "i64.atomic.load": 0x11,
  "i32.atomic.store": 0x17,
  "i64.atomic.store": 0x18,
  "i32.atomic.rmw.add": 0x1e,
  "i64.atomic.rmw.add": 0x1f,
  "i32.atomic.rmw.sub": 0x25,
  "i64.atomic.rmw.sub": 0x26,
  "i32.atomic.rmw.and": 0x2c,
  "i64.atomic.rmw.and": 0x2d,
  "i32.atomic.rmw.or": 0x33,
  "i64.atomic.rmw.or": 0x34,
  "i32.atomic.rmw.xor": 0x3a,
  "i64.atomic.rmw.xor": 0x3b,
  "i32.atomic.rmw.xchg": 0x41,
  "i64.atomic.rmw.xchg": 0x42,
  "i32.atomic.rmw.cmpxchg": 0x48,
  "i64.atomic.rmw.cmpxchg": 0x49,
};

/**
 * align and offset, with the memory's index between them when it is not
 * the first memory: bit 6 of the alignment says an index follows.
 */
function memarg(ins, align) {
  const a = ins.align ?? align;
  const offset = ins.offset ?? 0;
  if (!ins.mem) return [...u32(a), ...u32(offset)];
  return [...u32(a | 0x40), ...u32(ins.mem), ...u32(offset)];
}

function encodeInstr(ins, ctx) {
  if (Object.hasOwn(NUMERIC_OPCODES, ins.op)) return [NUMERIC_OPCODES[ins.op]];
  if (Object.hasOwn(SIMD_OPCODES, ins.op)) return bytes(0xfd, u32(SIMD_OPCODES[ins.op]));
  if (Object.hasOwn(SIMD_LANE_OPCODES, ins.op)) return bytes(0xfd, u32(SIMD_LANE_OPCODES[ins.op]), ins.lane);
  if (Object.hasOwn(ATOMIC_OPCODES, ins.op)) return bytes(0xfe, u32(ATOMIC_OPCODES[ins.op]), ...memarg(ins, ins.align));
  if (ins.op === "atomic.fence") return bytes(0xfe, 0x03, 0x00);

  switch (ins.op) {
    case "v128.load":
    case "v128.store":
      return bytes(0xfd, ins.op === "v128.load" ? 0x00 : 0x0b, ...memarg(ins, ins.align));
    case "i8x16.shuffle":
      return bytes(0xfd, u32(13), ...ins.lanes);
    case "i32.const":
      return bytes(0x41, ...s32(ins.value));
    case "i64.const":
      return bytes(0x42, ...s64(ins.value));
    case "f64.const":
      return bytes(0x44, ...f64(ins.value));
    case "f32.const":
      return bytes(0x43, ...f32(ins.value));
    case "i32.trunc_sat_f32_s":
      return bytes(0xfc, 0x00);
    case "i32.trunc_sat_f32_u":
      return bytes(0xfc, 0x01);
    case "i64.trunc_sat_f32_s":
      return bytes(0xfc, 0x04);
    case "i64.trunc_sat_f32_u":
      return bytes(0xfc, 0x05);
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
    case "select": {
      // Numbers use the plain form; references need the typed one.
      const t = ins.type;
      const numeric = !t || typeof t === "string" || ["i32", "u32", "i64", "u64", "f32", "f64", "bool", "enum", "memview", "memslice"].includes(t.kind);
      if (numeric) return [0x1b];
      return bytes(0x1c, 0x01, ...encodeValType(t, ctx.heapTypes));
    }
    case "return":
      return [0x0f];
    case "call":
      return bytes(0x10, ...u32(ctx.funcIndex[ins.func]));
    case "return_call":
      return bytes(0x12, ...u32(ctx.funcIndex[ins.func]));
    case "return_call_ref":
      return bytes(0x15, ...u32(ins.typeIdx));
    case "call_import":
      return bytes(0x10, ...u32(ctx.importIndex[ins.importKey]));
    case "ref.func":
      return bytes(0xd2, ...u32(ctx.funcIndex[ins.func]));
    case "call_ref":
      return bytes(0x14, ...u32(ins.typeIdx));
    case "ref.cast":
      return bytes(0xfb, ins.nullable ? 0x17 : 0x16, ...s32(ins.typeIdx));
    case "ref.test":
      return bytes(0xfb, ins.nullable ? 0x15 : 0x14, ...s32(ins.typeIdx));
    case "any.convert_extern":
      return [0xfb, 0x1a];
    case "extern.convert_any":
      return [0xfb, 0x1b];
    case "string.const":
      return bytes(0x23, ...u32(ctx.stringGlobalIndex.get(ins.value)));
    case "block":
      return bytes(0x02, ins.result ? encodeValType(ins.result, ctx.heapTypes) : 0x40);
    case "try_table":
      // Each catch here is "catch tag label": the thrown value goes to the label.
      return bytes(0x1f, 0x40, ...u32(ins.catches.length), ...ins.catches.flatMap((c) => [0x00, ...u32(ctx.tagIndex[c.tag]), ...u32(c.depth)]));
    case "loop":
      return bytes(0x03, 0x40);
    case "if":
      if (ins.blockTypeIdx !== undefined) return bytes(0x04, ...s32(ins.blockTypeIdx));
      return bytes(0x04, ins.result ? encodeValType(ins.result, ctx.heapTypes) : 0x40);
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
    case "ref.eq":
      return [0xd3];
    case "ref.as_non_null":
      return [0xd4];
    case "unreachable":
      return [0x00];
    case "i32.load":
      return bytes(0x28, ...memarg(ins, 2));
    case "i32.load8_s":
      return bytes(0x2c, ...memarg(ins, 0));
    case "i32.load16_s":
      return bytes(0x2e, ...memarg(ins, 1));
    case "i32.load8_u":
      return bytes(0x2d, ...memarg(ins, 0));
    case "i32.load16_u":
      return bytes(0x2f, ...memarg(ins, 1));
    case "i64.load":
      return bytes(0x29, ...memarg(ins, 3));
    case "i32.store16":
      return bytes(0x3b, ...memarg(ins, 1));
    case "i64.store":
      return bytes(0x37, ...memarg(ins, 3));
    case "f32.load":
      return bytes(0x2a, ...memarg(ins, 2));
    case "f64.load":
      return bytes(0x2b, ...memarg(ins, 3));
    case "i32.store":
      return bytes(0x36, ...memarg(ins, 2));
    case "i32.store8":
      return bytes(0x3a, ...memarg(ins, 0));
    case "f32.store":
      return bytes(0x38, ...memarg(ins, 2));
    case "f64.store":
      return bytes(0x39, ...memarg(ins, 3));
    case "f32.demote_f64":
      return [0xb6];
    case "f64.promote_f32":
      return [0xbb];
    case "f64.convert_i32_s":
      return [0xb7];
    case "f64.convert_i64_s":
      return [0xb9];
    case "f64.convert_i32_u":
      return [0xb8];
    case "f64.convert_i64_u":
      return [0xba];
    case "i32.trunc_sat_f64_u":
      return bytes(0xfc, 0x03);
    case "i64.extend_i32_s":
      return [0xac];
    case "i64.extend_i32_u":
      return [0xad];
    case "i32.wrap_i64":
      return [0xa7];
    case "i64.reinterpret_f64":
      return [0xbd];
    case "i32.trunc_sat_f64_s":
      return bytes(0xfc, 0x02);
    case "i64.trunc_sat_f64_s":
      return bytes(0xfc, 0x06);
    case "i64.trunc_sat_f64_u":
      return bytes(0xfc, 0x07);
    case "memory.size":
      return bytes(0x3f, u32(ins.mem ?? 0));
    case "memory.grow":
      return bytes(0x40, u32(ins.mem ?? 0));
    case "memory.copy":
      // 0xfc 0x0a, then the memory copied into and the one copied from.
      return bytes(0xfc, 0x0a, u32(ins.mem ?? 0), u32(ins.srcMem ?? ins.mem ?? 0));
    case "memory.fill":
      return bytes(0xfc, 0x0b, u32(ins.mem ?? 0));
    case "struct.new":
      return bytes(0xfb, 0x00, ...u32(ins.typeIdx));
    case "struct.get":
      return bytes(0xfb, 0x02, ...u32(ins.typeIdx), ...u32(ins.fieldIdx));
    case "struct.set":
      return bytes(0xfb, 0x05, ...u32(ins.typeIdx), ...u32(ins.fieldIdx));
    case "array.new":
      return bytes(0xfb, 0x06, ...u32(ins.typeIdx));
    case "array.new_default":
      return bytes(0xfb, 0x07, ...u32(ins.typeIdx));
    case "array.fill":
      return bytes(0xfb, 0x10, ...u32(ins.typeIdx));
    case "array.copy":
      return bytes(0xfb, 0x11, ...u32(ins.typeIdx), ...u32(ins.srcTypeIdx ?? ins.typeIdx));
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
