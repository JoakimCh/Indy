/**
 * Named memories: `memory scratch 1..N` and `memory64 big 1..N` declare
 * memories beside the main one. Code reaches them through methods on the
 * name, as scratch.load_i32(p) or big.copy_in(dst, src, n). A memory64
 * memory takes and gives i64 addresses and sizes.
 */
import { tyI32, tyI64, tyU32, tyU64, tyF32, tyF64, tyVoid, typeError as err } from "./types.js";

/** load_X and store_X: the Wasm op, its natural alignment, and the value type. */
export const NAMED_ACCESS = {
  i32: ["i32.load", "i32.store", 2, tyI32],
  u8: ["i32.load8_u", "i32.store8", 0, tyU32],
  u16: ["i32.load16_u", "i32.store16", 1, tyU32],
  i8: ["i32.load8_s", "i32.store8", 0, tyI32],
  i16: ["i32.load16_s", "i32.store16", 1, tyI32],
  i64: ["i64.load", "i64.store", 3, tyI64],
  u32: ["i32.load", "i32.store", 2, tyU32],
  u64: ["i64.load", "i64.store", 3, tyU64],
  f32: ["f32.load", "f32.store", 2, tyF32],
  f64: ["f64.load", "f64.store", 3, tyF64],
};

const OTHER_METHODS = ["size", "grow", "fill", "copy", "copy_in", "copy_out"];

/** Every method a named memory has, for messages and the editor. */
export function namedMemoryMethods() {
  return [...Object.keys(NAMED_ACCESS).flatMap((t) => [`load_${t}`, `store_${t}`]), ...OTHER_METHODS];
}

/** The named memory `name` refers to, unless a local of that name hides it. */
export function namedMemory(name, env, ctx) {
  if (!ctx.memories?.has(name)) return null;
  if (env?.types?.has(name)) return null;
  return ctx.memories.get(name);
}

/** The builtin that memory.method(...) calls. */
export function namedMemoryMethod(memory, method, ctx, span) {
  const addr = memory.wide ? tyI64 : tyI32;
  const param = (name, type) => ({ name, type: type() });
  const record = (params, returnType) => ({
    name: `${memory.name}.${method}`,
    method,
    builtin: true,
    memory: true,
    named: memory,
    params,
    returnType: returnType(),
  });
  const access = /^(load|store)_(\w+)$/.exec(method);
  if (access && Object.hasOwn(NAMED_ACCESS, access[2])) {
    const value = NAMED_ACCESS[access[2]][3];
    return access[1] === "load" ? record([param("ptr", addr)], value) : record([param("ptr", addr), param("v", value)], tyVoid);
  }
  const needsMain = () => {
    if (!ctx.memory) err(`${memory.name}.${method} copies to or from the main memory, so it needs a \`memory N\` line too`, span);
  };
  switch (method) {
    case "size":
      return record([], addr);
    case "grow":
      return record([param("pages", addr)], addr);
    case "fill":
      return record([param("dst", addr), param("byte", tyI32), param("n", addr)], tyVoid);
    case "copy":
      return record([param("dst", addr), param("src", addr), param("n", addr)], tyVoid);
    // Between two memories the count has the narrower address type.
    case "copy_in":
      needsMain();
      return record([param("dst", addr), param("src", tyI32), param("n", tyI32)], tyVoid);
    case "copy_out":
      needsMain();
      return record([param("dst", tyI32), param("src", addr), param("n", tyI32)], tyVoid);
  }
  const mainOnly = /^(view_|slice_|arena_|atomic_)/.test(method);
  err(
    mainOnly
      ? `${memory.name}.${method}: views, slices, arena_alloc and atomics use the main memory; a named memory has load_*, store_*, size, grow, fill, copy, copy_in and copy_out`
      : `memory '${memory.name}' has no method '${method}'; it has load_*, store_*, size, grow, fill, copy, copy_in and copy_out`,
    span
  );
}
