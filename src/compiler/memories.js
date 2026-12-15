/**
 * Named memories: `memory scratch 1..N` and `memory64 big 1..N` declare
 * memories beside the main one. Code reaches them through methods on the
 * name, as scratch.load_i32(p) or big.copy_in(dst, src, n). A memory64
 * memory takes and gives i64 addresses and sizes.
 */
import { tyI32, tyI64, tyU32, tyU64, tyF32, tyF64, tyVoid, tyMemView, tyMemSlice, SLICE_STORAGES, typeError as err } from "./types.js";

/** The library module that makes a named memory's slices, with their bounds check. */
export const memoryModuleName = (name) => `$mem_${name}`;

/** The memory const tables live in; no Indy name can have a dot. */
export const TABLES_MEMORY = "indy.tables";

/** Its source: slice_f32(offset, length) and the rest, checked against this memory's size. */
export function memoryModuleSource(name) {
  return `
fn slice_at(offset: i32, length: i32, stride: i32, kind: string) -> i64
  if offset < 0 or length < 0 or i64(offset) + i64(length) * i64(stride) > i64(${name}.size()) << 16
    panic("${name}.\\{kind}(\\{offset}, \\{length}) is outside memory '${name}'")
  if length == 0
    return 0
  (i64(length) << 32) | i64(offset)
${Object.entries(SLICE_STORAGES).map(([storage, size]) => `
fn at_${storage}(offset: i32, length: i32) -> i64
  slice_at(offset, length, ${size}, "slice_${storage}")
`).join("")}`;
}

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
export function namedMemoryMethods(wide = false) {
  const views = wide ? [] : Object.keys(SLICE_STORAGES).flatMap((t) => [`view_${t}`, `slice_${t}`]);
  const atomics = ["i32", "i64"].flatMap((w) => ["load", "store", "add", "sub", "and", "or", "xor", "swap", "cas", "wait"].map((op) => `atomic_${op}_${w}`));
  return [...Object.keys(NAMED_ACCESS).flatMap((t) => [`load_${t}`, `store_${t}`]), ...OTHER_METHODS, ...views, ...atomics, "atomic_notify"];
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
  // scratch.view_f32(p) and scratch.slice_f32(offset, length): like the main
  // memory's, but every access goes to this memory.
  const linear = /^(view|slice)_(\w+)$/.exec(method);
  if (linear && Object.hasOwn(SLICE_STORAGES, linear[2])) {
    if (memory.wide) err(`${memory.name}.${method}: views and slices hold 32-bit offsets, so a memory64 memory has none; use ${memory.name}.load_* and store_*`, span);
    if (linear[1] === "view") return record([param("ptr", tyI32)], () => tyMemView(linear[2], memory.name));
    return { ...record([param("offset", tyI32), param("length", tyI32)], () => tyMemSlice(linear[2], memory.name)), memory: false, arena: `${memoryModuleName(memory.name)}.at_${linear[2]}` };
  }
  // scratch.atomic_add_i32(p, v): the main memory's atomics, on this memory.
  if (/^atomic_/.test(method) && method !== "atomic_fence" && ctx.funcs.get(method)?.memory) {
    const main = ctx.funcs.get(method);
    return record([param("ptr", addr), ...main.params.slice(1)], () => main.returnType);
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
    case "copy_out": {
      needsMain();
      const main = ctx.memory?.wide ? tyI64 : tyI32;
      const n = memory.wide && ctx.memory?.wide ? tyI64 : tyI32;
      if (method === "copy_in") return record([param("dst", addr), param("src", main), param("n", n)], tyVoid);
      return record([param("dst", main), param("src", addr), param("n", n)], tyVoid);
    }
  }
  const has = `load_*, store_*, size, grow, fill, copy, copy_in, copy_out, atomic_*${memory.wide ? "" : ", view_* and slice_*"}`;
  err(
    /^arena_/.test(method)
      ? `${memory.name}.${method}: the arena works on the main memory; a named memory has ${has}`
      : method === "atomic_fence"
        ? "atomic_fence orders every memory: call it as atomic_fence()"
        : `memory '${memory.name}' has no method '${method}'; it has ${has}`,
    span
  );
}
