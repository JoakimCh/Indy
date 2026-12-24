/**
 * Every place a name is written, in the file asked about and in those that
 * import it or that it imports: for find references and rename.
 *
 * A name is one of three things. A local belongs to its scope. A top-level
 * name belongs to its file, or to a module in it. A member (a field, a method
 * or a variant) belongs to its type, and the compiler says what type each one
 * is used on. Types and top-level names are known by the file that declares
 * them, so that two files can each have a Point.
 */
import { locals, names, callBefore } from "../compiler/index.js";
import { STD_SOURCE } from "../compiler/std.js";
import { symbolsIn, wordAt } from "./text.js";

const spot = (line, col) => `${line}:${col}`;
const id = (uri, name) => `${uri} ${name}`;
/** Types of the library and of the language belong to no file. */
const LIBRARY = "library";
/** The library's own: its types, and its members as "List.push" and "i32.abs". */
let library = null;
function libraryHas(name) {
  library ??= new Set(symbolsIn(STD_SOURCE, null).symbols.map((s) => (s.member ? `${s.owner}.${s.name}` : s.kind === "function" ? s.name.replace("_", ".") : s.name)));
  return library.has(name);
}
/** Whether a type has a member from the library: List has push. */
const fromLibrary = (type, word) => (type?.startsWith(`${LIBRARY} `) ?? false) && libraryHas(`${type.slice(LIBRARY.length + 1)}.${word}`);

/** One file: its text, and what is known from it alone. */
class View {
  constructor(server, uri, text) {
    Object.assign(this, { server, uri, text });
    const { symbols, imports, complete } = symbolsIn(text, uri);
    this.path = server.files.pathOf(uri);
    this.symbols = symbols;
    this.complete = complete;
    this.top = new Map(symbols.filter((s) => !s.member).map((s) => [s.name, s]));
    this.imports = this.path ? imports.map((im) => ({ ...im, uri: server.files.uriOf(server.files.beside(this.path, `${im.name}.indy`)) })) : [];
    this.lines = text.split(/\r\n?|\n/);
    const { lines } = this;
    // from geo import area, where geo is a module of this file.
    const written = new Set(symbols.filter((s) => s.kind === "module").map((s) => s.name));
    this.near = imports.filter((im) => written.has(im.name));
    this.imports = this.imports.filter((im) => !written.has(im.name));
    // The lines of each module written in this file.
    this.modules = symbols.filter((s) => s.kind === "module").map((s) => {
      let end = s.line;
      while (end < lines.length && !/^[^\s#]/.test(lines[end])) end++;
      return { name: s.name, from: s.line, to: end };
    });
  }

  get scopes() {
    return (this.ownScopes ??= locals(this.text));
  }

  get memberSpots() {
    return (this.ownMemberSpots ??= new Set(this.scopes.members.map(([l, c]) => spot(l, c))));
  }

  /** The places a local of this name is written. */
  localSpots(word) {
    return new Set(this.scopes.bindings.filter((b) => b.name === word).flatMap((b) => b.at.map(([l, c]) => spot(l, c))));
  }

  tokens(word) {
    if (!this.text.includes(word)) return [];
    if (!this.byName) {
      this.byName = new Map();
      for (const t of names(this.text)) {
        // import geo and from geo import area name the file geo, not something in it.
        if (!this.near.some((im) => im.name === t.name) && /^\s*(from|import)\s+$/.test((this.lines[t.line - 1] ?? "").slice(0, t.col - 1))) continue;
        if (!this.byName.has(t.name)) this.byName.set(t.name, []);
        this.byName.get(t.name).push(t);
      }
    }
    return this.byName.get(word) ?? [];
  }

  /** What the compiler says of the uses of a word here, by place, with whose each is as an id. */
  notes(word) {
    const found = new Map();
    for (const n of this.uses.notesOf(this, word)) {
      const at = spot(n.line, n.col);
      if (!found.has(at)) found.set(at, []);
      found.get(at).push(n);
    }
    return found;
  }

  moduleAt(line) {
    return this.modules.find((m) => line > m.from && line <= m.to)?.name ?? null;
  }

  importOf(uri) {
    return this.imports.filter((im) => im.uri === uri);
  }

  /** The top-level name that a word means on a line, as an id, or null. */
  topLevel(word, line, qualifier, others) {
    if (qualifier) {
      const near = this.near.find((im) => im.alias === qualifier)?.name ?? qualifier;
      if (this.top.has(`${near}.${word}`)) return id(this.uri, `${near}.${word}`);
      const im = this.imports.find((i) => i.alias === qualifier && others(i.uri)?.top.has(word));
      return im ? id(im.uri, word) : null;
    }
    const inside = this.moduleAt(line);
    if (inside && this.top.has(`${inside}.${word}`)) return id(this.uri, `${inside}.${word}`);
    if (this.top.has(word)) return id(this.uri, word);
    const beside = this.near.find((im) => this.top.has(`${im.name}.${word}`) && (im.names.includes(word) || (im.all && this.top.get(`${im.name}.${word}`).pub)));
    if (beside) return id(this.uri, `${beside.name}.${word}`);
    const im = this.imports.find((i) => i.names.includes(word)) ?? this.imports.find((i) => i.all && others(i.uri)?.top.get(word)?.pub);
    if (im && others(im.uri)?.top.has(word)) return id(im.uri, word);
    // A global is there in every file of the program.
    const home = this.uses?.around(this.uri, true).find((v) => v.isGlobal(word));
    return home ? id(home.uri, word) : null;
  }

  /** Whether a top-level name here is declared global, alone or in a block. */
  isGlobal(name) {
    const s = this.top.get(name);
    if (!s) return false;
    let at = s.line - 1;
    while (at > 0 && /^(\s|#|$)/.test(this.lines[at])) at--;
    return /^global\b/.test(this.lines[at]);
  }

  /** What a name after a dot is looked up by: "?" when that is no name, null for global.score. */
  qualifierOf(token) {
    if (!token.afterDot) return null;
    if (token.qualifier) return token.qualifier === "global" ? null : token.qualifier;
    const before = (this.lines[token.line - 1] ?? "").slice(0, token.col - 1);
    return /\bglobal\s*\.\s*$/.test(before) ? null : "?";
  }
}

class Uses {
  constructor(server, uri) {
    this.server = server;
    this.views = new Map();
    this.here = this.view(uri);
    this.others = (u) => this.view(u);
  }

  /** The view of a file, null for one that cannot be read. The server keeps it until the text is another. */
  view(uri) {
    if (this.views.has(uri)) return this.views.get(uri);
    let made = null;
    try {
      const text = this.server.docs.get(uri) ?? this.server.textOf(this.server.files.pathOf(uri));
      made = this.server.views.get(uri);
      if (made?.text !== text) made = new View(this.server, uri, text);
      made.uses = this;
      this.server.views.set(uri, made);
    } catch {
      // Not there, or not to be read: a name in it is not found.
    }
    this.views.set(uri, made);
    return made;
  }

  /**
   * What the compiler says of a word in a file. A program's own file says it
   * of all the files it imports, so that is the one compiled, unless that has
   * a mistake: then each is, to know what can be known. Tests are only
   * compiled in their own file.
   */
  notesOf(view, word) {
    const root = this.around(view.uri, false).findLast((v) => !this.all.some((o) => o !== v && o.importOf(v.uri).length)) ?? view;
    const from = [];
    if (root !== view) {
      const all = this.compiled(root);
      if (all.whole) from.push(all);
    }
    if (!from.length || /^test\b/m.test(view.text)) from.push(this.compiled(view));
    return from.flatMap((c) => c.of(view.path, word));
  }

  /** What the compiler says of a file and those it imports. The server keeps it until one of their texts is another. */
  compiled(root) {
    const known = this.server.compiled.get(root.uri);
    if (known && [...known.views].every((v) => this.view(v.uri) === v)) return known;
    const { notes, whole } = this.server.notesOf(root.uri, root.text);
    const byName = new Map();
    for (const n of notes) {
      const key = `${n.file ?? null} ${n.name}`;
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(n);
    }
    const views = new Set([root]);
    for (const v of views) for (const im of v.imports) if (this.view(im.uri)) views.add(this.view(im.uri));
    const made = {
      whole,
      views,
      // A type as the compiler writes it is as the file it began with names it.
      of: (path, word) => (byName.get(`${path} ${word}`) ?? []).map((n) => (n.owner ? { ...n, owner: this.typeId(root, n.owner) ?? "?" } : n)),
    };
    this.server.compiled.set(root.uri, made);
    return made;
  }

  /** The files next to this one, and the open documents. */
  get all() {
    if (!this.allViews) {
      const path = this.here.path;
      const uris = new Set([this.here.uri]);
      if (path) {
        for (const p of this.server.files.siblings?.(path) ?? []) uris.add(this.server.files.uriOf(p));
        for (const u of this.server.docs.keys()) if (this.server.files.pathOf(u)) uris.add(u);
      }
      for (const u of uris) for (const im of this.view(u)?.imports ?? []) uris.add(im.uri);
      this.allViews = [...uris].map((u) => this.view(u)).filter(Boolean);
    }
    return this.allViews;
  }

  /** The files reached from one: those that import it, those they are imported by, and so on; both adds what each imports. */
  around(uri, both) {
    const found = new Set([uri]);
    for (const u of found) {
      for (const v of this.all) if (v.importOf(u).length) found.add(v.uri);
      if (both) for (const im of this.views.get(u)?.imports ?? []) found.add(im.uri);
    }
    return this.all.filter((v) => found.has(v.uri));
  }

  /** The id of a type as the compiler writes it in a file, or as the file itself does on a line. With type Spot = Point, Spot is Point. */
  typeId(view, written, line = 0) {
    let found = this.typeNamed(view, written, line);
    for (let i = 0; i < 20 && found; i++) {
      const [uri, name] = found.split(" ");
      const home = this.views.get(uri);
      const symbol = home?.top.get(name);
      const other = symbol?.kind === "type" && /^type [\w.]+ = ([\w.]+)(\[.*\])?$/.exec(symbol.detail)?.[1];
      if (!other) break;
      found = this.typeNamed(home, other, symbol.line);
    }
    return found;
  }

  typeNamed(view, written, line) {
    const plain = String(written).replace(/\?$/, "").replace(/\[.*$/, "");
    if (plain.startsWith("$std.")) return id(LIBRARY, plain.slice(5));
    const dot = plain.lastIndexOf(".");
    const top = dot < 0 ? view.topLevel(plain, line, null, this.others) : view.topLevel(plain.slice(dot + 1), line, plain.slice(0, dot), () => null);
    if (top) return top;
    if (dot >= 0) {
      // geo.Point: the compiler says geo for geo.indy, whatever a file calls it.
      const [module, name] = [plain.slice(0, dot).split(".").pop(), plain.slice(dot + 1)];
      const from = this.all.find((v) => v.path?.endsWith(`/${module}.indy`) && v.top.has(name)) ?? this.all.find((v) => v.top.has(`${module}.${name}`));
      if (from) return id(from.uri, from.top.has(name) ? name : `${module}.${name}`);
    }
    const known = libraryHas(plain) || /^(string|bool|Extern|[iuf]\d+(x\d+)?)$/.test(plain) || /\]$/.test(written);
    return known ? id(LIBRARY, plain) : null;
  }

  /** Where a file declares a member of this name: [{ line, col, kind, owner }], owner being its type's id. */
  declared(view, word) {
    return view.symbols.filter((s) => s.member && s.name === word).map((s) => {
      // A method's symbol is where its fn is; the name is further along the line.
      const name = view.tokens(word).find((t) => t.line === s.line && t.col >= s.col);
      const owner = this.typeId(view, s.owner, s.line);
      return { line: s.line, col: name?.col ?? s.col, kind: s.kind, owner, uri: view.uri, isInterface: this.isInterface(owner), symbol: s };
    });
  }

  isInterface(type) {
    if (!type) return false;
    const [uri, name] = type.split(" ");
    return this.views.get(uri)?.top.get(name)?.kind === "interface";
  }

  /** Every place a top-level name is written. */
  ofTopLevel(target, word) {
    const [uri, name] = target.split(" ");
    const files = this.view(uri)?.isGlobal(name) ? this.around(uri, true) : this.around(uri, false).filter((v) => v.uri === uri || v.importOf(uri).length);
    return files.flatMap((v) => {
      const tokens = v.tokens(word);
      if (!tokens.length) return [];
      const local = v.localSpots(word);
      // Err(e) in a pattern is a variant, whatever else has that name.
      const notes = v.notes(word);
      return tokens.filter((t) => {
        const at = spot(t.line, t.col);
        if (local.has(at) || v.memberSpots.has(at) || notes.get(at)?.some((n) => n.variant)) return false;
        const qualifier = v.qualifierOf(t);
        // from geo import area: the import itself says whose it is.
        return v.topLevel(word, t.line, qualifier, this.others) === target;
      }).map((t) => ({ uri: v.uri, line: t.line, col: t.col }));
    });
  }

  /** Whose member a name is: { decls, all }, all being every member of that name nearby; or null for one not declared in these files. */
  memberAt(word, token) {
    const { here } = this;
    const at = spot(token.line, token.col);
    const decl = this.declared(here, word).find((d) => d.line === token.line && d.col === token.col);
    const seen = here.notes(word).get(at) ?? [];
    const near = this.around(here.uri, true);
    let owners = new Set((decl ? [decl.owner] : seen.filter((n) => n.owner).map((n) => n.owner)).filter((o) => o && o !== "?"));
    if (!owners.size) {
      // The len of an array, or of any type of the language.
      if (seen.length) return null;
      const named = token.qualifier && here.topLevel(token.qualifier, token.line, null, this.others);
      if (named) owners.add(named);
      else owners = new Set(near.flatMap((v) => this.declared(v, word)).map((d) => d.owner));
      // Which of them it is, nobody can say.
      if (owners.size !== 1) return null;
    }
    const all = near.flatMap((v) => this.declared(v, word));
    let decls = all.filter((d) => owners.has(d.owner));
    // Dog().speak(), where Dog has speak as its interface gives it.
    if (!decls.length && seen.some((n) => n.signature) && ![...owners].every((o) => fromLibrary(o, word))) decls = all.filter((d) => d.isInterface);
    return decls.length ? { decls, all, near } : null;
  }

  /** Every place a member is written, or null for one that is not declared in these files. */
  ofMember(word, token) {
    const member = this.memberAt(word, token);
    if (!member) return null;
    const { all: allDecls, near } = member;
    let { decls } = member;
    // A method that an interface has is one name for every type that has it:
    // a type fits the interface by that name.
    const shared = decls.every((d) => d.kind === "method") && allDecls.some((d) => d.isInterface);
    if (shared) decls = allDecls.filter((d) => d.kind === "method");
    const owners = new Set(decls.map((d) => d.owner));
    const files = shared ? near : this.all.filter((v) => decls.some((d) => this.around(d.uri, false).includes(v)));
    const variant = decls.some((d) => d.kind === "variant");
    // Where the compiler saw nothing (code it has not reached), a use counts
    // only when no other type here has a member of this name.
    const alone = new Set(allDecls.map((d) => d.owner)).size === 1;
    const found = files.flatMap((v) => {
      const tokens = v.tokens(word);
      if (!tokens.length) return [];
      const local = v.localSpots(word);
      const notes = v.notes(word);
      return tokens.filter((t) => {
        const place = spot(t.line, t.col);
        // The x in let Point(x, y) = p is a name of its own.
        if (local.has(place)) return false;
        const said = notes.get(place) ?? [];
        const owned = said.filter((n) => n.owner);
        if (owned.length) {
          const whose = owned.map((n) => n.owner);
          return shared ? owned.some((n) => n.signature) && !whose.every((o) => !owners.has(o) && fromLibrary(o, word)) : whose.some((o) => owners.has(o));
        }
        if (said.length && !said.some((n) => n.signature)) return false;
        if (shared) return t.afterDot;
        const qualifier = v.qualifierOf(t);
        if (v.topLevel(word, t.line, qualifier, this.others)) return false;
        const before = qualifier && v.topLevel(qualifier, t.line, null, this.others);
        if (before) return owners.has(before);
        return (t.afterDot || variant) && alone;
      }).map((t) => ({ uri: v.uri, line: t.line, col: t.col }));
    });
    for (const d of decls) if (!found.some((f) => f.uri === d.uri && f.line === d.line && f.col === d.col)) found.push({ uri: d.uri, line: d.line, col: d.col });
    return found;
  }

  /** Why a local cannot take a name: something else there has it already. */
  localClash(here, local, name) {
    const [from] = local.at[0];
    const other = here.scopes.bindings.find((b) => b !== local && b.name === name && b.kind === local.kind && b.at[0][0] <= local.until && b.until >= from);
    if (other) return `'${name}' is already a name here, from line ${other.at[0][0]}`;
    if (local.kind === "label") return null;
    // A function called where the local is would be hidden by it.
    const own = here.localSpots(name);
    const used = here.tokens(name).find((t) => t.line >= from && t.line <= local.until && !t.afterDot && !own.has(spot(t.line, t.col)) && !here.memberSpots.has(spot(t.line, t.col)));
    return used ? `'${name}' already means something else on line ${used.line}` : null;
  }

  /** Why a top-level name cannot take a name. */
  topClash(target, found, name) {
    for (const v of this.all) {
      const mine = found.filter((f) => f.uri === v.uri);
      const alone = mine.filter((f) => !v.tokens(this.word).find((t) => t.line === f.line && t.col === f.col)?.afterDot);
      if (!alone.length) continue;
      const where = v === this.here ? "" : ` in ${v.path?.split("/").pop() ?? v.uri}`;
      for (const f of alone) {
        const hiding = v.scopes.bindings.find((b) => b.name === name && b.kind !== "label" && b.at[0][0] <= f.line && b.until >= f.line);
        if (hiding) return `'${name}' is already a name on line ${f.line}${where}`;
      }
      const [uri, whole] = target.split(" ");
      const local = v.localSpots(name);
      const taken = v.top.get(whole.includes(".") && uri === v.uri ? whole.replace(/\w+$/, name) : name)
        ?? v.tokens(name).find((t) => !t.afterDot && !local.has(spot(t.line, t.col)) && !v.memberSpots.has(spot(t.line, t.col)));
      if (taken) return `'${name}' already means something else on line ${taken.line}${where}`;
    }
    return null;
  }

  /** Why a member cannot take a name: its type has one already. */
  memberClash(found, word, name) {
    const spots = new Set(found.map((f) => `${f.uri} ${spot(f.line, f.col)}`));
    const owners = new Set(this.all.flatMap((v) => this.declared(v, word)).filter((d) => spots.has(`${d.uri} ${spot(d.line, d.col)}`)).map((d) => d.owner));
    // What an interface asks for, any type may have.
    const anyType = [...owners].some((o) => this.isInterface(o));
    const having = this.all.flatMap((v) => this.declared(v, name));
    const taken = having.find((d) => anyType || owners.has(d.owner)) ?? having.find((d) => d.isInterface && this.follows(owners, d.owner));
    // A value that only some variants of an enum have is no member of it.
    const variant = this.all.flatMap((v) => this.variantsWith(v, name)).find((d) => owners.has(d.owner));
    if (!taken && variant) return `${variant.owner.split(" ")[1]} already has a value named '${name}', on line ${variant.line}`;
    return taken ? `${taken.owner.split(" ")[1]} already has a ${taken.kind} named '${name}', on line ${taken.line}` : null;
  }

  /** The variants in a file that have a value of a name. */
  variantsWith(view, name) {
    return view.symbols.filter((s) => s.kind === "variant" && new RegExp(`[(,]\\s*${name}:`).test(s.detail)).map((s) => ({ line: s.line, owner: this.typeId(view, s.owner, s.line) }));
  }

  /** Whether one of some types has a method that an interface asks for: then it may have the interface's default ones too. */
  follows(owners, itsInterface) {
    const asked = new Set(this.membersOf(itsInterface).map((s) => s.name));
    return [...owners].some((o) => this.membersOf(o).some((s) => s.kind === "method" && asked.has(s.name)));
  }

  /** The symbols of a type's members, in every file. */
  membersOf(type) {
    return this.all.flatMap((v) => v.symbols.filter((s) => s.member && this.typeId(v, s.owner, s.line) === type));
  }

  /** The function or method of a file that a local is a parameter of, or null. */
  functionOf(view, local) {
    const [line, col] = local.at[0];
    if (local.kind !== "local") return null;
    const f = view.symbols.filter((s) => ["function", "method"].includes(s.kind) && (s.line < line || (s.line === line && s.col < col)))
      .reduce((a, b) => (a && (a.line > b.line || (a.line === b.line && a.col > b.col)) ? a : b), null);
    if (!f) return null;
    // Between the function's ( and its ), and not in a function in there.
    const lines = view.lines.slice(f.line - 1, line);
    lines[lines.length - 1] = lines.at(-1).slice(0, col - 1);
    const before = lines.join("\n").slice(f.col - 1).replace(/^([^([]*)\[[^\]]*\](?=[^([]*[([])/, "$1").replace(/^([^([]*)\[[^\]]*\](?=\()/, "$1");
    let depth = 0;
    for (const c of before) {
      if ("([".includes(c)) depth++;
      else if (")]".includes(c) && --depth === 0) return null;
    }
    return depth === 1 ? f : null;
  }

  /** The call that a token labels an argument of, as in f(size: 3), or null. */
  callOf(view, t) {
    const line = view.lines[t.line - 1];
    if (t.afterDot || !/^\s*:/.test(line.slice(t.col - 1 + t.name.length))) return null;
    if (view.scopes.bindings.some((b) => b.at[0][0] === t.line && b.at[0][1] === t.col)) return null;
    const before = [...view.lines.slice(0, t.line - 1), line.slice(0, t.col - 1)].join("\n");
    // Not the x of "\\{x:.2}".
    return /[(,]\s*$/.test(before.slice(-200)) ? callBefore(before) : null;
  }

  /** The parameter that a label names: { view, local, f }, or null. */
  labeled(view, t) {
    const call = this.callOf(view, t);
    if (!call) return null;
    const parameter = (v, f) => {
      const local = v?.scopes.bindings.find((b) => b.name === t.name && this.functionOf(v, b) === f);
      return local ? { view: v, local, f } : null;
    };
    const target = view.topLevel(call.name, call.line, view.qualifierOf(call), this.others);
    if (target) {
      const [uri, name] = target.split(" ");
      const v = this.view(uri);
      return parameter(v, v.top.get(name));
    }
    if (!call.afterDot) return null;
    const near = this.around(view.uri, true);
    const methods = near.flatMap((v) => v.symbols.filter((s) => s.member && s.kind === "method" && s.name === call.name).map((f) => ({ v, f, owner: this.typeId(v, f.owner, f.line) })));
    const owners = (view.notes(call.name).get(spot(call.line, call.col)) ?? []).filter((n) => n.owner).map((n) => n.owner);
    const own = methods.filter((m) => owners.includes(m.owner));
    // A default method belongs to its interface; where the compiler saw
    // nothing, the one method that has such a parameter.
    const found = (own.length ? own : methods.filter((m) => !owners.length || this.isInterface(m.owner))).map((m) => parameter(m.v, m.f)).filter(Boolean);
    return found.length === 1 ? found[0] : null;
  }

  /** Every place a local is written, a parameter's labels in any file among them. */
  ofLocal(view, local) {
    const tokens = new Map(view.tokens(local.name).map((t) => [spot(t.line, t.col), t]));
    const inScope = local.at.filter(([l, c]) => !this.callOf(view, tokens.get(spot(l, c)))).map(([line, col]) => ({ uri: view.uri, line, col }));
    const f = this.functionOf(view, local);
    if (!f) return inScope;
    const name = f.name.split(".").pop();
    const labels = this.around(view.uri, false).filter((v) => v.text.includes(name)).flatMap((v) =>
      v.tokens(local.name).filter((t) => this.labeled(v, t)?.local === local).map((t) => ({ uri: v.uri, line: t.line, col: t.col })));
    return [...inScope, ...labels];
  }
}

/**
 * What the name at a position is: { local, view }, { top } with its id, or
 * { member } with its token; null when it is no name of these files.
 */
function nameAt(uses, position) {
  const { here } = uses;
  const { word, start } = wordAt(here.text, position.line, position.character);
  uses.word = word;
  const token = here.tokens(word).find((t) => t.line === position.line + 1 && t.col === start + 1);
  if (!token) return null;
  const at = spot(token.line, token.col);
  const label = uses.labeled(here, token);
  if (label) return label;
  const local = !uses.callOf(here, token) && here.scopes.bindings.find((b) => b.at.some(([l, c]) => l === token.line && c === token.col));
  if (local) return { view: here, local };
  const isMember = here.memberSpots.has(at)
    || uses.declared(here, word).some((d) => d.line === token.line && d.col === token.col)
    || (!token.afterDot && here.notes(word).get(at)?.some((n) => n.field || n.variant));
  const top = isMember ? null : here.topLevel(word, token.line, here.qualifierOf(token), uses.others);
  if (top) return { top };
  return isMember || token.afterDot ? { member: token } : null;
}

/**
 * Where the name at a position is declared: [{ uri, line, col, symbol }]
 * (1-based), empty for one of the library. symbol is as the outline has it, and
 * for a local there is binding instead.
 */
export function declarationOf(server, uri, position) {
  const uses = new Uses(server, uri);
  const found = nameAt(uses, position);
  if (!found) return [];
  const { local, view, top, member } = found;
  if (local) return [{ uri: view.uri, line: local.at[0][0], col: local.at[0][1], binding: local }];
  if (top) {
    const [file, name] = top.split(" ");
    const v = uses.view(file);
    const s = v.top.get(name);
    const token = v.tokens(name.split(".").pop()).find((t) => t.line === s.line && t.col >= s.col);
    return [{ uri: file, line: s.line, col: token?.col ?? s.col, symbol: s }];
  }
  return (uses.memberAt(uses.word, member)?.decls ?? []).map(({ uri: file, line, col, symbol }) => ({ uri: file, line, col, symbol }));
}

/**
 * Where the name at a position is written: [{ uri, line, col }] (1-based), or
 * null when it is not a name that these files declare. With a new name, why
 * the name cannot have it, or "", is in the result's clash.
 */
export function usesOf(server, uri, position, newName = null) {
  const uses = new Uses(server, uri);
  const name = nameAt(uses, position);
  if (!name) return null;
  const { local, view, top, member } = name;
  const answer = (found, clash) => {
    if (found && newName) found.clash = clash() ?? "";
    return found;
  };
  if (local) return answer(uses.ofLocal(view, local), () => uses.localClash(view, local, newName));
  const found = top ? uses.ofTopLevel(top, uses.word) : uses.ofMember(uses.word, member);
  return answer(found, () => (top ? uses.topClash(top, found, newName) : uses.memberClash(found, uses.word, newName)));
}
