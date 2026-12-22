#!/usr/bin/env node
/**
 * Builds the website: every file of the repository, as the site has always
 * served them, and the Indy compiler built to Wasm, which the pages
 * would otherwise build themselves.
 *
 *   node scripts/build_site.mjs [out-dir]      _site by default
 *
 * .github/workflows/pages.yml deploys the result.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compilerBytes } from "../src/compiler/build.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = resolve(process.argv[2] ?? join(root, "_site"));
const MARK = ".nojekyll";

if (existsSync(out)) {
  // Only a site made here is replaced.
  if (readdirSync(out).length && !existsSync(join(out, MARK))) {
    console.error(`${out} is not empty and is not a site this script built`);
    process.exit(1);
  }
  rmSync(out, { recursive: true });
}
mkdirSync(out, { recursive: true });
const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f && !f.startsWith("."));
for (const file of files) {
  mkdirSync(dirname(join(out, file)), { recursive: true });
  cpSync(join(root, file), join(out, file));
}
const bytes = await compilerBytes();
writeFileSync(join(out, "src/compiler/indy-compiler.wasm"), bytes);
// GitHub Pages serves the files as they are.
writeFileSync(join(out, MARK), "");
console.log(`built ${out}: ${files.length} files and the ${bytes.length}-byte compiler`);
