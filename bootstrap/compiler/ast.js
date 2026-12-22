export function program(structs, funcs, span, extras = {}) {
  return {
    kind: "Program",
    structs,
    funcs,
    aliases: extras.aliases ?? [],
    consts: extras.consts ?? [],
    vars: extras.vars ?? [],
    memory: extras.memory ?? null,
    memories: extras.memories ?? [],
    imports: extras.imports ?? [],
    modules: extras.modules ?? [],
    tests: extras.tests ?? [],
    span,
  };
}

/** @param {number} initial pages @param {number|null} max pages */
export function memoryDef(initial, max, span, shared = false, name = null, wide = false) {
  return { kind: "MemoryDef", initial, max, span, shared, name, wide };
}

export function structDef(name, fields, span) {
  return { kind: "StructDef", name, fields, span };
}

export function fieldDef(name, type, span) {
  return { kind: "FieldDef", name, type, span };
}

export function typeAlias(name, type, span) {
  return { kind: "TypeAlias", name, type, span };
}

export function constDef(name, type, init, span, extras = {}) {
  return {
    kind: "ConstDef",
    name,
    type,
    init,
    span,
    pub: !!extras.pub,
    globalNs: !!extras.globalNs,
  };
}

export function varDef(name, type, init, span, extras = {}) {
  return {
    kind: "VarDef",
    name,
    type,
    init,
    span,
    pub: !!extras.pub,
    globalNs: !!extras.globalNs,
    mutable: extras.mutable !== false,
  };
}

export function globalRef(name, span) {
  return { kind: "GlobalRef", name, span };
}

export function fnDef(name, params, returnType, body, span, extras = {}) {
  return {
    kind: "FnDef",
    name,
    params,
    returnType,
    body,
    span,
    extern: extras.extern ?? false,
    importModule: extras.importModule ?? "env",
    async: !!extras.async,
    exported: extras.exported ?? false,
    pub: !!extras.pub,
    globalNs: !!extras.globalNs,
    moduleName: extras.moduleName ?? null,
    shortName: extras.shortName ?? name,
    methodOf: extras.methodOf ?? null,
    inline: !!extras.inline,
    typeParams: extras.typeParams ?? null,
    ownerParams: extras.ownerParams ?? null,
    typeBounds: extras.typeBounds ?? null,
  };
}

export function param(name, type, span) {
  return { kind: "Param", name, type, span };
}

export function typeNamed(name, span) {
  return { kind: "TypeNamed", name, span };
}

export function typeArray(element, span) {
  return { kind: "TypeArray", element, span };
}

export function typeNullable(inner, span) {
  return { kind: "TypeNullable", inner, span };
}

export function block(stmts, span) {
  return { kind: "Block", stmts, span };
}

export function letStmt(name, type, init, span, mutable = false) {
  return { kind: "Let", name, type, init, span, mutable };
}

export function assignStmt(target, value, span) {
  return { kind: "Assign", target, value, span };
}

/** `op` is +=, -=, …, ++, or --. `value` is null for ++ / --. */
export function updateStmt(target, op, value, span) {
  return { kind: "Update", target, op, value, span };
}

export function returnStmt(value, span) {
  return { kind: "Return", value, span };
}

export function exprStmt(expr, span) {
  return { kind: "ExprStmt", expr, span };
}

export function ifStmt(cond, thenBlock, elseBlock, span) {
  return { kind: "If", cond, thenBlock, elseBlock, span };
}

export function ifLetStmt(name, init, thenBlock, elseBlock, span) {
  return { kind: "IfLet", name, init, thenBlock, elseBlock, span };
}

export function whileStmt(cond, body, span) {
  return { kind: "While", cond, body, span };
}

/** range: { kind:'range', start, end } | foreach: { kind:'foreach', iter, indexName? } */
export function forStmt(name, header, body, span) {
  return { kind: "For", name, header, body, span };
}

export function breakStmt(span) {
  return { kind: "Break", span };
}

export function continueStmt(span) {
  return { kind: "Continue", span };
}

export function matchStmt(expr, arms, span) {
  return { kind: "Match", expr, arms, span };
}

export function matchArm(patterns, body, span) {
  return { kind: "MatchArm", patterns, body, span };
}

export function ident(name, span) {
  return { kind: "Ident", name, span };
}

export function intLit(value, span, raw) {
  return { kind: "IntLit", value, span, raw };
}

export function floatLit(value, span) {
  return { kind: "FloatLit", value, span };
}

export function boolLit(value, span) {
  return { kind: "BoolLit", value, span };
}

export function nullLit(span) {
  return { kind: "NullLit", span };
}

export function stringLit(parts, span) {
  return { kind: "StringLit", parts, span };
}

export function arrayLit(elements, span) {
  return { kind: "ArrayLit", elements, span };
}

export function arrayNew(elementType, length, span) {
  return { kind: "ArrayNew", elementType, length, span };
}

export function structNew(name, args, span) {
  return { kind: "StructNew", name, args, span };
}

export function call(callee, args, span) {
  return { kind: "Call", callee, args, span };
}

export function index(object, indexExpr, span) {
  return { kind: "Index", object, index: indexExpr, span };
}

export function sliceRange(object, start, end, span) {
  return { kind: "SliceRange", object, start, end, span };
}

export function member(object, name, span) {
  return { kind: "Member", object, name, span };
}

export function binary(op, left, right, span) {
  return { kind: "Binary", op, left, right, span };
}

export function unary(op, expr, span) {
  return { kind: "Unary", op, expr, span };
}

export function labeledArg(name, value, span) {
  return { kind: "LabeledArg", name, value, span };
}

/**
 * A deep copy of a syntax tree: plain objects, arrays, Maps, and Sets, with a node
 * that appears twice still one node. Much faster than structuredClone here.
 */
export function cloneTree(root) {
  const copies = new Map();
  const copy = (x) => {
    if (x === null || typeof x !== "object") return x;
    let out = copies.get(x);
    if (out) return out;
    if (Array.isArray(x)) {
      out = new Array(x.length);
      copies.set(x, out);
      for (let i = 0; i < x.length; i++) out[i] = copy(x[i]);
    } else if (x instanceof Map) {
      out = new Map();
      copies.set(x, out);
      for (const [k, v] of x) out.set(copy(k), copy(v));
    } else if (x instanceof Set) {
      out = new Set();
      copies.set(x, out);
      for (const v of x) out.add(copy(v));
    } else {
      out = {};
      copies.set(x, out);
      for (const key in x) out[key] = copy(x[key]);
    }
    return out;
  };
  return copy(root);
}

const isSpanKey = (key) => key === "span" || key.endsWith("Span");

/**
 * True when no node of the tree is reached twice, apart from spans, which
 * nothing changes after the parser makes them. Such a tree can be copied by
 * cloneSpansShared.
 */
export function onlySpansShared(root) {
  const seen = new Set();
  const walk = (x) => {
    if (x === null || typeof x !== "object") return true;
    if (seen.has(x)) return false;
    seen.add(x);
    if (x instanceof Map || x instanceof Set) return false;
    if (Array.isArray(x)) return x.every(walk);
    for (const key in x) if (!isSpanKey(key) && !walk(x[key])) return false;
    return true;
  };
  return walk(root);
}

/** cloneTree for a tree that onlySpansShared approves: its spans are shared with the original, not copied. */
export function cloneSpansShared(x) {
  if (x === null || typeof x !== "object") return x;
  if (Array.isArray(x)) {
    const out = new Array(x.length);
    for (let i = 0; i < x.length; i++) out[i] = cloneSpansShared(x[i]);
    return out;
  }
  const out = {};
  for (const key in x) out[key] = isSpanKey(key) ? x[key] : cloneSpansShared(x[key]);
  return out;
}
