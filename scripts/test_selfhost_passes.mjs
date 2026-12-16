#!/usr/bin/env node
/**
 * The passes ported to Indy (selfhost/cleanup.indy, optimize.indy,
 * tail_calls.indy and passes.indy) must leave the same functions as the
 * JavaScript ones. Each test and example is compiled by the JavaScript
 * compiler, plainly and optimized; its functions as the passes find them
 * go to the Indy passes (through selfhost/asm_main.indy), which the Indy
 * assembler then assembles, and the module must be the one the JavaScript
 * compiler made.
 *
 *   node scripts/test_selfhost_passes.mjs [--quick] [files...]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileProgram } from "../src/compiler/compile.js";
import { withCompileState, nullReps } from "../src/compiler/types.js";
import { assemble } from "../src/wasm/assemble.js";
import { IMM, OP_LIST } from "../src/wasm/ops.js";
import { loadIndyAssembler, feedIr } from "./test_selfhost_asm.mjs";
import { indyFiles } from "./test_selfhost.mjs";

const root = new URL("..", import.meta.url).pathname;

/** The first difference between the two compilers' passes on one program, or null. */
export function comparePasses(asm, source, file, optimize) {
  let out = null;
  withCompileState(() => {
    let result;
    try {
      result = compileProgram(source, { file, optimize, capturePasses: true, readFile: (path) => readFileSync(path, "utf8") });
    } catch (e) {
      if (e.detail !== undefined || e.name === "ParseError") return;
      throw e;
    }
    const lines = [];
    const js = assemble(result.ir, { lines });
    const input = result.ir.passInput;
    // lower.js gives a named memory's accesses its index after the passes,
    // which never look at it: here before.
    const memoryIndex = new Map((result.ir.memories ?? []).map((m) => [m.name, m.index]));
    const MEMORY_KINDS = new Set([IMM.MEMARG, IMM.MEMARG_EXACT, IMM.MEMORY, IMM.MEMORY_COPY]);
    const functions = input.functions.map((fn) => ({
      ...fn,
      body: fn.body.map((ins) => {
        if (typeof ins.x !== "string" || !MEMORY_KINDS.has(OP_LIST[ins.op].imm)) return ins;
        const out = ins.copy();
        out.x = memoryIndex.get(ins.x);
        return out;
      }),
    }));
    feedIr(asm, { ...result.ir, functions }, [...nullReps]);
    for (const name of input.roots) asm.root(name);
    asm.passes(input.optimize, input.small);
    const n = asm.run(false, "");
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
    for (const optimize of quick ? [true] : [false, true, "size"]) {
      const diff = comparePasses(asm, source, join(root, file), optimize);
      checked++;
      if (diff) {
        failed++;
        console.log(`FAIL ${file} (${optimize === true ? "optimized" : optimize || "plain"}): ${diff}`);
      }
    }
  }
  if (failed) {
    console.log(`${failed} of ${checked} builds differ`);
    process.exit(1);
  }
  console.log(`the Indy passes leave the same module as the JavaScript ones for ${checked} builds of ${files.length} files`);
}
