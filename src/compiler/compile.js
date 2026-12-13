import { parseSource } from "./parser.js";
import { linkProgram } from "./link.js";
import {
  TypeError,
  typeError as err,
  resolveAstType,
  typeEquals,
  isAssignable,
  typeName,
  tyI32,
  tyI64,
  tyU32,
  tyU64,
  tyF64,
  tyBool,
  tyString,
  tyVoid,
  tyExtern,
  tyMemView,
  tyMemSlice,
  tyArray,
  isLinearView,
  isVector,
  memViewStride,
  memViewElementType,
  isNumeric,
  isInt,
  isUnsigned,
  isWide,
  conversionHint,
  wasmKind,
  isNullable,
  unwrapNullable,
  asNullable,
  refNeedsInit,
  isRefType,
  boundChecks,
  nullReps,
  withCompileState,
  reprType,
  instantiateStruct,
  tyStruct,
} from "./types.js";
import { instantiateFunction } from "./generics.js";
import { fusePipeline } from "./fuse.js";
import {
  findMethod,
  binaryTypes,
  checkIndex,
  checkMatch,
  enumOf,
  variantRef,
  intOpTypes,
  isCatchAll,
  matchIsExhaustive,
  inStructScope,
  canStringify,
  indexMethod,
  becomeMethodCall,
  noTextError,
  toStrMethod,
  freeNames,
  subscriptAsIndex,
  typeOfExpr,
  parseCall,
  checkBounds,
  noteType,
} from "./check-expressions.js";
import { lookupName, moduleRecord, visibleMember } from "./resolve-names.js";
import { optimizeFunctions } from "./optimize.js";
import { ARENA_MODULE } from "./arena.js";
import { STD_MODULE } from "./std.js";
import { closureName } from "../wasm/heap-types.js";
import { SIMD_ARITHMETIC, SIMD_BUILTINS } from "./simd.js";
import { emitWat } from "./emit_wat.js";
import { buildSourceMap } from "./source-map.js";
import { assemble } from "../wasm/assemble.js";

/** JavaScript string builtins (the `wasm:js-string` module), imported when used. */
const JS_STRING_IMPORTS = [
  ["equals", ["externref", "externref"], ["i32"]],
  ["compare", ["externref", "externref"], ["i32"]],
  ["length", ["externref"], ["i32"]],
  ["charCodeAt", ["externref", "i32"], ["i32"]],
  ["codePointAt", ["externref", "i32"], ["i32"]],
  ["substring", ["externref", "i32", "i32"], ["ref_extern"]],
  ["fromCharCode", ["i32"], ["ref_extern"]],
  ["fromCodePoint", ["i32"], ["ref_extern"]],
].map(([name, params, results]) => ({ module: "wasm:js-string", name, params, results, builtin: true }));

/**
 * Conversions the compiler emits as Wasm instructions, not host calls. Each
 * is named `from_to`. Between two integer types of one width the bits stay
 * the same; widening extends by the source's sign; narrowing keeps the low
 * 32 bits; float to integer saturates.
 */
const NUMBER_TYPES = { i32: tyI32, i64: tyI64, u32: tyU32, u64: tyU64, f64: tyF64 };

function conversionOp(from, to) {
  if (from === to) return null;
  const src = wasmKind(from);
  const dst = wasmKind(to);
  const sign = from === "u32" || from === "u64" ? "u" : "s";
  if (dst === "f64") return `f64.convert_${src}_${sign}`;
  const toSign = to === "u32" || to === "u64" ? "u" : "s";
  if (src === "f64") return `${dst}.trunc_sat_f64_${toSign}`;
  if (src === dst) return "nop";
  return dst === "i64" ? `i64.extend_i32_${sign}` : "i32.wrap_i64";
}

const INTRINSICS = {};
for (const from of Object.keys(NUMBER_TYPES)) {
  for (const to of Object.keys(NUMBER_TYPES)) {
    const op = conversionOp(from, to);
    if (op) INTRINSICS[`${from}_${to}`] = { params: [NUMBER_TYPES[from]()], ret: NUMBER_TYPES[to](), op };
  }
}

/**
 * Integer operations that work on either i32 or i64. The first argument picks
 * the width; a literal in the other position adopts it.
 */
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
  // These also take f64, and compare u32/u64 as unsigned.
  ["min", { op: "min", arity: 2, numeric: true }],
  ["max", { op: "max", arity: 2, numeric: true }],
  ["abs", { op: "abs", arity: 1, numeric: true }],
]);

function intrinsicSigOk(intr, params, returnType) {
  if (params.length !== intr.params.length) return false;
  for (let i = 0; i < params.length; i++) {
    if (params[i].type.kind !== intr.params[i].kind) return false;
  }
  return returnType.kind === intr.ret.kind;
}

/**
 * Compiles Indy source to Wasm. The result's `sourceMap` says which line
 * each piece of code came from; it is never inside `bytes`. Options:
 * - `debug`: add the standard name section (function and local names);
 * - `sourceMapUrl`: add a sourceMappingURL section naming the map, so
 *   browser DevTools finds it.
 */
export function compile(source, options = {}) {
  return withCompileState(() => compileProgram(source, options));
}

function compileProgram(source, options) {
  // The text of each file, so the source map can carry it.
  const baseName = (path) => String(path).split(/[\\/]/).pop();
  const sources = new Map([[options.file ? baseName(options.file) : "", source]]);
  const readFile = options.readFile && ((path) => {
    const text = options.readFile(path);
    sources.set(baseName(path), text);
    return text;
  });
  const program = linkProgram(parseSource(source, options.file), { ...options, readFile });
  const ctx = analyze(program);
  ctx.typeInfo = options.typeInfo ?? null;
  let ir = null;
  let failure = null;
  try {
    ir = lower(program, ctx, options.optimize !== false);
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    failure = e;
  }
  // Assembled before the generic bodies are checked: that check makes types of its own.
  let wat, bytes;
  const lines = [];
  if (ir) {
    wat = emitWat(ir);
    bytes = assemble(ir, { lines, names: !!options.debug, sourceMappingURL: options.sourceMapUrl });
  }
  const known = failure ? (failure.errors ?? [failure]) : [];
  const at = (e) => `${e.span?.file}:${e.span?.line}:${e.span?.col}`;
  const taken = new Set(known.map(at));
  const generic = checkGenericBodies(program, () => linkProgram(parseSource(source, options.file), { ...options, readFile }))
    .filter((e) => !taken.has(at(e)));
  if (known.length || generic.length) throw combinedError([...known, ...generic]);
  const sourceMap = buildSourceMap(lines, sources, options.file ? baseName(options.file).replace(/\.indy$/i, ".wasm") : undefined);
  const neededEnv = ir.imports.filter((im) => im.module === "env").map((im) => im.name);
  const exportNames = ir.exports.map((e) => e.name);
  const tests = options.tests ? (program.tests ?? []).map((fn) => ({ export: fn.name, name: fn.testName })) : [];
  return { program, ir, wat, bytes, sourceMap, neededEnv, exports: exportNames, profile: ctx.profile, tests };
}

/**
 * Each generic function is checked once on its own, with stand-in types for
 * its type parameters, so a mistake shows even if it is never used. A
 * stand-in for `T: Shape` has only Shape's methods, so the body must keep to
 * what its interfaces promise. A `T` without interfaces may be anything, so
 * errors that are about it are left to the copies actually made.
 * makeProgram parses the program afresh: the check's types never reach the
 * module.
 */
function checkGenericBodies(program, makeProgram) {
  return withCompileState(() => checkGenericCopies(program, makeProgram));
}

function checkGenericCopies(program, makeProgram) {
  const isUser = (fn) => fn.moduleName !== STD_MODULE && fn.moduleName !== ARENA_MODULE;
  if (!program.funcs.some((fn) => (fn.typeParams || fn.ownerParams) && isUser(fn))) return [];
  const fresh = makeProgram();
  const ctx = analyze(fresh);
  ctx.placeholderCount = 0;
  const kept = [];
  const at = (e) => `${e.span?.file}:${e.span?.line}:${e.span?.col}`;
  for (const fn of fresh.funcs) {
    if (!(fn.typeParams || fn.ownerParams) || !isUser(fn)) continue;
    const owner = fn.ownerParams ? ctx.structs.get(fn.methodOf) : null;
    const params = [...(fn.ownerParams ?? []), ...(fn.typeParams ?? [])];
    const boundsOf = (p) => [...(owner?.bounds?.[p] ?? []), ...(fn.typeBounds?.[p] ?? [])];
    // A Key may be a number, which has no methods: such a T may be many things too.
    const open = params.filter((p) => {
      const bounds = boundsOf(p);
      return !bounds.length || bounds.some((b) => interfaceDef(b, ctx)?.name === "$std.Key");
    });
    // An error counts only if it comes for every type tried for the open parameters.
    const tries = open.length ? [null, tyI32(), tyString(), tyF64()] : [null];
    let common = null;
    let first = [];
    for (const tried of tries) {
      const errors = [];
      try {
        const bindings = new Map(params.map((p) => [p, tried && open.includes(p) ? tried : placeholderType(p, boundsOf(p), fn, ctx)]));
        let template;
        if (owner) {
          instantiateStruct(owner, fn.ownerParams.map((p) => bindings.get(p)), ctx.structs, ctx.profile, fn.span);
          template = [...(ctx.genericMethods.get(fn.methodOf)?.values() ?? [])].find((t) => t.node === fn);
        } else {
          template = [...ctx.funcs.values()].find((t) => t.node === fn);
        }
        if (!template) break;
        template.instances.clear();
        const info = instantiateFunction(template, bindings, ctx, ctx.makeInfo, null);
        if (info.inline) ctx.pendingInstances.push(info.node);
        for (const e of lower(fresh, ctx, false, true)) errors.push(...(e.errors ?? [e]));
      } catch (e) {
        if (!(e instanceof TypeError)) return [];
        errors.push(...(e.errors ?? [e]));
        ctx.pendingInstances.length = 0;
      }
      const here = new Set(errors.filter((e) => e.span?.file === fn.span?.file).map(at));
      if (tried === null) first = errors.filter((e) => here.has(at(e)));
      common = common ? new Set([...common].filter((k) => here.has(k))) : here;
      if (!common.size) break;
    }
    kept.push(...first.filter((e) => common?.has(at(e))));
  }
  return kept;
}

function interfaceDef(node, ctx) {
  const def = ctx.structs.get(node.name) ?? ctx.structs.get(`$std.${node.name}`);
  return def?.interface ? def : null;
}

/** A stand-in for the type parameter p: a struct named p with the methods its interfaces ask for. */
function placeholderType(p, bounds, fn, ctx) {
  const name = `$param:${ctx.placeholderCount++}:${p}`;
  const type = tyStruct(name);
  const names = bounds.map((b) => b.name.split(".").pop());
  const methods = bounds.flatMap((b) => interfaceDef(b, ctx)?.methods.map((m) => m.name) ?? []);
  const promise = names.length
    ? `${p} is only known to have what ${names.join(" + ")} asks for: ${methods.join(", ")}`
    : `${p} could be any type; give it an interface, as in ${p}: Shape`;
  ctx.structs.set(name, { name, fields: [], span: fn.span, pub: true, moduleName: fn.moduleName, shortName: p, placeholder: true, promise });
  const table = new Map();
  ctx.methods.set(name, table);
  const scope = new Map([...ctx.baseAliases, ["Self", type]]);
  for (const b of bounds) {
    for (const m of interfaceDef(b, ctx)?.methods ?? []) {
      const node = {
        kind: "FnDef",
        name: `${name}.${m.name}`,
        shortName: m.name,
        methodOf: name,
        pub: true,
        moduleName: fn.moduleName,
        params: [{ name: "self", type: { kind: "TypeResolved", type } }, ...m.params],
        returnType: m.returnType,
        body: { kind: "Block", stmts: [] },
        span: m.span ?? fn.span,
      };
      const info = ctx.makeInfo(node, scope);
      table.set(m.name, info);
      ctx.funcs.set(node.name, info);
    }
  }
  return type;
}

/**
 * Several errors as one: the first, in source order, is thrown, and
 * `errors` holds them all. The same mistake reported twice (from two
 * copies of a generic function) is kept once.
 */
function combinedError(errors) {
  const seen = new Set();
  const unique = errors.filter((e) => {
    const key = `${e.span?.file}:${e.span?.line}:${e.span?.col}:${e.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const files = [...new Set(unique.map((e) => e.span?.file))];
  unique.sort((a, b) => files.indexOf(a.span?.file) - files.indexOf(b.span?.file) ||
    (a.span?.line ?? 0) - (b.span?.line ?? 0) || (a.span?.col ?? 0) - (b.span?.col ?? 0));
  const [first] = unique;
  first.errors = unique;
  return first;
}

/** Checks the interfaces of struct instances made since the last time. */
function checkPendingBounds(ctx) {
  while (boundChecks.length) {
    const { bounds, params, args, span, label } = boundChecks.shift();
    checkBounds(bounds, params, args, ctx, span, label);
  }
}

function analyze(program) {
  boundChecks.length = 0;
  const profile = program.profile?.name ?? "standard";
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
    aliases.set(a.name, resolveAstType(a.type, structs, aliases, profile));
  }

  // Instances made along the way (a field of type List[Item]) resolve their own fields.
  for (const s of [...structs.values()]) {
    if (s.template) continue;
    for (const f of s.fields) {
      f.type = resolveAstType(f.ast.type, structs, aliases, profile);
      if (f.type.kind === "tuple") err(`field '${f.name}' cannot be a tuple; use two fields or a struct`, f.ast.span);
    }
  }
  // An enum with values is one struct: a tag, then every variant's values.
  // Values of other variants hold zero or null.
  for (const s of [...structs.values()]) {
    if (!s.enum || s.template) continue;
    if (!s.unitEnum) s.fields.push({ name: "$tag", type: tyI32() });
    for (const v of s.enum.variants) {
      for (const f of v.fields) {
        f.type = resolveAstType(f.ast.type, structs, aliases, profile);
        if (f.type.kind === "tuple") err(`a variant's value cannot be a tuple`, f.ast.span);
        f.slot = s.fields.length;
        const storage = isRefType(f.type) ? asNullable(f.type) : f.type;
        s.fields.push({ name: `${v.name}.${f.name}`, type: storage });
      }
    }
  }

  const globalNS = { consts: new Map(), vars: new Map(), funcs: new Map() };
  const methods = new Map();

  const consts = new Map();
  for (const c of program.consts) {
    if (consts.has(c.name)) err(`duplicate const '${c.name}'`, c.span);
    const annotated = c.type ? resolveAstType(c.type, structs, aliases, profile) : null;
    const table = c.init.kind === "ArrayLit" ? constTable(c, annotated) : null;
    const initT = table ? table.type : typeOfConstInit(c.init, annotated);
    const t = annotated ?? initT;
    if (!isAssignable(initT, t)) {
      err(`const type ${typeName(t)} != init ${typeName(initT)}`, c.span);
    }
    consts.set(c.name, {
      table,
      tableGid: table ? `const.${c.name}` : null,
      name: c.name,
      type: t,
      init: c.init,
      span: c.span,
      shortName: c.shortName || c.name,
      globalNs: !!c.globalNs,
      pub: !!c.pub,
      moduleName: c.moduleName || null,
    });
  }

  const memory = program.memory
    ? { initial: program.memory.initial, max: program.memory.max, span: program.memory.span }
    : null;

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
    ["chr", [["code", tyI32()]], tyString(), [{ op: "call_import", importKey: "wasm:js-string.fromCodePoint" }]],
    ["panic", [["message", tyString()]], tyVoid(), [{ op: "call_import", importKey: "env.__indy_panic" }, { op: "unreachable" }]],
    ["__substring", [["s", tyString()], ["start", tyI32()], ["end", tyI32()]], tyString(),
      [{ op: "call_import", importKey: "wasm:js-string.substring" }]],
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
  // __resize(xs, n, fill): a new array of n, starting with xs's values and
  // filled out with fill. The library's List grows with it.
  // hash(x): a well-mixed i32 for a number, bool, string or plain enum.
  // The library's Map calls it as __hash, which a program cannot replace.
  for (const name of ["hash", "__hash"]) funcs.set(name, { name, builtin: true, hash: true, params: [], returnType: tyI32() });
  // __same(a, b): how the library's Map compares keys. a.eq(b) for a struct.
  funcs.set("__same", { name: "__same", builtin: true, same: true, params: [], returnType: tyBool() });
  funcs.set("__resize", { name: "__resize", builtin: true, resize: true, params: [], returnType: null });
  for (const [name, intr] of Object.entries(INTRINSICS)) {
    funcs.set(name, {
      name,
      builtin: true,
      intrinsic: true,
      op: intr.op,
      params: intr.params.map((type, i) => ({ name: `a${i}`, type })),
      returnType: intr.ret,
    });
  }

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
    ["load_i64", [{ name: "ptr", type: tyI32() }], tyI64()],
    ["store_i64", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyI64() }], tyVoid()],
    ["load_u32", [{ name: "ptr", type: tyI32() }], tyU32()],
    ["store_u32", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyU32() }], tyVoid()],
    ["load_u64", [{ name: "ptr", type: tyI32() }], tyU64()],
    ["store_u64", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyU64() }], tyVoid()],
    ["load_f32", [{ name: "ptr", type: tyI32() }], tyF64()],
    ["store_f32", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyF64() }], tyVoid()],
    ["load_f64", [{ name: "ptr", type: tyI32() }], tyF64()],
    ["store_f64", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyF64() }], tyVoid()],
    ["view_i32", [{ name: "ptr", type: tyI32() }], tyMemView("i32")],
    ["view_u8", [{ name: "ptr", type: tyI32() }], tyMemView("u8")],
    ["view_u16", [{ name: "ptr", type: tyI32() }], tyMemView("u16")],
    ["view_i64", [{ name: "ptr", type: tyI32() }], tyMemView("i64")],
    ["view_u32", [{ name: "ptr", type: tyI32() }], tyMemView("u32")],
    ["view_u64", [{ name: "ptr", type: tyI32() }], tyMemView("u64")],
    ["view_f32", [{ name: "ptr", type: tyI32() }], tyMemView("f32")],
    ["view_f64", [{ name: "ptr", type: tyI32() }], tyMemView("f64")],
    ["memory_size", [], tyI32()],
    ["memory_grow", [{ name: "pages", type: tyI32() }], tyI32()],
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
  for (const [name, params, returnType] of memBuiltins) {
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
  for (const storage of ["f32", "f64"]) {
    const type = tyMemSlice(storage);
    arenaBuiltins.set(`arena_${storage}`, {
      target: storage, params: [{ name: "length", type: tyI32() }], returnType: type,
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
    if (fn.ownerParams) {
      const owner = structs.get(fn.methodOf);
      if (!owner?.generic) err(`'${fn.methodOf}' is not a generic struct`, fn.span);
      if (owner.typeParams.length !== fn.ownerParams.length) {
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

  for (const fn of program.funcs) {
    if (fn.typeParams || fn.ownerParams) continue;
    const name = fn.globalNs ? fn.shortName : fn.name;
    if (profile === "systems" && (arenaBuiltins.has(name) || SIMD_BUILTINS.has(name))) {
      err(`'${fn.shortName}' is a built-in systems function`, fn.span);
    }
    if (funcs.has(fn.name) && !funcs.get(fn.name).builtin) {
      err(`duplicate function '${fn.name}'`, fn.span);
    }
    const names = new Set();
    const params = fn.params.map((p) => {
      if (names.has(p.name)) err(`duplicate parameter '${p.name}'`, p.span);
      names.add(p.name);
      const type = resolveAstType(p.type, structs, aliases, profile);
      if (type.kind === "tuple") err(`parameter '${p.name}' cannot be a tuple; take its values as separate parameters`, p.span);
      return { name: p.name, type, mutable: !!p.mutable };
    });
    const hasMut = params.some((p) => p.mutable);
    const inline = !!fn.inline;
    const returnType = fn.returnType
      ? resolveAstType(fn.returnType, structs, aliases, profile)
      : tyVoid();
    const exported = !!fn.exported || fn.shortName === "main" || fn.name === "main";
    if (hasMut && (exported || fn.extern)) {
      err(`${fn.extern ? "extern" : "exported"} fn '${fn.shortName || fn.name}' cannot take mut parameters`, fn.span);
    }
    if (inline && exported) err(`'${fn.shortName || fn.name}' is called from JavaScript, so it cannot be inline`, fn.span);
    if (exported) {
      const slice = [returnType, ...params.map((p) => p.type)].find((type) => type.kind === "memslice");
      if (slice) err(`${typeName(slice)} cannot cross the JavaScript boundary directly`, fn.span);
      const vector = [returnType, ...params.map((p) => p.type)].find(isVector);
      if (vector) err(`${typeName(vector)} cannot cross the JavaScript boundary directly. Share a buffer offset and length instead.`, fn.span);
      for (const type of [returnType, ...params.map((p) => p.type)]) assertBoundaryFunc(type, fn.span);
    }
    if (fn.extern) {
      for (const p of params) assertHostType(unwrapNullable(p.type), p.name, fn.span);
      if (returnType.kind !== "void") {
        assertHostType(unwrapNullable(returnType), "return", fn.span);
      }
    }
    // A function value goes to JavaScript as a JS function, and comes back as one.
    const crossesFn = (exported || fn.extern) && [returnType, ...params.map((p) => p.type)].some((type) => unwrapNullable(type).kind === "func");
    const intr = Object.hasOwn(INTRINSICS, fn.name) ? INTRINSICS[fn.name] : null;
    if (intr) {
      if (!fn.extern) err(`'${fn.name}' is a built-in conversion`, fn.span);
      if (!intrinsicSigOk(intr, params, returnType)) {
        err(`built-in ${fn.name} has a fixed type`, fn.span);
      }
    }
    const info = {
      name: fn.name,
      params,
      returnType,
      node: fn,
      builtin: !!intr,
      intrinsic: !!intr,
      op: intr?.op,
      extern: !!fn.extern && !intr,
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
      const [, owner, method] = info.shortName.match(/^(strings?|i32|i64|u32|u64|f64|bool)_(.+)$/) ?? [];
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
  }

  const varList = [];
  for (const v of program.vars ?? []) {
    const annotated = v.type ? resolveAstType(v.type, structs, aliases, profile) : null;
    const initT = typeOfConstInit(v.init, annotated);
    const t = annotated ?? initT;
    if (!isAssignable(initT, t)) err("variable type mismatch", v.span);
    if (v.globalNs && isReservedGlobal(v.shortName)) err(`'${v.shortName}' is reserved`, v.span);
    const rec = {
      gid: v.gid,
      shortName: v.shortName,
      type: t,
      mutable: v.mutable !== false,
      pub: !!v.pub,
      globalNs: !!v.globalNs,
      moduleName: v.moduleName,
      literal: literalInit(v.init, t, v.span),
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
  for (const [modName, table] of Object.entries(program.moduleTable ?? {})) {
    const mod = {
      name: modName,
      funcs: new Map(),
      consts: new Map(),
      vars: new Map(),
      structs: new Map(Object.entries(table.structs ?? {})),
      aliases: new Map(Object.entries(table.aliases ?? {})),
    };
    for (const [short, internal] of Object.entries(table.funcs ?? {})) {
      if (!short) continue;
      const info = funcs.get(internal);
      if (info) mod.funcs.set(short, info);
    }
    for (const [short, internal] of Object.entries(table.consts ?? {})) {
      const c = consts.get(internal);
      if (c) mod.consts.set(short, c);
    }
    for (const [short, gid] of Object.entries(table.vars ?? {})) {
      const rec = varList.find((r) => r.gid === gid);
      if (rec) mod.vars.set(short, rec);
    }
    modules.set(modName, mod);
  }

  return {
    structs,
    funcs,
    aliases,
    consts,
    memory,
    profile,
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
        const type = resolveAstType(p.type, structs, scope, profile);
        if (type.kind === "tuple") err(`parameter '${p.name}' cannot be a tuple; take its values as separate parameters`, p.span);
        return { name: p.name, type, mutable: !!p.mutable };
      });
      const returnType = fn.returnType ? resolveAstType(fn.returnType, structs, scope, profile) : tyVoid();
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

/** A top-level `const NAME = [literal, ...]` becomes an immutable global array. */
function constTable(c, annotated) {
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

function isReservedGlobal(name) {
  return name === "print" || name === "str" || name.startsWith("memory_") || name.startsWith("load_") || name.startsWith("store_") || name.startsWith("view_");
}

function integerLiteral(expr, type, sign = 1n) {
  const value = sign * BigInt(expr.raw ?? expr.value);
  if (isWide(type)) return BigInt.asIntN(64, value);
  return Number(BigInt.asIntN(32, value));
}

function literalInit(expr, type, span) {
  if (expr.kind === "BoolLit") return { kind: "i32", value: expr.value ? 1 : 0 };
  if (expr.kind === "FloatLit") return { kind: "f64", value: expr.value };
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
    return { kind: "f64", value: -expr.expr.value };
  }
  err("global and module variables must start as a literal", span);
}

function assignableVar(target, env, ctx) {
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

function typeOfConstInit(expr, expected = null) {
  switch (expr.kind) {
    case "IntLit":
      if (isInt(expected)) return expected;
      return tyI32();
    case "FloatLit":
      return tyF64();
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
      if (expr.op === "-" && expr.expr.kind === "FloatLit") return tyF64();
      err("const init must be a literal", expr.span);
      break;
    default:
      err("const init must be a literal", expr.span);
  }
}

/** A function value can cross to JavaScript when what it takes and gives can. */
function assertBoundaryFunc(t, span) {
  const u = unwrapNullable(t);
  if (u.kind !== "func") return;
  const plain = (x) => isNumeric(x) || x.kind === "bool" || x.kind === "string" || x.kind === "Extern";
  const bad = [...u.params, u.ret].map(unwrapNullable).find((x) => x.kind !== "void" && !plain(x));
  if (bad) err(`a function value (${typeName(t)}) crosses to JavaScript only when it takes and gives numbers, bools, strings, or Extern, not ${typeName(bad)}`, span);
}

function assertHostType(t, label, span) {
  if (unwrapNullable(t).kind === "func") return assertBoundaryFunc(t, span);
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

function hostWasmParam(t) {
  const u = unwrapNullable(t);
  switch (u.kind) {
    case "i32":
    case "u32":
    case "bool":
      return "i32";
    case "i64":
    case "u64":
    case "memslice":
      return "i64";
    case "f64":
      return "f64";
    case "string":
    case "Extern":
    case "func":
      return "externref";
    default:
      throw new TypeError(`bad host type ${typeName(t)}`);
  }
}

function hostWasmResult(t) {
  if (t.kind === "void") return [];
  return [hostWasmParam(t)];
}

function lower(program, ctx, optimize, checkOnly = false) {
  const stringConsts = new Map();
  for (const v of ctx.varList ?? []) {
    if (v.literal?.kind === "string" && !stringConsts.has(v.literal.value)) {
      stringConsts.set(v.literal.value, v.literal.value);
    }
  }
  const intern = (text) => {
    if (!stringConsts.has(text)) stringConsts.set(text, text);
    return text;
  };

  const heapTypes = [];
  const heapIndex = new Map();

  const ensureStructHeap = (name) => {
    if (heapIndex.has(`struct:${name}`)) return heapIndex.get(`struct:${name}`);
    const s = ctx.structs.get(name);
    const idx = heapTypes.length;
    heapIndex.set(`struct:${name}`, idx);
    heapTypes.push({
      kind: "struct",
      name,
      fields: s.fields.map((f) => ({ name: f.name, type: f.type, mutable: false })),
    });
    return idx;
  };

  const ensureArrayHeap = (element) => {
    const key = `array:${typeName(element)}`;
    if (heapIndex.has(key)) return heapIndex.get(key);
    const idx = heapTypes.length;
    heapIndex.set(key, idx);
    heapTypes.push({ kind: "array", name: key, element, mutable: true });
    ensureTypeHeap(element);
    return idx;
  };

  const ensureTypeHeap = (type) => {
    const inner = unwrapNullable(reprType(type));
    if (inner.kind === "array") ensureArrayHeap(inner.element);
    if (inner.kind === "func") ensureClosureHeap(inner);
  };

  // A function value is a closure: a struct whose first field is the code,
  // of the signature type (closure, params...) -> result. Each lambda's
  // closure is a subtype that adds the values it captured.
  const ensureClosureHeap = (funcType) => {
    const key = typeName(funcType);
    const base = `struct:${closureName(funcType)}`;
    if (heapIndex.has(base)) return { baseIdx: heapIndex.get(base), sigIdx: heapIndex.get(`sig:${key}`) };
    const sigIdx = heapTypes.length;
    heapIndex.set(`sig:${key}`, sigIdx);
    heapTypes.push({
      kind: "func",
      name: `sig:${key}`,
      params: [funcType, ...funcType.params],
      results: funcType.ret.kind === "void" ? [] : [funcType.ret],
    });
    const baseIdx = heapTypes.length;
    heapIndex.set(base, baseIdx);
    heapTypes.push({ kind: "struct", name: closureName(funcType), fields: [{ name: "code", type: { kind: "sigref", key }, mutable: false }] });
    for (const t of [...funcType.params, funcType.ret]) ensureTypeHeap(t);
    return { baseIdx, sigIdx };
  };

  const ensureLambdaHeap = (name, funcType, captureTypes) => {
    const { baseIdx } = ensureClosureHeap(funcType);
    // A function lowered twice (see lowerFunctionBody) makes its lambdas
    // again under the same names: the entry is reused.
    const idx = heapIndex.get(`struct:${name}`) ?? heapTypes.length;
    heapIndex.set(`struct:${name}`, idx);
    heapTypes[idx] = {
      kind: "struct",
      name,
      supertype: baseIdx,
      fields: [
        { name: "code", type: { kind: "sigref", key: typeName(funcType) }, mutable: false },
        ...captureTypes.map((type, i) => ({ name: `c${i}`, type, mutable: false })),
      ],
    };
    captureTypes.forEach(ensureTypeHeap);
    return idx;
  };

  // A mut variable that a lambda uses lives in a box, so the function and
  // the lambda share it.
  const ensureBoxHeap = (type) => {
    const name = boxName(type);
    if (heapIndex.has(`struct:${name}`)) return heapIndex.get(`struct:${name}`);
    const idx = heapTypes.length;
    heapIndex.set(`struct:${name}`, idx);
    heapTypes.push({ kind: "struct", name, fields: [{ name: "value", type, mutable: true }] });
    ensureTypeHeap(type);
    return idx;
  };

  // Templates never become types, and the standard library's types appear
  // only once something uses them.
  const eager = [...ctx.structs.values()].filter((s) => !s.typeParams?.length && !s.interface && !s.name.startsWith("$std."));
  for (const struct of eager) ensureStructHeap(struct.name);
  for (const struct of eager) {
    for (const field of struct.fields) ensureTypeHeap(field.type);
  }

  const tableGlobals = [];
  for (const c of ctx.consts.values()) {
    if (!c.table) continue;
    const typeIdx = ensureArrayHeap(c.table.element);
    tableGlobals.push({
      gid: c.tableGid,
      type: c.table.type,
      mutable: false,
      literal: { kind: "array", typeIdx, element: wasmKind(c.table.element), values: c.table.values },
    });
  }

  // Intern string consts from top-level const defs.
  for (const c of ctx.consts.values()) {
    if (c.init.kind === "StringLit") {
      const text = c.init.parts.map((p) => p.value).join("");
      intern(text);
    }
  }

  let funcIris = [];
  const funcIndex = new Map();
  const imports = [
    { module: "env", name: "print_str", params: ["externref"], results: [] },
    { module: "env", name: "str_i32", params: ["i32"], results: ["ref_extern"] },
    { module: "env", name: "str_i64", params: ["i64"], results: ["ref_extern"] },
    { module: "env", name: "str_f64", params: ["f64"], results: ["ref_extern"] },
    { module: "env", name: "str_bool", params: ["i32"], results: ["ref_extern"] },
    { module: "env", name: "__indy_ref_eq", params: ["externref", "externref"], results: ["i32"] },
    { module: "env", name: "__indy_panic", params: ["externref"], results: [] },
    {
      module: "wasm:js-string",
      name: "concat",
      params: ["externref", "externref"],
      results: ["ref_extern"],
      builtin: true,
    },
    ...JS_STRING_IMPORTS,
  ];

  for (const fn of program.funcs) {
    if (!fn.extern) continue;
    const info = ctx.funcs.get(fn.name);
    if (info.intrinsic) continue;
    imports.push({
      module: info.importModule,
      name: fn.name,
      params: info.params.map((p) => hostWasmParam(p.type)),
      results: hostWasmResult(info.returnType),
      userExtern: true,
    });
  }

  const importIndex = Object.fromEntries(imports.map((im, i) => [`${im.module}.${im.name}`, i]));

  const definedOrder = [];
  const isInline = (fn) => ctx.funcs.get(fn.name)?.inline;
  const isTemplate = (fn) => fn.typeParams || fn.ownerParams;
  for (const fn of program.funcs) {
    if (fn.extern || isInline(fn) || isTemplate(fn)) continue;
    funcIndex.set(fn.name, definedOrder.length);
    definedOrder.push(fn.name);
  }

  // Functions the compiler writes itself, such as the text of an enum.
  const generated = new Set();
  const helperTools = () => ({
    intern,
    ensureStructHeap,
    ensureArrayHeap,
    ensureClosureHeap,
    ensureLambdaHeap,
    ensureBoxHeap,
    funcIndex,
    importIndex,
    heapTypes,
    funcs: ctx.funcs,
    optimize,
    helper,
    boundary,
  });

  // Function values at the JavaScript boundary. An Indy closure goes out as
  // a JS function that calls back in through the export __indy_call:<sig>;
  // a JS function comes in as a closure whose code calls the import
  // indy:fn.apply:<sig>. indy-runtime.js supplies that module.
  const extraExports = [];
  const ensureImport = (im) => {
    if (!imports.some((x) => x.module === im.module && x.name === im.name)) imports.push(im);
  };
  const jsClosure = (ft) => ensureLambdaHeap(`$jsfn:${typeName(ft)}`, ft, [tyExtern()]);
  const boundary = {
    /** The closure on the stack, as a JS function (externref). */
    toJs(ft, state) {
      const key = typeName(ft);
      ensureImport({ module: "indy:fn", name: `wrap:${key}`, params: ["externref"], results: ["externref"] });
      const invoker = helper(`__indy_call:${key}`, [tyExtern(), ...ft.params], ft.ret, (h) => {
        const { baseIdx, sigIdx } = ensureClosureHeap(ft);
        const c = h.addLocal("c", asNullable(ft));
        h.body.push({ op: "local.get", index: 0 }, { op: "any.convert_extern" }, { op: "ref.cast", typeIdx: baseIdx, nullable: true });
        h.body.push({ op: "local.tee", index: c }, { op: "ref.as_non_null" });
        ft.params.forEach((_, i) => h.body.push({ op: "local.get", index: i + 1 }));
        h.body.push({ op: "local.get", index: c }, { op: "struct.get", typeIdx: baseIdx, fieldIdx: 0 }, { op: "call_ref", typeIdx: sigIdx });
      });
      if (!extraExports.includes(invoker)) extraExports.push(invoker);
      // A JS function that came in goes back out as itself.
      const js = jsClosure(ft);
      const held = state.addLocal(`$out${state.locals.length}`, asNullable(ft));
      state.body.push({ op: "local.tee", index: held }, { op: "ref.test", typeIdx: js, nullable: false });
      state.body.push({ op: "if", result: "externref" });
      state.body.push({ op: "local.get", index: held }, { op: "ref.cast", typeIdx: js, nullable: false }, { op: "struct.get", typeIdx: js, fieldIdx: 1 });
      state.body.push({ op: "else" });
      state.body.push({ op: "local.get", index: held }, { op: "extern.convert_any" }, { op: "call_import", importKey: `indy:fn.wrap:${key}` });
      state.body.push({ op: "end" });
    },
    /** The JS function (externref) on the stack, as a closure of type t. */
    fromJs(t, state) {
      const ft = unwrapNullable(t);
      const key = typeName(ft);
      ensureImport({ module: "indy:fn", name: `apply:${key}`, params: ["externref", ...ft.params.map(hostWasmParam)], results: hostWasmResult(ft.ret) });
      const js = jsClosure(ft);
      const code = helper(`$jsfn.code:${key}`, [ft, ...ft.params], ft.ret, {
        sigKey: `sig:${key}`,
        build: (h) => {
          h.body.push({ op: "local.get", index: 0 }, { op: "ref.cast", typeIdx: js, nullable: false }, { op: "struct.get", typeIdx: js, fieldIdx: 1 });
          ft.params.forEach((_, i) => h.body.push({ op: "local.get", index: i + 1 }));
          h.body.push({ op: "call_import", importKey: `indy:fn.apply:${key}` });
        },
      });
      const held = state.addLocal(`$in${state.locals.length}`, tyExtern());
      state.body.push({ op: "local.set", index: held });
      const make = () => state.body.push({ op: "ref.func", func: code }, { op: "local.get", index: held }, { op: "struct.new", typeIdx: js });
      if (!isNullable(t)) return make();
      const { baseIdx } = ensureClosureHeap(ft);
      state.body.push({ op: "local.get", index: held }, { op: "ref.is_null" }, { op: "if", result: t });
      state.body.push({ op: "ref.null", heap: "struct", typeIdx: baseIdx }, { op: "else" });
      make();
      state.body.push({ op: "end" });
    },
    /** fn as JavaScript sees it: function values as JS functions. */
    adapter(info, direction) {
      const out = direction === "export";
      const hostType = (t) => (unwrapNullable(t).kind === "func" ? tyExtern() : t);
      const params = info.params.map((p) => (out ? hostType(p.type) : p.type));
      const ret = out ? hostType(info.returnType) : info.returnType;
      return helper(`$${direction}.${info.name}`, params, ret, (h) => {
        info.params.forEach((p, i) => {
          h.body.push({ op: "local.get", index: i });
          if (unwrapNullable(p.type).kind !== "func") return;
          if (out) boundary.fromJs(p.type, h);
          else boundary.toJs(unwrapNullable(p.type), h);
        });
        if (out) h.body.push({ op: "call", func: info.name });
        else h.body.push({ op: "call_import", importKey: `${info.importModule}.${info.name}` });
        if (unwrapNullable(info.returnType).kind !== "func") return;
        if (out) boundary.toJs(unwrapNullable(info.returnType), h);
        else boundary.fromJs(info.returnType, h);
      });
    },
  };
  function helper(name, params, returnType, build) {
    if (generated.has(name)) return name;
    generated.add(name);
    const locals = params.map((type, i) => ({ name: `p${i}`, type, mutable: false }));
    const body = [];
    const state = {
      body,
      locals,
      addLocal: (lname, type, mutable = true) => {
        locals.push({ name: lname, type, mutable });
        return locals.length - 1;
      },
    };
    const ir = { name, params, returnType, locals: [], allLocals: locals, body };
    if (typeof build === "object") {
      ir.sigKey = build.sigKey;
      build = build.build;
    }
    funcIris.push(ir);
    build(state, helperTools());
    ir.locals = locals.slice(params.length);
    return name;
  }
  const lowerDefinedFunction = (fn) => {
    const outer = ctx.lowering;
    ctx.lowering = fn;
    try {
      funcIris.push(lowerFunction(fn, ctx, helperTools()));
    } catch (e) {
      // A mistake inside a generic function shows up for one set of types:
      // say which, and where that copy was asked for.
      if (!(e instanceof TypeError) || !fn.madeFor || e.inInstance) throw e;
      const at = fn.madeFor;
      if (!at) throw e;
      const label = fn.methodOf ? `${typeName({ kind: "struct", name: fn.methodOf })}.${fn.shortName}` : fn.shortName;
      // Inside the library, the line that matters is the program's call.
      const wrapped = fn.moduleName === STD_MODULE
        ? new TypeError(`${label} cannot work here: ${e.detail}`, at)
        : new TypeError(`${e.detail} (in ${label}, used at line ${at.line}:${at.col})`, e.span);
      wrapped.inInstance = true;
      throw wrapped;
    } finally {
      ctx.lowering = outer;
    }
  };
  const toolsFor = helperTools;
  // A mistake stops its own function, not the others: each function's first
  // error is kept, and all of them are reported together.
  const errors = [];
  const attempt = (work) => {
    const saved = { module: ctx.currentModule, aliases: ctx.aliases, lowering: ctx.lowering };
    try {
      work();
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      ctx.currentModule = saved.module;
      ctx.aliases = saved.aliases;
      ctx.lowering = saved.lowering;
      errors.push(e);
    }
  };
  // checkOnly: just the generic copies queued, for checkGenericBodies.
  for (const fn of checkOnly ? [] : program.funcs) {
    // An inline fn is expanded where it is called. Lower it once on its own
    // anyway, so its body is checked even when unused.
    if (!fn.extern && isInline(fn) && !isTemplate(fn)) attempt(() => lowerFunction(fn, ctx, toolsFor()));
  }
  // Library functions (the arena and std modules) are lowered only when
  // something calls them, then the unused ones are dropped.
  const isLibrary = (fn) => fn.moduleName === ARENA_MODULE || fn.moduleName === STD_MODULE;
  const libraryFns = new Map(program.funcs.filter((fn) => !fn.extern && isLibrary(fn)).map((fn) => [fn.name, fn]));
  attempt(() => checkPendingBounds(ctx));
  for (const fn of checkOnly ? [] : program.funcs) {
    if (!fn.extern && !isInline(fn) && !isLibrary(fn) && !isTemplate(fn)) attempt(() => lowerDefinedFunction(fn));
  }
  // Library functions and copies of generic functions join as they are used.
  for (let scanned = 0; scanned < funcIris.length || ctx.pendingInstances.length; scanned++) {
    while (ctx.pendingInstances.length) {
      attempt(() => checkPendingBounds(ctx));
      const next = ctx.pendingInstances.shift();
      attempt(() => lowerDefinedFunction(next));
    }
    attempt(() => checkPendingBounds(ctx));
    if (scanned >= funcIris.length) break;
    for (const ins of funcIris[scanned].body) {
      if (ins.op !== "call" || !libraryFns.has(ins.func)) continue;
      const fn = libraryFns.get(ins.func);
      libraryFns.delete(ins.func);
      attempt(() => lowerDefinedFunction(fn));
    }
  }
  attempt(() => checkPendingBounds(ctx));
  if (checkOnly) return errors;
  const exportAs = new Map();
  for (const name of definedOrder) {
    const info = ctx.funcs.get(name);
    if (info.exported && info.crossesFn && !errors.length) attempt(() => exportAs.set(name, boundary.adapter(info, "export")));
  }
  if (errors.length) throw combinedError(errors);
  const usesArena = funcIris.some((fn) => fn.name.startsWith(`${ARENA_MODULE}.`));

  if (optimize) optimizeFunctions(funcIris, heapTypes);
  {
    funcIris = retainUsedLibraryFunctions(funcIris);
    funcIris.forEach(({ name }, index) => funcIndex.set(name, index));
    for (const fn of funcIris) {
      for (const ins of fn.body) {
        if (ins.op === "call") ins.index = funcIndex.get(ins.func);
      }
    }
  }
  for (const fn of funcIris) {
    ensureTypeHeap(fn.returnType);
    for (const local of fn.allLocals) ensureTypeHeap(local.type);
  }

  const usedKeys = new Set();
  const usedGlobals = new Set();
  for (const fn of funcIris) {
    for (const ins of fn.body) {
      if (ins.op === "call_import") usedKeys.add(ins.importKey);
      if (ins.op === "global.get") usedGlobals.add(ins.gid);
    }
  }
  const usedImports = imports.filter((im) => usedKeys.has(`${im.module}.${im.name}`));

  const exports = [];
  for (const name of definedOrder) {
    const info = ctx.funcs.get(name);
    if (info.exported) {
      exports.push({ name, kind: "func", index: funcIndex.get(exportAs.get(name) ?? name) });
    }
  }
  for (const name of extraExports) exports.push({ name, kind: "func", index: funcIndex.get(name) });
  if (ctx.memory) {
    exports.push({ name: "memory", kind: "memory", index: 0 });
  }

  // Memory builtins used?
  let usesMemory = false;
  for (const fn of funcIris) {
    for (const ins of fn.body) {
      if (
        typeof ins.op === "string" &&
        (ins.op.startsWith("i32.load") ||
          ins.op.startsWith("i32.store") ||
          ins.op.startsWith("i64.load") ||
          ins.op.startsWith("i64.store") ||
          ins.op === "f32.load" ||
          ins.op === "f32.store" ||
          ins.op === "v128.load" ||
          ins.op === "v128.store" ||
          ins.op.startsWith("f64.load") ||
          ins.op.startsWith("f64.store") ||
          ins.op === "memory.size" ||
          ins.op === "memory.grow" ||
          ins.op === "memory.copy" ||
          ins.op === "memory.fill")
      ) {
        usesMemory = true;
        break;
      }
    }
    if (usesMemory) break;
  }
  if (usesMemory && !ctx.memory) {
    err("memory load/store used but no `memory N` declaration", { line: 1, col: 1 });
  }

  return {
    heapTypes,
    imports: usedImports,
    stringConsts: [...stringConsts.keys()],
    functions: funcIris,
    exports,
    memory: ctx.memory,
    globals: [
      ...(usesArena ? ctx.varList : ctx.varList.filter((v) => v.moduleName !== ARENA_MODULE)),
      ...tableGlobals.filter((g) => usedGlobals.has(g.gid)),
    ],
  };
}

function retainUsedLibraryFunctions(functions) {
  const isHelper = (name) => name.startsWith(`${ARENA_MODULE}.`) || name.startsWith(`${STD_MODULE}.`);
  const helpers = new Map(functions.filter((fn) => isHelper(fn.name)).map((fn) => [fn.name, fn]));
  const used = new Set();
  function followCalls(fn) {
    for (const ins of fn.body) {
      if (ins.op !== "call" || !isHelper(ins.func) || used.has(ins.func)) continue;
      used.add(ins.func);
      followCalls(helpers.get(ins.func));
    }
  }
  for (const fn of functions) if (!isHelper(fn.name)) followCalls(fn);
  return functions.filter((fn) => !isHelper(fn.name) || used.has(fn.name));
}

function wasmValType(t) {
  t = reprType(t);
  if (isNullable(t)) {
    const inner = t.inner;
    if (inner.kind === "struct" || inner.kind === "array") return { ref: inner, nullable: true };
    if (inner.kind === "string" || inner.kind === "Extern") return "externref";
  }
  switch (t.kind) {
    case "i32":
    case "u32":
    case "bool":
    case "memview":
    case "enum":
      return "i32";
    case "i64":
    case "u64":
      return "i64";
    case "f64":
      return "f64";
    case "string":
    case "Extern":
      return "externref";
    case "struct":
    case "array":
      return { ref: t, nullable: false };
    case "void":
      return null;
    default:
      throw new TypeError(`cannot lower type ${typeName(t)}`);
  }
}

function lowerFunction(fn, ctx, tools) {
  // A copy of a generic function sees its type parameters as type names.
  const scope = ctx.funcs.get(fn.name)?.typeScope ?? fn.typeScope;
  if (!scope) return lowerFunctionBody(fn, ctx, tools);
  const saved = ctx.aliases;
  ctx.aliases = scope;
  try {
    return lowerFunctionBody(fn, ctx, tools);
  } finally {
    ctx.aliases = saved;
  }
}

/**
 * A mut variable that a lambda uses lives in a box both can reach. When
 * every such lambda was expanded in place instead, no closure holds the box,
 * so the function is lowered again with that variable in a plain local; the
 * lambdas made the first time are dropped, and made again if still needed.
 */
function lowerFunctionBody(fn, ctx, tools) {
  const lambdaCount = ctx.lambdaCount;
  const pending = ctx.pendingInstances.length;
  const report = {};
  const first = lowerFunctionOnce(fn, ctx, tools, null, report);
  const { boxedNames, capturedBoxes } = report.fnState;
  if (!tools.optimize || [...boxedNames].every((name) => capturedBoxes.has(name))) return first;
  ctx.lambdaCount = lambdaCount;
  const queued = ctx.pendingInstances.splice(pending);
  ctx.pendingInstances.push(...queued.filter((node) => !node.lambda));
  return lowerFunctionOnce(fn, ctx, tools, new Set([...boxedNames].filter((name) => capturedBoxes.has(name))), {});
}

function lowerFunctionOnce(fn, ctx, tools, boxedNames, report) {
  ctx.currentModule = fn.moduleName || ctx.entryModule;
  tools.calls = new WeakMap();
  tools.expressionTypes = new WeakMap();
  const locals = [];
  const localIndex = new Map();
  const mutableLocals = new Map();

  const addLocal = (name, type, mutable = false, span = null) => {
    const idx = locals.length;
    locals.push({ name, type, mutable, span });
    localIndex.set(name, idx);
    mutableLocals.set(name, mutable);
    return idx;
  };

  const resolve = (node) => resolveAstType(node, ctx.structs, ctx.aliases, ctx.profile);

  for (const p of fn.params) {
    addLocal(p.name, resolve(p.type), !!p.mutable, p.span);
    noteType(ctx, p.span, { name: p.name, type: typeName(resolve(p.type)) });
  }

  const returnType = fn.returnType ? resolve(fn.returnType) : tyVoid();
  const body = [];
  const env = {
    returnType,
    types: new Map(fn.params.map((p) => [p.name, resolve(p.type)])),
    declarationOf: (name) => locals[localIndex.get(name)]?.span,
  };

  const labelStack = [];
  const loops = [];
  const hoisted = new WeakMap();
  // inlineReturn is where `return` goes while a mut-parameter function is
  // expanded in this one; null means a real Wasm return.
  // constLocals: local index -> i32 value, for `let` bindings whose value is
  // known at compile time. Addresses built on them fold into memory offsets.
  // mutResults: the mut parameters, returned after the result so the caller
  // can copy them back into its own locals.
  const fnState = {
    inlineReturn: null,
    inlining: [],
    expandInline: null,
    constLocals: new Map(),
    nonNegLocals: new Set(),
    self: fn.name,
    mutResults: fn.params.flatMap((p, i) => (p.mutable ? [i] : [])),
    // mut variables a lambda uses: by name, then by local once declared.
    boxedNames: boxedNames ?? capturedMutNames(fn.body),
    boxedLocals: new Set(),
    // The boxed names a closure made here holds on to.
    capturedBoxes: new Set(),
  };
  report.fnState = fnState;
  if (fn.lambda) {
    // The closure comes in as its general type; read the values it carries
    // into locals of the names the body uses.
    const { closureIdx, captures } = fn.lambda;
    const self = addLocal("$self", asNullable({ kind: "struct", name: `$closure:${fn.name}` }), false);
    body.push({ op: "local.get", index: 0 }, { op: "ref.cast", typeIdx: closureIdx }, { op: "local.set", index: self });
    captures.forEach((c, i) => {
      const index = addLocal(c.name, c.boxed ? c.stored : c.type, c.boxed, fn.span);
      env.types.set(c.name, c.type);
      body.push({ op: "local.get", index: self }, { op: "struct.get", typeIdx: closureIdx, fieldIdx: i + 1 }, { op: "local.set", index });
      if (c.boxed) fnState.boxedLocals.add(index);
    });
  }

  const typeExpr = (expr, expected = null) =>
    typeOfExpr(expr, env, ctx, tools, expected);
  const emitExpr = (expr, expected = null) =>
    emitExpression(expr, env, ctx, tools, {
      addLocal,
      localIndex,
      locals,
      mutableLocals,
      body,
      labelStack,
      loops,
      hoisted,
      fnState,
    }, expected);

  const checkBlock = (block, expectedReturn, bindings = [], functionBody = false) => {
    // Compile-time block scope: Wasm locals stay function-wide, but names
    // declared in this block must not leak to sibling blocks.
    const typeSnap = new Map(env.types);
    const localSnap = new Map(localIndex);
    const mutSnap = new Map(mutableLocals);
    const declared = new Set(bindings);
    let terminates = false;

    for (let i = 0; i < block.stmts.length; i++) {
      const stmt = block.stmts[i];
      const statementTerminates = emitStmt(stmt, {
        implicitResult: functionBody && i === block.stmts.length - 1 && expectedReturn.kind !== "void",
        declared,
        expectedReturn,
        env,
        ctx,
        tools,
        addLocal,
        localIndex,
        locals,
        mutableLocals,
        body,
        typeExpr,
        emitExpr,
        checkBlock,
        labelStack,
        loops,
        hoisted,
        resolve,
        fnState,
      });
      terminates ||= statementTerminates === true;
    }

    for (const name of [...env.types.keys()]) {
      if (!typeSnap.has(name)) {
        env.types.delete(name);
        localIndex.delete(name);
        mutableLocals.delete(name);
      } else {
        env.types.set(name, typeSnap.get(name));
        localIndex.set(name, localSnap.get(name));
        mutableLocals.set(name, mutSnap.get(name));
      }
    }
    return terminates;
  };

  // The names in scope here, so a lambda expanded inside a callee can
  // switch back to them.
  const scopeNow = () => ({
    types: new Map(env.types),
    localIndex: new Map(localIndex),
    mutable: new Map(mutableLocals),
    module: ctx.currentModule,
    aliases: ctx.aliases,
  });

  // Compiles block in place, with only `bindings` (plus `scope`, if given)
  // in view, `return` leaving the block, and the result left on the stack.
  const expandBody = ({ name, block, bindings, resultType, scope = null, module, aliases }) => {
    const saved = {
      ...scopeNow(),
      loops: loops.splice(0),
      inlineReturn: fnState.inlineReturn,
      returnType: env.returnType,
    };
    env.types.clear();
    localIndex.clear();
    mutableLocals.clear();
    if (scope) {
      for (const [k, v] of scope.types) env.types.set(k, v);
      for (const [k, v] of scope.localIndex) localIndex.set(k, v);
      for (const [k, v] of scope.mutable) mutableLocals.set(k, v);
    }
    if (aliases) ctx.aliases = aliases;
    env.returnType = resultType;
    for (const b of bindings) {
      env.types.set(b.name, b.type);
      localIndex.set(b.name, b.index);
      mutableLocals.set(b.name, b.mutable);
    }
    ctx.currentModule = module;

    const isRef = (t) => refNeedsInit(t);
    const resultParts = resultType.kind === "void" ? [] : resultType.kind === "tuple" ? resultType.elements : [resultType];
    const result = resultType.kind === "void"
      ? null
      : resultParts.map((t) => addLocal(`$${name}.result${locals.length}`, isRef(t) ? asNullable(t) : t, true));
    body.push({ op: "block" });
    pushLabel({ labelStack }, "inline");
    fnState.inlineReturn = { labelIdx: labelStack.length - 1, result };
    checkBlock(block, resultType, bindings.map((b) => b.name), true);
    popLabel({ labelStack });
    body.push({ op: "end" });

    env.types.clear();
    localIndex.clear();
    mutableLocals.clear();
    for (const [k, v] of saved.types) env.types.set(k, v);
    for (const [k, v] of saved.localIndex) localIndex.set(k, v);
    for (const [k, v] of saved.mutable) mutableLocals.set(k, v);
    loops.push(...saved.loops);
    ctx.currentModule = saved.module;
    ctx.aliases = saved.aliases;
    env.returnType = saved.returnType;
    fnState.inlineReturn = saved.inlineReturn;
    if (result !== null) {
      result.forEach((index, i) => {
        body.push({ op: "local.get", index });
        if (isRef(resultParts[i])) body.push({ op: "ref.as_non_null" });
      });
    }
  };

  // Lambdas passed straight to a function expanded here: the local that
  // stands for the parameter -> the lambda, its type, and the caller's names.
  fnState.inlineLambdas = new Map();

  fnState.expandInline = (info, call, receiver, lambdaParams = null) => {
    const name = info.shortName || info.name;
    if (fnState.inlining.includes(info.name) || info.name === fnState.self) {
      err(`'${name}' is an inline fn, so it is copied into each call and cannot call itself`, call.span);
    }
    const callee = info.node;
    // Arguments are evaluated in the caller's scope, left to right. A mut
    // parameter is another name for the caller's local, not a copy.
    const bindings = [];
    const aliased = new Set();
    const bindValue = (param, arg) => {
      if (lambdaParams?.has(param.name)) {
        // Never a value: each call of it becomes the lambda's body.
        const index = addLocal(`$${name}.${param.name}${locals.length}`, tyI32(), true);
        const passedOn = arg.kind === "Ident" && fnState.inlineLambdas.get(localIndex.get(arg.name));
        fnState.inlineLambdas.set(index, passedOn || { lambda: arg, type: param.type, scope: scopeNow() });
        bindings.push({ name: param.name, index, type: param.type, mutable: false });
        return;
      }
      const index = addLocal(`$${name}.${param.name}${locals.length}`, param.type, false);
      emitExpr(arg, param.type);
      body.push({ op: "local.set", index });
      bindings.push({ name: param.name, index, type: param.type, mutable: false });
    };
    const offset = receiver ? 1 : 0;
    if (receiver) bindValue(info.params[0], receiver);
    call.args.forEach((arg, i) => {
      const param = info.params[i + offset];
      if (!param.mutable) return bindValue(param, arg);
      const local = arg.target.name;
      if (!mutableLocals.get(local)) {
        err(`'${local}' is not mutable — did you mean \`mut ${local}\`?`, arg.target.span);
      }
      const index = localIndex.get(local);
      if (aliased.has(index)) err(`'${local}' is passed to two mut parameters of ${name}`, arg.span);
      aliased.add(index);
      bindings.push({ name: param.name, index, type: param.type, mutable: true });
    });

    fnState.inlining.push(info.name);
    expandBody({
      name,
      block: callee.body,
      bindings,
      resultType: info.returnType,
      module: callee.moduleName || ctx.entryModule,
      aliases: info.typeScope,
    });
    fnState.inlining.pop();
  };

  // f(x) where f is a lambda passed to the function being expanded: the
  // lambda's body, with its parameters bound to the arguments, among the
  // names where the lambda was written.
  fnState.expandLambda = ({ lambda, type, scope }, call) => {
    const bindings = lambda.params.map((p, i) => {
      const index = addLocal(`$lambda.${p.name}${locals.length}`, type.params[i], false);
      emitExpr(call.args[i], type.params[i]);
      body.push({ op: "local.set", index });
      return { name: p.name, index, type: type.params[i], mutable: false };
    });
    const block = lambda.body ?? { kind: "Block", stmts: [{ kind: "ExprStmt", expr: lambda.value, span: lambda.value.span }], span: lambda.span };
    expandBody({ name: "lambda", block, bindings, resultType: type.ret, scope, module: scope.module, aliases: scope.aliases });
  };

  // An expanded lambda used as a value after all: make the closure, among
  // the names where the lambda was written.
  fnState.materializeLambda = ({ lambda, type, scope }) => {
    const saved = scopeNow();
    const swap = (from) => {
      env.types.clear();
      localIndex.clear();
      mutableLocals.clear();
      for (const [k, v] of from.types) env.types.set(k, v);
      for (const [k, v] of from.localIndex) localIndex.set(k, v);
      for (const [k, v] of from.mutable) mutableLocals.set(k, v);
      ctx.currentModule = from.module;
      ctx.aliases = from.aliases;
    };
    swap(scope);
    emitExpr(lambda, type);
    swap(saved);
  };

  const self = ctx.funcs.get(fn.name);
  const tail = tools.optimize && !self?.inline ? planTailRecursion(fn, self, returnType, ctx) : null;
  if (tail) {
    // The body runs inside a loop. A self call in return position sets the
    // parameters and jumps back; `x op self(...)` folds x into acc first.
    if (tail.op) {
      tail.acc = addLocal(`$acc${locals.length}`, returnType, true);
      body.push({ op: `${wasmKind(returnType)}.const`, value: isWide(returnType) ? BigInt(ACC_IDENTITY[tail.op]) : ACC_IDENTITY[tail.op] });
      body.push({ op: "local.set", index: tail.acc });
    }
    tail.params = fn.params.map((p, i) => ({ index: i, type: resolve(p.type) }));
    body.push({ op: "loop" });
    pushLabel({ labelStack }, "tail");
    tail.labelIdx = labelStack.length - 1;
    fnState.tail = tail;
  }

  const terminates = checkBlock(fn.body, returnType, fn.params.map((p) => p.name), true);
  if (tail) {
    popLabel({ labelStack });
    body.push({ op: "end" });
  }

  // Wasm does not treat nested `return` as covering the function; keep the
  // type checker happy when every branch already returned.
  if (returnType.kind !== "void") {
    if (!terminates) err(`function '${fn.shortName || fn.name}' can exit without returning ${typeName(returnType)}`, fn.span);
    body.push({ op: "unreachable" });
  } else if (!terminates) {
    for (const index of fnState.mutResults) body.push({ op: "local.get", index });
  }

  return {
    name: fn.name,
    params: fn.params.map((p) => resolve(p.type)),
    returnType,
    extraResults: fnState.mutResults.map((i) => locals[i].type),
    locals: locals.slice(fn.params.length),
    allLocals: locals,
    body,
    ...(fn.sigKey ? { sigKey: fn.sigKey } : {}),
  };
}

function emitExpression(expr, env, ctx, tools, state, expected = null) {
  const { body } = state;
  const hoistedIndex = state.hoisted.get(expr);
  if (hoistedIndex !== undefined) {
    body.push({ op: "local.get", index: hoistedIndex });
    return;
  }
  const t = typeOfExpr(expr, env, ctx, tools, expected);

  switch (expr.kind) {
    case "IntLit":
      body.push({ op: `${wasmKind(t)}.const`, value: integerLiteral(expr, t) });
      break;
    case "FloatLit":
      body.push({ op: "f64.const", value: expr.value });
      break;
    case "BoolLit":
      body.push({ op: "i32.const", value: expr.value ? 1 : 0 });
      break;
    case "NullLit": {
      const n = expected && isNullable(expected) ? expected : t;
      emitNull(n, tools, body);
      break;
    }
    case "Ident": {
      const hit = lookupName(expr.name, env, ctx);
      if (hit?.kind === "const") {
        emitConstValue(hit.c, tools, body);
        break;
      }
      if (hit?.kind === "func") {
        emitFunctionValue(expr.fnInstance ?? hit.fn, t, tools, state);
        break;
      }
      const inlined = state.localIndex.has(expr.name) && state.fnState?.inlineLambdas?.get(state.localIndex.get(expr.name));
      if (inlined) {
        state.fnState.materializeLambda(inlined);
        break;
      }
      if (state.fnState?.boxedLocals?.has(state.localIndex.get(expr.name))) {
        body.push({ op: "local.get", index: state.localIndex.get(expr.name) });
        body.push({ op: "struct.get", typeIdx: tools.ensureBoxHeap(t), fieldIdx: 0 });
        break;
      }
      if (hit?.kind === "var") {
        body.push({ op: "global.get", gid: hit.v.gid });
        break;
      }
      if (t.kind === "tuple") {
        // A tuple lives in one local per value.
        const base = state.localIndex.get(expr.name);
        t.elements.forEach((_, i) => body.push({ op: "local.get", index: base + i }));
        break;
      }
      {
        const idx = state.localIndex.get(expr.name);
        body.push({ op: "local.get", index: idx });
        const storage = state.locals[idx]?.type;
        const envT = env.types.get(expr.name);
        if (
          storage &&
          isNullable(storage) &&
          envT &&
          !isNullable(envT) &&
          refNeedsInit(envT)
        ) {
          body.push({ op: "ref.as_non_null" });
        }
      }
      break;
    }
    case "StringLit":
      emitString(expr, env, ctx, tools, state);
      break;
    case "ArrayNew": {
      const el = t.element;
      const typeIdx = tools.ensureArrayHeap(el);
      if (el.kind === "string") {
        // Text slots start as "" rather than null.
        body.push({ op: "string.const", value: tools.intern("") });
        emitExpression(expr.length, env, ctx, tools, state);
        body.push({ op: "array.new", typeIdx });
        break;
      }
      emitExpression(expr.length, env, ctx, tools, state);
      body.push({ op: "array.new_default", typeIdx });
      break;
    }
    case "Lambda":
      emitLambda(expr, t, env, ctx, tools, state);
      break;
    case "Try":
      emitTry(expr, env, ctx, tools, state);
      break;
    case "ArrayLit": {
      const el = t.element;
      const typeIdx = tools.ensureArrayHeap(el);
      for (const e of expr.elements) emitExpression(e, env, ctx, tools, state, el);
      body.push({ op: "array.new_fixed", typeIdx, arity: expr.elements.length });
      break;
    }
    case "StructNew": {
      const s = ctx.structs.get(t.name);
      const typeIdx = tools.ensureStructHeap(t.name);
      const labeled = expr.args.length && expr.args[0].kind === "LabeledArg";
      s.fields.forEach((f, i) => {
        const arg = labeled ? expr.args.find((a) => a.name === f.name)?.value : expr.args[i];
        if (arg) emitExpression(arg, env, ctx, tools, state, f.type);
        else inStructScope(s, ctx, (scopeEnv) => emitExpression(f.default, scopeEnv, ctx, tools, state, f.type));
      });
      body.push({ op: "struct.new", typeIdx });
      break;
    }
    case "GlobalRef": {
      const v = ctx.globalNS?.vars.get(expr.name);
      const c = ctx.globalNS?.consts.get(expr.name);
      if (c) emitConstValue(c, tools, body);
      else body.push({ op: "global.get", gid: v.gid });
      break;
    }
    case "Member": {
      const variant = variantRef(expr, env, ctx);
      if (variant) {
        emitVariant({ ...variant, args: [] }, env, ctx, tools, state);
        break;
      }
      if (expr.object.kind === "Ident") {
        const mod = moduleRecord(expr.object.name, env, ctx);
        if (mod) {
          const hit = visibleMember(mod, expr.name, ctx, expr.span);
          if (hit?.kind === "const") emitConstValue(hit.c, tools, body);
          else if (hit?.kind === "var") body.push({ op: "global.get", gid: hit.v.gid });
          else if (hit?.kind === "func") emitFunctionValue(hit.fn, t, tools, state);
          break;
        }
      }
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (objT.kind === "tuple") {
        const i = Number(expr.name);
        if (expr.object.kind === "Ident" && state.localIndex.has(expr.object.name)) {
          body.push({ op: "local.get", index: state.localIndex.get(expr.object.name) + i });
          break;
        }
        // Keep value i, drop the others.
        emitExpression(expr.object, env, ctx, tools, state);
        const keep = state.addLocal(`$tuple${state.locals.length}`, objT.elements[i], true);
        for (let j = objT.elements.length - 1; j >= 0; j--) body.push(j === i ? { op: "local.set", index: keep } : { op: "drop" });
        body.push({ op: "local.get", index: keep });
        break;
      }
      if (expr.name === "len" && objT.kind === "string") {
        emitExpression(expr.object, env, ctx, tools, state);
        body.push({ op: "call_import", importKey: "wasm:js-string.length" });
        break;
      }
      if (expr.name === "len" && objT.kind === "array") {
        emitExpression(expr.object, env, ctx, tools, state);
        body.push({ op: "array.len" });
        break;
      }
      if (expr.name === "len" && objT.kind === "memslice") {
        emitExpression(expr.object, env, ctx, tools, state);
        emitSliceLength(body);
        break;
      }
      const s = ctx.structs.get(objT.name);
      const fieldIdx = s.fields.findIndex((f) => f.name === expr.name);
      const typeIdx = tools.ensureStructHeap(objT.name);
      emitExpression(expr.object, env, ctx, tools, state);
      body.push({ op: "struct.get", typeIdx, fieldIdx });
      break;
    }
    case "Index": {
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (isLinearView(objT)) {
        emitMemViewLoad(objT, expr.object, expr.index, env, ctx, tools, state);
        break;
      }
      if (objT.kind === "string") {
        // The UTF-16 code unit; out of range traps.
        emitExpression(expr.object, env, ctx, tools, state);
        emitExpression(expr.index, env, ctx, tools, state);
        body.push({ op: "call_import", importKey: "wasm:js-string.charCodeAt" });
        break;
      }
      if (tools.optimize) {
        // A const table read at a known index is the literal itself.
        const table = constTableOf(expr.object, env, ctx);
        const i = table && constValue(expr.index, env, ctx, state);
        if (table && i !== null && i >= 0 && i < table.values.length) {
          body.push({ op: `${wasmKind(table.element)}.const`, value: table.values[i] });
          break;
        }
      }
      const typeIdx = tools.ensureArrayHeap(objT.element);
      emitExpression(expr.object, env, ctx, tools, state);
      emitExpression(expr.index, env, ctx, tools, state);
      body.push({ op: "array.get", typeIdx });
      break;
    }
    case "TupleLit":
      expr.elements.forEach((e, i) => emitExpression(e, env, ctx, tools, state, t.elements[i]));
      break;
    case "SliceRange":
      if (t.kind === "string") {
        for (const part of [expr.object, expr.start, expr.end]) emitExpression(part, env, ctx, tools, state);
        body.push(stdCall("slice"));
        break;
      }
      if (t.kind === "array") emitArraySlice(expr, t, env, ctx, tools, state);
      else emitSliceRange(expr, t, env, ctx, tools, state);
      break;
    case "Call": {
      const { constructorExpr, fn, receiver, variant, closure } = tools.calls.get(expr);
      if (closure) {
        const inlined = expr.callee.kind === "Ident" && state.fnState?.inlineLambdas?.get(state.localIndex.get(expr.callee.name));
        if (inlined) {
          state.fnState.expandLambda(inlined, expr);
          break;
        }
        // The closure is the first argument; its first field is the code.
        const { baseIdx, sigIdx } = tools.ensureClosureHeap(closure);
        const held = state.addLocal(`$fn${state.locals.length}`, asNullable(closure), true);
        emitExpression(expr.callee, env, ctx, tools, state, closure);
        body.push({ op: "local.tee", index: held }, { op: "ref.as_non_null" });
        expr.args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, closure.params[i]));
        body.push({ op: "local.get", index: held }, { op: "struct.get", typeIdx: baseIdx, fieldIdx: 0 });
        body.push({ op: "call_ref", typeIdx: sigIdx });
        break;
      }
      if (constructorExpr) {
        emitExpression(constructorExpr, env, ctx, tools, state);
        break;
      }
      if (variant) {
        emitVariant(variant, env, ctx, tools, state);
        break;
      }
      const { name } = fn;
      if (fn.builtin && name === "print") {
        emitPrint(expr.args[0], env, ctx, tools, state);
        break;
      }
      if (fn.builtin && name === "str") {
        emitStr(expr.args[0], env, ctx, tools, state);
        break;
      }
      if (fn.builtin && fn.memory) {
        emitMemoryBuiltin(name, expr, env, ctx, tools, state);
        break;
      }
      if (fn.typed) {
        expr.args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, fn.params[i].type));
        body.push(...fn.ops.map((ins) => ({ ...ins })));
        break;
      }
      if (fn.hash) {
        const t = typeOfExpr(expr.args[0], env, ctx, tools);
        emitExpression(expr.args[0], env, ctx, tools, state, t);
        if (t.kind === "string") body.push(stdCall("hash_string"));
        else if (t.kind === "f64") {
          // 0.0 and -0.0 are equal, so they must hash the same: adding 0.0 makes -0.0 into 0.0.
          body.push({ op: "f64.const", value: 0 }, { op: "f64.add" }, { op: "i64.reinterpret_f64" }, stdCall("hash_u64"));
        } else if (t.kind === "i64" || t.kind === "u64") body.push(stdCall("hash_u64"));
        else body.push(stdCall("hash_u32"));
        break;
      }
      if (fn.resize) {
        const at = typeOfExpr(expr.args[0], env, ctx, tools, expected);
        const typeIdx = tools.ensureArrayHeap(at.element);
        const src = state.addLocal(`$resize${state.locals.length}`, asNullable(at), true);
        emitExpression(expr.args[0], env, ctx, tools, state, at);
        body.push({ op: "local.set", index: src });
        const n = state.addLocal(`$resize${state.locals.length}`, tyI32(), true);
        emitExpression(expr.args[1], env, ctx, tools, state, tyI32());
        body.push({ op: "local.set", index: n });
        const dst = state.addLocal(`$resize${state.locals.length}`, asNullable(at), true);
        emitExpression(expr.args[2], env, ctx, tools, state, at.element);
        body.push({ op: "local.get", index: n }, { op: "array.new", typeIdx }, { op: "local.tee", index: dst });
        // array.copy dst 0 src 0 min(n, src.len)
        body.push({ op: "i32.const", value: 0 }, { op: "local.get", index: src }, { op: "i32.const", value: 0 });
        body.push({ op: "local.get", index: n }, { op: "local.get", index: src }, { op: "array.len" });
        body.push({ op: "local.get", index: n }, { op: "local.get", index: src }, { op: "array.len" }, { op: "i32.lt_s" });
        body.push({ op: "select" });
        body.push({ op: "array.copy", typeIdx });
        body.push({ op: "local.get", index: dst }, { op: "ref.as_non_null" });
        break;
      }
      if (fn.assertEq) {
        // assert_eq(actual, expected): on a mismatch, say both.
        const vt = assertEqType(expr, env, ctx, tools);
        const [actual, wanted] = expr.args.map((arg) => {
          const index = state.addLocal(`$assert${state.locals.length}`, vt, true);
          emitExpression(arg, env, ctx, tools, state, vt);
          body.push({ op: "local.set", index });
          return index;
        });
        body.push({ op: "local.get", index: actual }, { op: "local.get", index: wanted });
        if (vt.kind === "string") body.push({ op: "call_import", importKey: "wasm:js-string.equals" });
        else body.push({ op: `${vt.kind === "f64" ? "f64" : wasmKind(vt.kind === "bool" ? "i32" : vt)}.eq` });
        body.push({ op: "i32.eqz" }, { op: "if", result: null });
        const text = (value) => body.push({ op: "string.const", value: tools.intern(value) });
        const concat = () => body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
        text("expected ");
        body.push({ op: "local.get", index: wanted });
        emitStrOfTop(vt, ctx, tools, state);
        concat();
        text(", got ");
        concat();
        body.push({ op: "local.get", index: actual });
        emitStrOfTop(vt, ctx, tools, state);
        concat();
        body.push({ op: "call_import", importKey: "env.__indy_panic" }, { op: "unreachable" }, { op: "end" });
        break;
      }
      if (fn.assert) {
        emitExpression(expr.args[0], env, ctx, tools, state);
        body.push({ op: "i32.eqz" }, { op: "if", result: null });
        if (expr.args[1]) emitExpression(expr.args[1], env, ctx, tools, state, tyString());
        else {
          body.push({ op: "string.const", value: tools.intern("assertion failed") });
        }
        body.push({ op: "call_import", importKey: "env.__indy_panic" }, { op: "unreachable" }, { op: "end" });
        break;
      }
      if (fn.simd) {
        emitSimdCall(fn.simd, expr.args, env, ctx, tools, state);
        break;
      }
      if (fn.intOp) {
        const { width } = intOpTypes(expr, fn, env, ctx, tools, expected);
        for (const arg of expr.args) emitExpression(arg, env, ctx, tools, state, width);
        emitIntOp(fn.intOp.op, width, state);
        break;
      }
      if (fn.select) {
        const { width } = intOpTypes(expr, fn, env, ctx, tools, expected);
        emitExpression(expr.args[1], env, ctx, tools, state, width);
        emitExpression(expr.args[2], env, ctx, tools, state, width);
        emitExpression(expr.args[0], env, ctx, tools, state);
        body.push({ op: "select", type: width });
        break;
      }
      if (fn.convert) {
        const parser = parseCall(expr, fn, env, ctx, tools);
        if (parser) {
          emitExpression(expr.args[0], env, ctx, tools, state);
          if (expr.args[1]) emitExpression(expr.args[1], env, ctx, tools, state, fn.convert);
          body.push(stdCall(parser));
          break;
        }
        const from = convertSource(expr, fn, env, ctx, tools);
        emitExpression(expr.args[0], env, ctx, tools, state, from);
        const op = conversionOp(from.kind, fn.convert.kind);
        if (op && op !== "nop") body.push({ op });
        break;
      }
      if (fn.intrinsic) {
        for (let i = 0; i < expr.args.length; i++) {
          emitExpression(expr.args[i], env, ctx, tools, state, fn.params[i].type);
        }
        if (fn.op !== "nop") body.push({ op: fn.op });
        break;
      }
      for (const arg of expr.args) {
        if (arg.kind === "MutArg" && arg.target.kind === "Ident" && state.fnState?.boxedLocals?.has(state.localIndex.get(arg.target.name))) {
          err(`'${arg.target.name}' is used by a lambda, so it cannot be passed as mut; copy it into another local first`, arg.span);
        }
      }
      if (expandsAtCall(fn, state, tools)) {
        state.fnState.expandInline(fn, expr, receiver);
        break;
      }
      if (fusePipeline(fn, expr, receiver, env, ctx, tools, state)) break;
      const lambdaParams = inlinableLambdas(fn, expr, receiver, state, tools);
      if (lambdaParams) {
        state.fnState.expandInline(fn, expr, receiver, lambdaParams);
        break;
      }
      const offset = receiver ? 1 : 0;
      if (receiver) emitExpression(receiver, env, ctx, tools, state, fn.params[0].type);
      // A mut argument goes in as a value and comes back as an extra result.
      const copyBack = [];
      for (let i = 0; i < expr.args.length; i++) {
        const param = fn.params[i + offset];
        if (param.mutable) {
          const index = mutArgLocal(expr.args[i], fn, copyBack, state);
          body.push({ op: "local.get", index });
          copyBack.push(index);
          continue;
        }
        emitExpression(expr.args[i], env, ctx, tools, state, param.type);
      }
      if (fn.extern && fn.crossesFn) {
        body.push({ op: "call", func: tools.boundary.adapter(fn, "extern") });
      } else if (fn.extern) {
        body.push({
          op: "call_import",
          importKey: `${fn.importModule}.${name}`,
        });
      } else {
        const target = fn.arena ?? name;
        body.push({ op: "call", func: target, index: tools.funcIndex.get(target) });
      }
      for (const index of copyBack.reverse()) body.push({ op: "local.set", index });
      break;
    }
    case "Unary": {
      const innerExpected = (expr.op === "-" || expr.op === "~") && isInt(t) ? t : null;
      if (expr.op === "-" && isInt(t)) {
        const op = `${wasmKind(t)}.const`;
        if (expr.expr.kind === "IntLit") {
          body.push({ op, value: integerLiteral(expr.expr, t, -1n) });
        } else {
          body.push({ op, value: isWide(t) ? 0n : 0 });
          emitExpression(expr.expr, env, ctx, tools, state, innerExpected);
          body.push({ op: `${wasmKind(t)}.sub` });
        }
        break;
      }
      emitExpression(expr.expr, env, ctx, tools, state, innerExpected);
      if (expr.op === "not") {
        body.push({ op: "i32.eqz" });
      } else if (expr.op === "-") {
        body.push({ op: "f64.neg" });
      } else if (expr.op === "~") {
        if (isWide(t)) body.push({ op: "i64.const", value: -1n });
        else body.push({ op: "i32.const", value: -1 });
        body.push({ op: isWide(t) ? "i64.xor" : "i32.xor" });
      }
      break;
    }
    case "Binary": {
      if (expr.op === "??") {
        emitNullCoalesce(expr, env, ctx, tools, state, t);
        break;
      }
      if ((expr.op === "==" || expr.op === "!=") && (expr.left.kind === "NullLit" || expr.right.kind === "NullLit")) {
        const other = expr.left.kind === "NullLit" ? expr.right : expr.left;
        emitExpression(other, env, ctx, tools, state);
        body.push({ op: "ref.is_null" });
        if (expr.op === "!=") body.push({ op: "i32.eqz" });
        break;
      }
      if (expr.op === "and" || expr.op === "or") {
        emitExpression(expr.left, env, ctx, tools, state);
        if (expr.op === "or") body.push({ op: "i32.eqz" });
        body.push({ op: "if", result: "i32" });
        emitExpression(expr.right, env, ctx, tools, state);
        body.push({ op: "i32.eqz" }, { op: "i32.eqz" }, { op: "else" });
        body.push({ op: "i32.const", value: expr.op === "or" ? 1 : 0 }, { op: "end" });
        break;
      }
      if (expr.op === "+" && t.kind === "string") {
        emitStr(expr.left, env, ctx, tools, state);
        emitStr(expr.right, env, ctx, tools, state);
        body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
        break;
      }
      const { left: lt, right: rt } = binaryTypes(expr, env, ctx, tools, expected);
      if (tools.optimize && isInt(lt) && emitIdiom(expr, lt, env, ctx, tools, state)) break;
      const hinted = (x) => (isInt(x) || x.kind === "struct" ? x : null);
      emitExpression(expr.left, env, ctx, tools, state, hinted(lt));
      emitExpression(expr.right, env, ctx, tools, state, hinted(rt));
      if (t.kind === "f32x4") {
        body.push({ op: `f32x4.${SIMD_ARITHMETIC.get(expr.op)}` });
        break;
      }
      if (lt.kind === "string" && rt.kind === "string" && expr.op !== "==" && expr.op !== "!=") {
        // compare gives -1, 0, or 1 in UTF-16 code unit order.
        body.push({ op: "call_import", importKey: "wasm:js-string.compare" }, { op: "i32.const", value: 0 });
        body.push({ op: numberOp(expr.op, tyI32()) });
        break;
      }
      if (lt.kind === "struct" && ctx.structs.get(lt.name)?.enum) {
        // Enums with values are equal when they are the same variant with equal values.
        emitValueEq(lt, ctx, tools, state);
        if (expr.op === "!=") body.push({ op: "i32.eqz" });
        break;
      }
      if (isRefType(lt)) {
        const kind = unwrapNullable(lt).kind;
        if (kind === "struct" || kind === "array" || kind === "func") body.push({ op: "ref.eq" });
        else body.push({ op: "call_import", importKey: "env.__indy_ref_eq" });
        if (expr.op === "!=") body.push({ op: "i32.eqz" });
        break;
      }
      body.push({ op: numberOp(expr.op, lt) });
      break;
    }
    case "IfExpr": {
      const result = t.kind === "void" ? null : t;
      if (result && tools.optimize && isCheap(expr.then) && isCheap(expr.else) && (isNumeric(t) || t.kind === "bool")) {
        // Both sides are cheap and cannot trap: compute both, pick one.
        emitExpression(expr.then, env, ctx, tools, state, t);
        emitExpression(expr.else, env, ctx, tools, state, t);
        emitExpression(expr.cond, env, ctx, tools, state);
        body.push({ op: "select", type: t });
        break;
      }
      emitExpression(expr.cond, env, ctx, tools, state);
      body.push({ op: "if", result });
      pushLabel(state, "if");
      emitExpression(expr.then, env, ctx, tools, state, result);
      if (expr.else) {
        body.push({ op: "else" });
        emitExpression(expr.else, env, ctx, tools, state, result);
      }
      body.push({ op: "end" });
      popLabel(state);
      break;
    }
    case "MatchExpr": {
      const subject = expr.subjectType;
      const result = t.kind === "void" ? null : t;
      const tmp = state.addLocal(`$match${state.locals.length}`, subject, true);
      emitExpression(expr.subject, env, ctx, tools, state);
      body.push({ op: "local.set", index: tmp });
      let opened = 0;
      let closed = false;
      for (const arm of expr.arms) {
        const value = () => withArm(arm, tmp, subject, env, ctx, tools, state, (e) => {
          emitExpression(arm.value, e, ctx, tools, state, result);
        });
        if (!arm.guard && arm.patterns.some(isCatchAll)) {
          value();
          closed = true;
          break;
        }
        emitArmTest(arm, tmp, subject, env, ctx, tools, state);
        body.push({ op: "if", result });
        pushLabel(state, "if");
        opened++;
        value();
        body.push({ op: "else" });
      }
      if (!closed && result) body.push({ op: "unreachable" });
      for (let i = 0; i < opened; i++) {
        body.push({ op: "end" });
        popLabel(state);
      }
      break;
    }
    default:
      err(`cannot emit ${expr.kind}`, expr.span);
  }
  return t;
}

/** Literals, names, and arithmetic that cannot trap: safe to compute even when not chosen. */
function isCheap(expr, depth = 0) {
  if (!expr || depth > 4) return false;
  switch (expr.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "Ident":
      return true;
    case "Unary":
      return isCheap(expr.expr, depth + 1);
    case "Binary":
      return !["/", "%", "??", "and", "or"].includes(expr.op) && isCheap(expr.left, depth + 1) && isCheap(expr.right, depth + 1);
    default:
      return false;
  }
}

/** Pushes an i32: 1 when one of the arm's patterns matches the subject in local tmp and its guard holds. */
function emitArmTest(arm, tmp, subject, env, ctx, tools, state) {
  const { body } = state;
  arm.patterns.forEach((p, i) => {
    emitPatternTest(p, tmp, subject, ctx, tools, state);
    if (i) body.push({ op: "i32.or" });
  });
  if (arm.guard) {
    body.push({ op: "if", result: "i32" });
    pushLabel(state, "if");
    withArm(arm, tmp, subject, env, ctx, tools, state, (e) => emitExpression(arm.guard, e, ctx, tools, state));
    body.push({ op: "else" }, { op: "i32.const", value: 0 }, { op: "end" });
    popLabel(state);
  }
}

function emitPatternTest(p, tmp, subject, ctx, tools, state) {
  const { body } = state;
  const kind = wasmKind(subject);
  const literal = (v) => ({ op: `${kind}.const`, value: isWide(subject) ? BigInt.asIntN(64, v) : Number(BigInt.asIntN(32, v)) });
  switch (p.kind) {
    case "wildcard":
    case "bind":
      body.push({ op: "i32.const", value: 1 });
      return;
    case "int":
      body.push({ op: "local.get", index: tmp }, literal(p.raw ?? BigInt(p.value)), { op: `${kind}.eq` });
      return;
    case "range": {
      // lo <= x < hi as one unsigned comparison: (x - lo) < (hi - lo).
      const width = p.hi - p.lo + (p.inclusive ? 1n : 0n);
      if (width <= 0n) {
        body.push({ op: "i32.const", value: 0 });
        return;
      }
      body.push({ op: "local.get", index: tmp }, literal(p.lo), { op: `${kind}.sub` });
      body.push(literal(width), { op: `${kind}.lt_u` });
      return;
    }
    case "bool":
      body.push({ op: "local.get", index: tmp });
      if (!p.value) body.push({ op: "i32.eqz" });
      return;
    case "string":
      body.push({ op: "local.get", index: tmp }, { op: "string.const", value: tools.intern(p.value) });
      body.push({ op: "call_import", importKey: "wasm:js-string.equals" });
      return;
    case "variant": {
      const def = ctx.structs.get(subject.name);
      emitEnumTag(tmp, def, enumHeap(def, tools), body);
      body.push({ op: "i32.const", value: p.variant.tag }, { op: "i32.eq" });
      // Some(Circle(r)): each nested pattern is tried only once the ones before it matched.
      p.subLocals = {};
      for (const [i, sub] of Object.entries(p.sub ?? {})) {
        const field = p.variant.fields[i];
        // Nullable: Wasm cannot see that the if below always sets it.
        const local = state.addLocal(`$sub${state.locals.length}`, refNeedsInit(field.type) ? asNullable(field.type) : field.type, true);
        p.subLocals[i] = local;
        body.push({ op: "if", result: "i32" });
        loadVariantField(tmp, def, field, tools, body);
        body.push({ op: "local.set", index: local });
        emitPatternTest(sub, local, field.type, ctx, tools, state);
        body.push({ op: "else" }, { op: "i32.const", value: 0 }, { op: "end" });
      }
      return;
    }
    default:
      err("unknown pattern", null);
  }
}

/** Pushes the value of a variant's field, read from the enum value in local tmp. */
function loadVariantField(tmp, def, field, tools, body) {
  const typeIdx = enumHeap(def, tools);
  body.push({ op: "local.get", index: tmp });
  if (typeIdx === null) return body.push({ op: "ref.as_non_null" });
  body.push({ op: "struct.get", typeIdx, fieldIdx: field.slot });
  if (refNeedsInit(field.type)) body.push({ op: "ref.as_non_null" });
}

/**
 * Binds the names of a variant pattern that matched the value in local tmp,
 * nested patterns' names too; each name and what it hid go on restores.
 */
function bindVariantPattern(p, tmp, subject, env, ctx, tools, state, restores) {
  const def = ctx.structs.get(subject.name);
  const bind = (name, type, load) => {
    restores.push([name, saveBinding(env, state.localIndex, state.mutableLocals, name)]);
    const idx = state.addLocal(name, type, false);
    load();
    state.body.push({ op: "local.set", index: idx });
    env.types.set(name, type);
  };
  (p.bindings ?? []).forEach((name, i) => {
    if (name === "_") return;
    const field = p.variant.fields[i];
    bind(name, field.type, () => loadVariantField(tmp, def, field, tools, state.body));
  });
  // A nested pattern's value was put in a local of its own by the test.
  for (const [i, sub] of Object.entries(p.sub ?? {})) {
    const field = p.variant.fields[i];
    const local = p.subLocals[i];
    if (sub.kind === "bind") {
      bind(sub.name, field.type, () => {
        state.body.push({ op: "local.get", index: local });
        if (refNeedsInit(field.type)) state.body.push({ op: "ref.as_non_null" });
      });
    }
    if (sub.kind === "variant" && (sub.bindings?.length || sub.sub)) bindVariantPattern(sub, local, field.type, env, ctx, tools, state, restores);
  }
}

/** Runs f inside the scope of an arm: with the enum fields it binds, if any. */
function withArm(arm, tmp, subject, env, ctx, tools, state, f) {
  const p = arm.patterns.length === 1 ? arm.patterns[0] : null;
  if (p?.kind === "bind") {
    const saved = saveBinding(env, state.localIndex, state.mutableLocals, p.name);
    const idx = state.addLocal(p.name, subject, false);
    state.body.push({ op: "local.get", index: tmp }, { op: "local.set", index: idx });
    env.types.set(p.name, subject);
    try {
      return f(env);
    } finally {
      restoreBinding(env, state.localIndex, state.mutableLocals, p.name, saved);
    }
  }
  if (p?.kind === "variant" && (p.bindings?.length || p.sub)) {
    const restores = [];
    bindVariantPattern(p, tmp, subject, env, ctx, tools, state, restores);
    try {
      return f(env);
    } finally {
      for (const [name, saved] of restores.reverse()) restoreBinding(env, state.localIndex, state.mutableLocals, name, saved);
    }
  }
  return f(env);
}

const NUMBER_OPS = {
  "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "rem",
  "&": "and", "|": "or", "^": "xor", "<<": "shl", ">>": "shr", ">>>": "shr_u",
  "==": "eq", "!=": "ne", "<": "lt", ">": "gt", "<=": "le", ">=": "ge",
};
const SIGNED_OPS = new Set(["div", "rem", "shr", "lt", "gt", "le", "ge"]);

/**
 * The Wasm instruction for a binary operator on numbers of type t. Division,
 * remainder, right shift, and ordering compare the bits as signed for i32
 * and i64, and as unsigned for u32 and u64.
 */
function numberOp(op, t) {
  const name = NUMBER_OPS[op];
  if (!name) throw new Error(`no number operator ${op}`);
  if (t.kind === "f64") return `f64.${name}`;
  const suffix = SIGNED_OPS.has(name) ? (isUnsigned(t) ? "_u" : "_s") : "";
  return `${wasmKind(t)}.${name}${suffix}`;
}

/**
 * The type a conversion reads its argument as. An integer literal is read
 * at the target width (or as i64 for f64), so `u64(0x1_0000_0000)` keeps
 * every bit.
 */
export function convertSource(expr, fn, env, ctx, tools) {
  const arg = expr.args[0];
  const literal = arg.kind === "IntLit" || (arg.kind === "Unary" && arg.op === "-" && arg.expr.kind === "IntLit");
  const hint = literal ? (isInt(fn.convert) ? fn.convert : tyI64()) : null;
  return typeOfExpr(arg, env, ctx, tools, hint);
}

function emitIntOp(op, width, state) {
  const { body } = state;
  const kind = wasmKind(width);
  if (width.kind === "f64") {
    body.push({ op: `f64.${op}` });
    return;
  }
  if (op === "bswap") {
    // Wasm has no byte swap. Swap byte pairs with masks and rotates.
    const x = state.addLocal(`$bswap${state.locals.length}`, { kind }, true);
    if (kind === "i32") {
      body.push({ op: "local.tee", index: x }, { op: "i32.const", value: 0xff00ff00 | 0 }, { op: "i32.and" });
      body.push({ op: "i32.const", value: 8 }, { op: "i32.rotl" });
      body.push({ op: "local.get", index: x }, { op: "i32.const", value: 0x00ff00ff }, { op: "i32.and" });
      body.push({ op: "i32.const", value: 8 }, { op: "i32.rotr" }, { op: "i32.or" });
      return;
    }
    const swap = (mask, shift) => {
      body.push({ op: "local.set", index: x });
      body.push({ op: "local.get", index: x }, { op: "i64.const", value: shift }, { op: "i64.shr_u" });
      body.push({ op: "i64.const", value: mask }, { op: "i64.and" });
      body.push({ op: "local.get", index: x }, { op: "i64.const", value: mask }, { op: "i64.and" });
      body.push({ op: "i64.const", value: shift }, { op: "i64.shl" }, { op: "i64.or" });
    };
    swap(0x00ff00ff00ff00ffn, 8n);
    swap(0x0000ffff0000ffffn, 16n);
    body.push({ op: "i64.const", value: 32n }, { op: "i64.rotl" });
    return;
  }
  const sign = isUnsigned(width) ? "u" : "s";
  if (op === "min" || op === "max") {
    // Keep both operands, then pick one with a comparison.
    const a = state.addLocal(`$minmax_a${state.locals.length}`, { kind }, true);
    const b = state.addLocal(`$minmax_b${state.locals.length}`, { kind }, true);
    body.push({ op: "local.set", index: b }, { op: "local.set", index: a });
    body.push({ op: "local.get", index: a }, { op: "local.get", index: b });
    body.push({ op: "local.get", index: a }, { op: "local.get", index: b });
    body.push({ op: `${kind}.${op === "min" ? "lt" : "gt"}_${sign}` });
    body.push({ op: "select", type: { kind } });
    return;
  }
  if (op === "abs") {
    if (sign === "u") return;
    const x = state.addLocal(`$abs${state.locals.length}`, { kind }, true);
    const zero = { op: `${kind}.const`, value: kind === "i64" ? 0n : 0 };
    body.push({ op: "local.set", index: x });
    body.push(zero, { op: "local.get", index: x }, { op: `${kind}.sub` });
    body.push({ op: "local.get", index: x });
    body.push({ op: "local.get", index: x }, { ...zero }, { op: `${kind}.lt_s` });
    body.push({ op: "select", type: { kind } });
    return;
  }
  body.push({ op: `${kind}.${op}` });
}

function emitConstValue(c, tools, body) {
  const init = c.init;
  if (c.tableGid) {
    body.push({ op: "global.get", gid: c.tableGid });
    return;
  }
  if (init.kind === "IntLit") {
    body.push({ op: `${wasmKind(c.type)}.const`, value: integerLiteral(init, c.type) });
  } else if (init.kind === "FloatLit") body.push({ op: "f64.const", value: init.value });
  else if (init.kind === "BoolLit") body.push({ op: "i32.const", value: init.value ? 1 : 0 });
  else if (init.kind === "StringLit") {
    const text = init.parts.map((p) => p.value).join("");
    body.push({ op: "string.const", value: tools.intern(text) });
  } else if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "IntLit") {
    body.push({ op: `${wasmKind(c.type)}.const`, value: integerLiteral(init.expr, c.type, -1n) });
  } else if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "FloatLit") {
    body.push({ op: "f64.const", value: -init.expr.value });
  } else err("bad const", c.span);
}

function emitNull(nullableType, tools, body) {
  const inner = unwrapNullable(reprType(nullableType));
  if (inner.kind === "struct") {
    body.push({ op: "ref.null", heap: "struct", typeIdx: tools.ensureStructHeap(inner.name) });
  } else if (inner.kind === "array") {
    body.push({ op: "ref.null", heap: "array", typeIdx: tools.ensureArrayHeap(inner.element) });
  } else if (inner.kind === "func") {
    body.push({ op: "ref.null", heap: "struct", typeIdx: tools.ensureClosureHeap(inner).baseIdx });
  } else {
    body.push({ op: "ref.null", heap: "extern" });
  }
}

function emitNullCoalesce(expr, env, ctx, tools, state, resultT) {
  const { body } = state;
  const leftT = typeOfExpr(expr.left, env, ctx, tools, asNullable(resultT));
  const nullT = isNullable(leftT) ? leftT : asNullable(leftT);
  // Non-nullable ref locals are non-defaultable; keep temps nullable.
  const tmp = state.addLocal(`$qq${state.locals.length}`, nullT, true);
  const outT =
    refNeedsInit(resultT) ? asNullable(resultT) : resultT;
  const out = state.addLocal(`$qqo${state.locals.length}`, outT, true);
  emitExpression(expr.left, env, ctx, tools, state, nullT);
  body.push({ op: "local.set", index: tmp });
  body.push({ op: "local.get", index: tmp });
  body.push({ op: "ref.is_null" });
  body.push({ op: "if", result: null });
  emitExpression(expr.right, env, ctx, tools, state, nullT);
  body.push({ op: "local.set", index: out });
  body.push({ op: "else" });
  body.push({ op: "local.get", index: tmp });
  body.push({ op: "local.set", index: out });
  body.push({ op: "end" });
  body.push({ op: "local.get", index: out });
  if (refNeedsInit(resultT)) {
    body.push({ op: "ref.as_non_null" });
  }
}

function emitSliceLength(body) {
  body.push({ op: "i64.const", value: 32n }, { op: "i64.shr_s" }, { op: "i32.wrap_i64" });
}

/** xs[a..b] on an array: a new array with a copy of those values. */
function emitArraySlice(expr, type, env, ctx, tools, state) {
  const { addLocal, body, locals } = state;
  const typeIdx = tools.ensureArrayHeap(type.element);
  const src = addLocal(`$arrSlice${locals.length}`, asNullable(type));
  const start = addLocal(`$arrStart${locals.length}`, tyI32());
  const end = addLocal(`$arrEnd${locals.length}`, tyI32());
  emitExpression(expr.object, env, ctx, tools, state, type);
  body.push({ op: "local.set", index: src });
  emitExpression(expr.start, env, ctx, tools, state, tyI32());
  body.push({ op: "local.set", index: start });
  if (expr.end) emitExpression(expr.end, env, ctx, tools, state, tyI32());
  else body.push({ op: "local.get", index: src }, { op: "array.len" });
  body.push({ op: "local.set", index: end });
  // 0 <= start <= end <= len, or stop with a message.
  body.push({ op: "local.get", index: start }, { op: "local.get", index: end }, { op: "i32.gt_u" });
  body.push({ op: "local.get", index: end }, { op: "local.get", index: src }, { op: "array.len" }, { op: "i32.gt_u" }, { op: "i32.or" });
  body.push({ op: "if", result: null });
  const text = (value) => body.push({ op: "string.const", value: tools.intern(value) });
  const concat = () => body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
  const num = (index) => {
    body.push({ op: "local.get", index });
    emitStrOfTop(tyI32(), ctx, tools, state);
    concat();
  };
  text("array slice ");
  num(start);
  text("..");
  concat();
  num(end);
  text(" is outside 0..");
  concat();
  body.push({ op: "local.get", index: src }, { op: "array.len" });
  emitStrOfTop(tyI32(), ctx, tools, state);
  concat();
  body.push({ op: "call_import", importKey: "env.__indy_panic" }, { op: "unreachable" }, { op: "end" });
  // An empty slice needs no value to fill with; any other starts as copies of the first.
  body.push({ op: "local.get", index: start }, { op: "local.get", index: end }, { op: "i32.eq" });
  body.push({ op: "if", result: type });
  body.push({ op: "array.new_fixed", typeIdx, arity: 0 });
  body.push({ op: "else" });
  const dst = addLocal(`$arrDst${locals.length}`, asNullable(type));
  body.push({ op: "local.get", index: src }, { op: "local.get", index: start }, { op: "array.get", typeIdx });
  body.push({ op: "local.get", index: end }, { op: "local.get", index: start }, { op: "i32.sub" }, { op: "array.new", typeIdx }, { op: "local.tee", index: dst });
  body.push({ op: "i32.const", value: 0 }, { op: "local.get", index: src }, { op: "local.get", index: start });
  body.push({ op: "local.get", index: end }, { op: "local.get", index: start }, { op: "i32.sub" }, { op: "array.copy", typeIdx, srcTypeIdx: typeIdx });
  body.push({ op: "local.get", index: dst }, { op: "ref.as_non_null" }, { op: "end" });
}

function emitSliceRange(expr, type, env, ctx, tools, state) {
  const { addLocal, body, locals } = state;
  const slice = addLocal(`$rangeSlice${locals.length}`, type);
  const start = addLocal(`$rangeStart${locals.length}`, tyI32());
  const end = addLocal(`$rangeEnd${locals.length}`, tyI32());
  for (const [value, index] of [[expr.object, slice], [expr.start, start], [expr.end, end]]) {
    emitExpression(value, env, ctx, tools, state);
    body.push({ op: "local.set", index });
  }
  body.push({ op: "local.get", index: start }, { op: "local.get", index: end }, { op: "i32.gt_u" });
  body.push({ op: "local.get", index: end }, { op: "local.get", index: slice });
  emitSliceLength(body);
  body.push({ op: "i32.gt_u" }, { op: "i32.or" }, { op: "if" }, { op: "unreachable" }, { op: "end" });

  // An empty range has no address, including at the end of a 4 GiB memory.
  body.push({ op: "local.get", index: start }, { op: "local.get", index: end }, { op: "i32.eq" });
  body.push({ op: "if", result: "i64" }, { op: "i64.const", value: 0n }, { op: "else" });
  body.push({ op: "local.get", index: end }, { op: "local.get", index: start }, { op: "i32.sub" });
  body.push({ op: "i64.extend_i32_u" }, { op: "i64.const", value: 32n }, { op: "i64.shl" });
  body.push({ op: "local.get", index: slice }, { op: "i32.wrap_i64" }, { op: "local.get", index: start });
  body.push({ op: "i32.const", value: memViewStride(type) }, { op: "i32.mul" }, { op: "i32.add" });
  body.push({ op: "i64.extend_i32_u" }, { op: "i64.or" }, { op: "end" });
}

function nonNegativeLiteral(expr) {
  if (expr?.kind !== "IntLit") return null;
  const value = integerLiteral(expr, tyI32());
  return value >= 0 ? value : null;
}

function provenSliceAccess(slice, index, state, width) {
  if (slice.kind !== "Ident") return null;
  const hasOffset = index.kind === "Binary" && index.op === "+";
  const offset = hasOffset ? nonNegativeLiteral(index.right) : 0;
  const base = hasOffset ? index.left : index;
  const hasStride = base.kind === "Binary" && base.op === "*";
  const stride = hasStride ? nonNegativeLiteral(base.right) : 1;
  const counter = hasStride ? base.left : base;
  if (counter.kind !== "Ident" || offset === null || stride === null) return null;
  const sliceLocal = state.localIndex.get(slice.name);
  const indexLocal = state.localIndex.get(counter.name);
  const proven = state.loops.some(({ sliceRange }) => sliceRange &&
    sliceRange.sliceLocal === sliceLocal && sliceRange.indexLocal === indexLocal &&
    sliceRange.stride === stride && offset + width - 1 <= sliceRange.maxOffset);
  return proven ? { counter, stride, offset } : null;
}

/** The i32 value of an expression the compiler can evaluate, or null. */
function constValue(expr, env, ctx, state) {
  switch (expr?.kind) {
    case "IntLit":
      return integerLiteral(expr, tyI32());
    case "Unary": {
      const v = constValue(expr.expr, env, ctx, state);
      if (v === null) return null;
      if (expr.op === "-") return -v | 0;
      if (expr.op === "~") return ~v;
      return null;
    }
    case "Ident":
    case "Member":
    case "GlobalRef": {
      let hit = null;
      if (expr.kind === "Ident") hit = lookupName(expr.name, env, ctx);
      else if (expr.kind === "GlobalRef") {
        const c = ctx.globalNS?.consts.get(expr.name);
        if (c) hit = { kind: "const", c };
      } else if (expr.object.kind === "Ident") {
        const mod = moduleRecord(expr.object.name, env, ctx);
        if (mod && mod.consts.has(expr.name)) hit = { kind: "const", c: mod.consts.get(expr.name) };
      }
      if (hit?.kind === "local") {
        return state.fnState?.constLocals.get(state.localIndex.get(expr.name)) ?? null;
      }
      if (hit?.kind !== "const" || hit.c.type.kind !== "i32") return null;
      const init = hit.c.init;
      if (init.kind === "IntLit") return integerLiteral(init, tyI32());
      if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "IntLit") return integerLiteral(init.expr, tyI32(), -1n);
      return null;
    }
    case "Binary": {
      const a = constValue(expr.left, env, ctx, state);
      const b = a === null ? null : constValue(expr.right, env, ctx, state);
      if (b === null) return null;
      switch (expr.op) {
        case "+": return (a + b) | 0;
        case "-": return (a - b) | 0;
        case "*": return Math.imul(a, b);
        case "<<": return a << b;
        case ">>": return a >> b;
        case ">>>": return (a >>> b) | 0;
        case "&": return a & b;
        case "|": return a | b;
        case "^": return a ^ b;
        default: return null;
      }
    }
    case "Index": {
      const table = constTableOf(expr.object, env, ctx);
      if (table?.element.kind !== "i32") return null;
      const i = constValue(expr.index, env, ctx, state);
      return i !== null && i >= 0 && i < table.values.length ? table.values[i] : null;
    }
    case "Call": {
      if (expr.callee.kind !== "Ident" || expr.args.length !== 1) return null;
      const hit = lookupName(expr.callee.name, env, ctx);
      if (hit?.kind !== "func" || !hit.fn.memory || !hit.fn.name.startsWith("view_")) return null;
      return constValue(expr.args[0], env, ctx, state);
    }
    default:
      return null;
  }
}

/**
 * Rewrites for integer expressions that the operators spell out the long
 * way, applied in optimized builds:
 *
 * - `(x << k) | (x >> (32 - k))` and its variants become one rotate.
 * - `/` and `%` by a positive constant, when the left side can never be
 *   negative, become a shift, a mask, or unsigned division.
 */
function emitIdiom(expr, t, env, ctx, tools, state) {
  const rotate = rotateIdiom(expr, t, env, ctx, tools, state);
  if (rotate) {
    emitExpression(rotate.value, env, ctx, tools, state, t);
    if (rotate.amount === null) {
      body(state).push({ op: `${wasmKind(t)}.const`, value: isWide(t) ? BigInt(rotate.constant) : rotate.constant });
    } else {
      emitExpression(rotate.amount, env, ctx, tools, state, t);
    }
    body(state).push({ op: `${wasmKind(t)}.${rotate.op}` });
    return true;
  }
  if ((expr.op === "/" || expr.op === "%") && !isUnsigned(t)) {
    const d = intConstant(expr.right, t, env, ctx, state);
    if (d === null || d <= 0 || !nonNegative(expr.left, env, ctx, tools, state)) return false;
    emitExpression(expr.left, env, ctx, tools, state, t);
    const kind = wasmKind(t);
    const literal = (v) => ({ op: `${kind}.const`, value: isWide(t) ? BigInt(v) : v });
    if (Number.isInteger(Math.log2(d))) {
      if (expr.op === "/") body(state).push(literal(Math.log2(d)), { op: `${kind}.shr_u` });
      else body(state).push(literal(d - 1), { op: `${kind}.and` });
    } else {
      body(state).push(literal(d), { op: `${kind}.${expr.op === "/" ? "div_u" : "rem_u"}` });
    }
    return true;
  }
  return false;
}

function body(state) {
  return state.body;
}

/** A small integer constant (below 2^31), or null. */
function intConstant(expr, t, env, ctx, state) {
  if (expr.kind === "IntLit") {
    const v = BigInt(expr.raw ?? expr.value);
    return v < 2n ** 31n ? Number(v) : null;
  }
  return isWide(t) ? null : constValue(expr, env, ctx, state);
}

/** Reading expr twice gives the same value and has no other effect. */
function isPure(expr, env, ctx) {
  switch (expr?.kind) {
    case "IntLit":
    case "Ident":
    case "GlobalRef":
      return true;
    case "Member":
      return isPure(expr.object, env, ctx);
    case "Index":
      return isPure(expr.object, env, ctx) && isPure(expr.index, env, ctx);
    case "Unary":
      return isPure(expr.expr, env, ctx);
    case "Binary":
      return isPure(expr.left, env, ctx) && isPure(expr.right, env, ctx);
    case "Call": {
      if (expr.callee.kind !== "Ident") return false;
      const fn = lookupName(expr.callee.name, env, ctx)?.fn;
      return !!(fn && (fn.intOp || fn.intrinsic)) && expr.args.every((a) => isPure(a, env, ctx));
    }
    default:
      return false;
  }
}

/** Structural equality of two expressions, ignoring source positions. */
function sameExpr(a, b) {
  const key = (node) => JSON.stringify(node, (k, v) => (k === "span" ? undefined : v));
  return key(a) === key(b);
}

/**
 * `x << a` combined with a logical `x >> b`, where a + b is the width:
 * the bits do not overlap, so this is a rotate. With constant amounts the
 * combining operator can be |, ^, or +. With a variable amount it must be |,
 * because for a shift of 0 both halves are x.
 */
function rotateIdiom(expr, t, env, ctx, tools, state) {
  if (!["|", "^", "+"].includes(expr.op)) return null;
  const width = isWide(t) ? 64 : 32;
  const logicalRight = (e) => e.kind === "Binary" && (e.op === ">>>" || (e.op === ">>" && isUnsigned(t)));
  let shl = expr.left;
  let shr = expr.right;
  if (logicalRight(shl)) [shl, shr] = [shr, shl];
  if (shl.kind !== "Binary" || shl.op !== "<<" || !logicalRight(shr)) return null;
  if (!sameExpr(shl.left, shr.left) || !isPure(shl.left, env, ctx)) return null;
  const a = intConstant(shl.right, t, env, ctx, state);
  const b = intConstant(shr.right, t, env, ctx, state);
  if (a !== null && b !== null) {
    if (a < 1 || b < 1 || a + b !== width) return null;
    return { value: shl.left, op: "rotl", amount: null, constant: a };
  }
  if (expr.op !== "|") return null;
  // `width - n` on one side and `n` on the other, or `-n & (width - 1)`.
  const complement = (e, n) => isPure(n, env, ctx) && e.kind === "Binary" && (
    (e.op === "-" && intConstant(e.left, t, env, ctx, state) === width && sameExpr(e.right, n)) ||
    (e.op === "&" && intConstant(e.right, t, env, ctx, state) === width - 1 &&
      e.left.kind === "Unary" && e.left.op === "-" && sameExpr(e.left.expr, n)));
  if (complement(shr.right, shl.right)) return { value: shl.left, op: "rotl", amount: shl.right };
  if (complement(shl.right, shr.right)) return { value: shl.left, op: "rotr", amount: shr.right };
  return null;
}

/**
 * True if a signed integer expression can never be negative: non-negative
 * literals and constants, array lengths, counters of `for` ranges that start
 * at zero or above, immutable names bound to such values, and masks, shifts,
 * remainders, and bit counts of them.
 */
function nonNegative(expr, env, ctx, tools, state) {
  const self = (e) => nonNegative(e, env, ctx, tools, state);
  switch (expr?.kind) {
    case "IntLit":
      return BigInt(expr.raw ?? expr.value) < 2n ** 31n;
    case "Ident": {
      const idx = state.localIndex?.get(expr.name);
      if (idx !== undefined && lookupName(expr.name, env, ctx)?.kind === "local") {
        if (state.fnState?.nonNegLocals?.has(idx)) return true;
      }
      const v = constValue(expr, env, ctx, state);
      return v !== null && v >= 0;
    }
    case "Member":
      return expr.name === "len" && ["array", "memslice"].includes(typeOfExpr(expr.object, env, ctx, tools).kind);
    case "Binary":
      switch (expr.op) {
        case "&": return self(expr.left) || self(expr.right);
        case "|":
        case "^": return self(expr.left) && self(expr.right);
        case ">>": return self(expr.left);
        case ">>>": {
          const k = constValue(expr.right, env, ctx, state);
          return (k !== null && (k & 31) > 0) || self(expr.left);
        }
        case "%": return self(expr.left);
        case "/": {
          const d = constValue(expr.right, env, ctx, state);
          return d !== null && d > 0 && self(expr.left);
        }
        default: {
          const v = constValue(expr, env, ctx, state);
          return v !== null && v >= 0;
        }
      }
    case "Call": {
      if (expr.callee.kind !== "Ident") return false;
      const fn = lookupName(expr.callee.name, env, ctx)?.fn;
      if (fn?.intOp && ["clz", "ctz", "popcnt"].includes(fn.intOp.op)) return true;
      if (fn?.intrinsic && fn.name === "u32_i64") return true;
      return false;
    }
    default:
      return false;
  }
}

/** The table of a top-level const array named by expr, or null. */
function constTableOf(expr, env, ctx) {
  let c = null;
  if (expr.kind === "Ident") {
    const hit = lookupName(expr.name, env, ctx);
    if (hit?.kind === "const") c = hit.c;
  } else if (expr.kind === "GlobalRef") {
    c = ctx.globalNS?.consts.get(expr.name) ?? null;
  } else if (expr.kind === "Member" && expr.object.kind === "Ident") {
    const mod = moduleRecord(expr.object.name, env, ctx);
    if (mod?.consts.has(expr.name)) c = mod.consts.get(expr.name);
  }
  return c?.table ?? null;
}

/**
 * Split an i32 address into a part computed at run time (null if none) and a
 * constant offset of at most 2^32 - 1, which goes into the load or store.
 * Only nonnegative constants move, the way Clang folds pointer offsets: an
 * address whose arithmetic wraps past 4 GiB traps instead of wrapping.
 */
function splitAddress(expr, env, ctx, state) {
  const whole = constValue(expr, env, ctx, state);
  if (whole !== null && whole >= 0) return { dyn: null, off: whole };
  if (expr.kind === "Binary" && expr.op === "+") {
    for (const [constant, rest] of [[expr.right, expr.left], [expr.left, expr.right]]) {
      const k = constValue(constant, env, ctx, state);
      if (k !== null && k >= 0) {
        const inner = splitAddress(rest, env, ctx, state);
        return { dyn: inner.dyn, off: inner.off + k };
      }
    }
  }
  if (expr.kind === "Call" && expr.callee.kind === "Ident" && expr.args.length === 1) {
    const hit = lookupName(expr.callee.name, env, ctx);
    if (hit?.kind === "func" && hit.fn.memory && hit.fn.name.startsWith("view_")) {
      return splitAddress(expr.args[0], env, ctx, state);
    }
  }
  return { dyn: expr, off: 0 };
}

const MAX_OFFSET = 0xffffffff;

/** Emit an address and return the constant offset for the memory instruction. */
function emitAddress(expr, env, ctx, tools, state) {
  if (tools.optimize) {
    const { dyn, off } = splitAddress(expr, env, ctx, state);
    if (off <= MAX_OFFSET) {
      if (dyn) emitExpression(dyn, env, ctx, tools, state, tyI32());
      else state.body.push({ op: "i32.const", value: 0 });
      return off;
    }
  }
  emitExpression(expr, env, ctx, tools, state);
  return 0;
}

function emitMemViewAddr(viewT, viewExpr, indexExpr, env, ctx, tools, state, width = 1) {
  const { body } = state;
  if (viewT.kind === "memview" && tools.optimize) {
    const elementSize = memViewStride(viewT);
    const base = splitAddress(viewExpr, env, ctx, state);
    const index = splitAddress(indexExpr, env, ctx, state);
    const off = base.off + index.off * elementSize;
    if (off <= MAX_OFFSET) {
      if (base.dyn) emitExpression(base.dyn, env, ctx, tools, state);
      if (index.dyn) {
        emitExpression(index.dyn, env, ctx, tools, state, tyI32());
        body.push({ op: "i32.const", value: elementSize }, { op: "i32.mul" });
        if (base.dyn) body.push({ op: "i32.add" });
      }
      if (!base.dyn && !index.dyn) body.push({ op: "i32.const", value: 0 });
      return off;
    }
  }
  const access = viewT.kind === "memslice" ? provenSliceAccess(viewExpr, indexExpr, state, width) : null;
  const elementSize = memViewStride(viewT);
  emitExpression(viewExpr, env, ctx, tools, state);
  if (access) {
    body.push({ op: "i32.wrap_i64" });
    emitExpression(access.counter, env, ctx, tools, state);
  } else if (viewT.kind === "memslice") {
    const slice = state.addLocal(`$slice${state.locals.length}`, viewT);
    const index = state.addLocal(`$sliceIndex${state.locals.length}`, tyI32());
    body.push({ op: "local.tee", index: slice }, { op: "i32.wrap_i64" });
    emitExpression(indexExpr, env, ctx, tools, state);
    body.push({ op: "local.tee", index });
    if (width === 1) {
      body.push({ op: "local.get", index: slice });
      emitSliceLength(body);
      // The unsigned comparison also rejects negative indices.
      body.push({ op: "i32.ge_u" });
    } else {
      // Widen before adding the width so even i32 boundary indices cannot wrap.
      body.push({ op: "i64.extend_i32_u" }, { op: "i64.const", value: BigInt(width) }, { op: "i64.add" });
      body.push({ op: "local.get", index: slice }, { op: "i64.const", value: 32n }, { op: "i64.shr_s" });
      body.push({ op: "i64.gt_u" });
    }
    body.push({ op: "if" }, { op: "unreachable" }, { op: "end" });
    body.push({ op: "local.get", index });
  } else {
    emitExpression(indexExpr, env, ctx, tools, state);
  }
  body.push({ op: "i32.const", value: elementSize * (access?.stride ?? 1) });
  body.push({ op: "i32.mul" });
  body.push({ op: "i32.add" });
  return elementSize * (access?.offset ?? 0);
}

function emitSimdCall(simd, args, env, ctx, tools, state) {
  const { op, params } = simd;
  if (simd.memory) {
    const offset = emitMemViewAddr(params[0], args[0], args[1], env, ctx, tools, state, 4);
    if (op === "v128.store") emitExpression(args[2], env, ctx, tools, state);
    state.body.push({ op, align: 2, offset });
    return;
  }
  if (simd.lane) {
    emitExpression(args[0], env, ctx, tools, state);
    if (op === "f32x4.replace_lane") {
      emitExpression(args[2], env, ctx, tools, state);
      state.body.push({ op: "f32.demote_f64" });
    }
    state.body.push({ op, lane: args[1].value });
    if (op === "f32x4.extract_lane") state.body.push({ op: "f64.promote_f32" });
    return;
  }
  args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, params[i]));
  if (op === "f32x4.splat") state.body.push({ op: "f32.demote_f64" });
  state.body.push({ op });
}

function emitMemViewLoad(viewT, viewExpr, indexExpr, env, ctx, tools, state) {
  const offset = emitMemViewAddr(viewT, viewExpr, indexExpr, env, ctx, tools, state);
  emitViewLoad(viewT, state.body, offset);
}

function emitViewLoadAt(viewT, addrIndex, body, offset) {
  body.push({ op: "local.get", index: addrIndex });
  emitViewLoad(viewT, body, offset);
}

function emitViewLoad(viewT, body, offset) {
  const memarg = (align) => ({ align, offset });
  switch (viewT.storage) {
    case "i32":
      body.push({ op: "i32.load", ...memarg(2) });
      break;
    case "u8":
      body.push({ op: "i32.load8_u", ...memarg(0) });
      break;
    case "u16":
      body.push({ op: "i32.load16_u", ...memarg(1) });
      break;
    case "i64":
    case "u64":
      body.push({ op: "i64.load", ...memarg(3) });
      break;
    case "u32":
      body.push({ op: "i32.load", ...memarg(2) });
      break;
    case "f32":
      body.push({ op: "f32.load", ...memarg(2) });
      body.push({ op: "f64.promote_f32" });
      break;
    case "f64":
      body.push({ op: "f64.load", ...memarg(3) });
      break;
    default:
      err(`bad memory view ${viewT.storage}`, null);
  }
}

function emitViewStoreAt(viewT, addrIndex, valueIndex, body, offset) {
  const memarg = (align) => ({ align, offset });
  body.push({ op: "local.get", index: addrIndex });
  body.push({ op: "local.get", index: valueIndex });
  switch (viewT.storage) {
    case "i32":
      body.push({ op: "i32.store", ...memarg(2) });
      break;
    case "u8":
      body.push({ op: "i32.store8", ...memarg(0) });
      break;
    case "u16":
      body.push({ op: "i32.store16", ...memarg(1) });
      break;
    case "i64":
    case "u64":
      body.push({ op: "i64.store", ...memarg(3) });
      break;
    case "u32":
      body.push({ op: "i32.store", ...memarg(2) });
      break;
    case "f32":
      body.push({ op: "f32.demote_f64" });
      body.push({ op: "f32.store", ...memarg(2) });
      break;
    case "f64":
      body.push({ op: "f64.store", ...memarg(3) });
      break;
    default:
      err(`bad memory view ${viewT.storage}`, null);
  }
}

function emitMemViewStore(viewT, viewExpr, indexExpr, valueExpr, env, ctx, tools, state) {
  const { body } = state;
  const el = memViewElementType(viewT);
  const offset = emitMemViewAddr(viewT, viewExpr, indexExpr, env, ctx, tools, state);
  const memarg = (align) => ({ align, offset });
  emitExpression(valueExpr, env, ctx, tools, state, el);
  switch (viewT.storage) {
    case "i32":
      body.push({ op: "i32.store", ...memarg(2) });
      break;
    case "u8":
      body.push({ op: "i32.store8", ...memarg(0) });
      break;
    case "u16":
      body.push({ op: "i32.store16", ...memarg(1) });
      break;
    case "i64":
    case "u64":
      body.push({ op: "i64.store", ...memarg(3) });
      break;
    case "u32":
      body.push({ op: "i32.store", ...memarg(2) });
      break;
    case "f32":
      body.push({ op: "f32.demote_f64" });
      body.push({ op: "f32.store", ...memarg(2) });
      break;
    case "f64":
      body.push({ op: "f64.store", ...memarg(3) });
      break;
    default:
      err(`bad memory view ${viewT.storage}`, viewExpr.span);
  }
}

function emitMemoryBuiltin(name, expr, env, ctx, tools, state) {
  const { body } = state;
  const ops = {
    load_i32: ["i32.load", 2],
    load_u8: ["i32.load8_u", 0],
    load_u16: ["i32.load16_u", 1],
    load_i64: ["i64.load", 3],
    load_u32: ["i32.load", 2],
    load_u64: ["i64.load", 3],
    load_f32: ["f32.load", 2],
    load_f64: ["f64.load", 3],
    store_i32: ["i32.store", 2],
    store_u8: ["i32.store8", 0],
    store_u16: ["i32.store16", 1],
    store_i64: ["i64.store", 3],
    store_u32: ["i32.store", 2],
    store_u64: ["i64.store", 3],
    store_f32: ["f32.store", 2],
    store_f64: ["f64.store", 3],
  };
  if (Object.hasOwn(ops, name)) {
    const [op, align] = ops[name];
    const offset = emitAddress(expr.args[0], env, ctx, tools, state);
    if (name.startsWith("store_")) {
      const valueType = ctx.funcs.get(name).params[1].type;
      emitExpression(expr.args[1], env, ctx, tools, state, isInt(valueType) ? valueType : null);
      if (name === "store_f32") body.push({ op: "f32.demote_f64" });
    }
    body.push({ op, align, offset });
    if (name === "load_f32") body.push({ op: "f64.promote_f32" });
    return;
  }
  switch (name) {
    case "view_i32":
    case "view_u8":
    case "view_u16":
    case "view_i64":
    case "view_u32":
    case "view_u64":
    case "view_f32":
    case "view_f64":
      // Views are typed i32 byte bases.
      emitExpression(expr.args[0], env, ctx, tools, state);
      break;
    case "memory_size":
      body.push({ op: "memory.size" });
      break;
    case "memory_grow":
      emitExpression(expr.args[0], env, ctx, tools, state);
      body.push({ op: "memory.grow" });
      break;
    case "memory_fill":
      emitExpression(expr.args[0], env, ctx, tools, state);
      emitExpression(expr.args[1], env, ctx, tools, state);
      emitExpression(expr.args[2], env, ctx, tools, state);
      body.push({ op: "memory.fill" });
      break;
    case "memory_copy":
      emitExpression(expr.args[0], env, ctx, tools, state);
      emitExpression(expr.args[1], env, ctx, tools, state);
      emitExpression(expr.args[2], env, ctx, tools, state);
      body.push({ op: "memory.copy" });
      break;
    default:
      err(`unknown memory builtin ${name}`, expr.span);
  }
}

/**
 * x?: if x is an Err (or None), return it from this function as the
 * function's own Result (or Option); otherwise x's value.
 */
function emitTry(expr, env, ctx, tools, state) {
  const { body } = state;
  const innerT = typeOfExpr(expr.expr, env, ctx, tools);
  const def = ctx.structs.get(innerT.name);
  const defIdx = enumHeap(def, tools);
  const held = state.addLocal(`$try${state.locals.length}`, asNullable(innerT), true);
  emitExpression(expr.expr, env, ctx, tools, state, innerT);
  body.push({ op: "local.set", index: held });
  const [good, bad] = def.enum.variants;
  emitEnumTag(held, def, defIdx, body);
  body.push({ op: "i32.const", value: bad.tag }, { op: "i32.eq" }, { op: "if", result: null });
  const retDef = ctx.structs.get(env.returnType.name);
  const retBad = retDef.enum.variants[1];
  if (nullReps.has(retDef.name)) {
    emitNull(nullReps.get(retDef.name), tools, body);
    emitReturn(state);
    body.push({ op: "end" });
    body.push({ op: "local.get", index: held }, { op: "ref.as_non_null" });
    return;
  }
  body.push({ op: "i32.const", value: retBad.tag });
  // The error as the caller's error type: as it is, as text, or in a variant.
  const emitError = () => {
    body.push({ op: "local.get", index: held }, { op: "struct.get", typeIdx: defIdx, fieldIdx: bad.fields[0].slot });
    const errT = bad.fields[0].type;
    if (refNeedsInit(errT) && expr.convert) body.push({ op: "ref.as_non_null" });
    if (expr.convert?.str) emitStrOfTop(errT, ctx, tools, state);
    if (expr.convert?.variant) {
      const target = retBad.fields[0].type;
      const local = state.addLocal(`$err${state.locals.length}`, errT, true);
      body.push({ op: "local.set", index: local });
      const arg = { kind: "Ident", name: "$err", span: expr.span };
      state.hoisted.set(arg, local);
      emitVariant({ def: ctx.structs.get(target.name), variant: expr.convert.variant, args: [arg] }, env, ctx, tools, state);
    }
  };
  for (let slot = 1; slot < retDef.fields.length; slot++) {
    if (bad.fields.length && retBad.fields[0].slot === slot) emitError();
    else emitZero(retDef.fields[slot].type, tools, body);
  }
  body.push({ op: "struct.new", typeIdx: tools.ensureStructHeap(retDef.name) });
  emitReturn(state);
  body.push({ op: "end" });
  const value = good.fields[0];
  body.push({ op: "local.get", index: held });
  if (defIdx === null) return body.push({ op: "ref.as_non_null" });
  body.push({ op: "struct.get", typeIdx: defIdx, fieldIdx: value.slot });
  if (refNeedsInit(value.type)) body.push({ op: "ref.as_non_null" });
}

/** The names of mut variables that a lambda in this body uses. */
function capturedMutNames(block) {
  const used = new Set();
  const muts = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.kind === "Lambda") {
      for (const name of freeNames(node)) used.add(name);
      return;
    }
    if (node.kind === "Let" && node.mutable && node.name) muts.add(node.name);
    for (const [key, value] of Object.entries(node)) if (key !== "span" && value && typeof value === "object") visit(value);
  };
  visit(block);
  return new Set([...muts].filter((name) => used.has(name)));
}

/** `$box:i32`: the struct a mut variable lives in when a lambda uses it. */
function boxName(type) {
  return `$box:${typeName(type)}`;
}

function boxType(type) {
  return { kind: "struct", name: boxName(type) };
}

/**
 * A lambda: its body becomes a function of its own, queued to be compiled,
 * and here a closure is made with the values it uses from around it. A mut
 * variable is shared through its box; anything else is copied.
 */
function emitLambda(expr, ft, env, ctx, tools, state) {
  const { body } = state;
  const captures = [];
  for (const name of freeNames(expr)) {
    if (!env.types.has(name) || !state.localIndex.has(name)) continue;
    const index = state.localIndex.get(name);
    captures.push({ name, type: env.types.get(name), boxed: !!state.fnState?.boxedLocals?.has(index), index });
  }
  const name = `$lambda.${ctx.lambdaCount++}`;
  const stored = captures.map((c) => (c.boxed ? asNullable(boxType(c.type)) : c.type));
  const closureIdx = tools.ensureLambdaHeap(`$closure:${name}`, ft, stored);
  for (const c of captures) if (c.boxed) tools.ensureBoxHeap(c.type);
  for (const c of captures) if (c.boxed) state.fnState?.capturedBoxes.add(c.name);
  const resolved = (type) => ({ kind: "TypeResolved", type });
  ctx.pendingInstances.push({
    kind: "FnDef",
    name,
    shortName: "lambda",
    moduleName: ctx.currentModule,
    typeScope: ctx.aliases,
    params: [
      { name: "$closure", type: resolved(ft), span: expr.span },
      ...expr.params.map((p, i) => ({ name: p.name, type: resolved(ft.params[i]), span: p.span })),
    ],
    returnType: ft.ret.kind === "void" ? null : resolved(ft.ret),
    body: expr.body ?? { kind: "Block", stmts: [{ kind: "ExprStmt", expr: expr.value, span: expr.value.span }], span: expr.span },
    span: expr.span,
    lambda: { closureIdx, captures: captures.map((c, i) => ({ ...c, stored: stored[i] })) },
    sigKey: `sig:${typeName(ft)}`,
  });
  body.push({ op: "ref.func", func: name });
  for (const c of captures) {
    if (c.boxed) body.push({ op: "local.get", index: c.index });
    else emitExpression({ kind: "Ident", name: c.name, span: expr.span }, env, ctx, tools, state, c.type);
  }
  body.push({ op: "struct.new", typeIdx: closureIdx });
}

/** A named function as a value: a closure around a small function that calls it. */
function emitFunctionValue(fn, ft, tools, state) {
  const { baseIdx } = tools.ensureClosureHeap(ft);
  const name = tools.helper(`$fnref.${fn.name}`, [ft, ...ft.params], ft.ret, {
    sigKey: `sig:${typeName(ft)}`,
    build: (helperState) => {
      ft.params.forEach((_, i) => helperState.body.push({ op: "local.get", index: i + 1 }));
      if (fn.extern && fn.crossesFn) helperState.body.push({ op: "call", func: tools.boundary.adapter(fn, "extern") });
      else if (fn.extern) helperState.body.push({ op: "call_import", importKey: `${fn.importModule}.${fn.name}` });
      else helperState.body.push({ op: "call", func: fn.arena ?? fn.name });
    },
  });
  state.body.push({ op: "ref.func", func: name }, { op: "struct.new", typeIdx: baseIdx });
}

function emitStr(expr, env, ctx, tools, state) {
  const t = typeOfExpr(expr, env, ctx, tools);
  if (t.kind === "string") {
    emitExpression(expr, env, ctx, tools, state);
    return;
  }
  if (!canStringify(t, ctx)) err(noTextError(t, ctx), expr.span);
  emitExpression(expr, env, ctx, tools, state);
  emitStrOfTop(t, ctx, tools, state);
}


/** Replaces the value of type t on the stack with its text. */
function emitStrOfTop(t, ctx, tools, state) {
  const { body } = state;
  if (t.kind === "string") return;
  if (t.kind === "i32") body.push({ op: "call_import", importKey: "env.str_i32" });
  else if (t.kind === "i64") body.push({ op: "call_import", importKey: "env.str_i64" });
  else if (t.kind === "u32") {
    // Every u32 is exact as an f64, and str_f64 prints it without a fraction.
    body.push({ op: "f64.convert_i32_u" }, { op: "call_import", importKey: "env.str_f64" });
  } else if (t.kind === "u64") emitStrU64(state);
  else if (t.kind === "f64") body.push({ op: "call_import", importKey: "env.str_f64" });
  else if (t.kind === "bool") body.push({ op: "call_import", importKey: "env.str_bool" });
  else if (t.kind === "tuple") emitTupleStr(t, ctx, tools, state);
  else if (t.kind === "array") emitArrayStr(t, ctx, tools, state);
  else if (toStrMethod(t, ctx)) body.push({ op: "call", func: toStrMethod(t, ctx).name });
  else emitEnumStr(t, ctx, tools, state);
}

/** `[1, 2, 3]`: a call to a generated function. */
function emitArrayStr(t, ctx, tools, state) {
  const name = tools.helper(`$str.${typeName(t)}`, [t], tyString(), (helperState, helperTools) => {
    const { body } = helperState;
    const typeIdx = helperTools.ensureArrayHeap(t.element);
    const i = helperState.addLocal("i", tyI32());
    const text = helperState.addLocal("text", tyString());
    const literal = (value) => body.push({ op: "string.const", value: helperTools.intern(value) });
    const concat = () => body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
    literal("[");
    body.push({ op: "local.set", index: text });
    body.push({ op: "block" }, { op: "loop" });
    body.push({ op: "local.get", index: i }, { op: "local.get", index: 0 }, { op: "array.len" }, { op: "i32.ge_s" }, { op: "br_if", depth: 1 });
    body.push({ op: "local.get", index: i }, { op: "if", result: null });
    body.push({ op: "local.get", index: text });
    literal(", ");
    concat();
    body.push({ op: "local.set", index: text }, { op: "end" });
    body.push({ op: "local.get", index: text });
    body.push({ op: "local.get", index: 0 }, { op: "local.get", index: i }, { op: "array.get", typeIdx });
    emitStrOfTop(t.element, ctx, helperTools, helperState);
    concat();
    body.push({ op: "local.set", index: text });
    body.push({ op: "local.get", index: i }, { op: "i32.const", value: 1 }, { op: "i32.add" }, { op: "local.set", index: i });
    body.push({ op: "br", depth: 0 }, { op: "end" }, { op: "end" });
    body.push({ op: "local.get", index: text });
    literal("]");
    concat();
    body.push({ op: "return" });
  });
  state.body.push({ op: "call", func: name });
}

/** `(1, 2)` */
function emitTupleStr(t, ctx, tools, state) {
  const { body } = state;
  const temps = t.elements.map((e) => state.addLocal(`$tuplestr${state.locals.length}`, e, true));
  for (const index of [...temps].reverse()) body.push({ op: "local.set", index });
  const text = (value) => body.push({ op: "string.const", value: tools.intern(value) });
  const concat = () => body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
  text("(");
  t.elements.forEach((e, i) => {
    if (i > 0) {
      text(", ");
      concat();
    }
    body.push({ op: "local.get", index: temps[i] });
    emitStrOfTop(e, ctx, tools, state);
    concat();
  });
  text(")");
  concat();
}

/** `Red`, or `Circle(2.5)` for a variant with values: a call to a generated function. */
function emitEnumStr(t, ctx, tools, state) {
  const name = tools.helper(`$str.${t.name}`, [t], tyString(), (helperState, helperTools) => {
    helperState.body.push({ op: "local.get", index: 0 });
    emitEnumStrBody(t, ctx, helperTools, helperState);
    helperState.body.push({ op: "return" });
  });
  state.body.push({ op: "call", func: name });
}

function emitEnumStrBody(t, ctx, tools, state) {
  const { body } = state;
  const def = ctx.structs.get(t.name);
  const { variants } = def.enum;
  const tmp = state.addLocal(`$enumstr${state.locals.length}`, def.unitEnum ? t : asNullable(t), true);
  const typeIdx = enumHeap(def, tools);
  body.push({ op: "local.set", index: tmp });
  const text = (value) => body.push({ op: "string.const", value: tools.intern(value) });
  const concat = () => body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
  const emitVariant = (v) => {
    if (!v.fields.length) return text(v.name);
    text(`${v.name}(`);
    v.fields.forEach((f, i) => {
      if (i > 0) {
        text(", ");
        concat();
      }
      body.push({ op: "local.get", index: tmp });
      if (typeIdx === null) body.push({ op: "ref.as_non_null" });
      else body.push({ op: "struct.get", typeIdx, fieldIdx: f.slot });
      if (typeIdx !== null && refNeedsInit(f.type)) body.push({ op: "ref.as_non_null" });
      emitStrOfTop(f.type, ctx, tools, state);
      concat();
    });
    text(")");
    concat();
  };
  variants.forEach((v, i) => {
    if (i === variants.length - 1) return emitVariant(v);
    emitEnumTag(tmp, def, typeIdx, body);
    body.push({ op: "i32.const", value: v.tag }, { op: "i32.eq" }, { op: "if", result: "externref" });
    emitVariant(v);
    body.push({ op: "else" });
  });
  for (let i = 1; i < variants.length; i++) body.push({ op: "end" });
}

/**
 * Replaces two values of type t on the stack with whether they are equal:
 * by value for numbers, strings and enums with values, by a struct's eq
 * method when it has one, and by identity for other references.
 */
function emitValueEq(t, ctx, tools, state) {
  const { body } = state;
  const def = t.kind === "struct" ? ctx.structs.get(t.name) : null;
  if (def?.enum) {
    const name = tools.helper(`$eq.${t.name}`, [asNullable(t), asNullable(t)], tyBool(), (helperState, helperTools) => {
      emitEnumEqBody(t, def, ctx, helperTools, helperState);
    });
    body.push({ op: "call", func: name });
    return;
  }
  if (t.kind === "struct") {
    const eq = findMethod(t, "eq", ctx);
    if (eq && !eq.generic && eq.params.length === 2 && typeEquals(eq.params[1].type, t) && eq.returnType.kind === "bool") {
      body.push({ op: "call", func: eq.name });
      return;
    }
  }
  if (t.kind === "string") return body.push({ op: "call_import", importKey: "env.__indy_ref_eq" });
  if (isRefType(t)) return body.push({ op: "ref.eq" });
  if (t.kind === "f64") return body.push({ op: "f64.eq" });
  body.push({ op: `${wasmKind(t.kind === "bool" ? "i32" : t)}.eq` });
}

function emitEnumEqBody(t, def, ctx, tools, state) {
  const { body } = state;
  const [a, b] = [0, 1];
  const inner = nullReps.get(def.name);
  if (inner) {
    // Option stored as a nullable value: both None, or both Some with equal values.
    body.push({ op: "local.get", index: a }, { op: "ref.is_null" }, { op: "local.get", index: b }, { op: "ref.is_null" }, { op: "i32.or" });
    body.push({ op: "if", result: null });
    body.push({ op: "local.get", index: a }, { op: "ref.is_null" }, { op: "local.get", index: b }, { op: "ref.is_null" }, { op: "i32.and" }, { op: "return" });
    body.push({ op: "end" });
    body.push({ op: "local.get", index: a }, { op: "ref.as_non_null" }, { op: "local.get", index: b }, { op: "ref.as_non_null" });
    emitValueEq(inner, ctx, tools, state);
    body.push({ op: "return" });
    return;
  }
  const typeIdx = tools.ensureStructHeap(def.name);
  const field = (local, slot, type) => {
    body.push({ op: "local.get", index: local }, { op: "struct.get", typeIdx, fieldIdx: slot });
    if (refNeedsInit(type)) body.push({ op: "ref.as_non_null" });
  };
  body.push({ op: "local.get", index: a }, { op: "local.get", index: b }, { op: "ref.eq" }, { op: "if", result: null });
  body.push({ op: "i32.const", value: 1 }, { op: "return" }, { op: "end" });
  field(a, 0, tyI32());
  field(b, 0, tyI32());
  body.push({ op: "i32.ne" }, { op: "if", result: null }, { op: "i32.const", value: 0 }, { op: "return" }, { op: "end" });
  for (const v of def.enum.variants) {
    if (!v.fields.length) continue;
    field(a, 0, tyI32());
    body.push({ op: "i32.const", value: v.tag }, { op: "i32.eq" }, { op: "if", result: null });
    for (const f of v.fields) {
      field(a, f.slot, f.type);
      field(b, f.slot, f.type);
      emitValueEq(f.type, ctx, tools, state);
      body.push({ op: "i32.eqz" }, { op: "if", result: null }, { op: "i32.const", value: 0 }, { op: "return" }, { op: "end" });
    }
    body.push({ op: "end" });
  }
  body.push({ op: "i32.const", value: 1 }, { op: "return" });
}

/** The heap type of an enum's struct: null for a plain enum and for an Option stored as a nullable value. */
function enumHeap(def, tools) {
  return def.unitEnum || nullReps.has(def.name) ? null : tools.ensureStructHeap(def.name);
}

/** The tag of the enum value in local tmp. For an Option stored as a nullable value, None (tag 1) is null. */
function emitEnumTag(tmp, def, typeIdx, body) {
  body.push({ op: "local.get", index: tmp });
  if (nullReps.has(def.name)) body.push({ op: "ref.is_null" });
  else if (!def.unitEnum) body.push({ op: "struct.get", typeIdx, fieldIdx: 0 });
}

/** The zero value of a field slot: 0, false, or null. */
function emitZero(t, tools, body) {
  if (isRefType(t)) return emitNull(asNullable(t), tools, body);
  const kind = wasmKind(t.kind === "bool" ? "i32" : t);
  body.push({ op: `${kind}.const`, value: kind === "i64" ? 0n : 0 });
}

/** A variant value: the tag for a plain enum, or a new struct. */
function emitVariant(ref, env, ctx, tools, state) {
  const { body } = state;
  const { def, variant } = ref;
  if (def.unitEnum) {
    body.push({ op: "i32.const", value: variant.tag });
    return;
  }
  if (nullReps.has(def.name)) {
    if (variant.fields.length) emitExpression(ref.args[0], env, ctx, tools, state, variant.fields[0].type);
    else emitNull(nullReps.get(def.name), tools, body);
    return;
  }
  body.push({ op: "i32.const", value: variant.tag });
  for (let slot = 1; slot < def.fields.length; slot++) {
    const i = variant.fields.findIndex((f) => f.slot === slot);
    if (i >= 0) emitExpression(ref.args[i], env, ctx, tools, state, variant.fields[i].type);
    else emitZero(def.fields[slot].type, tools, body);
  }
  body.push({ op: "struct.new", typeIdx: tools.ensureStructHeap(def.name) });
}

/**
 * Text for the u64 on the stack. Below 2^63 it prints like an i64. Above,
 * print x / 10 as an i64 (now below 2^63, and never 0) and then the last digit.
 */
function emitStrU64(state) {
  const { body } = state;
  const x = state.addLocal(`$stru64_${state.locals.length}`, tyU64(), true);
  body.push({ op: "local.tee", index: x }, { op: "i64.const", value: 0n }, { op: "i64.ge_s" });
  body.push({ op: "if", result: "ref_extern" });
  body.push({ op: "local.get", index: x }, { op: "call_import", importKey: "env.str_i64" });
  body.push({ op: "else" });
  body.push({ op: "local.get", index: x }, { op: "i64.const", value: 10n }, { op: "i64.div_u" });
  body.push({ op: "call_import", importKey: "env.str_i64" });
  body.push({ op: "local.get", index: x }, { op: "i64.const", value: 10n }, { op: "i64.rem_u" });
  body.push({ op: "i32.wrap_i64" }, { op: "call_import", importKey: "env.str_i32" });
  body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
  body.push({ op: "end" });
}

function emitPrint(expr, env, ctx, tools, state) {
  emitStr(expr, env, ctx, tools, state);
  state.body.push({ op: "call_import", importKey: "env.print_str" });
}

function emitString(expr, env, ctx, tools, state) {
  const { body } = state;
  const parts = expr.parts.filter((p) => !(p.kind === "text" && p.value === ""));
  if (parts.length === 0) {
    body.push({ op: "string.const", value: tools.intern("") });
    return;
  }
  const emitPart = (p) => {
    if (p.kind === "text") {
      body.push({ op: "string.const", value: tools.intern(p.value) });
    } else if (p.format) {
      emitFormatted(p.value, p.format, env, ctx, tools, state);
    } else {
      emitStr(p.value, env, ctx, tools, state);
    }
  };
  emitPart(parts[0]);
  for (let i = 1; i < parts.length; i++) {
    emitPart(parts[i]);
    body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
  }
}

/** "\\{x:>8.2}": the text of x, in a base or with fixed decimals, then padded. */
function emitFormatted(value, format, env, ctx, tools, state) {
  const { body } = state;
  const t = typeOfExpr(value, env, ctx, tools);
  if (format.radix) {
    // The size as a u64, and whether there is a minus sign.
    const wide = state.addLocal(`$fmt${state.locals.length}`, tyI64(), true);
    emitExpression(value, env, ctx, tools, state, t);
    if (t.kind === "i32") body.push({ op: "i64.extend_i32_s" });
    if (t.kind === "u32") body.push({ op: "i64.extend_i32_u" });
    body.push({ op: "local.set", index: wide });
    const signed = t.kind === "i32" || t.kind === "i64";
    if (signed) {
      body.push({ op: "i64.const", value: 0n }, { op: "local.get", index: wide }, { op: "i64.sub" });
      body.push({ op: "local.get", index: wide }, { op: "local.get", index: wide }, { op: "i64.const", value: 0n }, { op: "i64.lt_s" }, { op: "select" });
      body.push({ op: "local.get", index: wide }, { op: "i64.const", value: 0n }, { op: "i64.lt_s" });
    } else {
      body.push({ op: "local.get", index: wide }, { op: "i32.const", value: 0 });
    }
    const base = { x: 16, X: 16, b: 2, o: 8 }[format.radix];
    body.push({ op: "i32.const", value: base }, { op: "i32.const", value: format.radix === "X" ? 1 : 0 }, stdCall("fmt_radix"));
  } else if (format.precision != null) {
    emitExpression(value, env, ctx, tools, state, t);
    const toF64 = { i32: "f64.convert_i32_s", u32: "f64.convert_i32_u", i64: "f64.convert_i64_s", u64: "f64.convert_i64_u" }[t.kind];
    if (toF64) body.push({ op: toF64 });
    body.push({ op: "i32.const", value: format.precision }, stdCall("fmt_fixed"));
  } else {
    emitStr(value, env, ctx, tools, state);
  }
  if (format.width) {
    // Numbers line up on the right unless told otherwise; text on the left.
    const align = format.align || (isNumeric(t) ? 2 : 1);
    body.push({ op: "i32.const", value: format.width }, { op: "i32.const", value: align }, { op: "i32.const", value: format.zero ? 1 : 0 });
    body.push(stdCall("fmt_pad"));
  }
}

function pushLabel(state, kind) {
  state.labelStack.push(kind);
}

function popLabel(state) {
  state.labelStack.pop();
}

function branchDepth(state, targetIdx) {
  return state.labelStack.length - 1 - targetIdx;
}

const UPDATE_BIN = {
  "+=": "+",
  "-=": "-",
  "*=": "*",
  "/=": "/",
  "%=": "%",
  "&=": "&",
  "|=": "|",
  "^=": "^",
  "<<=": "<<",
  ">>=": ">>",
  ">>>=": ">>>",
  "++": "+",
  "--": "-",
};

function rejectConstTableWrite(target, env, ctx) {
  subscriptAsIndex(target, env, ctx);
  const object = target.object;
  let hit = null;
  if (object.kind === "Ident") hit = lookupName(object.name, env, ctx);
  else if (object.kind === "GlobalRef") {
    const c = ctx.globalNS?.consts.get(object.name);
    if (c) hit = { kind: "const", c };
  } else if (object.kind === "Member" && object.object.kind === "Ident") {
    const mod = moduleRecord(object.object.name, env, ctx);
    if (mod) hit = visibleMember(mod, object.name, ctx, object.span);
  }
  if (hit?.kind === "const" && hit.c.table) {
    err(`cannot write into const array '${hit.c.shortName ?? hit.c.name}'`, target.span);
  }
}

function bindPlace(target, env, ctx, tools, state) {
  const { body, addLocal } = state;
  if (target.kind === "GlobalRef" || (target.kind === "Ident" && lookupName(target.name, env, ctx)?.kind === "var") || (target.kind === "Member" && target.object.kind === "Ident" && moduleRecord(target.object.name, env, ctx))) {
    const rec = assignableVar(target, env, ctx);
    return {
      type: rec.type,
      capture() {},
      load() {
        body.push({ op: "global.get", gid: rec.gid });
      },
      store(val) {
        body.push({ op: "local.get", index: val });
        body.push({ op: "global.set", gid: rec.gid });
      },
    };
  }
  if (target.kind === "Member" && /^[0-9]+$/.test(target.name) && target.object.kind === "Ident" &&
      env.types.get(target.object.name)?.kind === "tuple") {
    // One value of a tuple local is a local of its own.
    const name = target.object.name;
    if (!state.mutableLocals.get(name)) err(`'${name}' is not mutable — did you mean \`mut ${name}\`?`, target.span);
    const tupleT = env.types.get(name);
    const i = Number(target.name);
    if (i >= tupleT.elements.length) err(`a ${typeName(tupleT)} has fields .0 to .${tupleT.elements.length - 1}`, target.span);
    const index = state.localIndex.get(name) + i;
    return {
      type: tupleT.elements[i],
      capture() {},
      load() {
        body.push({ op: "local.get", index });
      },
      store(val) {
        body.push({ op: "local.get", index: val }, { op: "local.set", index });
      },
    };
  }
  if (target.kind === "Ident") {
    const hit = lookupName(target.name, env, ctx);
    if (hit?.kind === "const") err(`cannot assign to const '${target.name}'`, target.span);
    if (!env.types.has(target.name)) err(`undefined '${target.name}'`, target.span);
    if (!state.mutableLocals.get(target.name)) {
      err(
        `'${target.name}' is not mutable — did you mean \`mut ${target.name}\`?`,
        target.span
      );
    }
    const type = env.types.get(target.name);
    const index = state.localIndex.get(target.name);
    if (state.fnState?.boxedLocals?.has(index)) {
      const typeIdx = tools.ensureBoxHeap(type);
      return {
        type,
        capture() {},
        load() {
          body.push({ op: "local.get", index }, { op: "struct.get", typeIdx, fieldIdx: 0 });
        },
        store(val) {
          body.push({ op: "local.get", index }, { op: "local.get", index: val }, { op: "struct.set", typeIdx, fieldIdx: 0 });
        },
      };
    }
    return {
      type,
      capture() {},
      load() {
        body.push({ op: "local.get", index });
      },
      store(val) {
        body.push({ op: "local.get", index: val });
        body.push({ op: "local.set", index });
      },
    };
  }
  if (target.kind === "Index") {
    rejectConstTableWrite(target, env, ctx);
    const objT = typeOfExpr(target.object, env, ctx, tools);
    if (isNullable(objT)) err("index through nullable requires if let or ??. Unwrap it or provide a fallback before indexing.", target.span);
    checkIndex(target.index, env, ctx, tools);
    if (isLinearView(objT)) {
      const type = memViewElementType(objT);
      let addr = -1;
      let offset = 0;
      return {
        type,
        capture() {
          addr = addLocal(`$addr${state.locals.length}`, tyI32(), true);
          offset = emitMemViewAddr(objT, target.object, target.index, env, ctx, tools, state);
          body.push({ op: "local.set", index: addr });
        },
        load() {
          emitViewLoadAt(objT, addr, body, offset);
        },
        store(val) {
          emitViewStoreAt(objT, addr, val, body, offset);
        },
      };
    }
    if (objT.kind !== "array") err("can only assign to array or memory view index", target.span);
    const type = objT.element;
    const typeIdx = tools.ensureArrayHeap(type);
    let obj = -1;
    let idx = -1;
    return {
      type,
      capture() {
        obj = addLocal(`$obj${state.locals.length}`, objT, true);
        emitExpression(target.object, env, ctx, tools, state);
        body.push({ op: "local.set", index: obj });
        idx = addLocal(`$idx${state.locals.length}`, tyI32(), true);
        emitExpression(target.index, env, ctx, tools, state);
        body.push({ op: "local.set", index: idx });
      },
      load() {
        body.push({ op: "local.get", index: obj });
        body.push({ op: "local.get", index: idx });
        body.push({ op: "array.get", typeIdx });
      },
      store(val) {
        body.push({ op: "local.get", index: obj });
        body.push({ op: "local.get", index: idx });
        body.push({ op: "local.get", index: val });
        body.push({ op: "array.set", typeIdx });
      },
    };
  }
  if (target.kind === "Member") {
    const objT = typeOfExpr(target.object, env, ctx, tools);
    if (isNullable(objT) || objT.kind !== "struct") err("bad field assign", target.span);
    const s = ctx.structs.get(objT.name);
    const fieldIdx = s.fields.findIndex((f) => f.name === target.name);
    if (fieldIdx < 0) err(`no field '${target.name}'`, target.span);
    const heap = tools.heapTypes[tools.ensureStructHeap(objT.name)];
    heap.fields[fieldIdx].mutable = true;
    const type = s.fields[fieldIdx].type;
    const typeIdx = tools.ensureStructHeap(objT.name);
    let obj = -1;
    return {
      type,
      capture() {
        obj = addLocal(`$obj${state.locals.length}`, objT, true);
        emitExpression(target.object, env, ctx, tools, state);
        body.push({ op: "local.set", index: obj });
      },
      load() {
        body.push({ op: "local.get", index: obj });
        body.push({ op: "struct.get", typeIdx, fieldIdx });
      },
      store(val) {
        body.push({ op: "local.get", index: obj });
        body.push({ op: "local.get", index: val });
        body.push({ op: "struct.set", typeIdx, fieldIdx });
      },
    };
  }
  err("invalid assignment target", target.span);
}

/**
 * m[k] += v on a struct is m.set(k, m.get(k) + v), with m and k worked out
 * once and kept in locals.
 */
function emitIndexUpdate(stmt, objT, env, ctx, tools, state) {
  const { body } = state;
  for (const name of ["get", "set"]) {
    if (!indexMethod(objT, name, ctx)) err(`${typeName(objT)} has no ${name} method, so ${stmt.op} cannot update it`, stmt.span);
  }
  const hold = (expr, type) => {
    const name = `$at${state.locals.length}`;
    const index = state.addLocal(name, type, false);
    env.types.set(name, type);
    emitExpression(expr, env, ctx, tools, state, type);
    body.push({ op: "local.set", index });
    return { kind: "Ident", name, span: expr.span };
  };
  const object = hold(stmt.target.object, objT);
  const keyType = indexMethod(objT, "get", ctx).params[1]?.type ?? typeOfExpr(stmt.target.index, env, ctx, tools);
  const key = hold(stmt.target.index, keyType);
  const current = becomeMethodCall({ span: stmt.span }, object, "get", [key]);
  const op = stmt.op === "++" ? "+" : stmt.op === "--" ? "-" : stmt.op.slice(0, -1);
  const value = stmt.op === "++" || stmt.op === "--" ? { kind: "IntLit", value: 1, span: stmt.span } : stmt.value;
  const update = { kind: "Binary", op, left: current, right: value, span: stmt.span };
  const call = becomeMethodCall({ span: stmt.span }, { ...object }, "set", [{ ...key }, update]);
  const t = typeOfExpr(call, env, ctx, tools);
  emitExpression(call, env, ctx, tools, state);
  if (t.kind !== "void") body.push({ op: "drop" });
}

function emitUpdate(stmt, env, ctx, tools, state) {
  const { body, addLocal } = state;
  const bin = UPDATE_BIN[stmt.op];
  if (!bin) err(`unknown update ${stmt.op}`, stmt.span);
  if (stmt.target.kind === "Index") {
    const objT = typeOfExpr(stmt.target.object, env, ctx, tools);
    if (objT.kind === "struct" && !enumOf(objT, ctx)) return emitIndexUpdate(stmt, objT, env, ctx, tools, state);
  }
  const place = bindPlace(stmt.target, env, ctx, tools, state);
  place.capture();
  const placeT = place.type;

  if (stmt.op === "++" || stmt.op === "--") {
    if (!isNumeric(placeT)) err(`${stmt.op} expects a number`, stmt.span);
  } else if (stmt.op === "+=" && placeT.kind === "string") {
    const rt = typeOfExpr(stmt.value, env, ctx, tools);
    if (!isNumeric(rt) && rt.kind !== "string" && rt.kind !== "bool") {
      err("+= on string expects a string, number, or bool", stmt.span);
    }
  } else if (["%=", "&=", "|=", "^=", "<<=", ">>=", ">>>="].includes(stmt.op)) {
    if (!isInt(placeT)) err(`${stmt.op} expects an integer`, stmt.span);
    const rt = typeOfExpr(stmt.value, env, ctx, tools, placeT);
    if (!typeEquals(rt, placeT)) err(`${stmt.op} type mismatch`, stmt.span);
  } else {
    if (!isNumeric(placeT)) err(`${stmt.op} expects a number`, stmt.span);
    const rt = typeOfExpr(stmt.value, env, ctx, tools, placeT);
    if (!typeEquals(rt, placeT)) err(`${stmt.op} type mismatch`, stmt.span);
  }

  place.load();
  if (stmt.op === "++" || stmt.op === "--") {
    if (isWide(placeT)) body.push({ op: "i64.const", value: 1n });
    else if (placeT.kind === "f64") body.push({ op: "f64.const", value: 1 });
    else body.push({ op: "i32.const", value: 1 });
  } else if (stmt.op === "+=" && placeT.kind === "string") {
    emitStr(stmt.value, env, ctx, tools, state);
  } else {
    emitExpression(stmt.value, env, ctx, tools, state, isInt(placeT) ? placeT : null);
  }

  if (placeT.kind === "string") {
    body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
  } else {
    body.push({ op: numberOp(bin, placeT) });
  }
  const val = addLocal(`$upd${state.locals.length}`, placeT, true);
  body.push({ op: "local.set", index: val });
  place.store(val);
}

/** Names passed as `mut name` anywhere inside node. */
function collectMutArgs(node, set) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) collectMutArgs(n, set);
    return;
  }
  if (node.kind === "MutArg" && node.target?.kind === "Ident") set.add(node.target.name);
  for (const [key, value] of Object.entries(node)) {
    if (key !== "span" && value && typeof value === "object") collectMutArgs(value, set);
  }
}

function collectAssigned(stmts, set) {
  collectMutArgs(stmts, set);
  for (const s of stmts) {
    if (s.kind === "Let") set.add(s.name);
    if ((s.kind === "Assign" || s.kind === "Update") && s.target?.kind === "Ident") set.add(s.target.name);
    if (s.body) collectAssigned(s.body.stmts, set);
    if (s.thenBlock) collectAssigned(s.thenBlock.stmts, set);
    if (s.elseBlock) {
      collectAssigned(s.elseBlock.kind === "Block" ? s.elseBlock.stmts : [s.elseBlock], set);
    }
    if (s.arms) for (const arm of s.arms) collectAssigned(arm.body.stmts, set);
  }
}

function exprIsInvariant(expr, assigned, env, ctx) {
  if (expr.kind === "IntLit" || expr.kind === "FloatLit") return true;
  if (expr.kind !== "Ident" || assigned.has(expr.name)) return false;
  const kind = lookupName(expr.name, env, ctx)?.kind;
  // Calls in the loop can change globals. Only locals and constants are safe.
  return kind === "local" || kind === "const";
}

function hoistExpr(expr, assigned, ctx, state, env, tools) {
  if (!expr || typeof expr !== "object") return;
  if (expr.kind === "Call" && expr.callee.kind === "Ident" && !assigned.has(expr.callee.name)) {
    const hit = lookupName(expr.callee.name, env, ctx);
    if (hit?.kind === "func" && hit.fn.intrinsic &&
        expr.args.every((arg) => exprIsInvariant(arg, assigned, env, ctx))) {
      const type = typeOfExpr(expr, env, ctx, tools);
      const arg = expr.args[0];
      const value = arg.name ?? arg.raw ?? arg.value;
      const key = `${hit.fn.name}:${arg.kind}:${value}`;
      let idx = state.hoistTemps.get(key);
      if (idx === undefined) {
        idx = state.addLocal(`$hoist${state.locals.length}`, type);
        emitExpression(arg, env, ctx, tools, state, hit.fn.params[0].type);
        state.body.push({ op: hit.fn.op });
        state.body.push({ op: "local.set", index: idx });
        state.hoistTemps.set(key, idx);
      }
      state.hoisted.set(expr, idx);
      return;
    }
  }
  for (const key of ["left", "right", "expr", "object", "index", "cond", "init", "value", "length"]) {
    if (expr[key] && typeof expr[key] === "object") hoistExpr(expr[key], assigned, ctx, state, env, tools);
  }
  if (Array.isArray(expr.args)) {
    for (const arg of expr.args) hoistExpr(arg.kind === "LabeledArg" ? arg.value : arg, assigned, ctx, state, env, tools);
  }
  if (Array.isArray(expr.elements)) {
    for (const el of expr.elements) hoistExpr(el, assigned, ctx, state, env, tools);
  }
}

function hoistWhileInvariants(stmt, state, env, ctx, tools) {
  const assigned = new Set();
  collectAssigned(stmt.body.stmts, assigned);
  state.hoistTemps = new Map();
  hoistExpr(stmt.cond, assigned, ctx, state, env, tools);
  for (const s of stmt.body?.stmts ?? []) {
    if (s.kind === "While" || s.kind === "For") continue;
    for (const key of ["expr", "init", "value", "cond"]) hoistExpr(s[key], assigned, ctx, state, env, tools);
  }
}

function isUnitIncrement(stmt, name) {
  if (stmt.kind === "Update" && stmt.target?.kind === "Ident" && stmt.target.name === name) {
    if (stmt.op === "++") return true;
    if (stmt.op === "+=" && stmt.value?.kind === "IntLit" && stmt.value.value === 1) return true;
  }
  if (stmt.kind !== "Assign" || stmt.target?.kind !== "Ident" || stmt.target.name !== name) return false;
  const v = stmt.value;
  return (
    v?.kind === "Binary" &&
    v.op === "+" &&
    v.left?.kind === "Ident" &&
    v.left.name === name &&
    v.right?.kind === "IntLit" &&
    v.right.value === 1
  );
}

function cannotUnroll(stmt, name, counter) {
  if (!stmt) return false;
  if (["While", "For", "Match", "Let", "Break", "Continue", "Return"].includes(stmt.kind)) return true;
  if ((stmt.kind === "Assign" || stmt.kind === "Update") && stmt.target?.kind === "Ident" && stmt.target.name === name) {
    if (!isUnitIncrement(stmt, name)) return true;
    counter.n++;
  }
  if (stmt.thenBlock?.stmts?.some((s) => cannotUnroll(s, name, counter))) return true;
  if (stmt.elseBlock) {
    const elseStmts = stmt.elseBlock.kind === "Block" ? stmt.elseBlock.stmts : [stmt.elseBlock];
    if (elseStmts.some((s) => cannotUnroll(s, name, counter))) return true;
  }
  if (stmt.body?.stmts?.some((s) => cannotUnroll(s, name, counter))) return true;
  return false;
}

function emitUnrolledWhile(stmt, ctxx, state) {
  const cond = stmt.cond;
  if (cond?.kind !== "Binary" || (cond.op !== "<" && cond.op !== "<=")) return false;
  if (cond.left?.kind !== "Ident") return false;
  const name = cond.left.name;
  if (cond.right?.kind === "Ident" && cond.right.name === name) return false;
  if (cond.right?.kind !== "IntLit" && cond.right?.kind !== "Ident") return false;
  const counter = { n: 0 };
  if (stmt.body.stmts.some((s) => cannotUnroll(s, name, counter))) return false;
  if (counter.n !== 1) return false;

  const { body, labelStack, loops } = state;
  const { emitExpr, checkBlock, expectedReturn } = ctxx;
  body.push({ op: "block" });
  pushLabel(state, "break");
  body.push({ op: "loop" });
  pushLabel(state, "continue");
  loops.push({ breakIdx: labelStack.length - 2, continueIdx: labelStack.length - 1 });
  for (let step = 0; step < 4; step++) {
    emitExpr(cond);
    body.push({ op: "i32.eqz" });
    body.push({ op: "br_if", depth: 1 });
    checkBlock(stmt.body, expectedReturn);
  }
  body.push({ op: "br", depth: 0 });
  body.push({ op: "end" });
  body.push({ op: "end" });
  loops.pop();
  popLabel(state);
  popLabel(state);
  return true;
}

const UNROLL_WHILE = false;

function emitPlainWhile(stmt, ctxx, state) {
  const { body, labelStack, loops } = state;
  body.push({ op: "block" });
  pushLabel(state, "break");
  body.push({ op: "loop" });
  pushLabel(state, "continue");
  const loop = { breakIdx: labelStack.length - 2, continueIdx: labelStack.length - 1 };
  loops.push(loop);
  ctxx.emitExpr(stmt.cond);
  body.push({ op: "i32.eqz" }, { op: "br_if", depth: 1 });
  ctxx.checkBlock(stmt.body, ctxx.expectedReturn);
  body.push({ op: "br", depth: 0 }, { op: "end" }, { op: "end" });
  loops.pop();
  popLabel(state);
  popLabel(state);
  return loop;
}

/**
 * Test the condition once before the loop and again at the bottom, so each
 * iteration takes one branch instead of two. `continue` leaves the inner
 * block and reaches the test.
 */
function emitRotatedWhile(stmt, ctxx, state) {
  const { body, labelStack, loops } = state;
  body.push({ op: "block" });
  pushLabel(state, "break");
  ctxx.emitExpr(stmt.cond);
  body.push({ op: "i32.eqz" }, { op: "br_if", depth: 0 });
  body.push({ op: "loop" });
  pushLabel(state, "loop");
  body.push({ op: "block" });
  pushLabel(state, "continue");
  const loop = { breakIdx: labelStack.length - 3, continueIdx: labelStack.length - 1 };
  loops.push(loop);
  ctxx.checkBlock(stmt.body, ctxx.expectedReturn);
  loops.pop();
  popLabel(state);
  body.push({ op: "end" });
  ctxx.emitExpr(stmt.cond);
  body.push({ op: "br_if", depth: 0 }, { op: "end" }, { op: "end" });
  popLabel(state);
  popLabel(state);
  return loop;
}

/**
 * Emits a statement, and marks its instructions with its line, so a panic or
 * trap can say where it happened. The library's own lines are not marked:
 * its instructions count as the line that called it.
 */
function emitStmt(stmt, ctxx) {
  const { body, ctx } = ctxx;
  const start = body.length;
  const result = emitStmtCode(stmt, ctxx);
  const line = stmt.span?.line;
  if (!line || ctx.currentModule === STD_MODULE || ctx.currentModule === ARENA_MODULE) return result;
  // Only the file's name: a module should not carry the path it was built in.
  const file = stmt.span.file ? stmt.span.file.split(/[\\/]/).pop() : null;
  for (let i = start; i < body.length; i++) {
    if (body[i].line === undefined) {
      body[i].line = line;
      body[i].col = stmt.span.col;
      if (file) body[i].file = file;
    }
  }
  return result;
}

function emitStmtCode(stmt, ctxx) {
  const {
    body,
    env,
    ctx,
    tools,
    implicitResult,
    declared,
    expectedReturn,
    addLocal,
    localIndex,
    mutableLocals,
    typeExpr,
    emitExpr,
    checkBlock,
    labelStack,
    loops,
    hoisted,
    resolve,
    fnState,
  } = ctxx;
  const state = {
    fnState,
    addLocal,
    localIndex,
    locals: ctxx.locals,
    mutableLocals,
    body,
    labelStack,
    loops,
    hoisted,
  };

  switch (stmt.kind) {
    case "Let": {
      if (stmt.names) {
        // let (q, r) = divmod(a, b)
        const initT = typeExpr(stmt.init);
        const n = stmt.names.length;
        if (initT.kind !== "tuple" || initT.elements.length !== n) {
          err(`let (${stmt.names.join(", ")}) needs a tuple of ${n} values, got ${typeName(initT)}`, stmt.init.span);
        }
        emitExpr(stmt.init, initT);
        const indices = stmt.names.map((name, i) => {
          if (name === "_") return null;
          if (declared.has(name) || stmt.names.indexOf(name) !== i) err(`redeclaration of '${name}'`, stmt.span);
          return addLocal(name, initT.elements[i], !!stmt.mutable, stmt.span);
        });
        for (let i = n - 1; i >= 0; i--) body.push(indices[i] === null ? { op: "drop" } : { op: "local.set", index: indices[i] });
        stmt.names.forEach((name, i) => {
          if (name === "_") return;
          env.types.set(name, initT.elements[i]);
          declared.add(name);
        });
        break;
      }
      if (declared.has(stmt.name)) err(`redeclaration of '${stmt.name}'`, stmt.span);
      if (stmt.init.kind === "Lambda" && !env.types.has(stmt.name) && freeNames(stmt.init).has(stmt.name) && !lookupName(stmt.name, env, ctx)) {
        err(`a lambda cannot call itself by the name it is being given; write a named fn ${stmt.name}(...) instead`, stmt.init.span);
      }
      const annotation = stmt.type ? resolve(stmt.type) : null;
      const initT = typeExpr(stmt.init, annotation);
      const t = annotation ?? initT;
      noteType(ctx, stmt.nameSpan, { name: stmt.name, type: typeName(t), decl: stmt.type ? "typed" : "let" });
      if (initT.kind === "void") err("initializer must produce a value", stmt.init.span);
      if (stmt.type && !isAssignable(initT, t)) {
        err(`let type ${typeName(t)} != init ${typeName(initT)}${conversionHint(initT, t)}`, stmt.span);
      }
      emitExpr(stmt.init, t);
      if (stmt.mutable && fnState.boxedNames.has(stmt.name) && t.kind !== "tuple") {
        // A lambda uses this variable: keep it in a box both can reach.
        body.push({ op: "struct.new", typeIdx: tools.ensureBoxHeap(t) });
        const idx = addLocal(stmt.name, asNullable(boxType(t)), true, stmt.span);
        fnState.boxedLocals.add(idx);
        env.types.set(stmt.name, t);
        declared.add(stmt.name);
        body.push({ op: "local.set", index: idx });
        break;
      }
      if (t.kind === "tuple") {
        const base = ctxx.locals.length;
        t.elements.forEach((e, i) => addLocal(`${stmt.name}.${i}`, e, !!stmt.mutable, stmt.span));
        for (let i = t.elements.length - 1; i >= 0; i--) body.push({ op: "local.set", index: base + i });
        localIndex.set(stmt.name, base);
        mutableLocals.set(stmt.name, !!stmt.mutable);
        env.types.set(stmt.name, t);
        declared.add(stmt.name);
        break;
      }
      const idx = addLocal(stmt.name, t, !!stmt.mutable, stmt.span);
      if (tools.optimize && !stmt.mutable && (t.kind === "i32" || t.kind === "memview")) {
        const value = constValue(stmt.init, env, ctx, state);
        if (value !== null) fnState.constLocals.set(idx, value);
      }
      if (tools.optimize && !stmt.mutable && (t.kind === "i32" || t.kind === "i64") &&
          nonNegative(stmt.init, env, ctx, tools, state)) {
        fnState.nonNegLocals.add(idx);
      }
      env.types.set(stmt.name, t);
      declared.add(stmt.name);
      body.push({ op: "local.set", index: idx });
      break;
    }
    case "Update": {
      subscriptAsIndex(stmt.target, env, ctx);
      emitUpdate(stmt, env, ctx, tools, state);
      break;
    }
    case "Assign": {
      if (stmt.target.kind === "TupleLit") {
        emitTupleAssign(stmt, ctxx, state);
        break;
      }
      if (stmt.target.kind === "Member" && /^[0-9]+$/.test(stmt.target.name) && stmt.target.object.kind === "Ident" &&
          env.types.get(stmt.target.object.name)?.kind === "tuple") {
        const name = stmt.target.object.name;
        if (!mutableLocals.get(name)) err(`'${name}' is not mutable — did you mean \`mut ${name}\`?`, stmt.span);
        const ft = typeExpr(stmt.target);
        const vt = typeExpr(stmt.value, ft);
        if (!isAssignable(vt, ft)) err(`assign type mismatch: ${typeName(vt)} into ${typeName(ft)}${conversionHint(vt, ft)}`, stmt.span);
        emitExpr(stmt.value, ft);
        body.push({ op: "local.set", index: localIndex.get(name) + Number(stmt.target.name) });
        break;
      }
      subscriptAsIndex(stmt.target, env, ctx);
      if (stmt.target.kind === "GlobalRef" || (stmt.target.kind === "Ident" && lookupName(stmt.target.name, env, ctx)?.kind === "var") || (stmt.target.kind === "Member" && stmt.target.object.kind === "Ident" && moduleRecord(stmt.target.object.name, env, ctx))) {
        const rec = assignableVar(stmt.target, env, ctx);
        const vt = typeExpr(stmt.value, rec.type);
        if (!isAssignable(vt, rec.type)) err(`assign type mismatch: ${typeName(vt)} into ${typeName(rec.type)}${conversionHint(vt, rec.type)}`, stmt.span);
        emitExpr(stmt.value, rec.type);
        body.push({ op: "global.set", gid: rec.gid });
        break;
      }
      if (stmt.target.kind === "Ident") {
        const hit = lookupName(stmt.target.name, env, ctx);
        if (hit?.kind === "const") err(`cannot assign to const '${stmt.target.name}'`, stmt.span);
        if (!env.types.has(stmt.target.name)) err(`undefined '${stmt.target.name}'`, stmt.span);
        if (!mutableLocals.get(stmt.target.name)) {
          err(
            `'${stmt.target.name}' is not mutable — did you mean \`mut ${stmt.target.name}\`?`,
            stmt.target.span ?? stmt.span
          );
        }
        const t = env.types.get(stmt.target.name);
        const vt = typeExpr(stmt.value, t);
        if (!isAssignable(vt, t)) err(`assign type mismatch: ${typeName(vt)} into ${typeName(t)}${conversionHint(vt, t)}`, stmt.span);
        if (fnState.boxedLocals.has(localIndex.get(stmt.target.name))) {
          body.push({ op: "local.get", index: localIndex.get(stmt.target.name) });
          emitExpr(stmt.value, t);
          body.push({ op: "struct.set", typeIdx: tools.ensureBoxHeap(t), fieldIdx: 0 });
          break;
        }
        emitExpr(stmt.value, t);
        if (t.kind === "tuple") {
          const base = localIndex.get(stmt.target.name);
          for (let i = t.elements.length - 1; i >= 0; i--) body.push({ op: "local.set", index: base + i });
          break;
        }
        body.push({ op: "local.set", index: localIndex.get(stmt.target.name) });
        break;
      }
      if (stmt.target.kind === "Index") {
        rejectConstTableWrite(stmt.target, env, ctx);
        const objT = typeExpr(stmt.target.object);
        if (isNullable(objT)) err("index through nullable requires if let or ??. Unwrap it or provide a fallback before indexing.", stmt.span);
        if (objT.kind === "struct" && !enumOf(objT, ctx)) {
          // xs[i] = v is xs.set(i, v).
          if (!indexMethod(objT, "set", ctx)) err(`${typeName(objT)} has no set method, so xs[i] = v cannot store into it`, stmt.span);
          const call = becomeMethodCall({ span: stmt.span }, stmt.target.object, "set", [stmt.target.index, stmt.value]);
          return emitStmt({ kind: "ExprStmt", expr: call, span: stmt.span }, { ...ctxx, implicitResult: false });
        }
        checkIndex(stmt.target.index, env, ctx, tools);
        if (isLinearView(objT)) {
          const el = memViewElementType(objT);
          const vt = typeExpr(stmt.value, el);
          if (!isAssignable(vt, el)) err(`index assign type mismatch: ${typeName(vt)} into ${typeName(el)}${conversionHint(vt, el)}`, stmt.span);
          emitMemViewStore(objT, stmt.target.object, stmt.target.index, stmt.value, env, ctx, tools, state);
          break;
        }
        if (objT.kind !== "array") err("can only assign to array or memory view index", stmt.span);
        const vt = typeExpr(stmt.value, objT.element);
        if (!isAssignable(vt, objT.element)) err(`index assign type mismatch: ${typeName(vt)} into ${typeName(objT.element)}${conversionHint(vt, objT.element)}`, stmt.span);
        const typeIdx = tools.ensureArrayHeap(objT.element);
        emitExpr(stmt.target.object);
        emitExpr(stmt.target.index);
        emitExpr(stmt.value, objT.element);
        body.push({ op: "array.set", typeIdx });
        break;
      }
      if (stmt.target.kind === "Member") {
        const objT = typeExpr(stmt.target.object);
        if (isNullable(objT) || objT.kind !== "struct") err("bad field assign", stmt.span);
        const s = ctx.structs.get(objT.name);
        const fieldIdx = s.fields.findIndex((f) => f.name === stmt.target.name);
        if (fieldIdx < 0) err(`no field '${stmt.target.name}'`, stmt.span);
        const heap = tools.heapTypes[tools.ensureStructHeap(objT.name)];
        heap.fields[fieldIdx].mutable = true;
        const ft = s.fields[fieldIdx].type;
        const vt = typeExpr(stmt.value, ft);
        if (!isAssignable(vt, ft)) err(`field assign type mismatch: ${typeName(vt)} into ${typeName(ft)}${conversionHint(vt, ft)}`, stmt.span);
        emitExpr(stmt.target.object);
        emitExpr(stmt.value, ft);
        body.push({
          op: "struct.set",
          typeIdx: tools.ensureStructHeap(objT.name),
          fieldIdx,
        });
        break;
      }
      err("invalid assignment target", stmt.span);
      break;
    }
    case "Return": {
      if (stmt.value) {
        const t = typeExpr(stmt.value, expectedReturn);
        if (!isAssignable(t, expectedReturn)) {
          err(`return ${typeName(t)} but expected ${typeName(expectedReturn)}${conversionHint(t, expectedReturn)}`, stmt.span);
        }
        if (emitTailReturn(stmt.value, ctxx, state)) return true;
        if (emitBranchedReturn(stmt.value, ctxx, state)) return true;
        emitExpr(stmt.value, expectedReturn);
      } else if (expectedReturn.kind !== "void") {
        err("missing return value", stmt.span);
      }
      emitReturn(state);
      return true;
    }
    case "Break": {
      if (!loops.length) err("break outside loop", stmt.span);
      const loop = loops[loops.length - 1];
      loop.hasBreak = true;
      body.push({ op: "br", depth: branchDepth(state, loop.breakIdx) });
      break;
    }
    case "Continue": {
      if (!loops.length) err("continue outside loop", stmt.span);
      const loop = loops[loops.length - 1];
      body.push({ op: "br", depth: branchDepth(state, loop.continueIdx) });
      break;
    }
    case "ExprStmt": {
      const t = typeExpr(stmt.expr, implicitResult ? expectedReturn : null);
      if (implicitResult && isAssignable(t, expectedReturn)) {
        if (emitTailReturn(stmt.expr, ctxx, state)) return true;
        if (emitBranchedReturn(stmt.expr, ctxx, state)) return true;
        emitExpr(stmt.expr, expectedReturn);
        emitReturn(state);
        return true;
      }
      if (implicitResult && t.kind !== "void") {
        // The last line gives the function's result, but of another type.
        err(`this function gives ${typeName(expectedReturn)}, but its last line is ${typeName(t)}${conversionHint(t, expectedReturn)}`, stmt.expr.span ?? stmt.span);
      }
      emitExpr(stmt.expr, implicitResult ? expectedReturn : null);
      if (t.kind === "tuple") t.elements.forEach(() => body.push({ op: "drop" }));
      else if (t.kind !== "void") body.push({ op: "drop" });
      // panic(...) does not come back, so nothing after it needs a value.
      if (stmt.expr.kind === "Call" && stmt.expr.callee.kind === "Ident" && lookupName(stmt.expr.callee.name, env, ctx)?.fn?.name === "panic") return true;
      break;
    }
    case "If": {
      if (typeExpr(stmt.cond).kind !== "bool") err("if condition must be bool", stmt.cond.span);
      emitExpr(stmt.cond);
      body.push({ op: "if", result: null });
      pushLabel(state, "if");
      const thenReturns = checkBlock(stmt.thenBlock, expectedReturn);
      body.push({ op: "else" });
      const elseReturns = emitElse(stmt.elseBlock, ctxx);
      body.push({ op: "end" });
      popLabel(state);
      if (stmt.cond.kind === "BoolLit") return stmt.cond.value ? thenReturns : elseReturns;
      return thenReturns && elseReturns;
    }
    case "IfLet": {
      const initT = typeExpr(stmt.init);
      if (!isNullable(initT)) err("if let expects a nullable value", stmt.init.span);
      const inner = initT.inner;
      const tmp = addLocal(`$iflet${ctxx.locals.length}`, initT, true);
      emitExpr(stmt.init, initT);
      body.push({ op: "local.set", index: tmp });
      body.push({ op: "local.get", index: tmp });
      body.push({ op: "ref.is_null" });
      body.push({ op: "i32.eqz" });
      body.push({ op: "if", result: null });
      pushLabel(state, "if");
      const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
      const bindStorage =
        refNeedsInit(inner) ? asNullable(inner) : inner;
      const bindIdx = addLocal(stmt.name, bindStorage, false, stmt.span);
      env.types.set(stmt.name, inner);
      body.push({ op: "local.get", index: tmp });
      body.push({ op: "local.set", index: bindIdx });
      const thenReturns = checkBlock(stmt.thenBlock, expectedReturn, [stmt.name]);
      restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
      body.push({ op: "else" });
      const elseReturns = emitElse(stmt.elseBlock, ctxx);
      body.push({ op: "end" });
      popLabel(state);
      return thenReturns && elseReturns;
    }
    case "While": {
      if (tools.optimize) hoistWhileInvariants(stmt, state, env, ctx, tools);
      if (typeExpr(stmt.cond).kind !== "bool") err("while condition must be bool", stmt.cond.span);
      if (tools.optimize && UNROLL_WHILE && emitUnrolledWhile(stmt, ctxx, state)) break;
      const loop = tools.optimize ? emitRotatedWhile(stmt, ctxx, state) : emitPlainWhile(stmt, ctxx, state);
      return stmt.cond.kind === "BoolLit" && stmt.cond.value && !loop.hasBreak;
    }
    case "For": {
      if (stmt.header.kind === "range") {
        emitForRange(stmt, ctxx, state);
      } else {
        emitForEach(stmt, ctxx, state);
      }
      break;
    }
    case "Match": {
      const subject = checkMatch(stmt, env, ctx, tools);
      const tmp = addLocal(`$match${ctxx.locals.length}`, subject, true);
      emitExpr(stmt.expr);
      body.push({ op: "local.set", index: tmp });
      body.push({ op: "block" });
      pushLabel(state, "match");
      let armsReturn = true;
      for (const arm of stmt.arms) {
        const always = !arm.guard && arm.patterns.some(isCatchAll);
        if (always) {
          const returns = withArm(arm, tmp, subject, env, ctx, tools, state, () => checkBlock(arm.body, expectedReturn));
          armsReturn &&= returns;
          body.push({ op: "br", depth: 0 });
          break;
        }
        emitArmTest(arm, tmp, subject, env, ctx, tools, state);
        body.push({ op: "if", result: null });
        pushLabel(state, "if");
        const returns = withArm(arm, tmp, subject, env, ctx, tools, state, () => checkBlock(arm.body, expectedReturn));
        armsReturn &&= returns;
        body.push({ op: "br", depth: 1 }); // exit match
        body.push({ op: "end" });
        popLabel(state);
      }
      body.push({ op: "end" });
      popLabel(state);
      return armsReturn && matchIsExhaustive(stmt.arms, subject, ctx);
    }
    default:
      err(`unknown stmt ${stmt.kind}`, stmt.span);
  }
}

// Calls to a function with mut parameters are expanded in place when
// optimizing and the body is small; otherwise they are real calls.
const MUT_EXPAND_MAX_NODES = 400;

function expandsAtCall(fn, state, tools) {
  if (fn.inline) return true;
  if (!fn.hasMut || !tools.optimize) return false;
  const { fnState } = state;
  if (fnState.self === fn.name || fnState.inlining.includes(fn.name)) return false;
  fn.nodeCount ??= countNodes(fn.node.body);
  return fn.nodeCount <= MUT_EXPAND_MAX_NODES;
}

// A call that passes a lambda straight to a small function is expanded in
// place when optimizing, and each call of the lambda becomes its body: no
// closure and no indirect call. The function may only call the parameter.
const LAMBDA_EXPAND_MAX_NODES = 300;

function inlinableLambdas(fn, call, receiver, state, tools) {
  if (!tools.optimize || !state.fnState || !fn.node?.body || fn.extern || fn.builtin) return null;
  const { fnState } = state;
  if (!call.args.some((arg) => arg.kind === "Lambda" || (arg.kind === "Ident" && fnState.inlineLambdas?.has(state.localIndex.get(arg.name))))) return null;
  if (fnState.self === fn.name || fnState.inlining.includes(fn.name)) return null;
  fn.nodeCount ??= countNodes(fn.node.body);
  if (fn.nodeCount > LAMBDA_EXPAND_MAX_NODES) return null;
  const offset = receiver ? 1 : 0;
  const names = new Set();
  const isLambda = (arg) => arg.kind === "Lambda" || (arg.kind === "Ident" && fnState.inlineLambdas?.has(state.localIndex.get(arg.name)));
  call.args.forEach((arg, i) => {
    const param = fn.params[i + offset];
    if (isLambda(arg) && !param.mutable && param.type.kind === "func" && onlyCalled(fn.node.body, param.name)) names.add(param.name);
  });
  return names.size ? names : null;
}

/**
 * True if name is called in block, and otherwise only passed straight to
 * another call: never stored or used by a lambda, and never declared again.
 * (A lambda that is never called is compiled on its own, so it is checked.)
 */
function onlyCalled(block, name) {
  let ok = true;
  let called = false;
  const visit = (node, callOperand = false) => {
    if (!ok || !node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((x) => visit(x, callOperand));
    // Passed on, it is either expanded there too or made into a closure: checked either way.
    if (node.kind === "Ident" && node.name === name) {
      if (callOperand) called = true;
      else ok = false;
    }
    if (node.kind === "Lambda" && freeNames(node).has(name)) ok = false;
    // Anything else with the name (a let, a loop variable, a binding) may hide it; play safe.
    if (node.kind !== "Ident" && node.kind !== "Member" && (node.name === name || node.indexName === name || node.bindings?.includes(name))) ok = false;
    for (const [key, value] of Object.entries(node)) {
      if (key === "span" || !value || typeof value !== "object") continue;
      visit(value, node.kind === "Call" && (key === "callee" || key === "args"));
    }
  };
  visit(block);
  return ok && called;
}

function countNodes(node) {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) return node.reduce((n, x) => n + countNodes(x), 0);
  let n = node.kind ? 1 : 0;
  for (const [key, value] of Object.entries(node)) {
    if (key !== "span" && value && typeof value === "object") n += countNodes(value);
  }
  return n;
}

function mutArgLocal(arg, fn, taken, state) {
  const local = arg.target.name;
  if (state.fnState?.boxedLocals?.has(state.localIndex.get(local))) {
    err(`'${local}' is used by a lambda, so it cannot be passed as mut; copy it into another local first`, arg.span);
  }
  if (!state.mutableLocals.get(local)) {
    err(`'${local}' is not mutable — did you mean \`mut ${local}\`?`, arg.target.span);
  }
  const index = state.localIndex.get(local);
  if (taken.includes(index)) err(`'${local}' is passed to two mut parameters of ${fn.shortName || fn.name}`, arg.span);
  return index;
}

/** `(a, b) = (b, a)`: the right side is computed in full, then stored. */
function emitTupleAssign(stmt, ctxx, state) {
  const { env, body, typeExpr, emitExpr, mutableLocals, localIndex } = ctxx;
  const targets = stmt.target.elements;
  const types = targets.map((tg) => {
    if (tg.kind !== "Ident") err("each place in (a, b) = ... must be a mut local or _", tg.span);
    if (tg.name === "_") return null;
    if (!env.types.has(tg.name)) err(`undefined '${tg.name}'`, tg.span);
    if (!mutableLocals.get(tg.name)) err(`'${tg.name}' is not mutable — did you mean \`mut ${tg.name}\`?`, tg.span);
    const t = env.types.get(tg.name);
    if (t.kind === "tuple") err("a tuple cannot hold another tuple", tg.span);
    return t;
  });
  const hint = types.every(Boolean) ? { kind: "tuple", elements: types } : null;
  const vt = typeExpr(stmt.value, hint);
  if (vt.kind !== "tuple" || vt.elements.length !== targets.length) {
    err(`assigning ${targets.length} places needs a tuple of ${targets.length} values, got ${typeName(vt)}`, stmt.value.span);
  }
  types.forEach((t, i) => {
    if (t && !isAssignable(vt.elements[i], t)) err(`assign type mismatch: ${typeName(vt.elements[i])} into ${typeName(t)}`, targets[i].span);
  });
  emitExpr(stmt.value, hint ?? vt);
  for (let i = targets.length - 1; i >= 0; i--) {
    const index = types[i] ? localIndex.get(targets[i].name) : null;
    if (index !== null && state.fnState?.boxedLocals?.has(index)) {
      // A variable a lambda shares: through its box.
      const held = state.addLocal(`$val${state.locals.length}`, types[i], true);
      body.push({ op: "local.set", index: held }, { op: "local.get", index }, { op: "local.get", index: held });
      body.push({ op: "struct.set", typeIdx: ctxx.tools.ensureBoxHeap(types[i]), fieldIdx: 0 });
      continue;
    }
    body.push(index !== null ? { op: "local.set", index } : { op: "drop" });
  }
}

/** The type both sides of assert_eq share: a number, bool, string, or plain enum. */
export function assertEqType(expr, env, ctx, tools) {
  if (expr.args.length !== 2) err("assert_eq takes the actual value and the expected one", expr.span);
  let t = typeOfExpr(expr.args[0], env, ctx, tools);
  const other = typeOfExpr(expr.args[1], env, ctx, tools, t);
  if (t.kind === "i32" && isInt(other) && expr.args[0].kind === "IntLit") t = other;
  if (!typeEquals(t, other)) err(`assert_eq compares two values of one type, got ${typeName(t)} and ${typeName(other)}${conversionHint(other, t)}`, expr.span);
  if (!(isNumeric(t) || t.kind === "bool" || t.kind === "string" || t.kind === "enum")) {
    err(`assert_eq works on numbers, bool, string, and plain enums, not ${typeName(t)}`, expr.span);
  }
  return t;
}

/** A call to a std library function; lowering adds the function when used. */
function stdCall(name) {
  return { op: "call", func: `${STD_MODULE}.${name}` };
}

/** The value, if any, is on the stack. */
function emitReturn(state) {
  const target = state.fnState?.inlineReturn;
  if (!target) {
    const tail = state.fnState?.tail;
    if (tail?.acc != null) {
      state.body.push({ op: "local.get", index: tail.acc }, { op: tail.wasmOp });
    }
    for (const index of state.fnState?.mutResults ?? []) state.body.push({ op: "local.get", index });
    state.body.push({ op: "return" });
    return;
  }
  if (target.result !== null) {
    for (const index of [...target.result].reverse()) state.body.push({ op: "local.set", index });
  }
  state.body.push({ op: "br", depth: branchDepth(state, target.labelIdx) });
}

// Associative, commutative integer operators an accumulator can collect.
const ACC_OPS = { "+": "add", "*": "mul", "&": "and", "|": "or", "^": "xor" };
const ACC_IDENTITY = { "+": 0, "*": 1, "&": -1, "|": 0, "^": 0 };

function selfCallOf(expr, self, ctx) {
  if (expr?.kind !== "Call" || expr.callee.kind !== "Ident") return null;
  const hit = lookupName(expr.callee.name, null, ctx);
  return hit?.kind === "func" && hit.fn === self && expr.args.every((a) => a.kind !== "MutArg") ? expr : null;
}

/** Only literals, names, and arithmetic: nothing a call could change or observe. */
function isPlainValue(node) {
  if (!node) return false;
  switch (node.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "Ident":
      return true;
    case "Unary":
      return isPlainValue(node.expr);
    case "Binary":
      return node.op !== "/" && node.op !== "%" && isPlainValue(node.left) && isPlainValue(node.right);
    default:
      return false;
  }
}

function hasMutArg(node) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(hasMutArg);
  if (node.kind === "MutArg") return true;
  return Object.entries(node).some(([k, v]) => k !== "span" && hasMutArg(v));
}

/**
 * How a returned expression ends in a self call: { call } for a plain tail
 * call, or { call, other, op } when the other operand of + * & | ^ can go
 * into an accumulator first. Evaluation order must not change:
 * `other op self(args)` already evaluates other first, and in
 * `self(args) op other`, other may only read locals and literals, which the
 * call cannot change.
 */
function tailShape(expr, self, ctx) {
  if (selfCallOf(expr, self, ctx)) return { call: expr };
  if (expr?.kind !== "Binary" || !Object.hasOwn(ACC_OPS, expr.op)) return null;
  const right = selfCallOf(expr.right, self, ctx);
  if (right) return { call: right, other: expr.left, op: expr.op };
  const left = selfCallOf(expr.left, self, ctx);
  if (left && isPlainValue(expr.right) && !hasMutArg(left)) return { call: left, other: expr.right, op: expr.op };
  return null;
}

function planTailRecursion(fn, self, returnType, ctx) {
  if (!self || returnType.kind === "void" || fn.params.some((p) => p.mutable)) return null;
  const saved = ctx.currentModule;
  ctx.currentModule = fn.moduleName || ctx.entryModule;
  const shapes = [];
  const visit = (stmts, last) => {
    stmts.forEach((st, i) => {
      if (st.kind === "Return" && st.value) shapes.push(tailShape(st.value, self, ctx));
      if (last && i === stmts.length - 1 && st.kind === "ExprStmt") shapes.push(tailShape(st.expr, self, ctx));
      for (const b of [st.thenBlock, st.elseBlock, st.body, ...(st.arms ?? []).map((a) => a.body)]) {
        if (b) visit(b.kind === "Block" ? b.stmts : [b], false);
      }
    });
  };
  visit(fn.body.stmts, true);
  ctx.currentModule = saved;
  const found = shapes.filter(Boolean);
  if (!found.length) return null;
  const ops = new Set(found.filter((s) => s.op).map((s) => s.op));
  if (ops.size > 1) return null;
  const op = ops.size ? [...ops][0] : null;
  if (op && !isInt(returnType)) return null;
  return { self, op, wasmOp: op ? `${wasmKind(returnType)}.${ACC_OPS[op]}` : null };
}

/** Emit a planned tail call as a jump. False when expr has another shape. */
function emitTailReturn(expr, ctxx, state) {
  const tail = state.fnState?.tail;
  if (!tail || state.fnState.inlineReturn) return false;
  const shape = tailShape(expr, tail.self, ctxx.ctx);
  if (!shape || (shape.op && shape.op !== tail.op)) return false;
  const { body } = state;
  ctxx.typeExpr(expr, ctxx.expectedReturn);
  if (shape.op) {
    ctxx.emitExpr(shape.other, ctxx.expectedReturn);
    body.push({ op: "local.get", index: tail.acc }, { op: tail.wasmOp }, { op: "local.set", index: tail.acc });
  }
  const temps = shape.call.args.map((arg, i) => {
    const { type } = tail.params[i];
    const index = state.addLocal(`$tailArg${state.locals.length}`, type, true);
    ctxx.emitExpr(arg, type);
    body.push({ op: "local.set", index });
    return index;
  });
  temps.forEach((index, i) => {
    body.push({ op: "local.get", index }, { op: "local.set", index: tail.params[i].index });
  });
  body.push({ op: "br", depth: branchDepth(state, tail.labelIdx) });
  return true;
}

/**
 * return if c then Some(x) else None: each side returns on its own, so the
 * struct each one makes goes straight out. Once the function is expanded
 * into its caller, the optimizer can then keep the fields in locals.
 */
function emitBranchedReturn(expr, ctxx, state) {
  const { tools, ctx } = ctxx;
  if (!tools.optimize || expr.kind !== "IfExpr" || !expr.else) return false;
  const t = ctxx.typeExpr(expr, ctxx.expectedReturn);
  const def = t.kind === "struct" ? ctx.structs.get(t.name) : null;
  if (!def?.enum || def.unitEnum || nullReps.has(def.name)) return false;
  const { body } = state;
  const side = (value) => {
    if (emitTailReturn(value, ctxx, state) || emitBranchedReturn(value, ctxx, state)) return;
    ctxx.emitExpr(value, ctxx.expectedReturn);
    emitReturn(state);
  };
  ctxx.emitExpr(expr.cond);
  body.push({ op: "if", result: null });
  pushLabel(state, "if");
  side(expr.then);
  body.push({ op: "else" });
  side(expr.else);
  body.push({ op: "end" });
  popLabel(state);
  body.push({ op: "unreachable" });
  return true;
}

function emitElse(block, ctxx) {
  if (!block) return false;
  if (block.kind === "Block") return ctxx.checkBlock(block, ctxx.expectedReturn);
  return emitStmt(block, ctxx);
}

function saveBinding(env, localIndex, mutableLocals, name) {
  return {
    had: env.types.has(name),
    type: env.types.has(name) ? env.types.get(name) : null,
    local: localIndex.has(name) ? localIndex.get(name) : null,
    mut: mutableLocals.has(name) ? mutableLocals.get(name) : null,
  };
}

function restoreBinding(env, localIndex, mutableLocals, name, saved) {
  if (saved.had) {
    env.types.set(name, saved.type);
    localIndex.set(name, saved.local);
    mutableLocals.set(name, saved.mut);
  } else {
    env.types.delete(name);
    localIndex.delete(name);
    mutableLocals.delete(name);
  }
}

// Branching out of the body on continue still runs the loop's increment.
/** `extra`: blocks opened between the loop and its body. */
function emitForBody(stmt, ctxx, state, sliceRange = null, extra = 0) {
  const { body, labelStack, loops } = state;
  body.push({ op: "block" });
  pushLabel(state, "continue");
  loops.push({ breakIdx: labelStack.length - 3 - extra, continueIdx: labelStack.length - 1, sliceRange });
  const bindings = [stmt.name];
  if (stmt.header.indexName) bindings.push(stmt.header.indexName);
  ctxx.checkBlock(stmt.body, ctxx.expectedReturn, bindings);
  loops.pop();
  popLabel(state);
  body.push({ op: "end" });
}

// A nonnegative literal start and an exclusive length bound prove direct
// indexing. len - k covers offsets through k, while len / stride covers all
// fields in a complete record: i * stride + offset, offset < stride.
function getSliceRange(stmt, ctxx) {
  const { start, end } = stmt.header;
  if (!ctxx.tools.optimize || nonNegativeLiteral(start) === null) return null;
  const adjustsBound = end.kind === "Binary" && (end.op === "-" || end.op === "/");
  const adjustment = adjustsBound ? nonNegativeLiteral(end.right) : 0;
  if (adjustment === null || (adjustsBound && end.op === "/" && adjustment === 0)) return null;
  const length = adjustsBound ? end.left : end;
  if (length.kind !== "Member" || length.name !== "len" ||
      length.object.kind !== "Ident") return null;
  const name = length.object.name;
  if (name === stmt.name || ctxx.env.types.get(name)?.kind !== "memslice" ||
      ctxx.mutableLocals.get(name)) return null;
  const assigned = new Set();
  collectAssigned(stmt.body.stmts, assigned);
  if (assigned.has(stmt.name)) return null;
  const stride = adjustsBound && end.op === "/" ? adjustment : 1;
  const maxOffset = adjustsBound && end.op === "/" ? stride - 1 : adjustment;
  return { sliceLocal: ctxx.localIndex.get(name), stride, maxOffset };
}

// Full unrolling of `for i in A..B` when A and B are known and the counter
// picks const-table entries or linear-memory slots. Those then become
// literals and fixed offsets, as in Clang's output for the same loops.
const UNROLL_MAX_TRIPS = 64;
const UNROLL_BUDGET = 8000;

/** Rough code size after expansion: mut-parameter calls and known nested loops count in full. */
function astSize(node, ctxx, state, seen = new Set()) {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) return node.reduce((n, x) => n + astSize(x, ctxx, state, seen), 0);
  let n = node.kind ? 1 : 0;
  if (node.kind === "Call" && node.callee?.kind === "Ident") {
    const fn = ctxx.ctx.funcs.get(node.callee.name);
    if ((fn?.inline || fn?.hasMut) && !seen.has(fn.name)) {
      seen.add(fn.name);
      n += astSize(fn.node.body, ctxx, state, seen);
      seen.delete(fn.name);
    }
  }
  let factor = 1;
  if (node.kind === "For" && node.header?.kind === "range") {
    const a = constValue(node.header.start, ctxx.env, ctxx.ctx, state);
    const b = constValue(node.header.end, ctxx.env, ctxx.ctx, state);
    if (a !== null && b !== null && b > a) factor = b - a;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "span" || key === "type" || key === "elementType") continue;
    if (value && typeof value === "object") n += (key === "body" ? factor : 1) * astSize(value, ctxx, state, seen);
  }
  return n;
}

/** True if a break or continue in these statements would target this loop. */
function exitsLoop(stmts) {
  for (const st of stmts) {
    if (st.kind === "Break" || st.kind === "Continue") return true;
    if (st.kind === "While" || st.kind === "For") continue;
    const blocks = [st.thenBlock, st.elseBlock, st.body, ...(st.arms ?? []).map((a) => a.body)];
    for (const b of blocks) {
      if (!b) continue;
      if (exitsLoop(b.kind === "Block" ? b.stmts : [b])) return true;
    }
  }
  return false;
}

function mentions(node, names) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((x) => mentions(x, names));
  if (node.kind === "Ident" && names.has(node.name)) return true;
  return Object.entries(node).some(([key, value]) => key !== "span" && mentions(value, names));
}

const ADDRESS_BUILTINS = /^(load|store)_/;

/**
 * True if the counter (or a name computed from it) selects a const-table
 * entry, a view or slice element, or a load/store address. Views declared
 * inside the body count too.
 */
function indexesWith(stmts, names, ctxx) {
  const views = new Set();
  const isView = (name) => views.has(name) || isLinearView(ctxx.env.types.get(name) ?? { kind: "" });
  const visitExpr = (node) => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(visitExpr);
    if (node.kind === "Index" && mentions(node.index, names) && node.object.kind === "Ident" &&
        (isView(node.object.name) || constTableOf(node.object, ctxx.env, ctxx.ctx))) return true;
    if (node.kind === "Call" && node.callee.kind === "Ident" && ADDRESS_BUILTINS.test(node.callee.name) &&
        node.args.length && mentions(node.args[0], names)) return true;
    return Object.entries(node).some(([k, v]) => k !== "span" && visitExpr(v));
  };
  const visit = (list) => list.some((st) => {
    if (st.kind === "Let" && st.init?.kind === "Call" && st.init.callee.kind === "Ident" &&
        /^view_/.test(st.init.callee.name)) views.add(st.name);
    if (visitExpr([st.expr, st.init, st.value, st.cond, st.target, st.header])) return true;
    return [st.thenBlock, st.elseBlock, st.body].some((b) => b && visit(b.kind === "Block" ? b.stmts : [b]));
  });
  return visit(stmts);
}

/** The counter, plus `let` names computed from it, in statement order. */
function counterNames(stmts, name) {
  const names = new Set([name]);
  const visit = (list) => {
    for (const st of list) {
      if (st.kind === "Let" && !st.mutable && mentions(st.init, names)) names.add(st.name);
      for (const b of [st.thenBlock, st.elseBlock, st.body]) {
        if (b) visit(b.kind === "Block" ? b.stmts : [b]);
      }
    }
  };
  visit(stmts);
  return names;
}

function tryUnrollRange(stmt, ctxx, state) {
  const { body, env, ctx, addLocal, localIndex, mutableLocals, fnState } = ctxx;
  const first = constValue(stmt.header.start, env, ctx, state);
  const last = constValue(stmt.header.end, env, ctx, state);
  if (first === null || last === null) return false;
  const step = stmt.header.step ? constValue(stmt.header.step, env, ctx, state) : 1;
  if (!step) return false;
  const values = [];
  for (let k = first; step > 0 ? k < last || (stmt.header.inclusive && k === last) : k > last || (stmt.header.inclusive && k === last); k += step) {
    values.push(k);
    if (values.length > UNROLL_MAX_TRIPS) return false;
  }
  const trips = values.length;
  if (trips < 1) return false;
  if (exitsLoop(stmt.body.stmts)) return false;
  const assigned = new Set();
  collectAssigned(stmt.body.stmts, assigned);
  if (assigned.has(stmt.name)) return false;
  if (astSize(stmt.body, ctxx, state) * trips > UNROLL_BUDGET) return false;
  if (!indexesWith(stmt.body.stmts, counterNames(stmt.body.stmts, stmt.name), ctxx)) return false;

  const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const idx = addLocal(stmt.name, tyI32(), false, stmt.span);
  env.types.set(stmt.name, tyI32());
  for (const k of values) {
    body.push({ op: "i32.const", value: k }, { op: "local.set", index: idx });
    fnState.constLocals.set(idx, k);
    ctxx.checkBlock(stmt.body, ctxx.expectedReturn, [stmt.name]);
  }
  fnState.constLocals.delete(idx);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
  return true;
}

function emitForRange(stmt, ctxx, state) {
  const { body, env, addLocal, localIndex, mutableLocals, typeExpr, emitExpr } = ctxx;
  const { start, end } = stmt.header;
  if (typeExpr(start).kind !== "i32" || typeExpr(end).kind !== "i32") {
    err("for range expects i32", stmt.span);
  }
  const step = rangeStep(stmt, ctxx, state);
  if (ctxx.tools.optimize && tryUnrollRange(stmt, ctxx, state)) return;
  if (step !== 1 || stmt.header.inclusive) {
    emitSteppedRange(stmt, ctxx, state, step);
    return;
  }
  const sliceRange = getSliceRange(stmt, ctxx);
  const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const endLocal = addLocal(`$end${ctxx.locals.length}`, tyI32(), false);
  emitExpr(start);
  emitExpr(end);
  body.push({ op: "local.set", index: endLocal });
  const idx = addLocal(stmt.name, tyI32(), true, stmt.span);
  env.types.set(stmt.name, tyI32());
  body.push({ op: "local.set", index: idx });
  const rotate = ctxx.tools.optimize;
  if (rotate && nonNegative(start, env, ctxx.ctx, ctxx.tools, state)) {
    // The counter runs from start up to end, so it stays non-negative
    // unless the body assigns it.
    const assigned = new Set();
    collectAssigned(stmt.body.stmts, assigned);
    if (!assigned.has(stmt.name)) ctxx.fnState.nonNegLocals.add(idx);
  }
  body.push({ op: "block" });
  pushLabel(state, "break");
  if (rotate) {
    // Check once on entry, then at the bottom of each iteration.
    body.push({ op: "local.get", index: idx }, { op: "local.get", index: endLocal });
    body.push({ op: "i32.ge_s" }, { op: "br_if", depth: 0 });
  }
  body.push({ op: "loop" });
  pushLabel(state, "loop");
  if (!rotate) {
    body.push({ op: "local.get", index: idx });
    body.push({ op: "local.get", index: endLocal });
    body.push({ op: "i32.ge_s" });
    body.push({ op: "br_if", depth: 1 });
  }
  if (sliceRange) sliceRange.indexLocal = idx;
  emitForBody(stmt, ctxx, state, sliceRange);
  body.push({ op: "local.get", index: idx });
  body.push({ op: "i32.const", value: 1 });
  body.push({ op: "i32.add" });
  if (rotate) {
    body.push({ op: "local.tee", index: idx }, { op: "local.get", index: endLocal });
    body.push({ op: "i32.lt_s" }, { op: "br_if", depth: 0 });
  } else {
    body.push({ op: "local.set", index: idx });
    body.push({ op: "br", depth: 0 });
  }
  body.push({ op: "end" });
  body.push({ op: "end" });
  popLabel(state);
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
}

/** The step of a `for` range: 1, or the constant after `by`. */
function rangeStep(stmt, ctxx, state) {
  const step = stmt.header.step;
  if (!step) return 1;
  if (ctxx.typeExpr(step).kind !== "i32") err("the step after by must be an i32", step.span);
  const value = constValue(step, ctxx.env, ctxx.ctx, state);
  if (value === null || value === 0) err("the step after by must be a constant other than 0, such as 2 or -1", step.span);
  return value;
}

/**
 * `for i in a..b by s` and `a..=b`. The loop stops before the counter would
 * pass the end, comparing the distance left instead of the next value, so
 * a range that ends near the largest i32 does not overflow.
 */
function emitSteppedRange(stmt, ctxx, state, step) {
  const { body, env, addLocal, localIndex, mutableLocals, emitExpr } = ctxx;
  const { start, end, inclusive } = stmt.header;
  const up = step > 0;
  const size = Math.abs(step);
  const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const endLocal = addLocal(`$end${ctxx.locals.length}`, tyI32(), false);
  emitExpr(start);
  emitExpr(end);
  body.push({ op: "local.set", index: endLocal });
  const idx = addLocal(stmt.name, tyI32(), true, stmt.span);
  env.types.set(stmt.name, tyI32());
  body.push({ op: "local.set", index: idx });
  if (ctxx.tools.optimize) {
    const assigned = new Set();
    collectAssigned(stmt.body.stmts, assigned);
    const bound = up ? start : end;
    if (!assigned.has(stmt.name) && nonNegative(bound, env, ctxx.ctx, ctxx.tools, state)) ctxx.fnState.nonNegLocals.add(idx);
  }
  body.push({ op: "block" });
  pushLabel(state, "break");
  // Skip the loop when the range is empty.
  body.push({ op: "local.get", index: idx }, { op: "local.get", index: endLocal });
  body.push({ op: up ? (inclusive ? "i32.gt_s" : "i32.ge_s") : (inclusive ? "i32.lt_s" : "i32.le_s") });
  body.push({ op: "br_if", depth: 0 });
  body.push({ op: "loop" });
  pushLabel(state, "loop");
  emitForBody(stmt, ctxx, state, null);
  // Stop when the distance left is smaller than one step (or equal, when
  // the end itself is excluded).
  const [a, b] = up ? [endLocal, idx] : [idx, endLocal];
  body.push({ op: "local.get", index: a }, { op: "local.get", index: b }, { op: "i32.sub" });
  body.push({ op: "i32.const", value: size }, { op: inclusive ? "i32.lt_u" : "i32.le_u" });
  body.push({ op: "br_if", depth: 1 });
  body.push({ op: "local.get", index: idx }, { op: "i32.const", value: step }, { op: "i32.add" });
  body.push({ op: "local.set", index: idx }, { op: "br", depth: 0 });
  body.push({ op: "end" });
  popLabel(state);
  body.push({ op: "end" });
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
}

/**
 * for x in xs, where xs is a struct with a len field and a get method (a
 * List): for i in 0..xs.len, x = xs.get(i). len is read each time round,
 * so values pushed in the loop are visited too.
 */
/**
 * for k in m, for k, v in m: a Map's keys, or keys and values, in the order
 * they were first set. The loop walks the entries, skipping removed ones.
 */
function emitForEachMap(stmt, iterT, ctxx, state) {
  const { body, env, ctx, tools, addLocal, localIndex, mutableLocals, emitExpr } = ctxx;
  const def = ctx.structs.get(iterT.name);
  const [keyT, valueT] = def.typeArgs;
  const span = stmt.header.iter.span;
  const named = (prefix, type, mutable) => {
    const name = `${prefix}${ctxx.locals.length}`;
    const index = addLocal(name, type, mutable);
    env.types.set(name, type);
    return { index, ident: () => ({ kind: "Ident", name, span }) };
  };
  const map = named("$map", iterT, false);
  const i = named("$i", tyI32(), true);
  emitExpr(stmt.header.iter);
  body.push({ op: "local.set", index: map.index }, { op: "i32.const", value: 0 }, { op: "local.set", index: i.index });
  const field = (name) => ({ kind: "Member", object: map.ident(), name, span });
  const at = (name) => ({ kind: "Index", object: field(name), index: i.ident(), span });
  const emit = (expr) => {
    typeOfExpr(expr, env, ctx, tools);
    emitExpression(expr, env, ctx, tools, state);
  };

  // With two names the first is the key: for k, v in m.
  const keyName = stmt.header.indexName ?? stmt.name;
  const valueName = stmt.header.indexName ? stmt.name : null;
  const savedKey = saveBinding(env, localIndex, mutableLocals, keyName);
  const savedValue = valueName ? saveBinding(env, localIndex, mutableLocals, valueName) : null;
  const keyLocal = addLocal(keyName, keyT, false, stmt.span);
  const valueLocal = valueName ? addLocal(valueName, valueT, false, stmt.span) : null;

  body.push({ op: "block" });
  pushLabel(state, "break");
  body.push({ op: "loop" });
  pushLabel(state, "loop");
  body.push({ op: "local.get", index: i.index });
  emit(field("_count"));
  body.push({ op: "i32.ge_s" }, { op: "br_if", depth: 1 });
  // A removed entry: on to the next.
  body.push({ op: "block" });
  pushLabel(state, "skip");
  emit(at("_alive"));
  body.push({ op: "i32.eqz" }, { op: "br_if", depth: 0 });
  emit(at("_keys"));
  body.push({ op: "local.set", index: keyLocal });
  if (valueName) {
    emit(at("_values"));
    body.push({ op: "local.set", index: valueLocal });
  }
  env.types.set(keyName, keyT);
  if (valueName) env.types.set(valueName, valueT);
  emitForBody(stmt, ctxx, state, null, 1);
  body.push({ op: "end" });
  popLabel(state);

  body.push({ op: "local.get", index: i.index }, { op: "i32.const", value: 1 }, { op: "i32.add" }, { op: "local.set", index: i.index });
  body.push({ op: "br", depth: 0 }, { op: "end" }, { op: "end" });
  popLabel(state);
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, keyName, savedKey);
  if (valueName) restoreBinding(env, localIndex, mutableLocals, valueName, savedValue);
}

function emitForEachStruct(stmt, iterT, ctxx, state) {
  const { body, env, ctx, tools, addLocal, localIndex, mutableLocals, emitExpr } = ctxx;
  const def = ctx.structs.get(iterT.name);
  if (def.template?.name === "$std.Map") return emitForEachMap(stmt, iterT, ctxx, state);
  if (def.template?.name === "$std.Set") {
    // A Set's values are the keys of the Map inside it.
    if (stmt.header.indexName) err("for over a Set gives one value at a time: for v in s", stmt.header.iter.span);
    const iter = { kind: "Member", object: stmt.header.iter, name: "_m", span: stmt.header.iter.span };
    return emitForEachMap({ ...stmt, header: { ...stmt.header, iter } }, def.fields.find((f) => f.name === "_m").type, ctxx, state);
  }
  const lenField = def.fields.find((f) => f.name === "len");
  const get = indexMethod(iterT, "get", ctx);
  if (!lenField || lenField.type.kind !== "i32" || !get || get.params.length !== 2) {
    err(`for-in over ${typeName(iterT)} needs a len: i32 field and a get(i: i32) method`, stmt.header.iter.span);
  }
  const span = stmt.header.iter.span;
  const named = (prefix, type, mutable) => {
    const name = `${prefix}${ctxx.locals.length}`;
    const index = addLocal(name, type, mutable);
    env.types.set(name, type);
    return { index, ident: () => ({ kind: "Ident", name, span }) };
  };
  const list = named("$list", iterT, false);
  const i = named("$i", tyI32(), true);
  emitExpr(stmt.header.iter);
  body.push({ op: "local.set", index: list.index }, { op: "i32.const", value: 0 }, { op: "local.set", index: i.index });

  const indexName = stmt.header.indexName;
  const savedVal = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const savedIdx = indexName ? saveBinding(env, localIndex, mutableLocals, indexName) : null;
  const element = get.returnType;
  const valLocal = addLocal(stmt.name, element, false, stmt.span);
  let indexLocal = null;
  if (indexName) indexLocal = addLocal(indexName, tyI32(), false, stmt.span);

  body.push({ op: "block" });
  pushLabel(state, "break");
  body.push({ op: "loop" });
  pushLabel(state, "loop");
  body.push({ op: "local.get", index: i.index });
  emitExpression({ kind: "Member", object: list.ident(), name: "len", span }, env, ctx, tools, state);
  body.push({ op: "i32.ge_s" }, { op: "br_if", depth: 1 });
  if (indexLocal != null) body.push({ op: "local.get", index: i.index }, { op: "local.set", index: indexLocal });
  const call = becomeMethodCall({ span }, list.ident(), "get", [i.ident()]);
  typeOfExpr(call, env, ctx, tools);
  emitExpression(call, env, ctx, tools, state);
  body.push({ op: "local.set", index: valLocal });
  // The loop's own names are visible only in its body.
  env.types.set(stmt.name, element);
  if (indexName) env.types.set(indexName, tyI32());

  emitForBody(stmt, ctxx, state);

  body.push({ op: "local.get", index: i.index }, { op: "i32.const", value: 1 }, { op: "i32.add" }, { op: "local.set", index: i.index });
  body.push({ op: "br", depth: 0 }, { op: "end" }, { op: "end" });
  popLabel(state);
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, savedVal);
  if (indexName) restoreBinding(env, localIndex, mutableLocals, indexName, savedIdx);
}

function emitForEach(stmt, ctxx, state) {
  const { body, env, addLocal, localIndex, mutableLocals, typeExpr, emitExpr } = ctxx;
  const iterT = typeExpr(stmt.header.iter);
  if (iterT.kind === "struct" && !enumOf(iterT, ctxx.ctx)) return emitForEachStruct(stmt, iterT, ctxx, state);
  const isSlice = iterT.kind === "memslice";
  const isText = iterT.kind === "string";
  if (iterT.kind !== "array" && !isSlice && !isText) err("for-in expects an array, slice, or string", stmt.header.iter.span);
  const element = isSlice ? memViewElementType(iterT) : isText ? tyI32() : iterT.element;
  const arrLocal = addLocal(`$arr${ctxx.locals.length}`, iterT, false);
  const iLocal = addLocal(`$i${ctxx.locals.length}`, tyI32(), true);
  emitExpr(stmt.header.iter);
  body.push({ op: "local.set", index: arrLocal });
  body.push({ op: "i32.const", value: 0 });
  body.push({ op: "local.set", index: iLocal });

  const indexName = stmt.header.indexName;
  const savedVal = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const savedIdx = indexName ? saveBinding(env, localIndex, mutableLocals, indexName) : null;

  const valLocal = addLocal(stmt.name, element, false, stmt.span);
  env.types.set(stmt.name, element);
  let indexLocal = null;
  if (indexName) {
    indexLocal = addLocal(indexName, tyI32(), false, stmt.span);
    env.types.set(indexName, tyI32());
  }

  body.push({ op: "block" });
  pushLabel(state, "break");
  body.push({ op: "loop" });
  pushLabel(state, "loop");

  body.push({ op: "local.get", index: iLocal });
  body.push({ op: "local.get", index: arrLocal });
  if (isSlice) emitSliceLength(body);
  else if (isText) body.push({ op: "call_import", importKey: "wasm:js-string.length" });
  else body.push({ op: "array.len" });
  body.push({ op: "i32.ge_s" });
  body.push({ op: "br_if", depth: 1 });

  if (indexLocal != null) {
    body.push({ op: "local.get", index: iLocal });
    body.push({ op: "local.set", index: indexLocal });
  }
  body.push({ op: "local.get", index: arrLocal });
  if (isSlice) {
    body.push({ op: "i32.wrap_i64" }, { op: "local.get", index: iLocal });
    body.push({ op: "i32.const", value: memViewStride(iterT) }, { op: "i32.mul" }, { op: "i32.add" });
    emitViewLoad(iterT, body, 0);
  } else if (isText) {
    body.push({ op: "local.get", index: iLocal });
    body.push({ op: "call_import", importKey: "wasm:js-string.charCodeAt" });
  } else {
    body.push({ op: "local.get", index: iLocal });
    body.push({ op: "array.get", typeIdx: ctxx.tools.ensureArrayHeap(element) });
  }
  body.push({ op: "local.set", index: valLocal });

  emitForBody(stmt, ctxx, state);

  body.push({ op: "local.get", index: iLocal });
  body.push({ op: "i32.const", value: 1 });
  body.push({ op: "i32.add" });
  body.push({ op: "local.set", index: iLocal });
  body.push({ op: "br", depth: 0 });
  body.push({ op: "end" });
  body.push({ op: "end" });
  popLabel(state);
  popLabel(state);

  restoreBinding(env, localIndex, mutableLocals, stmt.name, savedVal);
  if (indexName) restoreBinding(env, localIndex, mutableLocals, indexName, savedIdx);
}
