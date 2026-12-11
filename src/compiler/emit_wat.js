import { heapTypeGroups, heapTypeIndices, heapTypeKey } from "../wasm/heap-types.js";

const textEncoder = new TextEncoder();

function quote(text) {
  let quoted = '"';
  for (const byte of textEncoder.encode(text)) {
    quoted += byte >= 0x20 && byte <= 0x7e && byte !== 0x22 && byte !== 0x5c
      ? String.fromCharCode(byte)
      : "\\" + byte.toString(16).padStart(2, "0");
  }
  return quoted + '"';
}

function numberLiteral(kind, value) {
  if (kind === "i32") return String(value | 0);
  if (kind === "i64") return String(value);
  if (Number.isNaN(value)) return "nan";
  if (value === Infinity) return "inf";
  if (value === -Infinity) return "-inf";
  return Object.is(value, -0) ? "-0.0" : String(value);
}

function valTypeWat(type, indices) {
  if (typeof type === "string") return type === "ref_extern" ? "(ref extern)" : type;
  const key = heapTypeKey(type);
  if (key !== null) {
    const nullable = type.kind === "nullable" ? "null " : "";
    return `(ref ${nullable}$type${indices.get(key)})`;
  }
  switch (type.kind) {
    case "i32":
    case "bool":
    case "memview":
      return "i32";
    case "i64":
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
      return valTypeWat(type.inner, indices);
    default:
      throw new Error(`Missing WAT value type '${type.kind}'`);
  }
}

export function emitWat(ir) {
  const lines = ["(module"];
  const indices = heapTypeIndices(ir.heapTypes);
  const type = (t) => valTypeWat(t, indices);
  const strings = new Map(ir.stringConsts.map((value, index) => [value, `$str${index}`]));
  const imports = new Map(ir.imports.map((im, index) => [`${im.module}.${im.name}`, `$import${index}`]));
  const globals = new Map((ir.globals ?? []).map((g, index) => [g.gid, `$global${index}`]));
  const context = { type, strings, imports, globals };

  let index = 0;
  for (const group of heapTypeGroups(ir.heapTypes, indices)) {
    lines.push("  (rec");
    for (const ht of group) {
      const name = `$type${index++}`;
      if (ht.kind === "struct") {
        const fields = ht.fields.map((field) => {
          const value = type(field.type);
          return `(field $${field.name} ${field.mutable ? `(mut ${value})` : value})`;
        });
        lines.push(`    (type ${name} (sub (struct ${fields.join(" ")}))) ;; ${ht.name}`);
      } else {
        lines.push(`    (type ${name} (sub (array (mut ${type(ht.element)}))))`);
      }
    }
    lines.push("  )");
  }

  for (const [value, label] of strings) {
    lines.push(`  (import "" ${quote(value)} (global ${label} externref))`);
  }

  for (const im of ir.imports) {
    const label = imports.get(`${im.module}.${im.name}`);
    const params = im.params.length ? ` (param ${im.params.map(type).join(" ")})` : "";
    const results = im.results.length ? ` (result ${im.results.map(type).join(" ")})` : "";
    lines.push(`  (import ${quote(im.module)} ${quote(im.name)} (func ${label}${params}${results}))`);
  }

  if (ir.memory) {
    const max = ir.memory.max != null ? ` ${ir.memory.max}` : "";
    lines.push(`  (memory ${ir.memory.initial}${max})`);
  }

  for (const g of ir.globals ?? []) {
    const valueType = type(g.type);
    const storage = g.mutable ? `(mut ${valueType})` : valueType;
    const { kind, value } = g.literal;
    const init = kind === "string"
      ? `global.get ${strings.get(value)}`
      : `${kind}.const ${numberLiteral(kind, value)}`;
    lines.push(`  (global ${globals.get(g.gid)} ${storage} (${init})) ;; ${g.gid.replace(/[\r\n]/g, " ")}`);
  }

  for (const fn of ir.functions) {
    const params = fn.params.map((p) => ` (param ${type(p)})`).join("");
    const result = fn.returnType.kind === "void" ? "" : ` (result ${type(fn.returnType)})`;
    lines.push(`  (func $${fn.name}${params}${result}`);
    for (const local of fn.locals) {
      lines.push(`    (local ${type(local.type)}) ;; ${local.name}`);
    }
    let indent = "    ";
    for (const ins of fn.body) {
      if (ins.op === "end" || ins.op === "else") indent = indent.slice(2);
      lines.push(indent + formatInstr(ins, context));
      if (["block", "loop", "if", "else"].includes(ins.op)) indent += "  ";
    }
    lines.push("  )");
  }

  for (const ex of ir.exports) {
    const target = ex.kind === "memory" ? "memory " + ex.index : "func $" + ir.functions[ex.index].name;
    lines.push(`  (export ${quote(ex.name)} (${target}))`);
  }
  lines.push(")");
  return lines.join("\n");
}

function formatInstr(ins, { type, strings, imports, globals }) {
  const op = ins.op;
  switch (op) {
    case "i32.const":
    case "i64.const":
    case "f64.const":
      return `${op} ${numberLiteral(op.slice(0, 3), ins.value)}`;
    case "global.get":
    case "global.set":
      return `${op} ${globals.get(ins.gid)}`;
    case "local.get":
    case "local.set":
    case "local.tee":
      return `${op} ${ins.index}`;
    case "call":
      return `call $${ins.func}`;
    case "call_import":
      return `call ${imports.get(ins.importKey)}`;
    case "string.const":
      return `global.get ${strings.get(ins.value)}`;
    case "ref.null":
      return ins.heap === "extern" ? "ref.null extern" : `ref.null $type${ins.typeIdx}`;
    case "i32.load":
    case "i32.load8_u":
    case "i32.store":
    case "i32.store8":
    case "f32.load":
    case "f32.store":
    case "f64.load":
    case "f64.store":
    case "v128.load":
    case "v128.store": {
      const alignment = ins.align === undefined ? "" : ` align=${2 ** ins.align}`;
      return `${op} offset=${ins.offset ?? 0}${alignment}`;
    }
    case "f32x4.extract_lane":
    case "f32x4.replace_lane":
      return `${op} ${ins.lane}`;
    case "struct.get":
    case "struct.set":
      return `${op} $type${ins.typeIdx} ${ins.fieldIdx}`;
    case "struct.new":
    case "array.new_default":
    case "array.get":
    case "array.set":
      return `${op} $type${ins.typeIdx}`;
    case "array.new_fixed":
      return `${op} $type${ins.typeIdx} ${ins.arity}`;
    case "if":
      return ins.result ? `if (result ${type(ins.result)})` : "if";
    case "br":
    case "br_if":
      return `${op} ${ins.depth}`;
    default:
      return op;
  }
}
