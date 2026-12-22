import { u32, u64, s32, s64, f32, f64, bytes, vec, name, section, concatBytes } from "./encode.js";
import { typeName, isNullable, isVector, reprType } from "../compiler/types.js";
import { heapTypeKey, heapTypeGroups, heapTypeIndices } from "./heap-types.js";
import { IMM, OP, OP_LIST } from "./ops.js";

const IF = OP["if"];
const REF_FUNC = OP["ref.func"];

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
  return bytes(0x50, 0, 0x5e, encodeHeapValType(ht.element, indices), ht.mutable === false ? 0 : 1);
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
      if (ins.op === IF && ins.x?.kind === "tuple") ins.a = addFuncTypeAtEnd([], ins.x.elements);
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
  const referenced = [...new Set(ir.functions.flatMap((fn) => fn.body.filter((ins) => ins.op === REF_FUNC).map((ins) => ins.x)))];
  if (referenced.length) {
    const declared = bytes(0x03, 0x00, ...vec(referenced, (f) => u32(context.funcIndex[f])));
    parts.push(new Uint8Array(section(9, vec([declared], (b) => b))));
  }
  // Where the code section's bodies start, so line marks can be made into
  // offsets in the whole module, as a Wasm stack trace and a source map give them.
  const before = parts.reduce((n, p) => n + p.length, 0);
  const codeStart = before + 1 + u32(codeSection.length).length + u32(bodies.length).length;
  parts.push(new Uint8Array(section(10, codeSection)));
  // Active data segments: the bytes of const tables, in a memory of their own.
  if (ir.data?.length) {
    parts.push(new Uint8Array(section(11, vec(ir.data, (seg) => bytes(
      ...(seg.memory === 0 ? [0x00] : [0x02, ...u32(seg.memory)]), 0x41, ...s32(seg.offset), 0x0b, ...u32(seg.bytes.length), ...seg.bytes,
    )))));
  }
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
  if (t.kind === "array") return `${t.readonly ? "constarray" : "array"}:${typeName(t.element)}`;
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
    const pos = ins.pos;
    if (pos !== null) {
      line = pos.line;
      col = pos.col ?? 1;
      file = pos.file ?? null;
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

/**
 * align and offset, with the memory's index between them when it is not
 * the first memory: bit 6 of the alignment says an index follows.
 */
function memarg(ins) {
  if (!ins.x) return [...u32(ins.b), ...u32(ins.a)];
  return [...u32(ins.b | 0x40), ...u32(ins.x), ...u32(ins.a)];
}

/** Types select takes in its plain form; references need the typed one. */
const SELECT_PLAIN = new Set(["i32", "u32", "i64", "u64", "f32", "f64", "bool", "enum", "memview", "memslice"]);

function encodeInstr(ins, ctx) {
  const op = OP_LIST[ins.op];
  const head = op.head;
  switch (op.imm) {
    case IMM.NONE:
      return head;
    case IMM.I32:
      return bytes(head, s32(ins.x));
    case IMM.I64:
      return bytes(head, s64(ins.x));
    case IMM.F32:
      return bytes(head, f32(ins.x));
    case IMM.F64:
      return bytes(head, f64(ins.x));
    case IMM.LOCAL:
    case IMM.DEPTH:
    case IMM.TYPE:
      return bytes(head, u32(ins.a));
    case IMM.GLOBAL:
      return bytes(head, u32(ctx.globalIndex.get(ins.x)));
    case IMM.STRING:
      return bytes(head, u32(ctx.stringGlobalIndex.get(ins.x)));
    case IMM.FUNC:
      return bytes(head, u32(ctx.funcIndex[ins.x]));
    case IMM.IMPORT:
      return bytes(head, u32(ctx.importIndex[ins.x]));
    case IMM.TYPE_FIELD:
    case IMM.TYPE_ARITY:
    case IMM.ARRAY_COPY:
      return bytes(head, u32(ins.a), u32(ins.b));
    case IMM.CAST:
      return bytes(op.prefix, u32(op.code + ins.b), s32(ins.a));
    case IMM.REF_NULL:
      if (ins.x === "extern") return bytes(head, HEAP_EXTERN);
      return bytes(head, s32(ins.a));
    case IMM.MEMARG:
    case IMM.MEMARG_EXACT:
      return bytes(head, memarg(ins));
    case IMM.MEMORY:
      return bytes(head, u32(ins.x ?? 0));
    case IMM.MEMORY_COPY:
      // The memory copied into, then the one copied from.
      return bytes(head, u32(ins.x ?? 0), u32(ins.b !== -1 ? ins.b : (ins.x ?? 0)));
    case IMM.LANE:
      return bytes(head, ins.a);
    case IMM.SHUFFLE:
      return bytes(head, ins.x);
    case IMM.SELECT: {
      const t = ins.x;
      if (!t || typeof t === "string" || SELECT_PLAIN.has(t.kind)) return head;
      return bytes(0x1c, 0x01, encodeValType(t, ctx.heapTypes));
    }
    case IMM.BLOCK:
      return bytes(head, ins.x ? encodeValType(ins.x, ctx.heapTypes) : 0x40);
    case IMM.LOOP:
      return bytes(head, 0x40);
    case IMM.IF:
      if (ins.a !== -1) return bytes(head, s32(ins.a));
      return bytes(head, ins.x ? encodeValType(ins.x, ctx.heapTypes) : 0x40);
    case IMM.BR_TABLE:
      // The labels for each index, then the default, which x has last.
      return bytes(head, u32(ins.x.length - 1), ins.x.flatMap((d) => [...u32(d)]));
    case IMM.TRY_TABLE:
      // Each catch here is "catch tag label": the thrown value goes to the label.
      return bytes(head, 0x40, u32(ins.x.length), ins.x.flatMap((c) => [0x00, ...u32(ctx.tagIndex[c.tag]), ...u32(c.depth)]));
    case IMM.FENCE:
      return bytes(head, 0x00);
    default:
      throw new Error(`unencoded instruction ${op.name}`);
  }
}
