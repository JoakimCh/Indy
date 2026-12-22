import { didYouMean } from "./suggest.js";
import { cloneTree } from "./ast.js";

const BUILTIN_TYPE_NAMES = ["i32", "i64", "u32", "u64", "f32", "f64", "bool", "string", "Extern", "List", "Map", "Set", "Option", "Result"];

/**
 * A compile error in the program. Checking throws and catches many of these
 * while it tries one reading of an expression and then another, so it makes
 * them without a stack trace: the message and span say where the error is.
 */
export class TypeError extends Error {
  constructor(message, span) {
    const loc = span ? `${span.line}:${span.col}: ` : "";
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    super(loc + message);
    Error.stackTraceLimit = limit;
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
export function tyF32() {
  return { kind: "f32" };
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
export function tyMemView(storage, memory = null) {
  return memory ? { kind: "memview", storage, memory } : { kind: "memview", storage };
}

/** The element types a slice or a view can hold, and the bytes each takes. */
export const SLICE_STORAGES = { i8: 1, u8: 1, i16: 2, u16: 2, i32: 4, u32: 4, i64: 8, u64: 8, f32: 4, f64: 8 };

/** The low 32 bits hold the byte offset, the high 32 bits the element count. */
export function tyMemSlice(storage, memory = null) {
  return memory ? { kind: "memslice", storage, memory } : { kind: "memslice", storage };
}

export function isLinearView(t) {
  return t.kind === "memview" || t.kind === "memslice";
}

/** The 128-bit SIMD types: six vector shapes and four masks. */
export const VECTOR_TYPE_NAMES = ["f32x4", "f64x2", "i32x4", "i64x2", "i16x8", "i8x16", "mask64x2", "mask32x4", "mask16x8", "mask8x16"];
const VECTOR_KINDS = new Set(VECTOR_TYPE_NAMES);

export function isVector(t) {
  return VECTOR_KINDS.has(t?.kind);
}

export function memViewStride(t) {
  switch (t.storage) {
    case "i8":
    case "u8":
      return 1;
    case "i16":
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

/** Language value type of one element. */
export function memViewElementType(t) {
  switch (t.storage) {
    case "u8":
    case "u16":
    case "u32":
      return tyU32();
    case "i8":
    case "i16":
    case "i32":
      return tyI32();
    case "i64":
      return tyI64();
    case "u64":
      return tyU64();
    case "f32":
      return tyF32();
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

/**
 * The struct of an enum with values, once its variants' field types are
 * known: a tag, then the values every variant has (the same name and type,
 * such as a span), which `e.span` reads without a match, then every
 * variant's other values. A slot of another variant's value holds zero or
 * null.
 *
 * While that holds at most one field more than the widest variant needs,
 * it is the enum's one struct. Past that the enum's struct holds the tag
 * and the shared values, and each variant with values gets a final subtype
 * of it with its own values after them. A field then knows its variant and
 * its place in that variant's struct.
 */
export function layoutEnum(def) {
  if (def.unitEnum) return;
  const { variants } = def.enum;
  const storage = (t) => (isRefType(t) || t.kind === "tuple" ? asNullable(t) : t);
  def.fields = [{ name: "$tag", type: tyI32() }];
  // Every variant sets a shared value, so its slot holds the type itself.
  const shared = new Map();
  for (const f of variants[0].fields) {
    if (!variants.every((v) => v.fields.some((g) => g.name === f.name && typeEquals(g.type, f.type)))) continue;
    shared.set(f.name, def.fields.length);
    def.fields.push({ name: f.name, type: f.type });
  }
  def.enum.shared = shared;
  const base = def.fields.length;
  for (const v of variants) {
    for (const f of v.fields) {
      f.slot = shared.get(f.name) ?? def.fields.length;
      if (!shared.has(f.name)) def.fields.push({ name: `${v.name}.${f.name}`, type: storage(f.type) });
    }
  }
  const widest = Math.max(...variants.map((v) => v.fields.length));
  if (def.fields.length - 1 <= widest + 1) return;
  def.fields.length = base;
  def.enum.split = true;
  for (const v of variants) {
    let next = base;
    for (const f of v.fields) Object.assign(f, { slot: shared.get(f.name) ?? next++, variant: v.name });
  }
}

/** The name of the struct of a split enum's variant. */
export function variantHeapName(name, variant) {
  return `${name}:${variant}`;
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
    t.kind === "Extern" ||
    t.kind === "func"
  );
}

/** The Wasm values of these types, in order: a tuple is one per value, void none. */
export function flatTypes(types) {
  return types.flatMap((t) => (t.kind === "tuple" ? t.elements : t.kind === "void" ? [] : [t]));
}

/** fn(A, B) -> R: the type of a function value (a closure). ret is void for none. */
export function tyFunc(params, ret) {
  return { kind: "func", params, ret };
}

export function typeEquals(a, b) {
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === "struct" || a.kind === "enum") return a.name === b.name;
  if (a.kind === "array") return typeEquals(a.element, b.element);
  if (a.kind === "nullable") return typeEquals(a.inner, b.inner);
  if (a.kind === "tuple") return a.elements.length === b.elements.length && a.elements.every((e, i) => typeEquals(e, b.elements[i]));
  if (a.kind === "func") return a.params.length === b.params.length && a.params.every((p, i) => typeEquals(p, b.params[i])) && typeEquals(a.ret, b.ret);
  // A view or slice of a named memory is not one of the main memory.
  if (isLinearView(a)) return a.storage === b.storage && (a.memory ?? null) === (b.memory ?? null);
  return true;
}

/** True if a value of `from` can be stored where `to` is expected. */
export function isAssignable(from, to) {
  if (typeEquals(from, to)) return true;
  if (isNullable(to) && typeEquals(from, to.inner)) return true;
  return false;
}

/**
 * Where a tuple must be one Wasm value (a field, an array element, a global,
 * a value of another tuple) it is a struct of its values: this names it.
 */
export function tupleBoxName(t) {
  return `$tuple${typeKey(t)}`;
}

export function typeName(t) {
  return typeText(t, false);
}

/**
 * typeName for the names of copies of generic structs and functions. It
 * differs only for the stand-ins of type parameters (see placeholderType):
 * there it keeps the stand-in's own name, so the T of one generic function
 * and the T of another make different copies of List[T].
 */
export function typeKey(t) {
  return typeText(t, true);
}

// Checking names types often (a cache key for each expression it checks), so
// this makes no closures and runs the regular expression only when it can match.
function typeText(t, key) {
  if (!t) return "?";
  const kind = t.kind;
  if (kind === "struct" || kind === "enum") {
    const name = t.name;
    // $param:3:T is the stand-in for a type parameter T while its function is checked.
    if (kind === "struct" && name.startsWith("$param:")) return key ? name : name.slice(name.indexOf(":", 7) + 1);
    // Option[T] is written T?, except around a function type, where ? would be read as part of its result.
    if (kind === "struct" && name.startsWith("$std.Option[") && !name.startsWith("$std.Option[fn(")) return `${shownName(name.slice("$std.Option[".length, -1), key)}?`;
    return shownName(name.startsWith("$std.") ? name.slice(5) : name, key);
  }
  if (kind === "array") return `${typeText(t.element, key)}[]`;
  if (kind === "nullable") return `${typeText(t.inner, key)}?`;
  if (kind === "tuple") return `(${t.elements.map((x) => typeText(x, key)).join(", ")})`;
  if (kind === "memview") return `${t.memory ? `${t.memory}.` : ""}view_${t.storage}`;
  if (kind === "memslice") return `${t.memory ? `${t.memory}.` : ""}slice_${t.storage}`;
  if (kind === "func") return `fn(${t.params.map((x) => typeText(x, key)).join(", ")})${t.ret.kind === "void" ? "" : ` -> ${typeText(t.ret, key)}`}`;
  return kind;
}

const shownName = (name, key) => (key || !name.includes("$param:") ? name : name.replace(/\$param:\d+:/g, ""));

export function resolveAstType(node, structs, aliases = new Map()) {
  if (node.kind === "TypeNullable") {
    // T? is Option[T]. For a string, struct, array, function value, or
    // Extern, that is stored as a reference that may be null.
    const inner = resolveAstType(node.inner, structs, aliases);
    const option = structs.get("$std.Option");
    if (option) return instantiateStruct(option, [inner], structs, node.span);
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
      case "f32":
        return tyF32();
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
      case "view_i8":
        return tyMemView("i8");
      case "view_i16":
        return tyMemView("i16");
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
      case "slice_i8":
      case "slice_i16":
      case "slice_u8":
      case "slice_u16":
      case "slice_i32":
      case "slice_u32":
      case "slice_i64":
      case "slice_u64":
      case "slice_f32":
      case "slice_f64":
        return tyMemSlice(node.name.slice("slice_".length));
      case "f32x4":
      case "f64x2":
      case "i32x4":
      case "i64x2":
      case "i16x8":
      case "i8x16":
      case "mask64x2":
      case "mask32x4":
      case "mask16x8":
      case "mask8x16":
        return { kind: node.name };
      default: {
        // scratch.view_f32, scratch.slice_u8: a view or slice of a named memory.
        const named = /^([A-Za-z_]\w*)\.(view|slice)_(\w+)$/.exec(node.name);
        if (named && Object.hasOwn(SLICE_STORAGES, named[3])) {
          return named[2] === "view" ? tyMemView(named[3], named[1]) : tyMemSlice(named[3], named[1]);
        }
        // List and Map come from the std module.
        const def = structs.get(node.name) ?? structs.get(`$std.${node.name}`);
        if (!def) {
          const known = [...BUILTIN_TYPE_NAMES, ...aliases.keys(), ...[...structs.values()].filter((d) => !d.typeArgs).map((d) => d.shortName ?? d.name)];
          throw new TypeError(`unknown type '${node.name}'${didYouMean(node.name, known)}`, node.span);
        }
        if (def.interface) {
          typeError(`${def.shortName} is an interface, not a type; take a type parameter instead, as in fn f[T: ${def.shortName}](x: T)`, node.span);
        }
        if (def.generic) {
          if (!node.args) typeError(`${def.shortName} needs type arguments: ${def.shortName}[${def.typeParams.join(", ")}]`, node.span);
          const args = node.args.map((a) => resolveAstType(a, structs, aliases));
          return instantiateStruct(def, args, structs, node.span);
        }
        if (node.args) typeError(`${def.shortName} takes no type arguments`, node.span);
        // An enum whose variants carry no values is a plain number.
        return def.unitEnum ? { kind: "enum", name: def.name } : tyStruct(def.name);
      }
    }
  }
  if (node.kind === "TypeArray") {
    return tyArray(resolveAstType(node.element, structs, aliases));
  }
  if (node.kind === "TypeFn") {
    const params = node.params.map((p) => resolveAstType(p, structs, aliases));
    const ret = node.returnType ? resolveAstType(node.returnType, structs, aliases) : { kind: "void" };
    return tyFunc(params, ret);
  }
  // A type the compiler has already worked out, in a node it made itself.
  if (node.kind === "TypeResolved") return node.type;
  if (node.kind === "TypeTuple") {
    return { kind: "tuple", elements: node.elements.map((e) => resolveAstType(e, structs, aliases)) };
  }
  throw new TypeError("invalid type", node.span);
}

/**
 * The struct `Pair[i32, string]` made from the template `Pair[A, B]`: its
 * fields with A and B replaced. Made once, then shared.
 */
/** Struct instances whose type parameters have interfaces still to check. */
export let boundChecks = [];

/**
 * Option[T] for a reference type T is stored as a nullable T: Some(x) is x
 * and None is null, so it costs no allocation. Its name maps to T here.
 */
export let nullReps = new Map();

/**
 * Runs f with fresh per-compile tables (the two above), and puts the outer
 * ones back after, so one compile can run inside another.
 */
export function withCompileState(f, state = null) {
  const saved = [boundChecks, nullReps];
  [boundChecks, nullReps] = state ?? [[], new Map()];
  try {
    return f();
  } finally {
    [boundChecks, nullReps] = saved;
  }
}

/** The state of the compile running now, for withCompileState to run more of it later. */
export function currentCompileState() {
  return [boundChecks, nullReps];
}

/** T, if t is an Option[T] stored as a nullable T. */
export function nullRepInner(t) {
  const u = unwrapNullable(t);
  return u?.kind === "struct" ? nullReps.get(u.name) ?? null : null;
}

/** The type a value of t is stored as: a nullable T for such an Option[T]. */
export function reprType(t) {
  const inner = nullRepInner(t);
  return inner ? asNullable(inner) : t;
}

function canBeNullRep(t, structs) {
  if (t.kind === "array" || t.kind === "string" || t.kind === "Extern" || t.kind === "func") return true;
  return t.kind === "struct" && !nullReps.has(t.name) && !structs.get(t.name)?.interface;
}

/**
 * While the library's own types are filled in (a Set holds a Map), the span
 * and name of the type the program wrote, so a mistake is reported there.
 */
let libraryOrigin = null;

export function instantiateStruct(def, args, structs, span) {
  const fromLibrary = def.moduleName === "$std";
  const origin = fromLibrary && libraryOrigin ? libraryOrigin : null;
  if (origin) span = origin.span;
  if (args.length !== def.typeParams.length) {
    typeError(`${def.shortName} takes ${def.typeParams.length} type argument${def.typeParams.length === 1 ? "" : "s"}, got ${args.length}`, span);
  }
  if (args.some((a) => a.kind === "void")) typeError("void cannot be a type argument", span);
  const key = args[0];
  const canKey = (k) => isNumeric(k) || ["bool", "string", "enum"].includes(k.kind) || (k.kind === "struct" && !structs.get(k.name)?.enum) ||
    (k.kind === "tuple" && k.elements.every(canKey));
  if (def.name === "$std.Map" && !canKey(key)) {
    typeError(`a Map key must be a number, bool, string, plain enum, struct with hash and eq methods, or tuple of those, not ${typeName(key)}`, span);
  }
  const label = args.map(typeName).join(", ");
  const name = `${def.name}[${args.map(typeKey).join(", ")}]`;
  if (!structs.has(name)) {
    // Interfaces are checked once every method is known.
    const via = origin?.name;
    if (def.bounds) boundChecks.push({ bounds: def.bounds, params: def.typeParams, args, span, label: def.shortName, via });
    if (def.name === "$std.Map" && key.kind === "struct" && !structs.get(key.name)?.enum) {
      boundChecks.push({ bounds: { K: [{ kind: "TypeNamed", name: "$std.Key" }] }, params: def.typeParams, args, span, label: "Map", via });
    }
    const savedOrigin = libraryOrigin;
    if (fromLibrary && !origin) libraryOrigin = { span, name: `${def.shortName}[${label}]` };
    try {
      return fillInstance(def, args, structs, name, label);
    } finally {
      libraryOrigin = savedOrigin;
    }
  }
  return tyStruct(name);
}

function fillInstance(def, args, structs, name, label) {
  {
    const scope = new Map(def.baseAliases);
    def.typeParams.forEach((p, i) => scope.set(p, args[i]));
    const inst = {
      name,
      fields: [],
      span: def.span,
      pub: def.pub,
      moduleName: def.moduleName,
      shortName: `${def.shortName}[${label}]`,
      template: def,
      typeArgs: args,
      typeScope: scope,
    };
    // Registered before its fields, so a field can name the struct itself.
    structs.set(name, inst);
    if (def.name === "$std.Option" && canBeNullRep(args[0], structs)) nullReps.set(name, args[0]);
    if (def.ast.variants) {
      // Option[i32]: a tag, then each variant's values, as for any enum with values.
      inst.unitEnum = false;
      inst.fields = [{ name: "$tag", type: tyI32() }];
      inst.enum = {
        variants: def.ast.variants.map((v, tag) => ({
          name: v.name,
          tag,
          fields: v.fields.map((f) => ({ name: f.name, type: resolveAstType(f.type, structs, scope), ast: f, slot: -1 })),
        })),
      };
      layoutEnum(inst);
      return tyStruct(name);
    }
    inst.fields = def.ast.fields.map((f) => {
      const type = resolveAstType(f.type, structs, scope);
      return { name: f.name, type, default: f.default ? cloneTree(f.default) : null };
    });
  }
  return tyStruct(name);
}

export function isNumeric(t) {
  const u = unwrapNullable(t);
  return u && (isInt(u) || isFloat(u));
}

/** True for f32 and f64. */
export function isFloat(t) {
  return t?.kind === "f32" || t?.kind === "f64";
}

const INT_KINDS = { i32: "i32", i64: "i64", u32: "i32", u64: "i64" };

/**
 * The type a store reads its value as. store_u8(p, n) takes an i32 as well
 * as a u32, so the value is read as the signed type, as most arithmetic is;
 * a u32 operand still makes it a u32. Only a lone literal is read as the
 * unsigned type, so store_u32(p, 4000000000) fits.
 */
export function storeValueType(arg, t) {
  const signed = t?.kind === "u32" ? tyI32() : t?.kind === "u64" ? tyI64() : null;
  if (!signed) return t;
  return arg?.kind === "IntLit" ? t : signed;
}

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
  if (kind === "enum" || kind === "bool") return "i32";
  return INT_KINDS[kind] ?? kind;
}

export function isRefType(t) {
  const u = unwrapNullable(t);
  return (
    u &&
    (u.kind === "struct" || u.kind === "array" || u.kind === "string" || u.kind === "Extern" || u.kind === "func")
  );
}

export function refNeedsInit(t) {
  if (!t) return false;
  if (nullRepInner(t)) return false;
  if (t.kind === "struct" || t.kind === "array" || t.kind === "func" || t.kind === "tuple") return true;
  return false;
}
