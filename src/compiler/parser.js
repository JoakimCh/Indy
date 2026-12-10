import { lex, LexError } from "./lexer.js";
import * as ast from "./ast.js";

export class ParseError extends Error {
  constructor(message, line, col) {
    super(`${line}:${col}: ${message}`);
    this.line = line;
    this.col = col;
  }
}

function spanOf(t) {
  const text = t.value != null ? String(t.value) : t.kind === "eof" ? "" : t.kind;
  return { line: t.line, col: t.col, endCol: t.col + text.length };
}

function isBuiltinTypeName(name) {
  return (
    name === "i32" ||
    name === "i64" ||
    name === "f64" ||
    name === "bool" ||
    name === "string" ||
    name === "Extern"
  );
}

function looksLikeTypeName(name) {
  return isBuiltinTypeName(name) || /^[A-Z]/.test(name);
}

function parseExprSource(src) {
  const p = new Parser(src);
  const expr = p.parseExpr();
  p.skipNewlines();
  if (!p.at("EOF") && !p.at("DEDENT")) {
    const t = p.peek();
    if (t.kind !== "NEWLINE") {
      throw new ParseError(`unexpected token in interpolation: ${t.kind}`, t.line, t.col);
    }
  }
  return expr;
}

class Parser {
  constructor(source) {
    this.tokens = lex(source);
    this.pos = 0;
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

  skipNewlines() {
    while (this.at("NEWLINE")) this.advance();
  }

  parseType() {
    const t = this.expect("IDENT", "expected type");
    let ty;
    if (this.at("LBRACK")) {
      this.advance();
      this.expect("RBRACK", "expected ] in array type");
      ty = ast.typeArray(ast.typeNamed(t.value, spanOf(t)), spanOf(t));
    } else {
      ty = ast.typeNamed(t.value, spanOf(t));
    }
    if (this.at("QUESTION")) {
      const q = this.advance();
      ty = ast.typeNullable(ty, spanOf(q));
    }
    return ty;
  }

  parseArgs() {
    const args = [];
    if (this.at("RPAREN")) return args;
    for (;;) {
      if (this.at("IDENT") && this.tokens[this.pos + 1]?.kind === "COLON") {
        const nameTok = this.advance();
        this.advance();
        args.push(ast.labeledArg(nameTok.value, this.parseExpr(), spanOf(nameTok)));
      } else {
        args.push(this.parseExpr());
      }
      if (!this.at("COMMA")) break;
      this.advance();
    }
    return args;
  }

  parsePrimary() {
    const t = this.peek();
    if (this.at("INT")) {
      this.advance();
      return ast.intLit(t.value, spanOf(t));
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
        return { kind: "expr", value: parseExprSource(part.value) };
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
        }
      }
      this.expect("RBRACK", "expected ]");
      return ast.arrayLit(elements, spanOf(start));
    }
    if (this.at("LPAREN")) {
      this.advance();
      const e = this.parseExpr();
      this.expect("RPAREN", "expected )");
      return e;
    }
    if (this.at("IDENT")) {
      const id = this.advance();
      if (this.at("LBRACK") && looksLikeTypeName(id.value)) {
        this.advance();
        const len = this.parseExpr();
        this.expect("RBRACK", "expected ]");
        return ast.arrayNew(ast.typeNamed(id.value, spanOf(id)), len, spanOf(id));
      }
      if (this.at("LPAREN")) {
        this.advance();
        const args = this.parseArgs();
        this.expect("RPAREN", "expected )");
        if (looksLikeTypeName(id.value)) {
          return ast.structNew(id.value, args, spanOf(id));
        }
        return ast.call(ast.ident(id.value, spanOf(id)), args, spanOf(id));
      }
      return ast.ident(id.value, spanOf(id));
    }
    throw new ParseError(`unexpected token ${t.kind}`, t.line, t.col);
  }

  parseSuffix(expr) {
    while (true) {
      if (this.at("LPAREN")) {
        const start = this.peek();
        this.advance();
        const args = this.parseArgs();
        this.expect("RPAREN", "expected )");
        expr = ast.call(expr, args, spanOf(start));
        continue;
      }
      if (this.at("LBRACK")) {
        const start = this.peek();
        this.advance();
        const idx = this.parseExpr();
        this.expect("RBRACK", "expected ]");
        expr = ast.index(expr, idx, spanOf(start));
        continue;
      }
      if (this.at("DOT")) {
        this.advance();
        const name = this.expect("IDENT", "expected member name");
        expr = ast.member(expr, name.value, spanOf(name));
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
      return ast.unary(text, this.parseUnary(), spanOf(op));
    }
    return this.parseSuffix(this.parsePrimary());
  }

  parseBinary(next, kinds, map) {
    let left = next.call(this);
    while (kinds.includes(this.peek()?.kind)) {
      const opTok = this.advance();
      const right = next.call(this);
      left = ast.binary(map[opTok.kind], left, right, spanOf(opTok));
    }
    return left;
  }

  parseMul() {
    return this.parseBinary(this.parseUnary, ["STAR", "SLASH", "PERCENT"], {
      STAR: "*",
      SLASH: "/",
      PERCENT: "%",
    });
  }

  parseAdd() {
    return this.parseBinary(this.parseMul, ["PLUS", "MINUS"], { PLUS: "+", MINUS: "-" });
  }

  parseShift() {
    return this.parseBinary(this.parseAdd, ["SHL", "SHR"], { SHL: "<<", SHR: ">>" });
  }

  parseBitAnd() {
    return this.parseBinary(this.parseShift, ["AMP"], { AMP: "&" });
  }

  parseBitXor() {
    return this.parseBinary(this.parseBitAnd, ["CARET"], { CARET: "^" });
  }

  parseBitOr() {
    return this.parseBinary(this.parseBitXor, ["PIPE"], { PIPE: "|" });
  }

  parseCmp() {
    return this.parseBinary(this.parseBitOr, ["EQEQ", "NE", "LT", "GT", "LE", "GE"], {
      EQEQ: "==",
      NE: "!=",
      LT: "<",
      GT: ">",
      LE: "<=",
      GE: ">=",
    });
  }

  parseAnd() {
    return this.parseBinary(this.parseCmp, ["AND"], { AND: "and" });
  }

  parseOr() {
    return this.parseBinary(this.parseAnd, ["OR"], { OR: "or" });
  }

  parseExpr() {
    let left = this.parseOr();
    while (this.at("QQ")) {
      const op = this.advance();
      const right = this.parseOr();
      left = ast.binary("??", left, right, spanOf(op));
    }
    return left;
  }

  parseBlock() {
    this.expect("INDENT", "expected indented block");
    const stmts = [];
    this.skipNewlines();
    const start = this.peek();
    while (!this.at("DEDENT") && !this.at("EOF")) {
      stmts.push(this.parseStmt());
      this.skipNewlines();
    }
    this.expect("DEDENT", "expected dedent");
    return ast.block(stmts, spanOf(start));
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
      const cond = this.parseExpr();
      this.expect("NEWLINE", "expected newline after elif");
      const thenBlock = this.parseBlock();
      const elseBlock = this.parseElseChain();
      return ast.ifStmt(cond, thenBlock, elseBlock, spanOf(start));
    }
    if (this.at("ELSE")) {
      this.advance();
      this.expect("NEWLINE", "expected newline after else");
      return this.parseBlock();
    }
    return null;
  }

  parseBinding(mutable) {
    const start = this.peek();
    this.advance(); // LET or MUT
    const name = this.expect("IDENT", "expected name");
    let type = null;
    if (this.at("COLON")) {
      this.advance();
      type = this.parseType();
    }
    this.expect("EQ", "expected =");
    const init = this.parseExpr();
    this.expect("NEWLINE", "expected newline after binding");
    return ast.letStmt(name.value, type, init, spanOf(start), mutable);
  }

  parseStmt() {
    this.skipNewlines();
    if (this.at("LET")) return this.parseBinding(false);
    if (this.at("MUT")) return this.parseBinding(true);

    if (this.at("RETURN")) {
      const start = this.advance();
      let value = null;
      if (!this.at("NEWLINE")) value = this.parseExpr();
      this.expect("NEWLINE", "expected newline after return");
      return ast.returnStmt(value, spanOf(start));
    }

    if (this.at("BREAK")) {
      const start = this.advance();
      this.expect("NEWLINE", "expected newline after break");
      return ast.breakStmt(spanOf(start));
    }

    if (this.at("CONTINUE")) {
      const start = this.advance();
      this.expect("NEWLINE", "expected newline after continue");
      return ast.continueStmt(spanOf(start));
    }

    if (this.at("IF")) {
      const start = this.advance();
      if (this.at("LET")) {
        this.advance();
        const name = this.expect("IDENT", "expected name after if let");
        this.expect("EQ", "expected = in if let");
        const init = this.parseExpr();
        this.expect("NEWLINE", "expected newline after if let");
        const thenBlock = this.parseBlock();
        const elseBlock = this.parseElseChain();
        return ast.ifLetStmt(name.value, init, thenBlock, elseBlock, spanOf(start));
      }
      const cond = this.parseExpr();
      this.expect("NEWLINE", "expected newline after if");
      const thenBlock = this.parseBlock();
      const elseBlock = this.parseElseChain();
      return ast.ifStmt(cond, thenBlock, elseBlock, spanOf(start));
    }

    if (this.at("WHILE")) {
      const start = this.advance();
      const cond = this.parseExpr();
      this.expect("NEWLINE", "expected newline after while");
      return ast.whileStmt(cond, this.parseBlock(), spanOf(start));
    }

    if (this.at("FOR")) {
      const start = this.advance();
      const name = this.expect("IDENT", "expected loop variable");
      let indexName = null;
      if (this.at("COMMA")) {
        this.advance();
        indexName = name.value;
        const valueName = this.expect("IDENT", "expected value variable");
        this.expect("IN", "expected in");
        const iter = this.parseExpr();
        this.expect("NEWLINE", "expected newline after for");
        return ast.forStmt(
          valueName.value,
          { kind: "foreach", iter, indexName },
          this.parseBlock(),
          spanOf(start)
        );
      }
      this.expect("IN", "expected in");
      const first = this.parseExpr();
      if (this.at("DOTDOT")) {
        this.advance();
        const end = this.parseExpr();
        this.expect("NEWLINE", "expected newline after for");
        return ast.forStmt(
          name.value,
          { kind: "range", start: first, end },
          this.parseBlock(),
          spanOf(start)
        );
      }
      this.expect("NEWLINE", "expected newline after for");
      return ast.forStmt(
        name.value,
        { kind: "foreach", iter: first, indexName: null },
        this.parseBlock(),
        spanOf(start)
      );
    }

    if (this.at("MATCH")) {
      const start = this.advance();
      const expr = this.parseExpr();
      this.expect("NEWLINE", "expected newline after match");
      this.expect("INDENT", "expected match arms");
      const arms = [];
      this.skipNewlines();
      while (!this.at("DEDENT") && !this.at("EOF")) {
        const armStart = this.peek();
        const patterns = [];
        if (this.at("IDENT") && this.peek().value === "_") {
          this.advance();
          patterns.push({ kind: "wildcard" });
        } else {
          for (;;) {
            const n = this.expect("INT", "expected match pattern (int or _)");
            patterns.push({ kind: "int", value: n.value | 0 });
            if (!this.at("COMMA")) break;
            this.advance();
          }
        }
        this.expect("NEWLINE", "expected newline after match pattern");
        const body = this.parseBlock();
        arms.push(ast.matchArm(patterns, body, spanOf(armStart)));
        this.skipNewlines();
      }
      this.expect("DEDENT", "expected dedent after match");
      return ast.matchStmt(expr, arms, spanOf(start));
    }

    const start = this.peek();
    if (this.at("PLUSPLUS") || this.at("MINUSMINUS")) {
      const op = this.advance();
      const target = this.parseExpr();
      this.expect("NEWLINE", "expected newline");
      return ast.updateStmt(target, op.kind === "PLUSPLUS" ? "++" : "--", null, spanOf(start));
    }
    const expr = this.parseExpr();
    if (this.at("EQ")) {
      this.advance();
      const value = this.parseExpr();
      this.expect("NEWLINE", "expected newline");
      return ast.assignStmt(expr, value, spanOf(start));
    }
    const compound = {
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
    }[this.peek()?.kind];
    if (compound) {
      this.advance();
      const value = this.parseExpr();
      this.expect("NEWLINE", "expected newline");
      return ast.updateStmt(expr, compound, value, spanOf(start));
    }
    if (this.at("PLUSPLUS") || this.at("MINUSMINUS")) {
      const op = this.advance();
      this.expect("NEWLINE", "expected newline");
      return ast.updateStmt(expr, op.kind === "PLUSPLUS" ? "++" : "--", null, spanOf(start));
    }
    this.expect("NEWLINE", "expected newline");
    return ast.exprStmt(expr, spanOf(start));
  }

  parseStruct() {
    const start = this.expect("STRUCT");
    const name = this.expect("IDENT", "expected struct name");
    this.expect("NEWLINE");
    this.expect("INDENT");
    const fields = [];
    this.skipNewlines();
    while (!this.at("DEDENT") && !this.at("EOF")) {
      const fname = this.expect("IDENT", "expected field name");
      this.expect("COLON");
      const ftype = this.parseType();
      this.expect("NEWLINE");
      fields.push(ast.fieldDef(fname.value, ftype, spanOf(fname)));
      this.skipNewlines();
    }
    this.expect("DEDENT");
    return ast.structDef(name.value, fields, spanOf(start));
  }

  parseTypeAlias() {
    const start = this.expect("TYPE");
    const name = this.expect("IDENT", "expected type alias name");
    this.expect("EQ", "expected = in type alias");
    const type = this.parseType();
    this.expect("NEWLINE", "expected newline after type alias");
    return ast.typeAlias(name.value, type, spanOf(start));
  }

  parseConst() {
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
    return ast.constDef(name.value, type, init, spanOf(start));
  }

  parseMemory() {
    const start = this.expect("MEMORY");
    const initialTok = this.expect("INT", "expected memory size in pages (64KiB)");
    const initial = initialTok.value | 0;
    if (initial < 1) {
      throw new ParseError("memory initial pages must be >= 1", initialTok.line, initialTok.col);
    }
    let max = null;
    if (this.at("DOTDOT")) {
      this.advance();
      const maxTok = this.expect("INT", "expected memory max pages after ..");
      max = maxTok.value | 0;
      if (max < initial) {
        throw new ParseError("memory max pages must be >= initial", maxTok.line, maxTok.col);
      }
    }
    this.expect("NEWLINE", "expected newline after memory");
    return ast.memoryDef(initial, max, spanOf(start));
  }

  parseFnSignature() {
    const name = this.expect("IDENT", "expected function name");
    this.expect("LPAREN");
    const params = [];
    if (!this.at("RPAREN")) {
      for (;;) {
        const pname = this.expect("IDENT");
        this.expect("COLON");
        params.push(ast.param(pname.value, this.parseType(), spanOf(pname)));
        if (!this.at("COMMA")) break;
        this.advance();
      }
    }
    this.expect("RPAREN");
    let returnType = null;
    if (this.at("ARROW")) {
      this.advance();
      returnType = this.parseType();
    }
    return { name: name.value, params, returnType };
  }

  parseFn(exported = false) {
    const start = this.expect("FN");
    const sig = this.parseFnSignature();
    this.expect("NEWLINE");
    const exportedFlag = exported || sig.name === "main";
    return ast.fnDef(sig.name, sig.params, sig.returnType, this.parseBlock(), spanOf(start), {
      exported: exportedFlag,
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
    this.expect("FN", "expected fn after extern");
    const sig = this.parseFnSignature();
    this.expect("NEWLINE", "extern fn has no body — expected newline");
    return ast.fnDef(sig.name, sig.params, sig.returnType, null, spanOf(start), {
      extern: true,
      importModule,
      exported,
    });
  }

  parseProgram() {
    const structs = [];
    const funcs = [];
    const aliases = [];
    const consts = [];
    let memory = null;
    this.skipNewlines();
    while (!this.at("EOF")) {
      if (this.at("STRUCT")) structs.push(this.parseStruct());
      else if (this.at("TYPE")) aliases.push(this.parseTypeAlias());
      else if (this.at("CONST")) consts.push(this.parseConst());
      else if (this.at("MEMORY")) {
        if (memory) {
          const t = this.peek();
          throw new ParseError("only one memory declaration is allowed", t.line, t.col);
        }
        memory = this.parseMemory();
      } else if (this.at("EXPORT")) {
        this.advance();
        if (this.at("EXTERN")) funcs.push(this.parseExtern(true));
        else if (this.at("FN")) funcs.push(this.parseFn(true));
        else {
          const t = this.peek();
          throw new ParseError(`expected fn or extern after export, got ${t.kind}`, t.line, t.col);
        }
      } else if (this.at("EXTERN")) funcs.push(this.parseExtern(false));
      else if (this.at("FN")) funcs.push(this.parseFn(false));
      else {
        const t = this.peek();
        throw new ParseError(
          `expected struct, type, const, memory, extern, export, or fn, got ${t.kind}`,
          t.line,
          t.col
        );
      }
      this.skipNewlines();
    }
    return ast.program(structs, funcs, { line: 1, col: 1 }, { aliases, consts, memory });
  }
}

export function parseSource(source) {
  try {
    return new Parser(source).parseProgram();
  } catch (e) {
    if (e instanceof LexError) throw new ParseError(e.message.replace(/^\d+:\d+:\s*/, ""), e.line, e.col);
    throw e;
  }
}
