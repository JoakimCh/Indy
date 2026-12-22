import { typeName, reprType, tupleBoxName } from "./types.js";
import { closureName, heapTypeGroups } from "../wasm/heap-types.js";
import { IMM, OP, OP_LIST } from "../wasm/ops.js";

const END = OP["end"];
const ELSE = OP["else"];
const MEMORY_COPY = OP["memory.copy"];
const OPENS_DEPTH = new Set(["block", "loop", "if", "else", "try_table"].map((name) => OP[name]));
const MEMORY_KINDS = new Set([IMM.MEMARG, IMM.MEMARG_EXACT, IMM.MEMORY, IMM.MEMORY_COPY]);

function refTypeName(t, nullable = false) {
  const nullTok = nullable ? "null " : "";
  if (t.kind === "struct") return `(ref ${nullTok}$${t.name})`;
  if (t.kind === "tuple") return `(ref ${nullTok}$${tupleBoxName(t)})`;
  if (t.kind === "array") return `(ref ${nullTok}$${t.readonly ? "const_" : ""}arr_${sanitize(typeName(t.element))})`;
  if (t.kind === "func") return `(ref ${nullTok}$${closureName(t)})`;
  if (t.kind === "sigref") return `(ref ${nullTok}$sig:${t.key})`;
  return "externref";
}

function sanitize(s) {
  return s.replace(/\[\]/g, "A").replace(/[^A-Za-z0-9_]/g, "_");
}

function valTypeWat(t) {
  t = reprType(t);
  switch (t.kind) {
    case "i32":
    case "u32":
    case "bool":
    case "memview":
    case "enum":
      return "i32";
    case "i64":
    case "u64":
    case "memslice":
      return "i64";
    case "f32x4":
    case "f64x2":
    case "i32x4":
    case "i64x2":
    case "i16x8":
    case "i8x16":
    case "mask64x2":
    case "mask32x4":
    case "mask16x8":
    case "mask8x16":
      return "v128";
    case "f32":
      return "f32";
    case "f64":
      return "f64";
    case "string":
    case "Extern":
      return "externref";
    case "nullable":
      if (t.inner.kind === "string" || t.inner.kind === "Extern") return "externref";
      return refTypeName(t.inner, true);
    case "struct":
    case "array":
    case "tuple":
    case "func":
    case "sigref":
      return refTypeName(t, false);
    default:
      return "i32";
  }
}

export function emitWat(ir) {
  const lines = ["(module"];

  for (const group of heapTypeGroups(ir.heapTypes)) {
    const grouped = group.length > 1;
    if (grouped) lines.push("  (rec");
    for (const ht of group) {
      const indent = grouped ? "    " : "  ";
      if (ht.kind === "struct") {
        const fields = ht.fields
          .map((f) => {
            const type = valTypeWat(f.type);
            return `(field $${f.name} ${f.mutable ? `(mut ${type})` : type})`;
          })
          .join(" ");
        const sup = ht.supertype == null ? "" : ` $${ir.heapTypes[ht.supertype].name}`;
        lines.push(`${indent}(type $${ht.name} (sub${ht.final ? " final" : ""}${sup} (struct ${fields})))`);
      } else if (ht.kind === "func") {
        const params = ht.params.map(valTypeWat).join(" ");
        const results = ht.results.map(valTypeWat).join(" ");
        lines.push(`${indent}(type $${ht.name} (func (param ${params})${results ? ` (result ${results})` : ""}))`);
      } else {
        const el = valTypeWat(ht.element);
        const name = `${ht.mutable === false ? "const_" : ""}arr_${sanitize(typeName(ht.element))}`;
        ht.watName = name;
        lines.push(`${indent}(type $${name} (array ${ht.mutable === false ? el : `(mut ${el})`}))`);
      }
    }
    if (grouped) lines.push("  )");
  }

  for (const text of ir.stringConsts) {
    const esc = JSON.stringify(text);
    lines.push(`  (global (import "" ${esc}) externref)`);
  }

  if (ir.memory) {
    const max = `${ir.memory.max != null ? ` ${ir.memory.max}` : ""}`;
    const kind = ir.memory.wide ? "i64 " : "";
    if (ir.memory.shared) lines.push(`  (import "indy:thread" "memory" (memory ${ir.memory.initial}${max} shared))`, `  (export "memory" (memory 0))`);
    else lines.push(`  (memory (export "memory") ${kind}${ir.memory.initial}${max})`);
  }
  for (const m of ir.memories ?? []) {
    const limits = `${m.wide ? " i64" : ""} ${m.initial}${m.max != null ? ` ${m.max}` : ""}`;
    if (m.shared) lines.push(`  (import "indy:thread" "memory.${m.name}" (memory $${m.name}${limits} shared))`, `  (export "${m.name}" (memory $${m.name}))`);
    else if (m.hidden) lines.push(`  (memory $${m.name}${limits})`);
    else lines.push(`  (memory $${m.name} (export "${m.name}")${limits})`);
  }

  // The module's own globals: variables, and const tables as arrays.
  for (const g of ir.globals ?? []) {
    const lit = g.literal;
    let type;
    let init;
    if (lit.kind === "array") {
      const arr = `$${ir.heapTypes[lit.typeIdx].watName ?? lit.typeIdx}`;
      type = `(ref ${arr})`;
      init = `(array.new_fixed ${arr} ${lit.values.length} ${lit.values.map((v) => `(${lit.element}.const ${v})`).join(" ")})`;
    } else if (lit.kind === "null") {
      type = valTypeWat(g.storeType ?? g.type);
      const heap = type.match(/^\(ref null (.+)\)$/)?.[1] ?? "extern";
      init = `(ref.null ${heap})`;
    } else if (lit.kind === "string") {
      type = "externref";
      init = `(global.get ${JSON.stringify(lit.value)})`;
    } else {
      type = lit.kind;
      init = `(${lit.kind}.const ${lit.value})`;
    }
    lines.push(`  (global $${g.gid} ${g.mutable ? `(mut ${type})` : type} ${init})`);
  }

  for (const im of ir.imports) {
    const imType = (x) => (x === "ref_extern" ? "(ref extern)" : typeof x === "string" ? x : valTypeWat(x));
    const params = im.params.map(imType).join(" ");
    const results = im.results.map(imType).join(" ");
    const paramPart = params ? ` (param ${params})` : "";
    const resultPart = results ? ` (result ${results})` : "";
    lines.push(`  (import "${im.module}" "${im.name}" (func ${paramPart}${resultPart}))`);
  }
  for (const tag of ir.tags ?? []) lines.push(`  (import "${tag.module}" "${tag.name}" (tag (param ${tag.params.join(" ")})))`);

  if (ir.start) lines.push(`  (start $${ir.start})`);
  let importCount = ir.imports.length;
  // string const globals are imports too but globals not funcs — func indices start after func imports only
  const funcImports = ir.imports.length;

  ir.functions.forEach((fn) => {
    const names = localNames(fn);
    const params = fn.params.map((p, i) => `(param ${names[i]} ${valTypeWat(p)})`);
    const returned = fn.returnType.kind === "void" ? [] : fn.returnType.kind === "tuple" ? fn.returnType.elements : [fn.returnType];
    const resultTypes = [...returned, ...(fn.extraResults ?? [])];
    const result = resultTypes.length ? [`(result ${resultTypes.map(valTypeWat).join(" ")})`] : [];
    const typeUse = fn.sigKey ? [`(type $${fn.sigKey})`] : [];
    lines.push(`  ${[`(func $${fn.name}`, ...typeUse, ...params, ...result].join(" ")}`);
    for (let i = fn.params.length; i < fn.allLocals.length; i++) {
      lines.push(`    (local ${names[i]} ${valTypeWat(fn.allLocals[i].type)})`);
    }
    // Nested code is indented, as wasm2wat prints it.
    let depth = 0;
    for (const ins of fn.body) {
      const op = OP_LIST[ins.op];
      if (ins.op === END || ins.op === ELSE) depth = Math.max(0, depth - 1);
      let text = formatInstr(ins, op, ir);
      // Another memory than the first: its index follows the op's name.
      if (ins.x !== null && MEMORY_KINDS.has(op.imm)) text = text.replace(/^\S+/, (name) => `${name} ${ins.x}${ins.op === MEMORY_COPY ? ` ${ins.b !== -1 ? ins.b : ins.x}` : ""}`);
      if (op.imm === IMM.LOCAL) text = `${op.name} ${names[ins.a] ?? String(ins.a)}`;
      lines.push(`    ${"  ".repeat(depth)}${text.replace(/ offset=0$/, "")}`);
      if (OPENS_DEPTH.has(ins.op)) depth++;
    }
    lines.push(`  )`);
  });

  const referenced = [...new Set(ir.functions.flatMap((fn) => fn.body.filter((ins) => ins.op === OP["ref.func"]).map((ins) => ins.x)))];
  if (referenced.length) lines.push(`  (elem declare func ${referenced.map((f) => `$${f}`).join(" ")})`);

  for (const seg of ir.data ?? []) {
    const text = [...seg.bytes].map((b) => `\\${b.toString(16).padStart(2, "0")}`).join("");
    lines.push(`  (data (memory ${seg.memory}) (i32.const ${seg.offset}) "${text}")`);
  }

  for (const ex of ir.exports) {
    if (ex.kind === "memory") continue; // already exported on (memory …)
    const fn = ir.functions[ex.index];
    lines.push(`  (export "${ex.name}" (func $${fn.name}))`);
  }

  lines.push(")");
  return lines.join("\n");
}

/**
 * A name for each local, as the source called it. Unrolled and inlined code
 * repeats names, so a repeat gets a number: $t, $t_2, $t_3.
 */
function localNames(fn) {
  const taken = new Set();
  return fn.allLocals.map((l, i) => {
    const base = `$${l.name ?? `l${i}`}`;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
    taken.add(name);
    return name;
  });
}

const SELECT_PLAIN = new Set(["i32", "u32", "i64", "u64", "f32", "f64", "bool", "enum", "memview", "memslice"]);

function formatInstr(ins, op, ir) {
  const name = op.name;
  switch (op.imm) {
    case IMM.NONE:
    case IMM.FENCE:
    case IMM.MEMORY:
    case IMM.MEMORY_COPY:
      return name;
    case IMM.I32:
    case IMM.I64:
    case IMM.F32:
    case IMM.F64:
      return `${name} ${ins.x}`;
    case IMM.LOCAL:
    case IMM.DEPTH:
    case IMM.LANE:
      return `${name} ${ins.a}`;
    case IMM.GLOBAL:
    case IMM.FUNC:
      return `${name} $${ins.x}`;
    case IMM.STRING:
      return `global.get (; string ${JSON.stringify(ins.x)} ;)`;
    case IMM.IMPORT:
      return `call (; ${ins.x} ;)`;
    case IMM.TYPE:
      return `${name} ${typeRef(ir, ins.a)}`;
    case IMM.TYPE_FIELD:
    case IMM.TYPE_ARITY:
      return `${name} ${typeRef(ir, ins.a)} ${ins.b}`;
    case IMM.ARRAY_COPY:
      return `${name} ${typeRef(ir, ins.a)} ${typeRef(ir, ins.b)}`;
    case IMM.CAST:
      return `${name} (ref ${ins.b ? "null " : ""}${typeRef(ir, ins.a)})`;
    case IMM.REF_NULL:
      return ins.x === "extern" ? "ref.null extern" : `ref.null ${typeRef(ir, ins.a)}`;
    case IMM.MEMARG:
      return `${name} offset=${ins.a}`;
    case IMM.MEMARG_EXACT:
      if (op.prefix === 0xfd) return `${name} offset=${ins.a} align=${1 << ins.b}`;
      return ins.a ? `${name} offset=${ins.a}` : name;
    case IMM.SHUFFLE:
      return `${name} ${ins.x.join(" ")}`;
    case IMM.SELECT: {
      // References need the typed form, numbers the plain one, as the assembler writes them.
      const t = ins.x;
      if (!t || typeof t === "string" || SELECT_PLAIN.has(t.kind)) return name;
      return `${name} (result ${valTypeWat(t)})`;
    }
    case IMM.BLOCK:
      return ins.x ? `block (result ${valTypeWat(ins.x)})` : "block";
    case IMM.LOOP:
      return "loop";
    case IMM.IF:
      if (ins.x?.kind === "tuple") return `if (result ${ins.x.elements.map(valTypeWat).join(" ")})`;
      if (ins.x === "ref_extern") return "if (result (ref extern))";
      return ins.x ? `if (result ${typeof ins.x === "string" ? ins.x : valTypeWat(ins.x)})` : "if";
    case IMM.BR_TABLE:
      return `${name} ${ins.x.join(" ")}`;
    case IMM.TRY_TABLE:
      return `try_table ${ins.x.map((c) => `(catch ${(ir.tags ?? []).findIndex((tag) => tag.key === c.tag)} ${c.depth})`).join(" ")}`;
    default:
      throw new Error(`unprinted instruction ${name}`);
  }
}

function typeRef(ir, idx) {
  const ht = ir.heapTypes[idx];
  if (ht.kind === "struct" || ht.kind === "func") return `$${ht.name}`;
  return `$${ht.watName ?? "arr"}`;
}
