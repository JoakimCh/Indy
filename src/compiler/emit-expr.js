/** Wasm for expressions: values, operators, calls, lambdas, and the labels that branches count. */
import { typeError as err, typeName, typeEquals, flatTypes, tyI32, tyI64, tyString, tyFunc, tyExtern, isLinearView, isNumeric, isVector, isInt, isUnsigned, isWide, wasmKind, isNullable, unwrapNullable, asNullable, refNeedsInit, isRefType, reprType } from "./types.js";
import { fusePipeline } from "./fuse.js";
import { binaryTypes, variantRef, intOpTypes, isCatchAll, inStructScope, freeNames, typeOfExpr, parseCall } from "./check-expressions.js";
import { lookupName, moduleRecord, visibleMember } from "./resolve-names.js";
import { vectorOperator } from "./simd.js";
import { conversionOp, integerLiteral } from "./analyze.js";
import { emitArmTest, emitJumpMatch, emitTry, emitValueEq, emitVariant, jumpTable, withArm } from "./emit-enums.js";
import { constOf, constTableOf, constValue, emitArraySlice, emitTableRead, emitIdiom, emitMemViewLoad, emitMemoryBuiltin, emitSimdCall, emitSliceLength, emitSliceRange } from "./emit-memory.js";
import { assertEqType, plainAssertType, expandsAtCall, inlinableLambdas, mutArgLocal, stdCall } from "./emit-stmt.js";
import { emitPrint, emitStr, emitStrOfTop, emitString } from "./emit-text.js";
import { I } from "./ins.js";

// The most values one array.new_fixed may take.
const MAX_NEW_FIXED = 10000;

export function emitExpression(expr, env, ctx, tools, state, expected = null) {
  const { body } = state;
  const hoistedIndex = state.hoisted.get(expr);
  if (hoistedIndex !== undefined) {
    body.push(I.get(hoistedIndex));
    return;
  }
  const t = typeOfExpr(expr, env, ctx, tools, expected);

  switch (expr.kind) {
    case "IntLit":
      body.push(I.num(`${wasmKind(t)}.const`, integerLiteral(expr, t)));
      break;
    case "FloatLit":
      body.push(I.num(`${t.kind}.const`, t.kind === "f32" ? Math.fround(expr.value) : expr.value));
      break;
    case "BoolLit":
      body.push(I.i32(expr.value ? 1 : 0));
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
      if (hit?.kind === "func") {
        emitFunctionValue(expr.fnInstance ?? hit.fn, t, tools, state);
        break;
      }
      const inlined = state.localIndex.has(expr.name) && state.fnState?.inlineLambdas?.get(state.localIndex.get(expr.name));
      if (inlined) {
        state.fnState.materializeLambda(inlined);
        break;
      }
      if (state.fnState?.boxedLocals?.has(state.localIndex.get(expr.name))) {
        body.push(I.get(state.localIndex.get(expr.name)));
        body.push(I.field("struct.get", tools.ensureBoxHeap(t), 0));
        break;
      }
      if (hit?.kind === "var") {
        pushGlobalGet(body, hit.v);
        unboxTuple(t, tools, state);
        break;
      }
      if (t.kind === "tuple") {
        // A tuple lives in one local per value, or in one local as its box.
        const base = state.localIndex.get(expr.name);
        if (boxedTupleLocal(base, t, state)) {
          body.push(I.get(base));
          unboxTuple(t, tools, state);
        } else t.elements.forEach((_, i) => body.push(I.get(base + i)));
        break;
      }
      {
        const idx = state.localIndex.get(expr.name);
        body.push(I.get(idx));
        const storage = state.locals[idx]?.type;
        const envT = env.types.get(expr.name);
        if (
          storage &&
          isNullable(storage) &&
          envT &&
          !isNullable(envT) &&
          refNeedsInit(envT)
        ) {
          body.push(I.op("ref.as_non_null"));
        }
      }
      break;
    }
    case "StringLit":
      emitString(expr, env, ctx, tools, state);
      break;
    case "ArrayNew": {
      const el = t.element;
      const typeIdx = tools.ensureArrayHeap(el);
      if (el.kind === "string") {
        // Text slots start as "" rather than null.
        body.push(I.str(tools.intern("")));
        emitExpression(expr.length, env, ctx, tools, state);
        body.push(I.typed("array.new", typeIdx));
        break;
      }
      emitExpression(expr.length, env, ctx, tools, state);
      body.push(I.typed("array.new_default", typeIdx));
      break;
    }
    case "Lambda":
      emitLambda(expr, t, env, ctx, tools, state);
      break;
    case "Try":
      emitTry(expr, env, ctx, tools, state);
      break;
    case "ArrayLit": {
      const el = t.element;
      const typeIdx = tools.ensureArrayHeap(el);
      const n = expr.elements.length;
      if (n <= MAX_NEW_FIXED) {
        for (const e of expr.elements) emitBoxed(e, el, env, ctx, tools, state);
        body.push(I.arrayNewFixed(typeIdx, n));
        break;
      }
      // array.new_fixed takes at most 10000 values: a longer literal is made
      // in pieces, in order, each copied into an array filled with the first value.
      const all = state.addLocal(`$lit${state.locals.length}`, asNullable(t), true);
      const piece = state.addLocal(`$lit${state.locals.length}`, asNullable(t), true);
      for (let start = 0; start < n; start += MAX_NEW_FIXED) {
        const part = expr.elements.slice(start, start + MAX_NEW_FIXED);
        for (const e of part) emitBoxed(e, el, env, ctx, tools, state);
        body.push(I.arrayNewFixed(typeIdx, part.length), I.set(piece));
        if (start === 0) {
          body.push(I.get(piece), I.i32(0), I.typed("array.get", typeIdx));
          body.push(I.i32(n), I.typed("array.new", typeIdx), I.set(all));
        }
        body.push(I.get(all), I.i32(start), I.get(piece), I.i32(0));
        body.push(I.i32(part.length), I.arrayCopy(typeIdx));
      }
      body.push(I.get(all), I.op("ref.as_non_null"));
      break;
    }
    case "StructNew": {
      const s = ctx.structs.get(t.name);
      const typeIdx = tools.ensureStructHeap(t.name);
      const labeled = expr.args.length && expr.args[0].kind === "LabeledArg";
      // P(..p, x: 5): p first, then each field from the new values or from p.
      let base = null;
      if (expr.base) {
        emitExpression(expr.base, env, ctx, tools, state);
        base = state.addLocal(`$base${state.locals.length}`, t);
        body.push(I.set(base));
      }
      s.fields.forEach((f, i) => {
        const arg = labeled ? expr.args.find((a) => a.name === f.name)?.value : expr.args[i];
        if (arg) emitBoxed(arg, f.type, env, ctx, tools, state);
        else if (base !== null) body.push(I.get(base), I.field("struct.get", typeIdx, i));
        else inStructScope(s, ctx, (scopeEnv) => emitBoxed(f.default, f.type, scopeEnv, ctx, tools, state));
      });
      body.push(I.typed("struct.new", typeIdx));
      break;
    }
    case "GlobalRef": {
      const v = ctx.globalNS?.vars.get(expr.name);
      const c = ctx.globalNS?.consts.get(expr.name);
      if (c) emitConstValue(c, tools, body);
      else {
        pushGlobalGet(body, v);
        unboxTuple(t, tools, state);
      }
      break;
    }
    case "Member": {
      const variant = variantRef(expr, env, ctx);
      if (variant) {
        emitVariant({ ...variant, args: [] }, env, ctx, tools, state);
        break;
      }
      if (expr.object.kind === "Ident") {
        const mod = moduleRecord(expr.object.name, env, ctx);
        if (mod) {
          const hit = visibleMember(mod, expr.name, ctx, expr.span);
          if (hit?.kind === "const") emitConstValue(hit.c, tools, body);
          else if (hit?.kind === "var") {
            pushGlobalGet(body, hit.v);
            unboxTuple(t, tools, state);
          }
          else if (hit?.kind === "func") emitFunctionValue(hit.fn, t, tools, state);
          break;
        }
      }
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (objT.kind === "tuple") {
        const i = Number(expr.name);
        if (expr.object.kind === "Ident" && state.localIndex.has(expr.object.name) && !state.fnState?.boxedLocals?.has(state.localIndex.get(expr.object.name))) {
          const base = state.localIndex.get(expr.object.name);
          if (boxedTupleLocal(base, objT, state)) body.push(I.get(base), I.field("struct.get", tools.ensureTupleHeap(objT), i));
          else body.push(I.get(base + i));
          unboxTuple(objT.elements[i], tools, state);
          break;
        }
        // Keep value i, drop the others.
        emitExpression(expr.object, env, ctx, tools, state);
        const keep = state.addLocal(`$tuple${state.locals.length}`, objT.elements[i], true);
        for (let j = objT.elements.length - 1; j >= 0; j--) body.push(j === i ? I.set(keep) : I.op("drop"));
        body.push(I.get(keep));
        unboxTuple(objT.elements[i], tools, state);
        break;
      }
      if (expr.name === "len" && objT.kind === "string") {
        emitExpression(expr.object, env, ctx, tools, state);
        body.push(I.callImport("wasm:js-string.length"));
        break;
      }
      if (expr.name === "len" && objT.kind === "array") {
        const table = constTableOf(expr.object, env, ctx);
        if (table) {
          body.push(I.i32(table.values.length));
          break;
        }
        emitExpression(expr.object, env, ctx, tools, state);
        body.push(I.op("array.len"));
        break;
      }
      if (expr.name === "len" && objT.kind === "memslice") {
        emitExpression(expr.object, env, ctx, tools, state);
        emitSliceLength(body);
        break;
      }
      // The byte offset is the low half; an empty slice is all zero.
      if (expr.name === "offset" && objT.kind === "memslice") {
        emitExpression(expr.object, env, ctx, tools, state);
        body.push(I.op("i32.wrap_i64"));
        break;
      }
      const s = ctx.structs.get(objT.name);
      const fieldIdx = s.fields.findIndex((f) => f.name === expr.name);
      const typeIdx = tools.ensureStructHeap(objT.name);
      emitExpression(expr.object, env, ctx, tools, state);
      body.push(I.field("struct.get", typeIdx, fieldIdx));
      unboxTuple(s.fields[fieldIdx].type, tools, state);
      break;
    }
    case "Index": {
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (isLinearView(objT)) {
        emitMemViewLoad(objT, expr.object, expr.index, env, ctx, tools, state);
        break;
      }
      if (objT.kind === "string") {
        // The UTF-16 code unit; out of range traps.
        emitExpression(expr.object, env, ctx, tools, state);
        emitExpression(expr.index, env, ctx, tools, state);
        body.push(I.callImport("wasm:js-string.charCodeAt"));
        break;
      }
      if (tools.optimize) {
        // A const table read at a known index is the literal itself.
        const table = constTableOf(expr.object, env, ctx);
        const i = table && constValue(expr.index, env, ctx, state);
        if (table && i !== null && i >= 0 && i < table.values.length) {
          body.push(I.num(`${wasmKind(table.element)}.const`, table.values[i]));
          break;
        }
      }
      const c = constOf(expr.object, env, ctx);
      if (c?.tableGid && tools.tableAddress(c)) {
        emitTableRead(expr, c, env, ctx, tools, state);
        break;
      }
      if (c?.tableGid) {
        // Where the tables cannot live in memory 0: the array, which is read-only.
        const ti = tools.ensureArrayHeap(objT.element, true);
        body.push(I.globalGet(c.tableGid));
        emitExpression(expr.index, env, ctx, tools, state);
        body.push(I.typed("array.get", ti));
        break;
      }
      const typeIdx = tools.ensureArrayHeap(objT.element);
      emitExpression(expr.object, env, ctx, tools, state);
      emitExpression(expr.index, env, ctx, tools, state);
      body.push(I.typed("array.get", typeIdx));
      unboxTuple(objT.element, tools, state);
      break;
    }
    case "TupleLit":
      expr.elements.forEach((e, i) => emitBoxed(e, t.elements[i], env, ctx, tools, state));
      break;
    case "SliceRange":
      if (t.kind === "string") {
        for (const part of [expr.object, expr.start, expr.end]) emitExpression(part, env, ctx, tools, state);
        body.push(stdCall("slice"));
        break;
      }
      if (t.kind === "array") emitArraySlice(expr, t, env, ctx, tools, state);
      else emitSliceRange(expr, t, env, ctx, tools, state);
      break;
    case "Call": {
      const { constructorExpr, fn, receiver, variant, closure } = tools.calls.get(expr);
      if (closure) {
        const inlined = expr.callee.kind === "Ident" && state.fnState?.inlineLambdas?.get(state.localIndex.get(expr.callee.name));
        if (inlined) {
          state.fnState.expandLambda(inlined, expr);
          break;
        }
        // The closure is the first argument; its first field is the code.
        const { baseIdx, sigIdx } = tools.ensureClosureHeap(closure);
        const held = state.addLocal(`$fn${state.locals.length}`, asNullable(closure), true);
        emitExpression(expr.callee, env, ctx, tools, state, closure);
        body.push(I.tee(held), I.op("ref.as_non_null"));
        expr.args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, closure.params[i]));
        body.push(I.get(held), I.field("struct.get", baseIdx, 0));
        body.push(I.typed("call_ref", sigIdx));
        break;
      }
      if (constructorExpr) {
        emitExpression(constructorExpr, env, ctx, tools, state);
        break;
      }
      if (variant) {
        emitVariant(variant, env, ctx, tools, state);
        break;
      }
      const { name } = fn;
      if (fn.builtin && name === "print") {
        emitPrint(expr.args[0], env, ctx, tools, state);
        break;
      }
      if (fn.builtin && name === "str") {
        emitStr(expr.args[0], env, ctx, tools, state);
        break;
      }
      if (fn.builtin && fn.memory) {
        emitMemoryBuiltin(name, expr, env, ctx, tools, state, fn);
        break;
      }
      if (fn.typed) {
        expr.args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, fn.params[i].type));
        body.push(...fn.ops.map((ins) => ins.copy()));
        break;
      }
      if (fn.hash) {
        const t = typeOfExpr(expr.args[0], env, ctx, tools);
        emitExpression(expr.args[0], env, ctx, tools, state, t);
        if (t.kind === "string") body.push(stdCall("hash_string"));
        else if (t.kind === "f64" || t.kind === "f32") {
          // 0.0 and -0.0 are equal, so they must hash the same: adding 0.0 makes -0.0 into 0.0.
          if (t.kind === "f32") body.push(I.op("f64.promote_f32"));
          body.push(I.f64(0), I.op("f64.add"), I.op("i64.reinterpret_f64"), stdCall("hash_u64"));
        } else if (t.kind === "i64" || t.kind === "u64") body.push(stdCall("hash_u64"));
        else body.push(stdCall("hash_u32"));
        break;
      }
      if (fn.resize) {
        const at = typeOfExpr(expr.args[0], env, ctx, tools, expected);
        const typeIdx = tools.ensureArrayHeap(at.element);
        const src = state.addLocal(`$resize${state.locals.length}`, asNullable(at), true);
        emitExpression(expr.args[0], env, ctx, tools, state, at);
        body.push(I.set(src));
        const n = state.addLocal(`$resize${state.locals.length}`, tyI32(), true);
        emitExpression(expr.args[1], env, ctx, tools, state, tyI32());
        body.push(I.set(n));
        const dst = state.addLocal(`$resize${state.locals.length}`, asNullable(at), true);
        emitBoxed(expr.args[2], at.element, env, ctx, tools, state);
        body.push(I.get(n), I.typed("array.new", typeIdx), I.tee(dst));
        // array.copy dst 0 src 0 min(n, src.len)
        body.push(I.i32(0), I.get(src), I.i32(0));
        body.push(I.get(n), I.get(src), I.op("array.len"));
        body.push(I.get(n), I.get(src), I.op("array.len"), I.op("i32.lt_s"));
        body.push(I.select());
        body.push(I.arrayCopy(typeIdx));
        body.push(I.get(dst), I.op("ref.as_non_null"));
        break;
      }
      if (fn.tryCall) {
        // The try_table lives in a helper of its own, made after the
        // optimizer has run, so no pass needs to know a call can jump to it.
        const runT = tyFunc([], t);
        const panicT = tyFunc([tyString()], t);
        emitExpression(expr.args[0], env, ctx, tools, state, runT);
        emitExpression(expr.args[1], env, ctx, tools, state, panicT);
        const helper = tools.helper(`$try:${typeName(t)}`, [runT, panicT], t, {
          opaque: true,
          build: ({ body: code, addLocal }, helperTools) => {
            const run = helperTools.ensureClosureHeap(runT);
            const onPanic = helperTools.ensureClosureHeap(panicT);
            const message = addLocal("$message", tyString(), true);
            code.push(I.block(tyExtern()), I.tryTable([{ tag: "indy:panic.tag", depth: 0 }]));
            code.push(I.get(0), I.op("ref.as_non_null"), I.get(0));
            code.push(I.field("struct.get", run.baseIdx, 0), I.typed("call_ref", run.sigIdx), I.op("return"));
            code.push(I.end(), I.op("unreachable"), I.end());
            // The thrown JavaScript value: an IndyPanic, or an error from JavaScript code.
            code.push(I.callImport("indy:panic.message"), I.set(message));
            code.push(I.get(1), I.op("ref.as_non_null"), I.get(message));
            code.push(I.get(1), I.field("struct.get", onPanic.baseIdx, 0), I.typed("call_ref", onPanic.sigIdx));
          },
        });
        body.push(I.call(helper));
        break;
      }
      if (fn.assertEq) {
        // assert_eq(actual, expected): on a mismatch, say both.
        const vt = assertEqType(expr, env, ctx, tools);
        if (!plainAssertType(vt)) err(`assert_eq on ${typeName(vt)} is a statement of its own`, expr.span);
        const [actual, wanted] = expr.args.map((arg) => {
          const index = state.addLocal(`$assert${state.locals.length}`, vt, true);
          emitExpression(arg, env, ctx, tools, state, vt);
          body.push(I.set(index));
          return index;
        });
        body.push(I.get(actual), I.get(wanted));
        if (vt.kind === "string") body.push(I.callImport("wasm:js-string.equals"));
        else body.push(I.op(`${vt.kind === "f64" ? "f64" : wasmKind(vt.kind === "bool" ? "i32" : vt)}.eq`));
        body.push(I.op("i32.eqz"), I.if(null));
        const text = (value) => body.push(I.str(tools.intern(value)));
        const concat = () => body.push(I.callImport("wasm:js-string.concat"));
        text("expected ");
        body.push(I.get(wanted));
        emitStrOfTop(vt, ctx, tools, state);
        concat();
        text(", got ");
        concat();
        body.push(I.get(actual));
        emitStrOfTop(vt, ctx, tools, state);
        concat();
        body.push(I.callImport("env.__indy_panic"), I.op("unreachable"), I.end());
        break;
      }
      if (fn.assert) {
        emitExpression(expr.args[0], env, ctx, tools, state);
        body.push(I.op("i32.eqz"), I.if(null));
        if (expr.args[1]) emitExpression(expr.args[1], env, ctx, tools, state, tyString());
        else {
          body.push(I.str(tools.intern("assertion failed")));
        }
        body.push(I.callImport("env.__indy_panic"), I.op("unreachable"), I.end());
        break;
      }
      if (fn.simd) {
        emitSimdCall(fn.simd, expr.args, env, ctx, tools, state);
        break;
      }
      if (fn.intOp) {
        const { width } = intOpTypes(expr, fn, env, ctx, tools, expected);
        if (fn.intOp.op.startsWith("js:")) {
          // Math.sin and the rest work on f64: an f32 widens and narrows back.
          const f32 = width.kind === "f32";
          for (const arg of expr.args) {
            emitExpression(arg, env, ctx, tools, state, width);
            if (f32) body.push(I.op("f64.promote_f32"));
          }
          body.push(I.callImport(`indy:math.${fn.intOp.op.slice(3)}`));
          if (f32) body.push(I.op("f32.demote_f64"));
          break;
        }
        for (const arg of expr.args) emitExpression(arg, env, ctx, tools, state, width);
        emitIntOp(fn.intOp.op, width, state);
        break;
      }
      if (fn.select) {
        const { width } = intOpTypes(expr, fn, env, ctx, tools, expected);
        emitExpression(expr.args[1], env, ctx, tools, state, width);
        emitExpression(expr.args[2], env, ctx, tools, state, width);
        emitExpression(expr.args[0], env, ctx, tools, state);
        body.push(I.select(width));
        break;
      }
      if (fn.convert) {
        const parser = parseCall(expr, fn, env, ctx, tools);
        if (parser) {
          emitExpression(expr.args[0], env, ctx, tools, state);
          if (expr.args[1]) emitExpression(expr.args[1], env, ctx, tools, state, fn.convert);
          body.push(stdCall(parser));
          break;
        }
        const from = convertSource(expr, fn, env, ctx, tools);
        const folded = floatOfLiteral(expr.args[0], fn.convert);
        if (folded !== null) {
          // f32(2.5) and f64(3) are constants: no conversion at run time.
          body.push(floatConst(fn.convert, folded));
          break;
        }
        emitExpression(expr.args[0], env, ctx, tools, state, from);
        const op = conversionOp(from.kind === "enum" ? "i32" : from.kind, fn.convert.kind);
        if (op && op !== "nop") body.push(I.op(op));
        break;
      }
      for (const arg of expr.args) {
        if (arg.kind === "MutArg" && arg.target.kind === "Ident" && state.fnState?.boxedLocals?.has(state.localIndex.get(arg.target.name))) {
          err(`'${arg.target.name}' is used by a lambda, so it cannot be passed as mut; copy it into another local first`, arg.span);
        }
      }
      if (expandsAtCall(fn, state, tools)) {
        state.fnState.expandInline(fn, expr, receiver);
        break;
      }
      if (fusePipeline(fn, expr, receiver, env, ctx, tools, state)) break;
      const lambdaParams = inlinableLambdas(fn, expr, receiver, state, tools);
      if (lambdaParams) {
        state.fnState.expandInline(fn, expr, receiver, lambdaParams);
        break;
      }
      const offset = receiver ? 1 : 0;
      if (receiver) emitExpression(receiver, env, ctx, tools, state, fn.params[0].type);
      // A mut argument goes in as a value and comes back as an extra result.
      const copyBack = [];
      for (let i = 0; i < expr.args.length; i++) {
        const param = fn.params[i + offset];
        if (param.mutable) {
          const index = mutArgLocal(expr.args[i], fn, copyBack, state);
          body.push(I.get(index));
          copyBack.push(index);
          continue;
        }
        emitExpression(expr.args[i], env, ctx, tools, state, param.type);
      }
      if (fn.extern && fn.crossesFn) {
        body.push(I.call(tools.boundary.adapter(fn, "extern")));
      } else if (fn.extern) {
        body.push(I.callImport(`${fn.importModule}.${name}`));
      } else {
        const target = fn.arena ?? name;
        body.push(I.call(target));
      }
      for (const index of copyBack.reverse()) body.push(I.set(index));
      break;
    }
    case "Unary": {
      const innerExpected = (expr.op === "-" || expr.op === "~") && isNumeric(t) ? t : null;
      if (expr.op === "-" && isInt(t)) {
        const op = `${wasmKind(t)}.const`;
        if (expr.expr.kind === "IntLit") {
          body.push(I.num(op, integerLiteral(expr.expr, t, -1n)));
        } else {
          body.push(I.num(op, isWide(t) ? 0n : 0));
          emitExpression(expr.expr, env, ctx, tools, state, innerExpected);
          body.push(I.op(`${wasmKind(t)}.sub`));
        }
        break;
      }
      emitExpression(expr.expr, env, ctx, tools, state, innerExpected);
      if (expr.op === "not") {
        body.push(I.op("i32.eqz"));
      } else if (expr.op === "-") {
        body.push(I.op(`${t.kind}.neg`));
      } else if (expr.op === "~") {
        if (isWide(t)) body.push(I.i64(-1n));
        else body.push(I.i32(-1));
        body.push(I.op(isWide(t) ? "i64.xor" : "i32.xor"));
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
        body.push(I.op("ref.is_null"));
        if (expr.op === "!=") body.push(I.op("i32.eqz"));
        break;
      }
      if (expr.op === "and" || expr.op === "or") {
        if (tools.optimize && emitRangeCheck(expr, env, ctx, tools, state)) break;
        if (tools.optimize && cheapTest(expr.right, env, ctx, tools)) {
          // Both sides cost less than a branch, and neither can trap.
          emitExpression(expr.left, env, ctx, tools, state);
          emitExpression(expr.right, env, ctx, tools, state);
          body.push(I.op(expr.op === "and" ? "i32.and" : "i32.or"));
          break;
        }
        emitExpression(expr.left, env, ctx, tools, state);
        if (expr.op === "or") body.push(I.op("i32.eqz"));
        body.push(I.if("i32"));
        emitExpression(expr.right, env, ctx, tools, state);
        body.push(I.op("i32.eqz"), I.op("i32.eqz"), I.else());
        body.push(I.i32(expr.op === "or" ? 1 : 0), I.end());
        break;
      }
      if (expr.op === "+" && t.kind === "string") {
        emitStr(expr.left, env, ctx, tools, state);
        emitStr(expr.right, env, ctx, tools, state);
        body.push(I.callImport("wasm:js-string.concat"));
        break;
      }
      const { left: lt, right: rt } = binaryTypes(expr, env, ctx, tools, expected);
      if (tools.optimize && isInt(lt) && emitIdiom(expr, lt, env, ctx, tools, state)) break;
      const hinted = (x) => (isNumeric(x) || x.kind === "struct" ? x : null);
      if (expr.op === "%" && (lt.kind === "f64" || lt.kind === "f32")) {
        emitExpression(expr.left, env, ctx, tools, state, lt);
        emitExpression(expr.right, env, ctx, tools, state, rt);
        body.push(floatRemainder(lt));
        break;
      }
      emitExpression(expr.left, env, ctx, tools, state, hinted(lt));
      emitExpression(expr.right, env, ctx, tools, state, hinted(rt));
      if (isVector(t)) {
        body.push(I.op(vectorOperator(expr.op, t)));
        break;
      }
      if (lt.kind === "string" && rt.kind === "string" && expr.op !== "==" && expr.op !== "!=") {
        // compare gives -1, 0, or 1 in UTF-16 code unit order.
        body.push(I.callImport("wasm:js-string.compare"), I.i32(0));
        body.push(I.op(numberOp(expr.op, tyI32())));
        break;
      }
      if (lt.kind === "struct" && ctx.structs.get(lt.name)?.enum) {
        // Enums with values are equal when they are the same variant with equal values.
        emitValueEq(lt, ctx, tools, state);
        if (expr.op === "!=") body.push(I.op("i32.eqz"));
        break;
      }
      if (isRefType(lt)) {
        const kind = unwrapNullable(lt).kind;
        if (kind === "struct" || kind === "array" || kind === "func") body.push(I.op("ref.eq"));
        // Strings go through the builtin the engine inlines; any other host value through JavaScript's ===.
        else if (kind === "string") body.push(I.callImport("wasm:js-string.equals"));
        else body.push(I.callImport("env.__indy_ref_eq"));
        if (expr.op === "!=") body.push(I.op("i32.eqz"));
        break;
      }
      body.push(I.op(numberOp(expr.op, lt)));
      break;
    }
    case "IfExpr": {
      const result = t.kind === "void" ? null : t;
      if (result && tools.optimize && isCheap(expr.then) && isCheap(expr.else) && (isNumeric(t) || t.kind === "bool")) {
        // Both sides are cheap and cannot trap: compute both, pick one.
        emitExpression(expr.then, env, ctx, tools, state, t);
        emitExpression(expr.else, env, ctx, tools, state, t);
        emitExpression(expr.cond, env, ctx, tools, state);
        body.push(I.select(t));
        break;
      }
      emitExpression(expr.cond, env, ctx, tools, state);
      body.push(I.if(result));
      pushLabel(state, "if");
      emitExpression(expr.then, env, ctx, tools, state, result);
      if (expr.else) {
        body.push(I.else());
        emitExpression(expr.else, env, ctx, tools, state, result);
      }
      body.push(I.end());
      popLabel(state);
      break;
    }
    case "EnumOf":
      // Color(n): the number is the variant's tag.
      emitExpression(expr.value, env, ctx, tools, state, tyI32());
      break;
    case "MatchExpr": {
      const subject = expr.subjectType;
      const result = t.kind === "void" ? null : t;
      const tmp = addValueLocal(state, `$match${state.locals.length}`, subject, true);
      emitExpression(expr.subject, env, ctx, tools, state);
      setValueLocal(tmp, subject, body);
      if (expr.membership) {
        // x in [...] on a value read once: the first arm's guard is the answer.
        const [arm] = expr.arms;
        withArm(arm, tmp, subject, env, ctx, tools, state, (e) => emitExpression(arm.guard, e, ctx, tools, state));
        break;
      }
      const plan = jumpTable(expr.arms, subject, ctx);
      if (plan) {
        emitJumpMatch(plan, tmp, subject, result, ctx, tools, state, (arm) =>
          withArm(arm, tmp, subject, env, ctx, tools, state, (e) => {
            emitExpression(arm.value, e, ctx, tools, state, result);
          }),
        );
        break;
      }
      let opened = 0;
      let closed = false;
      for (const arm of expr.arms) {
        const value = () => withArm(arm, tmp, subject, env, ctx, tools, state, (e) => {
          emitExpression(arm.value, e, ctx, tools, state, result);
        });
        if (!arm.guard && arm.patterns.some(isCatchAll)) {
          value();
          closed = true;
          break;
        }
        emitArmTest(arm, tmp, subject, env, ctx, tools, state);
        body.push(I.if(result));
        pushLabel(state, "if");
        opened++;
        value();
        body.push(I.else());
      }
      if (!closed && result) body.push(I.op("unreachable"));
      for (let i = 0; i < opened; i++) {
        body.push(I.end());
        popLabel(state);
      }
      break;
    }
    default:
      err(`cannot emit ${expr.kind}`, expr.span);
  }
  return t;
}

const FLIP_COMPARE = { "<": ">", "<=": ">=", ">": "<", ">=": "<=" };

/**
 * `x >= lo and x <= hi`, or `x < lo or x > hi`, on an i32 or u32 name with
 * constant bounds: one unsigned compare, (x - lo) <=u (hi - lo), or >u for
 * the outside. False when expr is not of that shape.
 */
function emitRangeCheck(expr, env, ctx, tools, state) {
  const inside = expr.op === "and";
  let name = null;
  let lo = null;
  let hi = null;
  let unsigned = false;
  for (const side of [expr.left, expr.right]) {
    if (side.kind !== "Binary" || !FLIP_COMPARE[side.op]) return false;
    let { op, left: x, right: c } = side;
    if (x.kind !== "Ident") {
      [x, c] = [c, x];
      op = FLIP_COMPARE[op];
    }
    if (x.kind !== "Ident" || (name !== null && x.name !== name)) return false;
    if (name === null) {
      const t = typeOfExpr(x, env, ctx, tools);
      if (t.kind !== "i32" && t.kind !== "u32") return false;
      unsigned = t.kind === "u32";
      name = x.name;
    }
    const bits = constValue(c, env, ctx, state);
    if (bits === null) return false;
    const v = unsigned ? bits >>> 0 : bits | 0;
    // Each side as a bound of the range inside: lo <= x <= hi.
    const bound = inside
      ? { ">=": ["lo", v], ">": ["lo", v + 1], "<=": ["hi", v], "<": ["hi", v - 1] }[op]
      : { "<": ["lo", v], "<=": ["lo", v + 1], ">": ["hi", v], ">=": ["hi", v - 1] }[op];
    if (bound[0] === "lo") {
      if (lo !== null) return false;
      lo = bound[1];
    } else {
      if (hi !== null) return false;
      hi = bound[1];
    }
  }
  const { body } = state;
  if (lo > hi) {
    // Nothing is inside: the test is a constant (x is a name, so reading it does nothing).
    body.push(I.i32(inside ? 0 : 1));
    return true;
  }
  emitExpression(expr.left.left.kind === "Ident" ? expr.left.left : expr.left.right, env, ctx, tools, state);
  if (lo !== 0) body.push(I.i32(lo | 0), I.op("i32.sub"));
  body.push(I.i32((hi - lo) | 0), I.op(inside ? "i32.le_u" : "i32.gt_u"));
  return true;
}

/**
 * A comparison of number or plain enum names and literals, a bool name or literal, or up
 * to four of those joined by and/or: cheaper to compute than to branch around.
 */
function cheapTest(expr, env, ctx, tools, budget = { left: 4 }) {
  if (expr.kind === "Binary" && (expr.op === "and" || expr.op === "or")) {
    return cheapTest(expr.left, env, ctx, tools, budget) && cheapTest(expr.right, env, ctx, tools, budget);
  }
  if (--budget.left < 0) return false;
  const leaf = (e) => {
    if (e.kind === "IntLit" || e.kind === "FloatLit") return true;
    if (e.kind === "Unary" && e.op === "-") return e.expr.kind === "IntLit" || e.expr.kind === "FloatLit";
    // Color.Red, a plain enum's variant, is its number.
    if (e.kind === "Member") return typeOfExpr(e, env, ctx, tools).kind === "enum" && !!variantRef(e, env, ctx);
    if (e.kind !== "Ident") return false;
    const t = typeOfExpr(e, env, ctx, tools);
    return (isNumeric(t) && !isNullable(t) && !isVector(t)) || t.kind === "bool" || t.kind === "enum";
  };
  if (expr.kind === "BoolLit") return true;
  if (expr.kind === "Ident") return typeOfExpr(expr, env, ctx, tools).kind === "bool";
  return expr.kind === "Binary" && ["==", "!=", "<", "<=", ">", ">="].includes(expr.op) && leaf(expr.left) && leaf(expr.right) &&
    typeOfExpr(expr.left, env, ctx, tools).kind !== "bool";
}

/** Literals, names, and arithmetic that cannot trap: safe to compute even when not chosen. */
export function isCheap(expr, depth = 0) {
  if (!expr || depth > 4) return false;
  switch (expr.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "Ident":
      return true;
    case "Unary":
      return isCheap(expr.expr, depth + 1);
    case "Binary":
      return !["/", "%", "??", "and", "or"].includes(expr.op) && isCheap(expr.left, depth + 1) && isCheap(expr.right, depth + 1);
    default:
      return false;
  }
}

export const NUMBER_OPS = {
  "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "rem",
  "&": "and", "|": "or", "^": "xor", "<<": "shl", ">>": "shr", ">>>": "shr_u",
  "==": "eq", "!=": "ne", "<": "lt", ">": "gt", "<=": "le", ">=": "ge",
};

export const SIGNED_OPS = new Set(["div", "rem", "shr", "lt", "gt", "le", "ge"]);

/**
 * The Wasm instruction for a binary operator on numbers of type t. Division,
 * remainder, right shift, and ordering compare the bits as signed for i32
 * and i64, and as unsigned for u32 and u64.
 */
/**
 * Wasm has no float remainder. JavaScript's % is C's fmod, which is exact,
 * so an f32 remainder computed as an f64 is exact in an f32 too.
 */
export function floatRemainder(t) {
  return I.callImport(t.kind === "f32" ? "env.__indy_frem32" : "env.__indy_frem");
}

export function numberOp(op, t) {
  const name = NUMBER_OPS[op];
  if (!name) throw new Error(`no number operator ${op}`);
  if (t.kind === "f64" || t.kind === "f32") return `${t.kind}.${name}`;
  const suffix = SIGNED_OPS.has(name) ? (isUnsigned(t) ? "_u" : "_s") : "";
  return `${wasmKind(t)}.${name}${suffix}`;
}

/**
 * The type a conversion reads its argument as. An integer literal is read
 * at the target width (or as i64 for f64), so `u64(0x1_0000_0000)` keeps
 * every bit.
 */
export function convertSource(expr, fn, env, ctx, tools) {
  const arg = expr.args[0];
  const literal = arg.kind === "IntLit" || (arg.kind === "Unary" && arg.op === "-" && arg.expr.kind === "IntLit");
  const hint = literal ? (isInt(fn.convert) ? fn.convert : tyI64()) : null;
  // u32(-1) asks for the bits of -1.
  if (arg.kind === "Unary") arg.conversion = true;
  return typeOfExpr(arg, env, ctx, tools, hint);
}

export function emitIntOp(op, width, state) {
  const { body } = state;
  const kind = wasmKind(width);
  if (width.kind === "f64" || width.kind === "f32") {
    body.push(I.op(`${width.kind}.${op}`));
    return;
  }
  if (op === "bswap") {
    // Wasm has no byte swap. Swap byte pairs with masks and rotates.
    const x = state.addLocal(`$bswap${state.locals.length}`, { kind }, true);
    if (kind === "i32") {
      body.push(I.tee(x), I.i32(0xff00ff00 | 0), I.op("i32.and"));
      body.push(I.i32(8), I.op("i32.rotl"));
      body.push(I.get(x), I.i32(0x00ff00ff), I.op("i32.and"));
      body.push(I.i32(8), I.op("i32.rotr"), I.op("i32.or"));
      return;
    }
    const swap = (mask, shift) => {
      body.push(I.set(x));
      body.push(I.get(x), I.i64(shift), I.op("i64.shr_u"));
      body.push(I.i64(mask), I.op("i64.and"));
      body.push(I.get(x), I.i64(mask), I.op("i64.and"));
      body.push(I.i64(shift), I.op("i64.shl"), I.op("i64.or"));
    };
    swap(0x00ff00ff00ff00ffn, 8n);
    swap(0x0000ffff0000ffffn, 16n);
    body.push(I.i64(32n), I.op("i64.rotl"));
    return;
  }
  const sign = isUnsigned(width) ? "u" : "s";
  if (op === "min" || op === "max") {
    // Keep both operands, then pick one with a comparison.
    const a = state.addLocal(`$minmax_a${state.locals.length}`, { kind }, true);
    const b = state.addLocal(`$minmax_b${state.locals.length}`, { kind }, true);
    body.push(I.set(b), I.set(a));
    body.push(I.get(a), I.get(b));
    body.push(I.get(a), I.get(b));
    body.push(I.op(`${kind}.${op === "min" ? "lt" : "gt"}_${sign}`));
    body.push(I.select({ kind }));
    return;
  }
  if (op === "abs") {
    if (sign === "u") return;
    const x = state.addLocal(`$abs${state.locals.length}`, { kind }, true);
    const zero = I.num(`${kind}.const`, kind === "i64" ? 0n : 0);
    body.push(I.set(x));
    body.push(zero, I.get(x), I.op(`${kind}.sub`));
    body.push(I.get(x));
    body.push(I.get(x), zero.copy(), I.op(`${kind}.lt_s`));
    body.push(I.select({ kind }));
    return;
  }
  body.push(I.op(`${kind}.${op}`));
}

/**
 * The value of a literal converted to a float type t, or null. An integer
 * literal folds only when an f64 holds it exactly, so it is rounded once,
 * as the conversion instruction would.
 */
function floatOfLiteral(arg, t) {
  if (t.kind !== "f32" && t.kind !== "f64") return null;
  const negative = arg.kind === "Unary" && arg.op === "-";
  const lit = negative ? arg.expr : arg;
  if (lit.kind === "FloatLit") return negative ? -lit.value : lit.value;
  if (lit.kind !== "IntLit") return null;
  // Integers negate before converting, so -0 is 0.0.
  const n = BigInt(lit.raw ?? lit.value);
  if (n > 2n ** 53n) return null;
  return Number(negative ? -n : n);
}

function floatConst(t, value) {
  return t?.kind === "f32" ? I.f32(Math.fround(value)) : I.f64(value);
}

export function emitConstValue(c, tools, body) {
  const init = c.init;
  if (c.tableGid) {
    // Nothing writes into a const table, so the table used whole, passed to
    // a function or kept in a variable, is a copy of its own.
    body.push(I.globalGet(c.tableGid), I.call(tableCopy(c.table.element, tools)));
    return;
  }
  if (init.kind === "IntLit") {
    body.push(I.num(`${wasmKind(c.type)}.const`, integerLiteral(init, c.type)));
  } else if (init.kind === "FloatLit") body.push(floatConst(c.type, init.value));
  else if (init.kind === "BoolLit") body.push(I.i32(init.value ? 1 : 0));
  else if (init.kind === "StringLit") {
    const text = init.parts.map((p) => p.value).join("");
    body.push(I.str(tools.intern(text)));
  } else if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "IntLit") {
    body.push(I.num(`${wasmKind(c.type)}.const`, integerLiteral(init.expr, c.type, -1n)));
  } else if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "FloatLit") {
    body.push(floatConst(c.type, -init.expr.value));
  } else if (init.kind === "TupleLit" && c.type.kind === "tuple") {
    // A tuple const: its values, one after the other, as any tuple; a
    // tuple inside it is boxed, as a tuple in a tuple always is.
    init.elements.forEach((e, i) => {
      const t = c.type.elements[i];
      emitConstValue({ init: e, type: t, span: c.span }, tools, body);
      boxTuple(t, tools, body);
    });
  } else err("bad const", c.span);
}

export function emitNull(nullableType, tools, body) {
  const inner = unwrapNullable(reprType(nullableType));
  if (inner.kind === "struct") {
    body.push(I.refNull(tools.ensureStructHeap(inner.name), "struct"));
  } else if (inner.kind === "array") {
    body.push(I.refNull(tools.ensureArrayHeap(inner.element), "array"));
  } else if (inner.kind === "func") {
    body.push(I.refNull(tools.ensureClosureHeap(inner).baseIdx, "struct"));
  } else if (inner.kind === "tuple") {
    body.push(I.refNull(tools.ensureTupleHeap(inner), "struct"));
  } else {
    body.push(I.refNull(0, "extern"));
  }
}

export function emitNullCoalesce(expr, env, ctx, tools, state, resultT) {
  const { body } = state;
  const leftT = typeOfExpr(expr.left, env, ctx, tools, asNullable(resultT));
  const nullT = isNullable(leftT) ? leftT : asNullable(leftT);
  // Non-nullable ref locals are non-defaultable; keep temps nullable.
  const tmp = state.addLocal(`$qq${state.locals.length}`, nullT, true);
  const outT =
    refNeedsInit(resultT) ? asNullable(resultT) : resultT;
  const out = state.addLocal(`$qqo${state.locals.length}`, outT, true);
  emitExpression(expr.left, env, ctx, tools, state, nullT);
  body.push(I.set(tmp));
  body.push(I.get(tmp));
  body.push(I.op("ref.is_null"));
  body.push(I.if(null));
  emitExpression(expr.right, env, ctx, tools, state, nullT);
  body.push(I.set(out));
  body.push(I.else());
  body.push(I.get(tmp));
  body.push(I.set(out));
  body.push(I.end());
  body.push(I.get(out));
  if (refNeedsInit(resultT)) {
    body.push(I.op("ref.as_non_null"));
  }
}

/** The names of mut variables that a lambda in this body uses. */
export function capturedMutNames(block) {
  const used = new Set();
  const muts = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.kind === "Lambda") {
      for (const name of freeNames(node)) used.add(name);
      return;
    }
    if (node.kind === "Let" && node.mutable && node.name) muts.add(node.name);
    for (const [key, value] of Object.entries(node)) if (key !== "span" && value && typeof value === "object") visit(value);
  };
  visit(block);
  return new Set([...muts].filter((name) => used.has(name)));
}

/** `$box:i32`: the struct a mut variable lives in when a lambda uses it. */
export function boxName(type) {
  return `$box:${typeName(type)}`;
}

export function boxType(type) {
  return { kind: "struct", name: boxName(type) };
}

/**
 * A lambda: its body becomes a function of its own, queued to be compiled,
 * and here a closure is made with the values it uses from around it. A mut
 * variable is shared through its box; anything else is copied.
 */
export function emitLambda(expr, ft, env, ctx, tools, state) {
  const { body } = state;
  const captures = [];
  for (const name of freeNames(expr)) {
    if (!env.types.has(name) || !state.localIndex.has(name)) continue;
    const index = state.localIndex.get(name);
    const type = env.types.get(name);
    if (type.kind === "tuple" && state.mutableLocals.get(name)) err(`a lambda cannot use the mut tuple '${name}'; copy it into a let first`, expr.span);
    captures.push({ name, type, boxed: !!state.fnState?.boxedLocals?.has(index), index });
  }
  const name = `$lambda.${ctx.lambdaCount++}`;
  const stored = captures.map((c) => (c.boxed ? asNullable(boxType(c.type)) : c.type));
  const closureIdx = tools.ensureLambdaHeap(`$closure:${name}`, ft, stored);
  for (const c of captures) if (c.boxed) tools.ensureBoxHeap(c.type);
  for (const c of captures) if (c.boxed) state.fnState?.capturedBoxes.add(c.name);
  const resolved = (type) => ({ kind: "TypeResolved", type });
  ctx.pendingInstances.push({
    kind: "FnDef",
    name,
    shortName: "lambda",
    moduleName: ctx.currentModule,
    typeScope: ctx.aliases,
    params: [
      { name: "$closure", type: resolved(ft), span: expr.span },
      ...expr.params.map((p, i) => ({ name: p.name, type: resolved(ft.params[i]), span: p.span })),
    ],
    returnType: ft.ret.kind === "void" ? null : resolved(ft.ret),
    body: expr.body ?? { kind: "Block", stmts: [{ kind: "ExprStmt", expr: expr.value, span: expr.value.span }], span: expr.span },
    span: expr.span,
    lambda: { closureIdx, captures: captures.map((c, i) => ({ ...c, stored: stored[i] })) },
    sigKey: `sig:${typeName(ft)}`,
  });
  body.push(I.refFunc(name));
  for (const c of captures) {
    if (c.boxed) body.push(I.get(c.index));
    else emitBoxed({ kind: "Ident", name: c.name, span: expr.span }, c.type, env, ctx, tools, state);
  }
  body.push(I.typed("struct.new", closureIdx));
}

/** A named function as a value: a closure around a small function that calls it. */
export function emitFunctionValue(fn, ft, tools, state) {
  const { baseIdx } = tools.ensureClosureHeap(ft);
  const params = flatTypes(ft.params);
  const name = tools.helper(`$fnref.${fn.name}`, [ft, ...params], ft.ret, {
    sigKey: `sig:${typeName(ft)}`,
    build: (helperState) => {
      params.forEach((_, i) => helperState.body.push(I.get(i + 1)));
      if (fn.extern && fn.crossesFn) helperState.body.push(I.call(tools.boundary.adapter(fn, "extern")));
      else if (fn.extern) helperState.body.push(I.callImport(`${fn.importModule}.${fn.name}`));
      else helperState.body.push(I.call(fn.arena ?? fn.name));
    },
  });
  state.body.push(I.refFunc(name), I.typed("struct.new", baseIdx));
}

export function pushLabel(state, kind) {
  state.labelStack.push(kind);
}

export function popLabel(state) {
  state.labelStack.pop();
}

export function branchDepth(state, targetIdx) {
  return state.labelStack.length - 1 - targetIdx;
}

/**
 * Reads a global. One that starts from a computed value is held as a
 * nullable reference until its init runs, so a non-null read checks it.
 */
export function pushGlobalGet(body, v) {
  body.push(I.globalGet(v.gid));
  if (v.nonNullRead) body.push(I.op("ref.as_non_null"));
}

/** The helper that copies a const table into an array the copy's user may change. */
function tableCopy(element, tools) {
  const from = tools.ensureArrayHeap(element, true);
  const to = tools.ensureArrayHeap(element);
  return tools.helper(`$const.copy:${typeName(element)}`, [{ kind: "array", element, readonly: true }], { kind: "array", element }, (h) => {
    const copy = h.addLocal("copy", { kind: "array", element });
    h.body.push(I.get(0), I.op("array.len"), I.typed("array.new_default", to), I.tee(copy));
    h.body.push(I.i32(0), I.get(0), I.i32(0), I.get(0), I.op("array.len"), I.arrayCopy(to, from), I.get(copy));
  });
}


/**
 * A tuple is its values on the stack, and one value, a box, where Wasm holds
 * one: a field, an array element, a global, a capture, a value of a tuple.
 * This makes the box from the values on the stack.
 */
export function boxTuple(t, tools, body) {
  if (t?.kind !== "tuple") return;
  const typeIdx = tools.ensureTupleHeap(t);
  // A box just taken apart, as in dst[k] = src[i]: a tuple cannot change,
  // so the box itself is the same tuple and nothing new is made. Its
  // values were read from it, so a null box traps as before.
  const start = body.length - 1 - 2 * t.elements.length;
  const same = (ins, want) => ins.op === want.op && ins.a === want.a && ins.b === want.b;
  const unboxed = start >= 0 && UNBOXED.get(body[start]) === typeIdx &&
    t.elements.every((_, i) => same(body[start + 1 + 2 * i], I.get(body[start].a)) && same(body[start + 2 + 2 * i], I.field("struct.get", typeIdx, i)));
  if (unboxed) {
    body.length = start;
    body.push(I.op("ref.as_non_null"));
    return;
  }
  body.push(I.typed("struct.new", typeIdx));
}

// The local.set that unboxTuple begins with, and the tuple type it unboxed:
// it is followed by the reads of each value and nothing else.
const UNBOXED = new WeakMap();

/** The values of the box on the stack, for a tuple; nothing for another type. */
export function unboxTuple(t, tools, state) {
  if (t?.kind !== "tuple") return;
  const typeIdx = tools.ensureTupleHeap(t);
  const held = state.addLocal(`$box${state.locals.length}`, asNullable(t), true);
  const set = I.set(held);
  UNBOXED.set(set, typeIdx);
  state.body.push(set);
  t.elements.forEach((_, i) => state.body.push(I.get(held), I.field("struct.get", typeIdx, i)));
}

/** An expression's value as one Wasm value: a tuple is boxed. */
export function emitBoxed(expr, t, env, ctx, tools, state) {
  emitExpression(expr, env, ctx, tools, state, t);
  boxTuple(t, tools, state.body);
}

/** Whether the local at index holds tuple t as one box, not as one local per value. */
export function boxedTupleLocal(index, t, state) {
  const stored = unwrapNullable(state.locals[index]?.type);
  return stored?.kind === "tuple" && typeEquals(stored, t);
}

/**
 * A named local for a value of type t: a tuple gets one local per value, and
 * the name the first of them. Returns that index.
 */
export function addValueLocal(state, name, t, mutable, span = null) {
  if (t.kind !== "tuple") return state.addLocal(name, t, mutable, span);
  const base = state.locals.length;
  t.elements.forEach((e, i) => state.addLocal(`${name}.${i}`, e, mutable, span));
  state.localIndex.set(name, base);
  return base;
}

/** Stores the value of type t on the stack in the locals addValueLocal made. */
export function setValueLocal(index, t, body) {
  const n = t.kind === "tuple" ? t.elements.length : 1;
  for (let i = n - 1; i >= 0; i--) body.push(I.set(index + i));
}
