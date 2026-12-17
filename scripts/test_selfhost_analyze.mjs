#!/usr/bin/env node
/**
 * Analysis ported to Indy (selfhost/analyze.indy) must learn what
 * src/compiler/analyze.js learns of a program: the same structs and their
 * layouts, aliases, folded consts, globals, function signatures, methods,
 * memories and module tables, or the same first error. Each test, example
 * and selfhost file is analyzed by both, with and without its test blocks,
 * and what each prints of the result is compared.
 *
 *   node scripts/test_selfhost_analyze.mjs [files...]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { instantiateIndy } from "../src/indy.js";
import { parseSource } from "../src/compiler/parser.js";
import { linkProgram } from "../src/compiler/link.js";
import { analyze } from "../src/compiler/analyze.js";
import { withCompileState, typeKey, boundChecks } from "../src/compiler/types.js";
import { STD_SOURCE } from "../src/compiler/std.js";
import { ARENA_SOURCE } from "../src/compiler/arena.js";
import { memoryModuleSource } from "../src/compiler/memories.js";
import { compileSelfhost, indyFiles } from "./test_selfhost.mjs";

const root = new URL("..", import.meta.url).pathname;
const libDir = join(root, "lib");

const readOrNull = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const librarySource = (name) =>
  name === "$std" ? STD_SOURCE : name === "$arena" ? ARENA_SOURCE : memoryModuleSource(name.slice("$mem_".length));

export async function loadIndyAnalysis() {
  const result = compileSelfhost("analyze_main.indy");
  const { exports } = await instantiateIndy(result.bytes, () => {}, result.neededEnv, { read_file: readOrNull, library_source: librarySource });
  return exports;
}

const flag = (b) => (b ? "1" : "0");
const key = (t) => (t ? typeKey(t) : "-");

function exprText(e) {
  switch (e.kind) {
    case "IntLit":
      return String(e.raw ?? e.value);
    case "FloatLit":
      return String(e.value);
    case "BoolLit":
      return String(e.value);
    case "Unary":
      return e.op + exprText(e.expr);
    case "StringLit":
      return `"${e.parts.map((p) => p.value).join("")}"`;
    case "TupleLit":
      return `(${e.elements.map(exprText).join(", ")})`;
    default:
      return "?";
  }
}

const literalText = (l) => (l.kind === "null" ? "null" : l.kind === "string" ? `string:"${l.value}"` : `${l.kind}:${l.value}`);
const paramsText = (ps) => ps.map((p) => `${p.mutable ? "mut " : ""}${p.name ?? ""}: ${key(p.type)}`).join(", ");

function builtinKind(f) {
  for (const [flagName, kind] of [["typed", "typed"], ["assert", "assert"], ["assertEq", "assert_eq"], ["tryCall", "try_call"], ["hash", "hash"], ["same", "same"], ["resize", "resize"], ["convert", "convert"], ["intOp", "int_op"], ["select", "select"], ["memory", "memory"], ["arena", "arena"], ["simd", "simd"]]) {
    if (f[flagName]) return kind;
  }
  return f.name;
}

function fnText(f) {
  if (f.builtin) return `builtin ${f.name} ${builtinKind(f)} (${paramsText(f.params)}) -> ${key(f.returnType)} ${f.arena ?? ""}`;
  if (f.generic) return `generic ${f.name} [${f.typeParams.join(", ")}] ${f.shortName} ${f.moduleName ?? ""} ${flag(f.pub)} ${f.methodOf ?? "-"} ${flag(f.inline)}`;
  return `fn ${f.name} (${paramsText(f.params)}) -> ${key(f.returnType)} ext=${flag(f.extern)} async=${flag(f.async)} crosses=${flag(f.crossesFn)} ${f.importModule} exp=${flag(f.exported)} pub=${flag(f.pub)} g=${flag(f.globalNs)} ${f.moduleName ?? ""} ${f.shortName} ${f.methodOf ?? "-"} inline=${flag(f.inline)} mut=${flag(f.hasMut)}`;
}

function analysisText(a) {
  const out = [];
  for (const s of a.structs.values()) {
    const kind = s.interface ? "interface" : s.generic ? "generic" : s.unitEnum ? "unit" : s.enum ? "enum" : "struct";
    out.push(`struct ${s.name} ${s.shortName} ${s.moduleName ?? ""} ${flag(s.pub)} ${kind} split=${flag(s.enum?.split)}`);
    for (const f of s.fields) out.push(`  field ${f.name}: ${typeKey(f.type)}`);
    for (const v of s.enum?.variants ?? []) {
      out.push(`  variant ${v.name} ${v.tag}`);
      for (const f of v.fields) out.push(`    value ${f.name}: ${typeKey(f.type)} @${f.slot} ${f.variant ?? ""}`);
    }
    for (const [name, slot] of s.enum?.shared ?? []) out.push(`  shared ${name} ${slot}`);
  }
  for (const [name, t] of a.aliases) out.push(`alias ${name} = ${typeKey(t)}`);
  for (const c of a.consts.values()) {
    let line = `const ${c.name} ${c.shortName} ${c.moduleName ?? ""} ${flag(c.pub)} ${flag(c.globalNs)}: ${typeKey(c.type)} = ${exprText(c.init)}`;
    if (c.table) line += ` table ${c.tableGid} ${typeKey(c.table.element)} [${c.table.values.map((v) => literalText({ kind: c.table.element.kind === "f32" || c.table.element.kind === "f64" ? c.table.element.kind : /64/.test(c.table.element.kind) ? "i64" : "i32", value: v })).join(" ")}]`;
    out.push(line);
  }
  for (const v of a.varList) {
    out.push(`var ${v.gid} ${v.shortName} ${v.moduleName ?? ""}: ${typeKey(v.type)} = ${literalText(v.literal)} store=${key(v.storeType)} ${flag(v.nonNullRead)} pub=${flag(v.pub)} g=${flag(v.globalNs)}`);
  }
  for (const f of a.funcs.values()) out.push(fnText(f));
  for (const [owner, table] of a.methods) for (const [name, f] of table) out.push(`method ${owner} ${name} ${f.name}`);
  for (const [owner, table] of a.genericMethods) for (const [name, f] of table) out.push(`gmethod ${owner} ${name} ${fnText(f)}`);
  if (a.memory) out.push(`memory ${a.memory.initial} ${a.memory.max ?? -1} ${flag(a.memory.wide)} ${flag(a.memory.shared)}`);
  for (const [name, m] of a.memories) out.push(`mem ${name} ${m.initial} ${m.max ?? -1} ${flag(m.wide)} ${flag(m.shared)} ${m.index}`);
  for (const name of a.globalNS.consts.keys()) out.push(`global const ${name}`);
  for (const name of a.globalNS.vars.keys()) out.push(`global var ${name}`);
  for (const [name, f] of a.globalNS.funcs) out.push(`global fn ${name} ${f.name}`);
  const mods = [];
  for (const [name, m] of a.modules) {
    for (const [short, f] of m.funcs) mods.push(`module ${name} fn ${short} ${f.name}`);
    for (const [short, c] of m.consts) mods.push(`module ${name} const ${short} ${c.name}`);
    for (const [short, v] of m.vars) mods.push(`module ${name} var ${short} ${v.gid}`);
    for (const [short, full] of m.structs) mods.push(`module ${name} struct ${short} ${full}`);
    for (const [short, full] of m.aliases) mods.push(`module ${name} alias ${short} ${full}`);
  }
  mods.sort();
  out.push(...mods);
  for (const b of boundChecks) out.push(`bound ${b.label} [${b.args.map(typeKey).join(", ")}] ${b.via ?? ""} ${b.span?.line}:${b.span?.col}`);
  return out.join("\n");
}

/** Small programs for the analysis's own mistakes and corners. */
const CASES = [
  "struct P\n  x: i32\nstruct P\n  y: i32\nfn main()\n  print(1)",
  "interface Shape\n  fn area(self) -> f64\n  fn area(self) -> f64\nfn main()\n  print(1)",
  "enum E\n  A\n  A\nfn main()\n  print(1)",
  "enum E\n  A(x: i32, x: i32)\nfn main()\n  print(1)",
  "struct P\n  x: i32\n  x: i32\nfn main()\n  print(1)",
  "type P = i32\nstruct P\n  x: i32\nfn main()\n  print(1)",
  "type A = B\ntype B = i32\nfn main()\n  print(1)",
  "struct P\n  x: Q\nfn main()\n  print(1)",
  "struct P\n  x: Lst[i32]\nfn main()\n  print(1)",
  "struct P\n  x: List\nfn main()\n  print(1)",
  "struct P\n  x: i32[i32]\nfn main()\n  print(1)",
  "struct P\n  m: Map[f64, i32]\nfn main()\n  print(1)",
  "struct P\n  m: Map[i32]\nfn main()\n  print(1)",
  "interface Shape\n  fn area(self) -> f64\nstruct P\n  s: Shape\nfn main()\n  print(1)",
  "const A = B + 1\nconst B = A\nfn main()\n  print(1)",
  "const A = 1 / 0\nfn main()\n  print(1)",
  "const A: i64 = 1 << 40\nconst B = A * 3\nconst C = -A\nconst D = ~5\nconst E = 7 % -3\nconst F = -7 / 2\nconst G: u32 = 4000000000\nconst H = G >> 3\nconst I = -1 >>> 4\nfn main()\n  print(A)",
  "const A: u64 = 18446744073709551615\nconst B = A / 3\nconst C = A > 5\nconst D = A >> 60\nconst E: u64 = A % 10\nfn main()\n  print(1)",
  "const A = 1.5 * 2.0\nconst B: f32 = 0.1\nconst C = B * 3.0\nconst D = -0.0\nconst E = f32(1) / 3.0\nconst F = 2.0 ** 10.0\nconst G = 3 ** 4\nconst H = i32(2.9)\nconst I = u32(-1.5)\nconst J = i64(1e30)\nconst K = f64(u64(18446744073709551615))\nfn main()\n  print(A)",
  "const A = \"ab\" + \"cd\"\nconst B = A == \"abcd\"\nconst C = \"a\" < \"b\"\nconst D = true and not false\nconst E = (1, 2.5, \"x\")\nfn main()\n  print(A)",
  "const A = 1.0 / 0.0\nfn main()\n  print(1)",
  "const A = -2147483648 / -1\nfn main()\n  print(1)",
  "const A = 2 ** -1\nfn main()\n  print(1)",
  "const A = foo()\nfn foo() -> i32\n  1\nfn main()\n  print(1)",
  "const A = \"x\\{1}\"\nfn main()\n  print(1)",
  "const A = null\nfn main()\n  print(1)",
  "const A: string = 5\nfn main()\n  print(1)",
  "const A = 1 + 2.0\nfn main()\n  print(1)",
  "const A = true < false\nfn main()\n  print(1)",
  "const A = \"a\" - \"b\"\nfn main()\n  print(1)",
  "const A = [1, 2, 3]\nconst B: f32[] = [1.5, 2.5]\nconst C: i64[] = [-1, 5000000000]\nfn main()\n  print(A[0])",
  "const A = []\nfn main()\n  print(1)",
  "const A: i32 = [1, 2]\nfn main()\n  print(1)",
  "const A = [\"a\"]\nfn main()\n  print(1)",
  "const A = [1, 2.5]\nfn main()\n  print(1)",
  "const A = [1, B]\nconst B = 2\nfn main()\n  print(1)",
  "const A: u32[] = [4294967295, 5000000000]\nfn main()\n  print(1)",
  "mut a: List[i32] = List[i32]()\nmut b = (1, 2)\nmut c: string? = null\nmut d = 5\nmut e: f32 = 2.5\nmut f: u64 = 7\nglobal mut g = 3\nfn main()\n  print(d)",
  "mut a = List[i32]()\nfn main()\n  print(1)",
  "mut a: string = 5\nfn main()\n  print(1)",
  "mut a: i64 = 5.5\nfn main()\n  print(1)",
  "mut a: f32x4 = f32x4_splat(1.0)\nfn main()\n  print(1)",
  "global mut print = 5\nfn main()\n  print(1)",
  "global mut x = 5\nglobal const x = 6\nfn main()\n  print(1)",
  "mut x = 1\nmut x = 2\nfn main()\n  print(1)",
  "fn f(a: i32, a: i32)\n  print(a)\nfn main()\n  print(1)",
  "fn f(mut a: (i32, i32))\n  print(1)\nfn main()\n  print(1)",
  "fn f()\n  print(1)\nfn f()\n  print(2)\nfn main()\n  print(1)",
  "fn arena_alloc()\n  print(1)\nfn main()\n  print(1)",
  "export fn f(mut a: i32)\n  print(a)\nfn main()\n  print(1)",
  "export inline fn f(a: i32)\n  print(a)\nfn main()\n  print(1)",
  "export fn f(a: (i32, i32))\n  print(1)\nfn main()\n  print(1)",
  "export fn f(a: slice_u8)\n  print(1)\nmemory 1\nfn main()\n  print(1)",
  "export fn f(a: f32x4)\n  print(1)\nfn main()\n  print(1)",
  "export fn f(a: fn((i32, i32)))\n  print(1)\nfn main()\n  print(1)",
  "export fn f(a: i32?)\n  print(1)\nfn main()\n  print(1)",
  "export fn f(a: string?, b: fn(i32) -> string, c: Extern) -> i32[]\n  [1].to_list()\n  [1]\nfn main()\n  print(1)",
  "extern fn f(a: i32[])\nfn main()\n  print(1)",
  "extern fn f(a: fn(i32) -> i32) -> string?\nextern fn g(x: f64, y: bool) -> Extern\nfn main()\n  print(1)",
  "export fn f[T](a: T)\n  print(1)\nfn main()\n  print(1)",
  "struct S\n  x: i32\nfn S.f[T](self, a: T)\n  print(1)\nfn S.f[T](self, a: T)\n  print(1)\nfn main()\n  print(1)",
  "struct S[T]\n  x: T\nfn S.f(self)\n  print(1)\nfn main()\n  print(1)",
  "struct S\n  x: i32\nfn S[T].f(self)\n  print(1)\nfn main()\n  print(1)",
  "struct S[T]\n  x: T\nfn S[A, B].f(self)\n  print(1)\nfn main()\n  print(1)",
  "struct S\n  x: i32\nfn S.f(self)\n  print(1)\nfn S.f(self)\n  print(2)\nfn main()\n  print(1)",
  "global fn memory_x()\n  print(1)\nfn main()\n  print(1)",
  "memory 1\nmemory scratch 1\nmut a: scratch.view_f32 = scratch.view_f32(0)\nfn main()\n  print(1)",
  "memory 1\nfn f(a: other.view_f32)\n  print(1)\nfn main()\n  print(1)",
  "memory 1\nmemory work 1 shared\nfn main()\n  print(1)",
  "memory 1 wide\nfn f(a: view_f32)\n  print(1)\nfn main()\n  print(1)",
  "memory 1\nmemory big 1 wide\nfn f(a: big.slice_u8)\n  print(1)\nfn main()\n  print(1)",
  "memory 1\nmemory main 1\nfn main()\n  print(1)",
  "memory 1..4 shared\nmemory b 1..2 shared\nmemory a 1\nfn f(x: a.view_i32, y: b.slice_f64)\n  print(1)\nfn main()\n  print(1)",
  "enum E\nfn main()\n  print(1)",
  "enum Shape\n  Circle(r: f64)\n  Rect(w: f64, h: f64)\n  Tri(a: f64, b: f64, c: f64)\n  Dot\nenum Tok\n  Num(span: i32, v: i64)\n  Name(span: i32, s: string)\n  End(span: i32)\nenum Wide\n  A(a: i32, b: i32)\n  B(c: string, d: List[i32])\n  C(e: (i32, i32))\nfn main()\n  print(1)",
  "struct Pair[A, B]\n  a: A\n  b: B\nstruct Use\n  p: Pair[i32, string]\n  q: Pair[Pair[i32, i32], f64]?\n  r: Map[string, List[i32]]\n  s: Set[(i32, bool)]\n  t: Result[i32, string]\nfn main()\n  print(1)",
  "struct P[T: Missing]\n  x: T\nfn main()\n  print(1)",
  "interface Area\n  fn area(self) -> f64\nstruct Box[T: Area]\n  x: T\nstruct Sq\n  s: f64\nfn Sq.area(self) -> f64\n  self.s\nstruct K\n  a: i32\nstruct U\n  b: Box[Sq]\n  m: Map[K, i32]\nfn main()\n  print(1)",
  "struct P\n  x: void\nfn main()\n  print(1)",
  "struct P\n  x: List[void]\nfn main()\n  print(1)",
  "struct P\n  x: Pair[i32]\nstruct Pair[A, B]\n  a: A\nfn main()\n  print(1)",
  "enum E[T]\nfn main()\n  print(1)",
];

/** What analyze.js makes of a source, printed as analyze_main.indy prints it. */
export function jsAnalyzeText(source, file, tests) {
  return withCompileState(() => {
    let program;
    try {
      program = parseSource(source, file);
    } catch {
      return "parse error";
    }
    try {
      program = linkProgram(program, { file, tests, readFile: (p) => readFileSync(p, "utf8") });
    } catch (e) {
      if (e.name === "ParseError") return "parse error";
      if (e.detail === undefined) throw e;
      return "link error";
    }
    try {
      return analysisText(analyze(program));
    } catch (e) {
      if (e.detail === undefined) throw e;
      return `error ${e.span?.line}:${e.span?.col}: ${e.detail}`;
    }
  });
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const named = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const indy = await loadIndyAnalysis();
  const files = named.length ? named : indyFiles(["tests", "examples", "selfhost"]);
  let failed = 0;
  let checked = 0;
  for (const file of files) {
    const path = join(root, file);
    const source = readFileSync(path, "utf8");
    for (const tests of [false, true]) {
      checked++;
      const js = jsAnalyzeText(source, path, tests);
      const mine = indy.analyze_text(source, path, tests, libDir);
      if (js !== mine) {
        failed++;
        const a = js.split("\n");
        const b = mine.split("\n");
        let i = 0;
        while (i < a.length && a[i] === b[i]) i++;
        console.log(`FAIL ${file}${tests ? " (tests)" : ""}: line ${i + 1}\n  analyze.js:   ${a[i]}\n  analyze.indy: ${b[i]}`);
      }
    }
  }
  if (!named.length) {
    for (const [i, source] of CASES.entries()) {
      checked++;
      const js = jsAnalyzeText(source, undefined, false);
      const mine = indy.analyze_text(source, "", false, libDir);
      if (js !== mine) {
        failed++;
        const a = js.split("\n");
        const b = mine.split("\n");
        let k = 0;
        while (k < a.length && a[k] === b[k]) k++;
        console.log(`FAIL case ${i}: line ${k + 1}\n  analyze.js:   ${a[k]}\n  analyze.indy: ${b[k]}`);
      }
    }
  }
  if (failed) {
    console.log(`${failed} of ${checked} analyses differ`);
    process.exit(1);
  }
  console.log(`the Indy analysis learns what analyze.js does of ${checked} programs of ${files.length} files`);
}
