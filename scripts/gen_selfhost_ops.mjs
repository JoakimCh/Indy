/**
 * Writes selfhost/ops.indy, the op table of src/wasm/ops.js for the Indy
 * compiler: the same ops with the same numbers, so an instruction means
 * the same in both. scripts/test_selfhost_asm.mjs checks the file is up to
 * date.
 *
 *   node scripts/gen_selfhost_ops.mjs [--check]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { IMM, OP_LIST } from "../src/wasm/ops.js";

const IMMS = Object.keys(IMM);

export function opsSource() {
  const constName = (name) => `OP_${name.replace(/[.]/g, "_").toUpperCase()}`;
  const seen = new Set();
  for (const op of OP_LIST) {
    const c = constName(op.name);
    if (seen.has(c)) throw new Error(`two ops make ${c}`);
    seen.add(c);
  }
  const num = (v) => (v === null ? -1 : v);
  const table = (name, values) => {
    const lines = [];
    for (let i = 0; i < values.length; i += 16) lines.push("  " + values.slice(i, i + 16).join(", "));
    return `pub const ${name} = [\n${lines.join(",\n")},\n]\n`;
  };
  const out = [];
  out.push("# The op table of src/wasm/ops.js, written by scripts/gen_selfhost_ops.mjs:");
  out.push("# do not edit. An op's number is the same here and there, so an");
  out.push("# instruction means the same in both compilers.");
  out.push("");
  out.push("# How an op's immediates are encoded and printed.");
  out.push("pub enum Imm");
  for (const k of IMMS) out.push(`  ${k}`);
  out.push("");
  out.push(`pub const OP_COUNT = ${OP_LIST.length}`);
  out.push("");
  out.push("# The byte before the opcode, or -1.");
  out.push(table("OP_PREFIX", OP_LIST.map((op) => num(op.prefix))));
  out.push("# The opcode: after a prefix, a LEB128 u32.");
  out.push(table("OP_CODE", OP_LIST.map((op) => op.code)));
  out.push("# The kind of immediate, as an Imm.");
  out.push(table("OP_IMM", OP_LIST.map((op) => IMMS.findIndex((k) => IMM[k] === op.imm))));
  out.push("# The natural alignment (log2) of a load or store, or -1.");
  out.push(table("OP_ALIGN", OP_LIST.map((op) => num(op.align))));
  out.push("# How many values it takes and gives, or -1 when that depends on it.");
  out.push(table("OP_POPS", OP_LIST.map((op) => num(op.pops))));
  out.push(table("OP_PUSHES", OP_LIST.map((op) => num(op.pushes))));
  out.push("# 1 when it has no effect and cannot trap.");
  out.push(table("OP_PURE", OP_LIST.map((op) => (op.pure ? 1 : 0))));
  out.push("# Each op's number.");
  for (const op of OP_LIST) out.push(`pub const ${constName(op.name)} = ${op.id}`);
  out.push("");
  out.push("mut OP_NAMES: string[] = [");
  for (let i = 0; i < OP_LIST.length; i += 6) out.push("  " + OP_LIST.slice(i, i + 6).map((op) => JSON.stringify(op.name)).join(", ") + ",");
  out.push("]");
  out.push("");
  out.push("# The op's name, as in WAT.");
  out.push("pub fn op_name(op: i32) -> string");
  out.push("  OP_NAMES[op]");
  out.push("");
  out.push("# The op's kind of immediate.");
  out.push("pub fn op_imm(op: i32) -> Imm");
  out.push("  Imm(OP_IMM[op])");
  out.push("");
  out.push("mut op_ids: Map[string, i32] = Map[string, i32]()");
  out.push("");
  out.push("# The op's number, from its name; -1 for none.");
  out.push("pub fn op_id(name: string) -> i32");
  out.push("  if op_ids.len == 0");
  out.push("    for i, n in OP_NAMES");
  out.push("      op_ids[n] = i");
  out.push("  op_ids.get_or(name, -1)");
  out.push("");
  return out.join("\n");
}

const path = fileURLToPath(new URL("../selfhost/ops.indy", import.meta.url));
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = opsSource();
  if (process.argv.includes("--check")) {
    if (readFileSync(path, "utf8") !== text) {
      console.error("selfhost/ops.indy is out of date: node scripts/gen_selfhost_ops.mjs");
      process.exit(1);
    }
  } else writeFileSync(path, text);
}
