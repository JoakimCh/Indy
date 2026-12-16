/** Wasm that turns values into text: print, str, interpolation, and its formats. */
import { typeError as err, typeName, tyI32, tyI64, tyU64, tyString, isNumeric, asNullable, refNeedsInit } from "./types.js";
import { canStringify, noTextError, toStrMethod, typeOfExpr } from "./check-expressions.js";
import { emitEnumTag, emitVariant, enumHeap } from "./emit-enums.js";
import { emitExpression, unboxTuple } from "./emit-expr.js";
import { stdCall } from "./emit-stmt.js";
import { I } from "./ins.js";

export function emitStr(expr, env, ctx, tools, state) {
  const t = typeOfExpr(expr, env, ctx, tools);
  if (t.kind === "string") {
    emitExpression(expr, env, ctx, tools, state);
    return;
  }
  if (!canStringify(t, ctx)) {
    // The library's own messages name a value they cannot show by its type,
    // as in "key (a Point) is not in the map", so a Map of Point keys works
    // whether or not Point has to_str. The program's own text must show it.
    if (ctx.currentModule === "$std") {
      state.body.push(I.str(tools.intern(`(a ${typeName(t)})`)));
      return;
    }
    err(noTextError(t, ctx), expr.span);
  }
  emitExpression(expr, env, ctx, tools, state);
  emitStrOfTop(t, ctx, tools, state);
}

/** Replaces the value of type t on the stack with its text. */
export function emitStrOfTop(t, ctx, tools, state) {
  const { body } = state;
  if (t.kind === "string") return;
  if (t.kind === "i32") body.push(I.callImport("env.str_i32"));
  else if (t.kind === "i64") body.push(I.callImport("env.str_i64"));
  else if (t.kind === "u32") {
    // Every u32 is exact as an f64, and str_f64 prints it without a fraction.
    body.push(I.op("f64.convert_i32_u"), I.callImport("env.str_f64"));
  } else if (t.kind === "u64") emitStrU64(state);
  else if (t.kind === "f64") body.push(I.callImport("env.str_f64"));
  else if (t.kind === "f32") body.push(I.callImport("env.str_f32"));
  else if (t.kind === "bool") body.push(I.callImport("env.str_bool"));
  else if (t.kind === "tuple") emitTupleStr(t, ctx, tools, state);
  else if (t.kind === "array") emitArrayStr(t, ctx, tools, state);
  else if (toStrMethod(t, ctx)) body.push(I.call(toStrMethod(t, ctx).name));
  else emitEnumStr(t, ctx, tools, state);
}

/** `[1, 2, 3]`: a call to a generated function. */
export function emitArrayStr(t, ctx, tools, state) {
  const name = tools.helper(`$str.${typeName(t)}`, [t], tyString(), (helperState, helperTools) => {
    const { body } = helperState;
    const typeIdx = helperTools.ensureArrayHeap(t.element);
    const i = helperState.addLocal("i", tyI32());
    const text = helperState.addLocal("text", tyString());
    const literal = (value) => body.push(I.str(helperTools.intern(value)));
    const concat = () => body.push(I.callImport("wasm:js-string.concat"));
    literal("[");
    body.push(I.set(text));
    body.push(I.block(), I.loop());
    body.push(I.get(i), I.get(0), I.op("array.len"), I.op("i32.ge_s"), I.brIf(1));
    body.push(I.get(i), I.if(null));
    body.push(I.get(text));
    literal(", ");
    concat();
    body.push(I.set(text), I.end());
    body.push(I.get(text));
    body.push(I.get(0), I.get(i), I.typed("array.get", typeIdx));
    unboxTuple(t.element, helperTools, helperState);
    emitStrOfTop(t.element, ctx, helperTools, helperState);
    concat();
    body.push(I.set(text));
    body.push(I.get(i), I.i32(1), I.op("i32.add"), I.set(i));
    body.push(I.br(0), I.end(), I.end());
    body.push(I.get(text));
    literal("]");
    concat();
    body.push(I.op("return"));
  });
  state.body.push(I.call(name));
}

/** `(1, 2)` */
export function emitTupleStr(t, ctx, tools, state) {
  const { body } = state;
  const temps = t.elements.map((e) => state.addLocal(`$tuplestr${state.locals.length}`, e, true));
  for (const index of [...temps].reverse()) body.push(I.set(index));
  const text = (value) => body.push(I.str(tools.intern(value)));
  const concat = () => body.push(I.callImport("wasm:js-string.concat"));
  text("(");
  t.elements.forEach((e, i) => {
    if (i > 0) {
      text(", ");
      concat();
    }
    body.push(I.get(temps[i]));
    unboxTuple(e, tools, state);
    emitStrOfTop(e, ctx, tools, state);
    concat();
  });
  text(")");
  concat();
}

/** `Red`, or `Circle(2.5)` for a variant with values: a call to a generated function. */
export function emitEnumStr(t, ctx, tools, state) {
  const name = tools.helper(`$str.${t.name}`, [t], tyString(), (helperState, helperTools) => {
    helperState.body.push(I.get(0));
    emitEnumStrBody(t, ctx, helperTools, helperState);
    helperState.body.push(I.op("return"));
  });
  state.body.push(I.call(name));
}

export function emitEnumStrBody(t, ctx, tools, state) {
  const { body } = state;
  const def = ctx.structs.get(t.name);
  const { variants } = def.enum;
  const tmp = state.addLocal(`$enumstr${state.locals.length}`, def.unitEnum ? t : asNullable(t), true);
  const typeIdx = enumHeap(def, tools);
  body.push(I.set(tmp));
  const text = (value) => body.push(I.str(tools.intern(value)));
  const concat = () => body.push(I.callImport("wasm:js-string.concat"));
  const emitVariant = (v) => {
    if (!v.fields.length) return text(v.name);
    text(`${v.name}(`);
    v.fields.forEach((f, i) => {
      if (i > 0) {
        text(", ");
        concat();
      }
      body.push(I.get(tmp));
      if (typeIdx === null) body.push(I.op("ref.as_non_null"));
      else body.push(I.field("struct.get", typeIdx, f.slot));
      if (typeIdx !== null && refNeedsInit(f.type)) body.push(I.op("ref.as_non_null"));
      unboxTuple(f.type, tools, state);
      emitStrOfTop(f.type, ctx, tools, state);
      concat();
    });
    text(")");
    concat();
  };
  variants.forEach((v, i) => {
    if (i === variants.length - 1) return emitVariant(v);
    emitEnumTag(tmp, def, typeIdx, body);
    body.push(I.i32(v.tag), I.op("i32.eq"), I.if("externref"));
    emitVariant(v);
    body.push(I.else());
  });
  for (let i = 1; i < variants.length; i++) body.push(I.end());
}

/**
 * Text for the u64 on the stack. Below 2^63 it prints like an i64. Above,
 * print x / 10 as an i64 (now below 2^63, and never 0) and then the last digit.
 */
export function emitStrU64(state) {
  const { body } = state;
  const x = state.addLocal(`$stru64_${state.locals.length}`, tyU64(), true);
  body.push(I.tee(x), I.i64(0n), I.op("i64.ge_s"));
  body.push(I.if("ref_extern"));
  body.push(I.get(x), I.callImport("env.str_i64"));
  body.push(I.else());
  body.push(I.get(x), I.i64(10n), I.op("i64.div_u"));
  body.push(I.callImport("env.str_i64"));
  body.push(I.get(x), I.i64(10n), I.op("i64.rem_u"));
  body.push(I.op("i32.wrap_i64"), I.callImport("env.str_i32"));
  body.push(I.callImport("wasm:js-string.concat"));
  body.push(I.end());
}

export function emitPrint(expr, env, ctx, tools, state) {
  emitStr(expr, env, ctx, tools, state);
  state.body.push(I.callImport("env.print_str"));
}

export function emitString(expr, env, ctx, tools, state) {
  const { body } = state;
  const parts = expr.parts.filter((p) => !(p.kind === "text" && p.value === ""));
  if (parts.length === 0) {
    body.push(I.str(tools.intern("")));
    return;
  }
  const emitPart = (p) => {
    if (p.kind === "text") {
      body.push(I.str(tools.intern(p.value)));
    } else if (p.format) {
      emitFormatted(p.value, p.format, env, ctx, tools, state);
    } else {
      emitStr(p.value, env, ctx, tools, state);
    }
  };
  emitPart(parts[0]);
  for (let i = 1; i < parts.length; i++) {
    emitPart(parts[i]);
    body.push(I.callImport("wasm:js-string.concat"));
  }
}

/** "\\{x:>8.2}": the text of x, in a base or with fixed decimals, then padded. */
export function emitFormatted(value, format, env, ctx, tools, state) {
  const { body } = state;
  const t = typeOfExpr(value, env, ctx, tools);
  if (format.radix) {
    // The size as a u64, and whether there is a minus sign.
    const wide = state.addLocal(`$fmt${state.locals.length}`, tyI64(), true);
    emitExpression(value, env, ctx, tools, state, t);
    if (t.kind === "i32") body.push(I.op("i64.extend_i32_s"));
    if (t.kind === "u32") body.push(I.op("i64.extend_i32_u"));
    body.push(I.set(wide));
    const signed = t.kind === "i32" || t.kind === "i64";
    if (signed) {
      body.push(I.i64(0n), I.get(wide), I.op("i64.sub"));
      body.push(I.get(wide), I.get(wide), I.i64(0n), I.op("i64.lt_s"), I.select());
      body.push(I.get(wide), I.i64(0n), I.op("i64.lt_s"));
    } else {
      body.push(I.get(wide), I.i32(0));
    }
    const base = { x: 16, X: 16, b: 2, o: 8 }[format.radix];
    body.push(I.i32(base), I.i32(format.radix === "X" ? 1 : 0), stdCall("fmt_radix"));
  } else if (format.precision != null) {
    emitExpression(value, env, ctx, tools, state, t);
    const toF64 = { i32: "f64.convert_i32_s", u32: "f64.convert_i32_u", i64: "f64.convert_i64_s", u64: "f64.convert_i64_u", f32: "f64.promote_f32" }[t.kind];
    if (toF64) body.push(I.op(toF64));
    body.push(I.i32(format.precision), stdCall("fmt_fixed"));
  } else {
    emitStr(value, env, ctx, tools, state);
  }
  if (format.width) {
    // Numbers line up on the right unless told otherwise; text on the left.
    const align = format.align || (isNumeric(t) ? 2 : 1);
    body.push(I.i32(format.width), I.i32(align), I.i32(format.zero ? 1 : 0));
    body.push(stdCall("fmt_pad"));
  }
}
