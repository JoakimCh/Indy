/** Wasm for linear memory: views, slices, loads and stores, SIMD, and the arithmetic idioms that address them. */
import { typeError as err, tyI32, tyI64, memViewStride, memViewElementType, isInt, isUnsigned, isWide, wasmKind, asNullable, storeValueType } from "./types.js";
import { typeOfExpr } from "./check-expressions.js";
import { lookupName, moduleRecord } from "./resolve-names.js";
import { integerLiteral } from "./analyze.js";
import { emitExpression } from "./emit-expr.js";
import { emitStrOfTop } from "./emit-text.js";
import { NAMED_ACCESS } from "./memories.js";
import { stdCall } from "./emit-stmt.js";
import { I } from "./ins.js";

/** A view or slice of a named memory: its accesses name that memory, which lower turns into its index. */
/** The named memory a view or slice type is on, or null for the main one. */
export function memoryName(type) {
  return type?.memory ? type.memory : null;
}

export function emitSliceLength(body) {
  body.push(I.i64(32n), I.op("i64.shr_s"), I.op("i32.wrap_i64"));
}

/** xs[a..b] on an array: a new array with a copy of those values. */
export function emitArraySlice(expr, type, env, ctx, tools, state) {
  const { addLocal, body, locals } = state;
  const typeIdx = tools.ensureArrayHeap(type.element);
  const src = addLocal(`$arrSlice${locals.length}`, asNullable(type));
  const start = addLocal(`$arrStart${locals.length}`, tyI32());
  const end = addLocal(`$arrEnd${locals.length}`, tyI32());
  emitExpression(expr.object, env, ctx, tools, state, type);
  body.push(I.set(src));
  emitExpression(expr.start, env, ctx, tools, state, tyI32());
  body.push(I.set(start));
  if (expr.end) emitExpression(expr.end, env, ctx, tools, state, tyI32());
  else body.push(I.get(src), I.op("array.len"));
  body.push(I.set(end));
  // 0 <= start <= end <= len, or stop with a message.
  body.push(I.get(start), I.get(end), I.op("i32.gt_u"));
  body.push(I.get(end), I.get(src), I.op("array.len"), I.op("i32.gt_u"), I.op("i32.or"));
  body.push(I.if(null));
  const text = (value) => body.push(I.str(tools.intern(value)));
  const concat = () => body.push(I.callImport("wasm:js-string.concat"));
  const num = (index) => {
    body.push(I.get(index));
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
  body.push(I.get(src), I.op("array.len"));
  emitStrOfTop(tyI32(), ctx, tools, state);
  concat();
  body.push(I.callImport("env.__indy_panic"), I.op("unreachable"), I.end());
  // An empty slice needs no value to fill with; any other starts as copies of the first.
  body.push(I.get(start), I.get(end), I.op("i32.eq"));
  body.push(I.if(type));
  body.push(I.arrayNewFixed(typeIdx, 0));
  body.push(I.else());
  const dst = addLocal(`$arrDst${locals.length}`, asNullable(type));
  body.push(I.get(src), I.get(start), I.typed("array.get", typeIdx));
  body.push(I.get(end), I.get(start), I.op("i32.sub"), I.typed("array.new", typeIdx), I.tee(dst));
  body.push(I.i32(0), I.get(src), I.get(start));
  body.push(I.get(end), I.get(start), I.op("i32.sub"), I.arrayCopy(typeIdx, typeIdx));
  body.push(I.get(dst), I.op("ref.as_non_null"), I.end());
}

export function emitSliceRange(expr, type, env, ctx, tools, state) {
  const { addLocal, body, locals } = state;
  const slice = addLocal(`$rangeSlice${locals.length}`, type);
  const start = addLocal(`$rangeStart${locals.length}`, tyI32());
  const end = addLocal(`$rangeEnd${locals.length}`, tyI32());
  for (const [value, index] of [[expr.object, slice], [expr.start, start], [expr.end, end]]) {
    emitExpression(value, env, ctx, tools, state);
    body.push(I.set(index));
  }
  body.push(I.get(start), I.get(end), I.op("i32.gt_u"));
  body.push(I.get(end), I.get(slice));
  emitSliceLength(body);
  body.push(I.op("i32.gt_u"), I.op("i32.or"), I.if());
  body.push(I.get(start), I.get(end), I.get(slice));
  emitSliceLength(body);
  body.push(stdCall("__slice_range_failed"), I.op("unreachable"), I.end());

  // An empty range has no address, including at the end of a 4 GiB memory.
  body.push(I.get(start), I.get(end), I.op("i32.eq"));
  body.push(I.if("i64"), I.i64(0n), I.else());
  body.push(I.get(end), I.get(start), I.op("i32.sub"));
  body.push(I.op("i64.extend_i32_u"), I.i64(32n), I.op("i64.shl"));
  body.push(I.get(slice), I.op("i32.wrap_i64"), I.get(start));
  body.push(I.i32(memViewStride(type)), I.op("i32.mul"), I.op("i32.add"));
  body.push(I.op("i64.extend_i32_u"), I.op("i64.or"), I.end());
}

export function nonNegativeLiteral(expr) {
  if (expr?.kind !== "IntLit") return null;
  const value = integerLiteral(expr, tyI32());
  return value >= 0 ? value : null;
}

export function provenSliceAccess(slice, index, state, width) {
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
export function constValue(expr, env, ctx, state) {
  switch (expr?.kind) {
    case "IntLit":
      // A literal past 32 bits belongs to an i64 or u64: no i32 value.
      return BigInt(expr.raw ?? expr.value) < 2n ** 32n ? integerLiteral(expr, tyI32()) : null;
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
 * - `(x & y) ^ (x & z)` becomes `x & (y ^ z)`, and the same with `|`;
 *   `(x | y) & (x | z)` becomes `x | (y & z)`.
 */
export function emitIdiom(expr, t, env, ctx, tools, state) {
  const shared = sharedOperand(expr, env, ctx);
  if (shared) {
    const kind = wasmKind(t);
    for (const e of [shared.x, shared.y, shared.z]) emitExpression(e, env, ctx, tools, state, t);
    state.body.push(I.op(`${kind}.${BIT_OPS[expr.op]}`), I.op(`${kind}.${BIT_OPS[shared.op]}`));
    return true;
  }
  const rotate = rotateIdiom(expr, t, env, ctx, tools, state);
  if (rotate) {
    emitExpression(rotate.value, env, ctx, tools, state, t);
    if (rotate.amount === null) {
      state.body.push(I.num(`${wasmKind(t)}.const`, isWide(t) ? BigInt(rotate.constant) : rotate.constant));
    } else {
      emitExpression(rotate.amount, env, ctx, tools, state, t);
    }
    state.body.push(I.op(`${wasmKind(t)}.${rotate.op}`));
    return true;
  }
  if ((expr.op === "/" || expr.op === "%") && !isUnsigned(t)) {
    const d = intConstant(expr.right, t, env, ctx, state);
    if (d === null || d <= 0 || !nonNegative(expr.left, env, ctx, tools, state)) return false;
    emitExpression(expr.left, env, ctx, tools, state, t);
    const kind = wasmKind(t);
    const literal = (v) => I.num(`${kind}.const`, isWide(t) ? BigInt(v) : v);
    if (Number.isInteger(Math.log2(d))) {
      if (expr.op === "/") state.body.push(literal(Math.log2(d)), I.op(`${kind}.shr_u`));
      else state.body.push(literal(d - 1), I.op(`${kind}.and`));
    } else {
      state.body.push(literal(d), I.op(`${kind}.${expr.op === "/" ? "div_u" : "rem_u"}`));
    }
    return true;
  }
  return false;
}

const BIT_OPS = { "&": "and", "|": "or", "^": "xor" };
// The operator each one distributes over: x & (y ^ z) = (x & y) ^ (x & z).
const DISTRIBUTES = { "^": "&", "|": "&", "&": "|" };

/**
 * For `(x & y) ^ (x & z)` and the like, the operand both sides share and
 * the other two, so x is read once: { x, y, z, op }, where op joins x to
 * the rest. x must be pure, since one read of it goes. y and z keep their
 * order, so a panic in y still comes before one in z.
 */
function sharedOperand(expr, env, ctx) {
  const inner = DISTRIBUTES[expr.op];
  const { left, right } = expr;
  if (!inner || left.kind !== "Binary" || left.op !== inner || right.kind !== "Binary" || right.op !== inner) return null;
  for (const [x, y] of [[left.left, left.right], [left.right, left.left]]) {
    for (const [x2, z] of [[right.left, right.right], [right.right, right.left]]) {
      if (sameExpr(x, x2) && isPure(x, env, ctx)) return { x, y, z, op: inner };
    }
  }
  return null;
}

/**
 * An index `(x >> k) & m` scaled by 2^s, where s <= k: emits
 * `(x >>> (k - s)) & (m << s)`, which saves the shift that scales it, and
 * returns true. Returns false, emitting nothing, for any other index.
 */
export function emitScaledField(index, s, env, ctx, tools, state) {
  if (!s || !Number.isInteger(s) || index?.kind !== "Binary" || index.op !== "&") return false;
  let [field, mask] = [index.left, index.right];
  let m = intConstant(mask, tyI32(), env, ctx, state);
  if (m === null) {
    [field, mask] = [mask, field];
    m = intConstant(mask, tyI32(), env, ctx, state);
  }
  if (m === null || m < 0 || field.kind !== "Binary" || (field.op !== ">>" && field.op !== ">>>")) return false;
  const k = intConstant(field.right, tyI32(), env, ctx, state);
  if (k === null || k < s || k > 31) return false;
  const t = typeOfExpr(field.left, env, ctx, tools);
  if (t.kind !== "i32" && t.kind !== "u32") return false;
  // Bits the shift leaves. An arithmetic shift copies the sign into the
  // rest, so the mask must not reach them.
  const live = 2 ** (32 - k) - 1;
  if (field.op === ">>" && t.kind === "i32" && m > live) return false;
  emitExpression(field.left, env, ctx, tools, state, t);
  if (k > s) state.body.push(I.i32(k - s), I.op("i32.shr_u"));
  state.body.push(I.i32(((m & live) * 2 ** s) | 0), I.op("i32.and"));
  return true;
}

/** A small integer constant (below 2^31), or null. */
export function intConstant(expr, t, env, ctx, state) {
  if (expr.kind === "IntLit") {
    const v = BigInt(expr.raw ?? expr.value);
    return v < 2n ** 31n ? Number(v) : null;
  }
  return isWide(t) ? null : constValue(expr, env, ctx, state);
}

/** Reading expr twice gives the same value and has no other effect. */
export function isPure(expr, env, ctx) {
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
      return !!(fn && (fn.intOp || fn.convert)) && expr.args.every((a) => isPure(a, env, ctx));
    }
    default:
      return false;
  }
}

/** Structural equality of two expressions, ignoring source positions. */
export function sameExpr(a, b) {
  const key = (node) => JSON.stringify(node, (k, v) => (k === "span" ? undefined : v));
  return key(a) === key(b);
}

/**
 * `x << a` combined with a logical `x >> b`, where a + b is the width:
 * the bits do not overlap, so this is a rotate. With constant amounts the
 * combining operator can be |, ^, or +. With a variable amount it must be |,
 * because for a shift of 0 both halves are x.
 */
export function rotateIdiom(expr, t, env, ctx, tools, state) {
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
export function nonNegative(expr, env, ctx, tools, state) {
  const self = (e) => nonNegative(e, env, ctx, tools, state);
  // constValue folds as i32, which says nothing about an i64: there,
  // (-1) * 65536 * 65536 folds to 0. An i64 takes only literals.
  const wide = expr?.kind === "Binary" && isWide(typeOfExpr(expr, env, ctx, tools));
  const constant = (e) => {
    if (!wide) return constValue(e, env, ctx, state);
    return e.kind === "IntLit" && BigInt(e.raw ?? e.value) < 2n ** 31n ? Number(e.raw ?? e.value) : null;
  };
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
          const k = constant(expr.right);
          return (k !== null && (k & (wide ? 63 : 31)) > 0) || self(expr.left);
        }
        case "%": return self(expr.left);
        case "/": {
          const d = constant(expr.right);
          return d !== null && d > 0 && self(expr.left);
        }
        default: {
          const v = wide ? null : constValue(expr, env, ctx, state);
          return v !== null && v >= 0;
        }
      }
    case "Call": {
      if (expr.callee.kind !== "Ident") return false;
      const fn = lookupName(expr.callee.name, env, ctx)?.fn;
      if (fn?.intOp && ["clz", "ctz", "popcnt"].includes(fn.intOp.op)) return true;
      // i64(x) of a u32, or of an i32 or i64 that is never negative. Not
      // i32(x) of an i64: keeping the low 32 bits of 2^31 gives -2^31.
      if (fn?.convert && expr.args.length === 1 && (fn.convert.kind === "i64" || fn.convert.kind === "i32")) {
        const from = typeOfExpr(expr.args[0], env, ctx, tools).kind;
        if (fn.convert.kind === "i64" && from === "u32") return true;
        if (from === "i32" || (from === "i64" && fn.convert.kind === "i64")) return self(expr.args[0]);
      }
      return false;
    }
    default:
      return false;
  }
}

/**
 * K[i] for a const table K and an index known only at run time: a load from
 * the memory const tables live in. An index the code around it does not
 * prove in range picks an address past that memory instead, so it traps
 * as an array read would.
 */
export function emitTableRead(expr, c, env, ctx, tools, state) {
  const { body } = state;
  const { offset, shift, load, memory } = tools.tableAddress(c);
  const length = c.table.values.length;
  const range = indexRange(expr.index, env, ctx, state);
  const proven = range && range.min >= 0 && range.max < length;
  if (proven && emitScaledField(expr.index, shift, env, ctx, tools, state)) {
    body.push(I.mem(load, offset, shift, memory));
    return;
  }
  emitExpression(expr.index, env, ctx, tools, state, tyI32());
  const scaled = shift ? [I.i32(shift), I.op("i32.shl")] : [];
  if (proven) {
    body.push(...scaled);
  } else {
    const at = state.addLocal(`$at${state.locals.length}`, tyI32(), true);
    body.push(I.tee(at), ...scaled, I.i32(-1));
    body.push(I.get(at), I.i32(length), I.op("i32.lt_u"), I.select());
  }
  body.push(I.mem(load, offset, shift, memory));
}

/**
 * The smallest and largest values an i32 index can have, or null if not
 * known: constants, counters of `for` ranges with constant bounds that the
 * body does not change, and sums, differences, masks and shifts of those.
 */
export function indexRange(expr, env, ctx, state) {
  const k = constValue(expr, env, ctx, state);
  if (k !== null) return { min: k, max: k };
  const self = (e) => indexRange(e, env, ctx, state);
  if (expr?.kind === "Ident") {
    const idx = state.localIndex?.get(expr.name);
    if (idx === undefined || lookupName(expr.name, env, ctx)?.kind !== "local") return null;
    return state.fnState?.rangeLocals?.get(idx) ?? null;
  }
  if (expr?.kind !== "Binary") return null;
  const a = self(expr.left);
  const b = self(expr.right);
  const fits = (r) => (r.min >= -(2 ** 31) && r.max < 2 ** 31 ? r : null);
  switch (expr.op) {
    case "+": return a && b ? fits({ min: a.min + b.min, max: a.max + b.max }) : null;
    case "-": return a && b ? fits({ min: a.min - b.max, max: a.max - b.min }) : null;
    case "*": return a && b && a.min >= 0 && b.min >= 0 ? fits({ min: a.min * b.min, max: a.max * b.max }) : null;
    case "&": {
      // A mask that is not negative bounds the result, whatever the other side.
      const masks = [a, b].filter((r) => r && r.min >= 0);
      return masks.length ? { min: 0, max: Math.min(...masks.map((r) => r.max)) } : null;
    }
    case ">>":
    case ">>>":
      return a && b && a.min >= 0 && b.min === b.max && b.min >= 0 && b.min < 32 ? { min: a.min >> b.min, max: a.max >> b.min } : null;
    case "%":
      return a && b && a.min >= 0 && b.min === b.max && b.min > 0 ? { min: 0, max: Math.min(a.max, b.min - 1) } : null;
    default:
      return null;
  }
}

/** The table of a top-level const array named by expr, or null. */
export function constTableOf(expr, env, ctx) {
  return constOf(expr, env, ctx)?.table ?? null;
}

/** The top-level const named by expr, or null. */
export function constOf(expr, env, ctx) {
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
  return c;
}

/**
 * Split an i32 address into a part computed at run time (null if none) and a
 * constant offset of at most 2^32 - 1, which goes into the load or store.
 * Only nonnegative constants move, the way Clang folds pointer offsets: an
 * address whose arithmetic wraps past 4 GiB traps instead of wrapping.
 */
export function splitAddress(expr, env, ctx, state) {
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

export const MAX_OFFSET = 0xffffffff;

/** Emit an address and return the constant offset for the memory instruction. */
export function emitAddress(expr, env, ctx, tools, state) {
  if (tools.optimize) {
    const { dyn, off } = splitAddress(expr, env, ctx, state);
    if (off <= MAX_OFFSET) {
      if (dyn) emitExpression(dyn, env, ctx, tools, state, tyI32());
      else state.body.push(I.i32(0));
      return off;
    }
  }
  emitExpression(expr, env, ctx, tools, state);
  return 0;
}

export function emitMemViewAddr(viewT, viewExpr, indexExpr, env, ctx, tools, state, width = 1) {
  const { body } = state;
  if (viewT.kind === "memview" && tools.optimize) {
    const elementSize = memViewStride(viewT);
    const base = splitAddress(viewExpr, env, ctx, state);
    const index = splitAddress(indexExpr, env, ctx, state);
    const off = base.off + index.off * elementSize;
    if (off <= MAX_OFFSET) {
      if (base.dyn) emitExpression(base.dyn, env, ctx, tools, state);
      if (index.dyn) {
        if (!emitScaledField(index.dyn, Math.log2(elementSize), env, ctx, tools, state)) {
          emitExpression(index.dyn, env, ctx, tools, state, tyI32());
          body.push(I.i32(elementSize), I.op("i32.mul"));
        }
        if (base.dyn) body.push(I.op("i32.add"));
      }
      if (!base.dyn && !index.dyn) body.push(I.i32(0));
      return off;
    }
  }
  const access = viewT.kind === "memslice" ? provenSliceAccess(viewExpr, indexExpr, state, width) : null;
  const elementSize = memViewStride(viewT);
  emitExpression(viewExpr, env, ctx, tools, state);
  if (access) {
    body.push(I.op("i32.wrap_i64"));
    emitExpression(access.counter, env, ctx, tools, state);
  } else if (viewT.kind === "memslice") {
    const slice = state.addLocal(`$slice${state.locals.length}`, viewT);
    const index = state.addLocal(`$sliceIndex${state.locals.length}`, tyI32());
    body.push(I.tee(slice), I.op("i32.wrap_i64"));
    emitExpression(indexExpr, env, ctx, tools, state);
    body.push(I.tee(index));
    if (width === 1) {
      body.push(I.get(slice));
      emitSliceLength(body);
      // The unsigned comparison also rejects negative indices.
      body.push(I.op("i32.ge_u"));
    } else {
      // Widen before adding the width so even i32 boundary indices cannot wrap.
      body.push(I.op("i64.extend_i32_u"), I.i64(BigInt(width)), I.op("i64.add"));
      body.push(I.get(slice), I.i64(32n), I.op("i64.shr_s"));
      body.push(I.op("i64.gt_u"));
    }
    // Outside the slice: a panic that says which index, then the trap.
    body.push(I.if(), I.get(index), I.get(slice));
    emitSliceLength(body);
    body.push(I.i32(width), stdCall("__slice_index_failed"), I.op("unreachable"), I.end());
    body.push(I.get(index));
  } else {
    emitExpression(indexExpr, env, ctx, tools, state);
  }
  body.push(I.i32(elementSize * (access?.stride ?? 1)));
  body.push(I.op("i32.mul"));
  body.push(I.op("i32.add"));
  return elementSize * (access?.offset ?? 0);
}

export function emitSimdCall(simd, args, env, ctx, tools, state) {
  const { op, params } = simd;
  if (simd.memory) {
    // The slice may be signed or unsigned; its element size sets the address.
    const slice = typeOfExpr(args[0], env, ctx, tools);
    const offset = emitMemViewAddr(slice, args[0], args[1], env, ctx, tools, state, simd.lanes);
    if (op === "v128.store") emitExpression(args[2], env, ctx, tools, state, params[2]);
    state.body.push(I.mem(op, offset, Math.log2(memViewStride(slice)), memoryName(slice)));
    return;
  }
  if (simd.lane) {
    emitExpression(args[0], env, ctx, tools, state, params[0]);
    if (params.length === 3) emitExpression(args[2], env, ctx, tools, state, params[2]);
    state.body.push(I.lane(op, args[1].value));
    return;
  }
  if (simd.shuffle) {
    emitExpression(args[0], env, ctx, tools, state, params[0]);
    emitExpression(args[1], env, ctx, tools, state, params[1]);
    state.body.push(I.shuffle(args.slice(2).map((lane) => lane.value)));
    return;
  }
  if (simd.anyVector) {
    // Only the reading changes: the bits stay where they are.
    emitExpression(args[0], env, ctx, tools, state);
    return;
  }
  args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, params[i]));
  state.body.push(I.op(op));
}

export function emitMemViewLoad(viewT, viewExpr, indexExpr, env, ctx, tools, state) {
  const offset = emitMemViewAddr(viewT, viewExpr, indexExpr, env, ctx, tools, state);
  emitViewLoad(viewT, state.body, offset);
}

export function emitViewLoadAt(viewT, addrIndex, body, offset) {
  body.push(I.get(addrIndex));
  emitViewLoad(viewT, body, offset);
}

export function emitViewLoad(viewT, body, offset) {
  const memarg = (name, align) => I.mem(name, offset, align, memoryName(viewT));
  switch (viewT.storage) {
    case "i32":
      body.push(memarg("i32.load", 2));
      break;
    case "u8":
      body.push(memarg("i32.load8_u", 0));
      break;
    case "u16":
      body.push(memarg("i32.load16_u", 1));
      break;
    case "i8":
      body.push(memarg("i32.load8_s", 0));
      break;
    case "i16":
      body.push(memarg("i32.load16_s", 1));
      break;
    case "i64":
    case "u64":
      body.push(memarg("i64.load", 3));
      break;
    case "u32":
      body.push(memarg("i32.load", 2));
      break;
    case "f32":
      body.push(memarg("f32.load", 2));
      break;
    case "f64":
      body.push(memarg("f64.load", 3));
      break;
    default:
      err(`bad memory view ${viewT.storage}`, null);
  }
}

export function emitViewStoreAt(viewT, addrIndex, valueIndex, body, offset) {
  const memarg = (name, align) => I.mem(name, offset, align, memoryName(viewT));
  body.push(I.get(addrIndex));
  body.push(I.get(valueIndex));
  switch (viewT.storage) {
    case "i32":
      body.push(memarg("i32.store", 2));
      break;
    case "i8":
    case "u8":
      body.push(memarg("i32.store8", 0));
      break;
    case "i16":
    case "u16":
      body.push(memarg("i32.store16", 1));
      break;
    case "i64":
    case "u64":
      body.push(memarg("i64.store", 3));
      break;
    case "u32":
      body.push(memarg("i32.store", 2));
      break;
    case "f32":
      body.push(memarg("f32.store", 2));
      break;
    case "f64":
      body.push(memarg("f64.store", 3));
      break;
    default:
      err(`bad memory view ${viewT.storage}`, null);
  }
}

export function emitMemViewStore(viewT, viewExpr, indexExpr, valueExpr, env, ctx, tools, state) {
  const { body } = state;
  const el = memViewElementType(viewT);
  const offset = emitMemViewAddr(viewT, viewExpr, indexExpr, env, ctx, tools, state);
  const memarg = (name, align) => I.mem(name, offset, align, memoryName(viewT));
  emitExpression(valueExpr, env, ctx, tools, state, storeValueType(valueExpr, el));
  switch (viewT.storage) {
    case "i32":
      body.push(memarg("i32.store", 2));
      break;
    case "i8":
    case "u8":
      body.push(memarg("i32.store8", 0));
      break;
    case "i16":
    case "u16":
      body.push(memarg("i32.store16", 1));
      break;
    case "i64":
    case "u64":
      body.push(memarg("i64.store", 3));
      break;
    case "u32":
      body.push(memarg("i32.store", 2));
      break;
    case "f32":
      body.push(memarg("f32.store", 2));
      break;
    case "f64":
      body.push(memarg("f64.store", 3));
      break;
    default:
      err(`bad memory view ${viewT.storage}`, viewExpr.span);
  }
}

/** Each atomic builtin's instruction and its alignment, which atomics require exactly. */
const ATOMIC_BUILTINS = {
  atomic_notify: ["memory.atomic.notify", 2],
  atomic_fence: ["atomic.fence", 0],
  atomic_wait_i32: ["memory.atomic.wait32", 2],
  atomic_wait_i64: ["memory.atomic.wait64", 3],
};
for (const [w, align] of [["i32", 2], ["i64", 3]]) {
  ATOMIC_BUILTINS[`atomic_load_${w}`] = [`${w}.atomic.load`, align];
  ATOMIC_BUILTINS[`atomic_store_${w}`] = [`${w}.atomic.store`, align];
  for (const [name, op] of [["add", "add"], ["sub", "sub"], ["and", "and"], ["or", "or"], ["xor", "xor"], ["swap", "xchg"], ["cas", "cmpxchg"]]) {
    ATOMIC_BUILTINS[`atomic_${name}_${w}`] = [`${w}.atomic.rmw.${op}`, align];
  }
}

/** scratch.load_i32(p) and the other methods of a named memory. */
function emitNamedMemory(fn, expr, env, ctx, tools, state) {
  const { body } = state;
  const { index: mem, wide } = fn.named;
  const valueHint = (t) => (isInt(t) || t.kind === "f32" ? t : null);
  if (fn.method.startsWith("view_")) {
    // A view is its byte base; the type says which memory it reads.
    emitExpression(expr.args[0], env, ctx, tools, state, tyI32());
    return;
  }
  if (Object.hasOwn(ATOMIC_BUILTINS, fn.method)) {
    const [op, align] = ATOMIC_BUILTINS[fn.method];
    let offset = 0;
    if (wide) emitExpression(expr.args[0], env, ctx, tools, state, tyI64());
    else offset = emitAddress(expr.args[0], env, ctx, tools, state);
    expr.args.slice(1).forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, valueHint(fn.params[i + 1].type)));
    body.push(I.mem(op, offset, align, mem));
    return;
  }
  const access = /^(load|store)_(\w+)$/.exec(fn.method);
  if (access) {
    const [load, store, align] = NAMED_ACCESS[access[2]];
    // A 64-bit address goes as it is; a 32-bit one can fold a constant into the offset.
    let offset = 0;
    if (wide) emitExpression(expr.args[0], env, ctx, tools, state, tyI64());
    else offset = emitAddress(expr.args[0], env, ctx, tools, state);
    if (access[1] === "store") emitExpression(expr.args[1], env, ctx, tools, state, valueHint(storeValueType(expr.args[1], fn.params[1].type)));
    body.push(I.mem(access[1] === "load" ? load : store, offset, align, mem));
    return;
  }
  expr.args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, valueHint(fn.params[i].type)));
  const main = 0;
  const op = {
    size: I.memory("memory.size", mem),
    grow: I.memory("memory.grow", mem),
    fill: I.memory("memory.fill", mem),
    copy: I.memoryCopy(mem, mem),
    copy_in: I.memoryCopy(mem, main),
    copy_out: I.memoryCopy(main, mem),
  }[fn.method];
  body.push(op);
}

export function emitMemoryBuiltin(name, expr, env, ctx, tools, state, fn = null) {
  const { body } = state;
  if (fn?.named) {
    emitNamedMemory(fn, expr, env, ctx, tools, state);
    return;
  }
  const ops = {
    load_i32: ["i32.load", 2],
    load_u8: ["i32.load8_u", 0],
    load_u16: ["i32.load16_u", 1],
    load_i8: ["i32.load8_s", 0],
    load_i16: ["i32.load16_s", 1],
    load_i64: ["i64.load", 3],
    load_u32: ["i32.load", 2],
    load_u64: ["i64.load", 3],
    load_f32: ["f32.load", 2],
    load_f64: ["f64.load", 3],
    store_i32: ["i32.store", 2],
    store_u8: ["i32.store8", 0],
    store_u16: ["i32.store16", 1],
    store_i8: ["i32.store8", 0],
    store_i16: ["i32.store16", 1],
    store_i64: ["i64.store", 3],
    store_u32: ["i32.store", 2],
    store_u64: ["i64.store", 3],
    store_f32: ["f32.store", 2],
    store_f64: ["f64.store", 3],
  };
  // A memory64 main memory takes its address as an i64, without folding.
  const wide = !!ctx.memory?.wide;
  const address = (arg) => {
    if (!wide) return emitAddress(arg, env, ctx, tools, state);
    emitExpression(arg, env, ctx, tools, state, tyI64());
    return 0;
  };
  if (Object.hasOwn(ATOMIC_BUILTINS, name)) {
    const [op, align] = ATOMIC_BUILTINS[name];
    const params = ctx.funcs.get(name).params;
    const offset = params.length ? address(expr.args[0]) : 0;
    expr.args.slice(1).forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, params[i + 1].type));
    body.push(op === "atomic.fence" ? I.op(op) : I.mem(op, offset, align));
    return;
  }
  if (Object.hasOwn(ops, name)) {
    const [op, align] = ops[name];
    const offset = address(expr.args[0]);
    if (name.startsWith("store_")) {
      const valueType = storeValueType(expr.args[1], ctx.funcs.get(name).params[1].type);
      emitExpression(expr.args[1], env, ctx, tools, state, isInt(valueType) || valueType.kind === "f32" ? valueType : null);
    }
    body.push(I.mem(op, offset, align));
    return;
  }
  switch (name) {
    case "view_i32":
    case "view_u8":
    case "view_u16":
    case "view_i8":
    case "view_i16":
    case "view_i64":
    case "view_u32":
    case "view_u64":
    case "view_f32":
    case "view_f64":
      // Views are typed i32 byte bases.
      emitExpression(expr.args[0], env, ctx, tools, state);
      break;
    case "memory_size":
      body.push(I.memory("memory.size"));
      break;
    case "memory_grow":
    case "memory_fill":
    case "memory_copy": {
      const params = ctx.funcs.get(name).params;
      expr.args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, wide ? params[i].type : undefined));
      body.push(I.op(name.replace("_", ".")));
      break;
    }
    default:
      err(`unknown memory builtin ${name}`, expr.span);
  }
}
