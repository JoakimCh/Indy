import { typeError as err } from "./types.js";

export function currentMod(ctx) {
  if (!ctx.modules || !ctx.currentModule) return null;
  return ctx.modules.get(ctx.currentModule) ?? null;
}

export function lookupName(name, env, ctx) {
  if (env?.types?.has(name)) return { kind: "local" };
  const mod = currentMod(ctx);
  if (mod?.consts.has(name)) return { kind: "const", c: mod.consts.get(name) };
  if (mod?.vars.has(name)) return { kind: "var", v: mod.vars.get(name) };
  if (mod?.funcs.has(name)) return { kind: "func", fn: mod.funcs.get(name) };
  if (mod?.structs.has(name)) return { kind: "struct", structName: mod.structs.get(name) };
  if (ctx.globalNS?.consts.has(name)) return { kind: "const", c: ctx.globalNS.consts.get(name) };
  if (ctx.globalNS?.vars.has(name)) return { kind: "var", v: ctx.globalNS.vars.get(name) };
  if (ctx.globalNS?.funcs.has(name)) return { kind: "func", fn: ctx.globalNS.funcs.get(name) };
  if (ctx.consts.has(name)) return { kind: "const", c: ctx.consts.get(name) };
  if (ctx.funcs.has(name)) {
    const fn = ctx.funcs.get(name);
    // $std.name: a library function the compiler calls for a program; no program can write the name.
    if (fn.builtin || fn.extern || !mod || name.startsWith("$std.")) return { kind: "func", fn };
  }
  return null;
}

export function moduleRecord(name, env, ctx) {
  if (!ctx.modules?.has(name)) return null;
  if (env?.types?.has(name)) return null;
  return ctx.modules.get(name);
}

export function visibleMember(mod, name, ctx, span) {
  const pubErr = () => err(`'${mod.name}.${name}' is private`, span);
  if (mod.funcs.has(name)) {
    const fn = mod.funcs.get(name);
    if (!fn.pub && mod.name !== ctx.currentModule) pubErr();
    return { kind: "func", fn };
  }
  if (mod.consts.has(name)) {
    const c = mod.consts.get(name);
    if (!c.pub && mod.name !== ctx.currentModule) pubErr();
    return { kind: "const", c };
  }
  if (mod.vars.has(name)) {
    const v = mod.vars.get(name);
    if (!v.pub && mod.name !== ctx.currentModule) pubErr();
    return { kind: "var", v };
  }
  if (mod.structs.has(name)) {
    const full = mod.structs.get(name);
    const s = ctx.structs.get(full);
    if (s && !s.pub && mod.name !== ctx.currentModule) pubErr();
    return { kind: "struct", structName: full };
  }
  return null;
}
