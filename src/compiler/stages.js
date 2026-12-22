import { loadCompiler } from "./compiler.js";

/**
 * Builds the Indy compiler from its source. The seed in bootstrap/, an
 * earlier build of it, builds it once; that build compiles the same source
 * again, with today's library and today's optimizer, and the second module is
 * the compiler. The first is thrown away, so it is not optimized: that saves
 * more than it costs, and the second comes out the same.
 *
 * `file` is selfhost/compile_main.indy's path and `readFile` reads it and its
 * imports. `seed` is { wasm, library }: the seed's bytes, and the library of
 * its own time, since today's may use what it does not know.
 */
export async function buildCompiler(file, readFile, seed) {
  const source = readFile(file);
  const older = await loadCompiler(seed.wasm, seed.library);
  const first = await loadCompiler(older.compile(source, { file, readFile, optimize: false }).bytes);
  return first.compile(source, { file, readFile }).bytes;
}
