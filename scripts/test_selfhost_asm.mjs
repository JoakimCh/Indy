#!/usr/bin/env node
/**
 * The assembler ported to Indy (selfhost/assemble.indy) must make the same
 * bytes as src/wasm/assemble.js. Each test and example is compiled by the
 * JavaScript compiler, plainly and optimized; its IR is handed to the Indy
 * assembler one call at a time (selfhost/asm_main.indy), and both
 * assemblers' modules and line marks must be the same.
 *
 *   node scripts/test_selfhost_asm.mjs [--quick] [files...]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { instantiateIndy } from "../src/indy.js";
import { compileProgram } from "../src/compiler/compile.js";
import { withCompileState, currentCompileState, nullReps, isVector } from "../src/compiler/types.js";
import { assemble } from "../src/wasm/assemble.js";
import { IMM, OP_LIST } from "../src/wasm/ops.js";
import { opsSource } from "./gen_selfhost_ops.mjs";
import { compileSelfhost, indyFiles } from "./test_selfhost.mjs";

const root = new URL("..", import.meta.url).pathname;

if (readFileSync(join(root, "selfhost/ops.indy"), "utf8") !== opsSource()) {
  console.error("selfhost/ops.indy is out of date: node scripts/gen_selfhost_ops.mjs");
  process.exit(1);
}

export async function loadIndyAssembler() {
  const result = compileSelfhost("asm_main.indy");
  const { exports } = await instantiateIndy(result.bytes, () => {}, result.neededEnv);
  return exports;
}

const PRIM = { i32: 0, i64: 1, u32: 2, u64: 3, f32: 4, f64: 5, bool: 6, string: 7, void: 8, Extern: 9, externref: 10, ref_extern: 11 };

/** Hands the JS compiler's IR to the Indy assembler, which then holds it. */
export function feedIr(asm, ir, reps) {
  const type = (t) => {
    if (typeof t === "string") {
      if (!(t in PRIM)) throw new Error(`no bridge for type ${t}`);
      return asm.t_prim(PRIM[t]);
    }
    if (t.kind in PRIM) return asm.t_prim(PRIM[t.kind]);
    if (isVector(t)) return asm.t_named(2, t.kind);
    switch (t.kind) {
      case "struct":
        return asm.t_named(0, t.name);
      case "enum":
        return asm.t_named(1, t.name);
      case "sigref":
        return asm.t_named(3, t.key);
      case "array":
        type(t.element);
        return asm.t_array(!!t.readonly);
      case "nullable":
        type(t.inner);
        return asm.t_nullable();
      case "tuple":
        t.elements.forEach(type);
        return asm.t_tuple(t.elements.length);
      case "func":
        t.params.forEach(type);
        type(t.ret);
        return asm.t_func(t.params.length);
      case "memview":
      case "memslice":
        return asm.t_view(t.kind === "memslice", t.storage, t.memory ?? "");
      default:
        throw new Error(`no bridge for type kind ${t.kind}`);
    }
  };
  asm.begin();
  for (const [name, inner] of reps) {
    type(inner);
    asm.null_rep(name);
  }
  for (const ht of ir.heapTypes) {
    if (ht.kind === "struct") {
      for (const f of ht.fields) {
        type(f.type);
        asm.field(f.name, !!f.mutable);
      }
      asm.heap_struct(ht.name, ht.supertype ?? -1, !!ht.final);
    } else if (ht.kind === "func") {
      ht.params.forEach(type);
      ht.results.forEach(type);
      asm.heap_func(ht.name, ht.params.length, ht.results.length);
    } else {
      type(ht.element);
      asm.heap_array(ht.name, ht.mutable !== false);
    }
  }
  for (const im of ir.imports) {
    im.params.forEach(type);
    im.results.forEach(type);
    asm.import_fn(im.module, im.name, im.params.length, im.results.length, !!im.async);
  }
  for (const [module, name] of ir.asyncImports ?? []) asm.async_import(module, name);
  for (const name of ir.asyncExports ?? []) asm.async_export(name);
  for (const tag of ir.tags ?? []) {
    tag.params.forEach(type);
    asm.tag(tag.module, tag.name, tag.key, tag.params.length);
  }
  for (const text of ir.stringConsts) asm.string_const(text);
  for (const ex of ir.exports) asm.export_item(ex.name, ex.kind ?? "func", ex.index);
  if (ir.start) asm.start(ir.start);
  const memory = (main, m) => asm.memory_item(main, m.name ?? "", BigInt(m.initial), BigInt(m.max ?? -1), !!m.wide, !!m.shared, m.index ?? 0);
  if (ir.memory) memory(true, ir.memory);
  for (const m of ir.memories ?? []) memory(false, m);
  for (const seg of ir.data ?? []) {
    for (const byte of seg.bytes) asm.data_byte(byte);
    asm.data(seg.memory, seg.offset);
  }
  for (const g of ir.globals ?? []) {
    const lit = g.literal;
    if (lit.kind === "i32") asm.lit_int(0, BigInt(lit.value));
    else if (lit.kind === "i64") asm.lit_int(1, BigInt(lit.value));
    else if (lit.kind === "f32") asm.lit_float(0, lit.value);
    else if (lit.kind === "f64") asm.lit_float(1, lit.value);
    else if (lit.kind === "null") asm.lit_null();
    else if (lit.kind === "array") {
      const ints = lit.element === "i32" || lit.element === "i64";
      for (const v of lit.values) {
        if (ints) asm.lit_array_int(BigInt(v));
        else asm.lit_array_float(v);
      }
      asm.lit_array(lit.element, lit.typeIdx);
    } else asm.lit_str(lit.value);
    type(g.type);
    if (g.storeType) type(g.storeType);
    asm.global_item(g.gid, !!g.mutable, !!g.storeType);
  }
  for (const fn of ir.functions) {
    fn.params.forEach(type);
    type(fn.returnType);
    (fn.extraResults ?? []).forEach(type);
    asm.func_begin(fn.name, fn.params.length, (fn.extraResults ?? []).length, fn.sigKey ?? "");
    if (fn.opaque) asm.opaque();
    for (const l of (fn.allLocals ?? []).slice(0, fn.params.length)) asm.param_name(l.name ?? "", !!l.name);
    for (const l of fn.locals) {
      type(l.type);
      asm.local(l.name ?? "", !!l.name);
    }
    let pos = null;
    asm.no_pos();
    for (const ins of fn.body) {
      if (ins.pos !== pos) {
        pos = ins.pos;
        if (pos) asm.at(pos.line, pos.col ?? 1, pos.file ?? "", !!pos.file);
        else asm.no_pos();
      }
      const { op, a, b, x } = ins;
      switch (OP_LIST[op].imm) {
        case IMM.I32:
        case IMM.I64:
          asm.ins_int(op, a, b, BigInt(x));
          break;
        case IMM.F32:
        case IMM.F64:
          asm.ins_num(op, a, b, x);
          break;
        case IMM.STRING:
        case IMM.GLOBAL:
        case IMM.FUNC:
        case IMM.IMPORT:
          asm.ins_name(op, a, b, x);
          break;
        case IMM.REF_NULL:
          if (x !== null) asm.ins_name(op, a, b, x);
          else asm.ins(op, a, b);
          break;
        case IMM.MEMARG:
        case IMM.MEMARG_EXACT:
        case IMM.MEMORY:
        case IMM.MEMORY_COPY:
          if (x !== null && x !== undefined) asm.ins_int(op, a, b, BigInt(x));
          else asm.ins(op, a, b);
          break;
        case IMM.SHUFFLE:
        case IMM.BR_TABLE:
          for (const v of x) asm.int_item(v);
          asm.ins_ints(op, a, b);
          break;
        case IMM.SELECT:
        case IMM.BLOCK:
        case IMM.IF:
          // A select's type given as text is its plain form.
          if (typeof x === "string" && OP_LIST[op].imm === IMM.SELECT) asm.ins_name(op, a, b, x);
          else if (x) {
            type(x);
            asm.ins_type(op, a, b);
          } else asm.ins(op, a, b);
          break;
        case IMM.TRY_TABLE:
          for (const c of x) asm.catch_item(c.tag, c.depth);
          asm.ins_catches(op, a, b);
          break;
        default:
          asm.ins(op, a, b);
      }
    }
  }
}

/** The first difference between the two assemblers on one compiled program, or null. */
export function compareAssemblers(asm, source, file, optimize, names) {
  let out = null;
  withCompileState(() => {
    let result;
    try {
      result = compileProgram(source, { file, optimize, readFile: (path) => readFileSync(path, "utf8") });
    } catch (e) {
      if (e.detail !== undefined || e.name === "ParseError") return;
      throw e;
    }
    const lines = [];
    const js = assemble(result.ir, { lines, names, sourceMappingURL: names ? "x.wasm.map" : undefined });
    feedIr(asm, result.ir, [...nullReps]);
    const n = asm.run(names, names ? "x.wasm.map" : "");
    const indy = new Uint8Array(n);
    for (let i = 0; i < n; i++) indy[i] = asm.byte_at(i);
    if (n !== js.length || indy.some((byte, i) => byte !== js[i])) {
      let at = 0;
      while (at < n && indy[at] === js[at]) at++;
      out = `bytes differ at ${at} of ${js.length} (Indy made ${n})`;
      return;
    }
    const jsLines = lines.map((m) => `${m.offset}:${m.line}:${m.col}:${m.file ?? ""}`);
    const count = asm.line_count();
    for (let i = 0; i < Math.max(count, jsLines.length); i++) {
      const mine = i < count ? asm.line_text(i) : "(none)";
      if (mine !== jsLines[i]) {
        out = `line mark ${i} differs: JavaScript ${jsLines[i]}, Indy ${mine}`;
        return;
      }
    }
  });
  return out;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const args = process.argv.slice(2);
  const quick = args.includes("--quick");
  const named = args.filter((a) => !a.startsWith("--"));
  const asm = await loadIndyAssembler();
  const files = named.length ? named : indyFiles(["tests", "examples", "selfhost"]);
  let failed = 0;
  let checked = 0;
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    for (const [optimize, names] of quick ? [[true, false]] : [[false, true], [true, false]]) {
      const diff = compareAssemblers(asm, source, join(root, file), optimize, names);
      checked++;
      if (diff) {
        failed++;
        console.log(`FAIL ${file} (${optimize ? "optimized" : "plain"}): ${diff}`);
      }
    }
  }
  if (failed) {
    console.log(`${failed} of ${checked} builds differ`);
    process.exit(1);
  }
  console.log(`the Indy assembler makes the same bytes as assemble.js for ${checked} builds of ${files.length} files`);
}
