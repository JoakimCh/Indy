export class TypeError extends Error {
  constructor(message, span) {
    const loc = span ? `${span.line}:${span.col}: ` : "";
    super(loc + message);
    this.detail = message;
    this.span = span;
  }
}

export function typeError(message, span) {
  throw new TypeError(message, span);
}

export function tyI32() {
  return { kind: "i32" };
}
export function tyI64() {
  return { kind: "i64" };
}
export function tyU32() {
  return { kind: "u32" };
}
export function tyU64() {
  return { kind: "u64" };
}
export function tyF64() {
  return { kind: "f64" };
}
export function tyBool() {
  return { kind: "bool" };
}
export function tyString() {
  return { kind: "string" };
}
export function tyVoid() {
  return { kind: "void" };
}
export function tyExtern() {
  return { kind: "Extern" };
}
export function tyStruct(name) {
  return { kind: "struct", name };
}
export function tyArray(element) {
  return { kind: "array", element };
}
export function tyNullable(inner) {
  return { kind: "nullable", inner };
}

/** Typed window on linear memory: stored as i32 byte base, indexed by element. */
export function tyMemView(storage) {
  return { kind: "memview", storage };
}

/** The low 32 bits hold the byte offset, the high 32 bits the element count. */
export function tyMemSlice(storage) {
  return { kind: "memslice", storage };
}

export function isLinearView(t) {
  return t.kind === "memview" || t.kind === "memslice";
}

export function isVector(t) {
  return t.kind === "f32x4" || t.kind === "mask32x4";
}

export function memViewStride(t) {
  switch (t.storage) {
    case "u8":
      return 1;
    case "u16":
      return 2;
    case "i64":
    case "u64":
      return 8;
    case "i32":
    case "u32":
    case "f32":
      return 4;
    case "f64":
      return 8;
    default:
      return 0;
  }
}

/** Language value type of one element (f32 storage still surfaces as f64). */
export function memViewElementType(t) {
  switch (t.storage) {
    case "u8":
    case "u16":
    case "u32":
      return tyU32();
    case "i32":
      return tyI32();
    case "i64":
      return tyI64();
    case "u64":
      return tyU64();
    case "f32":
    case "f64":
      return tyF64();
    default:
      return tyI32();
  }
}

export function isNullable(t) {
  return t && t.kind === "nullable";
}

export function unwrapNullable(t) {
  return isNullable(t) ? t.inner : t;
}

export function asNullable(t) {
  return isNullable(t) ? t : tyNullable(t);
}

export function canBeNullable(t) {
  if (!t) return false;
  if (t.kind === "nullable") return false;
  return (
    t.kind === "struct" ||
    t.kind === "array" ||
    t.kind === "string" ||
    t.kind === "Extern"
  );
}

export function typeEquals(a, b) {
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === "struct" || a.kind === "enum") return a.name === b.name;
  if (a.kind === "array") return typeEquals(a.element, b.element);
  if (a.kind === "nullable") return typeEquals(a.inner, b.inner);
  if (a.kind === "tuple") return a.elements.length === b.elements.length && a.elements.every((e, i) => typeEquals(e, b.elements[i]));
  if (isLinearView(a)) return a.storage === b.storage;
  return true;
}

/** True if a value of `from` can be stored where `to` is expected. */
export function isAssignable(from, to) {
  if (typeEquals(from, to)) return true;
  if (isNullable(to) && typeEquals(from, to.inner)) return true;
  return false;
}

export function typeName(t) {
  if (!t) return "?";
  if (t.kind === "struct" || t.kind === "enum") return t.name;
  if (t.kind === "array") return `${typeName(t.element)}[]`;
  if (t.kind === "nullable") return `${typeName(t.inner)}?`;
  if (t.kind === "tuple") return `(${t.elements.map(typeName).join(", ")})`;
  if (t.kind === "memview") return `view_${t.storage}`;
  if (t.kind === "memslice") return `slice_${t.storage}`;
  return t.kind;
}

export function resolveAstType(node, structs, aliases = new Map(), profile = "standard") {
  if (node.kind === "TypeNullable") {
    const inner = resolveAstType(node.inner, structs, aliases, profile);
    if (!canBeNullable(inner)) {
      throw new TypeError(`type ${typeName(inner)} cannot be nullable`, node.span);
    }
    return tyNullable(inner);
  }
  if (node.kind === "TypeNamed") {
    if (aliases.has(node.name)) {
      return aliases.get(node.name);
    }
    switch (node.name) {
      case "i32":
        return tyI32();
      case "i64":
        return tyI64();
      case "u32":
        return tyU32();
      case "u64":
        return tyU64();
      case "f64":
        return tyF64();
      case "bool":
        return tyBool();
      case "string":
        return tyString();
      case "Extern":
        return tyExtern();
      case "view_i32":
        return tyMemView("i32");
      case "view_u8":
        return tyMemView("u8");
      case "view_u16":
        return tyMemView("u16");
      case "view_i64":
        return tyMemView("i64");
      case "view_u32":
        return tyMemView("u32");
      case "view_u64":
        return tyMemView("u64");
      case "view_f32":
        return tyMemView("f32");
      case "view_f64":
        return tyMemView("f64");
      case "slice_f32":
      case "slice_f64":
        if (profile !== "systems") typeError(`${node.name} requires 'profile systems'`, node.span);
        return tyMemSlice(node.name.slice("slice_".length));
      case "f32x4":
      case "mask32x4":
        if (profile !== "systems") typeError(`${node.name} requires 'profile systems'`, node.span);
        return { kind: node.name };
      default:
        if (!structs.has(node.name)) {
          throw new TypeError(`unknown type '${node.name}'`, node.span);
        }
        // An enum whose variants carry no values is a plain number.
        return structs.get(node.name).unitEnum ? { kind: "enum", name: node.name } : tyStruct(node.name);
    }
  }
  if (node.kind === "TypeArray") {
    const element = resolveAstType(node.element, structs, aliases, profile);
    if (element.kind === "tuple") typeError("an array cannot hold tuples; use a struct", node.span);
    return tyArray(element);
  }
  if (node.kind === "TypeTuple") {
    const elements = node.elements.map((e) => resolveAstType(e, structs, aliases, profile));
    if (elements.some((e) => e.kind === "tuple")) typeError("a tuple cannot hold another tuple", node.span);
    return { kind: "tuple", elements };
  }
  throw new TypeError("invalid type", node.span);
}

export function isNumeric(t) {
  const u = unwrapNullable(t);
  return u && (isInt(u) || u.kind === "f64");
}

const INT_KINDS = { i32: "i32", i64: "i64", u32: "i32", u64: "i64" };

export function isInt(t) {
  const u = unwrapNullable(t);
  return !!u && u.kind in INT_KINDS;
}

/** For a mismatch between two number types: how to convert one to the other. */
export function conversionHint(from, to) {
  if (!isNumeric(from) || !isNumeric(to) || from.kind === to.kind) return "";
  return `. Convert with ${to.kind}(...)`;
}

export function isUnsigned(t) {
  return t?.kind === "u32" || t?.kind === "u64";
}

/** True for the 64-bit integer types. */
export function isWide(t) {
  return t?.kind === "i64" || t?.kind === "u64";
}

/**
 * The Wasm value type behind a number type: u32 is an i32 and u64 an i64
 * whose operations treat the bits as unsigned.
 */
export function wasmKind(t) {
  const kind = typeof t === "string" ? t : t.kind;
  if (kind === "enum") return "i32";
  return INT_KINDS[kind] ?? kind;
}

export function isRefType(t) {
  const u = unwrapNullable(t);
  return (
    u &&
    (u.kind === "struct" || u.kind === "array" || u.kind === "string" || u.kind === "Extern")
  );
}

export function refNeedsInit(t) {
  if (!t) return false;
  if (t.kind === "struct" || t.kind === "array") return true;
  return false;
}
