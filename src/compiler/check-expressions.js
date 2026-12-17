import {
  typeError as err,
  resolveAstType,
  typeEquals,
  isAssignable,
  typeName,
  tyI32,
  tyI64,
  tyF32,
  tyF64,
  tyBool,
  tyString,
  tyVoid,
  tyStruct,
  instantiateStruct,
  tyArray,
  memViewElementType,
  isLinearView,
  isVector,
  isNumeric,
  isInt,
  isUnsigned,
  isFloat,
  conversionHint,
  isNullable,
  unwrapNullable,
  asNullable,
  canBeNullable,
  isRefType,
  refNeedsInit,
  tyFunc,
  SLICE_STORAGES,
  VECTOR_TYPE_NAMES,
  wasmKind,
  storeValueType,
} from "./types.js";
import { currentMod, lookupName, moduleRecord, visibleMember } from "./resolve-names.js";
import { SIMD_OPERATORS, vectorOperator } from "./simd.js";
import { inferTypeArgs, instantiateFunction, genericMethod } from "./generics.js";
import { didYouMean } from "./suggest.js";
import { namedMemory, namedMemoryMethod } from "./memories.js";
import {
  arrayToList, arrayToListCall, arrayToSet, becomeEquals, becomeMethodCall, becomeNotEq, compareByCmp,
  indexToTypeArgs, qualifyVariant, rangeToSlice, replaceNode,
} from "./rewrite.js";
import { cloneTree } from "./ast.js";
import { STD_MODULE } from "./std.js";

/**
 * P(1, 2, z: 3): values given in order and then by name. The ones in order
 * name the first fields, so the rest of the checker sees only names.
 */
function nameLeadingArgs(args, fields, span) {
  const firstNamed = args.findIndex((a) => a.kind === "LabeledArg");
  if (firstNamed < 0) return;
  for (let i = firstNamed; i < args.length; i++) {
    if (args[i].kind !== "LabeledArg") err("a value without a name cannot come after a named one", args[i].span ?? span);
  }
  if (firstNamed === 0 || firstNamed > fields.length || args.slice(0, firstNamed).some((a) => a.kind === "MutArg")) return;
  for (let i = 0; i < firstNamed; i++) {
    args[i] = { kind: "LabeledArg", name: fields[i].name, value: args[i], span: args[i].span ?? span, implicit: true };
  }
}

/** T, when t is an Option[T] (which T? also is). */
export function optionArg(t, ctx) {
  if (t?.kind !== "struct") return null;
  const def = ctx.structs.get(t.name);
  return def?.template?.name === "$std.Option" ? def.typeArgs[0] : null;
}

const BUILTIN_TYPE_NAMES = new Set([
  "i32", "i64", "u32", "u64", "f32", "f64", "bool", "string", "Extern",
  "view_i32", "view_i8", "view_u8", "view_i16", "view_u16", "view_i64", "view_u32", "view_u64", "view_f32", "view_f64",
  ...Object.keys(SLICE_STORAGES).map((storage) => `slice_${storage}`),
  ...VECTOR_TYPE_NAMES,
]);

/**
 * `K[i]` parses as "new array of K" because a capitalized name usually is a
 * type. When `K` is a value (a const table or a local) it is indexing.
 */
export function subscriptAsIndex(expr, env, ctx) {
  if (expr?.kind !== "ArrayNew" || expr.elementType?.kind !== "TypeNamed") return expr;
  const name = expr.elementType.name;
  const mod = currentMod(ctx);
  if (BUILTIN_TYPE_NAMES.has(name) || ctx.structs.has(name) || ctx.aliases.has(name) ||
      mod?.structs.has(name) || mod?.aliases.has(name)) return expr;
  const hit = lookupName(name, env, ctx);
  if (hit?.kind !== "local" && hit?.kind !== "const" && hit?.kind !== "var") return expr;
  const index = expr.length;
  expr.kind = "Index";
  expr.object = { kind: "Ident", name, span: expr.elementType.span };
  expr.index = index;
  delete expr.elementType;
  delete expr.length;
  return expr;
}

export function typeOfExpr(expr, env, ctx, tools, expected = null) {
  subscriptAsIndex(expr, env, ctx);
  // Each expression node belongs to one lexical scope. Unrolled copies may
  // use different Wasm locals, but retain the same source types and callees.
  const key = expected && typeName(expected);
  let checked = tools.expressionTypes.get(expr);
  if (!checked) {
    checked = new Map();
    tools.expressionTypes.set(expr, checked);
  }
  if (checked.has(key)) return checked.get(key);
  const type = checkExpression(expr, env, ctx, tools, expected);
  // A T where a T? is wanted is Some(value); for a reference, the same bits.
  const inner = expected && optionArg(expected, ctx);
  if (inner && expr.kind !== "NullLit" && !isAssignable(type, expected) && type.kind !== "void" && !optionArg(type, ctx) && isAssignable(type, inner)) {
    const value = { ...expr };
    // What the checker learned about the node now belongs to the value.
    if (tools.calls.has(expr)) tools.calls.set(value, tools.calls.get(expr));
    tools.expressionTypes.set(value, checked);
    tools.calls.delete(expr);
    for (const k of Object.keys(expr)) delete expr[k];
    Object.assign(expr, { kind: "Call", callee: { kind: "Ident", name: "Some", span: value.span }, args: [value], span: value.span });
    tools.expressionTypes.delete(expr);
    return typeOfExpr(expr, env, ctx, tools, expected);
  }
  checked.set(key, type);
  if (ctx.typeInfo && (expr.kind === "Ident" || expr.kind === "Member") && checked.size === 1) {
    noteType(ctx, expr.span, { name: expr.name, type: typeName(type), ...(expr.memberOf ? { owner: expr.memberOf } : {}) });
  }
  return type;
}

/**
 * For editors: what a name at a place in the program's own code turned out
 * to be. Recorded only when compile() is given a `typeInfo` array.
 */
export function noteType(ctx, span, info) {
  if (!ctx.typeInfo || !span?.line) return;
  if (ctx.currentModule === "$std" || ctx.currentModule === "$arena") return;
  ctx.typeInfo.push({ line: span.line, col: span.col, endCol: span.endCol, file: span.file ?? null, ...info });
}

/** A function as it was called, with its types filled in: fn List[i32].map[string](self, f: fn(i32) -> string) -> List[string]. */
function calledSignature(fn, receiverType) {
  const params = fn.params.map((p, i) => (receiverType && i === 0 ? "self" : `${p.mutable ? "mut " : ""}${p.name}: ${typeName(p.type)}`));
  const owner = receiverType ? `${typeName(receiverType)}.` : "";
  const short = fn.shortName ?? fn.name;
  const ret = fn.returnType && fn.returnType.kind !== "void" ? ` -> ${typeName(fn.returnType)}` : "";
  return `fn ${owner}${short.startsWith("string_") && receiverType ? short.slice(7) : short}(${params.join(", ")})${ret}`;
}

const isPlainLiteral = (a) => a.kind === "IntLit" || a.kind === "FloatLit" ||
  (a.kind === "Unary" && a.op === "-" && (a.expr.kind === "IntLit" || a.expr.kind === "FloatLit"));

/** `Pair(first: 1, second: "x")`: the Pair[i32, string] it makes. */
function structInstance(def, expr, env, ctx, tools, expected) {
  if (!expr.typeArgs && expected?.kind === "struct" && ctx.structs.get(expected.name)?.template === def) return expected;
  const fields = def.ast.fields;
  const labeled = expr.args.length > 0 && expr.args.every((a) => a.kind === "LabeledArg");
  const values = labeled
    ? fields.map((f) => expr.args.find((a) => a.name === f.name)?.value ?? null)
    : expr.args;
  const pseudo = {
    typeParams: def.typeParams,
    shortName: def.shortName,
    params: fields.map((f) => ({ ast: f.type })),
    node: { returnType: null },
  };
  const call = { args: values.map((v) => v ?? { kind: "Missing" }), typeArgs: expr.typeArgs, span: expr.span };
  const bindings = inferTypeArgs(pseudo, call, ctx,
    (i, hint) => (values[i] ? typeOfExpr(values[i], env, ctx, tools, hint) : null), isPlainLiteral, null);
  return instantiateStruct(def, def.typeParams.map((p) => bindings.get(p)), ctx.structs, expr.span);
}

/**
 * f(1, size: 3): values given by name go to their parameters, and the
 * parameters left out get their default values. Rewrites expr.args, once.
 */
function fillArgs(expr, fn, receiver) {
  const params = fn?.node?.params?.slice(receiver ? 1 : 0);
  if (expr.argsFilled || !params) return;
  const named = expr.args.some((a) => a.kind === "LabeledArg");
  if (!named && expr.args.length >= params.length) return;
  const label = fn.shortName ?? fn.name;
  const out = new Array(params.length).fill(null);
  let i = 0;
  for (; i < expr.args.length && expr.args[i].kind !== "LabeledArg"; i++) {
    if (i >= params.length) err(`${label} takes ${params.length} value${params.length === 1 ? "" : "s"}, got ${expr.args.length}`, expr.span);
    out[i] = expr.args[i];
  }
  for (const a of expr.args.slice(i)) {
    if (a.kind !== "LabeledArg") err("a value without a name cannot come after a named one", a.span);
    const at = params.findIndex((p) => p.name === a.name);
    if (at < 0) err(`${label} has no parameter '${a.name}'; it has ${params.map((p) => p.name).join(", ")}`, a.span);
    if (out[at]) err(`'${a.name}' is given twice`, a.span);
    if (params[at].mutable) err(`'${a.name}' is a mut parameter: pass it in order, as mut x`, a.span);
    out[at] = a.value;
  }
  params.forEach((p, j) => {
    if (out[j]) return;
    if (!p.default) err(`missing value for '${p.name}' in this call to ${label}`, expr.span);
    out[j] = cloneTree(p.default);
  });
  expr.args = out;
  expr.argsFilled = true;
}

/** A generic function filled in for this call's types. */
function instantiateCall(template, expr, env, ctx, tools, expected, receiver) {
  const argType = (i, hint) => {
    const a = expr.args[i];
    return typeOfExpr(a.kind === "MutArg" ? a.target : a.kind === "LabeledArg" ? a.value : a, env, ctx, tools, hint);
  };
  // A generic function passed as a value takes its types from the parameter,
  // like a lambda does: xs.reduce(0.0, largest).
  for (const a of expr.args) {
    if (a.kind === "Ident" && !a.typeArgs) {
      const hit = lookupName(a.name, env, ctx);
      if (hit?.kind === "func" && hit.fn.generic && !hit.fn.builtin) a.genericValue = true;
    }
  }
  const call = receiver ? { ...expr, receiverType: typeOfExpr(receiver, env, ctx, tools) } : expr;
  const bindings = inferTypeArgs(template, call, ctx, argType, isPlainLiteral, expected);
  if (template.methodTemplate) {
    for (const [k, v] of template.ownerBindings) bindings.set(k, v);
    return instantiateFunction(template.methodTemplate, bindings, ctx, ctx.makeInfo, expr.span);
  }
  return instantiateFunction(template, bindings, ctx, ctx.makeInfo, expr.span);
}

/**
 * Runs f where a struct's field defaults are read: its module, its type
 * parameters, and no locals.
 */
export function inStructScope(def, ctx, f) {
  const saved = { aliases: ctx.aliases, module: ctx.currentModule };
  ctx.aliases = def.typeScope ?? ctx.baseAliases ?? ctx.aliases;
  ctx.currentModule = def.moduleName || ctx.entryModule;
  try {
    return f({ types: new Map(), declarationOf: () => null });
  } finally {
    ctx.aliases = saved.aliases;
    ctx.currentModule = saved.module;
  }
}

// The most values a tuple has for ==, < and hash: see tupleHelpers in std.js.
const TUPLE_MOST = 8;

/** The first value of tuple t, or t itself, that has no order for <; null if all do. */
function unordered(t, ctx) {
  if (t.kind === "tuple") return t.elements.map((e) => unordered(e, ctx)).find(Boolean) ?? null;
  if (isNumeric(t) || t.kind === "string") return null;
  if (t.kind === "struct" && operatorMethod(t, t, "<", ctx) === "cmp") return null;
  return t;
}

/** Whether hash() and Map keys accept a value of type t. */
export function hashable(t, ctx) {
  if (t.kind === "tuple") return t.elements.every((e) => hashable(e, ctx));
  return isNumeric(t) || t.kind === "bool" || t.kind === "string" || t.kind === "enum" || !!keyMethods(t, ctx);
}

/**
 * The method an operator on two values of struct type t means: cmp for <,
 * <=, > and >= when t has cmp(self, other: Self) -> i32; eq for == and !=
 * when t has eq(self, other: Self) -> bool. Otherwise null.
 */
function operatorMethod(lt, rt, op, ctx) {
  if (lt?.kind !== "struct" || !typeEquals(lt, rt) || enumOf(lt, ctx)) return null;
  const name = op === "==" || op === "!=" ? "eq" : "cmp";
  const m = findMethod(lt, name, ctx);
  const ret = name === "eq" ? tyBool() : tyI32();
  if (!m || m.generic || m.params.length !== 2 || !typeEquals(m.params[1].type, lt) || !typeEquals(m.returnType, ret)) return null;
  (ctx.interfaceMethods ??= new Set()).add(m);
  return name;
}

/** A struct's hash(self) -> i32 and eq(self, other: Self) -> bool, if it has both. */
function keyMethods(t, ctx) {
  if (t?.kind !== "struct" || enumOf(t, ctx)) return null;
  const hash = findMethod(t, "hash", ctx);
  const eq = findMethod(t, "eq", ctx);
  const fits = (m, params, ret) => m && !m.generic && m.params.length === params.length + 1 &&
    params.every((p, i) => typeEquals(m.params[i + 1].type, p)) && typeEquals(m.returnType, ret);
  if (!(fits(hash, [], tyI32()) && fits(eq, [t], tyBool()))) return null;
  (ctx.interfaceMethods ??= new Set()).add(hash).add(eq);
  return { hash, eq };
}

/** The text of an interface's method, as written: fn area(self) -> f64. */
function methodText(m, self) {
  const params = ["self", ...m.params.map((p, i) => `${p.name}: ${typeName(m.types[i])}`)];
  return `fn ${m.name}(${params.join(", ")})${m.ret.kind === "void" ? "" : ` -> ${typeName(m.ret)}`}`;
}

/**
 * Checks that each type parameter's type has the methods its interfaces
 * list. `bounds` maps a parameter to the interfaces written after it.
 */
export function checkBounds(bounds, params, args, ctx, span, label, via) {
  if (!bounds) return;
  params.forEach((param, i) => {
    const type = args[i];
    for (const node of bounds[param] ?? []) {
      const def = ctx.structs.get(node.name) ?? ctx.structs.get(`$std.${node.name}`);
      if (!def?.interface) err(`'${node.name}' is not an interface`, node.span ?? span);
      // A number, bool, string or plain enum is a Key as it is.
      if (def.name === "$std.Key" && hashable(type, ctx) && !keyMethods(type, ctx)) continue;
      // A plain enum has == as it is.
      if (def.name === "$std.Eq" && type.kind === "enum") continue;
      const scope = new Map([...ctx.baseAliases, ["Self", type]]);
      for (const m of def.methods) {
        const want = {
          name: m.name,
          params: m.params,
          types: m.params.map((p) => resolveAstType(p.type, ctx.structs, scope)),
          ret: m.returnType ? resolveAstType(m.returnType, ctx.structs, scope) : tyVoid(),
        };
        const have = findMethod(type, m.name, ctx, span);
        const fits = have && (have.generic || (have.params.length === want.types.length + 1 &&
          want.types.every((t, j) => typeEquals(have.params[j + 1].type, t)) && typeEquals(have.returnType, want.ret)));
        if (!fits) {
          const has = have && !have.generic
            ? `, but ${typeName(type)} has ${methodText({ name: m.name, params: have.params.slice(1), types: have.params.slice(1).map((p) => p.type), ret: have.returnType })}`
            : `, which ${typeName(type)} does not have`;
          const role = label === "Map" && param === "K" ? (via ? `a key of ${via}` : "a Map key") : `the ${param} in ${via ?? label}`;
          // The library's methods on this type would fail too: one error says it.
          (ctx.failedBounds ??= new Set()).add(typeName(type));
          err(`${typeName(type)} cannot be ${role}: ${def.shortName} needs ${methodText(want)}${has}`, span);
        }
        (ctx.interfaceMethods ??= new Set()).add(have);
      }
    }
  });
}

/**
 * xs[i] on a struct means xs.get(i), and xs[i] = v means xs.set(i, v): the
 * method, if the struct has it.
 */
export function indexMethod(type, name, ctx) {
  if (type?.kind !== "struct" || enumOf(type, ctx)) return null;
  return findMethod(type, name, ctx);
}

/** The type of a named function used as a value, as in xs.sort_by(shorter). */
export function functionValueType(fn, expr) {
  const why = fn.builtin ? "is built in"
    : fn.generic ? "is generic; pass a lambda that calls it, as in fn(x) => " + expr.name + "(x)"
    : fn.inline ? "is an inline fn"
    : fn.params.some((p) => p.mutable) ? "has mut parameters"
    : null;
  if (why) err(`'${expr.name}' cannot be used as a value: it ${why}`, expr.span);
  return tyFunc(fn.params.map((p) => p.type), fn.returnType);
}

/** Point or List[Point], read as an expression, as the type it names. */
function typeFromExpr(e) {
  if (e.kind === "Ident") return { kind: "TypeNamed", name: e.name, span: e.span };
  if (e.kind === "Index" && e.object.kind === "Ident") {
    const arg = typeFromExpr(e.index);
    return arg && { kind: "TypeNamed", name: e.object.name, args: [arg], span: e.span };
  }
  if (e.kind === "ArrayNew" && e.elementType.kind === "TypeNamed") {
    const arg = typeFromExpr(e.length);
    return arg && { ...e.elementType, args: [arg] };
  }
  return null;
}

/**
 * A generic function used as a value: largest[i32], or plain largest where a
 * function type is expected, which tells the types.
 */
function genericFunctionValue(template, expr, ctx, expected) {
  const want = unwrapNullable(expected);
  if (!expr.typeArgs && want?.kind !== "func") {
    err(`'${expr.name}' is generic; give its types, as in ${expr.name}[${template.typeParams.join(", ")}], or use it where a function type is expected`, expr.span);
  }
  const call = { typeArgs: expr.typeArgs, args: [], span: expr.span };
  let bindings;
  if (expr.typeArgs) {
    bindings = inferTypeArgs(template, call, ctx, null, isPlainLiteral, null);
  } else {
    if (want.params.length !== template.params.length) {
      err(`'${expr.name}' takes ${template.params.length} argument${template.params.length === 1 ? "" : "s"}, but a ${typeName(want)} is expected here`, expr.span);
    }
    // The expected parameter types stand in for arguments.
    const args = want.params.map(() => ({ kind: "Ident", name: "$arg", span: expr.span }));
    bindings = inferTypeArgs(template, { args, span: expr.span }, ctx, (i) => want.params[i], () => false,
      want.ret?.kind === "infer" || want.ret?.kind === "void" ? null : want.ret);
  }
  return instantiateFunction(template, bindings, ctx, ctx.makeInfo, expr.span);
}

/** The names a lambda reads from around it: free names, minus its own. */
export function freeNames(lambda) {
  const free = new Set();
  const walkBlock = (stmts, bound) => {
    const scope = new Set(bound);
    for (const s of stmts) walkStmt(s, scope);
  };
  const walkStmt = (s, scope) => {
    if (!s) return;
    switch (s.kind) {
      case "Let":
        walk(s.init, scope);
        if (s.names) s.names.forEach((n) => scope.add(n));
        else scope.add(s.name);
        return;
      case "For": {
        const h = s.header;
        for (const key of ["start", "end", "step", "iter"]) walk(h[key], scope);
        const inner = new Set(scope);
        inner.add(s.name);
        if (h.indexName) inner.add(h.indexName);
        walkBlock(s.body.stmts, inner);
        return;
      }
      case "IfLet": {
        walk(s.init, scope);
        const inner = new Set(scope);
        inner.add(s.name);
        walkBlock(s.thenBlock.stmts, inner);
        if (s.elseBlock) walkAny(s.elseBlock, scope);
        return;
      }
      case "Match":
        walk(s.expr, scope);
        for (const arm of s.arms) walkArm(arm, scope);
        return;
      default:
        walkAny(s, scope);
    }
  };
  const walkArm = (arm, scope) => {
    const inner = new Set(scope);
    for (const p of arm.patterns ?? []) for (const b of patternNames(p)) inner.add(b);
    if (arm.guard) walk(arm.guard, inner);
    if (arm.body?.stmts) walkBlock(arm.body.stmts, inner);
    else walkAny(arm.body ?? arm.value, inner);
  };
  const walk = (node, scope) => {
    if (!node || typeof node !== "object") return;
    if (node.kind === "Ident") {
      if (!scope.has(node.name)) free.add(node.name);
      return;
    }
    if (node.kind === "Lambda") {
      const inner = new Set(scope);
      node.params.forEach((p) => inner.add(p.name));
      if (node.body) walkBlock(node.body.stmts, inner);
      else walk(node.value, inner);
      return;
    }
    if (node.kind === "Block") return walkBlock(node.stmts, scope);
    if (node.kind && /^(Let|For|IfLet|Match)$/.test(node.kind)) return walkStmt(node, scope);
    if (node.kind === "MatchExpr" || node.arms) {
      walk(node.expr ?? node.subject, scope);
      for (const arm of node.arms) walkArm(arm, scope);
      return;
    }
    walkAny(node, scope);
  };
  const walkAny = (node, scope) => {
    if (Array.isArray(node)) return node.forEach((n) => walk(n, scope));
    for (const [key, value] of Object.entries(node)) {
      if (key === "span" || key === "type" || key === "returnType" || key === "elementType" || !value || typeof value !== "object") continue;
      if (Array.isArray(value)) value.forEach((v) => (v?.kind === "Block" ? walk(v, scope) : v?.stmts ? walkBlock(v.stmts, scope) : walk(v, scope)));
      else if (value.stmts && !value.kind) walkBlock(value.stmts, scope);
      else walk(value, scope);
    }
  };
  walk(lambda, new Set());
  return free;
}

/** The types a lambda's parameters and result have, from what it says and what is expected. */
function lambdaType(expr, env, ctx, tools, expected) {
  const want = unwrapNullable(expected)?.kind === "func" ? unwrapNullable(expected) : null;
  if (want && want.params.length !== expr.params.length) {
    err(`this lambda takes ${expr.params.length} value${expr.params.length === 1 ? "" : "s"}, but ${typeName(want)} is expected here`, expr.span);
  }
  const params = expr.params.map((p, i) => {
    if (p.type) {
      const t = resolveAstType(p.type, ctx.structs, ctx.aliases);
      if (want && !typeEquals(t, want.params[i])) err(`'${p.name}' is ${typeName(t)}, but ${typeName(want)} is expected here`, p.span);
      return t;
    }
    if (want) return want.params[i];
    err(`give '${p.name}' a type, as in fn(${p.name}: i32) => ...; nothing here says what it is`, p.span ?? expr.span);
  });
  let ret = expr.returnType ? resolveAstType(expr.returnType, ctx.structs, ctx.aliases)
    : want && want.ret.kind !== "infer" ? want.ret : null;
  if (want && ret && want.ret.kind !== "infer" && !typeEquals(ret, want.ret)) {
    err(`this lambda gives ${typeName(ret)}, but ${typeName(want)} is expected here`, expr.span);
  }
  const inner = { ...env, returnType: ret, types: new Map([...env.types, ...expr.params.map((p, i) => [p.name, params[i]])]) };
  if (expr.value) {
    const vt = typeOfExpr(expr.value, inner, ctx, tools, ret && ret.kind !== "void" ? ret : null);
    if (!ret) ret = vt;
    else if (ret.kind !== "void" && !isAssignable(vt, ret)) {
      err(`this lambda should give ${typeName(ret)}, but its value is ${typeName(vt)}${conversionHint(vt, ret)}`, expr.value.span);
    }
  } else if (!ret) ret = tyVoid();
  return tyFunc(params, ret);
}

/** A struct's `to_str(self) -> string` method, which print and str use. */
export function toStrMethod(t, ctx) {
  if (t?.kind !== "struct" || enumOf(t, ctx)) return null;
  const m = findMethod(t, "to_str", ctx);
  return m && m.params.length === 1 && m.returnType?.kind === "string" ? m : null;
}

/** Why a call may give nothing: its function says no return type. */
export const NO_VALUE_HINT = "; a function gives a value only when it names its type, as in fn twice(n: i32) -> i32";

/** The error for a type print cannot show, naming the part that has no text. */
export function noTextError(t, ctx) {
  if (t.kind === "void") return `this gives no value to turn into text${NO_VALUE_HINT}`;
  let part = t;
  for (;;) {
    const def = part.kind === "struct" ? ctx.structs.get(part.name) : null;
    const parts = part.kind === "tuple" ? part.elements : def?.template?.moduleName === "$std" ? def.typeArgs : [];
    const inner = parts.find((p) => !canStringify(p, ctx));
    if (!inner) break;
    part = inner;
  }
  const where = part === t ? "" : ` in ${typeName(t)}`;
  const fix = part.kind === "struct" && !enumOf(part, ctx) ? `; give ${typeName(part)} a to_str(self) -> string method` : "";
  return `cannot turn ${typeName(part)}${where} into text${fix}`;
}

/** Whether print, str and "\{x}" can turn a value of type t into text. */
export function canStringify(t, ctx, seen = new Set()) {
  if (isNumeric(t) || t.kind === "bool" || t.kind === "string") return true;
  if (t.kind === "tuple") return t.elements.every((e) => canStringify(e, ctx, seen));
  if (t.kind === "array") return canStringify(t.element, ctx, seen);
  const def = t.kind === "struct" ? ctx.structs.get(t.name) : null;
  // A library List or Map prints its values, so they must print too.
  if (def?.template?.moduleName === "$std" && !def.typeArgs.every((a) => canStringify(a, ctx, seen))) return false;
  if (toStrMethod(t, ctx)) return true;
  const info = enumOf(t, ctx);
  if (!info) return false;
  if (seen.has(t.name)) return true;
  seen.add(t.name);
  return info.variants.every((v) => v.fields.every((f) => canStringify(f.type, ctx, seen)));
}

/** A method of a type: a struct's own, a built-in type's, or one made from a generic struct's. */
export function findMethod(type, name, ctx, span = null) {
  const own = ctx.methods.get(methodKey(type))?.get(name);
  if (own) return own;
  return type?.kind === "struct" ? genericMethod(type, name, ctx, ctx.makeInfo, span) : null;
}

/** The enum a type is, or null. A plain enum is an `enum` type; one with values is a struct. */
export function enumOf(type, ctx) {
  if (!type || (type.kind !== "enum" && type.kind !== "struct")) return null;
  return ctx.structs.get(type.name)?.enum ?? null;
}

export function enumType(name, ctx) {
  return ctx.structs.get(name).unitEnum ? { kind: "enum", name } : tyStruct(name);
}

/** `Color.Red` or `geo.Shape.Circle`: the enum and variant a member names, or null. */
export function variantRef(expr, env, ctx) {
  if (expr?.kind !== "Member") return null;
  if (expr.$variant) return expr.$variant;
  const obj = expr.object;
  let hit = null;
  if (obj.kind === "Ident") {
    if (env.types.has(obj.name)) return null;
    hit = lookupName(obj.name, env, ctx);
    // Option and Result come with Indy.
    if (!hit && !moduleRecord(obj.name, env, ctx) && ctx.structs.get(`$std.${obj.name}`)?.ast?.variants) {
      hit = { kind: "struct", structName: `$std.${obj.name}` };
    }
  } else if (obj.kind === "Member" && obj.object.kind === "Ident" && !env.types.has(obj.object.name)) {
    const mod = moduleRecord(obj.object.name, env, ctx);
    if (mod) hit = visibleMember(mod, obj.name, ctx, obj.span);
  }
  if (hit?.kind !== "struct") return null;
  const def = ctx.structs.get(hit.structName);
  if (def?.generic && def.ast.variants && !obj.typeArgs) {
    // Option.None: which Option is found from its use.
    const variant = def.ast.variants.find((v) => v.name === expr.name);
    if (!variant) err(`${def.shortName} has no variant '${expr.name}'. It has ${def.ast.variants.map((v) => v.name).join(", ")}.${didYouMean(expr.name, def.ast.variants.map((v) => v.name)).replace("; did", " Did")}`, expr.span);
    return { template: def, variantName: expr.name, fields: variant.fields, span: expr.span };
  }
  if (obj.typeArgs) {
    if (!def?.generic) err(`${def?.shortName ?? obj.name} takes no type arguments`, obj.span);
    if (obj.typeArgs.length !== def.typeParams.length) {
      err(`${def.shortName} takes ${def.typeParams.length} type argument${def.typeParams.length === 1 ? "" : "s"}, got ${obj.typeArgs.length}`, obj.span);
    }
    const args = obj.typeArgs.map((node) => resolveAstType(node, ctx.structs, ctx.aliases));
    const inst = ctx.structs.get(instantiateStruct(def, args, ctx.structs, obj.span).name);
    const variant = inst.enum.variants.find((v) => v.name === expr.name);
    if (!variant) err(`${def.shortName} has no variant '${expr.name}'. It has ${inst.enum.variants.map((v) => v.name).join(", ")}.${didYouMean(expr.name, inst.enum.variants.map((v) => v.name)).replace("; did", " Did")}`, expr.span);
    expr.$variant = { name: inst.name, def: inst, variant };
    return expr.$variant;
  }
  if (!def?.enum) return null;
  const variant = def.enum.variants.find((v) => v.name === expr.name);
  if (!variant) err(`${def.shortName} has no variant '${expr.name}'. It has ${def.enum.variants.map((v) => v.name).join(", ")}.${didYouMean(expr.name, def.enum.variants.map((v) => v.name)).replace("; did", " Did")}`, expr.span);
  return { name: hit.structName, def, variant };
}

/** Variants of Option and Result that can be written without the enum's name. */
const STD_VARIANTS = { __proto__: null, Some: "Option", None: "Option", Ok: "Result", Err: "Result" };

/** Turns a bare Some, None, Ok, or Err into Option.Some and so on, in place. */
function qualifyStdVariant(node) {
  const owner = STD_VARIANTS[node.name];
  node.kind = "Member";
  node.object = { kind: "Ident", name: owner, span: node.span };
}

/**
 * A variant of a generic enum, made concrete: Option[i32].Some. The types
 * come from where the value goes, or else from the values it carries.
 */
function concreteVariant(ref, args, env, ctx, tools, expected) {
  const { template } = ref;
  const want = unwrapNullable(expected);
  let type;
  if (want?.kind === "struct" && ctx.structs.get(want.name)?.template === template) {
    type = want;
  } else {
    const labeled = args.length && args.every((a) => a.kind === "LabeledArg");
    const ordered = ref.fields.map((f, i) => (labeled ? args.find((a) => a.name === f.name)?.value : args[i]));
    const pseudo = {
      typeParams: template.typeParams,
      params: ref.fields.map((f) => ({ ast: f.type })),
      shortName: `${template.shortName}.${ref.variantName}`,
      node: { returnType: null },
    };
    const call = { args: ordered.filter(Boolean), span: ref.span };
    let bindings;
    try {
      bindings = inferTypeArgs(pseudo, call, ctx, (i, hint) => typeOfExpr(call.args[i], env, ctx, tools, hint), isPlainLiteral, null);
    } catch (e) {
      if (!String(e.detail).startsWith("cannot tell")) throw e;
      const missing = template.typeParams.join(", ");
      err(`cannot tell which ${template.shortName} this ${ref.variantName} is; give it a type, as in let x: ${template.shortName}[${missing}] = ...`, ref.span);
    }
    type = instantiateStruct(template, template.typeParams.map((p) => bindings.get(p)), ctx.structs, ref.span);
  }
  const def = ctx.structs.get(type.name);
  return { name: type.name, def, variant: def.enum.variants.find((v) => v.name === ref.variantName) };
}

/** Checks a variant's values and puts them in field order on ref.args. */
function checkVariantArgs(ref, expr, env, ctx, tools, expected) {
  if (ref.template) {
    const concrete = concreteVariant(ref, expr.args, env, ctx, tools, expected);
    delete ref.template;
    Object.assign(ref, concrete);
  }
  const { def, variant } = ref;
  const label = `${def.shortName}.${variant.name}`;
  if (!variant.fields.length) err(`${label} has no values; write it without ()`, expr.span);
  if (expr.args.length !== variant.fields.length) {
    err(`${label} takes ${variant.fields.length} value${variant.fields.length === 1 ? "" : "s"}, got ${expr.args.length}`, expr.span);
  }
  nameLeadingArgs(expr.args, variant.fields, expr.span);
  const labeled = expr.args.every((a) => a.kind === "LabeledArg");
  if (!labeled && expr.args.some((a) => a.kind === "LabeledArg")) err("mix of labeled and positional values", expr.span);
  const ordered = variant.fields.map((f, i) => {
    if (!labeled) return expr.args[i];
    const arg = expr.args.find((a) => a.name === f.name);
    if (!arg) err(`${label} needs ${f.name}`, expr.span);
    return arg.value;
  });
  ordered.forEach((arg, i) => {
    const field = variant.fields[i];
    if (arg.kind === "MutArg") err("a variant's value cannot be mut", arg.span);
    const t = typeOfExpr(arg, env, ctx, tools, field.type);
    if (!isAssignable(t, field.type)) {
      err(`${label} ${field.name} expects ${typeName(field.type)}, got ${typeName(t)}${conversionHint(t, field.type)}`, arg.span);
    }
  });
  ref.args = ordered;
  return enumType(ref.name, ctx);
}

/** Where methods of a type are registered: a struct's name, or a built-in type's. */
const METHOD_KINDS = new Set(["i32", "i64", "u32", "u64", "f32", "f64", "bool"]);

export function methodKey(type) {
  if (type.kind === "struct") return type.name;
  if (METHOD_KINDS.has(type.kind)) return type.kind;
  if (type.kind === "string") return "string";
  if (type.kind === "array" && type.element.kind === "string") return "string[]";
  return null;
}

function closureTarget(type, callee) {
  if (isNullable(type) || (type?.kind === "struct" && type.name.startsWith("$std.Option["))) {
    err("this function value might be missing; check it with if let first", callee.span);
  }
  if (type?.kind !== "func") err(`${typeName(type)} is not a function, so it cannot be called`, callee.span);
  return { closure: type };
}

/** Every name a plain identifier could mean here: locals, then the module's and the program's. */
function visibleNames(env, ctx) {
  const mod = currentMod(ctx);
  const names = [...(env?.types?.keys() ?? [])];
  for (const ns of [mod, ctx.globalNS]) {
    if (!ns) continue;
    for (const bucket of [ns.consts, ns.vars, ns.funcs]) names.push(...(bucket?.keys() ?? []));
  }
  names.push(...ctx.consts.keys());
  for (const [name, fn] of ctx.funcs) if (fn.builtin || fn.extern || !mod) names.push(name);
  return names.filter((n) => !n.includes("."));
}

/** The fields a value of this type has: read without parentheses. */
/** A struct of a library (List, Map, Set): its fields are its own business. */
export function libraryStruct(s, ctx) {
  return !!s?.moduleName?.startsWith("$") && !ctx.currentModule?.startsWith("$");
}

/** The fields code here may read: a library struct's _fields are its own. */
function visibleFields(s, ctx) {
  const fields = s?.fields ?? [];
  return libraryStruct(s, ctx) ? fields.filter((f) => !f.name.startsWith("_")) : fields;
}

function fieldNames(type, ctx) {
  if (type?.kind === "struct") return visibleFields(ctx.structs.get(type.name), ctx).map((f) => f.name);
  if (type?.kind === "string" || type?.kind === "array") return ["len"];
  if (type?.kind === "memslice") return ["len", "offset"];
  return [];
}

/** "; did you mean .len?" or "; did you mean .push()?": a field shows as one, a method with its parentheses. */
function memberHint(name, type, ctx) {
  const fields = fieldNames(type, ctx);
  const hint = didYouMean(name, memberNames(type, ctx), (c) => (fields.includes(c) ? `.${c}` : `.${c}()`));
  // xs.map(...) on an array: List has it.
  if (!hint && type?.kind === "array" && ctx.genericMethods.get(`${STD_MODULE}.List`)?.has(name)) {
    return `; .to_list() copies the array into a List, which has ${name}`;
  }
  return hint;
}

/** The methods and fields a value of this type has, for a hint. */
function memberNames(type, ctx) {
  const names = [...(ctx.methods.get(methodKey(type))?.keys() ?? [])];
  if (type?.kind === "struct") {
    const def = ctx.structs.get(type.name);
    names.push(...visibleFields(def, ctx).map((f) => f.name));
    if (def?.template) names.push(...(ctx.genericMethods.get(def.template.name)?.keys() ?? []));
  }
  if (type?.kind === "string" || type?.kind === "array") names.push("len");
  if (type?.kind === "array") names.push("to_list");
  if (type?.kind === "memslice") names.push("len", "offset", "sub");
  return names;
}

/** For a name used alone: the enum variants it could be, written in full. */
function variantHint(name, ctx) {
  const owners = new Set();
  for (const def of ctx.structs.values()) {
    if (!def.enum || def.name.startsWith("$std.")) continue;
    if (def.enum.variants.some((v) => v.name === name)) owners.add((def.template ?? def).shortName ?? def.name);
  }
  if (!owners.size) return "";
  return `; a variant is written with its enum: ${[...owners].map((o) => `${o}.${name}`).join(" or ")}`;
}

function resolveCall(expr, env, ctx, tools) {
  const { callee } = expr;
  let hit;
  if (callee.kind === "Ident") {
    hit = lookupName(callee.name, env, ctx);
    if (!hit && STD_VARIANTS[callee.name]) {
      qualifyStdVariant(callee);
      return resolveCall(expr, env, ctx, tools);
    }
    const oldConversion = !hit && /^(?:i32|i64|u32|u64|f64)_(i32|i64|u32|u64|f64)$/.exec(callee.name);
    if (oldConversion) err(`'${callee.name}' is gone: write ${oldConversion[1]}(x), which converts from any number type`, callee.span);
    if (!hit) err(`unknown function '${callee.name}'${variantHint(callee.name, ctx) || didYouMean(callee.name, visibleNames(env, ctx))}`, callee.span);
  } else if (callee.kind === "Member") {
    const variant = variantRef(callee, env, ctx);
    if (variant) return { variant };
    // scratch.load_i32(p): a method of a named memory.
    const memory = callee.object.kind === "Ident" && namedMemory(callee.object.name, env, ctx);
    if (memory) return { fn: namedMemoryMethod(memory, callee.name, ctx, callee.span ?? expr.span) };
    const mod = callee.object.kind === "Ident" && moduleRecord(callee.object.name, env, ctx);
    if (mod) {
      hit = visibleMember(mod, callee.name, ctx, expr.span);
    } else {
      const type = typeOfExpr(callee.object, env, ctx, tools);
      if (isNullable(type)) err("dereference nullable with if let or ?? first", callee.span);
      // s.sub(start, length): a view of part of a slice, as subslice_f32 gives.
      if (type?.kind === "memslice" && callee.name === "sub") {
        const sub = ctx.funcs.get(`subslice_${type.storage}`);
        // A slice of a named memory gives one of the same memory.
        return { fn: type.memory ? { ...sub, params: [{ ...sub.params[0], type }, ...sub.params.slice(1)], returnType: type } : sub, receiver: callee.object };
      }
      if (type?.kind === "array" && callee.name === "to_list") {
        if (expr.args.length) err("to_list takes no arguments", expr.span);
        const list = instantiateStruct(ctx.structs.get("$std.List"), [type.element], ctx.structs, expr.span);
        noteType(ctx, callee.span ?? expr.span, { name: "to_list", signature: `fn ${typeName(type)}.to_list(self) -> ${typeName(list)}` });
        arrayToListCall(expr, list.name);
        return resolveCall(expr, env, ctx, tools);
      }
      const method = findMethod(type, callee.name, ctx, callee.span ?? expr.span);
      // A library's _methods are its own.
      if (method && callee.name.startsWith("_") && !callee.internal && method.moduleName?.startsWith("$") && !ctx.currentModule?.startsWith("$")) {
        err(`'${callee.name}' is private`, expr.span);
      }
      if (method) {
        // A method an interface asks for can be called by the generic code
        // that asked, in whatever module.
        if (!method.pub && method.moduleName && method.moduleName !== ctx.currentModule && !ctx.interfaceMethods?.has(method)) {
          err(`'${callee.name}' is private`, expr.span);
        }
        return { fn: method, receiver: callee.object };
      }
      // self.on_click(): a field that holds a function.
      if (type?.kind === "struct") {
        const field = ctx.structs.get(type.name)?.fields.find((f) => f.name === callee.name);
        if (field && (unwrapNullable(field.type).kind === "func" || optionArg(field.type, ctx)?.kind === "func")) return closureTarget(field.type, callee);
        const def = ctx.structs.get(type.name);
        if (def?.placeholder) err(`${def.shortName} has no method '${callee.name}': ${def.promise}`, callee.span);
        if (def && !def.enum && !field) err(`${typeName(type)} has no method '${callee.name}'${memberHint(callee.name, type, ctx)}`, callee.span);
      }
      // s.len(): len is a field, read without parentheses.
      if (fieldNames(type, ctx).includes(callee.name)) {
        err(`'${callee.name}' is a field of ${typeName(type)}, not a method: write .${callee.name} without parentheses`, callee.span);
      }
      if (type && type.kind !== "struct" && callee.name) err(`${typeName(type)} has no method '${callee.name}'${memberHint(callee.name, type, ctx)}`, callee.span);
    }
  } else {
    // make_adder(2)(3), handlers[i](x): any value that is a function.
    return closureTarget(typeOfExpr(callee, env, ctx, tools), callee);
  }
  if (hit?.kind === "func") return { fn: hit.fn };
  if (hit?.kind === "struct") {
    return { constructorExpr: { kind: "StructNew", name: hit.structName, args: expr.args, span: expr.span } };
  }
  if (hit?.kind === "local" && (unwrapNullable(env.types.get(callee.name))?.kind === "func" || optionArg(env.types.get(callee.name), ctx)?.kind === "func")) {
    return closureTarget(env.types.get(callee.name), callee);
  }
  if (hit?.kind === "var" && (unwrapNullable(hit.v.type)?.kind === "func" || optionArg(hit.v.type, ctx)?.kind === "func")) return closureTarget(hit.v.type, callee);
  if (hit?.kind === "local") {
    const span = env.declarationOf(callee.name);
    const where = span ? ` at ${span.line}:${span.col}` : "";
    err(`'${callee.name}' is not callable. A local binding declared${where} has this name.`, callee.span);
  }
  if (callee.name) err(`'${callee.name}' is not callable`, callee.span);
  err("expected a function or method name", callee.span);
}

const INTEGER_BINARY = new Set(["+", "-", "*", "/", "%", "&", "|", "^", "<<", ">>", ">>>"]);
const COMPARISONS = new Set(["==", "!=", "<", ">", "<=", ">="]);

export function binaryTypes(expr, env, ctx, tools, expected) {
  // An integer literal takes its type from the other operand, or from the
  // surrounding expression when both sides are literals.
  // An i64? expected is an i64 here: the value becomes Some of it.
  const wanted = optionArg(expected, ctx) ?? expected;
  const context = INTEGER_BINARY.has(expr.op) && (isInt(wanted) || wanted?.kind === "f32") ? wanted : null;
  const matching = INTEGER_BINARY.has(expr.op) || COMPARISONS.has(expr.op);
  // opt == None: a bare None or Err takes its type from the other side.
  const hint = (t) => (matching && (isInt(t) || t.kind === "f32" || (COMPARISONS.has(expr.op) && t.kind === "struct")) ? t : context);
  let left;
  try {
    left = typeOfExpr(expr.left, env, ctx, tools, context);
  } catch (error) {
    if (!COMPARISONS.has(expr.op) || !String(error.detail).startsWith("cannot tell which")) throw error;
    const right = typeOfExpr(expr.right, env, ctx, tools, context);
    return { left: typeOfExpr(expr.left, env, ctx, tools, right), right };
  }
  const right = typeOfExpr(expr.right, env, ctx, tools, hint(left));
  // A float literal on the left of an f32 is an f32 too.
  if (matching && ((left.kind === "i32" && isInt(right) && right.kind !== "i32") || (left.kind === "f64" && right.kind === "f32"))) {
    left = typeOfExpr(expr.left, env, ctx, tools, right);
  }
  return { left, right };
}

function checkExpression(expr, env, ctx, tools, expected) {
  switch (expr.kind) {
    case "IntLit": {
      if (isInt(expected)) return unwrapNullable(expected);
      // Where an i64? is expected, 0 is an i64 (and becomes Some(0)).
      const arg = optionArg(expected, ctx);
      if (arg && isInt(arg)) return arg;
      return tyI32();
    }
    case "FloatLit":
      // A float literal is an f64 unless an f32 (or an f32?) is expected.
      if (unwrapNullable(expected)?.kind === "f32" || optionArg(expected, ctx)?.kind === "f32") return tyF32();
      return tyF64();
    case "BoolLit":
      return tyBool();
    case "NullLit": {
      // null is None: the empty value of a T?, which is an Option[T].
      if (expected && optionArg(expected, ctx)) {
        for (const k of Object.keys(expr)) if (k !== "span") delete expr[k];
        expr.kind = "Ident";
        expr.name = "None";
        return checkExpression(expr, env, ctx, tools, expected);
      }
      if (expected && isNullable(expected)) return expected;
      if (expected && canBeNullable(expected)) return asNullable(expected);
      err("null needs a type to be missing from: write the type, as in let x: i32? = null", expr.span);
      break;
    }
    case "StringLit": {
      for (const p of expr.parts) {
        if (p.kind !== "expr") continue;
        const t = typeOfExpr(p.value, env, ctx, tools);
        if (p.format?.radix && !isInt(t)) err(`:${p.format.radix} shows an integer in another base, not ${typeName(t)}`, p.value.span);
        if (p.format?.precision != null && !p.format.radix && !isNumeric(t)) err(`.${p.format.precision} sets the digits after the point of a number, not ${typeName(t)}`, p.value.span);
      }
      return tyString();
    }
    case "Ident": {
      const hit = lookupName(expr.name, env, ctx);
      if (hit?.kind === "const") return hit.c.type;
      if (hit?.kind === "var") return hit.v.type;
      if (hit?.kind === "local") return env.types.get(expr.name);
      if (hit?.kind === "func" && hit.fn.generic && !hit.fn.builtin) {
        expr.fnInstance = genericFunctionValue(hit.fn, expr, ctx, expected);
        return functionValueType(expr.fnInstance, expr);
      }
      if (expr.typeArgs) err(`'${expr.name}' takes no type arguments`, expr.span);
      if (hit?.kind === "func") return functionValueType(hit.fn, expr);
      if (!hit && STD_VARIANTS[expr.name]) {
        qualifyStdVariant(expr);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      err(`undefined variable '${expr.name}'${variantHint(expr.name, ctx) || didYouMean(expr.name, visibleNames(env, ctx))}`, expr.span);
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
      if (refNeedsInit(el)) err(`array of ${typeName(el)} needs explicit element values`, expr.span);
      const lenT = typeOfExpr(expr.length, env, ctx, tools);
      if (!typeEquals(lenT, tyI32())) err("array length must be i32", expr.length.span);
      return tyArray(el);
    }
    case "Lambda":
      return lambdaType(expr, env, ctx, tools, expected);
    case "Try": {
      const inner = typeOfExpr(expr.expr, env, ctx, tools);
      const def = inner.kind === "struct" ? ctx.structs.get(inner.name) : null;
      const kind = def?.template?.name;
      if (kind !== "$std.Result" && kind !== "$std.Option") err(`? works on a Result or an Option, not ${typeName(inner)}`, expr.span);
      const ret = env.returnType;
      const retKind = ret?.kind === "struct" ? ctx.structs.get(ret.name)?.template?.name : null;
      if (kind === "$std.Result") {
        const errT = def.typeArgs[1];
        if (retKind !== "$std.Result") err(`? hands an Err to the caller, so this function must return a Result[..., ${typeName(errT)}]`, expr.span);
        const retErr = ctx.structs.get(ret.name).typeArgs[1];
        if (!typeEquals(errT, retErr)) {
          expr.convert = errorConversion(errT, retErr, ctx);
          if (!expr.convert) {
            err(`? would hand on an error of type ${typeName(errT)}, but this function's errors are ${typeName(retErr)}. ` +
              `It can turn errors into text for a string, or into the variant of an enum that holds a ${typeName(errT)}.`, expr.span);
          }
        }
      } else if (retKind !== "$std.Option") {
        err("? hands None to the caller, so this function must return an Option", expr.span);
      }
      return def.typeArgs[0];
    }
    case "ArrayLit": {
      const context = unwrapNullable(expected);
      const setDef = context?.kind === "struct" ? ctx.structs.get(context.name) : null;
      if (setDef?.template?.name === "$std.Set") {
        // [1, 2, 3] where a Set is wanted: the List of them, made a set.
        const list = instantiateStruct(ctx.structs.get("$std.List"), setDef.typeArgs, ctx.structs, expr.span);
        const object = arrayToSet(expr, list);
        typeOfExpr(object, env, ctx, tools, list);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      if (context?.kind === "struct" && ctx.structs.get(context.name)?.template?.name === "$std.List") {
        // [1, 2, 3] where a List is wanted builds one: List(items: [1, 2, 3], len: 3).
        arrayToList(expr, context.name);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      if (!expr.elements.length && context?.kind !== "array") {
        err("empty array literal needs a type context", expr.span);
      }
      const el = context?.kind === "array"
        ? context.element
        : typeOfExpr(expr.elements[0], env, ctx, tools);
      if (el.kind === "void") err("array elements must produce a value", expr.span);
      for (const e of expr.elements) {
        const given = typeOfExpr(e, env, ctx, tools, el);
        if (!isAssignable(given, el)) {
          err(`array literal element type mismatch: ${typeName(given)} where ${typeName(el)} is expected${conversionHint(given, el)}`, e.span);
        }
      }
      return tyArray(el);
    }
    case "StructNew": {
      const mod = currentMod(ctx);
      const name = mod?.structs.get(expr.name) ?? expr.name;
      // Another module sees its own structs and the library's, not the entry module's.
      const own = !mod || ctx.currentModule === ctx.entryModule || name !== expr.name || /[.[]/.test(expr.name);
      const found = (own ? ctx.structs.get(name) : null) ?? ctx.structs.get(`$std.${name}`);
      if (!found && STD_VARIANTS[expr.name] && !lookupName(expr.name, env, ctx)) {
        // Some(3): a variant of Option, written alone.
        qualifyVariant(expr, STD_VARIANTS[name], name);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      if (!found) err(`unknown struct '${expr.name}'${variantHint(expr.name, ctx) || didYouMean(expr.name, [...ctx.structs.values()].filter((d) => !d.enum && !d.interface && !d.typeArgs).map((d) => d.shortName ?? d.name))}`, expr.span);
      if (!found.enum && !expr.base) nameLeadingArgs(expr.args, found.ast?.fields ?? found.fields ?? [], expr.span);
      // P(..p, x: 5): p gives each field not named, so p decides the type.
      const baseT = expr.base ? typeOfExpr(expr.base, env, ctx, tools, found.generic ? expected : tyStruct(found.name)) : null;
      const fromBase = baseT?.kind === "struct" && ctx.structs.get(baseT.name);
      if (expr.base && !(fromBase === found || (found.generic && fromBase?.template === found))) {
        err(`..${expr.base.kind === "Ident" ? expr.base.name : "value"} copies a ${found.shortName ?? found.name}, but it is ${typeName(baseT)}`, expr.baseSpan ?? expr.span);
      }
      const s = expr.base ? fromBase : found.generic ? ctx.structs.get(structInstance(found, expr, env, ctx, tools, expected).name) : found;
      if (expr.typeArgs && !found.generic) err(`${found.shortName} takes no type arguments`, expr.span);
      if (expr.base && expr.args.some((a) => a.kind !== "LabeledArg")) err(`after ..${expr.base.kind === "Ident" ? expr.base.name : "value"}, name each field you change: ${s.shortName ?? s.name}(..p, ${s.fields[0]?.name ?? "field"}: value)`, expr.span);
      if (s.unitEnum && expr.args.length === 1 && expr.args[0].kind !== "LabeledArg" && expr.args[0].kind !== "MutArg") {
        // Color(n): the variant numbered n, in declaration order from 0.
        const arg = expr.args[0];
        const count = s.enum.variants.length;
        const span = expr.span;
        const at = typeOfExpr(arg, env, ctx, tools, tyI32());
        if (at.kind !== "i32") err(`an enum's variant number is an i32, got ${typeName(at)}${conversionHint(at, tyI32())}`, arg.span ?? span);
        const literal = arg.kind === "IntLit" ? arg.value : null;
        if (literal !== null && (literal < 0 || literal >= count)) err(`${s.shortName} has variants 0..${count}, so ${s.shortName}(${literal}) is none of them`, span);
        const value = literal !== null ? arg : {
          kind: "Call",
          callee: { kind: "Ident", name: `${STD_MODULE}.__enum_check`, span },
          args: [arg, { kind: "IntLit", value: count, raw: String(count), span }, { kind: "StringLit", parts: [{ kind: "text", value: s.shortName }], span }],
          span,
        };
        replaceNode(expr, { kind: "EnumOf", value, type: { kind: "enum", name: s.name }, span });
        tools.expressionTypes.delete(expr);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      if (s.enum) err(`${s.shortName} is an enum; make a value with ${s.shortName}.${s.enum.variants[0].name}`, expr.span);
      if (libraryStruct(s, ctx) && expr.args.length && !expr.internal) {
        const short = found.shortName ?? found.name;
        const list = short === "List" ? ", or write [1, 2, 3] where a List is expected" : "";
        err(`${short}(...) takes no values: ${short}[...]() makes an empty one${list}`, expr.span);
      }
      const required = s.fields.filter((f) => !f.default).length;
      const positionalCount = expr.args.filter((a) => a.kind !== "LabeledArg").length;
      if (positionalCount && (expr.args.length > s.fields.length || s.fields.slice(expr.args.length).some((f) => !f.default))) {
        err(`struct ${s.shortName} expects ${required === s.fields.length ? s.fields.length : `${required} to ${s.fields.length}`} fields`, expr.span);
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
          if (!field) err(`unknown field '${a.name}'${didYouMean(a.name, s.fields.map((f) => f.name))}`, a.span);
          if (!a.implicit) noteType(ctx, a.span, { name: a.name, type: typeName(field.type), owner: typeName(tyStruct(s.name)), field: true });
          const vt = typeOfExpr(a.value, env, ctx, tools, field.type);
          if (!isAssignable(vt, field.type)) {
            err(`field '${a.name}' expects ${typeName(field.type)}, got ${typeName(vt)}`, a.span);
          }
        }
        for (const f of s.fields) {
          if (!seen.has(f.name) && !f.default && !expr.base) err(`missing field '${f.name}'`, expr.span);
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
      const given = new Set(labeled ? expr.args.map((a) => a.name) : s.fields.slice(0, expr.args.length).map((f) => f.name));
      for (const f of s.fields) {
        if (given.has(f.name) || !f.default || expr.base) continue;
        inStructScope(s, ctx, (scopeEnv) => {
          const dt = typeOfExpr(f.default, scopeEnv, ctx, tools, f.type);
          if (!isAssignable(dt, f.type)) err(`the default of '${f.name}' is ${typeName(dt)}, not ${typeName(f.type)}`, f.default.span ?? expr.span);
        });
      }
      return tyStruct(s.name);
    }
    case "EnumOf": {
      const t = typeOfExpr(expr.value, env, ctx, tools, tyI32());
      if (t.kind !== "i32") err(`an enum's variant number is an i32, got ${typeName(t)}${conversionHint(t, tyI32())}`, expr.value.span ?? expr.span);
      return expr.type;
    }
    case "In": {
      // A Map or Set has has; other collections, and strings, have contains.
      let method = "contains";
      if (expr.collection) {
        const ct = unwrapNullable(typeOfExpr(expr.collection, env, ctx, tools));
        const template = ct.kind === "struct" ? ctx.structs.get(ct.name)?.template?.name : null;
        if (template === "$std.Set" || template === "$std.Map") method = "has";
      }
      rewriteIn(expr, method);
      tools.expressionTypes.delete(expr);
      return typeOfExpr(expr, env, ctx, tools, expected);
    }
    case "RangeValue": {
      // (0..5) as a value: a Range from the library.
      for (const part of [expr.start, expr.end, expr.step]) {
        if (!part) continue;
        const t = typeOfExpr(part, env, ctx, tools, tyI32());
        if (t.kind !== "i32") err(`a range counts in i32, got ${typeName(t)}${conversionHint(t, tyI32())}`, part.span ?? expr.span);
      }
      const span = expr.span;
      const step = expr.step ?? { kind: "IntLit", value: 1, raw: "1", span };
      replaceNode(expr, {
        kind: "Call",
        callee: { kind: "Ident", name: `${STD_MODULE}.__range`, span },
        args: [expr.start, expr.end, step, { kind: "BoolLit", value: !!expr.inclusive, span }],
        span,
      });
      tools.expressionTypes.delete(expr);
      return typeOfExpr(expr, env, ctx, tools, expected);
    }
    case "FieldAt": {
      // let Point(x, y) = p: the field at a place in the struct's order,
      // or with no place, the whole value once it is known to be a Point.
      const t = typeOfExpr(expr.object, env, ctx, tools);
      const def = t.kind === "struct" ? ctx.structs.get(t.name) : null;
      const named = def && [def.name, def.shortName, def.template?.shortName, def.template?.name].includes(expr.type);
      if (def?.enum && optionArg(t, ctx) && expr.type !== "Some" && expr.type !== "None") {
        const inner = typeName(optionArg(t, ctx));
        err(`let cannot take apart ${typeName(t)}, which may be missing: if let it = ... gives the ${inner} when there is one, and let ${expr.type}(...) = it takes that apart`, expr.span);
      }
      if (def?.enum) err(`let cannot take apart ${typeName(t)}, which may hold another variant: use if let or match`, expr.span);
      if (!named) err(`let ${expr.type}(...) takes apart a ${expr.type}, not ${typeName(t)}`, expr.span);
      if (def.fields.length !== expr.count) err(`${expr.type} has ${def.fields.length} field${def.fields.length === 1 ? "" : "s"} (${def.fields.map((f) => f.name).join(", ")}), but the pattern has ${expr.count}`, expr.span);
      replaceNode(expr, expr.index === null ? { ...expr.object } : { kind: "Member", object: expr.object, name: def.fields[expr.index].name, span: expr.span });
      tools.expressionTypes.delete(expr);
      return typeOfExpr(expr, env, ctx, tools, expected);
    }
    case "Member": {
      let variant = variantRef(expr, env, ctx);
      if (variant?.template) {
        if (variant.fields.length) {
          err(`${variant.template.shortName}.${expr.name} carries values: write ${expr.name}(${variant.fields.map((f) => f.name).join(", ")})`, expr.span);
        }
        variant = concreteVariant(variant, [], env, ctx, tools, expected);
        expr.$variant = variant;
      }
      if (variant) {
        if (variant.variant.fields.length) {
          const names = variant.variant.fields.map((f) => f.name).join(", ");
          err(`${variant.def.shortName}.${expr.name} carries values: write ${variant.def.shortName}.${expr.name}(${names})`, expr.span);
        }
        expr.memberOf = variant.def.shortName;
        return enumType(variant.name, ctx);
      }
      if (expr.object.kind === "Ident") {
        const mod = moduleRecord(expr.object.name, env, ctx);
        if (mod) {
          const hit = visibleMember(mod, expr.name, ctx, expr.span);
          if (!hit) err(`'${mod.name}' has no '${expr.name}'`, expr.span);
          if (hit.kind === "const") return hit.c.type;
          if (hit.kind === "var") return hit.v.type;
          if (hit.kind === "func") return functionValueType(hit.fn, { ...expr, name: `${mod.name}.${expr.name}` });
          err(`'${mod.name}.${expr.name}' is a type, not a value`, expr.span);
        }
      }
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (isNullable(objT)) err("dereference nullable with if let or ?? first", expr.span);
      if (optionArg(objT, ctx) && expr.name !== "len") {
        err(`${typeName(objT)} might be missing; reach .${expr.name} with if let or ?? first`, expr.span);
      }
      if (objT.kind === "tuple") {
        const i = Number(expr.name);
        if (!/^[0-9]+$/.test(expr.name) || i >= objT.elements.length) {
          err(`a ${typeName(objT)} has fields .0 to .${objT.elements.length - 1}`, expr.span);
        }
        return objT.elements[i];
      }
      if (/^[0-9]+$/.test(expr.name)) err(`.${expr.name} is for tuples, not ${typeName(objT)}`, expr.span);
      if (expr.name === "len" && (objT.kind === "array" || objT.kind === "memslice" || objT.kind === "string")) return tyI32();
      if (expr.name === "offset" && objT.kind === "memslice") return tyI32();
      if (objT.kind === "string" && ctx.methods.get("string")?.has(expr.name)) {
        err(`'${expr.name}' is a method; call it with parentheses`, expr.span);
      }
      if (objT.kind !== "struct") err(`${typeName(objT)} has no field '${expr.name}'${memberHint(expr.name, objT, ctx)}`, expr.span);
      const s = ctx.structs.get(objT.name);
      const field = (expr.internal ? s.fields : visibleFields(s, ctx)).find((f) => f.name === expr.name);
      if (!field && ctx.methods?.get(objT.name)?.has(expr.name)) {
        err(`'${expr.name}' is a method; call it with parentheses`, expr.span);
      }
      if (!field) err(`no field '${expr.name}' on ${typeName(objT)}${memberHint(expr.name, objT, ctx)}`, expr.span);
      expr.memberOf = typeName(objT);
      return field.type;
    }
    case "Index": {
      const asType = typeFromExpr(expr.index);
      if (expr.object.kind === "Ident" && asType && !expr.object.typeArgs) {
        // largest[Point]: a type given to a generic function, not an index.
        const hit = lookupName(expr.object.name, env, ctx);
        if (hit?.kind === "func" && hit.fn.generic) {
          indexToTypeArgs(expr, asType);
          return typeOfExpr(expr, env, ctx, tools, expected);
        }
      }
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (isNullable(objT) || optionArg(objT, ctx)) err("index through nullable requires if let or ??. Unwrap it or provide a fallback before indexing.", expr.span);
      if (objT.kind !== "struct") checkIndex(expr.index, env, ctx, tools);
      if (isLinearView(objT)) return memViewElementType(objT);
      if (objT.kind === "string") return tyI32();
      if (objT.kind === "struct" && !enumOf(objT, ctx)) {
        if (!indexMethod(objT, "get", ctx)) err(`${typeName(objT)} has no get method, so it cannot be indexed`, expr.span);
        becomeMethodCall(expr, expr.object, "get", [expr.index]);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      if (objT.kind !== "array") err("index requires an array or memory view", expr.span);
      return objT.element;
    }
    case "SliceRange": {
      const object = typeOfExpr(expr.object, env, ctx, tools);
      expr.start ??= { kind: "IntLit", value: 0, raw: "0", span: expr.span };
      const isList = object.kind === "struct" && ctx.structs.get(object.name)?.template?.name === "$std.List";
      if (isList || (object.kind === "string" && !expr.end)) {
        // xs[a..b] on a List is xs.slice(a, b), a new List; xs[a..] is xs.slice_from(a).
        rangeToSlice(expr);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      if (object.kind !== "memslice" && object.kind !== "string" && object.kind !== "array") {
        err("range slicing works on a string, array, List, slice_f32, or slice_f64", expr.span);
      }
      if (!expr.end && object.kind !== "array") err("this slice needs an end: s[a..b]", expr.span);
      if (typeOfExpr(expr.start, env, ctx, tools).kind !== "i32" ||
          (expr.end && typeOfExpr(expr.end, env, ctx, tools).kind !== "i32")) {
        err("slice range bounds must be i32", expr.span);
      }
      return object;
    }
    case "Call": {
      let target = tools.calls.get(expr);
      if (!target) {
        target = resolveCall(expr, env, ctx, tools);
        tools.calls.set(expr, target);
      }
      if (target.constructorExpr) {
        return typeOfExpr(target.constructorExpr, env, ctx, tools, expected);
      }
      if (target.variant) return checkVariantArgs(target.variant, expr, env, ctx, tools, expected);
      if (target.closure) {
        const ft = target.closure;
        if (expr.args.length !== ft.params.length) err(`this ${typeName(ft)} takes ${ft.params.length} value${ft.params.length === 1 ? "" : "s"}, got ${expr.args.length}`, expr.span);
        expr.args.forEach((a, i) => {
          if (a.kind === "MutArg" || a.kind === "LabeledArg") err("a function value takes plain values", a.span);
          const at = typeOfExpr(a, env, ctx, tools, ft.params[i]);
          if (!isAssignable(at, ft.params[i])) err(`arg ${i} expects ${typeName(ft.params[i])}, got ${typeName(at)}${conversionHint(at, ft.params[i])}`, a.span);
        });
        return ft.ret;
      }
      fillArgs(expr, target.fn, target.receiver);
      if (target.fn?.generic) target.fn = instantiateCall(target.fn, expr, env, ctx, tools, expected, target.receiver);
      else if (expr.typeArgs && !target.fn?.instanceOf) err(`${target.fn?.shortName ?? "this"} takes no type arguments`, expr.span);
      const { fn, receiver } = target;
      if (ctx.typeInfo && fn.params?.every((p) => p.type)) {
        const receiverType = receiver ? typeOfExpr(receiver, env, ctx, tools) : null;
        noteType(ctx, expr.callee.span ?? expr.span, { name: expr.callee.name, signature: calledSignature(fn, receiverType), owner: receiverType ? typeName(receiverType) : null });
      }
      const { name } = fn;
      for (const arg of expr.args) {
        if (arg.kind === "LabeledArg") err("argument labels are only for struct constructors", arg.span);
      }
      if (fn.convert) {
        // u32(-1) asks for the bits of -1.
        if (expr.args[0]?.kind === "Unary") expr.args[0].conversion = true;
        const parsed = parseTarget(expr, fn, env, ctx, tools);
        if (parsed) return parsed;
        if (expr.args.length !== 1 || expr.args[0].kind === "LabeledArg" || expr.args[0].kind === "MutArg") {
          err(`${name}(...) converts one number`, expr.span);
        }
        const literal = expr.args[0].kind === "IntLit" ||
          (expr.args[0].kind === "Unary" && expr.args[0].op === "-" && expr.args[0].expr.kind === "IntLit");
        const hint = literal ? (isInt(fn.convert) ? fn.convert : tyI64()) : null;
        const from = typeOfExpr(expr.args[0], env, ctx, tools, hint);
        // i32(color): a plain enum's variant number.
        if (from.kind === "enum" && isInt(fn.convert)) return fn.convert;
        if (!isNumeric(from)) err(`${name}(...) converts a number, not ${typeName(from)}`, expr.args[0].span);
        return fn.convert;
      }
      if (fn.intOp || fn.select) {
        return intOpTypes(expr, fn, env, ctx, tools, expected).result;
      }
      if (fn.arena || fn.simd) {
        if (((fn.arena && !fn.named) || (fn.simd?.memory && !ctx.memories?.size)) && !ctx.memory) {
          err(`${name} requires a top-level \`memory N\` declaration`, expr.span);
        }
        if (fn.arena && !fn.named && ctx.memory?.wide) {
          err(`${name}: the arena and slices hold 32-bit offsets, so a memory64 main memory has neither; use load_* and store_* with i64 addresses`, expr.span);
        }
      } else if (fn.hash) {
        if (expr.args.length !== 1) err("hash takes one value", expr.span);
        const t = typeOfExpr(expr.args[0], env, ctx, tools);
        if (keyMethods(t, ctx)) {
          // A struct with hash(self) -> i32 hashes itself.
          tools.calls.delete(expr);
          becomeMethodCall(expr, expr.args[0], "hash", []);
          return typeOfExpr(expr, env, ctx, tools);
        }
        if (!hashable(t, ctx)) err(`hash works on numbers, bool, string, plain enums, structs with hash and eq methods, and tuples of those, not ${typeName(t)}`, expr.args[0].span);
        if (t.kind === "tuple") {
          if (t.elements.length > TUPLE_MOST) err(`hash works on tuples of at most ${TUPLE_MOST} values`, expr.span);
          tools.calls.delete(expr);
          replaceNode(expr, { kind: "Call", callee: { kind: "Ident", name: `${STD_MODULE}.__tuple_hash${t.elements.length}`, span: expr.span }, args: [expr.args[0]], span: expr.span });
          return typeOfExpr(expr, env, ctx, tools);
        }
        return tyI32();
      } else if (fn.same) {
        // __same(a, b): a.eq(b) for a struct that has it, otherwise a == b.
        const [a, b] = expr.args;
        const t = typeOfExpr(a, env, ctx, tools);
        tools.calls.delete(expr);
        if (keyMethods(t, ctx)) becomeMethodCall(expr, a, "eq", [b]);
        else becomeEquals(expr, a, b);
        return typeOfExpr(expr, env, ctx, tools);
      } else if (fn.resize) {
        if (expr.args.length !== 3) err("__resize takes an array, a length, and a fill value", expr.span);
        const at = typeOfExpr(expr.args[0], env, ctx, tools, expected);
        if (at.kind !== "array") err(`__resize expects an array, got ${typeName(at)}`, expr.args[0].span);
        if (!typeEquals(typeOfExpr(expr.args[1], env, ctx, tools, tyI32()), tyI32())) err("the length must be i32", expr.args[1].span);
        const ft = typeOfExpr(expr.args[2], env, ctx, tools, at.element);
        if (!isAssignable(ft, at.element)) err(`the fill value must be ${typeName(at.element)}`, expr.args[2].span);
        return at;
      } else if (fn.tryCall) {
        if (expr.args.length !== 2) err("__try_call takes a function to run and one to call on a panic", expr.span);
        const run = typeOfExpr(expr.args[0], env, ctx, tools, expected ? tyFunc([], expected) : undefined);
        if (run.kind !== "func" || run.params.length || run.ret.kind === "void") err(`__try_call runs a function with no parameters that gives a value, got ${typeName(run)}`, expr.args[0].span);
        const onPanic = typeOfExpr(expr.args[1], env, ctx, tools, tyFunc([tyString()], run.ret));
        if (!typeEquals(onPanic, tyFunc([tyString()], run.ret))) err(`the panic handler must be ${typeName(tyFunc([tyString()], run.ret))}, got ${typeName(onPanic)}`, expr.args[1].span);
        return run.ret;
      } else if (fn.assertEq) {
        if (expr.args.length !== 2) err("assert_eq takes the actual value and the expected one", expr.span);
        let t = typeOfExpr(expr.args[0], env, ctx, tools);
        const other = typeOfExpr(expr.args[1], env, ctx, tools, t);
        if (t.kind === "i32" && isInt(other) && expr.args[0].kind === "IntLit") t = other;
        if (!typeEquals(t, other)) {
          err(`assert_eq compares two values of one type, got ${typeName(t)} and ${typeName(other)}${conversionHint(other, t)}`, expr.span);
        }
        return tyVoid();
      } else if (fn.assert) {
        if (expr.args.length < 1 || expr.args.length > 2) err("assert takes a condition and an optional message", expr.span);
        {
          const given = typeOfExpr(expr.args[0], env, ctx, tools);
          if (given.kind !== "bool") err(`assert expects a bool condition, got ${typeName(given)}`, expr.args[0].span);
        }
        if (expr.args[1] && typeOfExpr(expr.args[1], env, ctx, tools, tyString()).kind !== "string") {
          err("the assert message must be a string", expr.args[1].span);
        }
        return tyVoid();
      } else if (fn.builtin && !fn.typed) {
        if (fn.memory) {
          if (!ctx.memory && !fn.named) err(`${name} requires a top-level \`memory N\` declaration`, expr.span);
          if (ctx.memory?.wide && !fn.named && name.startsWith("view_")) {
            err(`${name}: views hold 32-bit offsets, so a memory64 main memory has none; use load_* and store_* with i64 addresses`, expr.span);
          }
          if (expr.args.length !== fn.params.length) {
            err(`${name} expects ${fn.params.length} args`, expr.span);
          }
          expr.args.forEach((a, i) => {
            const store = i > 0 && name.includes("store_");
            const at = typeOfExpr(a, env, ctx, tools, store ? storeValueType(a, fn.params[i].type) : fn.params[i].type);
            // store_u8(p, n) takes an i32 as well as a u32: the bits stored are the same.
            const sameBits = store && isInt(at) && isInt(fn.params[i].type) && wasmKind(at) === wasmKind(fn.params[i].type);
            if (!isAssignable(at, fn.params[i].type) && !sameBits) {
              err(`${name} arg ${i} expects ${typeName(fn.params[i].type)}, got ${typeName(at)}${conversionHint(at, fn.params[i].type)}`, a.span);
            }
          });
          return fn.returnType;
        }
        if (expr.args.length !== 1) err(`${name} takes 1 argument`, expr.span);
        const at = typeOfExpr(expr.args[0], env, ctx, tools);
        if (name === "print") return tyVoid();
        if (name === "str") {
          if (!canStringify(at, ctx)) {
            err(noTextError(at, ctx), expr.args[0].span);
          }
          return tyString();
        }
      }
      const offset = receiver ? 1 : 0;
      if (receiver) {
        const rt = typeOfExpr(receiver, env, ctx, tools, fn.params[0].type);
        if (!isAssignable(rt, fn.params[0].type)) {
          err(`self expects ${typeName(fn.params[0].type)}, got ${typeName(rt)}`, expr.span);
        }
      }
      if (expr.args.length !== fn.params.length - offset) {
        err(`${name} expects ${fn.params.length - offset} args`, expr.span);
      }
      if (fn.simd?.lane) {
        const lane = expr.args[1];
        const last = fn.simd.lanes - 1;
        if (lane.kind !== "IntLit" || lane.value > last) err(`lane must be an integer literal from 0 to ${last}`, lane.span);
      }
      if (fn.simd?.shuffle) {
        for (const lane of expr.args.slice(2)) {
          if (lane.kind !== "IntLit" || lane.value > 31) err("each shuffle lane must be an integer literal from 0 to 31: 0 to 15 pick from the first vector, 16 to 31 from the second", lane.span);
        }
      }
      // A load or store takes any slice of its lane type, signed or not.
      const fitsSimd = (at, i) => (i === 0 && fn.simd?.slices && at.kind === "memslice" && fn.simd.slices.includes(at.storage)) ||
        (fn.simd?.anyVector && isVector(at));
      expr.args.forEach((a, i) => {
        const p = fn.params[i + offset];
        if (a.kind === "MutArg" || p.mutable) {
          checkMutArg(a, p, fn, env, ctx);
          return;
        }
        const at = typeOfExpr(a, env, ctx, tools, p.type);
        if (!isAssignable(at, p.type) && !(fn.anySlice && at.kind === "memslice") && !fitsSimd(at, i)) {
          err(`arg ${i} expects ${typeName(p.type)}, got ${typeName(at)}${conversionHint(at, p.type)}`, a.span);
        }
      });
      return fn.returnType;
    }
    case "Unary": {
      const wanted = optionArg(expected, ctx) ?? expected;
      const innerExpected = (expr.op === "-" || expr.op === "~") && (isInt(wanted) || wanted?.kind === "f32") ? wanted : null;
      const t = typeOfExpr(expr.expr, env, ctx, tools, innerExpected);
      if (expr.op === "not") {
        if (!typeEquals(t, tyBool())) err(`not expects a bool, got ${typeName(t)}`, expr.span);
        return tyBool();
      }
      if (expr.op === "-") {
        if (!isNumeric(t)) err(`unary - expects a number, got ${typeName(t)}`, expr.span);
        // h > -1 with a u32 h compares with 4294967295: almost never meant.
        if (isUnsigned(t) && expr.expr.kind === "IntLit" && expr.expr.value !== 0 && !expr.conversion) {
          err(`-${expr.expr.raw ?? expr.expr.value} cannot be a ${typeName(t)}, which has no negative values; write ${t.kind}(-${expr.expr.raw ?? expr.expr.value}) if you mean its bits`, expr.span);
        }
        return t;
      }
      if (expr.op === "~") {
        if (!isInt(t)) err(`~ expects an integer, got ${typeName(t)}`, expr.span);
        return t;
      }
      err(`unknown unary ${expr.op}`, expr.span);
      break;
    }
    case "Binary": {
      if (expr.op === "??") {
        const leftType = typeOfExpr(expr.left, env, ctx, tools);
        const inner = optionArg(leftType, ctx);
        if (inner) {
          // a ?? b: the value in a, or else b, evaluated only then. When b is
          // itself a T?, so is the result.
          const name = `$or${tools.expressionTypes.size}`;
          const span = expr.span;
          const rightType = typeOfExpr(expr.right, env, ctx, tools, expected && optionArg(expected, ctx) ? expected : inner);
          const keep = optionArg(rightType, ctx) ? { kind: "Call", callee: { kind: "Ident", name: "Some", span }, args: [{ kind: "Ident", name, span }], span } : { kind: "Ident", name, span };
          const arms = [
            { patterns: [{ kind: "variant", name: "Some", bindings: [name], span }], guard: null, value: keep, span },
            { patterns: [{ kind: "wildcard" }], guard: null, value: expr.right, span },
          ];
          const subject = expr.left;
          for (const k of Object.keys(expr)) delete expr[k];
          Object.assign(expr, { kind: "MatchExpr", subject, arms, span });
          return checkExpression(expr, env, ctx, tools, optionArg(rightType, ctx) ? leftType : expected ?? inner);
        }
        const lt = typeOfExpr(expr.left, env, ctx, tools, expected);
        if (!isRefType(lt)) err("?? left side must be a reference", expr.span);
        const leftT = asNullable(lt);
        const rt = typeOfExpr(expr.right, env, ctx, tools, leftT);
        if (!isAssignable(rt, leftT)) {
          err(`?? default expects ${typeName(leftT.inner)}, got ${typeName(rt)}`, expr.span);
        }
        return isNullable(lt) ? rt : lt;
      }
      if ((expr.op === "==" || expr.op === "!=") && (expr.left.kind === "NullLit" || expr.right.kind === "NullLit")) {
        const other = expr.left.kind === "NullLit" ? expr.right : expr.left;
        const ot = typeOfExpr(other, env, ctx, tools);
        // x == null on a T? asks whether it is None.
        if (optionArg(ot, ctx)) {
          becomeMethodCall(expr, other, expr.op === "==" ? "is_none" : "is_some", []);
          tools.expressionTypes.delete(expr);
          return checkExpression(expr, env, ctx, tools, expected);
        }
        if (!isNullable(ot) && !canBeNullable(ot)) {
          err("null comparison requires a reference type", expr.span);
        }
        return tyBool();
      }
      if (expr.op === "**") {
        // a ** n: a.pow(n) on an integer, whose power is an i32; pow(a, b)
        // on a float, whose power is a float of the same type.
        const bt = typeOfExpr(expr.left, env, ctx, tools, isInt(expected) || isFloat(expected) ? expected : null);
        if (isInt(bt)) {
          const pt = typeOfExpr(expr.right, env, ctx, tools, tyI32());
          if (pt.kind !== "i32") err(`the power after ** is an i32 for ${typeName(bt)}, got ${typeName(pt)}${conversionHint(pt, tyI32())}`, expr.right.span ?? expr.span);
          // A literal base keeps the type it took here: 3 ** 30 as an i64 is i64(3).pow(30).
          const base = bt.kind === "i32" ? expr.left : { kind: "Call", callee: { kind: "Ident", name: bt.kind, span: expr.span }, args: [expr.left], span: expr.left.span ?? expr.span };
          becomeMethodCall(expr, base, "pow", [expr.right]);
        } else if (isFloat(bt)) {
          const pt = typeOfExpr(expr.right, env, ctx, tools, bt);
          if (!typeEquals(pt, bt)) err(`the power after ** on ${typeName(bt)} is ${typeName(bt)} too, got ${typeName(pt)}${conversionHint(pt, bt)}`, expr.right.span ?? expr.span);
          replaceNode(expr, { kind: "Call", callee: { kind: "Ident", name: "pow", span: expr.span }, args: [expr.left, expr.right], span: expr.span });
        } else {
          err(`** raises a number to a power, not ${typeName(bt)}`, expr.span);
        }
        tools.expressionTypes.delete(expr);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      const { left: lt, right: rt } = binaryTypes(expr, env, ctx, tools, expected);
      if (SIMD_OPERATORS.has(expr.op) && (isVector(lt) || isVector(rt))) {
        const shape = isVector(lt) ? lt.kind : rt.kind;
        if (!isVector(lt) || !isVector(rt)) err(`vector ${expr.op} requires two ${shape} values. Use ${shape}_splat to broadcast a scalar.`, expr.span);
        if (lt.kind !== rt.kind) err(`vector ${expr.op} requires two vectors of one shape, got ${lt.kind} and ${rt.kind}. ${rt.kind}_bits(v) reads a vector's bits as another shape.`, expr.span);
        if (!vectorOperator(expr.op, lt)) err(`${lt.kind} has no ${expr.op}`, expr.span);
        return lt;
      }
      if (["&", "|", "^", "<<", ">>", ">>>"].includes(expr.op)) {
        if (!isInt(lt) || !typeEquals(lt, rt)) err(`${expr.op} expects matching integers, got ${typeName(lt)} and ${typeName(rt)}`, expr.span);
        return lt;
      }
      if (expr.op === "+" && (lt.kind === "string" || rt.kind === "string")) {
        return tyString();
      }
      if (expr.op === "+" && lt.kind === "struct" && typeEquals(lt, rt) &&
          ctx.structs.get(lt.name)?.template?.name === `${STD_MODULE}.List`) {
        // xs + ys on two Lists of one type: xs.concat(ys), a new List.
        becomeMethodCall(expr, expr.left, "concat", [expr.right]);
        return typeOfExpr(expr, env, ctx, tools, expected);
      }
      if (["+", "-", "*", "/", "%"].includes(expr.op)) {
        if (!typeEquals(lt, rt) || !isNumeric(lt)) {
          err(`operator ${expr.op} type mismatch: ${typeName(lt)} and ${typeName(rt)}${conversionHint(rt, lt)}`, expr.span);
        }
        return lt;
      }
      if (["==", "!=", "<", ">", "<=", ">="].includes(expr.op)) {
        if (isVector(lt) || isVector(rt)) {
          const shape = isVector(lt) ? lt.kind : rt.kind;
          err(`use ${shape} comparison functions for vectors, such as ${shape}_eq and ${shape}_lt`, expr.span);
        }
        if (!typeEquals(lt, rt) && !(isNullable(lt) && typeEquals(unwrapNullable(lt), rt)) && !(isNullable(rt) && typeEquals(unwrapNullable(rt), lt))) {
          // 1 < x < 10: the first comparison gives a bool.
          const chained = expr.left.kind === "Binary" && ["<", ">", "<=", ">=", "==", "!="].includes(expr.left.op) && lt.kind === "bool";
          if (chained) err(`comparisons do not chain: write a ${expr.left.op} b and b ${expr.op} c`, expr.span);
          // s[0] == "a": indexing a string gives a character's number.
          const oneChar = (e) => e.kind === "StringLit" && e.parts?.length === 1 && e.parts[0].kind === "text" && [...e.parts[0].value].length === 1;
          const charSide = isInt(lt) && oneChar(expr.right) ? expr.right : isInt(rt) && oneChar(expr.left) ? expr.left : null;
          if (charSide) err(`s[i] is a character's number, not a string; compare it with '${charSide.parts[0].value}'`, expr.span);
          err(`comparison type mismatch: ${typeName(lt)} and ${typeName(rt)}${conversionHint(rt, lt)}`, expr.span);
        }
        if (lt.kind === "tuple") {
          // Value by value, in the library: (a, b) < (c, d) is __tuple_cmp2(...) < 0.
          const n = lt.elements.length;
          if (n > TUPLE_MOST) err(`tuples of more than ${TUPLE_MOST} values do not compare whole; compare their values`, expr.span);
          const span = expr.span;
          const call = (name) => ({ kind: "Call", callee: { kind: "Ident", name: `${STD_MODULE}.__tuple_${name}${n}`, span }, args: [expr.left, expr.right], span });
          if (expr.op === "==" || expr.op === "!=") {
            const eq = call("eq");
            replaceNode(expr, expr.op === "==" ? eq : { kind: "Unary", op: "not", expr: eq, span });
          } else {
            const bad = unordered(lt, ctx);
            if (bad) err(`${typeName(lt)} has no order for ${expr.op}: ${typeName(bad)} has none`, span);
            // a <= b is not (a > b), and a >= b is not (a < b): each as cmp gives it.
            const test = call(expr.op === "<" || expr.op === ">=" ? "lt" : "gt");
            replaceNode(expr, expr.op === "<" || expr.op === ">" ? test : { kind: "Unary", op: "not", expr: test, span });
          }
          return typeOfExpr(expr, env, ctx, tools, expected);
        }
        if (lt.kind === "bool" && expr.op !== "==" && expr.op !== "!=") err("bool values support only == and !=", expr.span);
        const ordered = operatorMethod(lt, rt, expr.op, ctx);
        if (ordered) {
          // a < b on a struct with cmp is a.cmp(b) < 0; a == b with eq is a.eq(b).
          if (ordered === "cmp") compareByCmp(expr);
          else if (expr.op === "==") becomeMethodCall(expr, expr.left, "eq", [expr.right]);
          else becomeNotEq(expr);
          return typeOfExpr(expr, env, ctx, tools, expected);
        }
        if (lt.kind === "struct" && enumOf(lt, ctx) && expr.op !== "==" && expr.op !== "!=") err(`${typeName(lt)} values support only == and !=; use match to look inside`, expr.span);
        if (isRefType(lt) && expr.op !== "==" && expr.op !== "!=" && !(lt.kind === "string" && rt.kind === "string")) {
          const def = lt.kind === "struct" ? ctx.structs.get(lt.name) : null;
          if (def?.placeholder) err(`${def.shortName} has no order for ${expr.op}: ${def.promise}. Ord gives one.`, expr.span);
          if (def) err(`${typeName(lt)} has no order for ${expr.op}; give it a cmp(self, other: ${typeName(lt)}) -> i32 method (see Ord)`, expr.span);
          err("reference values support only == and !=", expr.span);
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
    case "MutArg":
      err("mut arguments are only for functions with mut parameters", expr.span);
      break;
    case "TupleLit": {
      const hint = expected?.kind === "tuple" && expected.elements.length === expr.elements.length ? expected.elements : [];
      const elements = expr.elements.map((e, i) => {
        const t = typeOfExpr(e, env, ctx, tools, hint[i] ?? null);
        if (t.kind === "void") err("a tuple needs a value here", e.span);
        return t;
      });
      return { kind: "tuple", elements };
    }
    case "IfExpr": {
      if (typeOfExpr(expr.cond, env, ctx, tools).kind !== "bool") err("if condition must be bool", expr.cond.span);
      if (!expr.else) {
        const t = typeOfExpr(expr.then, env, ctx, tools);
        if (t.kind !== "void") err("an if that gives a value needs an else", expr.span);
        return t;
      }
      return unifyBranches([expr.then, expr.else], env, ctx, tools, expected, expr.span);
    }
    case "MatchExpr": {
      const subject = checkMatch(expr, env, ctx, tools);
      const t = unifyBranches(expr.arms.map((arm) => arm.value), env, ctx, tools, expected, expr.span,
        expr.arms.map((arm) => armScope(arm, subject, env, ctx)));
      if (t.kind !== "void" && !matchIsExhaustive(expr.arms, subject, ctx)) {
        err("this match gives a value, so it needs a `_ =>` arm for the cases the others miss", expr.span);
      }
      return t;
    }
    default:
      err(`cannot type ${expr.kind}`, expr.span);
  }
}

/** A name, a literal, or a field of one: reading it twice reads the same value and costs nothing. */
function isPlainRead(e) {
  switch (e.kind) {
    case "Ident":
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
      return true;
    case "Unary":
      return e.op === "-" && (e.expr.kind === "IntLit" || e.expr.kind === "FloatLit");
    case "Member":
      return isPlainRead(e.object);
    default:
      return false;
  }
}

/**
 * x in [a, lo..=hi] becomes x == a or (x >= lo and x <= hi), testing each
 * in turn; x in xs becomes xs.contains(x), or xs.has(x) for a Map or Set. An x that is not a plain read is
 * matched once to a hidden name first, and not in puts not around it all.
 */
function rewriteIn(expr, method) {
  const { span, negate } = expr;
  const binary = (op, left, right) => ({ kind: "Binary", op, left, right, span });
  let test;
  if (expr.collection) {
    test = { kind: "Call", callee: { kind: "Member", object: expr.collection, name: method, span }, args: [expr.value], span };
  } else {
    const plain = isPlainRead(expr.value);
    const name = plain ? null : `in.${span?.line ?? 0}.${span?.col ?? 0}`;
    const x = () => (plain ? structuredClone(expr.value) : { kind: "Ident", name, span });
    const one = (item) => {
      if (item.kind !== "RangeValue") return binary("==", x(), item);
      if (item.step) return { kind: "Call", callee: { kind: "Member", object: item, name: "contains", span }, args: [x()], span };
      return binary("and", binary(">=", x(), item.start), binary(item.inclusive ? "<=" : "<", x(), item.end));
    };
    test = expr.items.map(one).reduce((a, b) => binary("or", a, b));
    if (!plain) {
      const bind = { kind: "bind", name, span };
      test = {
        kind: "MatchExpr",
        membership: true,
        subject: expr.value,
        arms: [
          { patterns: [bind], guard: test, value: { kind: "BoolLit", value: true, span }, span },
          { patterns: [{ kind: "wildcard" }], guard: null, value: { kind: "BoolLit", value: false, span }, span },
        ],
        span,
      };
    }
  }
  replaceNode(expr, negate ? { kind: "Unary", op: "not", expr: test, span } : test);
}

/**
 * The common type of the branches of an if or match expression. Literals
 * and `null` take their type from the other branches.
 */
function isPanicCall(e) {
  return e.kind === "Call" && e.callee.kind === "Ident" && e.callee.name === "panic";
}

function unifyBranches(allExprs, env, ctx, tools, expected, span, scopes = null) {
  const scoped = (i, f) => (scopes?.[i] ? scopes[i](f) : f(env));
  // A branch that panics never gives a value, so it fits any type: it is
  // checked on its own, and the others decide the type.
  const panics = allExprs.map((e, i) => isPanicCall(e) && scoped(i, (s) => lookupName(e.callee.name, s, ctx))?.fn?.name === "panic");
  allExprs.forEach((e, i) => {
    if (panics[i]) scoped(i, (s) => typeOfExpr(e, s, ctx, tools));
  });
  if (panics.every(Boolean)) return tyVoid();
  const kept = allExprs.map((_, i) => i).filter((i) => !panics[i]);
  const exprs = kept.map((i) => allExprs[i]);
  const typeAt = (i, hint) => scoped(kept[i], (e) => typeOfExpr(exprs[i], e, ctx, tools, hint));
  let hint = expected && expected.kind !== "void" ? expected : null;
  if (!hint) {
    // A branch that cannot be typed alone (a bare None or Err) takes its type from the others.
    let unsure = null;
    // A bare None, like null, makes the others' T a T?.
    let bareNone = false;
    const types = exprs.map((e, i) => {
      if (e.kind === "NullLit") return null;
      // Checking a bare None names it Option.None in place.
      const none = e.kind === "Ident" && e.name === "None";
      try {
        return typeAt(i, null);
      } catch (error) {
        if (!String(error.detail).startsWith("cannot tell which")) throw error;
        unsure ??= error;
        if (none) bareNone = true;
        return null;
      }
    }).filter(Boolean);
    if (!types.length && unsure) {
      const joined = joinStdVariants(exprs, (i, hint) => typeAt(i, hint), env, ctx, tools);
      if (!joined) throw unsure;
      types.push(joined);
    }
    if (!types.length) err("null needs a type; give one branch a value or annotate the binding", span);
    hint = types.find((t) => isInt(t) && t.kind !== "i32") ?? types.find((t) => isNullable(t) || optionArg(t, ctx)) ?? types[0];
    // A null branch makes the others' T a T?, as T? is written: an Option[T].
    if ((bareNone || exprs.some((e) => e.kind === "NullLit")) && !isNullable(hint) && !optionArg(hint, ctx)) {
      const option = ctx.structs.get("$std.Option");
      if (option) hint = instantiateStruct(option, [hint], ctx.structs, span);
      else if (canBeNullable(hint)) hint = asNullable(hint);
    }
  }
  let result = hint;
  exprs.forEach((e, i) => {
    const t = typeAt(i, hint);
    if (typeEquals(t, result)) return;
    if (isNullable(t) && typeEquals(t.inner, result)) result = t;
    else if (!isAssignable(t, result)) {
      err(`branches give different types: ${typeName(result)} and ${typeName(t)}${conversionHint(t, result)}`, e.span ?? span);
    }
  });
  return result;
}

/**
 * if c then Err("bad") else Ok(n): neither branch says the whole Result, but
 * together they do. The type the bare Some, None, Ok, and Err branches make
 * together, or null.
 */
function joinStdVariants(exprs, typeAt, env, ctx, tools) {
  const found = new Map();
  let owner = null;
  for (const e of exprs) {
    if (e.kind === "NullLit") return null;
    const callee = e.kind === "Call" ? e.callee : e;
    const name = callee.kind === "Ident" ? callee.name : callee.kind === "Member" && callee.object?.kind === "Ident" ? callee.name : null;
    const from = callee.kind === "Member" ? callee.object.name : STD_VARIANTS[name];
    if (!STD_VARIANTS[name] || STD_VARIANTS[name] !== from || (owner && owner !== from)) return null;
    owner = from;
    if (e.kind !== "Call") continue;
    if (e.args.length !== 1 || e.args[0].kind === "LabeledArg") return null;
    const param = name === "Err" ? "E" : "T";
    if (!found.has(param)) found.set(param, typeOfExpr(e.args[0], env, ctx, tools));
  }
  const template = ctx.structs.get(`$std.${owner}`);
  if (!template || !template.typeParams.every((p) => found.has(p))) return null;
  return instantiateStruct(template, template.typeParams.map((p) => found.get(p)), ctx.structs, exprs[0].span);
}

/**
 * How ? turns an error of type from into one of type to: { str: true } for
 * text, or { variant } for the one variant of the enum to that holds just a
 * from. Null if neither applies.
 */
function errorConversion(from, to, ctx) {
  if (to.kind === "string" && canStringify(from, ctx)) return { str: true };
  const info = enumOf(to, ctx);
  if (!info || to.kind !== "struct") return null;
  const fits = info.variants.filter((v) => v.fields.length === 1 && typeEquals(v.fields[0].type, from));
  return fits.length === 1 ? { variant: fits[0] } : null;
}

const MATCHABLE = new Set(["i32", "u32", "i64", "u64", "bool", "string"]);

/** Checks the subject, patterns, and guards of a match; returns the subject type. */
export function checkMatch(node, env, ctx, tools) {
  const subjectExpr = node.subject ?? node.expr;
  const subject = typeOfExpr(subjectExpr, env, ctx, tools);
  const isEnum = !!enumOf(subject, ctx);
  if (!MATCHABLE.has(subject.kind) && !isEnum && subject.kind !== "tuple") {
    if (node.arms[0]?.patterns[0]?.ifLetName) err(`if let expects an Option or a nullable value, got ${typeName(subject)}`, subjectExpr.span);
    err(`match works on integers, bool, string, enums, and tuples, not ${typeName(subject)}`, subjectExpr.span);
  }
  node.subjectType = subject;
  for (const arm of node.arms) {
    for (const p of arm.patterns) checkPattern(p, subject, ctx, arm.span);
    if (arm.patterns.length > 1 && arm.patterns.some((p) => patternNames(p).length)) {
      err("a pattern that names the value must be the arm's only pattern", arm.span);
    }
    if (arm.guard) {
      armScope(arm, subject, env, ctx)((e) => {
        if (typeOfExpr(arm.guard, e, ctx, tools).kind !== "bool") err("a match guard must be bool", arm.guard.span);
      });
    }
  }
  return subject;
}

function checkPattern(p, subject, ctx, span) {
  const fail = (what) => err(`a ${what} pattern cannot match ${typeName(subject)}`, p.span ?? span);
  switch (p.kind) {
    case "wildcard":
      return;
    case "int":
    case "range":
      if (!isInt(subject)) fail(p.kind === "int" ? "number" : "range");
      return;
    case "bool":
      if (subject.kind !== "bool") fail("true/false");
      return;
    case "string":
      if (subject.kind !== "string") fail("string");
      return;
    case "variant":
      if (!enumOf(subject, ctx) && !p.bindings && !p.name.includes(".")) {
        // A plain name matches anything and names the value.
        p.kind = "bind";
        return;
      }
      checkVariantPattern(p, subject, ctx, span);
      return;
    case "bind":
      return;
    case "tuple":
      if (subject.kind !== "tuple" || subject.elements.length !== p.elements.length) {
        const inner = optionArg(subject, ctx);
        if (inner?.kind === "tuple" && inner.elements.length === p.elements.length) {
          err(`${typeName(subject)} may be missing: match the tuple inside with Some((...))`, p.span ?? span);
        }
        err(`a tuple pattern of ${p.elements.length} values cannot match ${typeName(subject)}`, p.span ?? span);
      }
      p.elements.forEach((q, i) => checkPattern(q, subject.elements[i], ctx, span));
      if (new Set(patternNames(p)).size !== patternNames(p).length) err("a pattern names each value once", p.span ?? span);
      return;
    default:
      err("unknown pattern", span);
  }
}

function checkVariantPattern(p, subject, ctx, span) {
  const info = enumOf(subject, ctx);
  if (!info && p.ifLetName) err(`if let expects an Option or a nullable value, got ${typeName(subject)}`, p.span ?? span);
  if (!info && (p.name === "Some" || p.name === "None")) {
    err(`${p.name} matches an Option or a nullable value; this is ${typeName(subject)}`, p.span ?? span);
  }
  if (!info) err(`'${p.name}' is not a pattern here; match ${typeName(subject)} against literals or _`, p.span ?? span);
  const def = ctx.structs.get(subject.name);
  const parts = p.name.split(".");
  const name = parts.pop();
  const prefix = parts.join(".");
  if (prefix && prefix !== def.shortName && prefix !== def.name && !def.name.endsWith(`.${prefix}`) && prefix !== def.template?.shortName) {
    err(`'${p.name}' is not a ${def.shortName}`, p.span ?? span);
  }
  const variant = info.variants.find((v) => v.name === name);
  if (!variant) err(`${def.shortName} has no variant '${name}'. It has ${info.variants.map((v) => v.name).join(", ")}.`, p.span ?? span);
  if (p.bindings && p.bindings.length !== variant.fields.length) {
    err(`${def.shortName}.${name} has ${variant.fields.length} value${variant.fields.length === 1 ? "" : "s"}; the pattern names ${p.bindings.length}`, p.span ?? span);
  }
  p.variant = variant;
  // For editors: which enum a variant written in a pattern belongs to.
  if (ctx.typeInfo && p.span?.line && !p.ifLetName) {
    const col = p.span.col + (prefix ? prefix.length + 1 : 0);
    noteType(ctx, { line: p.span.line, col, endCol: col + name.length, file: p.span.file }, { name, owner: typeName(subject), variant: true });
  }
  for (const [i, sub] of Object.entries(p.sub ?? {})) checkPattern(sub, variant.fields[i].type, ctx, span);
}

/** The names a pattern binds, nested ones included. */
export function patternNames(p) {
  if (p.kind === "bind") return [p.name];
  if (p.kind === "tuple") return p.elements.flatMap(patternNames);
  if (p.kind !== "variant") return [];
  return [...(p.bindings ?? []).filter((name) => name !== "_"), ...Object.values(p.sub ?? {}).flatMap(patternNames)];
}



/** Runs f with the names a variant pattern binds (nested ones too) set to their types. */
function bindVariantTypes(p, subject, env, f) {
  const typed = [];
  const collect = (q, type) => {
    if (q.kind === "bind") typed.push([q.name, type]);
    if (q.kind === "tuple") q.elements.forEach((e, i) => collect(e, type.elements[i]));
    if (q.kind !== "variant" || !q.variant) return;
    (q.bindings ?? []).forEach((name, i) => {
      if (name !== "_") typed.push([name, q.variant.fields[i].type]);
    });
    for (const [i, sub] of Object.entries(q.sub ?? {})) collect(sub, q.variant.fields[i].type);
  };
  collect(p, subject);
  const saved = typed.map(([name]) => [name, env.types.has(name), env.types.get(name)]);
  for (const [name, type] of typed) env.types.set(name, type);
  try {
    return f(env);
  } finally {
    for (const [name, had, before] of saved) {
      if (had) env.types.set(name, before);
      else env.types.delete(name);
    }
  }
}

/**
 * Runs f with the environment an arm's guard and value see: the enum fields
 * the pattern names, when it has any.
 */
export function armScope(arm, subject, env, ctx) {
  const only = arm.patterns.length === 1 ? arm.patterns[0] : null;
  if (only?.kind === "bind") {
    return (f) => {
      const had = env.types.has(only.name);
      const before = env.types.get(only.name);
      env.types.set(only.name, subject);
      try {
        return f(env);
      } finally {
        if (had) env.types.set(only.name, before);
        else env.types.delete(only.name);
      }
    };
  }
  const bound = arm.patterns.length === 1 && ["variant", "tuple"].includes(arm.patterns[0].kind) && patternNames(arm.patterns[0]).length;
  if (!bound) return (f) => f(env);
  return (f) => bindVariantTypes(arm.patterns[0], subject, env, f);
}

export function isCatchAll(p) {
  return p.kind === "wildcard" || p.kind === "bind" || (p.kind === "tuple" && p.elements.every(isCatchAll));
}

export function matchIsExhaustive(arms, subject, ctx) {
  const rows = arms.filter((arm) => !arm.guard).flatMap((arm) => arm.patterns.map((p) => [p]));
  return covers(rows, [subject], ctx);
}

/**
 * True if every value of the given types matches some row: each row is a
 * list of patterns, one per type. A column is split by variant (or true and
 * false) only when some row names one; otherwise only catch-alls cover it.
 */
function covers(rows, types, ctx) {
  if (!types.length) return rows.length > 0;
  const [t, ...rest] = types;
  const catchAll = (p) => p.kind === "wildcard" || p.kind === "bind";
  if (t.kind === "tuple") {
    // A tuple's values are columns of their own.
    const wilds = t.elements.map(() => ({ kind: "wildcard" }));
    const spread = rows.map(([p, ...after]) => [...(p.kind === "tuple" ? p.elements : wilds), ...after]);
    return covers(spread, [...t.elements, ...rest], ctx);
  }
  const named = rows.some((row) => row[0].kind === "variant" || row[0].kind === "bool");
  if (!named) return covers(rows.filter((row) => catchAll(row[0])).map((row) => row.slice(1)), rest, ctx);
  const wild = { kind: "wildcard" };
  if (t.kind === "bool") {
    return [true, false].every((value) => covers(
      rows.filter((row) => catchAll(row[0]) || (row[0].kind === "bool" && row[0].value === value)).map((row) => row.slice(1)), rest, ctx));
  }
  const info = enumOf(t, ctx);
  if (!info) return covers(rows.filter((row) => catchAll(row[0])).map((row) => row.slice(1)), rest, ctx);
  return info.variants.every((v) => {
    const fields = v.fields.map((f) => f.type);
    const specialized = [];
    for (const [p, ...after] of rows) {
      if (catchAll(p)) specialized.push([...fields.map(() => wild), ...after]);
      else if (p.kind === "variant" && p.name.split(".").pop() === v.name) {
        specialized.push([...fields.map((_, i) => p.sub?.[i] ?? wild), ...after]);
      }
    }
    return covers(specialized, [...fields, ...rest], ctx);
  });
}

/**
 * Width and result of a generic number builtin (rotl, clz, min, abs...)
 * or of select. The first value argument sets the width unless it is a
 * literal and the other one is wider.
 */
export function intOpTypes(expr, fn, env, ctx, tools, expected) {
  const name = fn.name;
  const arity = fn.select ? 3 : fn.intOp.arity;
  if (expr.args.length !== arity) err(`${name} expects ${arity} args`, expr.span);
  for (const arg of expr.args) {
    if (arg.kind === "LabeledArg") err("argument labels are only for struct constructors", arg.span);
  }
  const values = fn.select ? expr.args.slice(1) : expr.args;
  if (fn.select) {
    const cond = typeOfExpr(expr.args[0], env, ctx, tools);
    if (cond.kind !== "bool") err("select condition must be bool", expr.args[0].span);
  }
  const accepts = fn.select ? (t) => isNumeric(t) || t.kind === "bool" : fn.intOp.float ? isFloat : fn.intOp.numeric ? isNumeric : isInt;
  const what = fn.select ? "numbers or bools" : fn.intOp.float ? "f32 or f64" : fn.intOp.numeric ? "numbers" : "integers";
  const context = !fn.intOp?.bool && expected && accepts(expected) ? expected : null;
  let width = typeOfExpr(values[0], env, ctx, tools, context);
  if (!accepts(width)) err(`${name} expects ${what}, got ${typeName(width)}`, values[0].span);
  if (values.length === 2) {
    const other = typeOfExpr(values[1], env, ctx, tools, width);
    if ((width.kind === "i32" && isInt(other) && other.kind !== "i32") || (width.kind === "f64" && other.kind === "f32")) {
      width = typeOfExpr(values[0], env, ctx, tools, other);
    }
    if (!typeEquals(width, other)) {
      err(`${name} expects matching ${what}, got ${typeName(width)} and ${typeName(other)}`, expr.span);
    }
  }
  return { width, result: fn.intOp?.bool ? tyBool() : width };
}

// `i32(text)` parses; `i32(text, fallback)` gives fallback for bad text.
const PARSERS = { i32: "parse_i32", u32: "parse_u32", i64: "parse_i64", f64: "parse_f64" };

/** The parse a conversion call stands for, or null when it converts a number. */
export function parseCall(expr, fn, env, ctx, tools) {
  const arg = expr.args[0];
  if (!arg || arg.kind === "MutArg" || expr.args.length > 2) return null;
  if (typeOfExpr(arg, env, ctx, tools).kind !== "string") return null;
  const parser = PARSERS[fn.convert.kind];
  if (!parser) err(`${fn.name}(text) is not available; parse an i64 and convert it`, expr.span);
  return expr.args.length === 2 ? `${parser}_or` : parser;
}

function parseTarget(expr, fn, env, ctx, tools) {
  const parser = parseCall(expr, fn, env, ctx, tools);
  if (!parser) {
    if (expr.args.length === 2) err(`${fn.name}(text, fallback) needs text, not ${typeName(typeOfExpr(expr.args[0], env, ctx, tools))}`, expr.args[0].span);
    return null;
  }
  if (expr.args.length === 2) {
    const fallback = typeOfExpr(expr.args[1], env, ctx, tools, fn.convert);
    if (!typeEquals(fallback, fn.convert)) {
      err(`the fallback of ${fn.name}(text, fallback) must be ${typeName(fn.convert)}, got ${typeName(fallback)}`, expr.args[1].span);
    }
  }
  return fn.convert;
}

function checkMutArg(arg, param, fn, env, ctx) {
  const callee = fn.shortName || fn.name;
  if (arg.kind !== "MutArg") {
    err(`'${param.name}' is a mut parameter of ${callee}. Pass a mutable local as \`mut name\`.`, arg.span);
  }
  if (!param.mutable) {
    err(`'${param.name}' is not a mut parameter of ${callee}; drop mut`, arg.span);
  }
  const target = arg.target;
  if (target.kind !== "Ident" || lookupName(target.name, env, ctx)?.kind !== "local") {
    err("a mut argument must name a local variable", arg.span);
  }
  const type = env.types.get(target.name);
  if (!typeEquals(type, param.type)) {
    err(`mut ${param.name} expects ${typeName(param.type)}, got ${typeName(type)}`, arg.span);
  }
}

export function checkIndex(index, env, ctx, tools) {
  const t = typeOfExpr(index, env, ctx, tools);
  if (t.kind !== "i32" && t.kind !== "u32") err(`index must be i32 or u32, got ${typeName(t)}`, index.span);
}
