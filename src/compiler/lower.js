/** From checked functions to the Wasm module: heap types, imports, helpers the compiler writes, and each function's body. */
import { TABLES_MEMORY } from "./memories.js";
import { TypeError, typeError as err, resolveAstType, typeName, tupleBoxName, flatTypes, tyI32, tyVoid, tyExtern, isWide, wasmKind, isNullable, unwrapNullable, asNullable, refNeedsInit, reprType, variantHeapName } from "./types.js";
import { typeOfExpr, noteType } from "./check-expressions.js";
import { optimizeFunctions } from "./optimize.js";
import { useTailCalls } from "./tail-calls.js";
import { ARENA_MODULE } from "./arena.js";
import { STD_MODULE } from "./std.js";
import { closureName } from "../wasm/heap-types.js";
import { IMM, OP_LIST } from "../wasm/ops.js";
import { I, OP } from "./ins.js";
import { boundaryWasmType, hostWasmParam, hostWasmResult, JS_MATH_ONE, JS_MATH_TWO } from "./analyze.js";
import { checkGenericBodies, checkPendingBounds, combinedError, compile } from "./compile.js";
import { addValueLocal, boxName, capturedMutNames, emitExpression, popLabel, pushLabel, setValueLocal, unboxTuple } from "./emit-expr.js";
import { ACC_IDENTITY, emitStmt, notMutable, planTailRecursion } from "./emit-stmt.js";

/** JavaScript string builtins (the `wasm:js-string` module), imported when used. */
export const JS_STRING_IMPORTS = [
  ["equals", ["externref", "externref"], ["i32"]],
  ["compare", ["externref", "externref"], ["i32"]],
  ["length", ["externref"], ["i32"]],
  ["charCodeAt", ["externref", "i32"], ["i32"]],
  ["codePointAt", ["externref", "i32"], ["i32"]],
  ["substring", ["externref", "i32", "i32"], ["ref_extern"]],
  ["fromCharCode", ["i32"], ["ref_extern"]],
  ["fromCodePoint", ["i32"], ["ref_extern"]],
].map(([name, params, results]) => ({ module: "wasm:js-string", name, params, results, builtin: true }));

export function lower(program, ctx, optimize, checkOnly = false) {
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
    // A split enum: each variant with values extends the struct of the tag.
    const variants = s.enum?.split ? s.enum.variants.filter((v) => v.fields.length) : [];
    for (const v of variants) {
      heapIndex.set(`struct:${variantHeapName(name, v.name)}`, heapTypes.length);
      heapTypes.push({
        kind: "struct",
        name: variantHeapName(name, v.name),
        supertype: idx,
        final: true,
        // The tag and the shared values, as in the enum's struct, then the variant's own.
        fields: [...s.fields, ...v.fields.filter((f) => f.slot >= s.fields.length)].map((f) => ({ name: f.name, type: f.type, mutable: false })),
      });
    }
    // A field's type must have its heap type too, even if nothing else
    // makes one: a struct nobody builds can still name Option[i32].
    for (const f of s.fields) ensureTypeHeap(f.type);
    for (const v of variants) for (const f of v.fields) ensureTypeHeap(f.type);
    return idx;
  };
  /** The struct of a split enum's variant. */
  const ensureVariantHeap = (name, variant) => {
    ensureStructHeap(name);
    return heapIndex.get(`struct:${variantHeapName(name, variant)}`);
  };

  // A const table's array is read-only, so V8 may keep its reads in registers.
  const ensureArrayHeap = (element, readonly = false) => {
    const key = `${readonly ? "constarray" : "array"}:${typeName(element)}`;
    if (heapIndex.has(key)) return heapIndex.get(key);
    const idx = heapTypes.length;
    heapIndex.set(key, idx);
    heapTypes.push({ kind: "array", name: key, element, mutable: !readonly });
    ensureTypeHeap(element);
    return idx;
  };

  const ensureTypeHeap = (type) => {
    const inner = unwrapNullable(reprType(type));
    if (inner.kind === "array") ensureArrayHeap(inner.element);
    if (inner.kind === "func") ensureClosureHeap(inner);
    if (inner.kind === "struct" && ctx.structs.has(inner.name)) ensureStructHeap(inner.name);
    if (inner.kind === "tuple") ensureTupleHeap(inner);
  };

  // A tuple held as one value: a struct of its values, which never change.
  const ensureTupleHeap = (type) => {
    const name = tupleBoxName(type);
    if (heapIndex.has(`struct:${name}`)) return heapIndex.get(`struct:${name}`);
    const idx = heapTypes.length;
    heapIndex.set(`struct:${name}`, idx);
    heapTypes.push({ kind: "struct", name, fields: type.elements.map((t, i) => ({ name: `${i}`, type: t, mutable: false })) });
    type.elements.forEach(ensureTypeHeap);
    return idx;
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
      params: [funcType, ...flatTypes(funcType.params)],
      results: flatTypes([funcType.ret]),
    });
    const baseIdx = heapTypes.length;
    heapIndex.set(base, baseIdx);
    heapTypes.push({ kind: "struct", name: closureName(funcType), fields: [{ name: "code", type: { kind: "sigref", key }, mutable: false }] });
    for (const t of [...funcType.params, funcType.ret]) ensureTypeHeap(t);
    return { baseIdx, sigIdx };
  };

  const ensureLambdaHeap = (name, funcType, captureTypes, final = false) => {
    const { baseIdx } = ensureClosureHeap(funcType);
    // A function lowered twice (see lowerFunctionBody) makes its lambdas
    // again under the same names: the entry is reused.
    const idx = heapIndex.get(`struct:${name}`) ?? heapTypes.length;
    heapIndex.set(`struct:${name}`, idx);
    heapTypes[idx] = {
      kind: "struct",
      name,
      supertype: baseIdx,
      final,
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


  // Intern string consts from top-level const defs.
  const internConst = (init) => {
    if (init.kind === "StringLit") intern(init.parts.map((p) => p.value).join(""));
    else if (init.kind === "TupleLit") init.elements.forEach(internConst);
  };
  for (const c of ctx.consts.values()) internConst(c.init);

  let funcIris = [];
  const funcIndex = new Map();
  const imports = [
    { module: "env", name: "print_str", params: ["externref"], results: [] },
    { module: "env", name: "str_i32", params: ["i32"], results: ["ref_extern"] },
    { module: "env", name: "str_i64", params: ["i64"], results: ["ref_extern"] },
    { module: "env", name: "str_f64", params: ["f64"], results: ["ref_extern"] },
    { module: "env", name: "str_f32", params: ["f32"], results: ["ref_extern"] },
    { module: "env", name: "str_bool", params: ["i32"], results: ["ref_extern"] },
    { module: "env", name: "__indy_ref_eq", params: ["externref", "externref"], results: ["i32"] },
    { module: "env", name: "__indy_panic", params: ["externref"], results: [] },
    { module: "env", name: "__indy_frem", params: ["f64", "f64"], results: ["f64"] },
    { module: "env", name: "__indy_frem32", params: ["f32", "f32"], results: ["f32"] },
    // What a caught panic says: the "indy:panic" module comes with every host.
    { module: "indy:panic", name: "message", params: ["externref"], results: ["ref_extern"] },
    {
      module: "wasm:js-string",
      name: "concat",
      params: ["externref", "externref"],
      results: ["ref_extern"],
      builtin: true,
    },
    ...JS_STRING_IMPORTS,
    // JavaScript's Math, for what Wasm has no instruction for.
    ...JS_MATH_ONE.map((name) => ({ module: "indy:math", name, params: ["f64"], results: ["f64"] })),
    ...JS_MATH_TWO.map((name) => ({ module: "indy:math", name, params: ["f64", "f64"], results: ["f64"] })),
    { module: "indy:math", name: "random", params: [], results: ["f64"] },
  ];

  for (const fn of program.funcs) {
    if (!fn.extern) continue;
    const info = ctx.funcs.get(fn.name);
    imports.push({
      module: info.importModule,
      name: fn.name,
      params: info.params.map((p) => hostWasmParam(p.type)),
      results: hostWasmResult(info.returnType),
      userExtern: true,
      async: info.async,
    });
  }

  const definedOrder = [];
  const isInline = (fn) => ctx.funcs.get(fn.name)?.inline;
  const isTemplate = (fn) => fn.typeParams || fn.ownerParams;
  for (const fn of program.funcs) {
    if (fn.extern || isInline(fn) || isTemplate(fn)) continue;
    funcIndex.set(fn.name, definedOrder.length);
    definedOrder.push(fn.name);
  }

  // Const tables read at a run-time index live in a memory of their own,
  // where a read is one load: an array read checks its index against the
  // array's length, which a load does not need when the loop proves it.
  const tableLayouts = new Map();
  const tableBytes = [];
  const tableHome = tablesHome(ctx);
  const tableBase = tableHome === "main" ? ctx.memory.initial * 65536 : 0;
  /** Where c's numbers are, or null where tables stay arrays. */
  const tableAddress = (c) => {
    if (!tableHome) return null;
    if (!tableLayouts.has(c.tableGid)) {
      const layout = tableLayout(c.table);
      while (tableBytes.length % layout.size) tableBytes.push(0);
      tableLayouts.set(c.tableGid, { ...layout, offset: tableBase + tableBytes.length, memory: tableHome === "main" ? null : TABLES_MEMORY });
      const view = new DataView(new ArrayBuffer(8));
      for (const value of c.table.values) {
        if (layout.kind === "f64") view.setFloat64(0, value, true);
        else if (layout.kind === "f32") view.setFloat32(0, value, true);
        else view.setBigInt64(0, BigInt(value), true);
        for (let i = 0; i < layout.size; i++) tableBytes.push(view.getUint8(i));
      }
    }
    return tableLayouts.get(c.tableGid);
  };

  // Functions the compiler writes itself, such as the text of an enum.
  const generated = new Set();
  const helperTools = () => ({
    intern,
    ensureStructHeap,
    ensureVariantHeap,
    ensureArrayHeap,
    ensureClosureHeap,
    ensureLambdaHeap,
    ensureBoxHeap,
    ensureTupleHeap,
    funcIndex,
    heapTypes,
    funcs: ctx.funcs,
    optimize: !!optimize,
    // An optimized build that favors small code: see SMALL in optimize.js.
    small: optimize === "size",
    helper,
    boundary,
    tableAddress,
  });

  // Function values at the JavaScript boundary. An Indy closure goes out as
  // a JS function that calls back in through the export __indy_call:<sig>;
  // a JS function comes in as a closure whose code calls the import
  // indy:fn.apply:<sig>. indy-runtime.js supplies that module.
  const extraExports = [];
  const extraRoots = [];
  const ensureImport = (im) => {
    if (!imports.some((x) => x.module === im.module && x.name === im.name)) imports.push(im);
  };
  // Final, so a lambda that captures one externref is not mistaken for it:
  // Wasm GC types with the same fields and finality are the same type.
  const jsClosure = (ft) => ensureLambdaHeap(`$jsfn:${typeName(ft)}`, ft, [tyExtern()], true);
  const boundary = {
    /** The closure on the stack, as a JS function (externref). */
    toJs(ft, state) {
      const key = typeName(ft);
      ensureImport({ module: "indy:fn", name: `wrap:${key}`, params: ["externref"], results: ["externref"] });
      const invoker = helper(`__indy_call:${key}`, [tyExtern(), ...ft.params], ft.ret, (h) => {
        const { baseIdx, sigIdx } = ensureClosureHeap(ft);
        const c = h.addLocal("c", asNullable(ft));
        h.body.push(I.get(0), I.op("any.convert_extern"), I.cast("ref.cast", baseIdx, true));
        h.body.push(I.tee(c), I.op("ref.as_non_null"));
        ft.params.forEach((_, i) => h.body.push(I.get(i + 1)));
        h.body.push(I.get(c), I.field("struct.get", baseIdx, 0), I.typed("call_ref", sigIdx));
      });
      if (!extraExports.includes(invoker)) extraExports.push(invoker);
      // A JS function that came in goes back out as itself.
      const js = jsClosure(ft);
      const held = state.addLocal(`$out${state.locals.length}`, asNullable(ft));
      state.body.push(I.tee(held), I.cast("ref.test", js, false));
      state.body.push(I.if("externref"));
      state.body.push(I.get(held), I.cast("ref.cast", js, false), I.field("struct.get", js, 1));
      state.body.push(I.else());
      state.body.push(I.get(held), I.op("extern.convert_any"), I.callImport(`indy:fn.wrap:${key}`));
      state.body.push(I.end());
    },
    /** The JS function (externref) on the stack, as a closure of type t. */
    fromJs(t, state) {
      const ft = unwrapNullable(reprType(t));
      const key = typeName(ft);
      ensureImport({ module: "indy:fn", name: `apply:${key}`, params: ["externref", ...ft.params.map(boundaryWasmType)], results: ft.ret.kind === "void" ? [] : [boundaryWasmType(ft.ret)] });
      const js = jsClosure(ft);
      const code = helper(`$jsfn.code:${key}`, [ft, ...ft.params], ft.ret, {
        sigKey: `sig:${key}`,
        build: (h) => {
          h.body.push(I.get(0), I.cast("ref.cast", js, false), I.field("struct.get", js, 1));
          ft.params.forEach((_, i) => h.body.push(I.get(i + 1)));
          h.body.push(I.callImport(`indy:fn.apply:${key}`));
        },
      });
      const held = state.addLocal(`$in${state.locals.length}`, tyExtern());
      state.body.push(I.set(held));
      const make = () => state.body.push(I.refFunc(code), I.get(held), I.typed("struct.new", js));
      if (!isNullable(reprType(t))) return make();
      const { baseIdx } = ensureClosureHeap(ft);
      state.body.push(I.get(held), I.op("ref.is_null"), I.if(t));
      state.body.push(I.refNull(baseIdx, "struct"), I.else());
      make();
      state.body.push(I.end());
    },
    /** fn as JavaScript sees it: function values as JS functions. */
    adapter(info, direction) {
      const out = direction === "export";
      const hostType = (t) => (unwrapNullable(reprType(t)).kind === "func" ? tyExtern() : t);
      const params = info.params.map((p) => (out ? hostType(p.type) : p.type));
      const ret = out ? hostType(info.returnType) : info.returnType;
      return helper(`$${direction}.${info.name}`, params, ret, (h) => {
        info.params.forEach((p, i) => {
          h.body.push(I.get(i));
          if (unwrapNullable(reprType(p.type)).kind !== "func") return;
          if (out) boundary.fromJs(p.type, h);
          else boundary.toJs(unwrapNullable(reprType(p.type)), h);
        });
        if (out) h.body.push(I.call(info.name));
        else h.body.push(I.callImport(`${info.importModule}.${info.name}`));
        if (unwrapNullable(reprType(info.returnType)).kind !== "func") return;
        if (out) boundary.toJs(unwrapNullable(reprType(info.returnType)), h);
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
      // An opaque helper is left as written: no pass rewrites it or inlines it.
      ir.opaque = build.opaque;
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
      const owner = fn.methodOf && ctx.structs.get(fn.methodOf);
      wrapped.followOn = fn.moduleName === STD_MODULE && !!ctx.failedBounds &&
        (owner?.typeArgs ?? []).some((t) => ctx.failedBounds.has(typeName(t)));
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
      if (!e.followOn) errors.push(e);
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
      if (ins.op !== OP["call"] || !libraryFns.has(ins.x)) continue;
      const fn = libraryFns.get(ins.x);
      libraryFns.delete(ins.x);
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
  // Globals that start from a computed value get it here, in the order they
  // are declared, before the host can call anything.
  const inits = program.funcs.filter((fn) => fn.globalInit);
  if (inits.length) {
    funcIris.push({
      name: "$start",
      params: [],
      returnType: tyVoid(),
      extraResults: [],
      locals: [],
      allLocals: [],
      body: inits.map((fn) => I.call(fn.name)),
    });
    extraRoots.push("$start");
  }
  const usesArena = funcIris.some((fn) => fn.name.startsWith(`${ARENA_MODULE}.`));

  // What the module exports; anything they cannot reach is dropped.
  const roots = new Set([...extraExports, ...extraRoots]);
  for (const name of definedOrder) {
    const info = ctx.funcs.get(name);
    if (info.exported) roots.add(exportAs.get(name) ?? name);
  }
  // The functions as the passes find them, for scripts/test_selfhost_passes.mjs.
  const passInput = ctx.capturePasses ? {
    functions: funcIris.map((fn) => ({ ...fn, body: fn.body.slice(), allLocals: fn.allLocals.slice(), locals: fn.allLocals.slice(fn.params.length) })),
    roots: [...roots],
    optimize: !!optimize,
    small: optimize === "size",
  } : undefined;
  if (optimize) funcIris = optimizeFunctions(funcIris, heapTypes, roots, wasmValType, { small: optimize === "size" });
  {
    funcIris = retainUsedLibraryFunctions(funcIris);
    funcIris.forEach(({ name }, index) => funcIndex.set(name, index));
  }
  useTailCalls(funcIris, heapTypes, (types) => {
    try {
      return JSON.stringify(types.map(wasmValType));
    } catch {
      return null;
    }
  });
  for (const fn of funcIris) {
    ensureTypeHeap(fn.returnType);
    for (const local of fn.allLocals) ensureTypeHeap(local.type);
  }

  for (const v of ctx.varList ?? []) ensureTypeHeap(v.type);
  const usedKeys = new Set();
  const usedGlobals = new Set();
  for (const fn of funcIris) {
    for (const ins of fn.body) {
      if (ins.op === OP["call_import"]) usedKeys.add(ins.x);
      if (ins.op === OP["global.get"]) usedGlobals.add(ins.x);
    }
  }
  const usedImports = imports.filter((im) => usedKeys.has(`${im.module}.${im.name}`));
  // A const table is also an array only where something uses it whole or
  // loops over it; its reads at an index are loads from the tables' memory.
  const tableGlobals = [];
  for (const c of ctx.consts.values()) {
    if (!c.table || !usedGlobals.has(c.tableGid)) continue;
    const typeIdx = ensureArrayHeap(c.table.element, true);
    tableGlobals.push({
      gid: c.tableGid,
      type: { ...c.table.type, readonly: true },
      mutable: false,
      literal: { kind: "array", typeIdx, element: wasmKind(c.table.element), values: c.table.values },
    });
  }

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
  // Each named memory is exported under its name, for JavaScript to read.
  for (const memory of ctx.memories?.values() ?? []) {
    if (exports.some((ex) => ex.name === memory.name)) err(`memory '${memory.name}' and an exported function share a name; rename one`, memory.span);
    exports.push({ name: memory.name, kind: "memory", index: memory.index });
  }

  // A view or slice of a named memory tagged its accesses with the memory's
  // name; here they get its index. Instructions can be shared between
  // functions, so each tagged one is replaced, not changed.
  const namedMemory = (ins) => typeof ins.x === "string" && MEMORY_KINDS.has(OP_LIST[ins.op].imm);
  const tablePages = Math.ceil(tableBytes.length / 65536);
  const tablesMemory = tableBytes.length && tableHome === "own"
    ? { name: TABLES_MEMORY, initial: tablePages, max: tablePages, hidden: true, index: 0 }
    : null;
  // In the program's own memory, the tables take pages after the ones it declares.
  const mainMemory = tableBytes.length && tableHome === "main"
    ? { ...ctx.memory, initial: ctx.memory.initial + tablePages, max: ctx.memory.max == null ? null : ctx.memory.max + tablePages }
    : ctx.memory;
  for (const fn of funcIris) {
    if (!fn.body.some(namedMemory)) continue;
    fn.body = fn.body.map((ins) => {
      if (!namedMemory(ins)) return ins;
      const memory = ins.x === TABLES_MEMORY ? tablesMemory : ctx.memories?.get(ins.x);
      if (!memory) err(`there is no memory '${ins.x}'; declare it with memory ${ins.x} 1..N`, { line: 1, col: 1 });
      const out = ins.copy();
      out.x = memory.index;
      return out;
    });
  }

  // Memory builtins used? (Atomics name their memory, so they do not count.)
  let usesMemory = false;
  for (const fn of funcIris) {
    for (const ins of fn.body) {
      if (ins.x === null && FIRST_MEMORY_OPS.has(ins.op)) {
        usesMemory = true;
        break;
      }
    }
    if (usesMemory) break;
  }
  if (usesMemory && !ctx.memory) {
    err("memory load/store used but no `memory N` declaration", { line: 1, col: 1 });
  }

  const { asyncImports, asyncExports } = suspendingExports(funcIris, usedImports, exports, inits, heapIndex);

  return {
    heapTypes,
    imports: usedImports,
    asyncImports,
    asyncExports,
    stringConsts: [...stringConsts.keys()],
    functions: funcIris,
    passInput,
    // A try_table catches what JavaScript throws, through WebAssembly.JSTag.
    tags: funcIris.some((fn) => fn.body.some((ins) => ins.op === OP["try_table"])) ? [{ module: "indy:panic", name: "tag", key: "indy:panic.tag", params: ["externref"] }] : [],
    exports,
    start: funcIris.some((fn) => fn.name === "$start") ? "$start" : null,
    memory: mainMemory,
    memories: [...(ctx.memories?.values() ?? []), ...(tablesMemory ? [tablesMemory] : [])],
    data: tableBytes.length ? [{ memory: 0, offset: tableBase, bytes: Uint8Array.from(tableBytes) }] : [],
    globals: [
      ...(usesArena ? ctx.varList : ctx.varList.filter((v) => v.moduleName !== ARENA_MODULE)),
      ...tableGlobals,
    ],
  };
}

const MEMORY_KINDS = new Set([IMM.MEMARG, IMM.MEMARG_EXACT, IMM.MEMORY, IMM.MEMORY_COPY]);
// The plain loads and stores, v128 ones included, and memory.*: the ones
// that use the first memory when they name none.
const FIRST_MEMORY_OPS = new Set(OP_LIST.filter((op) => op.imm === IMM.MEMARG || op.name === "v128.load" || op.name === "v128.store" ||
  op.imm === IMM.MEMORY || op.imm === IMM.MEMORY_COPY).map((op) => op.id));

export function retainUsedLibraryFunctions(functions) {
  const isHelper = (name) => name.startsWith(`${ARENA_MODULE}.`) || name.startsWith(`${STD_MODULE}.`) || name.startsWith("$mem_");
  const helpers = new Map(functions.filter((fn) => isHelper(fn.name)).map((fn) => [fn.name, fn]));
  const used = new Set();
  function followCalls(fn) {
    for (const ins of fn.body) {
      if (ins.op !== OP["call"] || !isHelper(ins.x) || used.has(ins.x)) continue;
      used.add(ins.x);
      followCalls(helpers.get(ins.x));
    }
  }
  for (const fn of functions) if (!isHelper(fn.name)) followCalls(fn);
  return functions.filter((fn) => !isHelper(fn.name) || used.has(fn.name));
}

export function wasmValType(t) {
  t = reprType(t);
  if (isNullable(t)) {
    const inner = t.inner;
    if (inner.kind === "struct" || inner.kind === "array" || inner.kind === "tuple") return { ref: inner, nullable: true };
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
    case "f32":
    case "f64":
      return t.kind;
    case "string":
    case "Extern":
      return "externref";
    case "struct":
    case "array":
    case "tuple":
      return { ref: t, nullable: false };
    case "void":
      return null;
    default:
      throw new TypeError(`cannot lower type ${typeName(t)}`);
  }
}

/**
 * How a const table's numbers are stored in the tables' memory: integers in
 * the fewest bytes that hold every value, read back with a load that widens
 * them, so a table of bytes takes one byte each.
 */
function tablesHome(ctx) {
  const tables = [...ctx.consts.values()].filter((c) => c.table);
  if (!tables.length) return null;
  // Every table, as if each were read, each at the widest alignment.
  const most = tables.reduce((n, c) => n + 8 + c.table.values.length * tableLayout(c.table).size, 0);
  const pages = Math.ceil(most / 65536);
  const memory = ctx.memory;
  if (!memory) return ctx.memories?.size ? null : "own";
  // A 64-bit memory takes i64 addresses; a shared one is set up again by each
  // thread's instance. There the tables stay arrays.
  if (memory.shared || memory.wide) return null;
  return memory.initial + pages <= 65536 && (memory.max == null || memory.max + pages <= 65536) ? "main" : null;
}

export function tableLayout(table) {
  const kind = wasmKind(table.element);
  if (kind === "f32" || kind === "f64") {
    const size = kind === "f64" ? 8 : 4;
    return { kind, size, shift: Math.log2(size), load: `${kind}.load` };
  }
  const bits = kind === "i64" ? 64 : 32;
  const values = table.values.map((v) => BigInt.asIntN(bits, BigInt(v)));
  const fits = (n, signed) => values.every((v) => (signed ? BigInt.asIntN(n, v) : BigInt.asUintN(n, v)) === v);
  for (const size of bits === 64 ? [1, 2, 4] : [1, 2]) {
    for (const signed of [false, true]) {
      if (fits(size * 8, signed)) return { kind, size, shift: Math.log2(size), load: `${kind}.load${size * 8}_${signed ? "s" : "u"}` };
    }
  }
  const size = bits / 8;
  return { kind, size, shift: Math.log2(size), load: `${kind}.load` };
}

/**
 * With `extern async fn`, a call can suspend the whole Wasm stack until a
 * promise settles. JavaScript must enter such a stack through
 * WebAssembly.promising, so the host needs to know which exports can reach
 * a suspending import: through direct calls, and, for a call through a
 * function value, if any function used as a value can.
 */
function suspendingExports(funcIris, imports, exports, inits, heapIndex) {
  const asyncImports = imports.filter((im) => im.async).map((im) => [im.module, im.name]);
  if (!asyncImports.length) return { asyncImports: [], asyncExports: [] };
  const waits = new Set(asyncImports.map(([module, name]) => `${module}.${name}`));
  // A call through a function value can wait when some function of that
  // signature, taken as a value somewhere, can.
  const byName = new Map(funcIris.map((fn) => [fn.name, fn]));
  const taken = new Set(funcIris.flatMap((fn) => fn.body.filter((ins) => ins.op === OP["ref.func"]).map((ins) => ins.x)));
  const signatureOf = (name) => {
    const key = byName.get(name)?.sigKey;
    return key ? heapIndex.get(key) : undefined;
  };
  const suspends = new Set();
  for (let changed = true; changed; ) {
    changed = false;
    const waitingSignatures = new Set([...taken].filter((name) => suspends.has(name)).map(signatureOf));
    for (const fn of funcIris) {
      if (suspends.has(fn.name)) continue;
      const can = fn.body.some((ins) =>
        (ins.op === OP["call_import"] && waits.has(ins.x)) ||
        ((ins.op === OP["call"] || ins.op === OP["return_call"]) && suspends.has(ins.x)) ||
        ((ins.op === OP["call_ref"] || ins.op === OP["return_call_ref"]) && (waitingSignatures.has(ins.a) || waitingSignatures.has(undefined))));
      if (can) {
        suspends.add(fn.name);
        changed = true;
      }
    }
  }
  if (suspends.has("$start")) {
    const init = inits.find((fn) => suspends.has(fn.name)) ?? inits[0];
    err("a global's starting value cannot wait for an extern async fn: compute it in a function instead", init.span ?? { line: 1, col: 1 });
  }
  const asyncExports = exports.filter((ex) => ex.kind === "func" && suspends.has(funcIris[ex.index].name)).map((ex) => ex.name);
  return { asyncImports, asyncExports };
}

export function lowerFunction(fn, ctx, tools) {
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
export function lowerFunctionBody(fn, ctx, tools) {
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

export function lowerFunctionOnce(fn, ctx, tools, boxedNames, report) {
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

  const resolve = (node) => resolveAstType(node, ctx.structs, ctx.aliases);

  // A tuple parameter is one Wasm parameter per value, as a tuple local is.
  const paramTypes = fn.params.map((p) => resolve(p.type));
  fn.params.forEach((p, i) => {
    const type = paramTypes[i];
    if (type.kind === "tuple") {
      const base = locals.length;
      type.elements.forEach((e, j) => addLocal(`${p.name}.${j}`, e, false, p.span));
      localIndex.set(p.name, base);
      mutableLocals.set(p.name, false);
    } else addLocal(p.name, type, !!p.mutable, p.span);
    noteType(ctx, p.span, { name: p.name, type: typeName(type) });
  });
  const paramCount = locals.length;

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
    // Locals whose value stays in a known range: { min, max }.
    rangeLocals: new Map(),
    self: fn.name,
    // A lambda's body: a break in it cannot reach a loop around the lambda.
    inLambda: !!fn.lambda,
    mutResults: fn.params.flatMap((p) => (p.mutable ? [localIndex.get(p.name)] : [])),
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
    body.push(I.get(0), I.cast("ref.cast", closureIdx), I.set(self));
    captures.forEach((c, i) => {
      // A tuple comes out of its box into one local per value.
      const local = { addLocal, locals, localIndex, body };
      const index = c.boxed ? addLocal(c.name, c.stored, true, fn.span) : addValueLocal(local, c.name, c.type, false, fn.span);
      env.types.set(c.name, c.type);
      body.push(I.get(self), I.field("struct.get", closureIdx, i + 1));
      if (!c.boxed) unboxTuple(c.type, tools, local);
      setValueLocal(index, c.boxed ? c.stored : c.type, body);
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
    // Only the names in env.types are put back below, so only theirs are kept:
    // localIndex also holds every hidden temporary made so far in the function.
    const localSnap = new Map([...typeSnap.keys()].map((name) => [name, localIndex.get(name)]));
    const mutSnap = new Map([...typeSnap.keys()].map((name) => [name, mutableLocals.get(name)]));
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
      inLoop: fnState.inLoop,
    };
    // The caller's loops are out of reach of break and continue here, but the
    // body still runs once per iteration.
    fnState.inLoop = saved.inLoop || saved.loops.length > 0;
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
    body.push(I.block());
    pushLabel({ labelStack }, "inline");
    fnState.inlineReturn = { labelIdx: labelStack.length - 1, result };
    checkBlock(block, resultType, bindings.map((b) => b.name), true);
    popLabel({ labelStack });
    body.push(I.end());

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
    fnState.inLoop = saved.inLoop;
    if (result !== null) {
      result.forEach((index, i) => {
        body.push(I.get(index));
        if (isRef(resultParts[i])) body.push(I.op("ref.as_non_null"));
      });
    }
  };

  // Lambdas passed straight to a function expanded here: the local that
  // stands for the parameter -> the lambda, its type, and the caller's names.
  fnState.inlineLambdas = new Map();

  // An argument's value in new locals, one per value of a tuple: the first.
  const bindArg = (name, type, arg) => {
    const base = locals.length;
    const parts = type.kind === "tuple" ? type.elements : [type];
    parts.forEach((t) => addLocal(`${name}${locals.length}`, t, false));
    emitExpr(arg, type);
    for (let i = parts.length - 1; i >= 0; i--) body.push(I.set(base + i));
    return base;
  };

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
      const index = bindArg(`$${name}.${param.name}`, param.type, arg);
      bindings.push({ name: param.name, index, type: param.type, mutable: false });
    };
    const offset = receiver ? 1 : 0;
    if (receiver) bindValue(info.params[0], receiver);
    call.args.forEach((arg, i) => {
      const param = info.params[i + offset];
      if (!param.mutable) return bindValue(param, arg);
      const local = arg.target.name;
      if (!mutableLocals.get(local)) {
        err(notMutable(local, mutableLocals), arg.target.span);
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
      const index = bindArg(`$lambda.${p.name}`, type.params[i], call.args[i]);
      return { name: p.name, index, type: type.params[i], mutable: false };
    });
    const block = lambda.body ?? { kind: "Block", stmts: [{ kind: "ExprStmt", expr: lambda.value, span: lambda.value.span }], span: lambda.span };
    // Still the lambda's own body: break and continue cannot leave it.
    const wasLambda = fnState.inLambda;
    fnState.inLambda = true;
    expandBody({ name: "lambda", block, bindings, resultType: type.ret, scope, module: scope.module, aliases: scope.aliases });
    fnState.inLambda = wasLambda;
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
  const tail = tools.optimize && !self?.inline && !paramTypes.some((t) => t.kind === "tuple") ? planTailRecursion(fn, self, returnType, ctx) : null;
  if (tail) {
    // The body runs inside a loop. A self call in return position sets the
    // parameters and jumps back; `x op self(...)` folds x into acc first.
    if (tail.op) {
      tail.acc = addLocal(`$acc${locals.length}`, returnType, true);
      body.push(I.num(`${wasmKind(returnType)}.const`, isWide(returnType) ? BigInt(ACC_IDENTITY[tail.op]) : ACC_IDENTITY[tail.op]));
      body.push(I.set(tail.acc));
    }
    tail.params = fn.params.map((p, i) => ({ index: i, type: resolve(p.type) }));
    body.push(I.loop());
    pushLabel({ labelStack }, "tail");
    tail.labelIdx = labelStack.length - 1;
    fnState.tail = tail;
  }

  const terminates = checkBlock(fn.body, returnType, fn.params.map((p) => p.name), true);
  if (tail) {
    popLabel({ labelStack });
    body.push(I.end());
  }

  // Wasm does not treat nested `return` as covering the function; keep the
  // type checker happy when every branch already returned.
  if (returnType.kind !== "void") {
    if (!terminates) err(`function '${fn.shortName || fn.name}' can exit without returning ${typeName(returnType)}`, fn.span);
    body.push(I.op("unreachable"));
  } else if (!terminates) {
    for (const index of fnState.mutResults) body.push(I.get(index));
  }

  return {
    name: fn.name,
    params: flatTypes(paramTypes),
    returnType,
    extraResults: fnState.mutResults.map((i) => locals[i].type),
    locals: locals.slice(paramCount),
    allLocals: locals,
    body,
    ...(fn.sigKey ? { sigKey: fn.sigKey } : {}),
  };
}
