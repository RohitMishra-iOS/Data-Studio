// GoogleSQL (BigQuery dialect) subset → AST. Covers what GA4-style analysis needs:
// SELECT [DISTINCT] … [* EXCEPT(…)], FROM `db.dataset.table` / wildcard `events_*`,
// comma / CROSS / LEFT JOIN UNNEST(…) [WITH OFFSET], WHERE, GROUP BY, HAVING, ORDER BY,
// LIMIT/OFFSET, scalar and EXISTS subqueries over UNNEST, CASE, CAST, IN, BETWEEN, LIKE,
// EXTRACT, INTERVAL, and a library of scalar and aggregate functions (see compile.js).

export class SqlError extends Error {
  constructor(message, pos) {
    super(message);
    this.pos = pos;
  }
}

const KEYWORDS = new Set(
  ("select distinct from where group by having order asc desc limit offset as and or not in is null true false " +
    "between like case when then else end cast safe_cast unnest cross join left inner on with exists except interval " +
    "extract nulls first last all").split(" "),
);

// ── Lexer ──────────────────────────────────────────────────────────────────────
export function tokenize(sql) {
  const tokens = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "-" && sql[i + 1] === "-" || c === "#") { while (i < n && sql[i] !== "\n") i++; continue; }
    if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) throw new SqlError("Unclosed comment", i);
      i = end + 2;
      continue;
    }
    const start = i;
    if (c === "`") {
      const end = sql.indexOf("`", i + 1);
      if (end < 0) throw new SqlError("Unclosed identifier quote `", i);
      tokens.push({ t: "ident", v: sql.slice(i + 1, end), quoted: true, pos: start });
      i = end + 1;
      continue;
    }
    if (c === "'" || c === '"') {
      let out = "";
      i++;
      while (i < n && sql[i] !== c) {
        if (sql[i] === "\\" && i + 1 < n) {
          const e = sql[i + 1];
          out += e === "n" ? "\n" : e === "t" ? "\t" : e;
          i += 2;
        } else out += sql[i++];
      }
      if (i >= n) throw new SqlError("Unclosed string literal", start);
      i++;
      tokens.push({ t: "str", v: out, pos: start });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      while (i < n && /[0-9.]/.test(sql[i])) i++;
      if (/[eE]/.test(sql[i] ?? "") && /[-+0-9]/.test(sql[i + 1] ?? "")) {
        i += 2;
        while (i < n && /[0-9]/.test(sql[i])) i++;
      }
      const text = sql.slice(start, i);
      tokens.push({ t: "num", v: Number(text), int: /^[0-9]+$/.test(text), pos: start });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      while (i < n && /[A-Za-z0-9_]/.test(sql[i])) i++;
      const word = sql.slice(start, i);
      const lower = word.toLowerCase();
      tokens.push(KEYWORDS.has(lower) ? { t: "kw", v: lower, raw: word, pos: start } : { t: "ident", v: word, pos: start });
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (["<=", ">=", "<>", "!=", "||"].includes(two)) { tokens.push({ t: "op", v: two, pos: start }); i += 2; continue; }
    if ("=<>+-*/%(),.;[]".includes(c)) { tokens.push({ t: "op", v: c, pos: start }); i++; continue; }
    throw new SqlError(`Syntax error: Unexpected character "${c}"`, i);
  }
  tokens.push({ t: "eof", pos: n });
  return tokens;
}

// ── Parser ─────────────────────────────────────────────────────────────────────
export function parse(sql) {
  const tokens = tokenize(sql);
  let p = 0;
  const peek = (k = 0) => tokens[p + k];
  const next = () => tokens[p++];
  const isKw = (v, k = 0) => peek(k).t === "kw" && peek(k).v === v;
  const isOp = (v, k = 0) => peek(k).t === "op" && peek(k).v === v;
  const fail = (msg, tok = peek()) => { throw new SqlError(`Syntax error: ${msg} at [${lineCol(sql, tok.pos)}]`, tok.pos); };
  const describe = (tok) => (tok.t === "eof" ? "end of input" : tok.t === "str" ? `string '${tok.v}'` : `"${tok.raw ?? tok.v}"`);
  const expectKw = (v) => { if (!isKw(v)) fail(`Expected keyword ${v.toUpperCase()} but got ${describe(peek())}`); return next(); };
  const expectOp = (v) => { if (!isOp(v)) fail(`Expected "${v}" but got ${describe(peek())}`); return next(); };
  const acceptKw = (v) => (isKw(v) ? next() : null);
  const acceptOp = (v) => (isOp(v) ? next() : null);

  function identName() {
    const tok = peek();
    // Non-reserved keywords used as names (e.g. a column called "first" or "last").
    if (tok.t === "ident" || (tok.t === "kw" && ["first", "last", "nulls", "offset", "all"].includes(tok.v))) { next(); return tok.raw ?? tok.v; }
    fail(`Expected a name but got ${describe(tok)}`);
  }

  function parseQuery() {
    const start = peek();
    expectKw("select");
    const q = { type: "select", pos: start.pos, distinct: false, columns: [], from: [], where: null, groupBy: [], having: null, orderBy: [], limit: null, offset: null };
    if (acceptKw("distinct")) q.distinct = true;
    else acceptKw("all");
    do q.columns.push(parseSelectItem()); while (acceptOp(","));
    if (acceptKw("from")) q.from = parseFrom();
    if (acceptKw("where")) q.where = parseExpr();
    if (acceptKw("group")) {
      expectKw("by");
      do q.groupBy.push(parseExpr()); while (acceptOp(","));
    }
    if (acceptKw("having")) q.having = parseExpr();
    if (acceptKw("order")) {
      expectKw("by");
      do {
        const expr = parseExpr();
        let desc = false;
        if (acceptKw("desc")) desc = true;
        else acceptKw("asc");
        if (acceptKw("nulls")) { if (!acceptKw("first")) expectKw("last"); }
        q.orderBy.push({ expr, desc });
      } while (acceptOp(","));
    }
    if (acceptKw("limit")) {
      const t = next();
      if (t.t !== "num" || !t.int) fail("LIMIT expects an integer literal", t);
      q.limit = t.v;
      if (acceptKw("offset")) {
        const o = next();
        if (o.t !== "num" || !o.int) fail("OFFSET expects an integer literal", o);
        q.offset = o.v;
      }
    }
    return q;
  }

  function parseSelectItem() {
    // *  |  alias.*  |  expr [AS alias]   (+ optional EXCEPT (...))
    if (isOp("*")) {
      next();
      return { star: true, qualifier: null, except: parseExcept() };
    }
    if ((peek().t === "ident") && isOp(".", 1) && isOp("*", 2)) {
      const q = next().v;
      next(); next();
      return { star: true, qualifier: q, except: parseExcept() };
    }
    const expr = parseExpr();
    let alias = null;
    if (acceptKw("as")) alias = identName();
    else if (peek().t === "ident") alias = next().v;
    return { expr, alias };
  }

  function parseExcept() {
    if (!acceptKw("except")) return [];
    expectOp("(");
    const names = [];
    do names.push(identName()); while (acceptOp(","));
    expectOp(")");
    return names;
  }

  function parseFrom() {
    const items = [parseFromItem(true)];
    for (;;) {
      if (acceptOp(",")) { items.push(parseFromItem(false)); continue; }
      if (isKw("cross")) { next(); expectKw("join"); items.push(parseFromItem(false)); continue; }
      if (isKw("inner") || isKw("join")) { acceptKw("inner"); expectKw("join"); items.push(parseFromItem(false)); continue; }
      if (isKw("left")) {
        next();
        if (peek().t === "ident" && peek().v.toLowerCase() === "outer") next();
        expectKw("join");
        const item = parseFromItem(false);
        if (item.kind !== "unnest") fail("Only LEFT JOIN UNNEST(...) is supported; joining two tables isn't (MongoDB has no cheap joins — use $lookup in a pipeline query)");
        item.left = true;
        if (acceptKw("on")) parseExpr(); // ON TRUE
        items.push(item);
        continue;
      }
      break;
    }
    return items;
  }

  function parseFromItem(first) {
    const tok = peek();
    if (isKw("unnest")) {
      next();
      expectOp("(");
      const expr = parseExpr();
      expectOp(")");
      const item = { kind: "unnest", expr, alias: null, offsetAlias: null, pos: tok.pos };
      if (acceptKw("as")) item.alias = identName();
      else if (peek().t === "ident") item.alias = next().v;
      if (acceptKw("with")) {
        if (!acceptKw("offset")) fail("Expected WITH OFFSET");
        item.offsetAlias = "offset";
        if (acceptKw("as")) item.offsetAlias = identName();
        else if (peek().t === "ident") item.offsetAlias = next().v;
      }
      return item;
    }
    if (isOp("(")) fail("Subqueries in FROM aren't supported; query the table directly");
    // table path: `a.b.c` or a.b.c, possibly with a trailing * (wildcard table)
    const parts = [];
    for (;;) {
      const t = next();
      if (t.t !== "ident" && t.t !== "kw") fail(`Expected a table name but got ${describe(t)}`, t);
      parts.push(...(t.quoted ? t.v.split(".") : [t.raw ?? t.v]));
      if (isOp("*") && !t.quoted) { next(); parts[parts.length - 1] += "*"; }
      if (!acceptOp(".")) break;
    }
    // An identifier path whose first segment is an earlier alias is an implicit UNNEST: FROM t, t.items AS i
    if (!first) return { kind: "unnest", expr: { type: "col", path: parts, pos: tok.pos }, alias: aliasAfter(), offsetAlias: null, implicit: true, pos: tok.pos };
    return { kind: "table", path: parts, alias: aliasAfter(), pos: tok.pos };
  }

  function aliasAfter() {
    if (acceptKw("as")) return identName();
    if (peek().t === "ident") return next().v;
    return null;
  }

  // Expressions, lowest precedence first.
  function parseExpr() { return parseOr(); }
  function parseOr() {
    let left = parseAnd();
    while (isKw("or")) { next(); left = { type: "or", args: [left, parseAnd()] }; }
    return left;
  }
  function parseAnd() {
    let left = parseNot();
    while (isKw("and")) { next(); left = { type: "and", args: [left, parseNot()] }; }
    return left;
  }
  function parseNot() {
    if (isKw("not")) { next(); return { type: "not", arg: parseNot() }; }
    return parseComparison();
  }
  function parseComparison() {
    const left = parseConcat();
    const tok = peek();
    if (tok.t === "op" && ["=", "!=", "<>", "<", "<=", ">", ">="].includes(tok.v)) {
      next();
      return { type: "cmp", op: tok.v === "<>" ? "!=" : tok.v, left, right: parseConcat() };
    }
    let negate = false;
    if (isKw("not") && (isKw("in", 1) || isKw("like", 1) || isKw("between", 1))) { next(); negate = true; }
    if (acceptKw("is")) {
      const not = !!acceptKw("not");
      if (acceptKw("null")) return { type: "isnull", arg: left, not };
      if (acceptKw("true")) return { type: "cmp", op: not ? "!=" : "=", left, right: { type: "lit", v: true } };
      if (acceptKw("false")) return { type: "cmp", op: not ? "!=" : "=", left, right: { type: "lit", v: false } };
      fail("Expected NULL, TRUE or FALSE after IS");
    }
    if (acceptKw("in")) {
      if (isKw("unnest")) {
        next(); expectOp("(");
        const arr = parseExpr();
        expectOp(")");
        return wrapNot({ type: "inarray", arg: left, array: arr }, negate);
      }
      expectOp("(");
      if (isKw("select")) fail("IN (SELECT …) isn't supported; use IN UNNEST(array) or a list of values");
      const list = [];
      do list.push(parseExpr()); while (acceptOp(","));
      expectOp(")");
      return wrapNot({ type: "in", arg: left, list }, negate);
    }
    if (acceptKw("like")) return wrapNot({ type: "like", arg: left, pattern: parseConcat() }, negate);
    if (acceptKw("between")) {
      const lo = parseConcat();
      expectKw("and");
      const hi = parseConcat();
      return wrapNot({ type: "between", arg: left, lo, hi }, negate);
    }
    return left;
  }
  const wrapNot = (e, n) => (n ? { type: "not", arg: e } : e);
  function parseConcat() {
    let left = parseAdd();
    while (isOp("||")) { next(); left = { type: "func", name: "CONCAT", args: [left, parseAdd()] }; }
    return left;
  }
  function parseAdd() {
    let left = parseMul();
    while (isOp("+") || isOp("-")) { const op = next().v; left = { type: "arith", op, left, right: parseMul() }; }
    return left;
  }
  function parseMul() {
    let left = parseUnary();
    while (isOp("*") || isOp("/") || isOp("%")) { const op = next().v; left = { type: "arith", op, left, right: parseUnary() }; }
    return left;
  }
  function parseUnary() {
    if (isOp("-")) { next(); const arg = parseUnary(); return arg.type === "lit" && typeof arg.v === "number" ? { ...arg, v: -arg.v } : { type: "arith", op: "-", left: { type: "lit", v: 0 }, right: arg }; }
    if (isOp("+")) { next(); return parseUnary(); }
    return parsePostfix(parsePrimary());
  }
  function parsePostfix(e) {
    for (;;) {
      if (isOp("[")) {
        next();
        // arr[OFFSET(n)] / arr[ORDINAL(n)] / arr[SAFE_OFFSET(n)] / arr[n]
        let mode = "offset";
        let index;
        if (peek().t === "ident" && /^(safe_)?(offset|ordinal)$/i.test(peek().v) && isOp("(", 1)) {
          mode = next().v.toLowerCase().replace("safe_", "");
          expectOp("(");
          index = parseExpr();
          expectOp(")");
        } else if (isKw("offset") && isOp("(", 1)) {
          next(); expectOp("("); index = parseExpr(); expectOp(")");
        } else index = parseExpr();
        expectOp("]");
        e = { type: "index", arg: e, index, ordinal: mode === "ordinal" };
        continue;
      }
      if (isOp(".") && (peek(1).t === "ident" || peek(1).t === "kw")) {
        next();
        const name = next();
        e = { type: "field", arg: e, name: name.raw ?? name.v };
        continue;
      }
      return e;
    }
  }
  function parsePrimary() {
    const tok = peek();
    if (tok.t === "num") { next(); return { type: "lit", v: tok.v, int: tok.int }; }
    if (tok.t === "str") { next(); return { type: "lit", v: tok.v }; }
    if (isKw("true")) { next(); return { type: "lit", v: true }; }
    if (isKw("false")) { next(); return { type: "lit", v: false }; }
    if (isKw("null")) { next(); return { type: "lit", v: null }; }
    if (isKw("interval")) {
      next();
      const amount = parseAdd();
      const unit = identName().toUpperCase();
      return { type: "interval", amount, unit };
    }
    if (isOp("(")) {
      next();
      if (isKw("select")) {
        const sub = parseQuery();
        expectOp(")");
        return { type: "subquery", query: sub, pos: tok.pos };
      }
      const e = parseExpr();
      expectOp(")");
      return e;
    }
    if (isKw("exists")) {
      next(); expectOp("(");
      const sub = parseQuery();
      expectOp(")");
      return { type: "exists", query: sub, pos: tok.pos };
    }
    if (isKw("case")) {
      next();
      let subject = null;
      if (!isKw("when")) subject = parseExpr();
      const whens = [];
      while (acceptKw("when")) {
        const when = parseExpr();
        expectKw("then");
        whens.push({ when, then: parseExpr() });
      }
      let otherwise = null;
      if (acceptKw("else")) otherwise = parseExpr();
      expectKw("end");
      return { type: "case", subject, whens, otherwise };
    }
    if (isKw("cast") || isKw("safe_cast")) {
      const safe = next().v === "safe_cast";
      expectOp("(");
      const arg = parseExpr();
      expectKw("as");
      const to = parseTypeName();
      expectOp(")");
      return { type: "cast", arg, to, safe };
    }
    if (isKw("extract")) {
      next(); expectOp("(");
      const part = identName().toUpperCase();
      expectKw("from");
      const arg = parseExpr();
      let tz = null;
      if (peek().t === "ident" && peek().v.toLowerCase() === "at") { next(); next(); tz = parseExpr(); } // AT TIME ZONE
      expectOp(")");
      return { type: "extract", part, arg, tz };
    }
    if (isKw("left") && isOp("(", 1)) { next(); return parseCall("LEFT", tok); }
    if (tok.t === "ident" || (tok.t === "kw" && ["first", "last"].includes(tok.v))) {
      next();
      const name = tok.raw ?? tok.v;
      if (isOp("(") && !tok.quoted) return parseCall(name.toUpperCase(), tok);
      // CURRENT_DATE / CURRENT_TIMESTAMP without parentheses
      if (/^current_(date|timestamp)$/i.test(name)) return { type: "func", name: name.toUpperCase(), args: [] };
      const path = tok.quoted ? tok.v.split(".") : [name];
      while (isOp(".") && (peek(1).t === "ident" || peek(1).t === "kw")) {
        next();
        const part = next();
        if (part.quoted) path.push(...part.v.split("."));
        else path.push(part.raw ?? part.v);
      }
      return { type: "col", path, pos: tok.pos };
    }
    if (isOp("*")) fail('"*" is only allowed in SELECT lists and COUNT(*)');
    fail(`Unexpected ${describe(tok)}`);
  }
  function parseCall(name, tok) {
    expectOp("(");
    const call = { type: "func", name, args: [], distinct: false, star: false, pos: tok.pos };
    if (acceptOp(")")) return call;
    if (isOp("*")) { next(); call.star = true; expectOp(")"); return call; }
    if (acceptKw("distinct")) call.distinct = true;
    do call.args.push(parseExpr()); while (acceptOp(","));
    // ARRAY_AGG / STRING_AGG (x ORDER BY … LIMIT n) — ORDER BY and LIMIT are accepted and applied after.
    if (isKw("order")) {
      next(); expectKw("by");
      call.orderBy = [];
      do { const expr = parseExpr(); const desc = !!acceptKw("desc"); if (!desc) acceptKw("asc"); call.orderBy.push({ expr, desc }); } while (acceptOp(","));
    }
    if (acceptKw("limit")) call.limit = next().v;
    expectOp(")");
    return call;
  }
  function parseTypeName() {
    const t = identName().toUpperCase();
    // ARRAY<…> / STRUCT<…> aren't castable here; plain scalar types only.
    return t;
  }

  const query = parseQuery();
  acceptOp(";");
  if (peek().t !== "eof") fail(`Unexpected ${describe(peek())}${peek().t === "kw" ? " (multiple statements and this clause aren't supported)" : ""}`);
  return query;
}

export function lineCol(sql, pos) {
  const before = sql.slice(0, pos);
  const line = before.split("\n").length;
  const col = pos - before.lastIndexOf("\n");
  return `${line}:${col}`;
}
