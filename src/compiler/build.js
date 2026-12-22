/**
 * The Indy compiler in Node.js: built from selfhost/ the first time it is
 * needed (stages.js), and kept in .cache/ under a hash of everything it was
 * built from, so a change to any of that builds it again.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCompiler } from "./compiler.js";
import { buildCompiler } from "./stages.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const main = join(root, "selfhost", "compile_main.indy");

/** A hash of everything the built compiler depends on. */
function sourceHash() {
  const hash = createHash("sha256");
  for (const dir of ["selfhost", "src/compiler", "bootstrap"]) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      if (!/\.(indy|js|wasm)$/.test(name)) continue;
      hash.update(`${dir}/${name}\0`);
      hash.update(readFileSync(join(root, dir, name)));
    }
  }
  return hash.digest("hex").slice(0, 16);
}

/** The compiler's module bytes, built now if the cache has none for these sources. */
export async function compilerBytes() {
  const cacheDir = join(root, ".cache");
  const file = `indy-compiler-${sourceHash()}.wasm`;
  const path = join(cacheDir, file);
  if (existsSync(path)) return readFileSync(path);
  const seed = { wasm: readFileSync(join(root, "bootstrap/indy.wasm")), library: readFileSync(join(root, "bootstrap/std.indy"), "utf8") };
  const bytes = await buildCompiler(main, (p) => readFileSync(p, "utf8"), seed);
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

export const loadBuiltCompiler = async () => loadCompiler(await compilerBytes());
