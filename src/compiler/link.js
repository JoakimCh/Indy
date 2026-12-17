/**
 * Resolve `import` and `module` into one program the rest of the compiler can lower.
 * A file with neither is returned unchanged apart from an entry-module tag.
 */
import { parseSource } from "./parser.js";
import { TypeError } from "./types.js";
import { ARENA_MODULE, ARENA_SOURCE } from "./arena.js";
import { STD_MODULE, STD_SOURCE } from "./std.js";
import { memoryModuleName, memoryModuleSource } from "./memories.js";
import { cloneSpansShared, cloneTree, onlySpansShared } from "./ast.js";

const RESERVED_MODULES = new Set(["global", "env"]);

function parentDir(file) {
  const i = file.lastIndexOf("/");
  return i <= 0 ? "" : file.slice(0, i);
}

function baseName(file) {
  const i = file.lastIndexOf("/");
  return i < 0 ? file : file.slice(i + 1);
}

function joinPath(dir, file) {
  return dir ? `${dir}/${file}` : file;
}

/** file: URL → path, without node:url, so the playground can load this module. */
function fileUrlToPath(url) {
  const u = typeof url === "string" ? new URL(url) : url;
  let p = decodeURIComponent(u.pathname);
  if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
  return p;
}

function fail(msg, span) {
  throw new TypeError(msg, span);
}

function typeText(node) {
  if (!node) return "";
  if (node.kind === "TypeNamed") return node.args ? `${node.name}[${node.args.map(typeText).join(",")}]` : node.name;
  if (node.kind === "TypeArray") return `${typeText(node.element)}[]`;
  if (node.kind === "TypeNullable") return `${typeText(node.inner)}?`;
  if (node.kind === "TypeTuple") return `(${node.elements.map(typeText).join(",")})`;
  if (node.kind === "TypeFn") return `fn(${node.params.map(typeText).join(",")})->${typeText(node.returnType)}`;
  return "";
}

function externKey(fn) {
  const params = fn.params.map((p) => typeText(p.type)).join(",");
  return `${fn.importModule || "env"}:${fn.name}(${params})->${typeText(fn.returnType)}`;
}

function walkTypes(node, visit) {
  if (!node || typeof node !== "object") return;
  if (node.kind === "TypeNamed" || node.kind === "TypeArray" || node.kind === "TypeNullable") {
    visit(node);
  }
  if (node.kind === "TypeArray") walkTypes(node.element, visit);
  if (node.kind === "TypeNullable") walkTypes(node.inner, visit);
  if (node.kind === "TypeTuple") node.elements.forEach((e) => walkTypes(e, visit));
  if (node.kind === "TypeFn") [...node.params, node.returnType].forEach((e) => walkTypes(e, visit));
  if (node.kind === "TypeNamed" && node.args) node.args.forEach((e) => walkTypes(e, visit));
}

function qualifyType(node, known) {
  walkTypes(node, (t) => {
    if (t.kind === "TypeNamed" && !t.name.includes(".") && known.has(t.name)) {
      t.name = known.get(t.name);
    }
  });
}

function walkExpr(node, fn) {
  if (!node || typeof node !== "object") return;
  fn(node);
  switch (node.kind) {
    case "Binary":
      walkExpr(node.left, fn);
      walkExpr(node.right, fn);
      break;
    case "Unary":
      walkExpr(node.expr, fn);
      break;
    case "Call":
      walkExpr(node.callee, fn);
      node.args.forEach((a) => walkExpr(a.kind === "LabeledArg" ? a.value : a, fn));
      break;
    case "Member":
    case "Index":
      walkExpr(node.object, fn);
      if (node.index) walkExpr(node.index, fn);
      break;
    case "SliceRange":
      walkExpr(node.object, fn);
      walkExpr(node.start, fn);
      walkExpr(node.end, fn);
      break;
    case "StructNew":
      node.args.forEach((a) => walkExpr(a.kind === "LabeledArg" ? a.value : a, fn));
      if (node.base) walkExpr(node.base, fn);
      break;
    case "ArrayNew":
      walkExpr(node.length, fn);
      break;
    case "ArrayLit":
      node.elements.forEach((e) => walkExpr(e, fn));
      break;
    case "MutArg":
      walkExpr(node.target, fn);
      break;
    case "StringLit":
      for (const p of node.parts) {
        if (p.kind === "expr") walkExpr(p.value, fn);
      }
      break;
    default:
      // Newer expression kinds (if and match expressions, ...): visit every
      // child node.
      for (const [key, value] of Object.entries(node)) {
        if (key === "span" || !value || typeof value !== "object") continue;
        if (Array.isArray(value)) value.forEach((v) => walkChild(v, fn));
        else walkChild(value, fn);
      }
      break;
  }
}

function walkChild(value, fn) {
  if (value?.kind) walkExpr(value, fn);
  else if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value)) {
      if (key !== "span" && v && typeof v === "object") walkChild(v, fn);
    }
  }
}

function walkStmt(stmt, fn) {
  if (!stmt) return;
  walkExpr(stmt.expr, fn);
  walkExpr(stmt.init, fn);
  walkExpr(stmt.value, fn);
  walkExpr(stmt.cond, fn);
  if (stmt.target) walkExpr(stmt.target, fn);
  if (stmt.thenBlock) stmt.thenBlock.stmts.forEach((s) => walkStmt(s, fn));
  if (stmt.elseBlock?.stmts) stmt.elseBlock.stmts.forEach((s) => walkStmt(s, fn));
  else if (stmt.elseBlock) walkStmt(stmt.elseBlock, fn);
  if (stmt.body?.stmts) stmt.body.stmts.forEach((s) => walkStmt(s, fn));
  if (stmt.arms) {
    for (const arm of stmt.arms) arm.body.stmts.forEach((s) => walkStmt(s, fn));
  }
  if (stmt.kind === "Let" || stmt.kind === "VarDef" || stmt.kind === "ConstDef") qualifyType(stmt.type, fn.known ?? new Map());
}

// Every key of a node that can hold a type as written: a for loop's header,
// an if expression's branches, a match's subject and guards, and the rest.
const CHILD_KEYS = ["type", "returnType", "left", "right", "expr", "init", "value", "cond", "object", "index", "start", "end", "step", "callee", "target", "length", "default", "header", "iter", "subject", "then", "else", "guard", "collection", "base"];
const CHILD_LIST_KEYS = ["args", "elements", "stmts", "params", "fields", "arms", "variants", "typeArgs", "methods", "items"];

function qualifyNode(node, known) {
  if (!node || typeof node !== "object") return;
  if (node.kind === "TypeNamed" || node.kind === "TypeArray" || node.kind === "TypeNullable" || node.kind === "TypeTuple" || node.kind === "TypeFn") {
    qualifyType(node, known);
    return;
  }
  if (node.kind === "StructNew" && !String(node.name).includes(".") && known.has(node.name)) {
    node.name = known.get(node.name);
  }
  if (node.kind === "ArrayNew") qualifyType(node.elementType, known);
  for (const key of CHILD_KEYS) {
    if (node[key]) qualifyNode(node[key], known);
  }
  for (const key of CHILD_LIST_KEYS) {
    const list = node[key];
    if (Array.isArray(list)) for (const child of list) qualifyNode(child, known);
  }
  if (node.typeBounds) {
    for (const list of Object.values(node.typeBounds)) list.forEach((b) => qualifyType(b, known));
  }
  if (node.body) qualifyNode(node.body, known);
  if (node.thenBlock) qualifyNode(node.thenBlock, known);
  if (node.elseBlock) qualifyNode(node.elseBlock, known);
  if (node.kind === "StringLit") {
    for (const p of node.parts) if (p.kind === "expr") qualifyNode(p.value, known);
  }
  if (node.kind === "LabeledArg") qualifyNode(node.value, known);
}

function qualifyBucket(bucket, shadowed = null) {
  const known = new Map();
  for (const s of bucket.structs) known.set(s.shortName || s.name, s.name);
  // from lexer import Tokens: Tokens is lexer.Tokens here. A name that is not
  // a type is mapped too, and is never found where a type is.
  for (const im of bucket.imports ?? []) {
    for (const name of im.names ?? []) if (!known.has(name)) known.set(name, `${im.alias}.${name}`);
  }
  for (const a of bucket.aliases) {
    qualifyType(a.type, known);
    known.set(a.shortName || a.name, a.name);
  }
  // The entry file's structs keep their short names, so in another module
  // a library type of the same name (Names, List) is named in full.
  for (const [short, full] of shadowed ?? []) if (!known.has(short)) known.set(short, full);
  // Qualifying only renames the names in known, so with none there is nothing to walk.
  const walk = known.size > 0;
  if (walk) for (const s of bucket.structs) qualifyNode(s, known);
  if (walk) for (const c of bucket.consts) qualifyNode(c, known);
  if (walk) for (const v of bucket.vars) qualifyNode(v, known);
  for (const fn of bucket.funcs) {
    if (walk && !fn.extern) qualifyNode(fn, known);
    if (fn.methodOf && known.has(fn.methodOf)) fn.methodOf = known.get(fn.methodOf);
    if (fn.methodOf) fn.name = `${fn.methodOf}.${fn.shortName || fn.name}`;
  }
}

function tagEntry(program, entryName) {
  for (const s of program.structs) {
    s.moduleName = entryName;
    s.shortName = s.name;
    s.pub = !!s.pub;
  }
  for (const a of program.aliases) {
    a.moduleName = entryName;
    a.shortName = a.name;
    a.pub = !!a.pub;
  }
  for (const c of program.consts) {
    c.moduleName = entryName;
    c.shortName = c.name;
    c.pub = !!c.pub;
  }
  for (const v of program.vars) {
    v.moduleName = entryName;
    v.shortName = v.name;
    v.gid = v.globalNs ? v.name : `${entryName}.${v.name}`;
  }
  for (const fn of program.funcs) {
    fn.moduleName = entryName;
    fn.shortName = fn.shortName || fn.name;
    if (fn.exported) fn.pub = true;
  }
}

/**
 * The standard library and the arena, parsed and named once per process,
 * and frozen. Checking rewrites function bodies in place, so each compile
 * gets its own copy of a body; everything else (structs, consts, function
 * headers) nothing changes, so every compile shares it.
 */
const libraries = new Map();
function libraryModule(source, moduleName) {
  if (!libraries.has(moduleName)) {
    const parsed = parseSource(source);
    mangleModule(parsed, moduleName);
    const fast = onlySpansShared(parsed);
    if (fast) deepFreeze(parsed);
    libraries.set(moduleName, { parsed, fast });
  }
  const { parsed, fast } = libraries.get(moduleName);
  if (!fast) return cloneTree(parsed);
  const copy = {};
  for (const key in parsed) copy[key] = key === "funcs" ? parsed.funcs.map(lazyBody) : parsed[key];
  return copy;
}

function deepFreeze(x) {
  if (x === null || typeof x !== "object" || Object.isFrozen(x)) return;
  for (const key in x) deepFreeze(x[key]);
  Object.freeze(x);
}

/**
 * A library function for one compile: its header is shared, and its body is
 * copied only when something reads it. Most programs call few of the
 * library's functions, and those nothing calls are never lowered.
 */
function lazyBody(fn) {
  const copy = "body" in fn ? Object.create(LAZY_BODY) : {};
  for (const key in fn) if (key !== "body") copy[key] = fn[key];
  if ("body" in fn) copy[SOURCE] = fn;
  return copy;
}

const SOURCE = Symbol("library function");
const ownBody = (fn, value) => Object.defineProperty(fn, "body", { value, writable: true, enumerable: true, configurable: true });
// An object literal's accessors are enumerable, so for-in still finds the body.
const LAZY_BODY = {
  get body() {
    return ownBody(this, cloneSpansShared(this[SOURCE].body)).body;
  },
  set body(value) {
    ownBody(this, value);
  },
};


function mangleModule(bucket, moduleName, shadowed = null) {
  if (RESERVED_MODULES.has(moduleName)) {
    fail(`'${moduleName}' is a reserved module name`, bucket.span);
  }
  for (const s of bucket.structs) {
    s.moduleName = moduleName;
    s.shortName = s.name;
    s.name = `${moduleName}.${s.name}`;
    s.pub = !!s.pub;
  }
  for (const a of bucket.aliases) {
    a.moduleName = moduleName;
    a.shortName = a.name;
    a.name = `${moduleName}.${a.name}`;
    a.pub = !!a.pub;
  }
  for (const c of bucket.consts) {
    c.moduleName = moduleName;
    c.shortName = c.name;
    if (!c.globalNs) c.name = `${moduleName}.${c.name}`;
    c.pub = !!c.pub;
  }
  for (const v of bucket.vars) {
    v.moduleName = moduleName;
    v.shortName = v.name;
    v.gid = v.globalNs ? v.name : `${moduleName}.${v.name}`;
    if (!v.globalNs) v.name = v.gid;
  }
  for (const fn of bucket.funcs) {
    fn.moduleName = moduleName;
    fn.shortName = fn.shortName || fn.name;
    if (fn.exported) fail("export is only valid in the entry file", fn.span);
    if (fn.shortName === "main") fail("fn main belongs in the entry file", fn.span);
    if (!fn.extern && !fn.globalNs && !fn.methodOf) fn.name = `${moduleName}.${fn.shortName}`;
    fn.pub = !!fn.pub;
  }
  qualifyBucket(bucket, shadowed);
}

function loadImports(program, options, stack, seen) {
  // `from geo import area` may name a module block of the same file.
  const imports = (program.imports ?? []).filter((im) => !(im.names && program.modules?.some((m) => m.name === im.name)));
  if (!imports.length) return;
  if (!options.file || !options.readFile) {
    const im = imports[0];
    fail(
      `import ${im.name} needs a file on disk; write a module block, or compile the entry .indy file`,
      im.span
    );
  }
  const dir = parentDir(options.file);
  for (const im of imports) {
    if (RESERVED_MODULES.has(im.alias) || RESERVED_MODULES.has(im.name)) {
      fail(`'${im.alias}' is a reserved module name`, im.span);
    }
    if (seen.has(im.alias)) continue;
    // A cycle back to the entry file: its items are already the entry module's.
    if (im.alias === options.entryName && joinPath(dir, `${im.name}.indy`) === options.entryFile) continue;
    const candidates = [
      joinPath(dir, `${im.name}.indy`),
      fileUrlToPath(new URL(`../../lib/${im.name}.indy`, import.meta.url)),
    ];
    let source = null;
    let path = null;
    for (const candidate of candidates) {
      if (stack.has(candidate)) continue;
      try {
        source = options.readFile(candidate);
        path = candidate;
        break;
      } catch {
        // try the next place
      }
    }
    if (source == null) {
      fail(`cannot read module '${im.name}' (${im.name}.indy next to the importer, or in lib/)`, im.span);
    }
    stack.add(path);
    const parsed = parseSource(source, path);
    if (parsed.modules?.length) {
      fail("an imported file is one module; move nested module blocks to the entry file", parsed.modules[0].span);
    }
    const memory = parsed.memory ?? parsed.memories?.[0];
    if (memory) fail("memory belongs to the entry file", memory.span);
    seen.set(im.alias, parsed);
    loadImports(parsed, { ...options, file: path }, stack, seen);
    stack.delete(path);
  }
}

function takeItems(bucket, into, externs) {
  for (const fn of bucket.funcs) {
    if (fn.extern) {
      const key = externKey(fn);
      const prev = externs.get(fn.name);
      if (prev && prev !== key) {
        fail(`extern fn '${fn.name}' is declared with two different signatures`, fn.span);
      }
      if (!prev) {
        externs.set(fn.name, key);
        into.funcs.push(fn);
      }
      continue;
    }
    into.funcs.push(fn);
  }
  into.structs.push(...bucket.structs);
  into.aliases.push(...bucket.aliases);
  into.consts.push(...bucket.consts);
  into.vars.push(...bucket.vars);
}

/**
 * @param {object} program parsed entry
 * @param {{ file?: string, readFile?: (path: string) => string, moduleName?: string }} [options]
 */
export function linkProgram(program, options = {}) {
  const entryName =
    options.moduleName ||
    (options.file ? baseName(options.file).replace(/\.indy$/i, "") : "main");
  if (RESERVED_MODULES.has(entryName)) {
    fail(`entry module cannot be named '${entryName}'`, { line: 1, col: 1 });
  }

  if (options.tests) program.funcs.push(...(program.tests ?? []));
  tagEntry(program, entryName);
  qualifyBucket(program);

  // The library's structs that the entry file has one of the same name as.
  const shadowed = new Map();
  const entryStructs = new Set(program.structs.map((s) => s.name));
  for (const s of libraryModule(STD_SOURCE, STD_MODULE).structs) {
    if (s.pub && entryStructs.has(s.shortName)) shadowed.set(s.shortName, s.name);
  }
  for (const mod of program.modules ?? []) {
    if (mod.name === entryName) fail(`module '${mod.name}' clashes with the entry file`, mod.span);
    mangleModule(mod, mod.name, shadowed);
  }

  const seen = new Map();
  loadImports(program, { ...options, entryName, entryFile: options.file }, new Set(options.file ? [options.file] : []), seen);
  const externs = new Map();
  for (const fn of program.funcs) {
    if (fn.extern) externs.set(fn.name, externKey(fn));
  }

  const modules = [...(program.modules ?? [])];
  for (const [alias, parsed] of seen) {
    if (modules.some((m) => m.name === alias) || alias === entryName) {
      fail(`module '${alias}' is declared more than once`, parsed.span ?? { line: 1, col: 1 });
    }
    mangleModule(parsed, alias, shadowed);
    modules.push({ name: alias, ...parsed, span: parsed.span });
  }

  const funcs = [...program.funcs];
  // The arena works in 32-bit offsets, so a memory64 main memory has none.
  if (program.memory && !program.memory.wide) {
    modules.push({ ...libraryModule(ARENA_SOURCE, ARENA_MODULE), name: ARENA_MODULE });
  }
  // Each named 32-bit memory makes its slices in a small library of its own.
  for (const def of program.memories ?? []) {
    if (!def.wide) modules.push({ ...libraryModule(memoryModuleSource(def.name), memoryModuleName(def.name)), name: memoryModuleName(def.name) });
  }
  modules.push({ ...libraryModule(STD_SOURCE, STD_MODULE), name: STD_MODULE });
  const structs = [...program.structs];
  const aliases = [...program.aliases];
  const consts = [...program.consts];
  const vars = [...program.vars];
  for (const mod of modules) {
    takeItems(mod, { funcs, structs, aliases, consts, vars }, externs);
  }

  const moduleTable = Object.create(null);
  const add = (name, short, kind, record) => {
    const module = moduleTable[name] ??= Object.create(null);
    const members = module[kind] ??= Object.create(null);
    members[short] = record;
  };
  add(entryName, "", "funcs", null);
  for (const s of structs) add(s.moduleName, s.shortName, "structs", s.name);
  for (const a of aliases) add(a.moduleName, a.shortName, "aliases", a.name);
  for (const c of consts) {
    if (c.globalNs) continue;
    add(c.moduleName, c.shortName, "consts", c.name);
  }
  for (const v of vars) {
    if (v.globalNs) continue;
    add(v.moduleName, v.shortName, "vars", v.gid);
  }
  for (const fn of funcs) {
    if (fn.extern || fn.globalNs || fn.methodOf) continue;
    add(fn.moduleName, fn.shortName, "funcs", fn.name);
  }

  // from lexer import Kind, lex: lexer's Kind and lex are names of the importer too.
  const items = { structs, aliases, consts, vars, funcs };
  const importers = [[entryName, program.imports ?? []], ...[...seen].map(([alias, parsed]) => [alias, parsed.imports ?? []])];
  for (const [importer, imports] of importers) {
    for (const im of imports) {
      im.names?.forEach((name, i) => {
        const span = im.nameSpans?.[i] ?? im.span;
        const from = moduleTable[im.alias] ?? Object.create(null);
        const own = moduleTable[importer] ??= Object.create(null);
        const kinds = ["structs", "aliases", "consts", "vars", "funcs"].filter((kind) => from[kind] && name in from[kind]);
        if (!kinds.length) fail(`module '${im.name}' has no '${name}'`, span);
        for (const kind of kinds) {
          if (own[kind] && name in own[kind] && own[kind][name] !== from[kind][name]) fail(`'${name}' is already a name in this module`, span);
          const item = items[kind].find((x) => x.moduleName === im.alias && x.shortName === name);
          if (item && !item.pub) fail(`'${im.name}.${name}' is private`, span);
          (own[kind] ??= Object.create(null))[name] = from[kind][name];
        }
      });
    }
  }

  program.funcs = funcs;
  program.structs = structs;
  program.aliases = aliases;
  program.consts = consts;
  program.vars = vars;
  program.entryModule = entryName;
  program.moduleTable = moduleTable;
  program.modules = modules;
  return program;
}
