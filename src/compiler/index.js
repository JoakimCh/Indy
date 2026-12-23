/**
 * The Indy compiler, ready to use: importing this waits until it is loaded.
 *
 *   import { compile, format } from "./compiler/index.js";
 */
const compiler = globalThis.process?.versions?.node
  ? await (await import("./build.js")).loadBuiltCompiler()
  : await (await import("./browser.js")).loadBrowserCompiler();

export const { compile, format, outline, names, locals, callBefore, parameterRanges, builtins } = compiler;
export { IndyError } from "./errors.js";
