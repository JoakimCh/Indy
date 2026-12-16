import { resolveAstType, typeEquals, typeName, typeKey, unwrapNullable, typeError as err } from "./types.js";
import { checkBounds, optionArg } from "./check-expressions.js";
import { cloneTree } from "./ast.js";
import { STD_MODULE } from "./std.js";

/**
 * Generic functions are templates. A call works out the type arguments from
 * its values (or takes them as written: `largest[f64](xs)`), and the
 * function is copied with those types filled in. Each copy is an ordinary
 * function, checked and compiled like hand-written code.
 */

/**
 * The type arguments for a call to `template`, as a Map from parameter name
 * to type. `argType(i, expected)` gives the type of the call's i-th value.
 */
export function inferTypeArgs(template, call, ctx, argType, isLiteral, expected) {
  const params = template.typeParams;
  const bindings = new Map();
  const label = template.shortName;
  if (call.typeArgs) {
    if (call.typeArgs.length !== params.length) {
      err(`${label} takes ${params.length} type argument${params.length === 1 ? "" : "s"}, got ${call.typeArgs.length}`, call.span);
    }
    call.typeArgs.forEach((node, i) => bindings.set(params[i], resolveAstType(node, ctx.structs, ctx.aliases)));
    return bindings;
  }
  const offset = call.receiverType ? 1 : 0;
  const formal = template.params;
  for (const [k, v] of template.ownerBindings ?? []) bindings.set(k, v);
  // Plain literals go last: `max_of(big, 0)` takes T from `big`.
  for (const pass of [false, true]) {
    call.args.forEach((arg, i) => {
      const p = formal[i + offset];
      if (!p || isLiteral(arg) !== pass || arg.kind === "MutArg" || arg.kind === "Lambda" || arg.genericValue) return;
      const hint = pass ? substitute(p.ast, bindings, ctx) : null;
      unify(p.ast, argType(i, hint), params, bindings, ctx, call, label);
    });
  }
  // Lambdas after that: their parameters' types come from what is known by
  // now, and their result can tell the rest (xs.map(fn(x) => str(x)) makes U string).
  call.args.forEach((arg, i) => {
    const p = formal[i + offset];
    if (!p || (arg.kind !== "Lambda" && !arg.genericValue)) return;
    const node = p.ast?.kind === "TypeNullable" ? p.ast.inner : p.ast;
    let hint = null;
    if (node?.kind === "TypeFn") {
      const paramTypes = node.params.map((n) => substitute(n, bindings, ctx));
      if (paramTypes.every(Boolean)) {
        const ret = node.returnType ? substitute(node.returnType, bindings, ctx) ?? { kind: "infer" } : { kind: "void" };
        hint = { kind: "func", params: paramTypes, ret };
      }
    }
    unify(p.ast, argType(i, hint), params, bindings, ctx, call, label);
  });
  call.args.forEach((arg, i) => {
    const p = formal[i + offset];
    if (arg.kind === "MutArg" && p) unify(p.ast, argType(i, null), params, bindings, ctx, call, label);
  });
  if (template.node.returnType && expected) unify(template.node.returnType, expected, params, bindings, ctx, call, label, true);
  const missing = params.filter((p) => !bindings.has(p));
  if (missing.length) {
    // catch_panic gives Ok with f's value, so f must give one.
    if (template.moduleName === STD_MODULE && label === "catch_panic") err("catch_panic runs a function that gives a value, and gives it back in Ok: give the function a result, as in fn() -> i32", call.span);
    err(`cannot tell what ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} in this call to ${label}; write ${label}[${params.join(", ")}](...) with types`, call.span);
  }
  return bindings;
}

/** Matches a parameter's written type against a value's type, binding type parameters. */
function unify(node, type, params, bindings, ctx, call, label, soft = false) {
  if (!node || !type) return;
  const fail = () => {
    if (soft) return;
    err(`${label} expects ${describe(node)}, got ${typeName(type)}`, call.span);
  };
  switch (node.kind) {
    case "TypeNamed": {
      if (params.includes(node.name) && !node.args) {
        const bound = bindings.get(node.name);
        if (!bound) {
          if (type.kind !== "void") bindings.set(node.name, type);
        } else if (!typeEquals(bound, type) && !soft) {
          err(`${label}: ${node.name} cannot be both ${typeName(bound)} and ${typeName(type)}; give the values one type`, call.span);
        }
        return;
      }
      if (node.args && type.kind === "array" && (node.name === "List" || node.name === "$std.List")) {
        // [a, b] passed where a List[T] goes: T is the values' type.
        return unify(node.args[0], type.element, params, bindings, ctx, call, label, soft);
      }
      if (node.args) {
        const def = ctx.structs.get(type.name);
        if (type.kind !== "struct" || !def?.template) return fail();
        def.typeArgs.forEach((t, i) => unify(node.args[i], t, params, bindings, ctx, call, label, soft));
      }
      return;
    }
    case "TypeArray":
      if (type.kind !== "array") return fail();
      return unify(node.element, type.element, params, bindings, ctx, call, label, soft);
    case "TypeNullable":
      // T? against an Option[string] (string? is one): T is string.
      return unify(node.inner, optionArg(type, ctx) ?? unwrapNullable(type), params, bindings, ctx, call, label, soft);
    case "TypeFn":
      if (type.kind !== "func" || type.params.length !== node.params.length) return fail();
      node.params.forEach((e, i) => unify(e, type.params[i], params, bindings, ctx, call, label, soft));
      if (node.returnType) unify(node.returnType, type.ret, params, bindings, ctx, call, label, soft);
      return;
    case "TypeTuple":
      if (type.kind !== "tuple" || type.elements.length !== node.elements.length) return fail();
      node.elements.forEach((e, i) => unify(e, type.elements[i], params, bindings, ctx, call, label, soft));
      return;
    default:
  }
}

function describe(node) {
  if (node.kind === "TypeNamed") return node.args ? `${node.name}[${node.args.map(describe).join(", ")}]` : node.name;
  if (node.kind === "TypeArray") return `${describe(node.element)}[]`;
  if (node.kind === "TypeNullable") return `${describe(node.inner)}?`;
  if (node.kind === "TypeTuple") return `(${node.elements.map(describe).join(", ")})`;
  if (node.kind === "TypeFn") return `fn(${node.params.map(describe).join(", ")})${node.returnType ? ` -> ${describe(node.returnType)}` : ""}`;
  return "?";
}

/** A parameter's type with what is known so far, or null if it still has unknowns. */
function substitute(node, bindings, ctx) {
  try {
    return resolveAstType(node, ctx.structs, new Map([...ctx.aliases, ...bindings]));
  } catch {
    return null;
  }
}

/**
 * The function `template` with `bindings` filled in, registered in ctx.funcs
 * (and queued to be compiled) the first time it is asked for.
 */
export function instantiateFunction(template, bindings, ctx, makeInfo, span = null) {
  const label = template.typeParams.map((p) => typeName(bindings.get(p))).join(", ");
  // Two stand-ins named T are different types, so the cache and the copy's name use typeKey.
  const key = template.typeParams.map((p) => typeKey(bindings.get(p))).join(", ");
  if (template.instances.has(key)) return template.instances.get(key);
  checkBounds(template.node.typeBounds, template.typeParams, template.typeParams.map((p) => bindings.get(p)), ctx, span, template.shortName);
  const node = cloneTree(template.node);
  const owner = template.methodOf ? ctx.structs.get(template.methodOf) : null;
  const scope = new Map(owner?.baseAliases ?? ctx.baseAliases);
  for (const [k, v] of bindings) scope.set(k, v);
  if (owner) {
    // A method of Stack[i32] belongs to that struct. Its own type
    // parameters, if any, name the copy: List[i32].map[string].
    const ownerParams = template.node.ownerParams;
    const ownerType = resolveAstType({ kind: "TypeNamed", name: owner.name, args: ownerParams?.map((p) => ({ kind: "TypeNamed", name: p })) }, ctx.structs, scope);
    const own = template.node.typeParams ?? [];
    const ownLabel = own.length ? `[${own.map((p) => typeName(bindings.get(p))).join(", ")}]` : "";
    const ownKey = own.length ? `[${own.map((p) => typeKey(bindings.get(p))).join(", ")}]` : "";
    node.methodOf = ownerType.name;
    node.name = `${ownerType.name}.${template.shortName}${ownKey}`;
    node.shortName = `${template.shortName}${ownLabel}`;
  } else {
    node.name = `${template.name}[${key}]`;
    node.shortName = `${template.shortName}[${label}]`;
  }
  node.typeParams = null;
  node.madeFor = ctx.lowering?.madeFor && ctx.lowering.moduleName === template.node.moduleName ? ctx.lowering.madeFor : span;
  node.ownerParams = null;
  const info = makeInfo(node, scope);
  info.typeScope = scope;
  info.instanceOf = template;
  template.instances.set(key, info);
  ctx.funcs.set(node.name, info);
  if (!info.inline) ctx.pendingInstances.push(node);
  return info;
}

/** The method `name` of a struct made from a generic template, made on first use. */
export function genericMethod(structType, name, ctx, makeInfo, span = null) {
  const def = ctx.structs.get(structType.name);
  if (def && !def.template) {
    // A plain struct's method with type parameters of its own.
    const template = ctx.genericMethods.get(structType.name)?.get(name);
    return template ? { ...template, typeParams: template.node.typeParams, ownerBindings: new Map(), methodTemplate: template } : null;
  }
  if (!def?.template) return null;
  const template = ctx.genericMethods.get(def.template.name)?.get(name);
  if (!template) return null;
  // The method may name the struct's type parameters its own way: fn Box[U].get.
  const names = template.node.ownerParams ?? def.template.typeParams;
  const bindings = new Map(names.map((p, i) => [p, def.typeArgs[i]]));
  if (template.node.typeParams?.length) {
    // The method has type parameters of its own, found at each call.
    return { ...template, typeParams: template.node.typeParams, ownerBindings: bindings, methodTemplate: template };
  }
  const info = instantiateFunction(template, bindings, ctx, makeInfo, span);
  if (!ctx.methods.has(structType.name)) ctx.methods.set(structType.name, new Map());
  ctx.methods.get(structType.name).set(name, info);
  return info;
}
