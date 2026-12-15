import { typeName, reprType } from "./types.js";
import { closureName, heapTypeGroups } from "../wasm/heap-types.js";

function refTypeName(t, nullable = false) {
  const nullTok = nullable ? "null " : "";
  if (t.kind === "struct") return `(ref ${nullTok}$${t.name})`;
  if (t.kind === "array") return `(ref ${nullTok}$arr_${sanitize(typeName(t.element))})`;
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
        const name = `arr_${sanitize(typeName(ht.element))}`;
        ht.watName = name;
        lines.push(`${indent}(type $${name} (array (mut ${el})))`);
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
      if (ins.op === "end" || ins.op === "else") depth = Math.max(0, depth - 1);
      let text = formatInstr(ins, ir, funcImports);
      // Another memory than the first: its index follows the op's name.
      if (ins.mem !== undefined) text = text.replace(/^\S+/, (op) => `${op} ${ins.mem}${ins.op === "memory.copy" ? ` ${ins.srcMem ?? ins.mem}` : ""}`);
      if (/^local\.(get|set|tee) \d+$/.test(text)) text = text.replace(/\d+$/, () => names[ins.index] ?? String(ins.index));
      lines.push(`    ${"  ".repeat(depth)}${text.replace(/ offset=0$/, "")}`);
      if (ins.op === "block" || ins.op === "loop" || ins.op === "if" || ins.op === "else" || ins.op === "try_table") depth++;
    }
    lines.push(`  )`);
  });

  const referenced = [...new Set(ir.functions.flatMap((fn) => fn.body.filter((ins) => ins.op === "ref.func").map((ins) => ins.func)))];
  if (referenced.length) lines.push(`  (elem declare func ${referenced.map((f) => `$${f}`).join(" ")})`);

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

function formatInstr(ins, ir, funcImports) {
  switch (ins.op) {
    case "i32.const":
      return `i32.const ${ins.value}`;
    case "i64.const":
      return `i64.const ${ins.value}`;
    case "f64.const":
      return `f64.const ${ins.value}`;
    case "f32.const":
      return `f32.const ${ins.value}`;
    case "global.get":
      return `global.get $${ins.gid}`;
    case "global.set":
      return `global.set $${ins.gid}`;
    case "local.get":
      return `local.get ${ins.index}`;
    case "local.set":
      return `local.set ${ins.index}`;
    case "local.tee":
      return `local.tee ${ins.index}`;
    case "drop":
      return "drop";
    case "return":
      return "return";
    case "i32.eqz":
      return "i32.eqz";
    case "call":
      return `call $${ins.func}`;
    case "return_call":
      return `return_call $${ins.func}`;
    case "call_import":
      return `call (; ${ins.importKey} ;)`;
    case "string.const":
      return `global.get (; string ${JSON.stringify(ins.value)} ;)`;
    case "ref.null":
      return ins.heap === "extern" ? "ref.null extern" : `ref.null ${typeRef(ir, ins.typeIdx)}`;
    case "ref.is_null":
      return "ref.is_null";
    case "ref.as_non_null":
      return "ref.as_non_null";
    case "unreachable":
      return "unreachable";
    case "i32.load":
      return `i32.load offset=${ins.offset ?? 0}`;
    case "v128.load":
    case "v128.store":
      return `${ins.op} offset=${ins.offset} align=${1 << ins.align}`;
    case "i8x16.shuffle":
      return `i8x16.shuffle ${ins.lanes.join(" ")}`;
    case "i32.load8_s":
    case "i32.load16_s":
    case "i32.load8_u":
    case "i32.load16_u":
    case "i64.load":
    case "i32.store16":
    case "i64.store":
      return `${ins.op} offset=${ins.offset ?? 0}`;
    case "f32.load":
      return `f32.load offset=${ins.offset ?? 0}`;
    case "f64.load":
      return `f64.load offset=${ins.offset ?? 0}`;
    case "i32.store":
      return `i32.store offset=${ins.offset ?? 0}`;
    case "i32.store8":
      return `i32.store8 offset=${ins.offset ?? 0}`;
    case "f32.store":
      return `f32.store offset=${ins.offset ?? 0}`;
    case "f64.store":
      return `f64.store offset=${ins.offset ?? 0}`;
    case "f32.demote_f64":
      return "f32.demote_f64";
    case "f64.promote_f32":
      return "f64.promote_f32";
    case "memory.size":
      return "memory.size";
    case "memory.grow":
      return "memory.grow";
    case "memory.copy":
      return "memory.copy";
    case "memory.fill":
      return "memory.fill";
    case "struct.new":
      return `struct.new ${typeRef(ir, ins.typeIdx)}`;
    case "ref.func":
      return `ref.func $${ins.func}`;
    case "call_ref":
      return `call_ref ${typeRef(ir, ins.typeIdx)}`;
    case "return_call_ref":
      return `return_call_ref ${typeRef(ir, ins.typeIdx)}`;
    case "ref.cast":
      return `ref.cast (ref ${ins.nullable ? "null " : ""}${typeRef(ir, ins.typeIdx)})`;
    case "ref.test":
      return `ref.test (ref ${ins.nullable ? "null " : ""}${typeRef(ir, ins.typeIdx)})`;
    case "struct.get":
      return `struct.get ${typeRef(ir, ins.typeIdx)} ${ins.fieldIdx}`;
    case "struct.set":
      return `struct.set ${typeRef(ir, ins.typeIdx)} ${ins.fieldIdx}`;
    case "array.new":
      return `array.new ${typeRef(ir, ins.typeIdx)}`;
    case "array.new_default":
      return `array.new_default ${typeRef(ir, ins.typeIdx)}`;
    case "array.fill":
      return `array.fill ${typeRef(ir, ins.typeIdx)}`;
    case "array.copy":
      return `array.copy ${typeRef(ir, ins.typeIdx)} ${typeRef(ir, ins.srcTypeIdx ?? ins.typeIdx)}`;
    case "array.new_fixed":
      return `array.new_fixed ${typeRef(ir, ins.typeIdx)} ${ins.arity}`;
    case "array.get":
      return `array.get ${typeRef(ir, ins.typeIdx)}`;
    case "array.set":
      return `array.set ${typeRef(ir, ins.typeIdx)}`;
    case "array.len":
      return "array.len";
    case "block":
      return ins.result ? `block (result ${valTypeWat(ins.result)})` : "block";
    case "try_table":
      return `try_table ${ins.catches.map((c) => `(catch ${(ir.tags ?? []).findIndex((tag) => tag.key === c.tag)} ${c.depth})`).join(" ")}`;
    case "loop":
      return "loop";
    case "if":
      if (ins.result?.kind === "tuple") return `if (result ${ins.result.elements.map(valTypeWat).join(" ")})`;
      return ins.result ? `if (result ${typeof ins.result === "string" ? ins.result : valTypeWat(ins.result)})` : "if";
    case "else":
      return "else";
    case "end":
      return "end";
    case "br":
      return `br ${ins.depth}`;
    case "br_if":
      return `br_if ${ins.depth}`;
    default:
      if (ins.lane !== undefined) return `${ins.op} ${ins.lane}`;
      if (ins.op.includes("atomic") && ins.align !== undefined) return `${ins.op}${ins.offset ? ` offset=${ins.offset}` : ""}`;
      if (ins.op.includes(".")) return ins.op;
      return `;; ${ins.op}`;
  }
}

function typeRef(ir, idx) {
  const ht = ir.heapTypes[idx];
  if (ht.kind === "struct" || ht.kind === "func") return `$${ht.name}`;
  return `$${ht.watName ?? "arr"}`;
}
