/**
 * The playground's compiler: the Indy compiler built to Wasm, where the
 * site was built with it (scripts/build_site.mjs), and otherwise, as in a
 * plain checkout, the JavaScript one. Both make the same modules. Only the
 * one in use is loaded.
 */
const BUILT = new URL("../src/compiler/indy-compiler.wasm", import.meta.url);

/** { name: "wasm" | "js", compile(source, options) } */
export async function loadPlaygroundCompiler() {
  try {
    const response = await fetch(BUILT);
    if (response.ok) {
      const { loadWasmCompiler } = await import("../src/compiler/wasm-compiler.js");
      const { compile } = await loadWasmCompiler(new Uint8Array(await response.arrayBuffer()));
      return { name: "wasm", compile };
    }
  } catch (error) {
    // A browser that cannot run it can still run the other.
    console.warn("the Wasm compiler did not load; using the JavaScript one", error);
  }
  const { compile } = await import("../src/compiler/compile.js");
  return { name: "js", compile };
}
