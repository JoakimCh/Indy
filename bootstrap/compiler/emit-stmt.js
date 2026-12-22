/** Wasm for statements: let, assignment, if, match, return, and calls expanded in place. */
import { SMALL } from "./optimize.js";
import { typeError as err, typeEquals, isAssignable, typeName, tyI32, isLinearView, memViewElementType, isNumeric, isInt, isWide, conversionHint, wasmKind, isNullable, asNullable, refNeedsInit, nullReps, storeValueType } from "./types.js";
import { libraryStruct, optionArg, NO_VALUE_HINT, checkIndex, checkMatch, enumOf, isCatchAll, matchIsExhaustive, indexMethod, freeNames, subscriptAsIndex, typeOfExpr, noteType } from "./check-expressions.js";
import { becomeMethodCall } from "./rewrite.js";
import { lookupName, moduleRecord, visibleMember } from "./resolve-names.js";
import { addValueLocal, boxTuple, pushGlobalGet, setValueLocal, unboxTuple } from "./emit-expr.js";
import { ARENA_MODULE } from "./arena.js";
import { STD_MODULE } from "./std.js";
import { assignableVar } from "./analyze.js";
import { emitArmTest, emitJumpMatch, jumpTable, withArm } from "./emit-enums.js";
import { boxType, branchDepth, emitExpression, floatRemainder, numberOp, popLabel, pushLabel } from "./emit-expr.js";
import { UNROLL_WHILE, emitForEach, emitForRange, emitPlainWhile, emitRotatedWhile, emitUnrolledWhile, hoistWhileInvariants } from "./emit-loops.js";
import { constValue, indexRange, emitMemViewAddr, emitMemViewStore, emitViewLoadAt, emitViewStoreAt, nonNegative } from "./emit-memory.js";
import { emitStr } from "./emit-text.js";
import { didYouMean } from "./suggest.js";
import { I } from "./ins.js";

/** The error for assigning to a name no let or mut made. */
function undeclared(name, env) {
  const locals = [...env.types.keys()].filter((n) => /^[A-Za-z_]\w*$/.test(n));
  return `cannot assign to '${name}': it is not declared. Write 'mut ${name} = ...' to make a variable${didYouMean(name, locals)}`;
}

export const UPDATE_BIN = {
  "+=": "+",
  "-=": "-",
  "*=": "*",
  "/=": "/",
  "%=": "%",
  "&=": "&",
  "|=": "|",
  "^=": "^",
  "<<=": "<<",
  ">>=": ">>",
  ">>>=": ">>>",
  "++": "+",
  "--": "-",
};

export function rejectConstTableWrite(target, env, ctx) {
  subscriptAsIndex(target, env, ctx);
  const object = target.object;
  let hit = null;
  if (object.kind === "Ident") hit = lookupName(object.name, env, ctx);
  else if (object.kind === "GlobalRef") {
    const c = ctx.globalNS?.consts.get(object.name);
    if (c) hit = { kind: "const", c };
  } else if (object.kind === "Member" && object.object.kind === "Ident") {
    const mod = moduleRecord(object.object.name, env, ctx);
    if (mod) hit = visibleMember(mod, object.name, ctx, object.span);
  }
  if (hit?.kind === "const" && hit.c.table) {
    err(`cannot write into const array '${hit.c.shortName ?? hit.c.name}'`, target.span);
  }
}

export function bindPlace(target, env, ctx, tools, state) {
  const { body, addLocal } = state;
  if (target.kind === "GlobalRef" || (target.kind === "Ident" && lookupName(target.name, env, ctx)?.kind === "var") || (target.kind === "Member" && target.object.kind === "Ident" && moduleRecord(target.object.name, env, ctx))) {
    const rec = assignableVar(target, env, ctx);
    return {
      type: rec.type,
      capture() {},
      load() {
        pushGlobalGet(body, rec);
      },
      store(val) {
        body.push(I.get(val));
        body.push(I.globalSet(rec.gid));
      },
    };
  }
  if (target.kind === "Member" && /^[0-9]+$/.test(target.name) && target.object.kind === "Ident" &&
      env.types.get(target.object.name)?.kind === "tuple") {
    // One value of a tuple local is a local of its own.
    const name = target.object.name;
    if (!state.mutableLocals.get(name)) err(notMutable(name, state.mutableLocals), target.span);
    const tupleT = env.types.get(name);
    const i = Number(target.name);
    if (i >= tupleT.elements.length) err(`a ${typeName(tupleT)} has fields .0 to .${tupleT.elements.length - 1}`, target.span);
    const index = state.localIndex.get(name) + i;
    return {
      type: tupleT.elements[i],
      capture() {},
      load() {
        body.push(I.get(index));
      },
      store(val) {
        body.push(I.get(val), I.set(index));
      },
    };
  }
  if (target.kind === "Ident") {
    const hit = lookupName(target.name, env, ctx);
    if (hit?.kind === "const") err(`cannot assign to const '${target.name}'`, target.span);
    if (!env.types.has(target.name)) err(undeclared(target.name, env), target.span);
    if (!state.mutableLocals.get(target.name)) {
      err(notMutable(target.name, state.mutableLocals), target.span);
    }
    const type = env.types.get(target.name);
    const index = state.localIndex.get(target.name);
    if (state.fnState?.boxedLocals?.has(index)) {
      const typeIdx = tools.ensureBoxHeap(type);
      return {
        type,
        capture() {},
        load() {
          body.push(I.get(index), I.field("struct.get", typeIdx, 0));
        },
        store(val) {
          body.push(I.get(index), I.get(val), I.field("struct.set", typeIdx, 0));
        },
      };
    }
    return {
      type,
      capture() {},
      load() {
        body.push(I.get(index));
      },
      store(val) {
        body.push(I.get(val));
        body.push(I.set(index));
      },
    };
  }
  if (target.kind === "Index") {
    rejectConstTableWrite(target, env, ctx);
    const objT = typeOfExpr(target.object, env, ctx, tools);
    if (isNullable(objT)) err("index through nullable requires if let or ??. Unwrap it or provide a fallback before indexing.", target.span);
    checkIndex(target.index, env, ctx, tools);
    if (isLinearView(objT)) {
      const type = memViewElementType(objT);
      let addr = -1;
      let offset = 0;
      return {
        type,
        capture() {
          addr = addLocal(`$addr${state.locals.length}`, tyI32(), true);
          offset = emitMemViewAddr(objT, target.object, target.index, env, ctx, tools, state);
          body.push(I.set(addr));
        },
        load() {
          emitViewLoadAt(objT, addr, body, offset);
        },
        store(val) {
          emitViewStoreAt(objT, addr, val, body, offset);
        },
      };
    }
    if (objT.kind !== "array") err("can only assign to array or memory view index", target.span);
    const type = objT.element;
    const typeIdx = tools.ensureArrayHeap(type);
    let obj = -1;
    let idx = -1;
    return {
      type,
      capture() {
        obj = addLocal(`$obj${state.locals.length}`, objT, true);
        emitExpression(target.object, env, ctx, tools, state);
        body.push(I.set(obj));
        idx = addLocal(`$idx${state.locals.length}`, tyI32(), true);
        emitExpression(target.index, env, ctx, tools, state);
        body.push(I.set(idx));
      },
      load() {
        body.push(I.get(obj));
        body.push(I.get(idx));
        body.push(I.typed("array.get", typeIdx));
      },
      store(val) {
        body.push(I.get(obj));
        body.push(I.get(idx));
        body.push(I.get(val));
        body.push(I.typed("array.set", typeIdx));
      },
    };
  }
  if (target.kind === "Member") {
    const objT = typeOfExpr(target.object, env, ctx, tools);
    if (isNullable(objT) || objT.kind !== "struct") err("bad field assign", target.span);
    const s = ctx.structs.get(objT.name);
    const fieldIdx = s.fields.findIndex((f) => f.name === target.name);
    if (fieldIdx < 0) err(`no field '${target.name}'`, target.span);
    if (s.enum) err(enumValueSet(s, target.name), target.span);
    const heap = tools.heapTypes[tools.ensureStructHeap(objT.name)];
    heap.fields[fieldIdx].mutable = true;
    const type = s.fields[fieldIdx].type;
    const typeIdx = tools.ensureStructHeap(objT.name);
    let obj = -1;
    return {
      type,
      capture() {
        obj = addLocal(`$obj${state.locals.length}`, objT, true);
        emitExpression(target.object, env, ctx, tools, state);
        body.push(I.set(obj));
      },
      load() {
        body.push(I.get(obj));
        body.push(I.field("struct.get", typeIdx, fieldIdx));
      },
      store(val) {
        body.push(I.get(obj));
        body.push(I.get(val));
        body.push(I.field("struct.set", typeIdx, fieldIdx));
      },
    };
  }
  err("invalid assignment target", target.span);
}

/**
 * m[k] += v on a struct is m.set(k, m.get(k) + v), with m and k worked out
 * once and kept in locals.
 */
export function emitIndexUpdate(stmt, objT, env, ctx, tools, state) {
  const { body } = state;
  for (const name of ["get", "set"]) {
    if (!indexMethod(objT, name, ctx)) err(`${typeName(objT)} has no ${name} method, so ${stmt.op} cannot update it`, stmt.span);
  }
  const hold = (expr, type) => {
    const name = `$at${state.locals.length}`;
    const index = state.addLocal(name, type, false);
    env.types.set(name, type);
    emitExpression(expr, env, ctx, tools, state, type);
    body.push(I.set(index));
    return { kind: "Ident", name, span: expr.span };
  };
  const object = hold(stmt.target.object, objT);
  const keyType = indexMethod(objT, "get", ctx).params[1]?.type ?? typeOfExpr(stmt.target.index, env, ctx, tools);
  // The key is held in a local first, so check it here, as the get call would.
  const keyGiven = typeOfExpr(stmt.target.index, env, ctx, tools, keyType);
  if (!isAssignable(keyGiven, keyType)) {
    err(`arg 0 expects ${typeName(keyType)}, got ${typeName(keyGiven)}${conversionHint(keyGiven, keyType)}`, stmt.target.index.span);
  }
  const key = hold(stmt.target.index, keyType);
  const current = becomeMethodCall({ span: stmt.span }, object, "get", [key]);
  const op = stmt.op === "++" ? "+" : stmt.op === "--" ? "-" : stmt.op.slice(0, -1);
  const value = stmt.op === "++" || stmt.op === "--" ? { kind: "IntLit", value: 1, span: stmt.span } : stmt.value;
  const update = { kind: "Binary", op, left: current, right: value, span: stmt.span };
  const call = becomeMethodCall({ span: stmt.span }, { ...object }, "set", [{ ...key }, update]);
  const t = typeOfExpr(call, env, ctx, tools);
  emitExpression(call, env, ctx, tools, state);
  if (t.kind !== "void") body.push(I.op("drop"));
}

export function emitUpdate(stmt, env, ctx, tools, state) {
  const { body, addLocal } = state;
  const bin = UPDATE_BIN[stmt.op];
  if (!bin) err(`unknown update ${stmt.op}`, stmt.span);
  if (stmt.target.kind === "Index") {
    const objT = typeOfExpr(stmt.target.object, env, ctx, tools);
    if (objT.kind === "struct" && !enumOf(objT, ctx)) return emitIndexUpdate(stmt, objT, env, ctx, tools, state);
  }
  const place = bindPlace(stmt.target, env, ctx, tools, state);
  place.capture();
  const placeT = place.type;

  if (stmt.op === "++" || stmt.op === "--") {
    if (!isNumeric(placeT)) err(`${stmt.op} expects a number`, stmt.span);
  } else if (stmt.op === "+=" && placeT.kind === "string") {
    const rt = typeOfExpr(stmt.value, env, ctx, tools);
    if (!isNumeric(rt) && rt.kind !== "string" && rt.kind !== "bool") {
      err("+= on string expects a string, number, or bool", stmt.span);
    }
  } else if (["&=", "|=", "^=", "<<=", ">>=", ">>>="].includes(stmt.op)) {
    if (!isInt(placeT)) err(`${stmt.op} expects an integer`, stmt.span);
    const rt = typeOfExpr(stmt.value, env, ctx, tools, placeT);
    if (!typeEquals(rt, placeT)) err(`${stmt.op} type mismatch: ${typeName(placeT)} and ${typeName(rt)}${conversionHint(rt, placeT)}`, stmt.span);
  } else {
    if (!isNumeric(placeT)) err(`${stmt.op} expects a number`, stmt.span);
    const rt = typeOfExpr(stmt.value, env, ctx, tools, placeT);
    if (!typeEquals(rt, placeT)) err(`${stmt.op} type mismatch: ${typeName(placeT)} and ${typeName(rt)}${conversionHint(rt, placeT)}`, stmt.span);
  }

  place.load();
  if (stmt.op === "++" || stmt.op === "--") {
    if (isWide(placeT)) body.push(I.i64(1n));
    else if (placeT.kind === "f64" || placeT.kind === "f32") body.push(I.num(`${placeT.kind}.const`, 1));
    else body.push(I.i32(1));
  } else if (stmt.op === "+=" && placeT.kind === "string") {
    emitStr(stmt.value, env, ctx, tools, state);
  } else {
    emitExpression(stmt.value, env, ctx, tools, state, isNumeric(placeT) ? placeT : null);
  }

  if (placeT.kind === "string") {
    body.push(I.callImport("wasm:js-string.concat"));
  } else if (bin === "%" && (placeT.kind === "f64" || placeT.kind === "f32")) {
    body.push(floatRemainder(placeT));
  } else {
    body.push(I.op(numberOp(bin, placeT)));
  }
  const val = addLocal(`$upd${state.locals.length}`, placeT, true);
  body.push(I.set(val));
  place.store(val);
}

/**
 * Emits a statement, and marks its instructions with its line, so a panic or
 * trap can say where it happened. The library's own lines are not marked:
 * its instructions count as the line that called it.
 */
export function emitStmt(stmt, ctxx) {
  const { body, ctx } = ctxx;
  const start = body.length;
  const result = emitStmtCode(stmt, ctxx);
  const line = stmt.span?.line;
  if (!line || ctx.currentModule === STD_MODULE || ctx.currentModule === ARENA_MODULE) return result;
  // Only the file's name: a module should not carry the path it was built in.
  const file = stmt.span.file ? stmt.span.file.split(/[\\/]/).pop() : null;
  const pos = { line, col: stmt.span.col, file };
  for (let i = start; i < body.length; i++) {
    if (body[i].pos === null) body[i].pos = pos;
  }
  return result;
}

export function emitStmtCode(stmt, ctxx) {
  const {
    body,
    env,
    ctx,
    tools,
    implicitResult,
    declared,
    expectedReturn,
    addLocal,
    localIndex,
    mutableLocals,
    typeExpr,
    emitExpr,
    checkBlock,
    labelStack,
    loops,
    hoisted,
    resolve,
    fnState,
  } = ctxx;
  const state = {
    fnState,
    addLocal,
    localIndex,
    locals: ctxx.locals,
    mutableLocals,
    body,
    labelStack,
    loops,
    hoisted,
  };

  switch (stmt.kind) {
    case "Let": {
      if (stmt.names) {
        // let (q, r) = divmod(a, b)
        const initT = typeExpr(stmt.init, stmt.hint);
        const n = stmt.names.length;
        if (initT.kind !== "tuple" || initT.elements.length !== n) {
          const mapHint = stmt.overMap && n === 2 ? `; a loop over a Map gives its keys, and for ${stmt.names.join(", ")} in ... gives each key with its value` : "";
          err(`${stmt.loopTuple ? "for" : "let"} (${stmt.names.join(", ")}) needs a tuple of ${n} values, got ${typeName(initT)}${mapHint}`, stmt.init.span);
        }
        emitExpr(stmt.init, initT);
        const indices = stmt.names.map((name, i) => {
          if (name === "_") return null;
          if (declared.has(name) || stmt.names.indexOf(name) !== i) err(`redeclaration of '${name}'`, stmt.span);
          const t = initT.elements[i];
          return addLocal(t.kind === "tuple" ? `$box${ctxx.locals.length}` : name, t, !!stmt.mutable, stmt.span);
        });
        for (let i = n - 1; i >= 0; i--) body.push(indices[i] === null ? I.op("drop") : I.set(indices[i]));
        stmt.names.forEach((name, i) => {
          if (name === "_") return;
          const t = initT.elements[i];
          if (t.kind === "tuple") {
            // A tuple in the tuple: one local per value, as for let t = ...
            body.push(I.get(indices[i]));
            unboxTuple(t, tools, state);
            const base = ctxx.locals.length;
            t.elements.forEach((e, j) => addLocal(`${name}.${j}`, e, !!stmt.mutable, stmt.span));
            for (let j = t.elements.length - 1; j >= 0; j--) body.push(I.set(base + j));
            localIndex.set(name, base);
            mutableLocals.set(name, !!stmt.mutable);
          }
          env.types.set(name, t);
          declared.add(name);
        });
        break;
      }
      if (declared.has(stmt.name)) err(`'${stmt.name}' is already declared in this block; give the new value its own name, or declare the first with mut and assign to it`, stmt.span);
      if (stmt.init.kind === "Lambda" && !env.types.has(stmt.name) && freeNames(stmt.init).has(stmt.name) && !lookupName(stmt.name, env, ctx)) {
        err(`a lambda cannot call itself by the name it is being given; write a named fn ${stmt.name}(...) instead`, stmt.init.span);
      }
      const annotation = stmt.type ? resolve(stmt.type) : (stmt.resolvedType ?? null);
      const initT = typeExpr(stmt.init, annotation);
      const t = annotation ?? initT;
      noteType(ctx, stmt.nameSpan, { name: stmt.name, type: typeName(t), decl: stmt.type ? "typed" : "let" });
      if (initT.kind === "void") err(`initializer must produce a value${stmt.init.kind === "Call" ? NO_VALUE_HINT : ""}`, stmt.init.span);
      if (stmt.type && !isAssignable(initT, t)) {
        // An array where a List is wanted: only a literal becomes one by itself.
        const listHint = t.kind === "struct" && t.name.startsWith("$std.List[") && initT.kind === "array"
          ? `. An array does not become a List by itself: ${stmt.init.kind === "Ident" ? stmt.init.name : "the array"}.to_list() copies it into one`
          : "";
        err(`'${stmt.name}' is declared ${typeName(t)}, but its value is ${typeName(initT)}${conversionHint(initT, t)}${listHint}`, stmt.span);
      }
      emitExpr(stmt.init, t);
      if (stmt.mutable && fnState.boxedNames.has(stmt.name) && t.kind !== "tuple") {
        // A lambda uses this variable: keep it in a box both can reach.
        body.push(I.typed("struct.new", tools.ensureBoxHeap(t)));
        const idx = addLocal(stmt.name, asNullable(boxType(t)), true, stmt.span);
        fnState.boxedLocals.add(idx);
        env.types.set(stmt.name, t);
        declared.add(stmt.name);
        body.push(I.set(idx));
        break;
      }
      if (t.kind === "tuple") {
        const base = ctxx.locals.length;
        t.elements.forEach((e, i) => addLocal(`${stmt.name}.${i}`, e, !!stmt.mutable, stmt.span));
        for (let i = t.elements.length - 1; i >= 0; i--) body.push(I.set(base + i));
        localIndex.set(stmt.name, base);
        mutableLocals.set(stmt.name, !!stmt.mutable);
        env.types.set(stmt.name, t);
        declared.add(stmt.name);
        break;
      }
      const idx = addLocal(stmt.name, t, !!stmt.mutable, stmt.span);
      if (tools.optimize && !stmt.mutable && (t.kind === "i32" || t.kind === "memview")) {
        const value = constValue(stmt.init, env, ctx, state);
        if (value !== null) fnState.constLocals.set(idx, value);
      }
      if (tools.optimize && !stmt.mutable && (t.kind === "i32" || t.kind === "i64") &&
          nonNegative(stmt.init, env, ctx, tools, state)) {
        fnState.nonNegLocals.add(idx);
      }
      // A let keeps the range of what it was bound to, as `let s = r * 16`
      // does for a counter r: then K[s + 15] can be proven in range.
      if (!stmt.mutable && t.kind === "i32") {
        const range = indexRange(stmt.init, env, ctx, state);
        if (range) fnState.rangeLocals.set(idx, range);
      }
      env.types.set(stmt.name, t);
      declared.add(stmt.name);
      body.push(I.set(idx));
      break;
    }
    case "Update": {
      subscriptAsIndex(stmt.target, env, ctx);
      emitUpdate(stmt, env, ctx, tools, state);
      break;
    }
    case "Assign": {
      if (stmt.target.kind === "TupleLit") {
        emitTupleAssign(stmt, ctxx, state);
        break;
      }
      if (stmt.target.kind === "Member" && /^[0-9]+$/.test(stmt.target.name) && stmt.target.object.kind === "Ident" &&
          env.types.get(stmt.target.object.name)?.kind === "tuple") {
        const name = stmt.target.object.name;
        if (!mutableLocals.get(name)) err(notMutable(name, mutableLocals), stmt.span);
        const ft = typeExpr(stmt.target);
        const vt = typeExpr(stmt.value, ft);
        if (!isAssignable(vt, ft)) err(`assign type mismatch: ${typeName(vt)} into ${typeName(ft)}${conversionHint(vt, ft)}`, stmt.span);
        emitExpr(stmt.value, ft);
        boxTuple(ft, tools, body);
        body.push(I.set(localIndex.get(name) + Number(stmt.target.name)));
        break;
      }
      subscriptAsIndex(stmt.target, env, ctx);
      if (stmt.target.kind === "GlobalRef" || (stmt.target.kind === "Ident" && lookupName(stmt.target.name, env, ctx)?.kind === "var") || (stmt.target.kind === "Member" && stmt.target.object.kind === "Ident" && moduleRecord(stmt.target.object.name, env, ctx))) {
        const rec = assignableVar(stmt.target, env, ctx);
        const vt = typeExpr(stmt.value, rec.type);
        if (!isAssignable(vt, rec.type)) err(`assign type mismatch: ${typeName(vt)} into ${typeName(rec.type)}${conversionHint(vt, rec.type)}`, stmt.span);
        emitExpr(stmt.value, rec.type);
        boxTuple(rec.type, tools, body);
        body.push(I.globalSet(rec.gid));
        break;
      }
      if (stmt.target.kind === "Ident") {
        const hit = lookupName(stmt.target.name, env, ctx);
        if (hit?.kind === "const") err(`cannot assign to const '${stmt.target.name}'`, stmt.span);
        if (!env.types.has(stmt.target.name)) err(undeclared(stmt.target.name, env), stmt.span);
        if (!mutableLocals.get(stmt.target.name)) {
          err(
            notMutable(stmt.target.name, mutableLocals),
            stmt.target.span ?? stmt.span
          );
        }
        const t = env.types.get(stmt.target.name);
        const vt = typeExpr(stmt.value, t);
        if (!isAssignable(vt, t)) err(`assign type mismatch: ${typeName(vt)} into ${typeName(t)}${conversionHint(vt, t)}`, stmt.span);
        if (fnState.boxedLocals.has(localIndex.get(stmt.target.name))) {
          body.push(I.get(localIndex.get(stmt.target.name)));
          emitExpr(stmt.value, t);
          body.push(I.field("struct.set", tools.ensureBoxHeap(t), 0));
          break;
        }
        emitExpr(stmt.value, t);
        if (t.kind === "tuple") {
          const base = localIndex.get(stmt.target.name);
          for (let i = t.elements.length - 1; i >= 0; i--) body.push(I.set(base + i));
          break;
        }
        body.push(I.set(localIndex.get(stmt.target.name)));
        break;
      }
      if (stmt.target.kind === "Index") {
        rejectConstTableWrite(stmt.target, env, ctx);
        const objT = typeExpr(stmt.target.object);
        if (isNullable(objT)) err("index through nullable requires if let or ??. Unwrap it or provide a fallback before indexing.", stmt.span);
        if (objT.kind === "struct" && !enumOf(objT, ctx)) {
          // xs[i] = v is xs.set(i, v).
          if (!indexMethod(objT, "set", ctx)) err(`${typeName(objT)} has no set method, so xs[i] = v cannot store into it`, stmt.span);
          const call = becomeMethodCall({ span: stmt.span }, stmt.target.object, "set", [stmt.target.index, stmt.value]);
          return emitStmt({ kind: "ExprStmt", expr: call, span: stmt.span }, { ...ctxx, implicitResult: false });
        }
        checkIndex(stmt.target.index, env, ctx, tools);
        if (isLinearView(objT)) {
          const el = memViewElementType(objT);
          // v[i] = n takes an i32 into a u8 view, as store_u8 does: the bits stored are the same.
          const vt = typeExpr(stmt.value, storeValueType(stmt.value, el));
          const sameBits = isInt(vt) && isInt(el) && wasmKind(vt) === wasmKind(el);
          if (!isAssignable(vt, el) && !sameBits) err(`index assign type mismatch: ${typeName(vt)} into ${typeName(el)}${conversionHint(vt, el)}`, stmt.span);
          emitMemViewStore(objT, stmt.target.object, stmt.target.index, stmt.value, env, ctx, tools, state);
          break;
        }
        if (objT.kind !== "array") err("can only assign to array or memory view index", stmt.span);
        const vt = typeExpr(stmt.value, objT.element);
        if (!isAssignable(vt, objT.element)) err(`index assign type mismatch: ${typeName(vt)} into ${typeName(objT.element)}${conversionHint(vt, objT.element)}`, stmt.span);
        const typeIdx = tools.ensureArrayHeap(objT.element);
        emitExpr(stmt.target.object);
        emitExpr(stmt.target.index);
        emitExpr(stmt.value, objT.element);
        boxTuple(objT.element, tools, body);
        body.push(I.typed("array.set", typeIdx));
        break;
      }
      if (stmt.target.kind === "Member") {
        const objT = typeExpr(stmt.target.object);
        if (isNullable(objT) || objT.kind !== "struct") err("bad field assign", stmt.span);
        const s = ctx.structs.get(objT.name);
        const fieldIdx = s.fields.findIndex((f) => f.name === stmt.target.name);
        if (fieldIdx < 0) err(`no field '${stmt.target.name}'`, stmt.span);
        if (s.enum) err(enumValueSet(s, stmt.target.name), stmt.target.span);
        if (libraryStruct(s, ctx)) {
          const short = s.template?.shortName ?? s.shortName;
          err(`${short}'s ${stmt.target.name} cannot be set; change a ${short} through its methods`, stmt.span);
        }
        const heap = tools.heapTypes[tools.ensureStructHeap(objT.name)];
        heap.fields[fieldIdx].mutable = true;
        const ft = s.fields[fieldIdx].type;
        const vt = typeExpr(stmt.value, ft);
        if (!isAssignable(vt, ft)) err(`field assign type mismatch: ${typeName(vt)} into ${typeName(ft)}${conversionHint(vt, ft)}`, stmt.span);
        emitExpr(stmt.target.object);
        emitExpr(stmt.value, ft);
        boxTuple(ft, tools, body);
        body.push(I.field("struct.set", tools.ensureStructHeap(objT.name), fieldIdx));
        break;
      }
      err("invalid assignment target", stmt.span);
      break;
    }
    case "Return": {
      if (stmt.value) {
        const t = typeExpr(stmt.value, expectedReturn);
        if (!isAssignable(t, expectedReturn)) {
          err(`return ${typeName(t)} but expected ${typeName(expectedReturn)}${conversionHint(t, expectedReturn)}`, stmt.span);
        }
        if (emitTailReturn(stmt.value, ctxx, state)) return true;
        if (emitBranchedReturn(stmt.value, ctxx, state)) return true;
        emitExpr(stmt.value, expectedReturn);
      } else if (expectedReturn.kind !== "void") {
        err("missing return value", stmt.span);
      }
      emitReturn(state);
      return true;
    }
    case "Break": {
      const loop = targetLoop(stmt, loops, "break", state);
      loop.hasBreak = true;
      body.push(I.br(branchDepth(state, loop.breakIdx)));
      break;
    }
    case "Continue": {
      const loop = targetLoop(stmt, loops, "continue", state);
      body.push(I.br(branchDepth(state, loop.continueIdx)));
      break;
    }
    case "ExprStmt": {
      if (emitWideAssertEq(stmt, ctxx, state)) break;
      const t = typeExpr(stmt.expr, implicitResult ? expectedReturn : null);
      if (implicitResult && isAssignable(t, expectedReturn)) {
        if (emitTailReturn(stmt.expr, ctxx, state)) return true;
        if (emitBranchedReturn(stmt.expr, ctxx, state)) return true;
        emitExpr(stmt.expr, expectedReturn);
        emitReturn(state);
        return true;
      }
      if (implicitResult && t.kind !== "void") {
        // The last line gives the function's result, but of another type.
        err(`this function gives ${typeName(expectedReturn)}, but its last line is ${typeName(t)}${conversionHint(t, expectedReturn)}`, stmt.expr.span ?? stmt.span);
      }
      emitExpr(stmt.expr, implicitResult ? expectedReturn : null);
      if (t.kind === "tuple") t.elements.forEach(() => body.push(I.op("drop")));
      else if (t.kind !== "void") body.push(I.op("drop"));
      // panic(...) does not come back, so nothing after it needs a value.
      if (stmt.expr.kind === "Call" && stmt.expr.callee.kind === "Ident" && lookupName(stmt.expr.callee.name, env, ctx)?.fn?.name === "panic") return true;
      break;
    }
    case "If": {
      if (typeExpr(stmt.cond).kind !== "bool") err("if condition must be bool", stmt.cond.span);
      emitExpr(stmt.cond);
      body.push(I.if(null));
      pushLabel(state, "if");
      // The last statement of a function can be an indented if: each
      // branch's last line then gives the function's result.
      const thenReturns = checkBlock(stmt.thenBlock, expectedReturn, [], implicitResult);
      body.push(I.else());
      const elseReturns = emitElse(stmt.elseBlock, ctxx);
      body.push(I.end());
      popLabel(state);
      if (stmt.cond.kind === "BoolLit") return stmt.cond.value ? thenReturns : elseReturns;
      return thenReturns && elseReturns;
    }
    case "IfLet": {
      const initT = typeExpr(stmt.init);
      // if let x = value, with a T?: the match on Some(x).
      if (optionArg(initT, ctx)) {
        const span = stmt.span;
        const arms = [
          { kind: "MatchArm", patterns: [{ kind: "variant", name: "Some", bindings: [stmt.name], span }], guard: null, body: stmt.thenBlock, span },
          { kind: "MatchArm", patterns: [{ kind: "wildcard" }], guard: null, body: stmt.elseBlock ?? { kind: "Block", stmts: [], span }, span },
        ];
        const init = stmt.init;
        for (const k of Object.keys(stmt)) delete stmt[k];
        Object.assign(stmt, { kind: "Match", expr: init, arms, span });
        return emitStmt(stmt, ctxx);
      }
      if (!isNullable(initT)) err(`if let expects an Option or a nullable value, got ${typeName(initT)}`, stmt.init.span);
      const inner = initT.inner;
      const tmp = addLocal(`$iflet${ctxx.locals.length}`, initT, true);
      emitExpr(stmt.init, initT);
      body.push(I.set(tmp));
      body.push(I.get(tmp));
      body.push(I.op("ref.is_null"));
      body.push(I.op("i32.eqz"));
      body.push(I.if(null));
      pushLabel(state, "if");
      const saved = saveBinding(env, localIndex, mutableLocals, stmt.name);
      const bindStorage =
        refNeedsInit(inner) ? asNullable(inner) : inner;
      const bindIdx = addLocal(stmt.name, bindStorage, false, stmt.span);
      env.types.set(stmt.name, inner);
      body.push(I.get(tmp));
      body.push(I.set(bindIdx));
      const thenReturns = checkBlock(stmt.thenBlock, expectedReturn, [stmt.name], implicitResult);
      restoreBinding(env, localIndex, mutableLocals, stmt.name, saved);
      body.push(I.else());
      const elseReturns = emitElse(stmt.elseBlock, ctxx);
      body.push(I.end());
      popLabel(state);
      return thenReturns && elseReturns;
    }
    case "While": {
      checkLabel(stmt, loops);
      const hoisted = tools.optimize ? hoistWhileInvariants(stmt, state, env, ctx, tools) : [];
      if (typeExpr(stmt.cond).kind !== "bool") err("while condition must be bool", stmt.cond.span);
      const forget = () => hoisted.forEach((e) => state.hoisted.delete(e));
      if (tools.optimize && UNROLL_WHILE && emitUnrolledWhile(stmt, ctxx, state)) {
        forget();
        break;
      }
      const loop = tools.optimize ? emitRotatedWhile(stmt, ctxx, state) : emitPlainWhile(stmt, ctxx, state);
      forget();
      return stmt.cond.kind === "BoolLit" && stmt.cond.value && !loop.hasBreak;
    }
    case "For": {
      checkLabel(stmt, loops);
      if (stmt.header.kind === "range") {
        emitForRange(stmt, ctxx, state);
      } else {
        emitForEach(stmt, ctxx, state);
      }
      break;
    }
    case "Match": {
      const subject = checkMatch(stmt, env, ctx, tools);
      const tmp = addValueLocal(state, `$match${ctxx.locals.length}`, subject, true);
      emitExpr(stmt.expr);
      setValueLocal(tmp, subject, body);
      const plan = jumpTable(stmt.arms, subject, ctx);
      if (plan) {
        let armsReturn = true;
        emitJumpMatch(plan, tmp, subject, null, ctx, tools, state, (arm) => {
          // (Not &&=: every arm is emitted, whatever the ones before did.)
          const returns = withArm(arm, tmp, subject, env, ctx, tools, state, () => checkBlock(arm.body, expectedReturn, [], implicitResult));
          armsReturn &&= returns;
        });
        return armsReturn && matchIsExhaustive(stmt.arms, subject, ctx);
      }
      body.push(I.block());
      pushLabel(state, "match");
      let armsReturn = true;
      for (const arm of stmt.arms) {
        const always = !arm.guard && arm.patterns.some(isCatchAll);
        if (always) {
          const returns = withArm(arm, tmp, subject, env, ctx, tools, state, () => checkBlock(arm.body, expectedReturn, [], implicitResult));
          armsReturn &&= returns;
          body.push(I.br(0));
          break;
        }
        emitArmTest(arm, tmp, subject, env, ctx, tools, state);
        body.push(I.if(null));
        pushLabel(state, "if");
        const returns = withArm(arm, tmp, subject, env, ctx, tools, state, () => checkBlock(arm.body, expectedReturn, [], implicitResult));
        armsReturn &&= returns;
        body.push(I.br(1)); // exit match
        body.push(I.end());
        popLabel(state);
      }
      body.push(I.end());
      popLabel(state);
      return armsReturn && matchIsExhaustive(stmt.arms, subject, ctx);
    }
    default:
      err(`unknown stmt ${stmt.kind}`, stmt.span);
  }
}

// Calls to a function with mut parameters are expanded in place when
// optimizing and the body is small; otherwise they are real calls.
export const MUT_EXPAND_MAX_NODES = 400;

export function expandsAtCall(fn, state, tools) {
  if (fn.inline) return true;
  if (!fn.hasMut || !tools.optimize) return false;
  const { fnState } = state;
  if (fnState.self === fn.name || fnState.inlining.includes(fn.name)) return false;
  fn.nodeCount ??= countNodes(fn.node.body);
  if (!tools.small) return fn.nodeCount <= MUT_EXPAND_MAX_NODES;
  // A build that favors small code still expands a small one in a loop.
  const inLoop = state.loops.length > 0 || fnState.inLoop;
  return fn.nodeCount <= (inLoop ? SMALL.loopMutExpandNodes : SMALL.mutExpandNodes);
}

// A call that passes a lambda straight to a small function is expanded in
// place when optimizing, and each call of the lambda becomes its body: no
// closure and no indirect call. The function may only call the parameter.
export const LAMBDA_EXPAND_MAX_NODES = 300;

export function inlinableLambdas(fn, call, receiver, state, tools) {
  if (!tools.optimize || !state.fnState || !fn.node?.body || fn.extern || fn.builtin) return null;
  const { fnState } = state;
  if (!call.args.some((arg) => arg.kind === "Lambda" || (arg.kind === "Ident" && fnState.inlineLambdas?.has(state.localIndex.get(arg.name))))) return null;
  if (fnState.self === fn.name || fnState.inlining.includes(fn.name)) return null;
  fn.nodeCount ??= countNodes(fn.node.body);
  if (fn.nodeCount > (tools.small ? SMALL.lambdaExpandNodes : LAMBDA_EXPAND_MAX_NODES)) return null;
  const offset = receiver ? 1 : 0;
  const names = new Set();
  const isLambda = (arg) => arg.kind === "Lambda" || (arg.kind === "Ident" && fnState.inlineLambdas?.has(state.localIndex.get(arg.name)));
  call.args.forEach((arg, i) => {
    const param = fn.params[i + offset];
    if (isLambda(arg) && !param.mutable && param.type.kind === "func" && onlyCalled(fn.node.body, param.name)) names.add(param.name);
  });
  return names.size ? names : null;
}

/**
 * True if name is called in block, and otherwise only passed straight to
 * another call: never stored or used by a lambda, and never declared again.
 * (A lambda that is never called is compiled on its own, so it is checked.)
 */
export function onlyCalled(block, name) {
  let ok = true;
  let called = false;
  const visit = (node, callOperand = false) => {
    if (!ok || !node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((x) => visit(x, callOperand));
    // Passed on, it is either expanded there too or made into a closure: checked either way.
    if (node.kind === "Ident" && node.name === name) {
      if (callOperand) called = true;
      else ok = false;
    }
    if (node.kind === "Lambda" && freeNames(node).has(name)) ok = false;
    // Anything else with the name (a let, a loop variable, a binding) may hide it; play safe.
    if (node.kind !== "Ident" && node.kind !== "Member" && (node.name === name || node.indexName === name || node.bindings?.includes(name))) ok = false;
    for (const [key, value] of Object.entries(node)) {
      if (key === "span" || !value || typeof value !== "object") continue;
      visit(value, node.kind === "Call" && (key === "callee" || key === "args"));
    }
  };
  visit(block);
  return ok && called;
}

export function countNodes(node) {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) return node.reduce((n, x) => n + countNodes(x), 0);
  let n = node.kind ? 1 : 0;
  for (const [key, value] of Object.entries(node)) {
    if (key !== "span" && value && typeof value === "object") n += countNodes(value);
  }
  return n;
}

export function mutArgLocal(arg, fn, taken, state) {
  const local = arg.target.name;
  if (state.fnState?.boxedLocals?.has(state.localIndex.get(local))) {
    err(`'${local}' is used by a lambda, so it cannot be passed as mut; copy it into another local first`, arg.span);
  }
  if (!state.mutableLocals.get(local)) {
    err(notMutable(local, state.mutableLocals), arg.target.span);
  }
  const index = state.localIndex.get(local);
  if (taken.includes(index)) err(`'${local}' is passed to two mut parameters of ${fn.shortName || fn.name}`, arg.span);
  return index;
}

/** `(a, b) = (b, a)`: the right side is computed in full, then stored. */
/** Why a name cannot be assigned: a loop's own variable, or a let. */
export function notMutable(name, mutableLocals) {
  if (mutableLocals?.get(name) === null) {
    return `'${name}' is the for loop's variable, which the loop sets each time round; copy it to change it (mut j = ${name}), or count with while`;
  }
  return `'${name}' is not mutable — did you mean \`mut ${name}\`?`;
}

export function emitTupleAssign(stmt, ctxx, state) {
  const { env, body, typeExpr, emitExpr, mutableLocals, localIndex } = ctxx;
  const targets = stmt.target.elements;
  if (targets.some((tg) => tg.kind !== "Ident")) {
    // (xs[i], xs[j]) = (xs[j], xs[i]): the values into hidden locals first,
    // then each place in turn, as one assignment each.
    for (const tg of targets) {
      if (!["Ident", "Member", "Index"].includes(tg.kind)) err("each place in (a, b) = ... must be a mut local, a field, an element or _", tg.span);
    }
    const skip = (tg) => tg.kind === "Ident" && tg.name === "_";
    // Each place's type, for the values' hint, from a copy: reading xs[i]
    // turns it into a call to get, and the place itself is set later.
    const types = targets.map((tg) => (skip(tg) ? null : typeExpr(structuredClone(tg))));
    const names = targets.map((tg, i) => (skip(tg) ? "_" : `tuple.${state.locals.length}.${i}`));
    const hint = types.every(Boolean) ? { kind: "tuple", elements: types } : undefined;
    emitStmt({ kind: "Let", name: null, names, init: stmt.value, hint, mutable: false, span: stmt.span }, ctxx);
    targets.forEach((tg, i) => {
      if (!skip(tg)) emitStmt({ kind: "Assign", target: tg, value: { kind: "Ident", name: names[i], span: tg.span }, span: tg.span }, ctxx);
    });
    return;
  }
  const types = targets.map((tg) => {
    if (tg.kind !== "Ident") err("each place in (a, b) = ... must be a mut local or _", tg.span);
    if (tg.name === "_") return null;
    if (!env.types.has(tg.name)) err(undeclared(tg.name, env), tg.span);
    if (!mutableLocals.get(tg.name)) err(notMutable(tg.name, mutableLocals), tg.span);
    return env.types.get(tg.name);
  });
  const hint = types.every(Boolean) ? { kind: "tuple", elements: types } : null;
  const vt = typeExpr(stmt.value, hint);
  if (vt.kind !== "tuple" || vt.elements.length !== targets.length) {
    err(`assigning ${targets.length} places needs a tuple of ${targets.length} values, got ${typeName(vt)}`, stmt.value.span);
  }
  types.forEach((t, i) => {
    if (t && !isAssignable(vt.elements[i], t)) err(`assign type mismatch: ${typeName(vt.elements[i])} into ${typeName(t)}`, targets[i].span);
  });
  emitExpr(stmt.value, hint ?? vt);
  for (let i = targets.length - 1; i >= 0; i--) {
    const index = types[i] ? localIndex.get(targets[i].name) : null;
    if (index !== null && state.fnState?.boxedLocals?.has(index)) {
      // A variable a lambda shares: through its box.
      const held = state.addLocal(`$val${state.locals.length}`, types[i], true);
      body.push(I.set(held), I.get(index), I.get(held));
      body.push(I.field("struct.set", ctxx.tools.ensureBoxHeap(types[i]), 0));
      continue;
    }
    if (index !== null && types[i].kind === "tuple") {
      // A tuple local takes the values in the box, one local each.
      const held = state.addLocal(`$val${state.locals.length}`, types[i], true);
      body.push(I.set(held), I.get(held));
      unboxTuple(types[i], ctxx.tools, state);
      for (let j = types[i].elements.length - 1; j >= 0; j--) body.push(I.set(index + j));
      continue;
    }
    body.push(index !== null ? I.set(index) : I.op("drop"));
  }
}

/** The type both sides of assert_eq share. */
export function assertEqType(expr, env, ctx, tools) {
  if (expr.args.length !== 2) err("assert_eq takes the actual value and the expected one", expr.span);
  let t = typeOfExpr(expr.args[0], env, ctx, tools);
  const other = typeOfExpr(expr.args[1], env, ctx, tools, t);
  if (t.kind === "i32" && isInt(other) && expr.args[0].kind === "IntLit") t = other;
  if (!typeEquals(t, other)) err(`assert_eq compares two values of one type, got ${typeName(t)} and ${typeName(other)}${conversionHint(other, t)}`, expr.span);
  return t;
}

/** A number, bool, string or plain enum: assert_eq compares these in place. */
export function plainAssertType(t) {
  return isNumeric(t) || t.kind === "bool" || t.kind === "string" || t.kind === "enum";
}

/**
 * assert_eq on a tuple, a List, an Option and the rest that == compares:
 * the two values into hidden locals, then `if actual != expected` panics
 * with both, so the comparison and the text are those of == and print.
 */
function emitWideAssertEq(stmt, ctxx, state) {
  const call = stmt.expr;
  if (call.kind !== "Call" || call.callee.kind !== "Ident" || call.callee.name !== "assert_eq") return false;
  if (ctxx.env.types.has("assert_eq")) return false;
  const t = assertEqType(call, ctxx.env, ctxx.ctx, ctxx.tools);
  if (plainAssertType(t)) return false;
  if (t.kind === "func") err(`assert_eq cannot compare functions: ${typeName(t)} has no ==`, call.span);
  const span = call.span;
  const n = state.locals.length;
  const [actual, expected] = ["actual", "expected"].map((which, i) => {
    const name = `assert.${n}.${which}`;
    emitStmt({ kind: "Let", name, init: call.args[i], resolvedType: t, mutable: false, span }, ctxx);
    return () => ({ kind: "Ident", name, span });
  });
  const text = (value) => ({ kind: "text", value });
  const message = { kind: "StringLit", parts: [text("expected "), { kind: "expr", value: expected() }, text(", got "), { kind: "expr", value: actual() }], span };
  const panic = { kind: "ExprStmt", expr: { kind: "Call", callee: { kind: "Ident", name: "panic", span }, args: [message], span }, span };
  const cond = { kind: "Binary", op: "!=", left: actual(), right: expected(), span };
  emitStmt({ kind: "If", cond, thenBlock: { kind: "Block", stmts: [panic], span }, elseBlock: null, span }, ctxx);
  return true;
}

/** A call to a std library function; lowering adds the function when used. */
export function stdCall(name) {
  return I.call(`${STD_MODULE}.${name}`);
}

/** The value, if any, is on the stack. */
export function emitReturn(state) {
  const target = state.fnState?.inlineReturn;
  if (!target) {
    const tail = state.fnState?.tail;
    if (tail?.acc != null) {
      state.body.push(I.get(tail.acc), I.op(tail.wasmOp));
    }
    for (const index of state.fnState?.mutResults ?? []) state.body.push(I.get(index));
    state.body.push(I.op("return"));
    return;
  }
  if (target.result !== null) {
    for (const index of [...target.result].reverse()) state.body.push(I.set(index));
  }
  state.body.push(I.br(branchDepth(state, target.labelIdx)));
}

// Associative, commutative integer operators an accumulator can collect.
export const ACC_OPS = { "+": "add", "*": "mul", "&": "and", "|": "or", "^": "xor" };

export const ACC_IDENTITY = { "+": 0, "*": 1, "&": -1, "|": 0, "^": 0 };

export function selfCallOf(expr, self, ctx) {
  if (expr?.kind !== "Call" || expr.callee.kind !== "Ident") return null;
  const hit = lookupName(expr.callee.name, null, ctx);
  return hit?.kind === "func" && hit.fn === self && expr.args.every((a) => a.kind !== "MutArg") ? expr : null;
}

/** Only literals, names, and arithmetic: nothing a call could change or observe. */
export function isPlainValue(node) {
  if (!node) return false;
  switch (node.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "Ident":
      return true;
    case "Unary":
      return isPlainValue(node.expr);
    case "Binary":
      return node.op !== "/" && node.op !== "%" && isPlainValue(node.left) && isPlainValue(node.right);
    default:
      return false;
  }
}

export function hasMutArg(node) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(hasMutArg);
  if (node.kind === "MutArg") return true;
  return Object.entries(node).some(([k, v]) => k !== "span" && hasMutArg(v));
}

/**
 * How a returned expression ends in a self call: { call } for a plain tail
 * call, or { call, other, op } when the other operand of + * & | ^ can go
 * into an accumulator first. Evaluation order must not change:
 * `other op self(args)` already evaluates other first, and in
 * `self(args) op other`, other may only read locals and literals, which the
 * call cannot change.
 */
export function tailShape(expr, self, ctx) {
  if (selfCallOf(expr, self, ctx)) return { call: expr };
  if (expr?.kind !== "Binary" || !Object.hasOwn(ACC_OPS, expr.op)) return null;
  const right = selfCallOf(expr.right, self, ctx);
  if (right) return { call: right, other: expr.left, op: expr.op };
  const left = selfCallOf(expr.left, self, ctx);
  if (left && isPlainValue(expr.right) && !hasMutArg(left)) return { call: left, other: expr.right, op: expr.op };
  return null;
}

export function planTailRecursion(fn, self, returnType, ctx) {
  if (!self || returnType.kind === "void" || fn.params.some((p) => p.mutable)) return null;
  const saved = ctx.currentModule;
  ctx.currentModule = fn.moduleName || ctx.entryModule;
  const shapes = [];
  const visit = (stmts, last) => {
    stmts.forEach((st, i) => {
      if (st.kind === "Return" && st.value) shapes.push(...tailLeaves(st.value).map((e) => tailShape(e, self, ctx)));
      if (last && i === stmts.length - 1 && st.kind === "ExprStmt") shapes.push(...tailLeaves(st.expr).map((e) => tailShape(e, self, ctx)));
      // The branches of an if or match that ends the function end it too.
      const ends = last && i === stmts.length - 1 && (st.kind === "If" || st.kind === "IfLet" || st.kind === "Match");
      for (const b of [st.thenBlock, st.elseBlock, st.body, ...(st.arms ?? []).map((a) => a.body)]) {
        if (b) visit(b.kind === "Block" ? b.stmts : [b], ends && b !== st.body);
      }
    });
  };
  visit(fn.body.stmts, true);
  ctx.currentModule = saved;
  const found = shapes.filter(Boolean);
  if (!found.length) return null;
  const ops = new Set(found.filter((s) => s.op).map((s) => s.op));
  if (ops.size > 1) return null;
  const op = ops.size ? [...ops][0] : null;
  if (op && !isInt(returnType)) return null;
  return { self, op, wasmOp: op ? `${wasmKind(returnType)}.${ACC_OPS[op]}` : null };
}

/** The values a returned expression can end in: each side of `if c then a else b`, nested. */
export function tailLeaves(expr) {
  return expr?.kind === "IfExpr" && expr.else ? [...tailLeaves(expr.then), ...tailLeaves(expr.else)] : [expr];
}

/** Emit a planned tail call as a jump. False when expr has another shape. */
export function emitTailReturn(expr, ctxx, state) {
  const tail = state.fnState?.tail;
  if (!tail || state.fnState.inlineReturn) return false;
  if (expr.kind === "IfExpr" && expr.else && tailLeaves(expr).length > 1) {
    // `if b == 0 then a else gcd(b, a % b)`: each side returns on its own,
    // so the side that calls itself can jump instead.
    const fits = (e) => {
      const shape = tailShape(e, tail.self, ctxx.ctx);
      return shape && (!shape.op || shape.op === tail.op);
    };
    if (!tailLeaves(expr).some(fits)) return false;
    ctxx.typeExpr(expr, ctxx.expectedReturn);
    const side = (value) => {
      if (emitTailReturn(value, ctxx, state)) return;
      ctxx.emitExpr(value, ctxx.expectedReturn);
      emitReturn(state);
    };
    ctxx.emitExpr(expr.cond);
    state.body.push(I.if(null));
    pushLabel(state, "if");
    side(expr.then);
    state.body.push(I.else());
    side(expr.else);
    state.body.push(I.end());
    popLabel(state);
    state.body.push(I.op("unreachable"));
    return true;
  }
  const shape = tailShape(expr, tail.self, ctxx.ctx);
  if (!shape || (shape.op && shape.op !== tail.op)) return false;
  const { body } = state;
  ctxx.typeExpr(expr, ctxx.expectedReturn);
  if (shape.op) {
    ctxx.emitExpr(shape.other, ctxx.expectedReturn);
    body.push(I.get(tail.acc), I.op(tail.wasmOp), I.set(tail.acc));
  }
  const temps = shape.call.args.map((arg, i) => {
    const { type } = tail.params[i];
    const index = state.addLocal(`$tailArg${state.locals.length}`, type, true);
    ctxx.emitExpr(arg, type);
    body.push(I.set(index));
    return index;
  });
  temps.forEach((index, i) => {
    body.push(I.get(index), I.set(tail.params[i].index));
  });
  body.push(I.br(branchDepth(state, tail.labelIdx)));
  return true;
}

/**
 * return if c then Some(x) else None: each side returns on its own, so the
 * struct each one makes goes straight out. Once the function is expanded
 * into its caller, the optimizer can then keep the fields in locals.
 */
export function emitBranchedReturn(expr, ctxx, state) {
  const { tools, ctx } = ctxx;
  if (!tools.optimize || expr.kind !== "IfExpr" || !expr.else) return false;
  const t = ctxx.typeExpr(expr, ctxx.expectedReturn);
  const def = t.kind === "struct" ? ctx.structs.get(t.name) : null;
  if (!def?.enum || def.unitEnum || nullReps.has(def.name)) return false;
  const { body } = state;
  const side = (value) => {
    if (emitTailReturn(value, ctxx, state) || emitBranchedReturn(value, ctxx, state)) return;
    ctxx.emitExpr(value, ctxx.expectedReturn);
    emitReturn(state);
  };
  ctxx.emitExpr(expr.cond);
  body.push(I.if(null));
  pushLabel(state, "if");
  side(expr.then);
  body.push(I.else());
  side(expr.else);
  body.push(I.end());
  popLabel(state);
  body.push(I.op("unreachable"));
  return true;
}

export function emitElse(block, ctxx) {
  if (!block) return false;
  if (block.kind === "Block") return ctxx.checkBlock(block, ctxx.expectedReturn, [], ctxx.implicitResult);
  return emitStmt(block, ctxx);
}

/** The error for setting a value an enum's variants share. */
function enumValueSet(s, name) {
  const short = s.template?.shortName ?? s.shortName;
  return `an enum's values cannot change: make a new ${short} with another ${name}`;
}

export function saveBinding(env, localIndex, mutableLocals, name) {
  return {
    had: env.types.has(name),
    type: env.types.has(name) ? env.types.get(name) : null,
    local: localIndex.has(name) ? localIndex.get(name) : null,
    mut: mutableLocals.has(name) ? mutableLocals.get(name) : null,
  };
}

export function restoreBinding(env, localIndex, mutableLocals, name, saved) {
  if (saved.had) {
    env.types.set(name, saved.type);
    localIndex.set(name, saved.local);
    mutableLocals.set(name, saved.mut);
  } else {
    env.types.delete(name);
    localIndex.delete(name);
    mutableLocals.delete(name);
  }
}

/** The loop a break or continue leaves: the innermost, or the one it names. */
function targetLoop(stmt, loops, word, state) {
  if (!loops.length && state?.fnState?.inLambda) {
    err(`${word} cannot leave a lambda: its body is a function of its own, so the loops around it are out of reach; return from the lambda instead`, stmt.span);
  }
  if (!loops.length) err(`${word} outside loop`, stmt.span);
  if (!stmt.label) return loops[loops.length - 1];
  const loop = loops.findLast((l) => l.label === stmt.label);
  if (!loop) {
    const names = loops.filter((l) => l.label).map((l) => `'${l.label}'`);
    err(`no loop named '${stmt.label}' around this ${word}${names.length ? `; the loops here are named ${names.join(", ")}` : ""}`, stmt.labelSpan ?? stmt.span);
  }
  return loop;
}

/** A loop's name must differ from the loops around it. */
function checkLabel(stmt, loops) {
  if (stmt.label && loops.some((l) => l.label === stmt.label)) err(`a loop around this one is already named '${stmt.label}'`, stmt.labelSpan ?? stmt.span);
}
