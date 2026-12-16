/**
 * Evaluates a const or global initializer at compile time: literals, other
 * consts, arithmetic, bit operations, comparisons, `and`/`or`/`not`, string
 * `+`, and the number conversions such as f64(N). The result is a literal
 * node, so every later pass sees a const exactly as if its value had been
 * written out.
 */
import { typeError as err, typeName, typeEquals, tyI32, tyI64, tyU32, tyU64, tyF32, tyF64, tyBool, tyString, isInt, isUnsigned, isWide } from "./types.js";

// Looked up by names from the program, so nothing such as toString is inherited.
const INT_TYPES = { __proto__: null, i32: tyI32, i64: tyI64, u32: tyU32, u64: tyU64 };
const FLOAT_TYPES = { __proto__: null, f32: tyF32, f64: tyF64 };
const isFloatType = (t) => t?.kind === "f32" || t?.kind === "f64";
/** A float value rounded to the precision of t. */
const roundTo = (t, v) => (t.kind === "f32" ? Math.fround(v) : v);

function wrap(value, t) {
  const bits = isWide(t) ? 64 : 32;
  return isUnsigned(t) ? BigInt.asUintN(bits, value) : BigInt.asIntN(bits, value);
}

/**
 * The value of `expr`, as { type, value, literal }: value is a BigInt for an
 * integer type, a number for f64, a boolean, or a string. `literal` marks a
 * bare integer literal, which takes its type from the other side of an
 * operator, as in `W * 2` with an i64 W. `lookup(expr)` gives the folded
 * { type, value } of a const that expr names, or null.
 */
function evaluate(expr, want, lookup, tuples = false) {
  switch (expr.kind) {
    case "TupleLit": {
      // const ORIGIN = (0, 0): a tuple of consts, for a const only.
      if (!tuples) break;
      const parts = expr.elements.map((e, i) => evaluate(e, want?.kind === "tuple" ? want.elements[i] : null, lookup, true));
      return { type: { kind: "tuple", elements: parts.map((p) => p.type) }, value: parts };
    }
    case "IntLit": {
      const t = isInt(want) ? want : tyI32();
      return { type: t, value: wrap(BigInt(expr.raw ?? expr.value), t), literal: true };
    }
    case "FloatLit":
      // A float literal is an f32 when one is wanted, and an f64 otherwise.
      if (want?.kind === "f32") return { type: tyF32(), value: Math.fround(expr.value), literal: true };
      return { type: tyF64(), value: expr.value, literal: true };
    case "BoolLit":
      return { type: tyBool(), value: expr.value };
    case "StringLit":
      if (expr.parts.some((p) => p.kind === "expr")) err("a const string cannot interpolate", expr.span);
      return { type: tyString(), value: expr.parts.map((p) => p.value).join("") };
    case "Ident":
    case "Member":
    case "GlobalRef": {
      const hit = lookup(expr);
      if (!hit) err("a const can only use literals and other consts", expr.span);
      if (hit.type.kind === "tuple" && !tuples) err("a const can only use literals and other consts", expr.span);
      return { type: hit.type, value: hit.value };
    }
    case "Unary":
      return unary(expr, want, lookup);
    case "Binary":
      return binary(expr, want, lookup);
    case "Call":
      return conversion(expr, lookup);
    case "NullLit":
      err("const null needs an explicit type", expr.span);
      break;
  }
  err(`a const can only use literals, other consts, operators, and number conversions${tuples ? ", or be a tuple of these" : ""}`, expr.span);
}

function unary(expr, want, lookup) {
  const a = evaluate(expr.expr, want, lookup);
  if (expr.op === "not") {
    if (a.type.kind !== "bool") err(`not expects a bool, got ${typeName(a.type)}`, expr.span);
    return { type: a.type, value: !a.value };
  }
  if (expr.op === "-" && isFloatType(a.type)) return { type: a.type, value: -a.value, literal: a.literal };
  if (!isInt(a.type)) err(`${expr.op} expects a number`, expr.span);
  return { type: a.type, value: wrap(expr.op === "-" ? -a.value : ~a.value, a.type), literal: a.literal };
}

function binary(expr, want, lookup) {
  const op = expr.op;
  if (op === "and" || op === "or") {
    const a = evaluate(expr.left, want, lookup);
    const b = evaluate(expr.right, want, lookup);
    if (a.type.kind !== "bool" || b.type.kind !== "bool") err(`${op} expects bools`, expr.span);
    return { type: a.type, value: op === "and" ? a.value && b.value : a.value || b.value };
  }
  if (op === "**") return power(expr, want, lookup);
  const compare = ["==", "!=", "<", "<=", ">", ">="].includes(op);
  // Integer literals take the type of the other side.
  let a = evaluate(expr.left, compare ? null : want, lookup);
  let b = evaluate(expr.right, compare ? null : want, lookup);
  const adopts = (t) => isInt(t) || t.kind === "f32";
  if (a.literal && !b.literal && adopts(b.type)) a = evaluate(expr.left, b.type, lookup);
  else if (b.literal && !a.literal && adopts(a.type)) b = evaluate(expr.right, a.type, lookup);
  const shift = op === "<<" || op === ">>" || op === ">>>";
  if (!shift && !typeEquals(a.type, b.type)) {
    err(`${op} needs both sides of one type, not ${typeName(a.type)} and ${typeName(b.type)}`, expr.span);
  }
  const t = a.type;
  const literal = a.literal && b.literal;
  if (compare) {
    if (t.kind === "bool" && op !== "==" && op !== "!=") err(`${op} does not compare bools`, expr.span);
    const x = a.value;
    const y = b.value;
    const value = op === "==" ? x === y : op === "!=" ? x !== y : op === "<" ? x < y : op === "<=" ? x <= y : op === ">" ? x > y : x >= y;
    return { type: tyBool(), value };
  }
  if (t.kind === "string") {
    if (op !== "+") err(`${op} does not work on strings`, expr.span);
    return { type: t, value: a.value + b.value };
  }
  if (isFloatType(t)) {
    const x = a.value;
    const y = b.value;
    const exact = op === "+" ? x + y : op === "-" ? x - y : op === "*" ? x * y : op === "/" ? x / y : op === "%" ? x % y : null;
    if (exact === null) err(`${op} does not work on ${t.kind}`, expr.span);
    const value = roundTo(t, exact);
    if (!Number.isFinite(value)) err("this const is not a finite number", expr.span);
    return { type: t, value, literal };
  }
  if (!isInt(t)) err(`${op} expects numbers`, expr.span);
  if (shift && !isInt(b.type)) err(`${op} expects an integer shift`, expr.span);
  const x = a.value;
  const y = b.value;
  const bits = BigInt(isWide(t) ? 64 : 32);
  let value;
  switch (op) {
    case "+": value = x + y; break;
    case "-": value = x - y; break;
    case "*": value = x * y; break;
    case "/":
    case "%":
      if (y === 0n) err("division by zero in a const", expr.span);
      if (!isUnsigned(t) && y === -1n && x === -(1n << (bits - 1n)) && op === "/") err("this division overflows", expr.span);
      value = op === "/" ? x / y : x % y; // BigInt rounds toward zero, as Wasm does
      break;
    case "&": value = x & y; break;
    case "|": value = x | y; break;
    case "^": value = x ^ y; break;
    case "<<": value = x << (BigInt.asUintN(64, y) % bits); break;
    case ">>": value = x >> (BigInt.asUintN(64, y) % bits); break; // unsigned values are already zero-extended
    case ">>>": value = BigInt.asUintN(Number(bits), x) >> (BigInt.asUintN(64, y) % bits); break;
    default: err(`${op} does not work in a const`, expr.span);
  }
  return { type: t, value: wrap(value, t), literal };
}

/** a ** n: an integer power is an i32 and wraps as * does; a float's is a float. */
function power(expr, want, lookup) {
  const a = evaluate(expr.left, want, lookup);
  const t = a.type;
  if (isFloatType(t)) {
    const b = evaluate(expr.right, t, lookup);
    if (!typeEquals(b.type, t)) err(`the power after ** on ${t.kind} is ${t.kind} too, not ${typeName(b.type)}`, expr.span);
    const value = roundTo(t, Math.pow(a.value, b.value));
    if (!Number.isFinite(value)) err("this const is not a finite number", expr.span);
    return { type: t, value, literal: a.literal && b.literal };
  }
  if (!isInt(t)) err("** expects numbers", expr.span);
  const b = evaluate(expr.right, { kind: "i32" }, lookup);
  if (b.type.kind !== "i32") err(`the power after ** is an i32, not ${typeName(b.type)}`, expr.span);
  if (b.value < 0n) err(`pow exponent ${b.value} is negative`, expr.span);
  let result = 1n;
  let base = a.value;
  for (let e = b.value; e > 0n; e >>= 1n) {
    if (e & 1n) result = wrap(result * base, t);
    base = wrap(base * base, t);
  }
  return { type: t, value: result, literal: a.literal };
}

function conversion(expr, lookup) {
  const name = expr.callee.kind === "Ident" ? expr.callee.name : null;
  if (!(name in INT_TYPES) && !(name in FLOAT_TYPES)) err("a const can only call the number conversions, such as f64(N)", expr.span);
  if (expr.args.length !== 1) err(`${name}(...) takes one value`, expr.span);
  const a = evaluate(expr.args[0], null, lookup);
  if (name in FLOAT_TYPES) {
    if (!isInt(a.type) && !isFloatType(a.type)) err(`${name} cannot convert ${typeName(a.type)}`, expr.span);
    const t = FLOAT_TYPES[name]();
    return { type: t, value: roundTo(t, Number(a.value)) };
  }
  const t = INT_TYPES[name]();
  if (isFloatType(a.type)) {
    // As at run time: truncate toward zero, saturate at the ends, NaN is 0.
    const bits = BigInt(isWide(t) ? 64 : 32);
    const lo = isUnsigned(t) ? 0n : -(1n << (bits - 1n));
    const hi = (isUnsigned(t) ? 1n << bits : 1n << (bits - 1n)) - 1n;
    if (Number.isNaN(a.value)) return { type: t, value: 0n };
    const v = Math.trunc(a.value);
    const value = v <= Number(lo) ? lo : v >= Number(hi) ? hi : BigInt(v);
    return { type: t, value };
  }
  if (!isInt(a.type)) err(`${name} cannot convert ${typeName(a.type)}`, expr.span);
  return { type: t, value: wrap(a.value, t) };
}

/** The literal node that writes `value` of type t. */
function literalNode(type, value, span) {
  if (Array.isArray(value)) return { kind: "TupleLit", elements: value.map((p) => literalNode(p.type, p.value, span)), span };
  if (typeof value === "bigint") {
    const lit = (v) => ({ kind: "IntLit", value: Number(v), raw: v.toString(), span });
    return value < 0n ? { kind: "Unary", op: "-", expr: lit(-value), span } : lit(value);
  }
  if (typeof value === "number") {
    const lit = (v) => ({ kind: "FloatLit", value: v, span });
    return value < 0 || Object.is(value, -0) ? { kind: "Unary", op: "-", expr: lit(-value), span } : lit(value);
  }
  if (typeof value === "boolean") return { kind: "BoolLit", value, span };
  return { kind: "StringLit", parts: [{ kind: "text", value }], span };
}

/**
 * Folds `expr` for a const or global of type `annotated` (or null), giving
 * { type, value, node }. A plain literal comes back as itself.
 */
export function foldConstant(expr, annotated, lookup, tuples = false) {
  const r = evaluate(expr, annotated, lookup, tuples);
  return { type: r.type, value: r.value, node: literalNode(r.type, r.value, expr.span) };
}
