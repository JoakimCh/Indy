/**
 * Assembler / encoder unit tests.
 *
 *   node scripts/test_assemble.mjs
 */

import { u32, s32, s64, f64, bytes, section } from "../src/wasm/encode.js";
import { assemble } from "../src/wasm/assemble.js";
import { COMPILE_OPTIONS } from "../src/host.js";
import { OPS, OP_LIST, IMM } from "../src/wasm/ops.js";
import { toInsBody } from "../src/compiler/ins.js";

let failed = 0;

function ok(name) {
  console.log(`OK  ${name}`);
}

function fail(name, detail) {
  failed++;
  console.error(`FAIL ${name}`);
  if (detail) console.error(" ", detail);
}

function assert(name, cond, detail) {
  if (cond) ok(name);
  else fail(name, detail ?? "assertion failed");
}

function eqBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function findSeq(hay, needle) {
  outer: for (let i = 0; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function voidMain(body, extras = {}) {
  return {
    heapTypes: extras.heapTypes ?? [],
    imports: extras.imports ?? [],
    stringConsts: extras.stringConsts ?? [],
    functions: [
      {
        name: extras.fnName ?? "main",
        params: extras.params ?? [],
        returnType: extras.returnType ?? { kind: "void" },
        locals: extras.locals ?? [],
        body,
      },
    ],
    exports: extras.exports ?? [{ name: "main", kind: "func", index: 0 }],
    memory: extras.memory ?? null,
  };
}

function mustValidate(name, ir) {
  let bytesOut;
  try {
    // The bodies here are written in the emitters' object form.
    for (const fn of ir.functions) fn.body = toInsBody(fn.body);
    bytesOut = assemble(ir);
  } catch (e) {
    fail(name, `assemble threw: ${e.message || e}`);
    return null;
  }
  if (!WebAssembly.validate(bytesOut, COMPILE_OPTIONS)) {
    fail(name, "WebAssembly.validate failed");
    return null;
  }
  ok(name);
  return bytesOut;
}

// --- encode.js ---

assert("u32(0)", eqBytes(u32(0), [0x00]));
assert("u32(127)", eqBytes(u32(127), [0x7f]));
assert("u32(128)", eqBytes(u32(128), [0x80, 0x01]));
assert("u32(16256)", eqBytes(u32(16256), [0x80, 0x7f]));

assert("s32(0)", eqBytes(s32(0), [0x00]));
assert("s32(-1)", eqBytes(s32(-1), [0x7f]));
assert("s32(63)", eqBytes(s32(63), [0x3f]));
assert("s32(64)", eqBytes(s32(64), [0xc0, 0x00]));
assert("s32(-64)", eqBytes(s32(-64), [0x40]));
assert("s32(-65)", eqBytes(s32(-65), [0xbf, 0x7f]));

assert("s64(0)", eqBytes(s64(0), [0x00]));
assert("s64(-1)", eqBytes(s64(-1n), [0x7f]));
assert("s64(128)", eqBytes(s64(128), [0x80, 0x01]));

{
  const enc = f64(1.5);
  const view = new DataView(new Uint8Array(enc).buffer);
  assert("f64(1.5) roundtrip", view.getFloat64(0, true) === 1.5);
}

assert("section wraps length", eqBytes(section(1, [0xaa, 0xbb]), [1, 2, 0xaa, 0xbb]));
assert("bytes flattens", eqBytes(bytes(1, [2, 3], 4), [1, 2, 3, 4]));

// --- assemble empty ---
mustValidate("assemble empty main", voidMain([]));

// --- i32 add ---
{
  const ir = voidMain(
    [
      { op: "local.get", index: 0 },
      { op: "local.get", index: 1 },
      { op: "i32.add" },
      { op: "return" },
    ],
    {
      fnName: "add",
      params: [{ kind: "i32" }, { kind: "i32" }],
      returnType: { kind: "i32" },
      exports: [{ name: "add", kind: "func", index: 0 }],
    }
  );
  const wasm = mustValidate("assemble i32 add", ir);
  if (wasm) {
    const { instance } = await WebAssembly.instantiate(wasm, {}, COMPILE_OPTIONS);
    assert("i32 add runs", instance.exports.add(20, 22) === 42);
  }
}

// --- memory + f32 convert opcodes ---
{
  const ir = voidMain(
    [
      { op: "i32.const", value: 0 },
      { op: "f64.const", value: 1.5 },
      { op: "f32.demote_f64" },
      { op: "f32.store", align: 2, offset: 0 },
      { op: "i32.const", value: 0 },
      { op: "f32.load", align: 2, offset: 0 },
      { op: "f64.promote_f32" },
      { op: "drop" },
      { op: "i32.const", value: 1 },
      { op: "memory.grow" },
      { op: "drop" },
      { op: "memory.size" },
      { op: "drop" },
    ],
    {
      memory: { initial: 1, max: 4 },
      exports: [
        { name: "main", kind: "func", index: 0 },
        { name: "memory", kind: "memory", index: 0 },
      ],
    }
  );
  const wasm = mustValidate("assemble memory + f32 convert", ir);
  if (wasm) {
    assert("opcode f32.demote_f64 is 0xb6", findSeq(wasm, [0xb6]) >= 0);
    assert("opcode f64.promote_f32 is 0xbb", findSeq(wasm, [0xbb]) >= 0);
    assert("opcode f32.store present", findSeq(wasm, [0x38]) >= 0);
    assert("opcode f32.load present", findSeq(wasm, [0x2a]) >= 0);
    assert("opcode memory.grow present", findSeq(wasm, [0x40, 0x00]) >= 0);
  }
}

// --- GC struct + ref.as_non_null ---
{
  const ir = voidMain(
    [
      { op: "i32.const", value: 7 },
      { op: "struct.new", typeIdx: 0 },
      { op: "local.set", index: 0 },
      { op: "local.get", index: 0 },
      { op: "ref.as_non_null" },
      { op: "struct.get", typeIdx: 0, fieldIdx: 0 },
      { op: "return" },
    ],
    {
      heapTypes: [
        {
          kind: "struct",
          name: "Box",
          fields: [{ name: "v", type: { kind: "i32" }, mutable: true }],
        },
      ],
      locals: [{ type: { kind: "struct", name: "Box" } }],
      returnType: { kind: "i32" },
    }
  );
  const wasm = mustValidate("assemble struct + ref.as_non_null", ir);
  if (wasm) {
    assert("opcode ref.as_non_null is 0xd4", findSeq(wasm, [0xd4]) >= 0);
    assert("GC struct.new prefix", findSeq(wasm, [0xfb, 0x00]) >= 0);
    const { instance } = await WebAssembly.instantiate(wasm, {}, COMPILE_OPTIONS);
    assert("struct.get returns 7", instance.exports.main() === 7);
  }
}

// --- array ---
{
  const ir = voidMain(
    [
      { op: "i32.const", value: 10 },
      { op: "i32.const", value: 20 },
      { op: "array.new_fixed", typeIdx: 0, arity: 2 },
      { op: "array.len" },
      { op: "return" },
    ],
    {
      heapTypes: [{ kind: "array", name: "array:i32", element: { kind: "i32" }, mutable: true }],
      returnType: { kind: "i32" },
    }
  );
  const wasm = mustValidate("assemble array.new_fixed + len", ir);
  if (wasm) {
    assert("GC array.new_fixed prefix", findSeq(wasm, [0xfb, 0x08]) >= 0);
    assert("GC array.len opcode", findSeq(wasm, [0xfb, 0x0f]) >= 0);
    const { instance } = await WebAssembly.instantiate(wasm, {}, COMPILE_OPTIONS);
    assert("array.len is 2", instance.exports.main() === 2);
  }
}

// --- string const + import ---
{
  const ir = voidMain(
    [
      { op: "string.const", value: "hi" },
      { op: "call_import", importKey: "env.print_str" },
    ],
    {
      stringConsts: ["hi"],
      imports: [{ module: "env", name: "print_str", params: ["externref"], results: [] }],
    }
  );
  const wasm = mustValidate("assemble string const + import", ir);
  if (wasm) {
    const lines = [];
    const { instance } = await WebAssembly.instantiate(
      wasm,
      {
        "": { hi: "hi" },
        env: { print_str: (s) => lines.push(String(s)) },
      },
      COMPILE_OPTIONS
    );
    instance.exports.main();
    assert("string import prints hi", lines.join("") === "hi");
  }
}

// --- control flow ---
{
  const ir = voidMain([
    { op: "block" },
    { op: "i32.const", value: 1 },
    { op: "br_if", depth: 0 },
    { op: "end" },
    { op: "i32.const", value: 0 },
    { op: "if" },
    { op: "else" },
    { op: "end" },
  ]);
  const wasm = mustValidate("assemble block/if/br_if", ir);
  if (wasm) {
    assert("opcode block 0x02", findSeq(wasm, [0x02, 0x40]) >= 0);
    assert("opcode if 0x04", findSeq(wasm, [0x04, 0x40]) >= 0);
    assert("opcode br_if 0x0d", findSeq(wasm, [0x0d]) >= 0);
  }
}

// --- i64.const ---
mustValidate(
  "assemble i64.const",
  voidMain([{ op: "i64.const", value: -1n }, { op: "drop" }, { op: "i64.const", value: 100 }, { op: "drop" }])
);

// --- memory.copy / memory.fill ---
{
  const ir = voidMain(
    [
      { op: "i32.const", value: 0 },
      { op: "i32.const", value: 0 },
      { op: "i32.const", value: 8 },
      { op: "memory.fill" },
      { op: "i32.const", value: 16 },
      { op: "i32.const", value: 0 },
      { op: "i32.const", value: 8 },
      { op: "memory.copy" },
    ],
    {
      memory: { initial: 1, max: null },
      exports: [
        { name: "main", kind: "func", index: 0 },
        { name: "memory", kind: "memory", index: 0 },
      ],
    }
  );
  const wasm = mustValidate("assemble memory.copy/fill", ir);
  if (wasm) {
    assert("opcode memory.fill 0xfc 0x0b", findSeq(wasm, [0xfc, 0x0b, 0x00]) >= 0);
    assert("opcode memory.copy 0xfc 0x0a", findSeq(wasm, [0xfc, 0x0a, 0x00, 0x00]) >= 0);
  }
}

// The op table: each opcode belongs to one op, except the two that are
// another op with an immediate of their own; and the facts the passes read
// are there.
{
  const ALIASES = new Map([["call_import", "call"], ["string.const", "global.get"]]);
  const byCode = new Map();
  const problems = [];
  for (const op of OPS.values()) {
    const key = `${op.prefix}:${op.code}`;
    const other = byCode.get(key);
    if (other && ALIASES.get(op.name) !== other.name) problems.push(`${op.name} and ${other.name} share an opcode`);
    if (!other) byCode.set(key, op);
    if (![null, 0xfb, 0xfc, 0xfd, 0xfe].includes(op.prefix)) problems.push(`${op.name} has prefix ${op.prefix}`);
    if (!Object.values(IMM).includes(op.imm)) problems.push(`${op.name} has immediate kind ${op.imm}`);
    if (op.imm === IMM.MEMARG && op.align === null) problems.push(`${op.name} has no natural alignment`);
    if (op.pure && !(Number.isInteger(op.pops) && Number.isInteger(op.pushes))) problems.push(`${op.name} is pure without a stack effect`);
  }
  assert("op table: one op per opcode, complete entries", problems.length === 0, problems.join("; "));
  assert("op table: pure ops each push one value", OP_LIST.filter((op) => op.pure).every((op) => op.pushes === 1));
  assert("op table: numbered in order", OP_LIST.every((op, i) => op.id === i && OPS.get(op.name) === op));
}

console.log(failed ? `\n${failed} failed` : "\nall assembler tests passed");
process.exit(failed ? 1 : 0);
