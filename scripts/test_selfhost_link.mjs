#!/usr/bin/env node
/**
 * The linker ported to Indy (selfhost/link.indy) must link a program as
 * src/compiler/link.js does: the same items, named for the same modules,
 * the same table of each module's names, or the same error. Each test,
 * example and selfhost file is linked by both, and with its test blocks
 * too, and what each prints of the result is compared.
 *
 *   node scripts/test_selfhost_link.mjs [files...]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { instantiateIndy } from "../src/indy.js";
import { parseSource } from "../src/compiler/parser.js";
import { linkProgram } from "../src/compiler/link.js";
import { withCompileState } from "../src/compiler/types.js";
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

export async function loadIndyLinker() {
  const result = compileSelfhost("link_main.indy");
  const { exports } = await instantiateIndy(result.bytes, () => {}, result.neededEnv, { read_file: readOrNull, library_source: librarySource });
  return exports;
}

const flag = (b) => (b ? "1" : "0");

/** What link.js makes of a source, printed as link_main.indy prints it. */
export function jsLinkText(source, file, tests) {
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
      return `error ${e.span?.line}:${e.span?.col}: ${e.detail}`;
    }
    const out = [`entry ${program.entryModule}`];
    for (const f of program.funcs) out.push(`fn ${f.name} ${f.moduleName} ${f.shortName} ${flag(f.pub)} ${f.methodOf ?? "-"}`);
    for (const s of program.structs) out.push(`struct ${s.name} ${s.moduleName} ${s.shortName} ${flag(s.pub)}`);
    for (const a of program.aliases) out.push(`alias ${a.name} ${a.moduleName} ${a.shortName} ${flag(a.pub)}`);
    for (const c of program.consts) out.push(`const ${c.name} ${c.moduleName} ${c.shortName} ${flag(c.pub)}`);
    for (const v of program.vars) out.push(`var ${v.name} ${v.gid} ${v.moduleName} ${v.shortName}`);
    for (const m of program.modules) out.push(`module ${m.name}`);
    const table = [];
    for (const [module, kinds] of Object.entries(program.moduleTable)) {
      for (const kind of ["structs", "aliases", "consts", "vars", "funcs"]) {
        for (const [short, full] of Object.entries(kinds[kind] ?? {})) table.push(`table ${module} ${kind} ${short} ${full ?? ""}`);
      }
    }
    table.sort();
    out.push(...table);
    return out.join("\n");
  });
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const named = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const linker = await loadIndyLinker();
  const files = named.length ? named : indyFiles(["tests", "examples", "selfhost"]);
  let failed = 0;
  let checked = 0;
  for (const file of files) {
    const path = join(root, file);
    const source = readFileSync(path, "utf8");
    for (const tests of [false, true]) {
      checked++;
      const js = jsLinkText(source, path, tests);
      const indy = linker.link_text(source, path, tests, libDir);
      if (js !== indy) {
        failed++;
        const a = js.split("\n");
        const b = indy.split("\n");
        let i = 0;
        while (i < a.length && a[i] === b[i]) i++;
        console.log(`FAIL ${file}${tests ? " (tests)" : ""}: line ${i + 1}\n  link.js:   ${a[i]}\n  link.indy: ${b[i]}`);
      }
    }
  }
  if (failed) {
    console.log(`${failed} of ${checked} links differ`);
    process.exit(1);
  }
  console.log(`the Indy linker links ${checked} programs of ${files.length} files as link.js does`);
}
