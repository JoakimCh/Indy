import { parseSource } from "./parser.js";
import { linkProgram } from "./link.js";
import {
  TypeError,
  resolveAstType,
  typeEquals,
  isAssignable,
  typeName,
  tyI32,
  tyI64,
  tyF64,
  tyBool,
  tyString,
  tyVoid,
  tyExtern,
  tyStruct,
  tyArray,
  tyNullable,
  tyMemView,
  memViewStride,
  memViewElementType,
  isNumeric,
  isInt,
  isNullable,
  unwrapNullable,
  asNullable,
  canBeNullable,
  isRefType,
} from "./types.js";
import { emitWat } from "./emit_wat.js";
import { assemble } from "../wasm/assemble.js";

function err(msg, span) {
  throw new TypeError(msg, span);
}

/** Conversions the compiler emits as Wasm instructions, not host calls. */
const INTRINSICS = {
  i32_f64: { params: [tyI32()], ret: tyF64(), op: "f64.convert_i32_s" },
  i64_f64: { params: [tyI64()], ret: tyF64(), op: "f64.convert_i64_s" },
  f64_i32: { params: [tyF64()], ret: tyI32(), op: "i32.trunc_sat_f64_s" },
  f64_i64: { params: [tyF64()], ret: tyI64(), op: "i64.trunc_sat_f64_s" },
  i32_i64: { params: [tyI32()], ret: tyI64(), op: "i64.extend_i32_s" },
  i64_i32: { params: [tyI64()], ret: tyI32(), op: "i32.wrap_i64" },
};

function intrinsicSigOk(intr, params, returnType) {
  if (params.length !== intr.params.length) return false;
  for (let i = 0; i < params.length; i++) {
    if (params[i].type.kind !== intr.params[i].kind) return false;
  }
  return returnType.kind === intr.ret.kind;
}

export function compile(source, options = {}) {
  const program = linkProgram(parseSource(source), options);
  const ctx = analyze(program);
  const ir = lower(program, ctx);
  const wat = emitWat(ir);
  const bytes = assemble(ir);
  const neededEnv = ir.imports.filter((im) => im.module === "env").map((im) => im.name);
  const exportNames = ir.exports.map((e) => e.name);
  return { program, ir, wat, bytes, neededEnv, exports: exportNames };
}

function analyze(program) {
  const structs = new Map();
  for (const s of program.structs) {
    if (structs.has(s.name)) err(`duplicate struct '${s.name}'`, s.span);
    const fields = s.fields.map((f) => ({
      name: f.name,
      type: null,
      ast: f,
    }));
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
  for (const a of program.aliases) {
    if (aliases.has(a.name) || structs.has(a.name)) {
      err(`duplicate type '${a.name}'`, a.span);
    }
    // Resolve with current aliases (order matters; no forward refs).
    aliases.set(a.name, resolveAstType(a.type, structs, aliases));
  }

  for (const s of structs.values()) {
    for (const f of s.fields) {
      f.type = resolveAstType(f.ast.type, structs, aliases);
    }
  }

  const globalNS = { consts: new Map(), vars: new Map(), funcs: new Map() };
  const methods = new Map();

  const consts = new Map();
  for (const c of program.consts) {
    if (consts.has(c.name)) err(`duplicate const '${c.name}'`, c.span);
    const annotated = c.type ? resolveAstType(c.type, structs, aliases) : null;
    const initT = typeOfConstInit(c.init, annotated);
    const t = annotated ?? initT;
    if (!isAssignable(initT, t)) {
      err(`const type ${typeName(t)} != init ${typeName(initT)}`, c.span);
    }
    consts.set(c.name, {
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

  // Linear-memory builtins (require `memory N`).
  const memBuiltins = [
    ["load_i32", [{ name: "ptr", type: tyI32() }], tyI32()],
    ["store_i32", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyI32() }], tyVoid()],
    ["load_u8", [{ name: "ptr", type: tyI32() }], tyI32()],
    ["store_u8", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyI32() }], tyVoid()],
    ["load_f32", [{ name: "ptr", type: tyI32() }], tyF64()],
    ["store_f32", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyF64() }], tyVoid()],
    ["load_f64", [{ name: "ptr", type: tyI32() }], tyF64()],
    ["store_f64", [{ name: "ptr", type: tyI32() }, { name: "v", type: tyF64() }], tyVoid()],
    ["view_i32", [{ name: "ptr", type: tyI32() }], tyMemView("i32")],
    ["view_u8", [{ name: "ptr", type: tyI32() }], tyMemView("u8")],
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

  for (const fn of program.funcs) {
    if (funcs.has(fn.name) && !funcs.get(fn.name).builtin) {
      err(`duplicate function '${fn.name}'`, fn.span);
    }
    const params = fn.params.map((p) => ({
      name: p.name,
      type: resolveAstType(p.type, structs, aliases),
    }));
    const returnType = fn.returnType
      ? resolveAstType(fn.returnType, structs, aliases)
      : tyVoid();
    if (fn.extern) {
      for (const p of params) assertHostType(unwrapNullable(p.type), p.name, fn.span);
      if (returnType.kind !== "void") {
        assertHostType(unwrapNullable(returnType), "return", fn.span);
      }
    }
    const intr = INTRINSICS[fn.name];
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
      importModule: fn.importModule || "env",
      exported: !!fn.exported || fn.shortName === "main" || fn.name === "main",
      pub: !!fn.pub || !!fn.exported || fn.shortName === "main" || fn.name === "main",
      globalNs: !!fn.globalNs,
      moduleName: fn.moduleName || null,
      shortName: fn.shortName || fn.name,
      methodOf: fn.methodOf || null,
    };
    funcs.set(fn.name, info);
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
    const annotated = v.type ? resolveAstType(v.type, structs, aliases) : null;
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
    modules,
    globalNS,
    methods,
    varList,
    entryModule: program.entryModule || "main",
    currentModule: program.entryModule || "main",
  };
}

function isReservedGlobal(name) {
  return name === "print" || name === "str" || name.startsWith("memory_") || name.startsWith("load_") || name.startsWith("store_") || name.startsWith("view_");
}

function literalInit(expr, type, span) {
  if (expr.kind === "BoolLit") return { kind: "i32", value: expr.value ? 1 : 0 };
  if (expr.kind === "FloatLit") return { kind: "f64", value: expr.value };
  if (expr.kind === "StringLit") {
    return { kind: "string", value: expr.parts.map((p) => p.value).join("") };
  }
  if (expr.kind === "IntLit") {
    if (type.kind === "i64") return { kind: "i64", value: BigInt(expr.value) };
    return { kind: "i32", value: expr.value | 0 };
  }
  if (expr.kind === "Unary" && expr.op === "-" && expr.expr.kind === "IntLit") {
    if (type.kind === "i64") return { kind: "i64", value: -BigInt(expr.expr.value) };
    return { kind: "i32", value: -(expr.expr.value | 0) };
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

function currentMod(ctx) {
  if (!ctx.modules || !ctx.currentModule) return null;
  return ctx.modules.get(ctx.currentModule) ?? null;
}

function lookupName(name, env, ctx) {
  if (env?.types?.has(name)) return { kind: "local" };
  const mod = currentMod(ctx);
  if (mod?.consts.has(name)) return { kind: "const", c: mod.consts.get(name) };
  if (mod?.vars.has(name)) return { kind: "var", v: mod.vars.get(name) };
  if (mod?.funcs.has(name)) return { kind: "func", fn: mod.funcs.get(name) };
  if (mod?.structs.has(name)) return { kind: "struct", structName: mod.structs.get(name) };
  if (ctx.globalNS?.consts.has(name)) return { kind: "const", c: ctx.globalNS.consts.get(name) };
  if (ctx.globalNS?.vars.has(name)) return { kind: "var", v: ctx.globalNS.vars.get(name) };
  if (ctx.globalNS?.funcs.has(name)) return { kind: "func", fn: ctx.globalNS.funcs.get(name) };
  if (ctx.consts.has(name)) return { kind: "const", c: ctx.consts.get(name) };
  if (ctx.funcs.has(name)) {
    const fn = ctx.funcs.get(name);
    if (fn.builtin || fn.extern || !mod) return { kind: "func", fn };
  }
  return null;
}

function moduleRecord(name, env, ctx) {
  if (!ctx.modules?.has(name)) return null;
  if (env?.types?.has(name)) return null;
  return ctx.modules.get(name);
}

function visibleMember(mod, name, ctx, span) {
  const pubErr = () => err(`'${mod.name}.${name}' is private`, span);
  if (mod.funcs.has(name)) {
    const fn = mod.funcs.get(name);
    if (!fn.pub && mod.name !== ctx.currentModule) pubErr();
    return { kind: "func", fn };
  }
  if (mod.consts.has(name)) {
    const c = mod.consts.get(name);
    if (!c.pub && mod.name !== ctx.currentModule) pubErr();
    return { kind: "const", c };
  }
  if (mod.vars.has(name)) {
    const v = mod.vars.get(name);
    if (!v.pub && mod.name !== ctx.currentModule) pubErr();
    return { kind: "var", v };
  }
  if (mod.structs.has(name)) {
    const full = mod.structs.get(name);
    const s = ctx.structs.get(full);
    if (s && !s.pub && mod.name !== ctx.currentModule) pubErr();
    return { kind: "struct", structName: full };
  }
  return null;
}

function typeOfConstInit(expr, expected = null) {
  switch (expr.kind) {
    case "IntLit":
      if (expected && expected.kind === "i64") return tyI64();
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
        if (expected && expected.kind === "i64") return tyI64();
        return tyI32();
      }
      if (expr.op === "-" && expr.expr.kind === "FloatLit") return tyF64();
      err("const init must be a literal", expr.span);
      break;
    default:
      err("const init must be a literal", expr.span);
  }
}

function assertHostType(t, label, span) {
  const ok =
    t.kind === "i32" ||
    t.kind === "i64" ||
    t.kind === "f64" ||
    t.kind === "bool" ||
    t.kind === "string" ||
    t.kind === "Extern";
  if (!ok) {
    err(
      `extern ${label}: type ${typeName(t)} cannot cross the JS boundary (use i32/i64/f64/bool/string/Extern)`,
      span
    );
  }
}

function hostWasmParam(t) {
  const u = unwrapNullable(t);
  switch (u.kind) {
    case "i32":
    case "bool":
      return "i32";
    case "i64":
      return "i64";
    case "f64":
      return "f64";
    case "string":
    case "Extern":
      return "externref";
    default:
      throw new TypeError(`bad host type ${typeName(t)}`);
  }
}

function hostWasmResult(t) {
  if (t.kind === "void") return [];
  return [hostWasmParam(t)];
}

function refNeedsInit(t) {
  if (!t) return false;
  if (t.kind === "struct" || t.kind === "array") return true;
  return false;
}

function inlineSmallFunctions(funcIris) {
  const inlineable = new Set();
  for (const fn of funcIris) {
    if (fn.body.length === 0 || fn.body.length > 100) continue;
    if (refNeedsInit(fn.returnType) || fn.allLocals.some((l) => refNeedsInit(l.type))) continue;
    if (fn.body.some((ins) => ins.op === "call" && ins.func === fn.name)) continue;
    inlineable.add(fn.name);
  }
  for (let pass = 0; pass < 3; pass++) {
    for (const caller of funcIris) {
      const next = [];
      for (const ins of caller.body) {
        if (ins.op === "call" && inlineable.has(ins.func) && ins.func !== caller.name) {
          const callee = funcIris.find((f) => f.name === ins.func);
          const expanded = expandInline(caller, callee);
          if (expanded) {
            next.push(...expanded);
            continue;
          }
        }
        next.push(ins);
      }
      caller.body = next;
    }
  }
}

function expandInline(caller, callee) {
  const map = [];
  const alloc = (type) => {
    const index = caller.allLocals.length;
    caller.allLocals.push({ name: `$inl${index}`, type, mutable: true });
    caller.locals = caller.allLocals.slice(caller.params.length);
    return index;
  };
  for (const loc of callee.allLocals) map.push(alloc(loc.type));
  const retLocal = callee.returnType.kind === "void" ? null : alloc(callee.returnType);
  const seq = [];
  for (let i = callee.params.length - 1; i >= 0; i--) {
    seq.push({ op: "local.set", index: map[i] });
  }
  seq.push({ op: "block" });
  let depth = 1;
  for (const ins of callee.body) {
    if (ins.op === "block" || ins.op === "loop" || ins.op === "if") {
      depth++;
      seq.push(ins);
      continue;
    }
    if (ins.op === "end") {
      depth--;
      seq.push(ins);
      continue;
    }
    if (ins.op === "return") {
      if (retLocal != null) seq.push({ op: "local.set", index: retLocal });
      seq.push({ op: "br", depth: depth - 1 });
      continue;
    }
    if (ins.op === "local.get" || ins.op === "local.set" || ins.op === "local.tee") {
      seq.push({ ...ins, index: map[ins.index] });
      continue;
    }
    if (ins.op === "call" && ins.func === callee.name) return null;
    seq.push(ins);
  }
  seq.push({ op: "end" });
  if (retLocal != null) seq.push({ op: "local.get", index: retLocal });
  return seq;
}

function mulByConst(kind, k, scratch) {
  const bits = kind === "i64" ? 64 : 32;
  const add = `${kind}.add`;
  const sub = `${kind}.sub`;
  const shl = `${kind}.shl`;
  const con = (n) => ({ op: `${kind}.const`, value: kind === "i64" ? BigInt(n) : n | 0 });
  if (k === 0n) return [{ op: "drop" }, con(0)];
  if (k === 1n) return [];
  if (k > 1n && (k & (k - 1n)) === 0n) {
    let sh = 0;
    let v = k;
    while (v > 1n) {
      v >>= 1n;
      sh++;
    }
    if (sh >= bits) return null;
    return [con(sh), { op: shl }];
  }
  for (let sh = 1; sh < bits; sh++) {
    const p = 1n << BigInt(sh);
    if (p + 1n === k) {
      return [
        { op: "local.tee", index: scratch() },
        con(sh),
        { op: shl },
        { op: "local.get", index: scratch() },
        { op: add },
      ];
    }
    if (p - 1n === k && sh > 1) {
      return [
        { op: "local.tee", index: scratch() },
        con(sh),
        { op: shl },
        { op: "local.get", index: scratch() },
        { op: sub },
      ];
    }
  }
  return null;
}

function strengthReduce(fn) {
  const scratches = {};
  const scratchIdx = (kind) => {
    if (scratches[kind] == null) {
      scratches[kind] = fn.allLocals.length;
      fn.allLocals.push({ name: `$mul_${kind}`, type: { kind }, mutable: true });
      fn.locals = fn.allLocals.slice(fn.params.length);
    }
    return scratches[kind];
  };
  const out = [];
  const body = fn.body;
  for (let i = 0; i < body.length; i++) {
    const a = body[i];
    const b = body[i + 1];
    if (a?.op === "i32.const" && b?.op === "i32.mul") {
      const repl = mulByConst("i32", BigInt(a.value | 0), () => scratchIdx("i32"));
      if (repl) {
        out.push(...repl);
        i++;
        continue;
      }
    }
    if (a?.op === "i64.const" && b?.op === "i64.mul") {
      const repl = mulByConst("i64", BigInt(a.value), () => scratchIdx("i64"));
      if (repl) {
        out.push(...repl);
        i++;
        continue;
      }
    }
    out.push(a);
  }
  fn.body = out;
}

function lower(program, ctx) {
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
    return idx;
  };

  for (const name of ctx.structs.keys()) ensureStructHeap(name);

  // Intern string consts from top-level const defs.
  for (const c of ctx.consts.values()) {
    if (c.init.kind === "StringLit") {
      const text = c.init.parts.map((p) => p.value).join("");
      intern(text);
    }
  }

  const funcIris = [];
  const funcIndex = new Map();
  const imports = [
    { module: "env", name: "print_str", params: ["externref"], results: [] },
    { module: "env", name: "str_i32", params: ["i32"], results: ["ref_extern"] },
    { module: "env", name: "str_i64", params: ["i64"], results: ["ref_extern"] },
    { module: "env", name: "str_f64", params: ["f64"], results: ["ref_extern"] },
    { module: "env", name: "str_bool", params: ["i32"], results: ["ref_extern"] },
    {
      module: "wasm:js-string",
      name: "concat",
      params: ["externref", "externref"],
      results: ["ref_extern"],
      builtin: true,
    },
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
  for (const fn of program.funcs) {
    if (fn.extern) continue;
    funcIndex.set(fn.name, definedOrder.length);
    definedOrder.push(fn.name);
  }

  for (const fn of program.funcs) {
    if (fn.extern) continue;
    funcIris.push(
      lowerFunction(fn, ctx, {
        intern,
        ensureStructHeap,
        ensureArrayHeap,
        funcIndex,
        importIndex,
        heapTypes,
        funcs: ctx.funcs,
      })
    );
  }

  inlineSmallFunctions(funcIris);
  for (const fn of funcIris) strengthReduce(fn);

  const usedKeys = new Set();
  for (const fn of funcIris) {
    for (const ins of fn.body) {
      if (ins.op === "call_import") usedKeys.add(ins.importKey);
    }
  }
  const usedImports = imports.filter((im) => usedKeys.has(`${im.module}.${im.name}`));

  const exports = [];
  for (const name of definedOrder) {
    const info = ctx.funcs.get(name);
    if (info.exported) {
      exports.push({ name, kind: "func", index: funcIndex.get(name) });
    }
  }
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
          ins.op.startsWith("f32.") ||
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
    globals: ctx.varList ?? [],
  };
}

function wasmValType(t) {
  if (isNullable(t)) {
    const inner = t.inner;
    if (inner.kind === "struct" || inner.kind === "array") return { ref: inner, nullable: true };
    if (inner.kind === "string" || inner.kind === "Extern") return "externref";
  }
  switch (t.kind) {
    case "i32":
    case "bool":
    case "memview":
      return "i32";
    case "i64":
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
  ctx.currentModule = fn.moduleName || ctx.entryModule;
  const locals = [];
  const localIndex = new Map();
  const mutableLocals = new Map();

  const addLocal = (name, type, mutable = false) => {
    const idx = locals.length;
    locals.push({ name, type, mutable });
    localIndex.set(name, idx);
    mutableLocals.set(name, mutable);
    return idx;
  };

  const resolve = (node) => resolveAstType(node, ctx.structs, ctx.aliases);

  for (const p of fn.params) addLocal(p.name, resolve(p.type), false);

  const returnType = fn.returnType ? resolve(fn.returnType) : tyVoid();
  const body = [];
  const env = {
    types: new Map(fn.params.map((p) => [p.name, resolve(p.type)])),
  };

  const labelStack = [];
  const loops = [];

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
    }, expected);

  const checkBlock = (block, expectedReturn) => {
    // Compile-time block scope: Wasm locals stay function-wide, but names
    // declared in this block must not leak to sibling blocks.
    const typeSnap = new Map(env.types);
    const localSnap = new Map(localIndex);
    const mutSnap = new Map(mutableLocals);

    for (let i = 0; i < block.stmts.length; i++) {
      const stmt = block.stmts[i];
      const isLast = i === block.stmts.length - 1;
      emitStmt(stmt, {
        isLast,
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
        resolve,
      });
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
  };

  checkBlock(fn.body, returnType);

  // Wasm does not treat nested `return` as covering the function; keep the
  // type checker happy when every branch already returned.
  if (returnType.kind !== "void") {
    body.push({ op: "unreachable" });
  }

  return {
    name: fn.name,
    params: fn.params.map((p) => resolve(p.type)),
    returnType,
    locals: locals.slice(fn.params.length),
    allLocals: locals,
    body,
  };
}

function typeOfExpr(expr, env, ctx, tools, expected = null) {
  switch (expr.kind) {
    case "IntLit":
      if (expected && expected.kind === "i64") return tyI64();
      return tyI32();
    case "FloatLit":
      return tyF64();
    case "BoolLit":
      return tyBool();
    case "NullLit": {
      if (expected && isNullable(expected)) return expected;
      if (expected && canBeNullable(expected)) return asNullable(expected);
      err("null requires a nullable type context", expr.span);
      break;
    }
    case "StringLit": {
      for (const p of expr.parts) {
        if (p.kind === "expr") typeOfExpr(p.value, env, ctx, tools);
      }
      return tyString();
    }
    case "Ident": {
      const hit = lookupName(expr.name, env, ctx);
      if (hit?.kind === "const") return hit.c.type;
      if (hit?.kind === "var") return hit.v.type;
      if (hit?.kind === "local") return env.types.get(expr.name);
      if (hit?.kind === "func") err(`'${expr.name}' is a function, not a value`, expr.span);
      err(`undefined variable '${expr.name}'`, expr.span);
      break;
    }
    case "GlobalRef": {
      const v = ctx.globalNS?.vars.get(expr.name);
      const c = ctx.globalNS?.consts.get(expr.name);
      if (v) return v.type;
      if (c) return c.type;
      err(`undefined global '${expr.name}'`, expr.span);
      break;
    }
    case "ArrayNew": {
      const el = resolveAstType(expr.elementType, ctx.structs, ctx.aliases);
      const lenT = typeOfExpr(expr.length, env, ctx, tools);
      if (!typeEquals(lenT, tyI32())) err("array length must be i32", expr.length.span);
      tools.ensureArrayHeap(el);
      return tyArray(el);
    }
    case "ArrayLit": {
      if (expr.elements.length === 0) err("empty array literal needs a type context", expr.span);
      const el = typeOfExpr(expr.elements[0], env, ctx, tools);
      for (const e of expr.elements) {
        if (!typeEquals(typeOfExpr(e, env, ctx, tools), el)) {
          err("array literal element type mismatch", e.span);
        }
      }
      tools.ensureArrayHeap(el);
      return tyArray(el);
    }
    case "StructNew": {
      const mod = currentMod(ctx);
      if (!expr.name.includes(".") && mod?.structs.has(expr.name)) expr.name = mod.structs.get(expr.name);
      const s = ctx.structs.get(expr.name);
      if (!s) err(`unknown struct '${expr.name}'`, expr.span);
      tools.ensureStructHeap(expr.name);
      if (expr.args.length !== s.fields.length) {
        err(`struct ${expr.name} expects ${s.fields.length} fields`, expr.span);
      }
      const labeled = expr.args.every((a) => a.kind === "LabeledArg");
      const positional = expr.args.every((a) => a.kind !== "LabeledArg");
      if (!labeled && !positional) err("mix of labeled and positional args", expr.span);
      if (labeled) {
        const seen = new Set();
        for (const a of expr.args) {
          if (seen.has(a.name)) err(`duplicate field '${a.name}'`, a.span);
          seen.add(a.name);
          const field = s.fields.find((f) => f.name === a.name);
          if (!field) err(`unknown field '${a.name}'`, a.span);
          const vt = typeOfExpr(a.value, env, ctx, tools, field.type);
          if (!isAssignable(vt, field.type)) {
            err(`field '${a.name}' expects ${typeName(field.type)}, got ${typeName(vt)}`, a.span);
          }
        }
        for (const f of s.fields) {
          if (!seen.has(f.name)) err(`missing field '${f.name}'`, expr.span);
        }
      } else {
        expr.args.forEach((a, i) => {
          const vt = typeOfExpr(a, env, ctx, tools, s.fields[i].type);
          if (!isAssignable(vt, s.fields[i].type)) {
            err(
              `field '${s.fields[i].name}' expects ${typeName(s.fields[i].type)}, got ${typeName(vt)}`,
              a.span
            );
          }
        });
      }
      return tyStruct(expr.name);
    }
    case "Member": {
      if (expr.object.kind === "Ident") {
        const mod = moduleRecord(expr.object.name, env, ctx);
        if (mod) {
          const hit = visibleMember(mod, expr.name, ctx, expr.span);
          if (!hit) err(`'${mod.name}' has no '${expr.name}'`, expr.span);
          if (hit.kind === "const") return hit.c.type;
          if (hit.kind === "var") return hit.v.type;
          if (hit.kind === "func") err(`'${mod.name}.${expr.name}' is a function, not a value`, expr.span);
          err(`'${mod.name}.${expr.name}' is a type, not a value`, expr.span);
        }
      }
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (isNullable(objT)) err("dereference nullable with if let or ?? first", expr.span);
      if (expr.name === "len") {
        if (objT.kind !== "array") err(".len requires an array", expr.span);
        return tyI32();
      }
      if (objT.kind !== "struct") err(`cannot access field on ${typeName(objT)}`, expr.span);
      const s = ctx.structs.get(objT.name);
      const field = s.fields.find((f) => f.name === expr.name);
      if (!field && ctx.methods?.get(objT.name)?.has(expr.name)) {
        err(`'${expr.name}' is a method; call it with parentheses`, expr.span);
      }
      if (!field) err(`no field '${expr.name}' on ${objT.name}`, expr.span);
      return field.type;
    }
    case "Index": {
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (isNullable(objT)) err("index through nullable requires if let or ??", expr.span);
      const idxT = typeOfExpr(expr.index, env, ctx, tools);
      if (!typeEquals(idxT, tyI32())) err("index must be i32", expr.index.span);
      if (objT.kind === "memview") return memViewElementType(objT);
      if (objT.kind !== "array") err("index requires an array or memory view", expr.span);
      return objT.element;
    }
    case "Call": {
      let fn = null;
      let structName = null;
      if (expr.callee.kind === "Ident") {
        const hit = lookupName(expr.callee.name, env, ctx);
        if (hit?.kind === "func") fn = hit.fn;
        else if (hit?.kind === "struct") structName = hit.structName;
        else if (ctx.funcs.has(expr.callee.name)) fn = ctx.funcs.get(expr.callee.name);
      } else if (expr.callee.kind === "Member" && expr.callee.object.kind === "Ident") {
        const mod = moduleRecord(expr.callee.object.name, env, ctx);
        if (mod) {
          const hit = visibleMember(mod, expr.callee.name, ctx, expr.span);
          if (hit?.kind === "func") fn = hit.fn;
          else if (hit?.kind === "struct") structName = hit.structName;
          else err(`'${mod.name}.${expr.callee.name}' is not a function`, expr.span);
        }
      }
      if (!fn && !structName && expr.callee.kind === "Member") {
        const recvT = typeOfExpr(expr.callee.object, env, ctx, tools);
        if (recvT.kind === "struct") {
          const method = ctx.methods?.get(recvT.name)?.get(expr.callee.name);
          if (method) {
            if (!method.pub && method.moduleName && method.moduleName !== ctx.currentModule) {
              err(`'${expr.callee.name}' is private`, expr.span);
            }
            fn = method;
            expr.receiver = expr.callee.object;
          }
        }
      }
      if (structName) {
        expr.structName = structName;
        return typeOfExpr(
          { kind: "StructNew", name: structName, args: expr.args, span: expr.span },
          env,
          ctx,
          tools,
          expected
        );
      }
      if (!fn) err("only simple calls supported", expr.span);
      const name = fn.shortName && fn.builtin ? fn.name : fn.name;
      expr.callee = { kind: "Ident", name: fn.name, span: expr.callee.span };
      if (!fn) err(`unknown function '${name}'`, expr.span);
      if (fn.builtin) {
        if (fn.memory) {
          if (!ctx.memory) err(`${name} requires a top-level \`memory N\` declaration`, expr.span);
          if (expr.args.length !== fn.params.length) {
            err(`${name} expects ${fn.params.length} args`, expr.span);
          }
          expr.args.forEach((a, i) => {
            const at = typeOfExpr(a, env, ctx, tools, fn.params[i].type);
            if (!isAssignable(at, fn.params[i].type)) {
              err(`${name} arg ${i} expects ${typeName(fn.params[i].type)}`, a.span);
            }
          });
          return fn.returnType;
        }
        if (expr.args.length !== 1) err(`${name} takes 1 argument`, expr.span);
        const at = typeOfExpr(expr.args[0], env, ctx, tools);
        if (name === "print") return tyVoid();
        if (name === "str") {
          if (!(isNumeric(at) || at.kind === "bool" || at.kind === "string")) {
            err("str() expects number, bool, or string", expr.args[0].span);
          }
          return tyString();
        }
      }
      const receiver = expr.receiver ? 1 : 0;
      if (expr.receiver) {
        const rt = typeOfExpr(expr.receiver, env, ctx, tools, fn.params[0].type);
        if (!isAssignable(rt, fn.params[0].type)) {
          err(`self expects ${typeName(fn.params[0].type)}, got ${typeName(rt)}`, expr.span);
        }
      }
      if (expr.args.length !== fn.params.length - receiver) {
        err(`${name} expects ${fn.params.length - receiver} args`, expr.span);
      }
      expr.args.forEach((a, i) => {
        const p = fn.params[i + receiver];
        const at = typeOfExpr(a, env, ctx, tools, p.type);
        if (!isAssignable(at, p.type)) {
          err(`arg ${i} expects ${typeName(p.type)}, got ${typeName(at)}`, a.span);
        }
      });
      return fn.returnType;
    }
    case "Unary": {
      const innerExpected = expr.op === "-" && expected && expected.kind === "i64" ? expected : null;
      const t = typeOfExpr(expr.expr, env, ctx, tools, innerExpected);
      if (expr.op === "not") {
        if (!typeEquals(t, tyBool())) err("not expects bool", expr.span);
        return tyBool();
      }
      if (expr.op === "-") {
        if (!isNumeric(t)) err("unary - expects number", expr.span);
        return t;
      }
      if (expr.op === "~") {
        if (!isInt(t)) err("~ expects an integer", expr.span);
        return t;
      }
      err(`unknown unary ${expr.op}`, expr.span);
      break;
    }
    case "Binary": {
      if (expr.op === "??") {
        const lt = typeOfExpr(expr.left, env, ctx, tools, expected);
        if (!isNullable(lt) && !(expected && isNullable(expected))) {
          // left must be nullable
          if (!isRefType(lt)) err("?? left side must be nullable", expr.span);
        }
        const leftT = isNullable(lt) ? lt : asNullable(lt);
        if (!isNullable(leftT)) err("?? left side must be nullable", expr.span);
        const rt = typeOfExpr(expr.right, env, ctx, tools, leftT.inner);
        if (!isAssignable(rt, leftT.inner) && !typeEquals(rt, leftT)) {
          err(`?? default expects ${typeName(leftT.inner)}, got ${typeName(rt)}`, expr.span);
        }
        return leftT.inner;
      }
      if ((expr.op === "==" || expr.op === "!=") && (expr.left.kind === "NullLit" || expr.right.kind === "NullLit")) {
        const other = expr.left.kind === "NullLit" ? expr.right : expr.left;
        const ot = typeOfExpr(other, env, ctx, tools);
        if (!isNullable(ot) && !canBeNullable(ot)) {
          err("null comparison requires a reference type", expr.span);
        }
        return tyBool();
      }
      const lt = typeOfExpr(expr.left, env, ctx, tools);
      const rt = typeOfExpr(expr.right, env, ctx, tools, isInt(lt) ? lt : null);
      if (["&", "|", "^", "<<", ">>"].includes(expr.op)) {
        if (!isInt(lt) || !typeEquals(lt, rt)) err(`${expr.op} expects matching integers`, expr.span);
        return lt;
      }
      if (expr.op === "+" && (lt.kind === "string" || rt.kind === "string")) {
        return tyString();
      }
      if (["+", "-", "*", "/", "%"].includes(expr.op)) {
        if (!typeEquals(lt, rt) || !isNumeric(lt)) {
          err(`operator ${expr.op} type mismatch`, expr.span);
        }
        if (expr.op === "%" && !isInt(lt)) err("% expects integers", expr.span);
        return lt;
      }
      if (["==", "!=", "<", ">", "<=", ">="].includes(expr.op)) {
        if (!typeEquals(lt, rt) && !(isNullable(lt) && typeEquals(unwrapNullable(lt), rt)) && !(isNullable(rt) && typeEquals(unwrapNullable(rt), lt))) {
          err("comparison type mismatch", expr.span);
        }
        return tyBool();
      }
      if (expr.op === "and" || expr.op === "or") {
        if (!typeEquals(lt, tyBool()) || !typeEquals(rt, tyBool())) err(`${expr.op} expects bool`, expr.span);
        return tyBool();
      }
      err(`unknown operator ${expr.op}`, expr.span);
      break;
    }
    default:
      err(`cannot type ${expr.kind}`, expr.span);
  }
}

function emitExpression(expr, env, ctx, tools, state, expected = null) {
  const { body } = state;
  const t = typeOfExpr(expr, env, ctx, tools, expected);

  switch (expr.kind) {
    case "IntLit":
      if (t.kind === "i64") body.push({ op: "i64.const", value: BigInt(expr.value) });
      else body.push({ op: "i32.const", value: expr.value | 0 });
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
      if (hit?.kind === "var") {
        body.push({ op: "global.get", gid: hit.v.gid });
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
          (envT.kind === "struct" || envT.kind === "array")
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
      const el = resolveAstType(expr.elementType, ctx.structs, ctx.aliases);
      const typeIdx = tools.ensureArrayHeap(el);
      emitExpression(expr.length, env, ctx, tools, state);
      body.push({ op: "array.new_default", typeIdx });
      break;
    }
    case "ArrayLit": {
      const el = typeOfExpr(expr.elements[0], env, ctx, tools);
      const typeIdx = tools.ensureArrayHeap(el);
      for (const e of expr.elements) emitExpression(e, env, ctx, tools, state);
      body.push({ op: "array.new_fixed", typeIdx, arity: expr.elements.length });
      break;
    }
    case "StructNew": {
      const s = ctx.structs.get(expr.name);
      const typeIdx = tools.ensureStructHeap(expr.name);
      const labeled = expr.args.length && expr.args[0].kind === "LabeledArg";
      if (labeled) {
        for (const f of s.fields) {
          const arg = expr.args.find((a) => a.name === f.name);
          emitExpression(arg.value, env, ctx, tools, state, f.type);
        }
      } else {
        s.fields.forEach((f, i) => emitExpression(expr.args[i], env, ctx, tools, state, f.type));
      }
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
      if (expr.object.kind === "Ident") {
        const mod = moduleRecord(expr.object.name, env, ctx);
        if (mod) {
          const hit = visibleMember(mod, expr.name, ctx, expr.span);
          if (hit?.kind === "const") emitConstValue(hit.c, tools, body);
          else if (hit?.kind === "var") body.push({ op: "global.get", gid: hit.v.gid });
          break;
        }
      }
      if (expr.name === "len") {
        emitExpression(expr.object, env, ctx, tools, state);
        body.push({ op: "array.len" });
        break;
      }
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      const s = ctx.structs.get(objT.name);
      const fieldIdx = s.fields.findIndex((f) => f.name === expr.name);
      const typeIdx = tools.ensureStructHeap(objT.name);
      emitExpression(expr.object, env, ctx, tools, state);
      body.push({ op: "struct.get", typeIdx, fieldIdx });
      break;
    }
    case "Index": {
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (objT.kind === "memview") {
        emitMemViewLoad(objT, expr.object, expr.index, env, ctx, tools, state);
        break;
      }
      const typeIdx = tools.ensureArrayHeap(objT.element);
      emitExpression(expr.object, env, ctx, tools, state);
      emitExpression(expr.index, env, ctx, tools, state);
      body.push({ op: "array.get", typeIdx });
      break;
    }
    case "Call": {
      if (expr.structName) {
        emitExpression(
          { kind: "StructNew", name: expr.structName, args: expr.args, span: expr.span },
          env,
          ctx,
          tools,
          state
        );
        break;
      }
      const name = expr.callee.name;
      const fn = ctx.funcs.get(name);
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
      if (fn.intrinsic) {
        for (let i = 0; i < expr.args.length; i++) {
          emitExpression(expr.args[i], env, ctx, tools, state, fn.params[i].type);
        }
        body.push({ op: fn.op });
        break;
      }
      const receiver = expr.receiver ? 1 : 0;
      if (expr.receiver) emitExpression(expr.receiver, env, ctx, tools, state, fn.params[0].type);
      for (let i = 0; i < expr.args.length; i++) {
        emitExpression(expr.args[i], env, ctx, tools, state, fn.params[i + receiver].type);
      }
      if (fn.extern) {
        body.push({
          op: "call_import",
          importKey: `${fn.importModule}.${name}`,
        });
      } else {
        body.push({ op: "call", func: name, index: tools.funcIndex.get(name) });
      }
      break;
    }
    case "Unary": {
      const innerExpected = expr.op === "-" && t.kind === "i64" ? t : null;
      emitExpression(expr.expr, env, ctx, tools, state, innerExpected);
      if (expr.op === "not") {
        body.push({ op: "i32.eqz" });
      } else if (expr.op === "-") {
        if (t.kind === "f64") {
          body.push({ op: "f64.neg" });
        } else if (t.kind === "i64") {
          const tmp = state.addLocal(`$neg${state.locals.length}`, t, true);
          body.push({ op: "local.set", index: tmp });
          body.push({ op: "i64.const", value: 0n });
          body.push({ op: "local.get", index: tmp });
          body.push({ op: "i64.sub" });
        } else {
          const tmp = state.addLocal(`$neg${state.locals.length}`, t, true);
          body.push({ op: "local.set", index: tmp });
          body.push({ op: "i32.const", value: 0 });
          body.push({ op: "local.get", index: tmp });
          body.push({ op: "i32.sub" });
        }
      } else if (expr.op === "~") {
        if (t.kind === "i64") body.push({ op: "i64.const", value: -1n });
        else body.push({ op: "i32.const", value: -1 });
        body.push({ op: t.kind === "i64" ? "i64.xor" : "i32.xor" });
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
      if (
        expr.op === "+" &&
        (typeOfExpr(expr.left, env, ctx, tools).kind === "string" ||
          typeOfExpr(expr.right, env, ctx, tools).kind === "string")
      ) {
        emitStr(expr.left, env, ctx, tools, state);
        emitStr(expr.right, env, ctx, tools, state);
        body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
        break;
      }
      emitExpression(expr.left, env, ctx, tools, state);
      const lt = typeOfExpr(expr.left, env, ctx, tools);
      emitExpression(expr.right, env, ctx, tools, state, isInt(lt) ? lt : null);
      const prefix = lt.kind === "f64" ? "f64" : lt.kind === "i64" ? "i64" : "i32";
      const bits = { "&": "and", "|": "or", "^": "xor", "<<": "shl", ">>": "shr_s" };
      if (bits[expr.op]) {
        body.push({ op: `${prefix}.${bits[expr.op]}` });
        break;
      }
      const map = {
        "+": "add",
        "-": "sub",
        "*": "mul",
        "/": lt.kind === "f64" ? "div" : "div_s",
        "%": "rem_s",
        "==": "eq",
        "!=": "ne",
        "<": lt.kind === "f64" ? "lt" : "lt_s",
        ">": lt.kind === "f64" ? "gt" : "gt_s",
        "<=": lt.kind === "f64" ? "le" : "le_s",
        ">=": lt.kind === "f64" ? "ge" : "ge_s",
      };
      if (expr.op === "and") body.push({ op: "i32.and" });
      else if (expr.op === "or") body.push({ op: "i32.or" });
      else body.push({ op: `${prefix}.${map[expr.op]}` });
      break;
    }
    default:
      err(`cannot emit ${expr.kind}`, expr.span);
  }
  return t;
}

function emitConstValue(c, tools, body) {
  const init = c.init;
  if (init.kind === "IntLit") {
    if (c.type.kind === "i64") body.push({ op: "i64.const", value: BigInt(init.value) });
    else body.push({ op: "i32.const", value: init.value | 0 });
  } else if (init.kind === "FloatLit") body.push({ op: "f64.const", value: init.value });
  else if (init.kind === "BoolLit") body.push({ op: "i32.const", value: init.value ? 1 : 0 });
  else if (init.kind === "StringLit") {
    const text = init.parts.map((p) => p.value).join("");
    body.push({ op: "string.const", value: tools.intern(text) });
  } else if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "IntLit") {
    if (c.type.kind === "i64") body.push({ op: "i64.const", value: -BigInt(init.expr.value) });
    else body.push({ op: "i32.const", value: (-init.expr.value) | 0 });
  } else if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "FloatLit") {
    body.push({ op: "f64.const", value: -init.expr.value });
  } else err("bad const", c.span);
}

function emitNull(nullableType, tools, body) {
  const inner = unwrapNullable(nullableType);
  if (inner.kind === "struct") {
    body.push({ op: "ref.null", heap: "struct", typeIdx: tools.ensureStructHeap(inner.name) });
  } else if (inner.kind === "array") {
    body.push({ op: "ref.null", heap: "array", typeIdx: tools.ensureArrayHeap(inner.element) });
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
    resultT.kind === "struct" || resultT.kind === "array" ? asNullable(resultT) : resultT;
  const out = state.addLocal(`$qqo${state.locals.length}`, outT, true);
  emitExpression(expr.left, env, ctx, tools, state, nullT);
  body.push({ op: "local.set", index: tmp });
  body.push({ op: "local.get", index: tmp });
  body.push({ op: "ref.is_null" });
  body.push({ op: "if", result: null });
  emitExpression(expr.right, env, ctx, tools, state, resultT);
  body.push({ op: "local.set", index: out });
  body.push({ op: "else" });
  body.push({ op: "local.get", index: tmp });
  body.push({ op: "local.set", index: out });
  body.push({ op: "end" });
  body.push({ op: "local.get", index: out });
  if (resultT.kind === "struct" || resultT.kind === "array") {
    body.push({ op: "ref.as_non_null" });
  }
}

function emitMemViewAddr(viewExpr, indexExpr, stride, env, ctx, tools, state) {
  const { body } = state;
  emitExpression(viewExpr, env, ctx, tools, state);
  emitExpression(indexExpr, env, ctx, tools, state);
  body.push({ op: "i32.const", value: stride });
  body.push({ op: "i32.mul" });
  body.push({ op: "i32.add" });
}

function emitMemViewLoad(viewT, viewExpr, indexExpr, env, ctx, tools, state) {
  const { body } = state;
  const memarg = (align) => ({ align, offset: 0 });
  emitMemViewAddr(viewExpr, indexExpr, memViewStride(viewT), env, ctx, tools, state);
  switch (viewT.storage) {
    case "i32":
      body.push({ op: "i32.load", ...memarg(2) });
      break;
    case "u8":
      body.push({ op: "i32.load8_u", ...memarg(0) });
      break;
    case "f32":
      body.push({ op: "f32.load", ...memarg(2) });
      body.push({ op: "f64.promote_f32" });
      break;
    case "f64":
      body.push({ op: "f64.load", ...memarg(3) });
      break;
    default:
      err(`bad memory view ${viewT.storage}`, viewExpr.span);
  }
}

function emitViewLoadAt(viewT, addrIndex, body) {
  const memarg = (align) => ({ align, offset: 0 });
  body.push({ op: "local.get", index: addrIndex });
  switch (viewT.storage) {
    case "i32":
      body.push({ op: "i32.load", ...memarg(2) });
      break;
    case "u8":
      body.push({ op: "i32.load8_u", ...memarg(0) });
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

function emitViewStoreAt(viewT, addrIndex, valueIndex, body) {
  const memarg = (align) => ({ align, offset: 0 });
  body.push({ op: "local.get", index: addrIndex });
  body.push({ op: "local.get", index: valueIndex });
  switch (viewT.storage) {
    case "i32":
      body.push({ op: "i32.store", ...memarg(2) });
      break;
    case "u8":
      body.push({ op: "i32.store8", ...memarg(0) });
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
  const memarg = (align) => ({ align, offset: 0 });
  const el = memViewElementType(viewT);
  emitMemViewAddr(viewExpr, indexExpr, memViewStride(viewT), env, ctx, tools, state);
  emitExpression(valueExpr, env, ctx, tools, state, el);
  switch (viewT.storage) {
    case "i32":
      body.push({ op: "i32.store", ...memarg(2) });
      break;
    case "u8":
      body.push({ op: "i32.store8", ...memarg(0) });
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
  const memarg = (align) => ({ align, offset: 0 });
  switch (name) {
    case "load_i32":
      emitExpression(expr.args[0], env, ctx, tools, state);
      body.push({ op: "i32.load", ...memarg(2) });
      break;
    case "store_i32":
      emitExpression(expr.args[0], env, ctx, tools, state);
      emitExpression(expr.args[1], env, ctx, tools, state);
      body.push({ op: "i32.store", ...memarg(2) });
      break;
    case "load_u8":
      emitExpression(expr.args[0], env, ctx, tools, state);
      body.push({ op: "i32.load8_u", ...memarg(0) });
      break;
    case "store_u8":
      emitExpression(expr.args[0], env, ctx, tools, state);
      emitExpression(expr.args[1], env, ctx, tools, state);
      body.push({ op: "i32.store8", ...memarg(0) });
      break;
    case "load_f32":
      emitExpression(expr.args[0], env, ctx, tools, state);
      body.push({ op: "f32.load", ...memarg(2) });
      body.push({ op: "f64.promote_f32" });
      break;
    case "store_f32":
      emitExpression(expr.args[0], env, ctx, tools, state);
      emitExpression(expr.args[1], env, ctx, tools, state);
      body.push({ op: "f32.demote_f64" });
      body.push({ op: "f32.store", ...memarg(2) });
      break;
    case "load_f64":
      emitExpression(expr.args[0], env, ctx, tools, state);
      body.push({ op: "f64.load", ...memarg(3) });
      break;
    case "store_f64":
      emitExpression(expr.args[0], env, ctx, tools, state);
      emitExpression(expr.args[1], env, ctx, tools, state);
      body.push({ op: "f64.store", ...memarg(3) });
      break;
    case "view_i32":
    case "view_u8":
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

function emitStr(expr, env, ctx, tools, state) {
  const t = typeOfExpr(expr, env, ctx, tools);
  if (t.kind === "string") {
    emitExpression(expr, env, ctx, tools, state);
    return;
  }
  emitExpression(expr, env, ctx, tools, state);
  if (t.kind === "i32") state.body.push({ op: "call_import", importKey: "env.str_i32" });
  else if (t.kind === "i64") state.body.push({ op: "call_import", importKey: "env.str_i64" });
  else if (t.kind === "f64") state.body.push({ op: "call_import", importKey: "env.str_f64" });
  else if (t.kind === "bool") state.body.push({ op: "call_import", importKey: "env.str_bool" });
  else err(`cannot stringify ${typeName(t)}`, expr.span);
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
  "++": "+",
  "--": "-",
};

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
    const objT = typeOfExpr(target.object, env, ctx, tools);
    if (isNullable(objT)) err("can only assign to array or memory view index", target.span);
    if (objT.kind === "memview") {
      const type = memViewElementType(objT);
      let addr = -1;
      return {
        type,
        capture() {
          addr = addLocal(`$addr${state.locals.length}`, tyI32(), true);
          emitMemViewAddr(target.object, target.index, memViewStride(objT), env, ctx, tools, state);
          body.push({ op: "local.set", index: addr });
        },
        load() {
          emitViewLoadAt(objT, addr, body);
        },
        store(val) {
          emitViewStoreAt(objT, addr, val, body);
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

function emitUpdate(stmt, env, ctx, tools, state) {
  const { body, addLocal } = state;
  const bin = UPDATE_BIN[stmt.op];
  if (!bin) err(`unknown update ${stmt.op}`, stmt.span);
  const place = bindPlace(stmt.target, env, ctx, tools, state);
  place.capture();
  const placeT = place.type;

  if (stmt.op === "++" || stmt.op === "--") {
    if (!isNumeric(placeT)) err(`${stmt.op} expects a number`, stmt.span);
  } else if (stmt.op === "+=" && placeT.kind === "string") {
    const rt = typeOfExpr(stmt.value, env, ctx, tools);
    if (!["string", "i32", "i64", "f64", "bool"].includes(rt.kind)) {
      err("+= on string expects a string, number, or bool", stmt.span);
    }
  } else if (["%=", "&=", "|=", "^=", "<<=", ">>="].includes(stmt.op)) {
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
    if (placeT.kind === "i64") body.push({ op: "i64.const", value: 1n });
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
    const prefix = placeT.kind === "f64" ? "f64" : placeT.kind === "i64" ? "i64" : "i32";
    const bits = { "&": "and", "|": "or", "^": "xor", "<<": "shl", ">>": "shr_s" };
    const map = {
      "+": "add",
      "-": "sub",
      "*": "mul",
      "/": placeT.kind === "f64" ? "div" : "div_s",
      "%": "rem_s",
    };
    body.push({ op: `${prefix}.${bits[bin] || map[bin]}` });
  }
  const val = addLocal(`$upd${state.locals.length}`, placeT, true);
  body.push({ op: "local.set", index: val });
  place.store(val);
}

function collectAssigned(stmts, set) {
  for (const s of stmts ?? []) {
    if (s.kind === "Let") set.add(s.name);
    if ((s.kind === "Assign" || s.kind === "Update") && s.target?.kind === "Ident") set.add(s.target.name);
    if (s.body?.stmts) collectAssigned(s.body.stmts, set);
    if (s.thenBlock?.stmts) collectAssigned(s.thenBlock.stmts, set);
    if (s.elseBlock?.stmts) collectAssigned(s.elseBlock.stmts, set);
    if (s.arms) for (const arm of s.arms) collectAssigned(arm.body?.stmts, set);
  }
}

function exprIsInvariant(expr, assigned) {
  if (!expr) return false;
  if (expr.kind === "IntLit" || expr.kind === "FloatLit" || expr.kind === "BoolLit") return true;
  if (expr.kind === "Ident") return !assigned.has(expr.name);
  return false;
}

function hoistExpr(expr, assigned, ctx, state, env, tools) {
  if (!expr || typeof expr !== "object") return;
  if (
    expr.kind === "Call" &&
    expr.callee?.kind === "Ident" &&
    INTRINSICS[expr.callee.name] &&
    !expr.receiver &&
    expr.args.every((a) => exprIsInvariant(a, assigned))
  ) {
    const intr = ctx.funcs.get(expr.callee.name);
    const key = `${expr.callee.name}:${expr.args.map((a) => (a.kind === "Ident" ? a.name : String(a.value))).join(",")}`;
    if (!state.hoistTemps) state.hoistTemps = new Map();
    let idx = state.hoistTemps.get(key);
    if (idx == null) {
      const tmp = `$hoist${state.locals.length}`;
      idx = state.addLocal(tmp, intr.returnType, true);
      env.types.set(tmp, intr.returnType);
      for (let i = 0; i < expr.args.length; i++) {
        emitExpression(expr.args[i], env, ctx, tools, state, intr.params[i].type);
      }
      state.body.push({ op: intr.op });
      state.body.push({ op: "local.set", index: idx });
      state.hoistTemps.set(key, idx);
    }
    const tmpName = state.locals[idx]?.name;
    expr.kind = "Ident";
    expr.name = tmpName || `$hoist`;
    delete expr.callee;
    delete expr.args;
    return;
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
  collectAssigned(stmt.body?.stmts, assigned);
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
  if (stmt.elseBlock?.stmts?.some((s) => cannotUnroll(s, name, counter))) return true;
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

function emitStmt(stmt, ctxx) {
  const {
    body,
    env,
    ctx,
    tools,
    isLast,
    expectedReturn,
    addLocal,
    localIndex,
    mutableLocals,
    typeExpr,
    emitExpr,
    checkBlock,
    labelStack,
    loops,
    resolve,
  } = ctxx;
  const state = {
    addLocal,
    localIndex,
    locals: ctxx.locals,
    mutableLocals,
    body,
    labelStack,
    loops,
  };

  switch (stmt.kind) {
    case "Let": {
      let initT = typeExpr(stmt.init, stmt.type ? resolve(stmt.type) : null);
      const t = stmt.type ? resolve(stmt.type) : initT;
      if (stmt.type && !isAssignable(initT, t)) {
        err(`let type ${typeName(t)} != init ${typeName(initT)}`, stmt.span);
      }
      // Prefer declared type (may be nullable while init is non-null).
      const bindT = stmt.type ? t : initT;
      if (env.types.has(stmt.name)) err(`redeclaration of '${stmt.name}'`, stmt.span);
      const idx = addLocal(stmt.name, bindT, !!stmt.mutable);
      env.types.set(stmt.name, bindT);
      emitExpr(stmt.init, bindT);
      body.push({ op: "local.set", index: idx });
      break;
    }
    case "Update": {
      emitUpdate(stmt, env, ctx, tools, state);
      break;
    }
    case "Assign": {
      if (stmt.target.kind === "GlobalRef" || (stmt.target.kind === "Ident" && lookupName(stmt.target.name, env, ctx)?.kind === "var") || (stmt.target.kind === "Member" && stmt.target.object.kind === "Ident" && moduleRecord(stmt.target.object.name, env, ctx))) {
        const rec = assignableVar(stmt.target, env, ctx);
        const vt = typeExpr(stmt.value, rec.type);
        if (!isAssignable(vt, rec.type)) err("assign type mismatch", stmt.span);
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
        if (!isAssignable(vt, t)) err("assign type mismatch", stmt.span);
        emitExpr(stmt.value, t);
        body.push({ op: "local.set", index: localIndex.get(stmt.target.name) });
        break;
      }
      if (stmt.target.kind === "Index") {
        const objT = typeExpr(stmt.target.object);
        if (isNullable(objT)) err("can only assign to array or memory view index", stmt.span);
        if (objT.kind === "memview") {
          const el = memViewElementType(objT);
          const vt = typeExpr(stmt.value, el);
          if (!isAssignable(vt, el)) err("index assign type mismatch", stmt.span);
          emitMemViewStore(objT, stmt.target.object, stmt.target.index, stmt.value, env, ctx, tools, state);
          break;
        }
        if (objT.kind !== "array") err("can only assign to array or memory view index", stmt.span);
        const vt = typeExpr(stmt.value, objT.element);
        if (!isAssignable(vt, objT.element)) err("index assign type mismatch", stmt.span);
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
        if (!isAssignable(vt, ft)) err("field assign type mismatch", stmt.span);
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
          err(`return ${typeName(t)} but expected ${typeName(expectedReturn)}`, stmt.span);
        }
        emitExpr(stmt.value, expectedReturn);
      } else if (expectedReturn.kind !== "void") {
        err("missing return value", stmt.span);
      }
      body.push({ op: "return" });
      break;
    }
    case "Break": {
      if (!loops.length) err("break outside loop", stmt.span);
      const loop = loops[loops.length - 1];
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
      const t = typeExpr(stmt.expr, isLast ? expectedReturn : null);
      if (isLast && expectedReturn.kind !== "void" && isAssignable(t, expectedReturn)) {
        emitExpr(stmt.expr, expectedReturn);
        body.push({ op: "return" });
      } else {
        emitExpr(stmt.expr);
        if (t.kind !== "void") body.push({ op: "drop" });
      }
      break;
    }
    case "If": {
      if (typeExpr(stmt.cond).kind !== "bool") err("if condition must be bool", stmt.cond.span);
      emitExpr(stmt.cond);
      body.push({ op: "if", result: null });
      pushLabel(state, "if");
      checkBlock(stmt.thenBlock, expectedReturn);
      body.push({ op: "else" });
      if (stmt.elseBlock) {
        if (stmt.elseBlock.kind === "Block") checkBlock(stmt.elseBlock, expectedReturn);
        else emitStmt(stmt.elseBlock, { ...ctxx, isLast: false });
      }
      body.push({ op: "end" });
      popLabel(state);
      break;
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
      const prevHad = env.types.has(stmt.name);
      const prevType = prevHad ? env.types.get(stmt.name) : null;
      const prevLocal = prevHad ? localIndex.get(stmt.name) : null;
      const prevMut = prevHad ? mutableLocals.get(stmt.name) : null;
      const bindStorage =
        inner.kind === "struct" || inner.kind === "array" ? asNullable(inner) : inner;
      const bindIdx = addLocal(stmt.name, bindStorage, false);
      env.types.set(stmt.name, inner);
      body.push({ op: "local.get", index: tmp });
      body.push({ op: "local.set", index: bindIdx });
      checkBlock(stmt.thenBlock, expectedReturn);
      body.push({ op: "else" });
      if (stmt.elseBlock) {
        if (stmt.elseBlock.kind === "Block") checkBlock(stmt.elseBlock, expectedReturn);
        else emitStmt(stmt.elseBlock, { ...ctxx, isLast: false });
      }
      body.push({ op: "end" });
      popLabel(state);
      if (prevHad) {
        env.types.set(stmt.name, prevType);
        localIndex.set(stmt.name, prevLocal);
        mutableLocals.set(stmt.name, prevMut);
      } else {
        env.types.delete(stmt.name);
        localIndex.delete(stmt.name);
        mutableLocals.delete(stmt.name);
      }
      break;
    }
    case "While": {
      hoistWhileInvariants(stmt, state, env, ctx, tools);
      if (typeExpr(stmt.cond).kind !== "bool") err("while condition must be bool", stmt.cond.span);
      if (emitUnrolledWhile(stmt, ctxx, state)) break;
      body.push({ op: "block" });
      pushLabel(state, "break");
      body.push({ op: "loop" });
      pushLabel(state, "continue");
      loops.push({
        breakIdx: labelStack.length - 2,
        continueIdx: labelStack.length - 1,
      });
      emitExpr(stmt.cond);
      body.push({ op: "i32.eqz" });
      body.push({ op: "br_if", depth: 1 });
      checkBlock(stmt.body, expectedReturn);
      body.push({ op: "br", depth: 0 });
      body.push({ op: "end" });
      body.push({ op: "end" });
      loops.pop();
      popLabel(state);
      popLabel(state);
      break;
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
      const et = typeExpr(stmt.expr);
      if (!typeEquals(et, tyI32()) && !typeEquals(et, tyBool())) {
        err("match currently supports i32 (or bool)", stmt.expr.span);
      }
      const tmp = addLocal(`$match${ctxx.locals.length}`, tyI32(), true);
      emitExpr(stmt.expr);
      body.push({ op: "local.set", index: tmp });
      body.push({ op: "block" });
      pushLabel(state, "match");
      let hasWildcard = false;
      for (const arm of stmt.arms) {
        if (arm.patterns.some((p) => p.kind === "wildcard")) {
          hasWildcard = true;
          checkBlock(arm.body, expectedReturn);
          body.push({ op: "br", depth: 0 });
          break;
        }
        // if any pattern matches
        let first = true;
        for (const p of arm.patterns) {
          body.push({ op: "local.get", index: tmp });
          body.push({ op: "i32.const", value: p.value });
          body.push({ op: "i32.eq" });
          if (!first) body.push({ op: "i32.or" });
          first = false;
        }
        body.push({ op: "if", result: null });
        pushLabel(state, "if");
        checkBlock(arm.body, expectedReturn);
        body.push({ op: "br", depth: 1 }); // exit match
        body.push({ op: "end" });
        popLabel(state);
      }
      if (!hasWildcard) {
        // fall through
      }
      body.push({ op: "end" });
      popLabel(state);
      break;
    }
    default:
      err(`unknown stmt ${stmt.kind}`, stmt.span);
  }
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

function emitForRange(stmt, ctxx, state) {
  const { body, env, ctx, tools, expectedReturn, addLocal, localIndex, mutableLocals, typeExpr, emitExpr, checkBlock, labelStack, loops } = ctxx;
  const { start, end } = stmt.header;
  if (typeExpr(start).kind !== "i32" || typeExpr(end).kind !== "i32") {
    err("for range expects i32", stmt.span);
  }
  const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const idx = addLocal(stmt.name, tyI32(), true);
  env.types.set(stmt.name, tyI32());
  const endLocal = addLocal(`$end${idx}`, tyI32(), false);
  emitExpr(start);
  body.push({ op: "local.set", index: idx });
  emitExpr(end);
  body.push({ op: "local.set", index: endLocal });
  body.push({ op: "block" });
  pushLabel(state, "break");
  body.push({ op: "loop" });
  pushLabel(state, "continue");
  loops.push({ breakIdx: labelStack.length - 2, continueIdx: labelStack.length - 1 });
  body.push({ op: "local.get", index: idx });
  body.push({ op: "local.get", index: endLocal });
  body.push({ op: "i32.ge_s" });
  body.push({ op: "br_if", depth: 1 });
  checkBlock(stmt.body, expectedReturn);
  body.push({ op: "local.get", index: idx });
  body.push({ op: "i32.const", value: 1 });
  body.push({ op: "i32.add" });
  body.push({ op: "local.set", index: idx });
  body.push({ op: "br", depth: 0 });
  body.push({ op: "end" });
  body.push({ op: "end" });
  loops.pop();
  popLabel(state);
  popLabel(state);
  restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
}

function emitForEach(stmt, ctxx, state) {
  const { body, env, expectedReturn, addLocal, localIndex, mutableLocals, typeExpr, emitExpr, checkBlock, labelStack, loops } = ctxx;
  const iterT = typeExpr(stmt.header.iter);
  if (iterT.kind !== "array") err("for-in expects an array", stmt.header.iter.span);
  const arrLocal = addLocal(`$arr${ctxx.locals.length}`, iterT, false);
  const iLocal = addLocal(`$i${ctxx.locals.length}`, tyI32(), true);
  emitExpr(stmt.header.iter);
  body.push({ op: "local.set", index: arrLocal });
  body.push({ op: "i32.const", value: 0 });
  body.push({ op: "local.set", index: iLocal });

  const indexName = stmt.header.indexName;
  const savedVal = saveBinding(env, localIndex, mutableLocals, stmt.name);
  const savedIdx = indexName ? saveBinding(env, localIndex, mutableLocals, indexName) : null;

  const valLocal = addLocal(stmt.name, iterT.element, false);
  env.types.set(stmt.name, iterT.element);
  let indexLocal = null;
  if (indexName) {
    indexLocal = addLocal(indexName, tyI32(), false);
    env.types.set(indexName, tyI32());
  }

  const typeIdx = ctxx.tools.ensureArrayHeap(iterT.element);
  body.push({ op: "block" });
  pushLabel(state, "break");
  body.push({ op: "loop" });
  pushLabel(state, "continue");
  loops.push({ breakIdx: labelStack.length - 2, continueIdx: labelStack.length - 1 });

  body.push({ op: "local.get", index: iLocal });
  body.push({ op: "local.get", index: arrLocal });
  body.push({ op: "array.len" });
  body.push({ op: "i32.ge_s" });
  body.push({ op: "br_if", depth: 1 });

  if (indexLocal != null) {
    body.push({ op: "local.get", index: iLocal });
    body.push({ op: "local.set", index: indexLocal });
  }
  body.push({ op: "local.get", index: arrLocal });
  body.push({ op: "local.get", index: iLocal });
  body.push({ op: "array.get", typeIdx });
  body.push({ op: "local.set", index: valLocal });

  checkBlock(stmt.body, expectedReturn);

  body.push({ op: "local.get", index: iLocal });
  body.push({ op: "i32.const", value: 1 });
  body.push({ op: "i32.add" });
  body.push({ op: "local.set", index: iLocal });
  body.push({ op: "br", depth: 0 });
  body.push({ op: "end" });
  body.push({ op: "end" });
  loops.pop();
  popLabel(state);
  popLabel(state);

  restoreBinding(env, localIndex, mutableLocals, stmt.name, savedVal);
  if (indexName) restoreBinding(env, localIndex, mutableLocals, indexName, savedIdx);
}
