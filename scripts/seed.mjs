#!/usr/bin/env node
/**
 * The seed, bootstrap/indy.wasm: the Indy compiler, built from an earlier
 * commit, that builds today's.
 *
 *   node scripts/seed.mjs update          make it anew from this commit
 *   node scripts/seed.mjs verify          build it again from the commit it names, and compare
 *   node scripts/seed.mjs verify --all    the same for every seed before it
 *
 * Update it when the compiler's own source is to use something the seed does
 * not know. That takes two commits: one that teaches the compiler the new
 * thing, and after it one with the new seed.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, maxBuffer: 2 ** 30, stdio: ["ignore", "pipe", "pipe"] });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The seed the checkout in dir makes, by its own code: the compiler built for size, and the library it knows. */
async function seedOf(dir) {
  const module = (path) => import(pathToFileURL(join(dir, path)).href);
  const { compile } = await (await module("src/compiler/build.js")).loadBuiltCompiler();
  const { STD_SOURCE } = await module("src/compiler/std.js");
  const file = join(dir, "selfhost/compile_main.indy");
  const readFile = (path) => readFileSync(path, "utf8");
  return { wasm: compile(readFile(file), { file, readFile, optimize: "size" }).bytes, library: STD_SOURCE };
}

async function update() {
  const changed = git("status", "--porcelain", "--", "selfhost", "src", "lib", "bootstrap").toString();
  if (changed) throw new Error(`commit these first, so that the seed can name the commit it is made from:\n${changed}`);
  console.log("running every test first");
  execFileSync(process.execPath, [join(root, "scripts/test_all.mjs")], { stdio: ["ignore", "ignore", "inherit"] });
  const { wasm, library } = await seedOf(root);
  // As a seed, it must make the compiler that made it.
  const { buildCompiler } = await import("../src/compiler/stages.js");
  const { compilerBytes } = await import("../src/compiler/build.js");
  const built = await buildCompiler(join(root, "selfhost/compile_main.indy"), (path) => readFileSync(path, "utf8"), { wasm, library });
  if (!Buffer.from(built).equals(Buffer.from(await compilerBytes()))) throw new Error("the new seed builds another compiler than the one that made it");
  const commit = git("rev-parse", "HEAD").toString().trim();
  writeFileSync(join(root, "bootstrap/indy.wasm"), wasm);
  writeFileSync(join(root, "bootstrap/std.indy"), library);
  writeFileSync(join(root, "bootstrap/seed.json"), `${JSON.stringify({ commit, wasm: sha256(wasm), library: sha256(library) }, null, 2)}\n`);
  console.log(`bootstrap/ holds the compiler of ${commit.slice(0, 7)}: ${wasm.length} bytes`);
}

async function verify(all) {
  let seed = JSON.parse(readFileSync(join(root, "bootstrap/seed.json"), "utf8"));
  const held = { wasm: readFileSync(join(root, "bootstrap/indy.wasm")), library: readFileSync(join(root, "bootstrap/std.indy")) };
  for (const part of ["wasm", "library"]) if (sha256(held[part]) !== seed[part]) throw new Error(`the ${part} in bootstrap/ is not the one seed.json describes`);
  while (seed) {
    const dir = mkdtempSync(join(tmpdir(), "indy-seed-"));
    try {
      execFileSync("tar", ["-x", "-C", dir], { input: git("archive", seed.commit) });
      const made = await seedOf(dir);
      for (const part of ["wasm", "library"]) if (sha256(made[part]) !== seed[part]) throw new Error(`commit ${seed.commit} makes another ${part} than the seed that names it`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    console.log(`${seed.commit.slice(0, 7)} makes the same seed, byte for byte`);
    if (!all) return;
    const before = seed.commit;
    seed = null;
    if (git("ls-tree", before, "bootstrap/seed.json").length) seed = JSON.parse(git("show", `${before}:bootstrap/seed.json`).toString());
    else console.log(`${before.slice(0, 7)} was built by the JavaScript compiler in its bootstrap/`);
  }
}

const [what, option] = process.argv.slice(2);
if (what === "update") await update();
else if (what === "verify") await verify(option === "--all");
else {
  console.error("usage: node scripts/seed.mjs update | verify [--all]");
  process.exit(1);
}
