import { loadCompiler } from "./compiler.js";

/**
 * Builds the Indy compiler from its source. The archived JavaScript compiler
 * (bootstrap/) builds it once; that build compiles the same source again,
 * with today's library and today's optimizer, and the second module is the
 * compiler. The first is thrown away, so it is not optimized: that saves more
 * than it costs, and the second comes out the same. `file` is selfhost/compile_main.indy's path and `readFile` reads
 * it and its imports.
 */
export async function buildCompiler(file, readFile) {
  const { compile } = await import("../../bootstrap/compiler/compile.js");
  const source = readFile(file);
  const first = await loadCompiler(compile(source, { file, readFile, optimize: false }).bytes);
  return first.compile(source, { file, readFile }).bytes;
}
