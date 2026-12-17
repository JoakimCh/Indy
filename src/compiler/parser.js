import { lex, LexError } from "./lexer.js";
import * as ast from "./ast.js";

/** A syntax error. Like TypeError, it has no stack trace: the parser throws many while it tries readings. */
export class ParseError extends Error {
  constructor(message, line, col) {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    super(`${line}:${col}: ${message}`);
    Error.stackTraceLimit = limit;
    this.detail = message;
    this.line = line;
    this.col = col;
  }
}

function spanOf(t) {
  return { line: t.line, col: t.col, endCol: t.endCol, file: t.file };
}

function isBuiltinTypeName(name) {
  return (
    name === "i32" ||
    name === "i64" ||
    name === "u32" ||
    name === "u64" ||
    name === "f32" ||
    name === "f64" ||
    name === "bool" ||
    name === "string" ||
    name === "Extern"
  );
}

const COMPOUND_OPS = {
  PLUS_EQ: "+=",
  MINUS_EQ: "-=",
  STAR_EQ: "*=",
  SLASH_EQ: "/=",
  PERCENT_EQ: "%=",
  AMP_EQ: "&=",
  PIPE_EQ: "|=",
  CARET_EQ: "^=",
  SHL_EQ: "<<=",
  SHR_EQ: ">>=",
  USHR_EQ: ">>>=",
};

/** `f64(n)` and the like are conversions, called like functions. */
const NUMBER_TYPE_NAMES = new Set(["i32", "i64", "u32", "u64", "f32", "f64"]);

/**
 * "\\{price:.2}": an interpolation may end in a format after a colon that
 * is outside any brackets: [<>^][0][width][.digits][x X b o].
 */
function splitFormat(text) {
  let depth = 0;
  let at = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    } else if (c === ":" && depth === 0) at = i;
  }
  if (at < 0) return { source: text, format: null };
  const m = text.slice(at + 1).trim().match(/^([<>^])?(0)?(\d+)?(?:\.(\d+))?([xXbo])?$/);
  if (!m || !text.slice(at + 1).trim()) return { source: text, format: null };
  const [, align, zero, width, precision, radix] = m;
  return {
    source: text.slice(0, at),
    format: {
      align: { "<": 1, ">": 2, "^": 3 }[align] ?? 0,
      zero: !!zero,
      width: width ? Number(width) : 0,
      precision: precision === undefined ? null : Number(precision),
      radix: radix ?? null,
    },
  };
}

/** An elif after an if let, which is an if, as the block the if let's else is. */
function asBlock(stmt) {
  return stmt?.kind === "If" ? ast.block([stmt], stmt.span) : stmt;
}

/**
 * Whether a block never goes on past its end: its last statement returns,
 * breaks, continues or panics, or is an if or match whose every branch does.
 */
function leaves(block) {
  const last = block?.stmts?.[block.stmts.length - 1];
  if (!last) return false;
  switch (last.kind) {
    case "Return":
    case "Break":
    case "Continue":
      return true;
    case "ExprStmt":
      return last.expr.kind === "Call" && last.expr.callee.kind === "Ident" && last.expr.callee.name === "panic";
    case "If":
    case "IfLet":
      return leaves(last.thenBlock) && leaves(asBlock(last.elseBlock));
    case "Match":
      return last.arms.every((arm) => leaves(arm.body));
    default:
      return false;
  }
}

/**
 * let P = value else E, then the rest of its block: if let P = value with
 * the rest as its then and E as its else, which must leave.
 */
function letElseStmt(le, rest) {
  const thenBlock = ast.block(rest, rest[0]?.span ?? le.span);
  if (le.pattern.ifLetName) return ast.ifLetStmt(le.pattern.bindings[0], le.subject, thenBlock, le.elseBlock, le.span);
  const arms = [
    { ...ast.matchArm([le.pattern], thenBlock, le.span), guard: null },
    { ...ast.matchArm([{ kind: "wildcard" }], le.elseBlock, le.span), guard: null },
  ];
  return ast.matchStmt(le.subject, arms, le.span);
}

function isLiteralDefault(e) {
  switch (e.kind) {
    case "IntLit":
    case "FloatLit":
    case "BoolLit":
    case "NullLit":
      return true;
    case "StringLit":
      return e.parts.every((part) => part.kind === "text");
    case "Unary":
      return e.op === "-" && (e.expr.kind === "IntLit" || e.expr.kind === "FloatLit");
    case "ArrayLit":
      return e.elements.length === 0;
    case "Ident":
      return e.name === "None";
    case "TupleLit":
      return e.elements.every(isLiteralDefault);
    default:
      return false;
  }
}

/** True if a parsed type is surely a type, not a variable: xs.map[string] but not fs[i]. */
function surelyType(t) {
  return t.kind !== "TypeNamed" || looksLikeTypeName(t.name.split(".").pop());
}

/** Type(..base, field: value): the copied value goes in base. */
function structNewWithBase(name, args, span) {
  if (args[0]?.kind !== "SpreadArg") return ast.structNew(name, args, span);
  const node = ast.structNew(name, args.slice(1), span);
  node.base = args[0].value;
  node.baseSpan = args[0].span;
  return node;
}

/** f(..x) is not a call: only a struct's name takes a value to copy. */
function callWithoutBase(callee, args, span) {
  const spread = args.find((a) => a.kind === "SpreadArg");
  if (spread) throw new ParseError("..value copies a struct: write Type(..value, field: new value)", spread.span.line, spread.span.col);
  return ast.call(callee, args, span);
}

/** The names a let pattern binds. */
function patternNames(pattern) {
  if (pattern.kind === "name") return pattern.name === "_" ? [] : [pattern.name];
  return pattern.parts.flatMap(patternNames);
}

function looksLikeTypeName(name) {
  return isBuiltinTypeName(name) || /^[A-Z]/.test(name);
}

/**
 * How deeply code may nest: brackets, operators in a row, a chain of calls
 * or members, blocks, elif branches, patterns and types each count one
 * level. The compiler walks its trees by recursion, so far deeper code
 * would use up the stack; past this the parser says where, instead.
 */
export const MAX_NESTING = 256;

function parseExprSource(src, file, origin, depth = 0) {
  const p = new Parser(src, file, { ...origin, fragment: true });
  // An interpolation counts as nested inside the string around it.
  p.depth = depth;
  const expr = p.parseExpr();
  p.skipNewlines();
  if (!p.at("EOF")) {
    const t = p.peek();
    throw new ParseError(`unexpected token in interpolation: ${t.kind}`, t.line, t.col);
  }
  return expr;
}

// Each binary operator token: its operator, and its level; higher binds tighter.
const BINARY = {
  OR: ["or", 1],
  AND: ["and", 2],
  EQEQ: ["==", 3], NE: ["!=", 3], LT: ["<", 3], GT: [">", 3], LE: ["<=", 3], GE: [">=", 3],
  PIPE: ["|", 4],
  CARET: ["^", 5],
  AMP: ["&", 6],
  SHL: ["<<", 7], SHR: [">>", 7], USHR: [">>>", 7],
  PLUS: ["+", 8], MINUS: ["-", 8],
  STAR: ["*", 9], SLASH: ["/", 9], PERCENT: ["%", 9],
};
// A leading not takes in comparisons and everything tighter.
const NOT_LEVEL = 3;
// x in xs and x not in xs compare like ==.
const IN_LEVEL = 3;

// Builtins people sometimes write like statements, as in other languages.
const CALLED_BUILTINS = new Set(["assert", "assert_eq", "print", "panic"]);

class Parser {
  constructor(source, file, origin) {
    this.tokens = lex(source, file ? { ...origin, file } : origin);
    this.pos = 0;
    this.depth = 0;
  }

  /** parse() one level deeper, or an error at token t past MAX_NESTING. */
  nested(parse, t = this.peek()) {
    this.deeper(t);
    try {
      return parse();
    } finally {
      this.depth--;
    }
  }

  /** One level deeper, until the caller takes it back off this.depth. */
  deeper(t) {
    if (++this.depth > MAX_NESTING) {
      this.depth--;
      throw new ParseError(`this is nested too deeply: Indy allows ${MAX_NESTING} levels of brackets, operators in a row, calls in a chain and blocks. Split it up with let or a function`, t.line, t.col);
    }
  }

  at(kind) {
    return this.tokens[this.pos]?.kind === kind;
  }

  peek() {
    return this.tokens[this.pos];
  }

  advance() {
    return this.tokens[this.pos++];
  }

  expect(kind, msg) {
    if (!this.at(kind)) {
      const t = this.peek();
      throw new ParseError(msg ?? `expected ${kind}, got ${t.kind}`, t.line, t.col);
    }
    return this.advance();
  }

  /** The newline after an if, elif, or while condition; a lone = there is a comparison meant as ==. */
  endCondition(word) {
    if (this.at("EQ")) {
      const t = this.peek();
      throw new ParseError(`= gives a variable a new value; to compare in ${word}, write ==`, t.line, t.col);
    }
    this.expect("NEWLINE", `expected newline after ${word}`);
  }

  skipNewlines() {
    while (this.at("NEWLINE")) this.advance();
  }

  parseType() {
    return this.nested(() => this.parseTypeHere());
  }

  parseTypeHere() {
    if (this.at("FN")) {
      // fn(i32, i32) -> bool: a function value's type. No arrow means no result.
      const start = this.advance();
      this.expect("LPAREN", "expected ( after fn in a type");
      const params = [];
      while (!this.at("RPAREN")) {
        params.push(this.parseType());
        if (!this.at("COMMA")) break;
        this.advance();
      }
      this.expect("RPAREN", "expected ) after the parameter types");
      let returnType = null;
      if (this.at("ARROW")) {
        this.advance();
        returnType = this.parseType();
      }
      let ty = { kind: "TypeFn", params, returnType, span: spanOf(start) };
      if (!returnType && this.at("QUESTION")) {
        const q = this.advance();
        ty = ast.typeNullable(ty, spanOf(q));
      }
      return ty;
    }
    if (this.at("LPAREN")) {
      // (i32, string): a tuple of values.
      const start = this.advance();
      const elements = [this.parseType()];
      while (this.at("COMMA")) {
        this.advance();
        elements.push(this.parseType());
      }
      this.expect("RPAREN", "expected ) after the tuple's types");
      if (elements.length < 2) throw new ParseError("a tuple type has two or more types: (i32, i32)", start.line, start.col);
      return this.parseTypeSuffixes({ kind: "TypeTuple", elements, span: spanOf(start) }, start);
    }
    const t = this.expect("IDENT", "expected type");
    let typeName = t.value;
    if (this.at("DOT")) {
      this.advance();
      const member = this.expect("IDENT", "expected type name");
      typeName = `${t.value}.${member.value}`;
    }
    let ty = ast.typeNamed(typeName, spanOf(t));
    if (this.at("LBRACK") && this.tokens[this.pos + 1]?.kind !== "RBRACK") {
      // Pair[i32, string]: a generic type with its type arguments.
      this.advance();
      ty.args = [this.parseType()];
      while (this.at("COMMA")) {
        this.advance();
        ty.args.push(this.parseType());
      }
      this.expect("RBRACK", "expected ] after the type arguments");
    }
    return this.parseTypeSuffixes(ty, t);
  }

  /**
   * [] and ? after a type. They apply left to right: i32?[] is an array of
   * i32?, i32[]? a missing or present array.
   */
  parseTypeSuffixes(ty, start) {
    for (;;) {
      if (this.at("LBRACK") && this.tokens[this.pos + 1]?.kind === "RBRACK") {
        this.advance();
        this.advance();
        ty = ast.typeArray(ty, spanOf(start));
      } else if (this.at("QUESTION")) {
        const q = this.advance();
        ty = ast.typeNullable(ty, spanOf(q));
      } else {
        return ty;
      }
    }
  }

  /** [T, U] after a name that declares a generic. */
  parseTypeParams() {
    if (!this.at("LBRACK")) return null;
    this.advance();
    const params = [];
    // T: Shape + Named asks that T has the methods those interfaces list.
    const bounds = {};
    for (;;) {
      const name = this.expect("IDENT", "expected a type parameter name").value;
      params.push(name);
      if (this.at("COLON")) {
        this.advance();
        bounds[name] = [this.parseType()];
        while (this.at("PLUS")) {
          this.advance();
          bounds[name].push(this.parseType());
        }
      }
      if (!this.at("COMMA")) break;
      this.advance();
    }
    this.expect("RBRACK", "expected ] after the type parameters");
    if (Object.keys(bounds).length) this.typeBounds = { ...this.typeBounds, ...bounds };
    return params;
  }

  /** `[i32, string]` followed by `(`: type arguments of a call. Otherwise nothing is consumed. */
  tryTypeArgs(allowDot = false) {
    if (!this.at("LBRACK")) return null;
    const save = this.pos;
    try {
      this.advance();
      const args = [this.parseType()];
      while (this.at("COMMA")) {
        this.advance();
        args.push(this.parseType());
      }
      this.expect("RBRACK");
      if (this.at("LPAREN") || (allowDot && this.at("DOT") && /^[A-Z]/.test(this.tokens[this.pos + 1]?.value ?? ""))) return args;
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
    }
    this.pos = save;
    return null;
  }

  /**
   * [T, ...] read as types, where it cannot be an index: more than one, or one
   * that is plainly a type (i32, List[i32], fn(...)).
   */
  tryTypeList() {
    const save = this.pos;
    try {
      this.advance();
      const args = [this.parseType()];
      while (this.at("COMMA")) {
        this.advance();
        args.push(this.parseType());
      }
      this.expect("RBRACK");
      // Only capitals (Point, List[Point]) could also be constants (m[SIGMA[s]]):
      // a single one of those stays an index, and the checker decides.
      const certain = (t) => t.kind !== "TypeNamed" ? true
        : isBuiltinTypeName(t.name) || (t.args ?? []).some(certain);
      const sure = (t) => t.kind !== "TypeNamed" ? true
        : looksLikeTypeName(t.name.split(".").pop()) && (t.args ?? []).every(sure);
      if (!this.at("LPAREN") && !this.at("LBRACK") && args.every(sure) && (args.length > 1 || certain(args[0]))) return args;
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
    }
    this.pos = save;
    return null;
  }

  parseArgs() {
    const args = [];
    if (this.at("RPAREN")) return args;
    for (;;) {
      if (this.at("DOTDOT") && !args.length) {
        // P(..p, x: 5): a copy of p with x changed.
        const dots = this.advance();
        args.push({ kind: "SpreadArg", value: this.parseExpr(), span: spanOf(dots) });
      } else if (this.at("MUT")) {
        const mutTok = this.advance();
        args.push({ kind: "MutArg", target: this.parseExpr(), span: spanOf(mutTok) });
      } else if (this.at("IDENT") && this.tokens[this.pos + 1]?.kind === "COLON") {
        const nameTok = this.advance();
        this.advance();
        args.push(ast.labeledArg(nameTok.value, this.parseValue(), spanOf(nameTok)));
      } else if (this.at("IDENT") && this.tokens[this.pos + 1]?.kind === "EQ") {
        const t = this.tokens[this.pos + 1];
        throw new ParseError(`a named argument is written with a colon: ${this.peek().value}: value`, t.line, t.col);
      } else {
        args.push(this.parseValue());
      }
      if (!this.at("COMMA")) break;
      this.advance();
      if (this.at("RPAREN")) break;
    }
    return args;
  }

  /**
   * fn(a, b) => a + b, or fn(x) followed by an indented body. A parameter's
   * type can be left out where the lambda's type is known from its use.
   */
  parseLambda() {
    const start = this.expect("FN");
    if (this.at("IDENT")) {
      const name = this.peek().value;
      throw new ParseError(`a function is declared at the top level, not inside another; here, give a lambda a name: let ${name} = fn(x: i32) -> i32 => x * 2`, start.line, start.col);
    }
    this.expect("LPAREN", "expected ( after fn");
    const params = [];
    while (!this.at("RPAREN")) {
      const pname = this.expect("IDENT", "expected a parameter name");
      let ptype = null;
      if (this.at("COLON")) {
        this.advance();
        ptype = this.parseType();
      }
      params.push(ast.param(pname.value, ptype, spanOf(pname)));
      if (!this.at("COMMA")) break;
      this.advance();
    }
    this.expect("RPAREN", "expected ) after the lambda's parameters");
    let returnType = null;
    if (this.at("ARROW")) {
      this.advance();
      returnType = this.parseType();
    }
    if (this.at("FATARROW")) {
      this.advance();
      const value = this.parseExpr();
      return { kind: "Lambda", params, returnType, value, body: null, span: spanOf(start) };
    }
    if (this.at("NEWLINE") && this.tokens[this.pos + 1]?.kind === "INDENT") {
      this.advance();
      const body = this.parseBlock();
      return { kind: "Lambda", params, returnType, value: null, body, span: spanOf(start) };
    }
    const t = this.peek();
    throw new ParseError("expected => and a value, or a new line and an indented body, after the lambda's parameters", t.line, t.col);
  }

  /** The end of a simple statement: a new line, or a lambda's body that just ended. */
  endStatement(msg) {
    if (this.tokens[this.pos - 1]?.kind === "DEDENT" && !this.at("NEWLINE")) return;
    this.expect("NEWLINE", msg);
  }

  /**
   * (x) => x * 2 and x => x * 2 are lambdas in JavaScript; Indy's start with
   * fn. Says so when the parameters are followed by =>.
   */
  rejectArrowLambda() {
    if (this.inGuard) return;
    const t = this.peek();
    let end = this.pos;
    const names = [];
    if (t.kind === "IDENT") {
      names.push(t.value);
    } else {
      // The parentheses' contents, up to the matching ).
      let depth = 0;
      for (; end < this.tokens.length; end++) {
        const k = this.tokens[end].kind;
        if (k === "LPAREN" || k === "LBRACK") depth++;
        else if (k === "RPAREN" || k === "RBRACK") depth--;
        else if (k === "NEWLINE" || k === "EOF") return;
        else if (k === "IDENT" && depth === 1 && ["COMMA", "COLON", "RPAREN"].includes(this.tokens[end + 1]?.kind)) {
          const before = this.tokens[end - 1]?.kind;
          if (before === "LPAREN" || before === "COMMA") names.push(this.tokens[end].value);
        }
        if (depth === 0) break;
      }
    }
    if (this.tokens[end + 1]?.kind !== "FATARROW") return;
    const params = names.join(", ");
    throw new ParseError(`a lambda starts with fn: write fn(${params}) => ..., not ${t.kind === "IDENT" ? params : `(${params})`} => ...`, t.line, t.col);
  }

  parsePrimary() {
    const t = this.peek();
    if (this.at("FN")) return this.parseLambda();
    if (this.at("INT")) {
      this.advance();
      return ast.intLit(t.value, spanOf(t), t.raw);
    }
    if (this.at("FLOAT")) {
      this.advance();
      return ast.floatLit(t.value, spanOf(t));
    }
    if (this.at("TRUE") || this.at("FALSE")) {
      this.advance();
      return ast.boolLit(t.kind === "TRUE", spanOf(t));
    }
    if (this.at("NULL")) {
      this.advance();
      return ast.nullLit(spanOf(t));
    }
    if (this.at("STRING")) {
      this.advance();
      const parts = t.value.map((part) => {
        if (part.kind === "text") return part;
        const { source, format } = splitFormat(part.value);
        const node = { kind: "expr", value: parseExprSource(source, t.file, part.origin, this.depth + 1) };
        if (format) node.format = format;
        return node;
      });
      return ast.stringLit(parts, spanOf(t));
    }
    if (this.at("LBRACK")) {
      const start = this.advance();
      const elements = [];
      this.skipNewlines();
      if (!this.at("RBRACK")) {
        for (;;) {
          elements.push(this.parseExpr());
          if (!this.at("COMMA")) break;
          this.advance();
          this.skipNewlines();
          if (this.at("RBRACK")) break;
        }
      }
      this.expect("RBRACK", "expected ]");
      return ast.arrayLit(elements, spanOf(start));
    }
    if (this.at("LPAREN")) {
      this.rejectArrowLambda();
      const start = this.advance();
      const e = this.parseValue();
      if (this.at("COMMA")) {
        const elements = [e];
        while (this.at("COMMA")) {
          this.advance();
          elements.push(this.parseValue());
        }
        this.expect("RPAREN", "expected ) after the tuple");
        return { kind: "TupleLit", elements, span: spanOf(start) };
      }
      this.expect("RPAREN", "expected )");
      return e;
    }
    if (this.at("IF")) {
      const start = this.advance();
      return this.parseIfExprRest(start);
    }
    if (this.at("MATCH")) {
      const start = this.advance();
      const subject = this.parseExpr();
      this.expect("NEWLINE", "expected newline after match");
      const arms = this.parseMatchArms(true);
      // The arms end with a dedent; the statement around this expression
      // still wants its newline.
      this.tokens.splice(this.pos, 0, { kind: "NEWLINE", line: start.line, col: start.col, endCol: start.col + 1 });
      return { kind: "MatchExpr", subject, arms, span: spanOf(start) };
    }
    if (this.at("GLOBAL")) {
      const g = this.advance();
      this.expect("DOT", "expected .name after global");
      const name = this.expect("IDENT", "expected global name");
      return ast.globalRef(name.value, spanOf(g));
    }
    if (this.at("IDENT")) {
      this.rejectArrowLambda();
      const id = this.advance();
      const typeArgs = this.tryTypeArgs(looksLikeTypeName(id.value));
      if (typeArgs && this.at("DOT")) {
        // Tree[i32].Leaf: a variant of a generic enum, with its types given.
        return { ...ast.ident(id.value, spanOf(id)), typeArgs };
      }
      if (typeArgs) {
        this.expect("LPAREN");
        const args = this.parseArgs();
        this.expect("RPAREN", "expected )");
        const node = looksLikeTypeName(id.value) && !NUMBER_TYPE_NAMES.has(id.value)
          ? structNewWithBase(id.value, args, spanOf(id))
          : callWithoutBase(ast.ident(id.value, spanOf(id)), args, spanOf(id));
        node.typeArgs = typeArgs;
        return node;
      }
      if (this.at("LBRACK") && looksLikeTypeName(id.value)) {
        return this.parseSubscript(ast.ident(id.value, spanOf(id)), ast.typeNamed(id.value, spanOf(id)));
      }
      if (this.at("LBRACK")) {
        // largest[i32]: a generic function, its types given, as a value.
        const types = this.tryTypeList();
        if (types) return { ...ast.ident(id.value, spanOf(id)), typeArgs: types };
      }
      if (this.at("LPAREN")) {
        this.advance();
        const args = this.parseArgs();
        this.expect("RPAREN", "expected )");
        if (looksLikeTypeName(id.value) && !NUMBER_TYPE_NAMES.has(id.value)) {
          return structNewWithBase(id.value, args, spanOf(id));
        }
        return callWithoutBase(ast.ident(id.value, spanOf(id)), args, spanOf(id));
      }
      // assert x == 1, print "hi": these are calls, with parentheses.
      if (CALLED_BUILTINS.has(id.value) && ["IDENT", "INT", "FLOAT", "STRING", "NOT"].includes(this.peek()?.kind) && this.peek().line === id.line) {
        throw new ParseError(`${id.value} is a function: write ${id.value}(...)`, this.peek().line, this.peek().col);
      }
      return ast.ident(id.value, spanOf(id));
    }
    throw new ParseError(`unexpected token ${t.kind}`, t.line, t.col);
  }

  atWord(word) {
    return this.at("IDENT") && this.peek().value === word;
  }

  /** `if` already read: `cond then a else b`, with `elif` as a shorthand. */
  parseIfExprRest(start) {
    if (this.at("LET")) return this.parseIfLetExpr(start);
    const cond = this.parseExpr();
    if (!this.atWord("then")) {
      const t = this.peek();
      throw new ParseError("an if inside an expression is written `if cond then a else b`", t.line, t.col);
    }
    this.advance();
    const then = this.parseExpr();
    let otherwise = null;
    if (this.at("ELIF")) {
      const elif = this.advance();
      otherwise = this.parseIfExprRest(elif);
    } else if (this.at("ELSE")) {
      this.advance();
      otherwise = this.parseExpr();
    }
    return { kind: "IfExpr", cond, then, else: otherwise, span: spanOf(start) };
  }

  /**
   * `if let` already read: `P = value then a else b`, a match with two arms.
   * A bare name, as in `if let x = value`, is the pattern Some(x).
   */
  parseIfLetExpr(start) {
    const { pattern, subject } = this.parseIfLetHead("an if let inside an expression is written `if let P = value then a else b`");
    const then = this.parseExpr();
    let otherwise;
    if (this.at("ELIF")) otherwise = this.parseIfExprRest(this.advance());
    else if (this.at("ELSE")) {
      this.advance();
      otherwise = this.parseExpr();
    } else {
      const t = this.peek();
      throw new ParseError("an if let that gives a value needs an else", t.line, t.col);
    }
    return { kind: "MatchExpr", subject, arms: this.ifLetArms(pattern, then, otherwise, "value", start), span: spanOf(start) };
  }

  /**
   * After `if let`: the pattern, `=`, and the value; with a message, also the
   * `then` that follows on the same line.
   */
  parseIfLetHead(needThen) {
    this.advance(); // LET
    let pattern;
    if (this.at("IDENT") && this.tokens[this.pos + 1]?.kind === "EQ") {
      const name = this.advance();
      pattern = { kind: "variant", name: "Some", bindings: [name.value], span: spanOf(name) };
      // For the error when the value is no Option; left out of tree dumps.
      Object.defineProperty(pattern, "ifLetName", { value: true });
    } else pattern = this.parsePattern();
    this.expect("EQ", "expected = in if let");
    const subject = this.parseExpr();
    if (needThen) {
      if (!this.atWord("then")) {
        const t = this.peek();
        throw new ParseError(needThen, t.line, t.col);
      }
      this.advance();
    }
    return { pattern, subject };
  }

  /** The two arms of an if let: the pattern, then anything else. */
  ifLetArms(pattern, then, otherwise, key, start) {
    return [
      { patterns: [pattern], guard: null, [key]: then, span: spanOf(start) },
      { patterns: [{ kind: "wildcard" }], guard: null, [key]: otherwise, span: spanOf(start) },
    ];
  }

  /** One pattern of a match arm. */
  parsePattern() {
    return this.nested(() => this.parsePatternHere());
  }

  parsePatternHere() {
    const t = this.peek();
    if (this.atWord("_")) {
      this.advance();
      return { kind: "wildcard" };
    }
    if (this.at("TRUE") || this.at("FALSE")) {
      this.advance();
      return { kind: "bool", value: t.kind === "TRUE" };
    }
    if (this.at("STRING")) {
      this.advance();
      if (t.value.some((p) => p.kind !== "text")) throw new ParseError("a pattern string cannot interpolate", t.line, t.col);
      return { kind: "string", value: t.value.map((p) => p.value).join("") };
    }
    const number = () => {
      let sign = 1n;
      if (this.at("MINUS")) {
        this.advance();
        sign = -1n;
      }
      const n = this.expect("INT", "expected a match pattern: a number, a range, true, false, a string, or _");
      return sign * BigInt(n.raw);
    };
    if (this.at("INT") || this.at("MINUS")) {
      const lo = number();
      if (this.at("DOTDOT") || this.at("DOTDOTEQ")) {
        const inclusive = this.advance().kind === "DOTDOTEQ";
        const hi = number();
        return { kind: "range", lo, hi, inclusive };
      }
      return { kind: "int", raw: lo, value: Number(BigInt.asIntN(32, lo)) };
    }
    if (this.at("LPAREN")) {
      // (x, 0): a tuple, each value against a pattern of its own; a name binds one.
      const start = this.advance();
      const elements = [];
      while (!this.at("RPAREN")) {
        const next = this.tokens[this.pos + 1]?.kind;
        if (this.at("IDENT") && (next === "COMMA" || next === "RPAREN") && !/^[A-Z]/.test(this.peek().value) && this.peek().value !== "_") {
          const name = this.advance();
          elements.push({ kind: "bind", name: name.value, span: spanOf(name) });
        } else elements.push(this.parsePattern());
        if (!this.at("COMMA")) break;
        this.advance();
      }
      this.expect("RPAREN", "expected ) after the tuple pattern");
      if (elements.length < 2) throw new ParseError("a tuple pattern has two or more patterns: (a, 0)", start.line, start.col);
      return { kind: "tuple", elements, span: spanOf(start) };
    }
    if (this.at("IDENT")) {
      // An enum variant, optionally with names for its fields.
      const name = this.advance();
      let path = name.value;
      while (this.at("DOT")) {
        this.advance();
        path += "." + this.expect("IDENT", "expected variant name").value;
      }
      let bindings = null;
      if (this.at("LPAREN")) {
        this.advance();
        bindings = [];
        let sub = null;
        while (!this.at("RPAREN")) {
          // A name binds the value; anything else is a pattern the value must match too.
          const next = this.tokens[this.pos + 1]?.kind;
          if (this.at("IDENT") && (next === "COMMA" || next === "RPAREN") && !/^[A-Z]/.test(this.peek().value)) {
            bindings.push(this.advance().value);
          } else {
            (sub ??= {})[bindings.length] = this.parsePattern();
            bindings.push("_");
          }
          if (!this.at("COMMA")) break;
          this.advance();
        }
        this.expect("RPAREN", "expected )");
        if (sub) return { kind: "variant", name: path, bindings, sub, span: spanOf(name) };
      }
      return { kind: "variant", name: path, bindings, span: spanOf(name) };
    }
    throw new ParseError("expected a match pattern: a number, a range, true, false, a string, or _", t.line, t.col);
  }

  /**
   * Arms of a match. `pattern => expr` puts the arm on one line; a pattern
   * followed by an indented block is a statement arm.
   */
  parseMatchArms(expressionOnly) {
    this.expect("INDENT", "expected match arms");
    const arms = [];
    this.skipNewlines();
    while (!this.at("DEDENT") && !this.at("EOF")) {
      const armStart = this.peek();
      const patterns = [this.parsePattern()];
      while (this.at("COMMA")) {
        this.advance();
        patterns.push(this.parsePattern());
      }
      let guard = null;
      if (this.at("IF")) {
        this.advance();
        // A guard ends at =>, so (x) => there is not a lambda written as in JavaScript.
        this.inGuard = true;
        try {
          guard = this.parseExpr();
        } finally {
          this.inGuard = false;
        }
      }
      if (this.at("FATARROW")) {
        const arrow = this.advance();
        if (this.at("NEWLINE")) {
          throw new ParseError("an arm with an indented block has no =>: end the line after the pattern", arrow.line, arrow.col);
        }
        if (expressionOnly) {
          const value = this.parseExpr();
          this.expect("NEWLINE", "expected newline after match arm");
          arms.push({ patterns, guard, value, span: spanOf(armStart) });
        } else {
          // A statement match also takes `pattern => n += 1` or `=> return x`.
          const part = this.parseInlineStmt();
          this.expect("NEWLINE", "expected newline after match arm");
          if (part.expr) arms.push({ patterns, guard, value: part.expr, span: spanOf(armStart) });
          else arms.push({ patterns, guard, body: ast.block([part.stmt], part.stmt.span), span: spanOf(armStart) });
        }
      } else {
        if (this.at("PIPE")) throw new ParseError("an arm that matches several values separates them with commas: 2, 3 => ...", this.peek().line, this.peek().col);
        if (expressionOnly) this.expect("FATARROW", "expected => after the pattern");
        this.expect("NEWLINE", "expected => or a newline after match pattern");
        arms.push({ patterns, guard, body: this.parseBlock(), span: spanOf(armStart) });
      }
      this.skipNewlines();
    }
    this.expect("DEDENT", "expected dedent after match");
    return arms;
  }

  parseSubscript(object, arrayType = null) {
    const bracket = this.expect("LBRACK");
    // xs[a..b], or with an end left open: xs[..b] from the start, xs[a..] to the end.
    const first = this.at("DOTDOT") && !arrayType ? null : this.parseExpr();
    if (this.at("DOTDOT")) {
      this.advance();
      const end = this.at("RBRACK") ? null : this.parseExpr();
      this.expect("RBRACK", "expected ] after slice range");
      return ast.sliceRange(object, first, end, spanOf(bracket));
    }
    this.expect("RBRACK", "expected ]");
    if (arrayType) return ast.arrayNew(arrayType, first, arrayType.span);
    return ast.index(object, first, spanOf(bracket));
  }

  parseSuffix(expr) {
    // Each suffix wraps the expression before it: a chain counts as nesting.
    const start = this.depth;
    try {
      return this.parseSuffixes(expr);
    } finally {
      this.depth = start;
    }
  }

  parseSuffixes(expr) {
    while (true) {
      if (this.at("QUESTION") || this.at("LPAREN") || this.at("LBRACK") || this.at("DOT")) this.deeper(this.peek());
      if (this.at("QUESTION")) {
        // n.parse_i32()?: the value, or return the error from this function.
        const q = this.advance();
        expr = { kind: "Try", expr, span: spanOf(q) };
        continue;
      }
      if (this.at("LPAREN")) {
        const start = this.peek();
        this.advance();
        const args = this.parseArgs();
        this.expect("RPAREN", "expected )");
        expr = callWithoutBase(expr, args, spanOf(start));
        continue;
      }
      if (this.at("LBRACK")) {
        expr = this.parseSubscript(expr);
        continue;
      }
      if (this.at("DOT")) {
        this.advance();
        const name = this.at("INT") ? this.advance() : this.expect("IDENT", "expected member name");
        expr = ast.member(expr, String(name.value), spanOf(name));
        // xs.map[string](f): a generic method with its types given.
        const save = this.pos;
        const typeArgs = name.kind === "IDENT" ? this.tryTypeArgs() : null;
        if (typeArgs && typeArgs.every(surelyType)) {
          const start = this.advance();
          const args = this.parseArgs();
          this.expect("RPAREN", "expected )");
          expr = callWithoutBase(expr, args, spanOf(start));
          expr.typeArgs = typeArgs;
        } else if (typeArgs) this.pos = save;
        continue;
      }
      break;
    }
    return expr;
  }

  parseUnary() {
    if (this.at("MINUS") || this.at("NOT") || this.at("TILDE")) {
      const op = this.advance();
      const text = op.kind === "NOT" ? "not" : op.kind === "TILDE" ? "~" : "-";
      return ast.unary(text, this.nested(() => this.parseUnary(), op), spanOf(op));
    }
    const base = this.parseSuffix(this.parsePrimary());
    // a ** b binds tighter than a leading minus and groups to the right:
    // -2 ** 2 is -(2 ** 2), and 2 ** 3 ** 2 is 2 ** 9.
    if (this.at("STARSTAR")) {
      const op = this.advance();
      return ast.binary("**", base, this.nested(() => this.parseUnary(), op), spanOf(op));
    }
    return base;
  }

  /**
   * Binary operators by precedence climbing: one function for every level,
   * so deep brackets take few stack frames. `not` reads looser than a
   * comparison, as in Python: not a == b is not (a == b). After an operator
   * it still binds tightly: a == not b.
   */
  parseOr(min = 1) {
    let left;
    if (min <= NOT_LEVEL && this.at("NOT")) {
      const op = this.advance();
      left = ast.unary("not", this.nested(() => this.parseOr(NOT_LEVEL), op), spanOf(op));
    } else {
      left = this.parseUnary();
    }
    // a + b + c is (a + b) + c: each operator in a row nests the ones before it.
    const start = this.depth;
    const levelHere = () => {
      const kind = this.peek()?.kind;
      if (kind === "IN" || (kind === "NOT" && this.tokens[this.pos + 1]?.kind === "IN")) return IN_LEVEL;
      return BINARY[kind]?.[1];
    };
    try {
      for (let level = levelHere(); level >= min; level = levelHere()) {
        const opTok = this.advance();
        this.deeper(opTok);
        if (opTok.kind === "IN" || opTok.kind === "NOT") {
          if (opTok.kind === "NOT") this.advance();
          left = this.parseIn(left, opTok.kind === "NOT", opTok);
          continue;
        }
        const right = this.parseOr(level + 1);
        left = ast.binary(BINARY[opTok.kind][0], left, right, spanOf(opTok));
      }
    } finally {
      this.depth = start;
    }
    return left;
  }

  /**
   * The right side of x in ...: [a, b, lo..=hi] tests x against each, a range
   * tests its bounds, and anything else is a collection with contains.
   */
  parseIn(value, negate, opTok) {
    const span = spanOf(opTok);
    if (this.at("LBRACK")) {
      this.advance();
      const items = [];
      while (!this.at("RBRACK")) {
        items.push(this.parseValue());
        if (!this.at("COMMA")) break;
        this.advance();
      }
      this.expect("RBRACK", "expected ] after the values to test against");
      if (!items.length) throw new ParseError("x in [] is always false: list one value or more", opTok.line, opTok.col);
      return { kind: "In", value, items, negate, span };
    }
    const first = this.parseOr(IN_LEVEL + 1);
    if (!this.at("DOTDOT") && !this.at("DOTDOTEQ")) return { kind: "In", value, collection: first, negate, span };
    const inclusive = this.advance().kind === "DOTDOTEQ";
    const end = this.parseOr(IN_LEVEL + 1);
    let step = null;
    if (this.atWord("by")) {
      this.advance();
      step = this.parseOr(IN_LEVEL + 1);
    }
    return { kind: "In", value, items: [{ kind: "RangeValue", start: first, end, step, inclusive, span: first.span ?? span }], negate, span };
  }

  /**
   * An expression, or a range as a value where one is written alone:
   * (0..5), let r = 1..=n, f(0..10 by 2), return a..b.
   */
  parseValue() {
    const start = this.peek();
    const first = this.parseExpr();
    if (!this.at("DOTDOT") && !this.at("DOTDOTEQ")) return first;
    const inclusive = this.advance().kind === "DOTDOTEQ";
    const end = this.parseExpr();
    let step = null;
    if (this.atWord("by")) {
      this.advance();
      step = this.parseExpr();
    }
    return { kind: "RangeValue", start: first, end, step, inclusive, span: spanOf(start) };
  }

  parseExpr() {
    return this.nested(() => {
      let left = this.parseOr();
      const start = this.depth;
      try {
        while (this.at("QQ")) {
          const op = this.advance();
          this.deeper(op);
          const right = this.parseOr();
          left = ast.binary("??", left, right, spanOf(op));
        }
      } finally {
        this.depth = start;
      }
      return left;
    });
  }

  parseBlock() {
    return this.nested(() => this.parseBlockHere());
  }

  parseBlockHere() {
    this.expect("INDENT", "expected indented block");
    const stmts = [];
    this.skipNewlines();
    const start = this.peek();
    while (!this.at("DEDENT") && !this.at("EOF")) {
      const stmt = this.parseStmt();
      // let (a, (b, c)) = ... is several lets.
      if (stmt.kind === "Seq") stmts.push(...stmt.stmts);
      else stmts.push(stmt);
      this.skipNewlines();
    }
    this.expect("DEDENT", "expected dedent");
    // let P = value else ...: the rest of the block runs where P matched.
    for (let i = stmts.length - 1; i >= 0; i--) {
      if (stmts[i].kind === "LetElse") stmts[i] = letElseStmt(stmts[i], stmts.splice(i + 1));
    }
    return ast.block(stmts, spanOf(start));
  }

  /**
   * Whether the `let` here is `let P = value else ...`: its line has an else
   * that no `if` on it takes.
   */
  letElseAhead() {
    let ifs = 0;
    let elses = 0;
    for (let i = this.pos; i < this.tokens.length; i++) {
      const kind = this.tokens[i].kind;
      if (kind === "NEWLINE" || kind === "EOF" || kind === "INDENT" || kind === "DEDENT") break;
      if (kind === "IF") ifs++;
      else if (kind === "ELSE") elses++;
    }
    return elses > ifs;
  }

  /** let P = value else ..., before the rest of its block is known. */
  parseLetElse() {
    const start = this.peek();
    const { pattern, subject } = this.parseIfLetHead(null);
    const elseTok = this.expect("ELSE", "expected else");
    let elseBlock;
    if (this.at("NEWLINE")) {
      this.advance();
      elseBlock = this.parseBlock();
    } else {
      const part = this.parseInlineStmt();
      this.endStatement("expected newline after let ... else");
      elseBlock = ast.block([part.stmt], part.stmt.span);
    }
    if (!leaves(elseBlock)) {
      throw new ParseError("the else of a let must leave: end it with return, break, continue or panic", elseTok.line, elseTok.col);
    }
    return { kind: "LetElse", pattern, subject, elseBlock, span: spanOf(start) };
  }

  /** `if let` with an indented block, after the `if`. */
  parseIfLetStmt(start) {
    if (!(this.tokens[this.pos + 1]?.kind === "IDENT" && this.tokens[this.pos + 2]?.kind === "EQ")) {
      // if let Some(x) = value: a match with one arm and else.
      const { pattern, subject } = this.parseIfLetHead(null);
      this.expect("NEWLINE", "expected newline after if let");
      const thenBlock = this.parseBlock();
      const elseBlock = asBlock(this.nested(() => this.parseElseChain(), start)) ?? ast.block([], spanOf(start));
      const arms = [
        { ...ast.matchArm([pattern], thenBlock, spanOf(start)), guard: null },
        { ...ast.matchArm([{ kind: "wildcard" }], elseBlock, spanOf(start)), guard: null },
      ];
      return ast.matchStmt(subject, arms, spanOf(start));
    }
    this.advance(); // LET
    const name = this.expect("IDENT", "expected name after if let");
    this.expect("EQ", "expected = in if let");
    const init = this.parseExpr();
    this.expect("NEWLINE", "expected newline after if let");
    const thenBlock = this.parseBlock();
    const elseBlock = asBlock(this.nested(() => this.parseElseChain(), start));
    return ast.ifLetStmt(name.value, init, thenBlock, elseBlock, spanOf(start));
  }

  parseElseChain() {
    this.skipNewlines();
    if (this.at("ELIF") || (this.at("ELSE") && this.tokens[this.pos + 1]?.kind === "IF")) {
      const start = this.peek();
      if (this.at("ELIF")) this.advance();
      else {
        this.advance(); // ELSE
        this.advance(); // IF
      }
      if (this.at("LET") && !this.thenOutsideBrackets()) return ast.block([this.parseIfLetStmt(start)], spanOf(start));
      const cond = this.parseExpr();
      this.endCondition("elif");
      const thenBlock = this.parseBlock();
      // Each elif is an if inside the else before it.
      const elseBlock = this.nested(() => this.parseElseChain(), start);
      return ast.ifStmt(cond, thenBlock, elseBlock, spanOf(start));
    }
    if (this.at("ELSE")) {
      this.advance();
      this.expect("NEWLINE", "expected newline after else");
      return this.parseBlock();
    }
    return null;
  }

  /** Whether a let or for pattern starts here: (a, b) or Point(x, y). */
  atLetPattern() {
    return this.at("LPAREN") || (this.at("IDENT") && this.tokens[this.pos + 1]?.kind === "LPAREN" && looksLikeTypeName(this.peek().value));
  }

  /** A pattern after let or for: a name, _, (p, q, ...), or Type(p, q, ...). */
  parseLetPattern() {
    return this.nested(() => {
      const start = this.peek();
      const parts = () => {
        this.expect("LPAREN", "expected (");
        const list = [];
        for (;;) {
          list.push(this.parseLetPattern());
          if (!this.at("COMMA")) break;
          this.advance();
        }
        this.expect("RPAREN", "expected ) after the names");
        return list;
      };
      if (this.at("LPAREN")) {
        const list = parts();
        if (list.length < 2) throw new ParseError("a tuple pattern has two or more parts", start.line, start.col);
        return { kind: "tuple", parts: list, tok: start };
      }
      const name = this.expect("IDENT", "expected a name");
      if (this.at("LPAREN") && looksLikeTypeName(name.value)) return { kind: "struct", type: name.value, parts: parts(), tok: name };
      return { kind: "name", name: name.value, tok: name };
    });
  }

  /**
   * The lets that take init apart by a pattern. A tuple of names is one
   * let; anything deeper keeps init under a hidden name and takes each part
   * from it: a tuple's by .0, .1, a struct's by its fields in order.
   */
  patternLets(pattern, init, mutable, span) {
    if (pattern.kind === "name") {
      const stmt = ast.letStmt(pattern.name, null, init, span, mutable);
      stmt.nameSpan = spanOf(pattern.tok);
      return [stmt];
    }
    if (pattern.kind === "tuple" && pattern.parts.every((p) => p.kind === "name")) {
      const stmt = ast.letStmt(null, null, init, span, mutable);
      stmt.names = pattern.parts.map((p) => p.name);
      return [stmt];
    }
    const hidden = `let.${pattern.tok.line}.${pattern.tok.col}`;
    const out = [ast.letStmt(hidden, null, init, span, false)];
    const holder = () => ast.ident(hidden, spanOf(pattern.tok));
    if (pattern.kind === "struct") {
      // The whole value is checked to be this struct, even when every part is _.
      out[0].init = { kind: "FieldAt", object: init, type: pattern.type, count: pattern.parts.length, index: null, span: spanOf(pattern.tok) };
    }
    pattern.parts.forEach((p, i) => {
      if (p.kind === "name" && p.name === "_") return;
      const access = pattern.kind === "tuple"
        ? ast.member(holder(), String(i), spanOf(p.tok))
        : { kind: "FieldAt", object: holder(), type: pattern.type, count: pattern.parts.length, index: i, span: spanOf(p.tok) };
      out.push(...this.patternLets(p, access, mutable, span));
    });
    return out;
  }

  parseBinding(mutable) {
    if (!mutable && this.letElseAhead()) return this.parseLetElse();
    const start = this.peek();
    this.advance(); // LET or MUT
    if (this.atLetPattern()) {
      // let (q, r) = divmod(a, b), let ((a, b), c) = ..., let Point(x, y) = p
      const pattern = this.parseLetPattern();
      this.expect("EQ", "expected =");
      const init = this.parseValue();
      this.endStatement("expected newline after binding");
      const stmts = this.patternLets(pattern, init, mutable, spanOf(start));
      return stmts.length === 1 ? stmts[0] : { kind: "Seq", stmts, span: spanOf(start) };
    }
    const name = this.expect("IDENT", "expected name");
    let type = null;
    if (this.at("COLON")) {
      this.advance();
      type = this.parseType();
    }
    this.expect("EQ", "expected =");
    const init = this.parseValue();
    this.endStatement("expected newline after binding");
    const stmt = ast.letStmt(name.value, type, init, spanOf(start), mutable);
    stmt.nameSpan = spanOf(name);
    return stmt;
  }

  /**
   * `if cond then a else b` on one line, as a statement. When both sides are
   * expressions it is an if expression, so it can be a function's result;
   * otherwise each side is one simple statement such as `x += 1` or `break`.
   */
  parseInlineIf(start) {
    if (this.at("LET")) return this.parseInlineIfLet(start);
    const cond = this.parseExpr();
    if (!this.atWord("then")) {
      const t = this.peek();
      throw new ParseError("expected then", t.line, t.col);
    }
    this.advance();
    const then = this.parseInlineStmt();
    const otherwise = this.parseInlineElse();
    if (then.expr && (!otherwise || otherwise.expr)) {
      const expr = { kind: "IfExpr", cond, then: then.expr, else: otherwise?.expr ?? null, span: spanOf(start) };
      return ast.exprStmt(expr, spanOf(start));
    }
    const block = (part) => ast.block([part.stmt], part.stmt.span);
    return ast.ifStmt(cond, block(then), otherwise ? block(otherwise) : null, spanOf(start));
  }

  /**
   * `if let P = value then a else b` on one line, as a statement: a match
   * with two arms. With a value on both sides it is a match expression.
   */
  parseInlineIfLet(start) {
    const { pattern, subject } = this.parseIfLetHead("expected then");
    const then = this.parseInlineStmt();
    const otherwise = this.parseInlineElse();
    if (then.expr && otherwise?.expr) {
      const arms = this.ifLetArms(pattern, then.expr, otherwise.expr, "value", start);
      return ast.exprStmt({ kind: "MatchExpr", subject, arms, span: spanOf(start) }, spanOf(start));
    }
    const block = (part) => (part ? ast.block([part.stmt], part.stmt.span) : ast.block([], spanOf(start)));
    const arms = this.ifLetArms(pattern, block(then), block(otherwise), "body", start).map((arm) => ({ kind: "MatchArm", ...arm }));
    return ast.matchStmt(subject, arms, spanOf(start));
  }

  /** The `elif ...` or `else ...` of a one-line if, or null. */
  parseInlineElse() {
    let otherwise = null;
    if (this.at("ELIF")) otherwise = { stmt: this.parseInlineIf(this.advance()) };
    else if (this.at("ELSE")) {
      this.advance();
      if (this.at("IF")) otherwise = { stmt: this.parseInlineIf(this.advance()) };
      else otherwise = this.parseInlineStmt();
    }
    if (otherwise?.stmt.kind === "ExprStmt") otherwise.expr = otherwise.stmt.expr;
    return otherwise;
  }

  /** The loop name after break or continue, if there is one. */
  loopLabel(stmt) {
    if (this.at("IDENT")) {
      const name = this.advance();
      stmt.label = name.value;
      stmt.labelSpan = spanOf(name);
    }
    return stmt;
  }

  /** One statement inside a line, without its newline. */
  parseInlineStmt() {
    const start = this.peek();
    if (this.at("RETURN")) {
      this.advance();
      const value = this.at("NEWLINE") || this.at("ELSE") || this.at("ELIF") ? null : this.parseExpr();
      return { stmt: ast.returnStmt(value, spanOf(start)) };
    }
    if (this.at("BREAK")) return { stmt: this.loopLabel(ast.breakStmt(spanOf(this.advance()))) };
    if (this.at("CONTINUE")) return { stmt: this.loopLabel(ast.continueStmt(spanOf(this.advance()))) };
    const expr = this.parseExpr();
    if (this.at("EQ")) {
      this.advance();
      return { stmt: ast.assignStmt(expr, this.parseExpr(), spanOf(start)) };
    }
    const compound = COMPOUND_OPS[this.peek()?.kind];
    if (compound) {
      this.advance();
      return { stmt: ast.updateStmt(expr, compound, this.parseExpr(), spanOf(start)) };
    }
    if (this.at("PLUSPLUS") || this.at("MINUSMINUS")) {
      const op = this.advance();
      return { stmt: ast.updateStmt(expr, op.kind === "PLUSPLUS" ? "++" : "--", null, spanOf(start)) };
    }
    return { stmt: ast.exprStmt(expr, spanOf(start)), expr };
  }

  /** Whether this line has a `then` of its own, as in `if c then a else b`, not one inside ( ) or [ ]. */
  thenOutsideBrackets() {
    let depth = 0;
    for (const t of this.tokensUntilNewline()) {
      if (t.kind === "LPAREN" || t.kind === "LBRACK") depth++;
      else if (t.kind === "RPAREN" || t.kind === "RBRACK") depth--;
      else if (depth === 0 && t.kind === "IDENT" && t.value === "then") return true;
    }
    return false;
  }

  tokensUntilNewline() {
    const out = [];
    for (let i = this.pos; i < this.tokens.length && this.tokens[i].kind !== "NEWLINE"; i++) out.push(this.tokens[i]);
    return out;
  }

  parseStmt() {
    this.skipNewlines();
    if (this.at("LET")) return this.parseBinding(false);
    if (this.at("MUT")) return this.parseBinding(true);

    if (this.at("RETURN")) {
      const start = this.advance();
      let value = null;
      if (!this.at("NEWLINE")) value = this.parseValue();
      this.endStatement("expected newline after return");
      return ast.returnStmt(value, spanOf(start));
    }

    if (this.at("BREAK")) {
      const stmt = this.loopLabel(ast.breakStmt(spanOf(this.advance())));
      this.expect("NEWLINE", "expected newline after break");
      return stmt;
    }

    if (this.at("CONTINUE")) {
      const stmt = this.loopLabel(ast.continueStmt(spanOf(this.advance())));
      this.expect("NEWLINE", "expected newline after continue");
      return stmt;
    }

    // outer: for ... names a loop, so `break outer` can leave it from a
    // loop inside.
    if (this.at("IDENT") && this.tokens[this.pos + 1]?.kind === "COLON" && ["FOR", "WHILE"].includes(this.tokens[this.pos + 2]?.kind)) {
      const name = this.advance();
      this.advance(); // COLON
      const loop = this.parseStmt();
      loop.label = name.value;
      loop.labelSpan = spanOf(name);
      return loop;
    }

    if (this.at("IF")) {
      const start = this.advance();
      if (this.at("LET") && !this.thenOutsideBrackets()) return this.parseIfLetStmt(start);
      if (this.thenOutsideBrackets()) {
        const stmt = this.parseInlineIf(start);
        this.expect("NEWLINE", "expected newline after if");
        return stmt;
      }
      const cond = this.parseExpr();
      this.endCondition("if");
      const thenBlock = this.parseBlock();
      // Each elif is an if inside the else before it.
      const elseBlock = this.nested(() => this.parseElseChain(), start);
      return ast.ifStmt(cond, thenBlock, elseBlock, spanOf(start));
    }

    if (this.at("WHILE")) {
      const start = this.advance();
      if (this.at("LET")) {
        // while let P = e: loop while e fits P, as `while true` around an
        // if let whose else is break.
        this.advance();
        const pattern = this.at("IDENT") && this.tokens[this.pos + 1]?.kind === "EQ" ? null : this.parsePattern();
        const name = pattern ? null : this.expect("IDENT", "expected name after while let");
        this.expect("EQ", "expected = in while let");
        const init = this.parseExpr();
        this.expect("NEWLINE", "expected newline after while let");
        const body = this.parseBlock();
        const stop = ast.block([ast.breakStmt(spanOf(start))], spanOf(start));
        const step = pattern
          ? ast.matchStmt(init, [
            { ...ast.matchArm([pattern], body, spanOf(start)), guard: null },
            { ...ast.matchArm([{ kind: "wildcard" }], stop, spanOf(start)), guard: null },
          ], spanOf(start))
          : ast.ifLetStmt(name.value, init, body, stop, spanOf(start));
        return ast.whileStmt({ kind: "BoolLit", value: true, span: spanOf(start) }, ast.block([step], spanOf(start)), spanOf(start));
      }
      const cond = this.parseExpr();
      this.endCondition("while");
      return ast.whileStmt(cond, this.parseBlock(), spanOf(start));
    }

    if (this.at("FOR")) {
      const start = this.advance();
      // for (a, b) in pairs: a hidden loop variable, taken apart by lets
      // at the top of the body.
      const tupleNames = () => {
        if (!this.atLetPattern()) return null;
        const open = this.peek();
        const pattern = this.parseLetPattern();
        return { pattern, open, names: patternNames(pattern) };
      };
      const loop = (valueName, tuple, header) => {
        const body = this.parseBlock();
        if (tuple) {
          const span = spanOf(tuple.open);
          const takes = this.patternLets(tuple.pattern, ast.ident(valueName, span), false, span);
          takes[0].loopTuple = true;
          body.stmts.unshift(...takes);
        }
        return ast.forStmt(valueName, header, body, spanOf(start));
      };
      const hidden = (tuple) => `for.${tuple.open.line}.${tuple.open.col}`;
      const firstTuple = tupleNames();
      const name = firstTuple ? { value: hidden(firstTuple) } : this.expect("IDENT", "expected loop variable");
      let indexName = null;
      if (!firstTuple && this.at("COMMA")) {
        this.advance();
        indexName = name.value;
        const valueTuple = tupleNames();
        const valueName = valueTuple ? { value: hidden(valueTuple) } : this.expect("IDENT", "expected value variable");
        if (valueName.value === indexName || valueTuple?.names.includes(indexName)) {
          const at = valueTuple ? valueTuple.open : valueName;
          throw new ParseError("loop index and value need distinct names", at.line, at.col);
        }
        this.expect("IN", "expected in");
        const iter = this.parseExpr();
        this.expect("NEWLINE", "expected newline after for");
        return loop(valueName.value, valueTuple, { kind: "foreach", iter, indexName });
      }
      this.expect("IN", "expected in");
      const first = this.parseExpr();
      if (this.at("DOTDOT") || this.at("DOTDOTEQ")) {
        const inclusive = this.advance().kind === "DOTDOTEQ";
        const end = this.parseExpr();
        let step = null;
        if (this.atWord("by")) {
          this.advance();
          step = this.parseExpr();
        }
        this.expect("NEWLINE", "expected newline after for");
        const header = { kind: "range", start: first, end };
        if (inclusive) header.inclusive = true;
        if (step) header.step = step;
        if (firstTuple) throw new ParseError("a range gives numbers, not tuples", firstTuple.open.line, firstTuple.open.col);
        return ast.forStmt(name.value, header, this.parseBlock(), spanOf(start));
      }
      if (this.atWord("by")) throw new ParseError("by goes right after a range written out, as in for i in 0..n by 2; a range kept in a name has its step already, so give it there: let r = 0..n by 2", this.peek().line, this.peek().col);
      this.expect("NEWLINE", "expected newline after for");
      return loop(name.value, firstTuple, { kind: "foreach", iter: first, indexName: null });
    }

    if (this.at("MATCH")) {
      const start = this.advance();
      const expr = this.parseExpr();
      this.expect("NEWLINE", "expected newline after match");
      const arms = this.parseMatchArms(false);
      // A match whose arms are all `pattern => expr` is an expression; as
      // the last line of a function it gives the result.
      if (arms.every((arm) => arm.value)) {
        return ast.exprStmt({ kind: "MatchExpr", subject: expr, arms, span: spanOf(start) }, spanOf(start));
      }
      for (const arm of arms) {
        if (arm.value) arm.body = ast.block([ast.exprStmt(arm.value, arm.value.span)], arm.span);
      }
      return ast.matchStmt(expr, arms.map((arm) => ({ ...ast.matchArm(arm.patterns, arm.body, arm.span), guard: arm.guard })), spanOf(start));
    }

    const start = this.peek();
    if (this.at("PLUSPLUS") || this.at("MINUSMINUS")) {
      const op = this.advance();
      const target = this.parseExpr();
      this.endStatement("expected newline");
      return ast.updateStmt(target, op.kind === "PLUSPLUS" ? "++" : "--", null, spanOf(start));
    }
    const expr = this.parseExpr();
    if (this.at("EQ")) {
      this.advance();
      const value = this.parseExpr();
      this.endStatement("expected newline");
      return ast.assignStmt(expr, value, spanOf(start));
    }
    const compound = COMPOUND_OPS[this.peek()?.kind];
    if (compound) {
      this.advance();
      const value = this.parseExpr();
      this.endStatement("expected newline");
      return ast.updateStmt(expr, compound, value, spanOf(start));
    }
    if (this.at("PLUSPLUS") || this.at("MINUSMINUS")) {
      const op = this.advance();
      this.endStatement("expected newline");
      return ast.updateStmt(expr, op.kind === "PLUSPLUS" ? "++" : "--", null, spanOf(start));
    }
    this.endStatement("expected newline");
    return ast.exprStmt(expr, spanOf(start));
  }

  parseStruct() {
    const start = this.expect("STRUCT");
    const name = this.expect("IDENT", "expected struct name");
    const typeParams = this.parseTypeParams();
    this.expect("NEWLINE");
    this.expect("INDENT");
    const fields = [];
    this.skipNewlines();
    while (!this.at("DEDENT") && !this.at("EOF")) {
      const fname = this.expect("IDENT", "expected field name");
      this.expect("COLON");
      const ftype = this.parseType();
      // width: i32 = 800 gives the field a value when a constructor leaves it out.
      let fallback = null;
      if (this.at("EQ")) {
        this.advance();
        fallback = this.parseExpr();
      }
      this.expect("NEWLINE");
      const field = ast.fieldDef(fname.value, ftype, spanOf(fname));
      if (fallback) field.default = fallback;
      fields.push(field);
      this.skipNewlines();
    }
    this.expect("DEDENT");
    const def = ast.structDef(name.value, fields, spanOf(start));
    if (typeParams) def.typeParams = typeParams;
    def.typeBounds = this.takeBounds();
    return def;
  }

  /**
   * enum Shape
   *   Circle(radius: f64)
   *   Empty
   * A variant's values may be named or not: `Pair(i32, i32)`.
   */
  parseEnum() {
    const start = this.advance();
    const name = this.expect("IDENT", "expected enum name");
    const typeParams = this.parseTypeParams();
    this.expect("NEWLINE", "expected newline after the enum name");
    this.expect("INDENT", "expected the enum's variants, indented, one per line");
    const variants = [];
    this.skipNewlines();
    while (!this.at("DEDENT") && !this.at("EOF")) {
      const vname = this.expect("IDENT", "expected a variant name");
      const fields = [];
      if (this.at("LPAREN")) {
        this.advance();
        while (!this.at("RPAREN")) {
          const named = this.at("IDENT") && this.tokens[this.pos + 1]?.kind === "COLON";
          const fname = named ? this.advance().value : `${fields.length}`;
          if (named) this.advance();
          const ftype = this.parseType();
          fields.push(ast.fieldDef(fname, ftype, spanOf(vname)));
          if (!this.at("RPAREN")) this.expect("COMMA", "expected , or ) in the variant's values");
        }
        this.advance();
      }
      this.expect("NEWLINE", "expected newline after the variant");
      variants.push({ kind: "Variant", name: vname.value, fields, span: spanOf(vname) });
      this.skipNewlines();
    }
    this.expect("DEDENT");
    const def = ast.structDef(name.value, [], spanOf(start));
    def.variants = variants;
    if (typeParams) def.typeParams = typeParams;
    def.typeBounds = this.takeBounds();
    return def;
  }

  /** The bounds the type parameters just parsed asked for, if any. */
  takeBounds() {
    const bounds = this.typeBounds ?? null;
    this.typeBounds = null;
    return bounds;
  }

  /**
   * interface Shape
   *   fn area(self) -> f64
   * The methods a type needs to stand for T in fn f[T: Shape].
   */
  parseInterface() {
    const start = this.advance();
    const name = this.expect("IDENT", "expected interface name");
    this.expect("NEWLINE", "expected newline after the interface name");
    this.expect("INDENT", "expected the interface's methods, indented, one per line");
    const methods = [];
    this.skipNewlines();
    while (!this.at("DEDENT") && !this.at("EOF")) {
      const fnTok = this.expect("FN", "expected fn and a method, as in fn area(self) -> f64");
      const mname = this.expect("IDENT", "expected method name");
      this.expect("LPAREN", "expected (");
      const self = this.expect("IDENT", "expected self");
      if (self.value !== "self") throw new ParseError("an interface method takes self first", self.line, self.col);
      const params = [];
      while (this.at("COMMA")) {
        this.advance();
        const pname = this.expect("IDENT", "expected a parameter name");
        this.expect("COLON", `expected : and a type after '${pname.value}'`);
        params.push(ast.param(pname.value, this.parseType(), spanOf(pname)));
      }
      this.expect("RPAREN", "expected )");
      let returnType = null;
      if (this.at("ARROW")) {
        this.advance();
        returnType = this.parseType();
      }
      this.expect("NEWLINE", "expected newline after the method");
      methods.push({ kind: "InterfaceMethod", name: mname.value, params, returnType, span: spanOf(fnTok) });
      this.skipNewlines();
    }
    this.expect("DEDENT");
    const def = ast.structDef(name.value, [], spanOf(start));
    def.interface = true;
    def.methods = methods;
    return def;
  }

  parseTypeAlias() {
    const start = this.expect("TYPE");
    const name = this.expect("IDENT", "expected type alias name");
    this.expect("EQ", "expected = in type alias");
    const type = this.parseType();
    this.expect("NEWLINE", "expected newline after type alias");
    return ast.typeAlias(name.value, type, spanOf(start));
  }

  parseConst(extras = {}) {
    const start = this.expect("CONST");
    const name = this.expect("IDENT", "expected const name");
    let type = null;
    if (this.at("COLON")) {
      this.advance();
      type = this.parseType();
    }
    this.expect("EQ", "expected =");
    const init = this.parseExpr();
    this.expect("NEWLINE", "expected newline after const");
    return ast.constDef(name.value, type, init, spanOf(start), extras);
  }

  parseVar(extras = {}) {
    const start = this.expect("MUT");
    const name = this.expect("IDENT", "expected variable name");
    let type = null;
    if (this.at("COLON")) {
      this.advance();
      type = this.parseType();
    }
    this.expect("EQ", "expected =");
    const init = this.parseExpr();
    this.expect("NEWLINE", "expected newline after variable");
    return ast.varDef(name.value, type, init, spanOf(start), extras);
  }

  parseMemory() {
    // `memory64 1..N` and `memory64 big 1..N`: a memory whose addresses are i64.
    const wide = this.at("IDENT") && this.peek().value === "memory64";
    const start = wide ? this.advance() : this.expect("MEMORY");
    // `memory scratch 1..N`: a second memory, used as scratch.load_i32(p).
    let name = null;
    if (this.at("IDENT")) name = this.advance().value;
    // A 64-bit memory can hold 2^64 bytes: 2^48 pages of 64 KiB.
    const maxWasm32Pages = wide ? 2 ** 48 : 65536;
    const initialTok = this.expect("INT", "expected memory size in pages (64KiB)");
    const initial = initialTok.value;
    if (initial < 1) {
      throw new ParseError("memory initial pages must be >= 1", initialTok.line, initialTok.col);
    }
    if (initial > maxWasm32Pages) {
      throw new ParseError(`memory initial pages must be <= ${maxWasm32Pages}`, initialTok.line, initialTok.col);
    }
    let max = null;
    if (this.at("DOTDOT")) {
      this.advance();
      const maxTok = this.expect("INT", "expected memory max pages after ..");
      max = maxTok.value;
      if (max < initial) {
        throw new ParseError("memory max pages must be >= initial", maxTok.line, maxTok.col);
      }
      if (max > maxWasm32Pages) {
        throw new ParseError(`memory max pages must be <= ${maxWasm32Pages}`, maxTok.line, maxTok.col);
      }
    }
    // `shared`: one memory for every thread, so the module imports it.
    let shared = false;
    if (this.at("IDENT") && this.peek().value === "shared") {
      const word = this.advance();
      if (max === null) throw new ParseError("shared memory needs a maximum: memory 1..N shared", word.line, word.col);
      if (wide) throw new ParseError("a memory64 memory cannot be shared yet", word.line, word.col);
      shared = true;
    }
    this.expect("NEWLINE", "expected newline after memory");
    return ast.memoryDef(initial, max, spanOf(start), shared, name, wide);
  }

  parseFnSignature() {
    const nameTok = this.expect("IDENT", "expected function name");
    let methodOf = null;
    let name = nameTok.value;
    let typeParams = this.parseTypeParams();
    let ownerParams = null;
    if (this.at("DOT")) {
      this.advance();
      const method = this.expect("IDENT", "expected method name");
      methodOf = name;
      name = method.value;
      // fn Stack[T].push(...): T belongs to the struct.
      ownerParams = typeParams;
      // fn List[T].map[U](...): U is the method's own.
      typeParams = this.parseTypeParams();
    }
    this.expect("LPAREN");
    const params = [];
    if (!this.at("RPAREN")) {
      for (;;) {
        const mutable = this.at("MUT");
        if (mutable) this.advance();
        const pname = this.expect("IDENT");
        let ptype = null;
        if (this.at("COLON")) {
          this.advance();
          ptype = this.parseType();
        } else if (!(methodOf && params.length === 0 && pname.value === "self")) {
          throw new ParseError(`expected : and a type after '${pname.value}'`, pname.line, pname.col);
        }
        const param = ast.param(pname.value, ptype, spanOf(pname));
        if (mutable) {
          if (methodOf && params.length === 0) {
            throw new ParseError("self is already shared with the caller; drop mut", pname.line, pname.col);
          }
          param.mutable = true;
        }
        if (this.at("EQ")) {
          // size: i32 = 10: the value a call that leaves it out gets.
          const eq = this.advance();
          param.default = this.parseExpr();
          if (mutable) throw new ParseError("a mut parameter cannot have a default value", eq.line, eq.col);
          if (!isLiteralDefault(param.default)) {
            throw new ParseError("a default value must be a literal: a number, string, bool, null, None, [], or a tuple of these", eq.line, eq.col);
          }
        } else if (params.some((p) => p.default)) {
          throw new ParseError(`'${pname.value}' comes after a parameter with a default, so it needs one too`, pname.line, pname.col);
        }
        params.push(param);
        if (!this.at("COMMA")) break;
        this.advance();
        if (this.at("RPAREN")) break;
      }
    }
    this.expect("RPAREN");
    if (methodOf) {
      if (params.length === 0 || params[0].name !== "self") {
        throw new ParseError(`method ${methodOf}.${name} needs self as the first parameter`, nameTok.line, nameTok.col);
      }
      if (!params[0].type) {
        params[0].type = ast.typeNamed(methodOf, spanOf(nameTok));
        if (ownerParams) params[0].type.args = ownerParams.map((p) => ast.typeNamed(p, spanOf(nameTok)));
      }
    }
    let returnType = null;
    if (this.at("ARROW")) {
      this.advance();
      returnType = this.parseType();
    }
    return { name, methodOf, params, returnType, typeParams, ownerParams, typeBounds: this.takeBounds() };
  }

  parseFn(exported = false, extras = {}) {
    const start = this.expect("FN");
    const sig = this.parseFnSignature();
    this.expect("NEWLINE");
    const exportedFlag = exported || sig.name === "main";
    const fullName = sig.methodOf ? `${sig.methodOf}.${sig.name}` : sig.name;
    return ast.fnDef(fullName, sig.params, sig.returnType, this.parseBlock(), spanOf(start), {
      exported: exportedFlag,
      pub: extras.pub || exportedFlag,
      globalNs: !!extras.globalNs,
      shortName: sig.name,
      methodOf: sig.methodOf,
      inline: !!extras.inline,
      typeParams: sig.typeParams,
      ownerParams: sig.ownerParams,
      typeBounds: sig.typeBounds,
    });
  }

  parseExtern(exported = false) {
    const start = this.expect("EXTERN");
    let importModule = "env";
    if (this.at("STRING")) {
      const parts = this.advance().value;
      importModule = parts.map((p) => (p.kind === "text" ? p.value : "")).join("");
      if (parts.some((p) => p.kind === "expr")) {
        throw new ParseError("extern module name must be a plain string", start.line, start.col);
      }
    }
    // `extern async fn`: the JavaScript function returns a promise, and the call waits for it.
    let isAsync = false;
    if (this.at("IDENT") && this.peek().value === "async") {
      this.advance();
      isAsync = true;
    }
    this.expect("FN", isAsync ? "expected fn after extern async" : "expected fn after extern");
    const sig = this.parseFnSignature();
    this.expect("NEWLINE", "extern fn has no body — expected newline");
    return ast.fnDef(sig.name, sig.params, sig.returnType, null, spanOf(start), {
      extern: true,
      importModule,
      exported,
      async: isAsync,
    });
  }

  emptyBucket() {
    return {
      structs: [],
      funcs: [],
      aliases: [],
      consts: [],
      vars: [],
      imports: [],
      modules: [],
      tests: [],
      memory: null,
      memories: [],
    };
  }

  parseImport() {
    const start = this.expect("IMPORT");
    const name = this.expect("IDENT", "expected module name");
    let alias = name.value;
    if (this.at("AS")) {
      this.advance();
      const asName = this.expect("IDENT", "expected import alias");
      alias = asName.value;
    }
    this.expect("NEWLINE", "expected newline after import");
    return { name: name.value, alias, span: spanOf(start) };
  }

  /** from lexer import Kind, lex: the module, and names of its items to use without lexer. */
  parseFromImport() {
    const start = this.advance(); // from
    const name = this.expect("IDENT", "expected module name after from");
    this.expect("IMPORT", "expected import after the module name");
    const names = [];
    const spans = [];
    for (;;) {
      const item = this.expect("IDENT", "expected a name to import");
      names.push(item.value);
      spans.push(spanOf(item));
      if (!this.at("COMMA")) break;
      this.advance();
    }
    this.expect("NEWLINE", "expected newline after the imported names");
    return { name: name.value, alias: name.value, names, nameSpans: spans, span: spanOf(start) };
  }

  parseModule() {
    const start = this.expect("MODULE");
    const name = this.expect("IDENT", "expected module name");
    this.expect("NEWLINE", "expected newline after module name");
    this.expect("INDENT", "expected indented module body");
    const inner = this.parseItems({ nested: true });
    this.expect("DEDENT", "expected dedent after module");
    if (inner.imports.length || inner.modules.length || inner.memory || inner.memories.length) {
      throw new ParseError(
        "a module body cannot contain import, module, or memory",
        name.line,
        name.col
      );
    }
    return { name: name.value, ...inner, span: spanOf(start) };
  }

  parseItems({ nested = false } = {}) {
    const bucket = this.emptyBucket();
    this.skipNewlines();
    while (!this.at("EOF") && !(nested && this.at("DEDENT"))) {
      this.parseItem(bucket, { nested });
      this.skipNewlines();
    }
    return bucket;
  }

  parseItem(bucket, { nested }) {
    if (this.at("IDENT") && this.peek().value === "profile") {
      const t = this.peek();
      throw new ParseError("'profile' is no longer needed: arena allocation, slices and SIMD are always available. Remove this line", t.line, t.col);
    }
    let isPub = false;
    let globalNs = false;
    if (this.at("PUB")) {
      isPub = true;
      this.advance();
    }
    if (this.at("GLOBAL")) {
      globalNs = true;
      this.advance();
    }
    if (isPub && globalNs) {
      const t = this.peek();
      throw new ParseError("global bindings are already shared; drop pub", t.line, t.col);
    }
    const extras = { pub: isPub, globalNs };

    if (this.at("IDENT") && this.peek().value === "test" && this.tokens[this.pos + 1]?.kind === "STRING") {
      // test "name": a block that `indy test` runs; other builds leave it out.
      const start = this.advance();
      if (isPub || globalNs || nested) {
        throw new ParseError("test blocks belong at the top level of the entry file", start.line, start.col);
      }
      const nameTok = this.advance();
      if (nameTok.value.some((p) => p.kind === "expr")) {
        throw new ParseError("a test name is plain text, without \\{...}", nameTok.line, nameTok.col);
      }
      const testName = nameTok.value.map((p) => p.value).join("");
      this.expect("NEWLINE", "expected newline after the test name");
      const exportName = `__test_${bucket.tests.length}`;
      const fn = ast.fnDef(exportName, [], null, this.parseBlock(), spanOf(start), { exported: true, pub: true, shortName: exportName });
      fn.testName = testName;
      bucket.tests.push(fn);
      return;
    }
    const fromImport = this.at("IDENT") && this.peek().value === "from" && this.tokens[this.pos + 1]?.kind === "IDENT" && this.tokens[this.pos + 2]?.kind === "IMPORT";
    if (this.at("IMPORT") || fromImport) {
      if (isPub || globalNs || nested) {
        const t = this.peek();
        throw new ParseError("import belongs at the top of the entry file", t.line, t.col);
      }
      bucket.imports.push(fromImport ? this.parseFromImport() : this.parseImport());
      return;
    }
    if (this.at("MODULE")) {
      if (isPub || globalNs || nested) {
        const t = this.peek();
        throw new ParseError("module belongs at the top of the entry file", t.line, t.col);
      }
      bucket.modules.push(this.parseModule());
      return;
    }
    if (this.at("MUT")) {
      const v = this.parseVar(extras);
      if (globalNs) v.globalNs = true;
      bucket.vars.push(v);
      return;
    }
    const isEnum = this.at("IDENT") && this.peek().value === "enum" && this.tokens[this.pos + 1]?.kind === "IDENT";
    const isInterface = this.at("IDENT") && this.peek().value === "interface" && this.tokens[this.pos + 1]?.kind === "IDENT";
    if (this.at("STRUCT") || isEnum || isInterface) {
      const s = isInterface ? this.parseInterface() : isEnum ? this.parseEnum() : this.parseStruct();
      s.pub = isPub;
      s.globalNs = globalNs;
      if (globalNs) {
        const t = s.span;
        throw new ParseError("structs stay in their module; drop global", t.line, t.col);
      }
      bucket.structs.push(s);
      return;
    }
    if (this.at("TYPE")) {
      const a = this.parseTypeAlias();
      a.pub = isPub;
      if (globalNs) {
        throw new ParseError("type aliases stay in their module; drop global", a.span.line, a.span.col);
      }
      bucket.aliases.push(a);
      return;
    }
    if (this.at("CONST")) {
      bucket.consts.push(this.parseConst(extras));
      return;
    }
    if (this.at("MEMORY") || (this.at("IDENT") && this.peek().value === "memory64")) {
      const t = this.peek();
      if (isPub || globalNs || nested) {
        throw new ParseError("memory belongs to the entry file", t.line, t.col);
      }
      const def = this.parseMemory();
      if (def.name === null) {
        if (bucket.memory) throw new ParseError("only one main memory is allowed; name the others: memory scratch 1..N", t.line, t.col);
        bucket.memory = def;
      } else {
        if (bucket.memories.some((m) => m.name === def.name)) throw new ParseError(`memory '${def.name}' is declared twice`, t.line, t.col);
        bucket.memories.push(def);
      }
      return;
    }
    if (this.at("EXPORT")) {
      if (globalNs) {
        const t = this.peek();
        throw new ParseError("export is for the host, not the global namespace", t.line, t.col);
      }
      this.advance();
      if (this.at("EXTERN")) bucket.funcs.push(this.parseExtern(true));
      else if (this.at("IDENT") && this.peek().value === "inline") {
        const t = this.peek();
        throw new ParseError("an exported fn is called from JavaScript, so it cannot be inline", t.line, t.col);
      }
      else if (this.at("FN")) bucket.funcs.push(this.parseFn(true, { pub: true }));
      else {
        const t = this.peek();
        throw new ParseError(`expected fn or extern after export, got ${t.kind}`, t.line, t.col);
      }
      return;
    }
    if (this.at("EXTERN")) {
      if (globalNs) {
        const t = this.peek();
        throw new ParseError("extern is a host import; drop global", t.line, t.col);
      }
      const fn = this.parseExtern(false);
      fn.pub = isPub;
      bucket.funcs.push(fn);
      return;
    }
    if (this.at("FN")) {
      bucket.funcs.push(this.parseFn(false, extras));
      return;
    }
    // `inline` is a word only before fn, so it stays usable as a name.
    if (this.at("IDENT") && this.peek().value === "inline" && this.tokens[this.pos + 1]?.kind === "FN") {
      this.advance();
      bucket.funcs.push(this.parseFn(false, { ...extras, inline: true }));
      return;
    }
    const t = this.peek();
    throw new ParseError(
      `expected import, module, struct, type, const, mut, memory, extern, export, or fn, got ${t.kind}`,
      t.line,
      t.col
    );
  }

  parseProgram() {
    this.skipNewlines();
    const items = this.parseItems({ nested: false });
    return ast.program(items.structs, items.funcs, { line: 1, col: 1 }, {
      aliases: items.aliases,
      consts: items.consts,
      vars: items.vars,
      memory: items.memory,
      memories: items.memories,
      imports: items.imports,
      modules: items.modules,
      tests: items.tests,
    });
  }
}

export function parseSource(source, file) {
  try {
    return new Parser(source, file).parseProgram();
  } catch (e) {
    if (e instanceof LexError) e = new ParseError(e.detail, e.line, e.col);
    if (e instanceof ParseError) e.file = file;
    throw e;
  }
}
