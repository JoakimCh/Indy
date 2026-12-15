/**
 * Tail calls. A call whose result is the function's own result, with
 * nothing left to do after it, becomes `return_call` (or `return_call_ref`
 * through a function value): the caller's frame is dropped before the
 * callee runs, so mutual recursion and recursion through function values
 * run in constant stack. Runs last, on the finished instructions.
 */

import { Ins, OP } from "./ins.js";

const BLOCK = OP["block"];
const LOOP = OP["loop"];
const IF = OP["if"];
const ELSE = OP["else"];
const END = OP["end"];
const BR = OP["br"];
const RETURN = OP["return"];
const LOCAL_GET = OP["local.get"];
const LOCAL_SET = OP["local.set"];
const CALL = OP["call"];
const CALL_REF = OP["call_ref"];
const RETURN_CALL = OP["return_call"];
const RETURN_CALL_REF = OP["return_call_ref"];
const OPENS = new Set([BLOCK, LOOP, IF]);

/**
 * Where control goes from each instruction that leaves a construct: for an
 * `else`, the `end` of its `if`; for a `br`, the `end` of the block it
 * leaves (null for a loop, which a `br` jumps back to).
 */
function jumps(body) {
  const target = new Map();
  const open = [];
  body.forEach((ins, i) => {
    if (OPENS.has(ins.op)) open.push({ op: ins.op, waiting: [] });
    else if (ins.op === ELSE) open.at(-1).waiting.push(i);
    else if (ins.op === BR) {
      const frame = open[open.length - 1 - ins.a];
      if (!frame) return;
      if (frame.op === LOOP) target.set(i, null);
      else frame.waiting.push(i);
    } else if (ins.op === END) {
      const frame = open.pop();
      if (frame) for (const from of frame.waiting) target.set(from, i);
    }
  });
  return target;
}

/**
 * For each position p, whether running from just before instruction p
 * returns from the function with whatever is on the stack, doing nothing
 * else: p is past the end, or there is a `return`, an `end`, an `else`, or
 * a `br` out of a block, from which the same holds.
 */
function exitsFrom(body, target) {
  const exits = new Array(body.length + 1).fill(false);
  exits[body.length] = true;
  // Going backwards, where an `else` or a `br` goes is always already done.
  for (let p = body.length - 1; p >= 0; p--) {
    const op = body[p].op;
    if (op === RETURN) exits[p] = true;
    else if (op === END) exits[p] = exits[p + 1];
    else if (op === ELSE || op === BR) {
      const end = target.get(p);
      exits[p] = end != null && exits[end + 1];
    }
  }
  return exits;
}

/**
 * Whether running from p returns the value in local `index`, doing nothing
 * else on the way: the inliner leaves a call's result in a local and
 * branches to where the local is read and returned.
 */
function returnsLocal(body, p, index, target, exits) {
  while (p < body.length) {
    const ins = body[p];
    if (ins.op === LOCAL_GET) return ins.a === index && exits[p + 1];
    if (ins.op === END) p++;
    else if (ins.op === ELSE || ins.op === BR) {
      const end = target.get(p);
      if (end == null) return false;
      p = end + 1;
    } else return false;
  }
  return false;
}

/**
 * Rewrites the tail calls of every function. resultKey(types) gives a key
 * for a list of Wasm result types, or null when it cannot tell: a call
 * becomes a tail call only when the callee gives exactly what the caller
 * does.
 */
export function useTailCalls(functions, heapTypes, resultKey) {
  const byName = new Map(functions.map((fn) => [fn.name, fn]));
  const keyOfReturn = (t) => resultKey(t.kind === "void" ? [] : t.kind === "tuple" ? t.elements : [t]);
  for (const fn of functions) {
    const own = keyOfReturn(fn.returnType);
    // A call in an opaque helper may be inside a try_table, which a tail call would leave.
    if (own === null || fn.opaque) continue;
    const target = jumps(fn.body);
    const exits = exitsFrom(fn.body, target);
    const body = fn.body;
    const inTail = (i) => {
      if (exits[i + 1]) return true;
      // call f; local.set r; ... local.get r; return
      const next = body[i + 1];
      return own !== "[]" && next?.op === LOCAL_SET && returnsLocal(body, i + 2, next.a, target, exits);
    };
    // A new instruction, not a changed one: inlining shares them between functions.
    body.forEach((ins, i) => {
      if (ins.op === CALL) {
        const callee = byName.get(ins.x);
        if (callee && keyOfReturn(callee.returnType) === own && inTail(i)) body[i] = new Ins(RETURN_CALL, ins.a, ins.b, ins.x, ins.pos);
      } else if (ins.op === CALL_REF) {
        const sig = heapTypes[ins.a];
        if (sig?.kind === "func" && resultKey(sig.results) === own && inTail(i)) body[i] = new Ins(RETURN_CALL_REF, ins.a, ins.b, ins.x, ins.pos);
      }
    });
  }
}
