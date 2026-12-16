/** Wasm for enums: variants, tags, patterns in match and if let, equality, and the ? operator. */
import { typeError as err, typeEquals, tyI32, tyBool, isWide, wasmKind, asNullable, unwrapNullable, refNeedsInit, isRefType, nullReps } from "./types.js";
import { findMethod, isCatchAll, typeOfExpr } from "./check-expressions.js";
import { addValueLocal, boxedTupleLocal, emitBoxed, emitExpression, emitNull, popLabel, pushLabel, setValueLocal, unboxTuple } from "./emit-expr.js";
import { emitReturn, restoreBinding, saveBinding } from "./emit-stmt.js";
import { emitStrOfTop } from "./emit-text.js";
import { I } from "./ins.js";

/** Pushes an i32: 1 when one of the arm's patterns matches the subject in local tmp and its guard holds. */
export function emitArmTest(arm, tmp, subject, env, ctx, tools, state) {
  const { body } = state;
  arm.patterns.forEach((p, i) => {
    emitPatternTest(p, tmp, subject, ctx, tools, state);
    if (i) body.push(I.op("i32.or"));
  });
  if (arm.guard) {
    body.push(I.if("i32"));
    pushLabel(state, "if");
    withArm(arm, tmp, subject, env, ctx, tools, state, (e) => emitExpression(arm.guard, e, ctx, tools, state));
    body.push(I.else(), I.i32(0), I.end());
    popLabel(state);
  }
}

/**
 * A match that can jump straight to its arm with br_table: on an enum's tag,
 * or on i32 numbers close together. Each arm without a guard tests only
 * variants (that bind fields, at most) or numbers; a catch-all may end it.
 * Gives the arms that win an entry, the entry of each value from min, and
 * the catch-all arm; null when the chain of tests is as good.
 */
export function jumpTable(arms, subject, ctx) {
  const def = subject.kind === "struct" || subject.kind === "enum" ? ctx.structs.get(subject.name) : null;
  const isEnum = !!def?.enum;
  if (!isEnum && subject.kind !== "i32") return null;
  const first = new Map(); // value -> arm
  const winners = [];
  let catchAll = null;
  for (const arm of arms) {
    if (arm.guard) return null;
    if (arm.patterns.some(isCatchAll)) {
      catchAll = arm;
      break;
    }
    const values = [];
    for (const p of arm.patterns) {
      if (isEnum && p.kind === "variant" && !p.sub) values.push(BigInt(p.variant.tag));
      else if (!isEnum && p.kind === "int") values.push(BigInt.asIntN(32, p.raw ?? BigInt(p.value)));
      else if (!isEnum && p.kind === "range") {
        const hi = p.hi - (p.inclusive ? 0n : 1n);
        if (hi - p.lo > 256n) return null;
        for (let v = p.lo; v <= hi; v++) values.push(v);
      } else return null;
    }
    let wins = false;
    for (const v of values) {
      if (first.has(v)) continue;
      first.set(v, arm);
      wins = true;
    }
    if (wins) winners.push(arm);
  }
  if (winners.length < 3) return null;
  const keys = [...first.keys()];
  const min = isEnum ? 0n : keys.reduce((a, b) => (b < a ? b : a));
  const max = keys.reduce((a, b) => (b > a ? b : a));
  const size = Number(max - min) + 1;
  // A table entry is a byte, a test about seven: holes are cheap, but a
  // table mostly of them still costs more than the tests it saves.
  if (size > 1024 || size > 8 * keys.length + 16) return null;
  const entries = [];
  for (let i = 0; i < size; i++) {
    const arm = first.get(min + BigInt(i));
    entries.push(arm ? winners.indexOf(arm) : -1);
  }
  return { min: Number(min), entries, arms: winners, catchAll };
}

/**
 * The match of a jumpTable plan, the subject in local tmp: a block per arm
 * inside the match's block, and br_table to the arm's. armBody(arm) emits an
 * arm (with its value when the match has a result).
 */
export function emitJumpMatch(plan, tmp, subject, result, ctx, tools, state, armBody) {
  const { body } = state;
  const count = plan.arms.length;
  // Values with no arm go to the catch-all, or out of the match; with a
  // result and no catch-all, the checker has made sure there are none.
  const fallback = !!plan.catchAll || !!result;
  body.push(I.block(result));
  pushLabel(state, "match");
  if (fallback) {
    body.push(I.block());
    pushLabel(state, "block");
  }
  for (let i = 0; i < count; i++) {
    body.push(I.block());
    pushLabel(state, "block");
  }
  if (subject.kind === "i32") {
    body.push(I.get(tmp));
    if (plan.min) body.push(I.i32(plan.min), I.op("i32.sub"));
  } else {
    const def = ctx.structs.get(subject.name);
    emitEnumTag(tmp, def, enumHeap(def, tools), body);
  }
  body.push(I.brTable([...plan.entries.map((e) => (e < 0 ? count : e)), count]));
  for (let i = 0; i < count; i++) {
    body.push(I.end());
    popLabel(state);
    armBody(plan.arms[i]);
    body.push(I.br(count - 1 - i + (fallback ? 1 : 0)));
  }
  if (fallback) {
    body.push(I.end());
    popLabel(state);
    if (plan.catchAll) armBody(plan.catchAll);
    else body.push(I.op("unreachable"));
  }
  body.push(I.end());
  popLabel(state);
}

export function emitPatternTest(p, tmp, subject, ctx, tools, state) {
  const { body } = state;
  const kind = wasmKind(subject);
  const literal = (v) => I.num(`${kind}.const`, isWide(subject) ? BigInt.asIntN(64, v) : Number(BigInt.asIntN(32, v)));
  switch (p.kind) {
    case "wildcard":
    case "bind":
      body.push(I.i32(1));
      return;
    case "int":
      body.push(I.get(tmp), literal(p.raw ?? BigInt(p.value)), I.op(`${kind}.eq`));
      return;
    case "range": {
      // lo <= x < hi as one unsigned comparison: (x - lo) < (hi - lo).
      const width = p.hi - p.lo + (p.inclusive ? 1n : 0n);
      if (width <= 0n) {
        body.push(I.i32(0));
        return;
      }
      body.push(I.get(tmp), literal(p.lo), I.op(`${kind}.sub`));
      body.push(literal(width), I.op(`${kind}.lt_u`));
      return;
    }
    case "bool":
      body.push(I.get(tmp));
      if (!p.value) body.push(I.op("i32.eqz"));
      return;
    case "string":
      body.push(I.get(tmp), I.str(tools.intern(p.value)));
      body.push(I.callImport("wasm:js-string.equals"));
      return;
    case "variant": {
      const def = ctx.structs.get(subject.name);
      emitEnumTag(tmp, def, enumHeap(def, tools), body);
      body.push(I.i32(p.variant.tag), I.op("i32.eq"));
      // Some(Circle(r)): each nested pattern is tried only once the ones before it matched.
      p.subLocals = {};
      for (const [i, sub] of Object.entries(p.sub ?? {})) {
        const field = p.variant.fields[i];
        // Nullable: Wasm cannot see that the if below always sets it.
        const local = state.addLocal(`$sub${state.locals.length}`, refNeedsInit(field.type) ? asNullable(field.type) : field.type, true);
        p.subLocals[i] = local;
        body.push(I.if("i32"));
        loadVariantField(tmp, def, field, tools, body);
        body.push(I.set(local));
        emitPatternTest(sub, local, field.type, ctx, tools, state);
        body.push(I.else(), I.i32(0), I.end());
      }
      return;
    }
    case "tuple": {
      // Each value against its pattern; each tried only once those before it matched.
      const base = tupleLocals(tmp, subject, tools, state);
      p.elements.forEach((q, i) => {
        if (i) body.push(I.if("i32"));
        emitPatternTest(q, base + i, subject.elements[i], ctx, tools, state);
      });
      for (let i = 1; i < p.elements.length; i++) body.push(I.else(), I.i32(0), I.end());
      return;
    }
    default:
      err("unknown pattern", null);
  }
}

/**
 * The first of the locals that hold tuple t's values, one each: tmp itself,
 * or new ones if tmp holds the tuple as one box.
 */
function tupleLocals(tmp, t, tools, state) {
  if (!boxedTupleLocal(tmp, t, state)) return tmp;
  state.body.push(I.get(tmp));
  unboxTuple(t, tools, state);
  const base = state.locals.length;
  t.elements.forEach((e) => state.addLocal(`$part${state.locals.length}`, e, true));
  setValueLocal(base, t, state.body);
  return base;
}

/** Binds the names of a tuple pattern that matched the tuple in tmp. */
function bindTuplePattern(p, tmp, subject, env, ctx, tools, state, restores) {
  const base = tupleLocals(tmp, subject, tools, state);
  p.elements.forEach((q, i) => {
    const t = subject.elements[i];
    if (q.kind === "bind") bindCopy(q.name, base + i, t, env, tools, state, restores);
    else if (q.kind === "tuple") bindTuplePattern(q, base + i, t, env, ctx, tools, state, restores);
    else if (q.kind === "variant" && (q.bindings?.length || q.sub)) bindVariantPattern(q, base + i, t, env, ctx, tools, state, restores);
  });
}

/** name, a new local with the value of type t in local from (a tuple: one local each). */
function bindCopy(name, from, t, env, tools, state, restores) {
  restores?.push([name, saveBinding(env, state.localIndex, state.mutableLocals, name)]);
  const parts = t.kind === "tuple" ? tupleLocals(from, t, tools, state) : from;
  const idx = addValueLocal(state, name, t, false);
  const n = t.kind === "tuple" ? t.elements.length : 1;
  for (let i = 0; i < n; i++) state.body.push(I.get(parts + i));
  setValueLocal(idx, t, state.body);
  env.types.set(name, t);
}

/** Pushes the value of a variant's field, read from the enum value in local tmp. */
export function loadVariantField(tmp, def, field, tools, body) {
  body.push(I.get(tmp));
  readVariantField(def, field, tools, body);
}

/**
 * Replaces the enum value on the stack, which is the variant that has
 * field, with the field's value. A split enum's variant has a struct of its
 * own, and the value is cast to it: the tag has already said it is that one.
 */
export function readVariantField(def, field, tools, body) {
  if (nullReps.has(def.name)) return body.push(I.op("ref.as_non_null"));
  // A split enum's shared values are in the enum's own struct.
  if (def.enum.split && field.slot >= def.fields.length) {
    const heap = tools.ensureVariantHeap(def.name, field.variant);
    return body.push(I.cast("ref.cast", heap, false), I.field("struct.get", heap, field.slot));
  }
  body.push(I.field("struct.get", tools.ensureStructHeap(def.name), field.slot));
  if (refNeedsInit(field.type)) body.push(I.op("ref.as_non_null"));
}

/**
 * Binds the names of a variant pattern that matched the value in local tmp,
 * nested patterns' names too; each name and what it hid go on restores.
 */
export function bindVariantPattern(p, tmp, subject, env, ctx, tools, state, restores) {
  const def = ctx.structs.get(subject.name);
  const bind = (name, type, load) => {
    restores.push([name, saveBinding(env, state.localIndex, state.mutableLocals, name)]);
    const idx = addValueLocal(state, name, type, false);
    load();
    unboxTuple(type, tools, state);
    setValueLocal(idx, type, state.body);
    env.types.set(name, type);
  };
  (p.bindings ?? []).forEach((name, i) => {
    if (name === "_") return;
    const field = p.variant.fields[i];
    bind(name, field.type, () => loadVariantField(tmp, def, field, tools, state.body));
  });
  // A nested pattern's value was put in a local of its own by the test.
  for (const [i, sub] of Object.entries(p.sub ?? {})) {
    const field = p.variant.fields[i];
    const local = p.subLocals[i];
    if (sub.kind === "bind") {
      bind(sub.name, field.type, () => {
        state.body.push(I.get(local));
        if (refNeedsInit(field.type)) state.body.push(I.op("ref.as_non_null"));
      });
    }
    if (sub.kind === "variant" && (sub.bindings?.length || sub.sub)) bindVariantPattern(sub, local, field.type, env, ctx, tools, state, restores);
    if (sub.kind === "tuple") bindTuplePattern(sub, local, field.type, env, ctx, tools, state, restores);
  }
}

/** Runs f inside the scope of an arm: with the enum fields it binds, if any. */
export function withArm(arm, tmp, subject, env, ctx, tools, state, f) {
  const p = arm.patterns.length === 1 ? arm.patterns[0] : null;
  if (p?.kind === "bind") {
    const saved = saveBinding(env, state.localIndex, state.mutableLocals, p.name);
    bindCopy(p.name, tmp, subject, env, tools, state, null);
    try {
      return f(env);
    } finally {
      restoreBinding(env, state.localIndex, state.mutableLocals, p.name, saved);
    }
  }
  if ((p?.kind === "variant" && (p.bindings?.length || p.sub)) || p?.kind === "tuple") {
    const restores = [];
    if (p.kind === "tuple") bindTuplePattern(p, tmp, subject, env, ctx, tools, state, restores);
    else bindVariantPattern(p, tmp, subject, env, ctx, tools, state, restores);
    try {
      return f(env);
    } finally {
      for (const [name, saved] of restores.reverse()) restoreBinding(env, state.localIndex, state.mutableLocals, name, saved);
    }
  }
  return f(env);
}

/**
 * x?: if x is an Err (or None), return it from this function as the
 * function's own Result (or Option); otherwise x's value.
 */
export function emitTry(expr, env, ctx, tools, state) {
  const { body } = state;
  const innerT = typeOfExpr(expr.expr, env, ctx, tools);
  const def = ctx.structs.get(innerT.name);
  const defIdx = enumHeap(def, tools);
  const held = state.addLocal(`$try${state.locals.length}`, asNullable(innerT), true);
  emitExpression(expr.expr, env, ctx, tools, state, innerT);
  body.push(I.set(held));
  const [good, bad] = def.enum.variants;
  emitEnumTag(held, def, defIdx, body);
  body.push(I.i32(bad.tag), I.op("i32.eq"), I.if(null));
  const retDef = ctx.structs.get(env.returnType.name);
  const retBad = retDef.enum.variants[1];
  if (nullReps.has(retDef.name)) {
    // The function gives a T? that is a null reference: return null. What
    // was tried may be an Option of a number, a struct, so its value is
    // taken out below as for any other.
    emitNull(nullReps.get(retDef.name), tools, body);
    emitReturn(state);
    body.push(I.end());
    return tryValue(good, held, defIdx, tools, state);
  }
  body.push(I.i32(retBad.tag));
  // The error as the caller's error type: as it is, as text, or in a variant.
  const emitError = () => {
    body.push(I.get(held), I.field("struct.get", defIdx, bad.fields[0].slot));
    const errT = bad.fields[0].type;
    if (refNeedsInit(errT) && expr.convert) body.push(I.op("ref.as_non_null"));
    if (expr.convert?.str) emitStrOfTop(errT, ctx, tools, state);
    if (expr.convert?.variant) {
      const target = retBad.fields[0].type;
      const local = state.addLocal(`$err${state.locals.length}`, errT, true);
      body.push(I.set(local));
      const arg = { kind: "Ident", name: "$err", span: expr.span };
      state.hoisted.set(arg, local);
      emitVariant({ def: ctx.structs.get(target.name), variant: expr.convert.variant, args: [arg] }, env, ctx, tools, state);
    }
  };
  for (let slot = 1; slot < retDef.fields.length; slot++) {
    if (bad.fields.length && retBad.fields[0].slot === slot) emitError();
    else emitZero(retDef.fields[slot].type, tools, body);
  }
  body.push(I.typed("struct.new", tools.ensureStructHeap(retDef.name)));
  emitReturn(state);
  body.push(I.end());
  tryValue(good, held, defIdx, tools, state);
}

/** The value inside the Ok or Some that x? found. */
function tryValue(good, held, defIdx, tools, state) {
  const { body } = state;
  const value = good.fields[0];
  body.push(I.get(held));
  if (defIdx === null) return body.push(I.op("ref.as_non_null"));
  body.push(I.field("struct.get", defIdx, value.slot));
  if (refNeedsInit(value.type)) body.push(I.op("ref.as_non_null"));
  unboxTuple(value.type, tools, state);
}

/**
 * Replaces two values of type t on the stack with whether they are equal:
 * by value for numbers, strings and enums with values, by a struct's eq
 * method when it has one, and by identity for other references.
 */
export function emitValueEq(t, ctx, tools, state) {
  const { body } = state;
  const def = t.kind === "struct" ? ctx.structs.get(t.name) : null;
  if (def?.enum) {
    const name = tools.helper(`$eq.${t.name}`, [asNullable(t), asNullable(t)], tyBool(), (helperState, helperTools) => {
      emitEnumEqBody(t, def, ctx, helperTools, helperState);
    });
    body.push(I.call(name));
    return;
  }
  if (t.kind === "struct") {
    const eq = findMethod(t, "eq", ctx);
    if (eq && !eq.generic && eq.params.length === 2 && typeEquals(eq.params[1].type, t) && eq.returnType.kind === "bool") {
      body.push(I.call(eq.name));
      return;
    }
  }
  if (t.kind === "tuple") {
    // Two boxed tuples, as a variant holds them: equal when each value is.
    const typeIdx = tools.ensureTupleHeap(t);
    const [a, b] = [0, 1].map(() => state.addLocal(`$eqbox${state.locals.length}`, asNullable(t), true));
    body.push(I.set(b), I.set(a));
    t.elements.forEach((e, i) => {
      body.push(I.get(a), I.field("struct.get", typeIdx, i), I.get(b), I.field("struct.get", typeIdx, i));
      emitValueEq(e, ctx, tools, state);
      if (i) body.push(I.op("i32.and"));
    });
    return;
  }
  if (t.kind === "string") return body.push(I.callImport("wasm:js-string.equals"));
  if (t.kind === "Extern") return body.push(I.callImport("env.__indy_ref_eq"));
  if (isRefType(t)) return body.push(I.op("ref.eq"));
  if (t.kind === "f64") return body.push(I.op("f64.eq"));
  body.push(I.op(`${wasmKind(t.kind === "bool" ? "i32" : t)}.eq`));
}

export function emitEnumEqBody(t, def, ctx, tools, state) {
  const { body } = state;
  const [a, b] = [0, 1];
  const inner = nullReps.get(def.name);
  if (inner) {
    // Option stored as a nullable value: both None, or both Some with equal values.
    body.push(I.get(a), I.op("ref.is_null"), I.get(b), I.op("ref.is_null"), I.op("i32.or"));
    body.push(I.if(null));
    body.push(I.get(a), I.op("ref.is_null"), I.get(b), I.op("ref.is_null"), I.op("i32.and"), I.op("return"));
    body.push(I.end());
    body.push(I.get(a), I.op("ref.as_non_null"), I.get(b), I.op("ref.as_non_null"));
    emitValueEq(inner, ctx, tools, state);
    body.push(I.op("return"));
    return;
  }
  const typeIdx = tools.ensureStructHeap(def.name);
  const tag = (local) => body.push(I.get(local), I.field("struct.get", typeIdx, 0));
  body.push(I.get(a), I.get(b), I.op("ref.eq"), I.if(null));
  body.push(I.i32(1), I.op("return"), I.end());
  tag(a);
  tag(b);
  body.push(I.op("i32.ne"), I.if(null), I.i32(0), I.op("return"), I.end());
  for (const v of def.enum.variants) {
    if (!v.fields.length) continue;
    tag(a);
    body.push(I.i32(v.tag), I.op("i32.eq"), I.if(null));
    for (const f of v.fields) {
      loadVariantField(a, def, f, tools, body);
      loadVariantField(b, def, f, tools, body);
      emitValueEq(f.type, ctx, tools, state);
      body.push(I.op("i32.eqz"), I.if(null), I.i32(0), I.op("return"), I.end());
    }
    body.push(I.end());
  }
  body.push(I.i32(1), I.op("return"));
}

/** The heap type of an enum's struct: null for a plain enum and for an Option stored as a nullable value. */
export function enumHeap(def, tools) {
  return def.unitEnum || nullReps.has(def.name) ? null : tools.ensureStructHeap(def.name);
}

/** The tag of the enum value in local tmp. For an Option stored as a nullable value, None (tag 1) is null. */
export function emitEnumTag(tmp, def, typeIdx, body) {
  body.push(I.get(tmp));
  if (nullReps.has(def.name)) body.push(I.op("ref.is_null"));
  else if (!def.unitEnum) body.push(I.field("struct.get", typeIdx, 0));
}

/** The zero value of a field slot: 0, false, or null. */
export function emitZero(t, tools, body) {
  if (isRefType(t) || unwrapNullable(t).kind === "tuple") return emitNull(asNullable(t), tools, body);
  const kind = wasmKind(t.kind === "bool" ? "i32" : t);
  body.push(I.num(`${kind}.const`, kind === "i64" ? 0n : 0));
}

/** A variant value: the tag for a plain enum, or a new struct. */
export function emitVariant(ref, env, ctx, tools, state) {
  const { body } = state;
  const { def, variant } = ref;
  if (def.unitEnum) {
    body.push(I.i32(variant.tag));
    return;
  }
  if (nullReps.has(def.name)) {
    if (variant.fields.length) emitExpression(ref.args[0], env, ctx, tools, state, variant.fields[0].type);
    else emitNull(nullReps.get(def.name), tools, body);
    return;
  }
  // The values go in by slot; where that is not the order they are written
  // in (a shared value comes first), each is worked out first, in order.
  const inOrder = variant.fields.every((f, i) => i === 0 || f.slot > variant.fields[i - 1].slot);
  const held = inOrder ? null : variant.fields.map((f, i) => {
    emitBoxed(ref.args[i], f.type, env, ctx, tools, state);
    const local = state.addLocal(`$value${state.locals.length}`, isRefType(f.type) || f.type.kind === "tuple" ? asNullable(f.type) : f.type, true);
    body.push(I.set(local));
    return local;
  });
  const value = (i) => {
    if (inOrder) return emitBoxed(ref.args[i], variant.fields[i].type, env, ctx, tools, state);
    body.push(I.get(held[i]));
    if (refNeedsInit(variant.fields[i].type) || variant.fields[i].type.kind === "tuple") body.push(I.op("ref.as_non_null"));
  };
  body.push(I.i32(variant.tag));
  const split = def.enum.split && variant.fields.length > 0;
  const slots = split ? def.fields.length + variant.fields.filter((f) => f.slot >= def.fields.length).length : def.fields.length;
  for (let slot = 1; slot < slots; slot++) {
    const i = variant.fields.findIndex((f) => f.slot === slot);
    if (i >= 0) value(i);
    else emitZero(def.fields[slot].type, tools, body);
  }
  body.push(I.typed("struct.new", split ? tools.ensureVariantHeap(def.name, variant.name) : tools.ensureStructHeap(def.name)));
}
