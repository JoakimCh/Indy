/** Wasm for expressions: values, operators, calls, lambdas, and the labels that branches count. */
import { typeError as err, typeName, tyI32, tyI64, tyString, tyFunc, tyExtern, isLinearView, isNumeric, isVector, isInt, isUnsigned, isWide, wasmKind, isNullable, unwrapNullable, asNullable, refNeedsInit, isRefType, reprType } from "./types.js";
import { fusePipeline } from "./fuse.js";
import { binaryTypes, variantRef, intOpTypes, isCatchAll, inStructScope, freeNames, typeOfExpr, parseCall } from "./check-expressions.js";
import { lookupName, moduleRecord, visibleMember } from "./resolve-names.js";
import { vectorOperator } from "./simd.js";
import { conversionOp, integerLiteral } from "./analyze.js";
import { emitArmTest, emitTry, emitValueEq, emitVariant, withArm } from "./emit-enums.js";
import { constTableOf, constValue, emitArraySlice, emitIdiom, emitMemViewLoad, emitMemoryBuiltin, emitSimdCall, emitSliceLength, emitSliceRange } from "./emit-memory.js";
import { assertEqType, expandsAtCall, inlinableLambdas, mutArgLocal, stdCall } from "./emit-stmt.js";
import { emitPrint, emitStr, emitStrOfTop, emitString } from "./emit-text.js";

// The most values one array.new_fixed may take.
const MAX_NEW_FIXED = 10000;

export function emitExpression(expr, env, ctx, tools, state, expected = null) {
  const { body } = state;
  const hoistedIndex = state.hoisted.get(expr);
  if (hoistedIndex !== undefined) {
    body.push({ op: "local.get", index: hoistedIndex });
    return;
  }
  const t = typeOfExpr(expr, env, ctx, tools, expected);

  switch (expr.kind) {
    case "IntLit":
      body.push({ op: `${wasmKind(t)}.const`, value: integerLiteral(expr, t) });
      break;
    case "FloatLit":
      body.push({ op: `${t.kind}.const`, value: t.kind === "f32" ? Math.fround(expr.value) : expr.value });
      break;
    case "BoolLit":
      body.push({ op: "i32.const", value: expr.value ? 1 : 0 });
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
        body.push({ op: "local.get", index: state.localIndex.get(expr.name) });
        body.push({ op: "struct.get", typeIdx: tools.ensureBoxHeap(t), fieldIdx: 0 });
        break;
      }
      if (hit?.kind === "var") {
        pushGlobalGet(body, hit.v);
        break;
      }
      if (t.kind === "tuple") {
        // A tuple lives in one local per value.
        const base = state.localIndex.get(expr.name);
        t.elements.forEach((_, i) => body.push({ op: "local.get", index: base + i }));
        break;
      }
      {
        const idx = state.localIndex.get(expr.name);
        body.push({ op: "local.get", index: idx });
        const storage = state.locals[idx]?.type;
        const envT = env.types.get(expr.name);
        if (
          storage &&
          isNullable(storage) &&
          envT &&
          !isNullable(envT) &&
          refNeedsInit(envT)
        ) {
          body.push({ op: "ref.as_non_null" });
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
        body.push({ op: "string.const", value: tools.intern("") });
        emitExpression(expr.length, env, ctx, tools, state);
        body.push({ op: "array.new", typeIdx });
        break;
      }
      emitExpression(expr.length, env, ctx, tools, state);
      body.push({ op: "array.new_default", typeIdx });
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
        for (const e of expr.elements) emitExpression(e, env, ctx, tools, state, el);
        body.push({ op: "array.new_fixed", typeIdx, arity: n });
        break;
      }
      // array.new_fixed takes at most 10000 values: a longer literal is made
      // in pieces, in order, each copied into an array filled with the first value.
      const all = state.addLocal(`$lit${state.locals.length}`, asNullable(t), true);
      const piece = state.addLocal(`$lit${state.locals.length}`, asNullable(t), true);
      for (let start = 0; start < n; start += MAX_NEW_FIXED) {
        const part = expr.elements.slice(start, start + MAX_NEW_FIXED);
        for (const e of part) emitExpression(e, env, ctx, tools, state, el);
        body.push({ op: "array.new_fixed", typeIdx, arity: part.length }, { op: "local.set", index: piece });
        if (start === 0) {
          body.push({ op: "local.get", index: piece }, { op: "i32.const", value: 0 }, { op: "array.get", typeIdx });
          body.push({ op: "i32.const", value: n }, { op: "array.new", typeIdx }, { op: "local.set", index: all });
        }
        body.push({ op: "local.get", index: all }, { op: "i32.const", value: start }, { op: "local.get", index: piece }, { op: "i32.const", value: 0 });
        body.push({ op: "i32.const", value: part.length }, { op: "array.copy", typeIdx });
      }
      body.push({ op: "local.get", index: all }, { op: "ref.as_non_null" });
      break;
    }
    case "StructNew": {
      const s = ctx.structs.get(t.name);
      const typeIdx = tools.ensureStructHeap(t.name);
      const labeled = expr.args.length && expr.args[0].kind === "LabeledArg";
      s.fields.forEach((f, i) => {
        const arg = labeled ? expr.args.find((a) => a.name === f.name)?.value : expr.args[i];
        if (arg) emitExpression(arg, env, ctx, tools, state, f.type);
        else inStructScope(s, ctx, (scopeEnv) => emitExpression(f.default, scopeEnv, ctx, tools, state, f.type));
      });
      body.push({ op: "struct.new", typeIdx });
      break;
    }
    case "GlobalRef": {
      const v = ctx.globalNS?.vars.get(expr.name);
      const c = ctx.globalNS?.consts.get(expr.name);
      if (c) emitConstValue(c, tools, body);
      else pushGlobalGet(body, v);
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
          else if (hit?.kind === "var") pushGlobalGet(body, hit.v);
          else if (hit?.kind === "func") emitFunctionValue(hit.fn, t, tools, state);
          break;
        }
      }
      const objT = typeOfExpr(expr.object, env, ctx, tools);
      if (objT.kind === "tuple") {
        const i = Number(expr.name);
        if (expr.object.kind === "Ident" && state.localIndex.has(expr.object.name)) {
          body.push({ op: "local.get", index: state.localIndex.get(expr.object.name) + i });
          break;
        }
        // Keep value i, drop the others.
        emitExpression(expr.object, env, ctx, tools, state);
        const keep = state.addLocal(`$tuple${state.locals.length}`, objT.elements[i], true);
        for (let j = objT.elements.length - 1; j >= 0; j--) body.push(j === i ? { op: "local.set", index: keep } : { op: "drop" });
        body.push({ op: "local.get", index: keep });
        break;
      }
      if (expr.name === "len" && objT.kind === "string") {
        emitExpression(expr.object, env, ctx, tools, state);
        body.push({ op: "call_import", importKey: "wasm:js-string.length" });
        break;
      }
      if (expr.name === "len" && objT.kind === "array") {
        emitExpression(expr.object, env, ctx, tools, state);
        body.push({ op: "array.len" });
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
        body.push({ op: "i32.wrap_i64" });
        break;
      }
      const s = ctx.structs.get(objT.name);
      const fieldIdx = s.fields.findIndex((f) => f.name === expr.name);
      const typeIdx = tools.ensureStructHeap(objT.name);
      emitExpression(expr.object, env, ctx, tools, state);
      body.push({ op: "struct.get", typeIdx, fieldIdx });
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
        body.push({ op: "call_import", importKey: "wasm:js-string.charCodeAt" });
        break;
      }
      if (tools.optimize) {
        // A const table read at a known index is the literal itself.
        const table = constTableOf(expr.object, env, ctx);
        const i = table && constValue(expr.index, env, ctx, state);
        if (table && i !== null && i >= 0 && i < table.values.length) {
          body.push({ op: `${wasmKind(table.element)}.const`, value: table.values[i] });
          break;
        }
      }
      const typeIdx = tools.ensureArrayHeap(objT.element);
      emitExpression(expr.object, env, ctx, tools, state);
      emitExpression(expr.index, env, ctx, tools, state);
      body.push({ op: "array.get", typeIdx });
      break;
    }
    case "TupleLit":
      expr.elements.forEach((e, i) => emitExpression(e, env, ctx, tools, state, t.elements[i]));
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
        body.push({ op: "local.tee", index: held }, { op: "ref.as_non_null" });
        expr.args.forEach((arg, i) => emitExpression(arg, env, ctx, tools, state, closure.params[i]));
        body.push({ op: "local.get", index: held }, { op: "struct.get", typeIdx: baseIdx, fieldIdx: 0 });
        body.push({ op: "call_ref", typeIdx: sigIdx });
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
        body.push(...fn.ops.map((ins) => ({ ...ins })));
        break;
      }
      if (fn.hash) {
        const t = typeOfExpr(expr.args[0], env, ctx, tools);
        emitExpression(expr.args[0], env, ctx, tools, state, t);
        if (t.kind === "string") body.push(stdCall("hash_string"));
        else if (t.kind === "f64" || t.kind === "f32") {
          // 0.0 and -0.0 are equal, so they must hash the same: adding 0.0 makes -0.0 into 0.0.
          if (t.kind === "f32") body.push({ op: "f64.promote_f32" });
          body.push({ op: "f64.const", value: 0 }, { op: "f64.add" }, { op: "i64.reinterpret_f64" }, stdCall("hash_u64"));
        } else if (t.kind === "i64" || t.kind === "u64") body.push(stdCall("hash_u64"));
        else body.push(stdCall("hash_u32"));
        break;
      }
      if (fn.resize) {
        const at = typeOfExpr(expr.args[0], env, ctx, tools, expected);
        const typeIdx = tools.ensureArrayHeap(at.element);
        const src = state.addLocal(`$resize${state.locals.length}`, asNullable(at), true);
        emitExpression(expr.args[0], env, ctx, tools, state, at);
        body.push({ op: "local.set", index: src });
        const n = state.addLocal(`$resize${state.locals.length}`, tyI32(), true);
        emitExpression(expr.args[1], env, ctx, tools, state, tyI32());
        body.push({ op: "local.set", index: n });
        const dst = state.addLocal(`$resize${state.locals.length}`, asNullable(at), true);
        emitExpression(expr.args[2], env, ctx, tools, state, at.element);
        body.push({ op: "local.get", index: n }, { op: "array.new", typeIdx }, { op: "local.tee", index: dst });
        // array.copy dst 0 src 0 min(n, src.len)
        body.push({ op: "i32.const", value: 0 }, { op: "local.get", index: src }, { op: "i32.const", value: 0 });
        body.push({ op: "local.get", index: n }, { op: "local.get", index: src }, { op: "array.len" });
        body.push({ op: "local.get", index: n }, { op: "local.get", index: src }, { op: "array.len" }, { op: "i32.lt_s" });
        body.push({ op: "select" });
        body.push({ op: "array.copy", typeIdx });
        body.push({ op: "local.get", index: dst }, { op: "ref.as_non_null" });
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
            code.push({ op: "block", result: tyExtern() }, { op: "try_table", catches: [{ tag: "indy:panic.tag", depth: 0 }] });
            code.push({ op: "local.get", index: 0 }, { op: "ref.as_non_null" }, { op: "local.get", index: 0 });
            code.push({ op: "struct.get", typeIdx: run.baseIdx, fieldIdx: 0 }, { op: "call_ref", typeIdx: run.sigIdx }, { op: "return" });
            code.push({ op: "end" }, { op: "unreachable" }, { op: "end" });
            // The thrown JavaScript value: an IndyPanic, or an error from JavaScript code.
            code.push({ op: "call_import", importKey: "indy:panic.message" }, { op: "local.set", index: message });
            code.push({ op: "local.get", index: 1 }, { op: "ref.as_non_null" }, { op: "local.get", index: message });
            code.push({ op: "local.get", index: 1 }, { op: "struct.get", typeIdx: onPanic.baseIdx, fieldIdx: 0 }, { op: "call_ref", typeIdx: onPanic.sigIdx });
          },
        });
        body.push({ op: "call", func: helper });
        break;
      }
      if (fn.assertEq) {
        // assert_eq(actual, expected): on a mismatch, say both.
        const vt = assertEqType(expr, env, ctx, tools);
        const [actual, wanted] = expr.args.map((arg) => {
          const index = state.addLocal(`$assert${state.locals.length}`, vt, true);
          emitExpression(arg, env, ctx, tools, state, vt);
          body.push({ op: "local.set", index });
          return index;
        });
        body.push({ op: "local.get", index: actual }, { op: "local.get", index: wanted });
        if (vt.kind === "string") body.push({ op: "call_import", importKey: "wasm:js-string.equals" });
        else body.push({ op: `${vt.kind === "f64" ? "f64" : wasmKind(vt.kind === "bool" ? "i32" : vt)}.eq` });
        body.push({ op: "i32.eqz" }, { op: "if", result: null });
        const text = (value) => body.push({ op: "string.const", value: tools.intern(value) });
        const concat = () => body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
        text("expected ");
        body.push({ op: "local.get", index: wanted });
        emitStrOfTop(vt, ctx, tools, state);
        concat();
        text(", got ");
        concat();
        body.push({ op: "local.get", index: actual });
        emitStrOfTop(vt, ctx, tools, state);
        concat();
        body.push({ op: "call_import", importKey: "env.__indy_panic" }, { op: "unreachable" }, { op: "end" });
        break;
      }
      if (fn.assert) {
        emitExpression(expr.args[0], env, ctx, tools, state);
        body.push({ op: "i32.eqz" }, { op: "if", result: null });
        if (expr.args[1]) emitExpression(expr.args[1], env, ctx, tools, state, tyString());
        else {
          body.push({ op: "string.const", value: tools.intern("assertion failed") });
        }
        body.push({ op: "call_import", importKey: "env.__indy_panic" }, { op: "unreachable" }, { op: "end" });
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
            if (f32) body.push({ op: "f64.promote_f32" });
          }
          body.push({ op: "call_import", importKey: `indy:math.${fn.intOp.op.slice(3)}` });
          if (f32) body.push({ op: "f32.demote_f64" });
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
        body.push({ op: "select", type: width });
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
        const op = conversionOp(from.kind, fn.convert.kind);
        if (op && op !== "nop") body.push({ op });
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
          body.push({ op: "local.get", index });
          copyBack.push(index);
          continue;
        }
        emitExpression(expr.args[i], env, ctx, tools, state, param.type);
      }
      if (fn.extern && fn.crossesFn) {
        body.push({ op: "call", func: tools.boundary.adapter(fn, "extern") });
      } else if (fn.extern) {
        body.push({
          op: "call_import",
          importKey: `${fn.importModule}.${name}`,
        });
      } else {
        const target = fn.arena ?? name;
        body.push({ op: "call", func: target, index: tools.funcIndex.get(target) });
      }
      for (const index of copyBack.reverse()) body.push({ op: "local.set", index });
      break;
    }
    case "Unary": {
      const innerExpected = (expr.op === "-" || expr.op === "~") && isNumeric(t) ? t : null;
      if (expr.op === "-" && isInt(t)) {
        const op = `${wasmKind(t)}.const`;
        if (expr.expr.kind === "IntLit") {
          body.push({ op, value: integerLiteral(expr.expr, t, -1n) });
        } else {
          body.push({ op, value: isWide(t) ? 0n : 0 });
          emitExpression(expr.expr, env, ctx, tools, state, innerExpected);
          body.push({ op: `${wasmKind(t)}.sub` });
        }
        break;
      }
      emitExpression(expr.expr, env, ctx, tools, state, innerExpected);
      if (expr.op === "not") {
        body.push({ op: "i32.eqz" });
      } else if (expr.op === "-") {
        body.push({ op: `${t.kind}.neg` });
      } else if (expr.op === "~") {
        if (isWide(t)) body.push({ op: "i64.const", value: -1n });
        else body.push({ op: "i32.const", value: -1 });
        body.push({ op: isWide(t) ? "i64.xor" : "i32.xor" });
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
        body.push({ op: "ref.is_null" });
        if (expr.op === "!=") body.push({ op: "i32.eqz" });
        break;
      }
      if (expr.op === "and" || expr.op === "or") {
        emitExpression(expr.left, env, ctx, tools, state);
        if (expr.op === "or") body.push({ op: "i32.eqz" });
        body.push({ op: "if", result: "i32" });
        emitExpression(expr.right, env, ctx, tools, state);
        body.push({ op: "i32.eqz" }, { op: "i32.eqz" }, { op: "else" });
        body.push({ op: "i32.const", value: expr.op === "or" ? 1 : 0 }, { op: "end" });
        break;
      }
      if (expr.op === "+" && t.kind === "string") {
        emitStr(expr.left, env, ctx, tools, state);
        emitStr(expr.right, env, ctx, tools, state);
        body.push({ op: "call_import", importKey: "wasm:js-string.concat" });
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
        body.push({ op: vectorOperator(expr.op, t) });
        break;
      }
      if (lt.kind === "string" && rt.kind === "string" && expr.op !== "==" && expr.op !== "!=") {
        // compare gives -1, 0, or 1 in UTF-16 code unit order.
        body.push({ op: "call_import", importKey: "wasm:js-string.compare" }, { op: "i32.const", value: 0 });
        body.push({ op: numberOp(expr.op, tyI32()) });
        break;
      }
      if (lt.kind === "struct" && ctx.structs.get(lt.name)?.enum) {
        // Enums with values are equal when they are the same variant with equal values.
        emitValueEq(lt, ctx, tools, state);
        if (expr.op === "!=") body.push({ op: "i32.eqz" });
        break;
      }
      if (isRefType(lt)) {
        const kind = unwrapNullable(lt).kind;
        if (kind === "struct" || kind === "array" || kind === "func") body.push({ op: "ref.eq" });
        else body.push({ op: "call_import", importKey: "env.__indy_ref_eq" });
        if (expr.op === "!=") body.push({ op: "i32.eqz" });
        break;
      }
      body.push({ op: numberOp(expr.op, lt) });
      break;
    }
    case "IfExpr": {
      const result = t.kind === "void" ? null : t;
      if (result && tools.optimize && isCheap(expr.then) && isCheap(expr.else) && (isNumeric(t) || t.kind === "bool")) {
        // Both sides are cheap and cannot trap: compute both, pick one.
        emitExpression(expr.then, env, ctx, tools, state, t);
        emitExpression(expr.else, env, ctx, tools, state, t);
        emitExpression(expr.cond, env, ctx, tools, state);
        body.push({ op: "select", type: t });
        break;
      }
      emitExpression(expr.cond, env, ctx, tools, state);
      body.push({ op: "if", result });
      pushLabel(state, "if");
      emitExpression(expr.then, env, ctx, tools, state, result);
      if (expr.else) {
        body.push({ op: "else" });
        emitExpression(expr.else, env, ctx, tools, state, result);
      }
      body.push({ op: "end" });
      popLabel(state);
      break;
    }
    case "MatchExpr": {
      const subject = expr.subjectType;
      const result = t.kind === "void" ? null : t;
      const tmp = state.addLocal(`$match${state.locals.length}`, subject, true);
      emitExpression(expr.subject, env, ctx, tools, state);
      body.push({ op: "local.set", index: tmp });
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
        body.push({ op: "if", result });
        pushLabel(state, "if");
        opened++;
        value();
        body.push({ op: "else" });
      }
      if (!closed && result) body.push({ op: "unreachable" });
      for (let i = 0; i < opened; i++) {
        body.push({ op: "end" });
        popLabel(state);
      }
      break;
    }
    default:
      err(`cannot emit ${expr.kind}`, expr.span);
  }
  return t;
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
  return { op: "call_import", importKey: t.kind === "f32" ? "env.__indy_frem32" : "env.__indy_frem" };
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
    body.push({ op: `${width.kind}.${op}` });
    return;
  }
  if (op === "bswap") {
    // Wasm has no byte swap. Swap byte pairs with masks and rotates.
    const x = state.addLocal(`$bswap${state.locals.length}`, { kind }, true);
    if (kind === "i32") {
      body.push({ op: "local.tee", index: x }, { op: "i32.const", value: 0xff00ff00 | 0 }, { op: "i32.and" });
      body.push({ op: "i32.const", value: 8 }, { op: "i32.rotl" });
      body.push({ op: "local.get", index: x }, { op: "i32.const", value: 0x00ff00ff }, { op: "i32.and" });
      body.push({ op: "i32.const", value: 8 }, { op: "i32.rotr" }, { op: "i32.or" });
      return;
    }
    const swap = (mask, shift) => {
      body.push({ op: "local.set", index: x });
      body.push({ op: "local.get", index: x }, { op: "i64.const", value: shift }, { op: "i64.shr_u" });
      body.push({ op: "i64.const", value: mask }, { op: "i64.and" });
      body.push({ op: "local.get", index: x }, { op: "i64.const", value: mask }, { op: "i64.and" });
      body.push({ op: "i64.const", value: shift }, { op: "i64.shl" }, { op: "i64.or" });
    };
    swap(0x00ff00ff00ff00ffn, 8n);
    swap(0x0000ffff0000ffffn, 16n);
    body.push({ op: "i64.const", value: 32n }, { op: "i64.rotl" });
    return;
  }
  const sign = isUnsigned(width) ? "u" : "s";
  if (op === "min" || op === "max") {
    // Keep both operands, then pick one with a comparison.
    const a = state.addLocal(`$minmax_a${state.locals.length}`, { kind }, true);
    const b = state.addLocal(`$minmax_b${state.locals.length}`, { kind }, true);
    body.push({ op: "local.set", index: b }, { op: "local.set", index: a });
    body.push({ op: "local.get", index: a }, { op: "local.get", index: b });
    body.push({ op: "local.get", index: a }, { op: "local.get", index: b });
    body.push({ op: `${kind}.${op === "min" ? "lt" : "gt"}_${sign}` });
    body.push({ op: "select", type: { kind } });
    return;
  }
  if (op === "abs") {
    if (sign === "u") return;
    const x = state.addLocal(`$abs${state.locals.length}`, { kind }, true);
    const zero = { op: `${kind}.const`, value: kind === "i64" ? 0n : 0 };
    body.push({ op: "local.set", index: x });
    body.push(zero, { op: "local.get", index: x }, { op: `${kind}.sub` });
    body.push({ op: "local.get", index: x });
    body.push({ op: "local.get", index: x }, { ...zero }, { op: `${kind}.lt_s` });
    body.push({ op: "select", type: { kind } });
    return;
  }
  body.push({ op: `${kind}.${op}` });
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
  return t?.kind === "f32" ? { op: "f32.const", value: Math.fround(value) } : { op: "f64.const", value };
}

export function emitConstValue(c, tools, body) {
  const init = c.init;
  if (c.tableGid) {
    body.push({ op: "global.get", gid: c.tableGid });
    return;
  }
  if (init.kind === "IntLit") {
    body.push({ op: `${wasmKind(c.type)}.const`, value: integerLiteral(init, c.type) });
  } else if (init.kind === "FloatLit") body.push(floatConst(c.type, init.value));
  else if (init.kind === "BoolLit") body.push({ op: "i32.const", value: init.value ? 1 : 0 });
  else if (init.kind === "StringLit") {
    const text = init.parts.map((p) => p.value).join("");
    body.push({ op: "string.const", value: tools.intern(text) });
  } else if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "IntLit") {
    body.push({ op: `${wasmKind(c.type)}.const`, value: integerLiteral(init.expr, c.type, -1n) });
  } else if (init.kind === "Unary" && init.op === "-" && init.expr.kind === "FloatLit") {
    body.push(floatConst(c.type, -init.expr.value));
  } else err("bad const", c.span);
}

export function emitNull(nullableType, tools, body) {
  const inner = unwrapNullable(reprType(nullableType));
  if (inner.kind === "struct") {
    body.push({ op: "ref.null", heap: "struct", typeIdx: tools.ensureStructHeap(inner.name) });
  } else if (inner.kind === "array") {
    body.push({ op: "ref.null", heap: "array", typeIdx: tools.ensureArrayHeap(inner.element) });
  } else if (inner.kind === "func") {
    body.push({ op: "ref.null", heap: "struct", typeIdx: tools.ensureClosureHeap(inner).baseIdx });
  } else {
    body.push({ op: "ref.null", heap: "extern" });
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
  body.push({ op: "local.set", index: tmp });
  body.push({ op: "local.get", index: tmp });
  body.push({ op: "ref.is_null" });
  body.push({ op: "if", result: null });
  emitExpression(expr.right, env, ctx, tools, state, nullT);
  body.push({ op: "local.set", index: out });
  body.push({ op: "else" });
  body.push({ op: "local.get", index: tmp });
  body.push({ op: "local.set", index: out });
  body.push({ op: "end" });
  body.push({ op: "local.get", index: out });
  if (refNeedsInit(resultT)) {
    body.push({ op: "ref.as_non_null" });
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
    captures.push({ name, type: env.types.get(name), boxed: !!state.fnState?.boxedLocals?.has(index), index });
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
  body.push({ op: "ref.func", func: name });
  for (const c of captures) {
    if (c.boxed) body.push({ op: "local.get", index: c.index });
    else emitExpression({ kind: "Ident", name: c.name, span: expr.span }, env, ctx, tools, state, c.type);
  }
  body.push({ op: "struct.new", typeIdx: closureIdx });
}

/** A named function as a value: a closure around a small function that calls it. */
export function emitFunctionValue(fn, ft, tools, state) {
  const { baseIdx } = tools.ensureClosureHeap(ft);
  const name = tools.helper(`$fnref.${fn.name}`, [ft, ...ft.params], ft.ret, {
    sigKey: `sig:${typeName(ft)}`,
    build: (helperState) => {
      ft.params.forEach((_, i) => helperState.body.push({ op: "local.get", index: i + 1 }));
      if (fn.extern && fn.crossesFn) helperState.body.push({ op: "call", func: tools.boundary.adapter(fn, "extern") });
      else if (fn.extern) helperState.body.push({ op: "call_import", importKey: `${fn.importModule}.${fn.name}` });
      else helperState.body.push({ op: "call", func: fn.arena ?? fn.name });
    },
  });
  state.body.push({ op: "ref.func", func: name }, { op: "struct.new", typeIdx: baseIdx });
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
  body.push({ op: "global.get", gid: v.gid });
  if (v.nonNullRead) body.push({ op: "ref.as_non_null" });
}
