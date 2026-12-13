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
    case "mask32x4":
      return "v128";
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
        lines.push(`${indent}(type $${ht.name} (sub${sup} (struct ${fields})))`);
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
    const max = ir.memory.max != null ? ` ${ir.memory.max}` : "";
    lines.push(`  (memory (export "memory") ${ir.memory.initial}${max})`);
  }

  for (const im of ir.imports) {
    const params = im.params
      .map((p) => (p === "ref_extern" ? "(ref extern)" : p))
      .join(" ");
    const results = im.results
      .map((r) => (r === "ref_extern" ? "(ref extern)" : r === "externref" ? "externref" : r))
      .join(" ");
    const paramPart = params ? ` (param ${params})` : "";
    const resultPart = results ? ` (result ${results})` : "";
    lines.push(`  (import "${im.module}" "${im.name}" (func ${paramPart}${resultPart}))`);
  }

  let importCount = ir.imports.length;
  // string const globals are imports too but globals not funcs — func indices start after func imports only
  const funcImports = ir.imports.length;

  ir.functions.forEach((fn, fi) => {
    const params = fn.params.map((p, i) => `(param $${fn.allLocals[i].name} ${valTypeWat(p)})`).join(" ");
    const returned = fn.returnType.kind === "void" ? [] : fn.returnType.kind === "tuple" ? fn.returnType.elements : [fn.returnType];
    const resultTypes = [...returned, ...(fn.extraResults ?? [])];
    const result = resultTypes.length ? ` (result ${resultTypes.map(valTypeWat).join(" ")})` : "";
    const typeUse = fn.sigKey ? ` (type $${fn.sigKey})` : "";
    lines.push(`  (func $${fn.name}${typeUse} ${params}${result}`);
    for (let i = fn.params.length; i < fn.allLocals.length; i++) {
      const l = fn.allLocals[i];
      lines.push(`    (local $${l.name} ${valTypeWat(l.type)})`);
    }
    for (const ins of fn.body) {
      lines.push(`    ${formatInstr(ins, ir, funcImports)}`);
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

function formatInstr(ins, ir, funcImports) {
  switch (ins.op) {
    case "i32.const":
      return `i32.const ${ins.value}`;
    case "i64.const":
      return `i64.const ${ins.value}`;
    case "f64.const":
      return `f64.const ${ins.value}`;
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
    case "f32x4.extract_lane":
    case "f32x4.replace_lane":
      return `${ins.op} ${ins.lane}`;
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
      return "block";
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
      if (ins.op.includes(".")) return ins.op;
      return `;; ${ins.op}`;
  }
}

function typeRef(ir, idx) {
  const ht = ir.heapTypes[idx];
  if (ht.kind === "struct" || ht.kind === "func") return `$${ht.name}`;
  return `$${ht.watName ?? "arr"}`;
}
