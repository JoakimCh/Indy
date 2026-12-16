/** The program's names and types before any code is made: structs, enums, functions, constants, and what crosses to JavaScript. */
import { didYouMean } from "./suggest.js";
import { TypeError, typeError as err, resolveAstType, typeEquals, isAssignable, typeName, conversionHint, tyI32, tyI64, tyU32, tyU64, tyF32, tyF64, tyBool, tyString, tyVoid, tyMemView, tyMemSlice, tyArray, isVector, isNumeric, isInt, isWide, wasmKind, unwrapNullable, asNullable, isRefType, reprType, boundChecks, SLICE_STORAGES, layoutEnum } from "./types.js";
import { lookupName, moduleRecord, visibleMember } from "./resolve-names.js";
import { ARENA_MODULE } from "./arena.js";
import { STD_MODULE } from "./std.js";
import { SIMD_BUILTINS } from "./simd.js";
import { foldConstant } from "./const-fold.js";
import { fnDef, assignStmt, ident, globalRef } from "./ast.js";
import { I } from "./ins.js";

/**
 * Conversions the compiler emits as Wasm instructions, not host calls. Each
 * is named `from_to`. Between two integer types of one width the bits stay
 * the same; widening extends by the source's sign; narrowing keeps the low
 * 32 bits; float to integer saturates.
 */
export const NUMBER_TYPES = { i32: tyI32, i64: tyI64, u32: tyU32, u64: tyU64, f32: tyF32, f64: tyF64 };

export function conversionOp(from, to) {
  if (from === to) return null;
  const src = wasmKind(from);
  const dst = wasmKind(to);
  const sign = from === "u32" || from === "u64" ? "u" : "s";
  if (dst === "f64" && src === "f32") return "f64.promote_f32";
  if (dst === "f32" && src === "f64") return "f32.demote_f64";
  if (dst === "f32" || dst === "f64") return `${dst}.convert_${src}_${sign}`;
  const toSign = to === "u32" || to === "u64" ? "u" : "s";
  if (src === "f32" || src === "f64") return `${dst}.trunc_sat_${src}_${toSign}`;
  if (src === dst) return "nop";
  return dst === "i64" ? `i64.extend_i32_${sign}` : "i32.wrap_i64";
}

/**
 * Integer operations that work on either i32 or i64. The first argument picks
 * the width; a literal in the other position adopts it.
 */
export const JS_MATH_ONE = ["sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "exp", "expm1", "log", "log1p", "log2", "log10", "cbrt"];
export const JS_MATH_TWO = ["pow", "atan2", "hypot"];

export const INT_OPS = new Map([
  ["rotl", { op: "rotl", arity: 2 }],
  ["rotr", { op: "rotr", arity: 2 }],
  ["clz", { op: "clz", arity: 1 }],
  ["ctz", { op: "ctz", arity: 1 }],
  ["popcnt", { op: "popcnt", arity: 1 }],
  ["bswap", { op: "bswap", arity: 1 }],
  // Longer names for the same operations.
  ["rotate_left", { op: "rotl", arity: 2 }],
  ["rotate_right", { op: "rotr", arity: 2 }],
  ["leading_zeros", { op: "clz", arity: 1 }],
  ["trailing_zeros", { op: "ctz", arity: 1 }],
  ["count_ones", { op: "popcnt", arity: 1 }],
  ["swap_bytes", { op: "bswap", arity: 1 }],
  // These also take f32 and f64, and compare u32/u64 as unsigned.
  ["min", { op: "min", arity: 2, numeric: true }],
  ["max", { op: "max", arity: 2, numeric: true }],
  ["abs", { op: "abs", arity: 1, numeric: true }],
  // Rounding and square root take f32 or f64: each is one Wasm instruction.
  ["sqrt", { op: "sqrt", arity: 1, float: true }],
  ["floor", { op: "floor", arity: 1, float: true }],
  ["ceil", { op: "ceil", arity: 1, float: true }],
  ["trunc", { op: "trunc", arity: 1, float: true }],
  ["round", { op: "nearest", arity: 1, float: true }],
  // These have no instruction: each calls JavaScript's Math, which every
  // loader passes as the "indy:math" import module. An f32 goes as an f64.
  ...JS_MATH_ONE.map((name) => [name, { op: `js:${name}`, arity: 1, float: true }]),
  ...JS_MATH_TWO.map((name) => [name, { op: `js:${name}`, arity: 2, float: true }]),
]);

export function analyze(program) {
  boundChecks.length = 0;
  const structs = new Map();
  for (const s of program.structs) {
    if (structs.has(s.name)) err(`duplicate struct '${s.name}'`, s.span);
    if (s.interface) {
      const seen = new Set();
      for (const m of s.methods) {
        if (seen.has(m.name)) err(`duplicate method '${m.name}' in interface ${s.shortName || s.name}`, m.span);
        seen.add(m.name);
      }
      structs.set(s.name, {
        name: s.name,
        interface: true,
        methods: s.methods,
        fields: [],
        span: s.span,
        pub: !!s.pub,
        moduleName: s.moduleName || null,
        shortName: s.shortName || s.name,
      });
      continue;
    }
    if (s.typeParams) {
      if (s.variants && !s.variants.length) err(`enum ${s.shortName || s.name} needs at least one variant`, s.span);
      structs.set(s.name, {
        name: s.name,
        generic: true,
        typeParams: s.typeParams,
        bounds: s.typeBounds ?? null,
        ast: s,
        fields: [],
        span: s.span,
        pub: !!s.pub,
        moduleName: s.moduleName || null,
        shortName: s.shortName || s.name,
        baseAliases: null,
      });
      continue;
    }
    if (s.variants) {
      if (!s.variants.length) err(`enum ${s.shortName || s.name} needs at least one variant`, s.span);
      const seen = new Set();
      const variants = s.variants.map((v, tag) => {
        if (seen.has(v.name)) err(`duplicate variant '${v.name}'`, v.span);
        seen.add(v.name);
        const names = new Set();
        const vfields = v.fields.map((f) => {
          if (names.has(f.name)) err(`duplicate value '${f.name}' in ${v.name}`, f.span);
          names.add(f.name);
          return { name: f.name, type: null, ast: f, slot: -1 };
        });
        return { name: v.name, tag, fields: vfields };
      });
      const unitEnum = variants.every((v) => !v.fields.length);
      structs.set(s.name, {
        name: s.name,
        fields: [],
        span: s.span,
        pub: !!s.pub,
        moduleName: s.moduleName || null,
        shortName: s.shortName || s.name,
        enum: { variants },
        unitEnum,
      });
      continue;
    }
    const names = new Set();
    const fields = s.fields.map((f) => {
      if (names.has(f.name)) err(`duplicate field '${f.name}'`, f.span);
      names.add(f.name);
      return { name: f.name, type: null, ast: f, default: f.default ?? null };
    });
    structs.set(s.name, {
      name: s.name,
      fields,
      span: s.span,
      pub: !!s.pub,
      moduleName: s.moduleName || null,
      shortName: s.shortName || s.name,
    });
  }

  const aliases = new Map();
  for (const s of structs.values()) if (s.generic) s.baseAliases = aliases;
  for (const a of program.aliases) {
    if (aliases.has(a.name) || structs.has(a.name)) {
      err(`duplicate type '${a.name}'`, a.span);
    }
    // Resolve with current aliases (order matters; no forward refs).
    aliases.set(a.name, resolveAstType(a.type, structs, aliases));
  }

  // Instances made along the way (a field of type List[Item]) resolve their own fields.
  for (const s of [...structs.values()]) {
    if (s.template) continue;
    for (const f of s.fields) {
      f.type = resolveAstType(f.ast.type, structs, aliases);
    }
  }
  // An enum with values is a struct of its tag and values (layoutEnum).
  for (const s of [...structs.values()]) {
    if (!s.enum || s.template) continue;
    for (const v of s.enum.variants) for (const f of v.fields) f.type = resolveAstType(f.ast.type, structs, aliases);
    layoutEnum(s);
  }

  const globalNS = { consts: new Map(), vars: new Map(), funcs: new Map() };
  const methods = new Map();

  const consts = new Map();
  const folding = constFolder(program.consts, structs, aliases);
  for (const c of program.consts) {
    if (consts.has(c.name)) err(`duplicate const '${c.name}'`, c.span);
    const annotated = c.type ? resolveAstType(c.type, structs, aliases) : null;
    let table = null;
    let init = c.init;
    let initT;
    if (c.init.kind === "ArrayLit") {
      const elements = c.init.elements.map((e) => foldConstant(e, annotated?.element ?? null, folding.lookupFrom(c.moduleName)).node);
      table = constTable({ ...c, init: { ...c.init, elements } }, annotated);
      initT = table.type;
    } else {
      const folded = folding.fold(c);
      init = folded.node;
      initT = folded.type;
    }
    const t = annotated ?? initT;
    if (!isAssignable(initT, t)) {
      err(`const type ${typeName(t)} != init ${typeName(initT)}`, c.span);
    }
    consts.set(c.name, {
      table,
      tableGid: table ? `const.${c.name}` : null,
      name: c.name,
      type: t,
      init,
      span: c.span,
      shortName: c.shortName || c.name,
      globalNs: !!c.globalNs,
      pub: !!c.pub,
      moduleName: c.moduleName || null,
    });
  }

  // A global that does not start from a const expression, such as
  // `global mut current: Swarm? = null` or `mut items: List[i32] = List()`,
  // starts at zero or null and gets its value from an init function, run in
  // declaration order by the module's start function before anything else.
  let initCount = 0;
  for (const v of program.vars ?? []) {
    if (!needsRuntimeInit(v, folding, structs, aliases)) continue;
    // global mut spot = (1, 2): a tuple of consts says its own type.
    if (!v.type) v.inferredType = tupleOfConsts(v, folding);
    if (!v.type && !v.inferredType) err(`write the type of '${v.shortName ?? v.name}', which starts from a computed value: mut ${v.shortName ?? v.name}: Type = ...`, v.span);
    const target = v.globalNs ? globalRef(v.shortName, v.span) : ident(v.shortName ?? v.name, v.span);
    const name = `$init.${initCount++}`;
    const init = fnDef(name, [], null, { kind: "Block", stmts: [assignStmt(target, v.init, v.span)], span: v.span }, v.span, {
      moduleName: v.moduleName ?? null,
      shortName: name,
    });
    init.globalInit = true;
    v.runtimeInit = true;
    program.funcs.push(init);
  }

  const memory = program.memory
    ? { initial: program.memory.initial, max: program.memory.max, shared: program.memory.shared, wide: program.memory.wide, span: program.memory.span }
    : null;
  // Named memories come after the main one in Wasm's memory index space.
  const memories = new Map();
  const topNames = new Set([
    ...(program.modules ?? []).map((m) => m.name),
    ...program.funcs.filter((f) => f.moduleName === program.entryModule).map((f) => f.shortName ?? f.name),
    ...program.vars.filter((v) => v.moduleName === program.entryModule).map((v) => v.shortName ?? v.name),
    ...program.consts.filter((c) => c.moduleName === program.entryModule).map((c) => c.shortName ?? c.name),
  ]);
  // Imported memories, the shared ones, come first; the main memory must
  // stay at index 0, so a shared named memory needs a shared main memory.
  const named = program.memories ?? [];
  const firstShared = named.find((def) => def.shared);
  if (firstShared && memory && !memory.shared) {
    err(`memory '${firstShared.name}' is shared, so the main memory must be too: memory ${memory.initial}..${memory.max ?? memory.initial} shared`, firstShared.span);
  }
  const ordered = [...named.filter((def) => def.shared), ...named.filter((def) => !def.shared)];
  for (const def of ordered) {
    if (topNames.has(def.name)) err(`memory '${def.name}' has the name of something else in this file; rename one`, def.span);
    memories.set(def.name, { name: def.name, initial: def.initial, max: def.max, wide: def.wide, shared: def.shared, index: (memory ? 1 : 0) + memories.size, span: def.span });
  }
  // scratch.view_f32 and scratch.slice_u8 name a memory, which must be a
  // declared one with 32-bit addresses.
  const seen = new Set();
  const checkTypes = (node) => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) return node.forEach(checkTypes);
    const main = memory?.wide && node.kind === "TypeNamed" && /^(view|slice)_(\w+)$/.exec(node.name);
    if (main && Object.hasOwn(SLICE_STORAGES, main[2])) err(`${node.name}: views and slices hold 32-bit offsets, so a memory64 main memory has none`, node.span);
    const named = node.kind === "TypeNamed" && /^([A-Za-z_]\w*)\.(view|slice)_(\w+)$/.exec(node.name);
    if (named && Object.hasOwn(SLICE_STORAGES, named[3])) {
      const target = memories.get(named[1]);
      if (!target) err(`there is no memory '${named[1]}' for ${node.name}${didYouMean(named[1], [...memories.keys()])}`, node.span);
      if (target.wide) err(`${node.name}: a memory64 memory has no views or slices`, node.span);
    }
    for (const key in node) if (key !== "span") checkTypes(node[key]);
  };
  const own = (items) => items.filter((item) => !item.moduleName?.startsWith("$"));
  checkTypes([own(program.funcs), own(program.structs), own(program.vars), own(program.consts), own(program.aliases)]);

  const builtins = builtinTable(!!memory?.wide);
  const funcs = new Map(builtins.funcs);
  const arenaBuiltins = builtins.arena;

  // fn largest[T](...) and fn Stack[T].push(...) are templates: each use
  // with new types makes a function of its own when it is checked.
  const genericMethods = new Map();
  for (const fn of program.funcs) {
    if (!fn.typeParams && !fn.ownerParams) continue;
    const label = fn.shortName || fn.name;
    if (fn.exported) err(`'${label}' is called from JavaScript, so it cannot be generic`, fn.span);
    if (funcs.has(fn.name) && !funcs.get(fn.name).builtin) err(`duplicate function '${fn.name}'`, fn.span);
    const info = {
      name: fn.name,
      generic: true,
      typeParams: [...(fn.ownerParams ?? []), ...(fn.typeParams ?? [])],
      node: fn,
      shortName: label,
      moduleName: fn.moduleName || null,
      pub: !!fn.pub,
      methodOf: fn.methodOf || null,
      inline: !!fn.inline,
      params: fn.params.map((p) => ({ name: p.name, mutable: !!p.mutable, ast: p.type })),
      instances: new Map(),
    };
    if (fn.ownerParams || fn.methodOf) {
      // fn Stack[T].push, or fn Parser.fail[T]: a method of a plain struct
      // with type parameters of its own.
      const owner = structs.get(fn.methodOf);
      if (fn.ownerParams && !owner?.generic) err(`'${fn.methodOf}' is not a generic struct`, fn.span);
      if (!fn.ownerParams && owner?.generic) err(`write ${owner.shortName}'s type parameters too: fn ${owner.shortName}[${owner.typeParams.join(", ")}].${label}[...]`, fn.span);
      if (fn.ownerParams && owner.typeParams.length !== fn.ownerParams.length) {
        err(`${owner.shortName} takes ${owner.typeParams.length} type parameter${owner.typeParams.length === 1 ? "" : "s"}`, fn.span);
      }
      if (!genericMethods.has(fn.methodOf)) genericMethods.set(fn.methodOf, new Map());
      if (genericMethods.get(fn.methodOf).has(label)) err(`duplicate method '${fn.methodOf}.${label}'`, fn.span);
      genericMethods.get(fn.methodOf).set(label, info);
    } else {
      funcs.set(fn.name, info);
      if (fn.globalNs) globalNS.funcs.set(label, info);
    }
  }

  // A function of its own, not a loop body: analyze is too big for V8 to
  // optimize, and this runs for each of the library's functions in every compile.
  const addFunction = (fn) => {
    if (fn.typeParams || fn.ownerParams) return;
    const name = fn.globalNs ? fn.shortName : fn.name;
    if (arenaBuiltins.has(name) || SIMD_BUILTINS.has(name)) {
      err(`'${fn.shortName}' is a built-in function`, fn.span);
    }
    if (funcs.has(fn.name) && !funcs.get(fn.name).builtin) {
      err(`duplicate function '${fn.name}'`, fn.span);
    }
    const names = new Set();
    const params = fn.params.map((p) => {
      if (names.has(p.name)) err(`duplicate parameter '${p.name}'`, p.span);
      names.add(p.name);
      const type = resolveAstType(p.type, structs, aliases);
      if (type.kind === "tuple" && p.mutable) err(`a mut parameter cannot be a tuple; return the new tuple instead`, p.span);
      return { name: p.name, type, mutable: !!p.mutable };
    });
    const hasMut = params.some((p) => p.mutable);
    const inline = !!fn.inline;
    const returnType = fn.returnType
      ? resolveAstType(fn.returnType, structs, aliases)
      : tyVoid();
    const exported = !!fn.exported || fn.shortName === "main" || fn.name === "main";
    if (hasMut && (exported || fn.extern)) {
      err(`${fn.extern ? "extern" : "exported"} fn '${fn.shortName || fn.name}' cannot take mut parameters`, fn.span);
    }
    if (inline && exported) err(`'${fn.shortName || fn.name}' is called from JavaScript, so it cannot be inline`, fn.span);
    if (exported) {
      const tupleParam = params.find((p) => p.type.kind === "tuple");
      if (tupleParam) err(`'${fn.shortName || fn.name}' is called from JavaScript, so its parameter '${tupleParam.name}' cannot be a tuple; take its values as separate parameters`, fn.span);
      const slice = [returnType, ...params.map((p) => p.type)].find((type) => type.kind === "memslice");
      if (slice) err(`${typeName(slice)} cannot cross the JavaScript boundary directly`, fn.span);
      const vector = [returnType, ...params.map((p) => p.type)].find(isVector);
      if (vector) err(`${typeName(vector)} cannot cross the JavaScript boundary directly. Share a buffer offset and length instead.`, fn.span);
      for (const type of [returnType, ...params.map((p) => p.type)]) assertBoundaryFunc(type, fn.span);
      // A missing number has no JavaScript form: a T? crosses only as a reference that may be null.
      const boxed = [returnType, ...params.map((p) => p.type)].find((type) => type.kind === "struct" && type.name.startsWith("$std.Option[") && reprType(type) === type);
      if (boxed) err(`${typeName(boxed)} cannot cross the JavaScript boundary; only a string, struct, array, function value, or Extern can be missing there`, fn.span);
    }
    if (fn.extern) {
      for (const p of params) assertHostType(unwrapNullable(reprType(p.type)), p.name, fn.span);
      if (returnType.kind !== "void") {
        assertHostType(unwrapNullable(reprType(returnType)), "return", fn.span);
      }
    }
    // A function value goes to JavaScript as a JS function, and comes back as one.
    const crossesFn = (exported || fn.extern) && [returnType, ...params.map((p) => p.type)].some((type) => unwrapNullable(reprType(type)).kind === "func");
    const info = {
      name: fn.name,
      params,
      returnType,
      node: fn,
      extern: !!fn.extern,
      async: !!fn.async,
      crossesFn,
      importModule: fn.importModule || "env",
      exported,
      pub: !!fn.pub || exported,
      globalNs: !!fn.globalNs,
      moduleName: fn.moduleName || null,
      shortName: fn.shortName || fn.name,
      methodOf: fn.methodOf || null,
      inline,
      hasMut,
    };
    funcs.set(fn.name, info);
    if (fn.moduleName === STD_MODULE) {
      // std `string_split` is the method `s.split`; `strings_join` is `parts.join`;
      // `i32_cmp` is `n.cmp`.
      const [, owner, method] = info.shortName.match(/^(strings?|i32|i64|u32|u64|f64|f32|bool)_(.+)$/) ?? [];
      if (owner) {
        const key = owner === "strings" ? "string[]" : owner;
        if (!methods.has(key)) methods.set(key, new Map());
        methods.get(key).set(method, info);
      }
    }
    if (fn.methodOf) {
      if (!methods.has(fn.methodOf)) methods.set(fn.methodOf, new Map());
      const table = methods.get(fn.methodOf);
      if (table.has(info.shortName)) err(`duplicate method '${fn.methodOf}.${info.shortName}'`, fn.span);
      table.set(info.shortName, info);
    }
    if (fn.globalNs) {
      if (globalNS.funcs.has(info.shortName) || funcs.has(info.shortName) && info.shortName !== fn.name) {
        err(`duplicate global fn '${info.shortName}'`, fn.span);
      }
      if (isReservedGlobal(info.shortName)) err(`'${info.shortName}' is reserved`, fn.span);
      globalNS.funcs.set(info.shortName, info);
    }
  };
  for (const fn of program.funcs) addFunction(fn);

  const varList = [];
  for (const v of program.vars ?? []) {
    const annotated = v.type ? resolveAstType(v.type, structs, aliases) : (v.inferredType ?? null);
    const folded = v.runtimeInit ? null : foldConstant(v.init, annotated, folding.lookupFrom(v.moduleName));
    const initT = folded?.type ?? annotated;
    const t = annotated ?? initT;
    if (!isAssignable(initT, t)) err(`variable type mismatch: ${typeName(initT)} into ${typeName(t)}${conversionHint(initT, t)}`, v.span);
    if (isVector(t) || t.kind === "void") err(`a global cannot hold ${typeName(t)}`, v.span);
    if (v.globalNs && isReservedGlobal(v.shortName)) err(`'${v.shortName}' is reserved`, v.span);
    const rec = {
      gid: v.gid,
      shortName: v.shortName,
      type: t,
      mutable: v.mutable !== false,
      pub: !!v.pub,
      globalNs: !!v.globalNs,
      moduleName: v.moduleName,
      literal: folded ? literalInit(folded.node, t, v.span) : zeroInit(t),
      // Held as a nullable reference until its init runs, and checked on read.
      ...(folded || !isNonNullRef(t) ? {} : { storeType: asNullable(t), nonNullRead: true }),
    };
    if (v.globalNs) {
      if (globalNS.vars.has(v.shortName) || globalNS.consts.has(v.shortName)) {
        err(`duplicate global '${v.shortName}'`, v.span);
      }
      globalNS.vars.set(v.shortName, rec);
    } else if (varList.some((r) => r.gid === rec.gid)) {
      err(`duplicate '${v.shortName}'`, v.span);
    }
    varList.push(rec);
  }

  for (const c of consts.values()) {
    if (c.globalNs) {
      if (globalNS.vars.has(c.shortName) || globalNS.consts.has(c.shortName)) {
        err(`duplicate global '${c.shortName}'`, c.span);
      }
      if (isReservedGlobal(c.shortName)) err(`'${c.shortName}' is reserved`, c.span);
      globalNS.consts.set(c.shortName, c);
    }
  }

  const modules = new Map();
  const moduleOf = (modName, table) => {
    const mod = {
      name: modName,
      funcs: new Map(),
      consts: new Map(),
      vars: new Map(),
      structs: new Map(Object.entries(table.structs ?? {})),
      aliases: new Map(Object.entries(table.aliases ?? {})),
    };
    // The tables have no prototype, so for-in sees just their own names.
    for (const short in table.funcs) {
      if (!short) continue;
      const info = funcs.get(table.funcs[short]);
      if (info) mod.funcs.set(short, info);
    }
    for (const short in table.consts) {
      const c = consts.get(table.consts[short]);
      if (c) mod.consts.set(short, c);
    }
    for (const short in table.vars) {
      const gid = table.vars[short];
      const rec = varList.find((r) => r.gid === gid);
      if (rec) mod.vars.set(short, rec);
    }
    return mod;
  };
  for (const modName in program.moduleTable) modules.set(modName, moduleOf(modName, program.moduleTable[modName]));

  return {
    structs,
    funcs,
    aliases,
    consts,
    memory,
    memories,
    modules,
    globalNS,
    methods,
    genericMethods,
    pendingInstances: [],
    lambdaCount: 0,
    baseAliases: aliases,
    makeInfo: (fn, scope) => {
      // The signature of a generic function's copy, with its types filled in.
      const params = fn.params.map((p) => {
        const type = resolveAstType(p.type, structs, scope);
        if (type.kind === "tuple" && p.mutable) err(`a mut parameter cannot be a tuple; return the new tuple instead`, p.span);
        return { name: p.name, type, mutable: !!p.mutable };
      });
      const returnType = fn.returnType ? resolveAstType(fn.returnType, structs, scope) : tyVoid();
      return {
        name: fn.name,
        params,
        returnType,
        node: fn,
        builtin: false,
        intrinsic: false,
        extern: false,
        importModule: "env",
        exported: false,
        pub: !!fn.pub,
        globalNs: false,
        moduleName: fn.moduleName || null,
        shortName: fn.shortName || fn.name,
        methodOf: fn.methodOf || null,
        inline: !!fn.inline,
        hasMut: params.some((p) => p.mutable),
      };
    },
    varList,
    entryModule: program.entryModule || "main",
    currentModule: program.entryModule || "main",
  };
}

/**
 * The built-in functions, made once per process for each width of the main
 * memory and frozen: a compile copies the table, never its entries.
 */
const builtinTables = new Map();
function builtinTable(wide) {
  let table = builtinTables.get(wide);
  if (table) return table;
  const funcs = new Map();
  funcs.set("print", {
    name: "print",
    builtin: true,
    params: [{ name: "v", type: null }],
    returnType: tyVoid(),
  });
  funcs.set("str", {
    name: "str",
    builtin: true,
    params: [{ name: "v", type: null }],
    returnType: tyString(),
  });
  // Builtins with fixed parameter types whose code is a fixed sequence.
  const typedBuiltins = [
    ["chr", [["code", tyI32()]], tyString(), [I.callImport("wasm:js-string.fromCodePoint")]],
    ["random", [], tyF64(), [I.callImport("indy:math.random")]],
    ["panic", [["message", tyString()]], tyVoid(), [I.callImport("env.__indy_panic"), I.op("unreachable")]],
    ["__substring", [["s", tyString()], ["start", tyI32()], ["end", tyI32()]], tyString(),
      [I.callImport("wasm:js-string.substring")]],
    // The bits of a float, and back: x.to_bits() (in the library), f64_from_bits(n).
    ["__f64_to_bits", [["x", tyF64()]], tyI64(), [I.op("i64.reinterpret_f64")]],
    ["__f32_to_bits", [["x", tyF32()]], tyI32(), [I.op("i32.reinterpret_f32")]],
    ["f64_from_bits", [["bits", tyI64()]], tyF64(), [I.op("f64.reinterpret_i64")]],
    ["f32_from_bits", [["bits", tyI32()]], tyF32(), [I.op("f32.reinterpret_i32")]],
  ];
  for (const [name, params, returnType, ops] of typedBuiltins) {
    funcs.set(name, {
      name,
      builtin: true,
      typed: true,
      ops,
      params: params.map(([pname, type]) => ({ name: pname, type })),
      returnType,
    });
  }
  funcs.set("assert", { name: "assert", builtin: true, assert: true, params: [], returnType: tyVoid() });
  funcs.set("assert_eq", { name: "assert_eq", builtin: true, assertEq: true, params: [], returnType: tyVoid() });
  // __try_call(run, on_panic): run(), or on_panic(message) if it panics. catch_panic in std is built on it.
  funcs.set("__try_call", { name: "__try_call", builtin: true, tryCall: true, params: [], returnType: tyVoid() });
  // __resize(xs, n, fill): a new array of n, starting with xs's values and
  // filled out with fill. The library's List grows with it.
  // hash(x): a well-mixed i32 for a number, bool, string or plain enum.
  // The library's Map calls it as __hash, which a program cannot replace.
  for (const name of ["hash", "__hash"]) funcs.set(name, { name, builtin: true, hash: true, params: [], returnType: tyI32() });
  // __same(a, b): how the library's Map compares keys. a.eq(b) for a struct.
  funcs.set("__same", { name: "__same", builtin: true, same: true, params: [], returnType: tyBool() });
  funcs.set("__resize", { name: "__resize", builtin: true, resize: true, params: [], returnType: null });

  // `f64(n)`, `u32(x)`: convert any number to the named type.
  for (const [name, make] of Object.entries(NUMBER_TYPES)) {
    funcs.set(name, {
      name,
      builtin: true,
      convert: make(),
      params: [{ name: "value", type: null }],
      returnType: make(),
    });
  }

  for (const [name, intOp] of INT_OPS) {
    funcs.set(name, {
      name,
      builtin: true,
      intOp,
      params: Array.from({ length: intOp.arity }, (_, i) => ({ name: `a${i}`, type: null })),
      returnType: intOp.bool ? tyBool() : null,
    });
  }
  funcs.set("select", {
    name: "select",
    builtin: true,
    select: true,
    params: [{ name: "cond", type: tyBool() }, { name: "a", type: null }, { name: "b", type: null }],
    returnType: null,
  });

  // Linear-memory builtins (require `memory N`).
  const memBuiltins = [
    ["load_i32", [{ name: "ptr", type: tyI32() }], tyI32()],
    ["store_i32", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyI32() }], tyVoid()],
    ["load_u8", [{ name: "ptr", type: tyI32() }], tyU32()],
    ["store_u8", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyU32() }], tyVoid()],
    ["load_u16", [{ name: "ptr", type: tyI32() }], tyU32()],
    ["store_u16", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyU32() }], tyVoid()],
    ["load_i8", [{ name: "ptr", type: tyI32() }], tyI32()],
    ["store_i8", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyI32() }], tyVoid()],
    ["load_i16", [{ name: "ptr", type: tyI32() }], tyI32()],
    ["store_i16", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyI32() }], tyVoid()],
    ["load_i64", [{ name: "ptr", type: tyI32() }], tyI64()],
    ["store_i64", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyI64() }], tyVoid()],
    ["load_u32", [{ name: "ptr", type: tyI32() }], tyU32()],
    ["store_u32", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyU32() }], tyVoid()],
    ["load_u64", [{ name: "ptr", type: tyI32() }], tyU64()],
    ["store_u64", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyU64() }], tyVoid()],
    ["load_f32", [{ name: "ptr", type: tyI32() }], tyF32()],
    ["store_f32", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyF32() }], tyVoid()],
    ["load_f64", [{ name: "ptr", type: tyI32() }], tyF64()],
    ["store_f64", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyF64() }], tyVoid()],
    ["view_i32", [{ name: "ptr", type: tyI32() }], tyMemView("i32")],
    ["view_u8", [{ name: "ptr", type: tyI32() }], tyMemView("u8")],
    ["view_u16", [{ name: "ptr", type: tyI32() }], tyMemView("u16")],
    ["view_i8", [{ name: "ptr", type: tyI32() }], tyMemView("i8")],
    ["view_i16", [{ name: "ptr", type: tyI32() }], tyMemView("i16")],
    ["view_i64", [{ name: "ptr", type: tyI32() }], tyMemView("i64")],
    ["view_u32", [{ name: "ptr", type: tyI32() }], tyMemView("u32")],
    ["view_u64", [{ name: "ptr", type: tyI32() }], tyMemView("u64")],
    ["view_f32", [{ name: "ptr", type: tyI32() }], tyMemView("f32")],
    ["view_f64", [{ name: "ptr", type: tyI32() }], tyMemView("f64")],
    ["memory_size", [], tyI32()],
    ["memory_grow", [{ name: "pages", type: tyI32() }], tyI32()],
    // Atomics: one indivisible step on memory that other threads also use.
    ...[["i32", tyI32], ["i64", tyI64]].flatMap(([w, ty]) => [
      [`atomic_load_${w}`, [{ name: "ptr", type: tyI32() }], ty()],
      [`atomic_store_${w}`, [{ name: "ptr", type: tyI32() }, { name: "v", type: ty() }], tyVoid()],
      ...["add", "sub", "and", "or", "xor", "swap"].map((op) => [`atomic_${op}_${w}`, [{ name: "ptr", type: tyI32() }, { name: "v", type: ty() }], ty()]),
      [`atomic_cas_${w}`, [{ name: "ptr", type: tyI32() }, { name: "expected", type: ty() }, { name: "replacement", type: ty() }], ty()],
      [`atomic_wait_${w}`, [{ name: "ptr", type: tyI32() }, { name: "expected", type: ty() }, { name: "timeout_ns", type: tyI64() }], tyI32()],
    ]),
    ["atomic_notify", [{ name: "ptr", type: tyI32() }, { name: "count", type: tyI32() }], tyI32()],
    ["atomic_fence", [], tyVoid()],
    [
      "memory_fill",
      [
        { name: "dst", type: tyI32() },
        { name: "byte", type: tyI32() },
        { name: "n", type: tyI32() },
      ],
      tyVoid(),
    ],
    [
      "memory_copy",
      [
        { name: "dst", type: tyI32() },
        { name: "src", type: tyI32() },
        { name: "n", type: tyI32() },
      ],
      tyVoid(),
    ],
  ];
  // A memory64 main memory takes and gives i64 addresses, sizes and page
  // counts; a value stored, memory_fill's byte and atomic_notify's count stay.
  const wideMemory = (name, params, returnType) => {
    if (!wide || name.startsWith("view_")) return [params, returnType];
    const i64 = (p) => ({ ...p, type: tyI64() });
    if (name === "memory_size") return [params, tyI64()];
    if (name === "memory_grow") return [params.map(i64), tyI64()];
    if (name === "memory_fill") return [[i64(params[0]), params[1], i64(params[2])], returnType];
    if (name === "memory_copy") return [params.map(i64), returnType];
    if (params.length) return [[i64(params[0]), ...params.slice(1)], returnType];
    return [params, returnType];
  };
  for (const [name, ...signature] of memBuiltins) {
    const [params, returnType] = wideMemory(name, ...signature);
    funcs.set(name, { name, builtin: true, memory: true, params, returnType });
  }

  const arenaBuiltins = new Map([
    ["arena_init", { target: "init", params: [{ name: "pages", type: tyI32() }], returnType: tyBool() }],
    ["arena_alloc", {
      target: "alloc",
      params: [{ name: "size", type: tyI32() }, { name: "alignment", type: tyI32() }],
      returnType: tyI32(),
    }],
    ["arena_reset", { target: "reset", params: [], returnType: tyVoid() }],
    ["slice_offset", {
      target: "offset",
      params: [{ name: "slice", type: tyMemSlice("f32") }],
      returnType: tyI32(),
      anySlice: true,
    }],
  ]);
  for (const storage of Object.keys(SLICE_STORAGES)) {
    const type = tyMemSlice(storage);
    arenaBuiltins.set(`arena_${storage}`, {
      target: `slice_${storage}`, params: [{ name: "length", type: tyI32() }], returnType: type,
    });
    // slice_f32(offset, length): the slice at a byte offset, as another thread or JavaScript made it.
    arenaBuiltins.set(`slice_${storage}`, {
      target: `at_${storage}`, params: [{ name: "offset", type: tyI32() }, { name: "length", type: tyI32() }], returnType: type,
    });
    const subslice = `subslice_${storage}`;
    arenaBuiltins.set(subslice, {
      target: subslice,
      params: [
        { name: "slice", type },
        { name: "start", type: tyI32() },
        { name: "length", type: tyI32() },
      ],
      returnType: type,
    });
  }
  for (const [name, { target, ...signature }] of arenaBuiltins) {
    const arena = `${ARENA_MODULE}.${target}`;
    funcs.set(name, { ...signature, name, builtin: true, arena });
  }
  for (const [name, simd] of SIMD_BUILTINS) {
    const params = simd.params.map((type) => ({ type }));
    funcs.set(name, { name, builtin: true, simd, params, returnType: simd.returnType });
  }
  for (const info of funcs.values()) deepFreeze(info);
  table = { funcs, arena: new Set(arenaBuiltins.keys()) };
  builtinTables.set(wide, table);
  return table;
}

function deepFreeze(x) {
  if (x === null || typeof x !== "object" || Object.isFrozen(x)) return;
  for (const key in x) deepFreeze(x[key]);
  Object.freeze(x);
}

/**
 * Folds const initializers on demand, so a const can use another declared
 * anywhere: { fold(c), lookupFrom(moduleName) }. A name resolves to a const of
 * the same module, then to one in the global namespace; `m.X` to a const of
 * module m.
 */
function constFolder(list, structs, aliases) {
  const done = new Map();
  const active = new Set();
  const visible = (c, from) => c.moduleName === from || c.pub;
  function fold(c) {
    if (done.has(c)) return done.get(c);
    if (active.has(c)) err(`const '${c.shortName || c.name}' depends on itself`, c.span);
    if (c.init.kind === "ArrayLit") return null;
    active.add(c);
    const annotated = c.type ? resolveAstType(c.type, structs, aliases) : null;
    const folded = foldConstant(c.init, annotated, lookupFrom(c.moduleName), true);
    if (annotated && !isAssignable(folded.type, annotated)) err(`const type ${typeName(annotated)} != init ${typeName(folded.type)}`, c.span);
    const result = { ...folded, type: annotated ?? folded.type };
    active.delete(c);
    done.set(c, result);
    return result;
  }
  function lookupFrom(moduleName) {
    return (expr) => {
      let c = null;
      if (expr.kind === "Ident") {
        c = list.find((x) => x.moduleName === moduleName && (x.shortName || x.name) === expr.name) ?? list.find((x) => x.globalNs && x.shortName === expr.name);
      } else if (expr.kind === "GlobalRef") {
        c = list.find((x) => x.globalNs && x.shortName === expr.name);
      } else if (expr.kind === "Member" && expr.object.kind === "Ident") {
        c = list.find((x) => x.moduleName === expr.object.name && x.shortName === expr.name && visible(x, moduleName));
      }
      return c ? fold(c) : null;
    };
  }
  return { fold, lookupFrom };
}

/** A top-level `const NAME = [literal, ...]` becomes an immutable global array. */
export function constTable(c, annotated) {
  if (annotated && annotated.kind !== "array") err(`const type ${typeName(annotated)} cannot hold an array`, c.span);
  const elements = c.init.elements;
  let element = annotated?.element ?? null;
  if (!element) {
    if (!elements.length) err("empty const array needs a type", c.span);
    element = typeOfConstInit(elements[0]);
  }
  if (!isNumeric(element)) {
    err(`const arrays hold number literals, not ${typeName(element)}`, c.span);
  }
  if (elements.length > 10000) err("const arrays are limited to 10000 elements", c.span);
  const values = elements.map((e) => {
    const et = typeOfConstInit(e, element);
    if (!typeEquals(et, element)) err(`const array element expects ${typeName(element)}, got ${typeName(et)}`, e.span);
    return literalInit(e, element, e.span).value;
  });
  return { type: tyArray(element), element, values };
}

/**
 * True when a global's initializer is not a const expression: it calls a
 * function, builds a struct or array, or is null. Mistakes in a const
 * expression, such as dividing by zero, are still reported.
 */
/** The type of a global's init that is a tuple of consts, or null. */
function tupleOfConsts(v, folding) {
  if (v.init.kind !== "TupleLit") return null;
  try {
    return foldConstant(v.init, null, folding.lookupFrom(v.moduleName), true).type;
  } catch (e) {
    if (e instanceof TypeError) return null;
    throw e;
  }
}

function needsRuntimeInit(v, folding, structs, aliases) {
  try {
    const annotated = v.type ? resolveAstType(v.type, structs, aliases) : null;
    if (annotated && v.init.kind === "NullLit") return true;
    foldConstant(v.init, annotated, folding.lookupFrom(v.moduleName));
    return false;
  } catch (e) {
    if (e instanceof TypeError && /(a const can only|const null needs|a const string cannot)/.test(e.message)) return true;
    throw e;
  }
}

/** The value a runtime-initialized global holds before its init runs. */
function zeroInit(t) {
  const r = reprType(t);
  if (isRefType(r) || r.kind === "nullable" || r.kind === "tuple") return { kind: "null" };
  const kind = r.kind === "f64" || r.kind === "f32" ? r.kind : r.kind === "i64" || r.kind === "u64" || r.kind === "memslice" ? "i64" : "i32";
  return { kind, value: kind === "i64" ? 0n : 0 };
}

function isNonNullRef(t) {
  const r = reprType(t);
  return r.kind === "struct" || r.kind === "array" || r.kind === "func" || r.kind === "string" || r.kind === "tuple";
}

export function isReservedGlobal(name) {
  return name === "print" || name === "str" || name.startsWith("memory_") || name.startsWith("load_") || name.startsWith("store_") || name.startsWith("view_") || name.startsWith("atomic_");
}

export function integerLiteral(expr, type, sign = 1n) {
  const magnitude = BigInt(expr.raw ?? expr.value);
  // A literal gives its bits, as an i32 or a u32 alike; one too big for
  // either is a mistake, not a bit pattern.
  const bits = isWide(type) ? 64n : 32n;
  if (magnitude >= 1n << bits) {
    const text = expr.raw ?? String(expr.value);
    const wider = bits === 32n ? `; for a bigger number make it an i64: let n: i64 = ${text}` : "";
    err(`${text} does not fit in ${bits} bits, so it cannot be ${typeName(type)}${wider}`, expr.span);
  }
  const value = sign * magnitude;
  if (isWide(type)) return BigInt.asIntN(64, value);
  return Number(BigInt.asIntN(32, value));
}

function floatInit(value, type) {
  return type?.kind === "f32" ? { kind: "f32", value: Math.fround(value) } : { kind: "f64", value };
}

export function literalInit(expr, type, span) {
  if (expr.kind === "BoolLit") return { kind: "i32", value: expr.value ? 1 : 0 };
  if (expr.kind === "FloatLit") return floatInit(expr.value, type);
  if (expr.kind === "StringLit") {
    return { kind: "string", value: expr.parts.map((p) => p.value).join("") };
  }
  if (expr.kind === "IntLit") {
    return { kind: wasmKind(type), value: integerLiteral(expr, type) };
  }
  if (expr.kind === "Unary" && expr.op === "-" && expr.expr.kind === "IntLit") {
    return { kind: wasmKind(type), value: integerLiteral(expr.expr, type, -1n) };
  }
  if (expr.kind === "Unary" && expr.op === "-" && expr.expr.kind === "FloatLit") {
    return floatInit(-expr.expr.value, type);
  }
  err("global and module variables must start as a literal", span);
}

export function assignableVar(target, env, ctx) {
  let rec = null;
  if (target.kind === "GlobalRef") rec = ctx.globalNS?.vars.get(target.name) ?? null;
  else if (target.kind === "Ident") {
    const hit = lookupName(target.name, env, ctx);
    if (hit?.kind === "var") rec = hit.v;
  } else if (target.kind === "Member" && target.object.kind === "Ident") {
    const mod = moduleRecord(target.object.name, env, ctx);
    const hit = mod && visibleMember(mod, target.name, ctx, target.span);
    if (hit?.kind === "var") rec = hit.v;
  }
  if (!rec) err("invalid assignment target", target.span);
  if (!rec.mutable) err(`cannot assign to '${target.kind === "GlobalRef" ? "global." : ""}${target.name}'`, target.span);
  return rec;
}

export function typeOfConstInit(expr, expected = null) {
  switch (expr.kind) {
    case "IntLit":
      if (isInt(expected)) return expected;
      return tyI32();
    case "FloatLit":
      return expected?.kind === "f32" ? expected : tyF64();
    case "BoolLit":
      return tyBool();
    case "StringLit":
      if (expr.parts.some((p) => p.kind === "expr")) {
        err("const string cannot interpolate", expr.span);
      }
      return tyString();
    case "NullLit":
      err("const null needs an explicit type", expr.span);
      break;
    case "Unary":
      if (expr.op === "-" && expr.expr.kind === "IntLit") {
        if (isInt(expected)) return expected;
        return tyI32();
      }
      if (expr.op === "-" && expr.expr.kind === "FloatLit") return expected?.kind === "f32" ? expected : tyF64();
      err("const init must be a literal", expr.span);
      break;
    default:
      err("const init must be a literal", expr.span);
  }
}

/** A function value can cross to JavaScript when what it takes and gives can. */
/**
 * What a function value that crosses to JavaScript can take and give: what an
 * exported function can, numbers, bools, strings, Extern, plain enums, and
 * structs and arrays, which JavaScript holds as opaque references. Not another
 * function value, a tuple, a slice, a view, or a vector.
 */
export function assertBoundaryFunc(t, span) {
  const u = unwrapNullable(reprType(t));
  if (u.kind !== "func") return;
  const fits = (x) => isNumeric(x) || ["bool", "string", "Extern", "enum", "struct", "array"].includes(x.kind);
  const bad = [...u.params, u.ret].map((x) => unwrapNullable(reprType(x))).find((x) => x.kind !== "void" && !fits(x));
  if (bad) err(`a function value (${typeName(t)}) cannot cross to JavaScript: it takes or gives ${typeName(bad)}, and only numbers, bools, strings, Extern, enums, structs, and arrays can`, span);
}

/** A value of a function value's signature, as the indy:fn import passes it: host types as hostWasmParam, structs and arrays as themselves. */
export function boundaryWasmType(t) {
  const u = unwrapNullable(reprType(t));
  if (isNumeric(u) || ["bool", "string", "Extern"].includes(u.kind)) return hostWasmParam(t);
  return t;
}

export function assertHostType(t, label, span) {
  if (unwrapNullable(reprType(t)).kind === "func") return assertBoundaryFunc(t, span);
  const ok =
    isNumeric(t) ||
    t.kind === "bool" ||
    t.kind === "string" ||
    t.kind === "Extern";
  if (!ok) {
    err(
      `extern ${label}: type ${typeName(t)} cannot cross the JS boundary (use a number type, bool, string, or Extern)`,
      span
    );
  }
}

export function hostWasmParam(t) {
  const u = unwrapNullable(reprType(t));
  switch (u.kind) {
    case "i32":
    case "u32":
    case "bool":
      return "i32";
    case "i64":
    case "u64":
    case "memslice":
      return "i64";
    case "f32":
    case "f64":
      return u.kind;
    case "string":
    case "Extern":
    case "func":
      return "externref";
    default:
      throw new TypeError(`bad host type ${typeName(t)}`);
  }
}

export function hostWasmResult(t) {
  if (t.kind === "void") return [];
  return [hostWasmParam(t)];
}
