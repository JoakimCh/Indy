/**
 * The Indy compiler built to Wasm, for the CLI: selfhost/compile_main.indy
 * built by the JavaScript compiler the first time it is needed, and kept in
 * .cache/ under a hash of the sources it was built from, so a change to
 * either compiler builds it again.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../src/compiler/compile.js";
import { loadWasmCompiler } from "../src/compiler/wasm-compiler.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const cacheDir = join(root, ".cache");
const main = join(root, "selfhost", "compile_main.indy");

/** A hash of everything the built compiler depends on. */
function sourceHash() {
  const hash = createHash("sha256");
  for (const dir of ["selfhost", "src/compiler", "src/wasm"]) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      if (!/\.(indy|js)$/.test(name)) continue;
      hash.update(`${dir}/${name}\0`);
      hash.update(readFileSync(join(root, dir, name)));
    }
  }
  return hash.digest("hex").slice(0, 16);
}

/** The compiler's module bytes, built now if the cache has none for these sources. */
export function compilerBytes() {
  const file = `indy-compiler-${sourceHash()}.wasm`;
  const path = join(cacheDir, file);
  if (existsSync(path)) return readFileSync(path);
  const { bytes } = compile(readFileSync(main, "utf8"), { file: main, readFile: (p) => readFileSync(p, "utf8") });
  try {
    mkdirSync(cacheDir, { recursive: true });
    for (const old of readdirSync(cacheDir)) if (old !== file && /^indy-compiler-.*\.wasm$/.test(old)) rmSync(join(cacheDir, old), { force: true });
    // Renamed into place, so another run never reads half a file.
    const part = `${path}.${process.pid}`;
    writeFileSync(part, bytes);
    renameSync(part, path);
  } catch (error) {
    // A folder that cannot be written only means building it again next time.
    if (!["EACCES", "EPERM", "EROFS", "ENOSPC"].includes(error.code)) throw error;
  }
  return bytes;
}

/** The Wasm compiler, ready to compile: { compile(source, options) }. */
export async function loadCompiler() {
  return loadWasmCompiler(compilerBytes());
}
