// AST (parser.js) → MongoDB aggregation pipeline.
//
// The FROM table is resolved beforehand (planner.js) into one or more collections; a wildcard
// table (`events_*`) becomes the first collection plus $unionWith for the others, with a
// `_TABLE_SUFFIX` field. Conditions on `_TABLE_SUFFIX` alone are evaluated here, against each
// suffix, to drop collections the query can't need — the equivalent of BigQuery partition pruning.
import { SqlError } from "./parser.js";

const AGGREGATES = new Set(["COUNT", "SUM", "AVG", "MIN", "MAX", "COUNTIF", "ANY_VALUE", "ARRAY_AGG", "STRING_AGG", "APPROX_COUNT_DISTINCT", "LOGICAL_AND", "LOGICAL_OR"]);
const NONDETERMINISTIC = new Set(["CURRENT_TIMESTAMP", "CURRENT_DATE", "CURRENT_DATETIME", "RAND", "GENERATE_UUID"]);

const strip = (e) => JSON.stringify(e, (k, v) => (k === "pos" ? undefined : v));
const lit = (v) => ({ $literal: v });

export function containsAggregate(e) {
  if (!e || typeof e !== "object") return false;
  if (e.type === "subquery" || e.type === "exists") return false; // their aggregates are local
  if (e.type === "func" && AGGREGATES.has(e.name)) return true;
  return Object.values(e).some((v) => (Array.isArray(v) ? v.some(containsAggregate) : typeof v === "object" && containsAggregate(v)));
}

/**
 * @param ast   parsed SELECT
 * @param table { db, collections: [{ name, suffix }], wildcard, alias, label }
 */
export function compile(ast, table) {
  const state = {
    rootFields: new Set(),
    star: false,
    usesSuffix: false,
    nondeterministic: false,
    varSeq: 0,
    warnings: [],
  };
  const tableAlias = ast.from[0]?.alias ?? null;
  const tableName = table?.label?.split(".").pop() ?? null;
  const unnests = new Map(); // alias → { field, offsetField }

  // ── Column resolution ─────────────────────────────────────────────────────
  function resolveCol(path, scope) {
    let [p0, ...rest] = path;
    // Innermost subquery element first (UNNEST(arr) AS x → x.field; without alias, fields directly).
    for (let i = scope.elems.length - 1; i >= 0; i--) {
      const el = scope.elems[i];
      if (el.alias && p0 === el.alias) return `$$${el.var}${rest.length ? "." + rest.join(".") : ""}`;
      if (el.offsetAlias && p0 === el.offsetAlias && !rest.length) return `$$${el.var}_i`;
      if (!el.alias && i === scope.elems.length - 1 && !unnests.has(p0) && p0 !== tableAlias) return `$$${el.var}.${path.join(".")}`;
    }
    if (unnests.has(p0)) {
      const u = unnests.get(p0);
      return `$${u.field}${rest.length ? "." + rest.join(".") : ""}`;
    }
    for (const u of unnests.values()) if (u.offsetAlias === p0 && !rest.length) return `$${u.offsetField}`;
    if ((p0 === tableAlias || (p0 === tableName && !tableAlias)) && rest.length) [p0, ...rest] = rest;
    if (p0 === "_TABLE_SUFFIX") {
      if (!table.wildcard) throw new SqlError("Unrecognized name: _TABLE_SUFFIX (only wildcard tables such as `events_*` have it)");
      state.usesSuffix = true;
      return "$_TABLE_SUFFIX";
    }
    state.rootFields.add(p0);
    return "$" + [p0, ...rest].join(".");
  }

  // ── Expressions ───────────────────────────────────────────────────────────
  // hook(e) may return a replacement (used after GROUP BY to point at group keys / accumulators).
  function ex(e, scope, hook) {
    if (hook) {
      const h = hook(e);
      if (h !== undefined) return h;
    }
    const x = (a) => ex(a, scope, hook);
    switch (e.type) {
      case "lit": return lit(e.v);
      case "col": return resolveCol(e.path, scope);
      case "field": return { $getField: { field: e.name, input: x(e.arg) } };
      case "index": return { $arrayElemAt: [x(e.arg), e.ordinal ? { $subtract: [x(e.index), 1] } : x(e.index)] };
      case "and": return { $and: e.args.map(x) };
      case "or": return { $or: e.args.map(x) };
      case "not": return { $not: [x(e.arg)] };
      case "cmp": {
        const op = { "=": "$eq", "!=": "$ne", "<": "$lt", "<=": "$lte", ">": "$gt", ">=": "$gte" }[e.op];
        return { [op]: [x(e.left), x(e.right)] };
      }
      case "isnull": {
        const test = { $eq: [{ $ifNull: [x(e.arg), null] }, null] };
        return e.not ? { $not: [test] } : test;
      }
      case "in": return { $in: [x(e.arg), e.list.map((v) => x(v))] };
      case "inarray": return { $in: [x(e.arg), { $ifNull: [x(e.array), []] }] };
      case "between": return { $and: [{ $gte: [x(e.arg), x(e.lo)] }, { $lte: [x(e.arg), x(e.hi)] }] };
      case "like": {
        if (e.pattern.type !== "lit" || typeof e.pattern.v !== "string") throw new SqlError("LIKE needs a string literal pattern");
        return { $regexMatch: { input: { $ifNull: [x(e.arg), ""] }, regex: likeToRegex(e.pattern.v), options: "s" } };
      }
      case "arith": {
        const op = { "+": "$add", "-": "$subtract", "*": "$multiply", "/": "$divide", "%": "$mod" }[e.op];
        if (e.op === "/") return { $cond: [{ $eq: [x(e.right), 0] }, { $literal: null }, { $divide: [x(e.left), x(e.right)] }] };
        return { [op]: [x(e.left), x(e.right)] };
      }
      case "case": {
        const branches = e.whens.map((w) => ({ case: e.subject ? { $eq: [x(e.subject), x(w.when)] } : x(w.when), then: x(w.then) }));
        return { $switch: { branches, default: e.otherwise ? x(e.otherwise) : null } };
      }
      case "cast": return cast(x(e.arg), e.to, e.safe);
      case "extract": return extract(e.part, x(e.arg), e.tz ? x(e.tz) : "UTC");
      case "interval": throw new SqlError("INTERVAL is only allowed inside DATE_ADD / DATE_SUB / TIMESTAMP_ADD / TIMESTAMP_SUB");
      case "subquery": return subquery(e.query, scope, hook, false);
      case "exists": return subquery(e.query, scope, hook, true);
      case "func": return func(e, scope, hook);
      default: throw new SqlError(`Unsupported expression ${e.type}`);
    }
  }

  function func(e, scope, hook) {
    const x = (a) => ex(a, scope, hook);
    const a = e.args.map(x);
    const n = e.name;
    const need = (min, max = min) => {
      if (e.args.length < min || e.args.length > max) throw new SqlError(`No matching signature for function ${n} with ${e.args.length} argument(s)`);
    };
    if (AGGREGATES.has(n)) throw new SqlError(`Aggregate function ${n} not allowed in ${scope.where ? "WHERE clause" : "this context"}`);
    if (NONDETERMINISTIC.has(n)) state.nondeterministic = true;
    const tz = (i) => (e.args[i] ? a[i] : "UTC");
    switch (n) {
      // strings
      case "LOWER": need(1); return { $toLower: a[0] };
      case "UPPER": need(1); return { $toUpper: a[0] };
      case "LENGTH": case "CHAR_LENGTH": need(1); return { $cond: [{ $eq: [{ $ifNull: [a[0], null] }, null] }, null, { $strLenCP: { $toString: a[0] } }] };
      case "CONCAT": return { $cond: [{ $in: [null, a.map((v) => ({ $ifNull: [v, null] }))] }, null, { $concat: a.map((v) => ({ $toString: v })) }] };
      case "TRIM": case "LTRIM": case "RTRIM": need(1, 2); return { [{ TRIM: "$trim", LTRIM: "$ltrim", RTRIM: "$rtrim" }[n]]: { input: a[0], ...(a[1] ? { chars: a[1] } : {}) } };
      case "SUBSTR": case "SUBSTRING": need(2, 3); return { $substrCP: [a[0], { $subtract: [a[1], 1] }, a[2] ?? { $strLenCP: a[0] }] };
      case "LEFT": need(2); return { $substrCP: [a[0], 0, a[1]] };
      case "RIGHT": need(2); return { $substrCP: [a[0], { $max: [0, { $subtract: [{ $strLenCP: a[0] }, a[1]] }] }, a[1]] };
      case "REPLACE": need(3); return { $replaceAll: { input: a[0], find: a[1], replacement: a[2] } };
      case "SPLIT": need(1, 2); return { $split: [a[0], a[1] ?? ","] };
      case "STARTS_WITH": need(2); return { $eq: [{ $indexOfCP: [a[0], a[1]] }, 0] };
      case "ENDS_WITH": need(2); return { $eq: [{ $substrCP: [a[0], { $max: [0, { $subtract: [{ $strLenCP: a[0] }, { $strLenCP: a[1] }] }] }, { $strLenCP: a[1] }] }, a[1]] };
      case "CONTAINS_SUBSTR": case "STRPOS": need(2); return n === "STRPOS" ? { $add: [{ $indexOfCP: [a[0], a[1]] }, 1] } : { $gte: [{ $indexOfCP: [{ $toLower: { $toString: a[0] } }, { $toLower: a[1] }] }, 0] };
      case "REGEXP_CONTAINS": need(2); return { $regexMatch: { input: { $ifNull: [a[0], ""] }, regex: a[1] } };
      case "REGEXP_EXTRACT": need(2); return { $let: { vars: { m: { $regexFind: { input: { $ifNull: [a[0], ""] }, regex: a[1] } } }, in: { $ifNull: [{ $arrayElemAt: ["$$m.captures", 0] }, "$$m.match"] } } };
      case "FORMAT": need(2, 9); return { $concat: a.slice(1).map((v) => ({ $toString: v })) };
      case "TO_JSON_STRING": need(1, 2); return { $function: { body: "function(v){return JSON.stringify(v)}", args: [a[0]], lang: "js" } };
      // null handling / conditionals
      case "COALESCE": return { $ifNull: a.length > 1 ? a : [a[0], null] };
      case "IFNULL": need(2); return { $ifNull: a };
      case "NULLIF": need(2); return { $cond: [{ $eq: [a[0], a[1]] }, null, a[0]] };
      case "IF": need(3); return { $cond: [a[0], a[1], a[2]] };
      // numbers
      case "ROUND": need(1, 2); return { $round: [a[0], a[1] ?? 0] };
      case "TRUNC": need(1, 2); return { $trunc: [a[0], a[1] ?? 0] };
      case "ABS": need(1); return { $abs: a[0] };
      case "FLOOR": need(1); return { $floor: a[0] };
      case "CEIL": case "CEILING": need(1); return { $ceil: a[0] };
      case "SQRT": need(1); return { $sqrt: a[0] };
      case "POW": case "POWER": need(2); return { $pow: a };
      case "LN": need(1); return { $ln: a[0] };
      case "LOG10": need(1); return { $log10: a[0] };
      case "EXP": need(1); return { $exp: a[0] };
      case "MOD": need(2); return { $mod: a };
      case "DIV": need(2); return { $trunc: [{ $divide: a }, 0] };
      case "SAFE_DIVIDE": need(2); return { $cond: [{ $in: [{ $ifNull: [a[1], 0] }, [0]] }, null, { $divide: a }] };
      case "GREATEST": return { $max: a };
      case "LEAST": return { $min: a };
      case "SIGN": need(1); return { $cmp: [a[0], 0] };
      case "RAND": return { $rand: {} };
      // arrays
      case "ARRAY_LENGTH": need(1); return { $size: { $ifNull: [a[0], []] } };
      case "ARRAY_TO_STRING": need(2); return { $reduce: { input: { $ifNull: [a[0], []] }, initialValue: "", in: { $cond: [{ $eq: ["$$value", ""] }, { $toString: "$$this" }, { $concat: ["$$value", a[1], { $toString: "$$this" }] }] } } };
      case "ARRAY_REVERSE": need(1); return { $reverseArray: a[0] };
      // time
      case "CURRENT_TIMESTAMP": case "CURRENT_DATETIME": return "$$NOW";
      case "CURRENT_DATE": return { $dateToString: { date: "$$NOW", format: "%Y-%m-%d", timezone: tz(0) } };
      case "TIMESTAMP_MICROS": need(1); return { $toDate: { $toLong: { $divide: [a[0], 1000] } } };
      case "TIMESTAMP_MILLIS": need(1); return { $toDate: { $toLong: a[0] } };
      case "TIMESTAMP_SECONDS": need(1); return { $toDate: { $multiply: [{ $toLong: a[0] }, 1000] } };
      case "UNIX_MICROS": need(1); return { $multiply: [{ $toLong: toDate(a[0]) }, 1000] };
      case "UNIX_MILLIS": need(1); return { $toLong: toDate(a[0]) };
      case "UNIX_SECONDS": need(1); return { $toLong: { $divide: [{ $toLong: toDate(a[0]) }, 1000] } };
      case "TIMESTAMP": need(1, 2); return toDate(a[0], tz(1));
      case "DATE": need(1, 3);
        if (e.args.length === 3) return { $dateToString: { date: { $dateFromParts: { year: a[0], month: a[1], day: a[2] } }, format: "%Y-%m-%d" } };
        return { $dateToString: { date: toDate(a[0]), format: "%Y-%m-%d", timezone: tz(1) } };
      case "DATETIME": need(1, 2); return { $dateToString: { date: toDate(a[0]), format: "%Y-%m-%dT%H:%M:%S", timezone: tz(1) } };
      case "FORMAT_TIMESTAMP": case "FORMAT_DATE": case "FORMAT_DATETIME": need(2, 3); return { $dateToString: { date: toDate(a[1]), format: bqFormat(e.args[0]), timezone: tz(2) } };
      case "PARSE_DATE": need(2); return { $dateToString: { date: { $dateFromString: { dateString: a[1], format: bqFormat(e.args[0]) } }, format: "%Y-%m-%d" } };
      case "PARSE_TIMESTAMP": need(2, 3); return { $dateFromString: { dateString: a[1], format: bqFormat(e.args[0]), timezone: tz(2) } };
      case "DATE_ADD": case "DATE_SUB": case "TIMESTAMP_ADD": case "TIMESTAMP_SUB": case "DATETIME_ADD": case "DATETIME_SUB": {
        need(2);
        const iv = e.args[1];
        if (iv.type !== "interval") throw new SqlError(`${n} expects INTERVAL n unit as its second argument`);
        const amount = x(iv.amount);
        const unit = timeUnit(iv.unit);
        const added = { $dateAdd: { startDate: toDate(a[0]), unit, amount: n.endsWith("SUB") ? { $multiply: [amount, -1] } : amount } };
        return n.startsWith("DATE_") ? { $dateToString: { date: added, format: "%Y-%m-%d" } } : added;
      }
      case "DATE_DIFF": case "TIMESTAMP_DIFF": case "DATETIME_DIFF": {
        need(3);
        const unit = e.args[2].type === "col" ? e.args[2].path[0] : e.args[2].v;
        return { $dateDiff: { startDate: toDate(a[1]), endDate: toDate(a[0]), unit: timeUnit(String(unit)) } };
      }
      case "DATE_TRUNC": case "TIMESTAMP_TRUNC": case "DATETIME_TRUNC": {
        need(2, 3);
        const unit = e.args[1].type === "col" ? e.args[1].path[0] : e.args[1].v;
        const t = { $dateTrunc: { date: toDate(a[0]), unit: timeUnit(String(unit)), timezone: tz(2) } };
        return n === "DATE_TRUNC" ? { $dateToString: { date: t, format: "%Y-%m-%d" } } : t;
      }
      case "GENERATE_UUID": return { $function: { body: "function(){return UUID().toString().slice(6,42)}", args: [], lang: "js" } };
      default: throw new SqlError(`Function not found: ${n}`);
    }
  }

  // (SELECT expr FROM UNNEST(arr) [AS a] [WITH OFFSET] [WHERE c] [ORDER BY …] [LIMIT n]) and EXISTS(…)
  function subquery(q, scope, hook, exists) {
    if (q.from.length !== 1 || q.from[0].kind !== "unnest") throw new SqlError("Subqueries must read FROM UNNEST(array) (e.g. SELECT value.int_value FROM UNNEST(event_params) WHERE key = 'ga_session_id')");
    if (q.groupBy.length || q.having) throw new SqlError("GROUP BY inside an UNNEST subquery isn't supported");
    const src = q.from[0];
    const input = { $ifNull: [ex(src.expr, scope, hook), []] };
    const v = `e${++state.varSeq}`;
    const inner = { elems: [...scope.elems, { alias: src.alias, offsetAlias: src.offsetAlias, var: v }], where: scope.where };
    // With an offset alias, iterate over {v, i} pairs so the index is available.
    let list = src.offsetAlias
      ? { $map: { input: { $range: [0, { $size: input }] }, as: "ix", in: { v: { $arrayElemAt: [input, "$$ix"] }, i: "$$ix" } } }
      : input;
    const bind = (body) => (src.offsetAlias ? { $let: { vars: { [v]: `$$${v}p.v`, [`${v}_i`]: `$$${v}p.i` }, in: body } } : body);
    const asVar = src.offsetAlias ? `${v}p` : v;
    if (q.where) list = { $filter: { input: list, as: asVar, cond: bind(ex(q.where, inner, hook)) } };
    if (q.orderBy.length) {
      const sortBy = {};
      for (const o of q.orderBy) {
        if (o.expr.type !== "col") throw new SqlError("ORDER BY inside an UNNEST subquery must name a field of the array element");
        const path = src.alias && o.expr.path[0] === src.alias ? o.expr.path.slice(1) : o.expr.path;
        sortBy[(src.offsetAlias ? "v." : "") + path.join(".")] = o.desc ? -1 : 1;
      }
      list = { $sortArray: { input: list, sortBy } };
    }
    if (q.limit != null) list = { $slice: [list, q.offset ?? 0, q.limit] };
    if (exists) return { $gt: [{ $size: list }, 0] };
    if (q.columns.length !== 1 || q.columns[0].star) throw new SqlError("Scalar subquery must select exactly one column");
    const sel = q.columns[0].expr;
    const mapped = (expr) => ({ $map: { input: list, as: asVar, in: bind(ex(expr, inner, hook)) } });
    if (sel.type === "func" && AGGREGATES.has(sel.name)) {
      const arg = sel.args[0];
      switch (sel.name) {
        case "COUNT": return sel.star ? { $size: list } : { $size: { $filter: { input: mapped(arg), cond: { $ne: [{ $ifNull: ["$$this", null] }, null] } } } };
        case "SUM": return { $sum: mapped(arg) };
        case "AVG": return { $avg: mapped(arg) };
        case "MIN": return { $min: mapped(arg) };
        case "MAX": return { $max: mapped(arg) };
        case "COUNTIF": return { $size: { $filter: { input: mapped(arg), cond: "$$this" } } };
        case "ANY_VALUE": return { $arrayElemAt: [mapped(arg), 0] };
        case "ARRAY_AGG": return mapped(arg);
        case "STRING_AGG": return joinStrings(mapped(arg), sel.args[1] ? ex(sel.args[1], scope, hook) : ",");
        case "LOGICAL_AND": return { $allElementsTrue: [mapped(arg)] };
        case "LOGICAL_OR": return { $anyElementTrue: [mapped(arg)] };
        default: throw new SqlError(`${sel.name} isn't supported inside an UNNEST subquery`);
      }
    }
    return { $arrayElemAt: [mapped(sel), 0] };
  }

  // ── FROM: unnests ──────────────────────────────────────────────────────────
  const rootScope = { elems: [], where: false };
  const unwindStages = [];
  for (const item of ast.from.slice(1)) {
    if (item.kind !== "unnest") throw new SqlError("Only one table per query; join arrays with UNNEST");
    let alias = item.alias;
    if (!alias) {
      if (item.expr.type === "col") alias = item.expr.path[item.expr.path.length - 1];
      else throw new SqlError("UNNEST of an expression needs an alias: UNNEST(…) AS x");
    }
    const field = `__u_${alias}`;
    unwindStages.push({ $addFields: { [field]: ex(item.expr, rootScope) } });
    const offsetField = item.offsetAlias ? `__o_${alias}` : null;
    unwindStages.push({ $unwind: { path: `$${field}`, preserveNullAndEmptyArrays: !!item.left, ...(offsetField ? { includeArrayIndex: offsetField } : {}) } });
    unnests.set(alias, { field, offsetField, offsetAlias: item.offsetAlias });
  }

  // ── WHERE: suffix pruning, index-friendly $match, then the rest ───────────
  let collections = table.collections;
  const conjuncts = flattenAnd(ast.where);
  const rootMatch = {};
  const preExpr = [];
  const postExpr = [];
  const usesUnnest = (e) => referencesAny(e, [...unnests.keys(), ...[...unnests.values()].map((u) => u.offsetAlias).filter(Boolean)]);
  for (const c of conjuncts) {
    if (containsAggregate(c)) throw new SqlError("Aggregate function not allowed in WHERE clause (use HAVING)");
    if (table.wildcard && onlySuffix(c)) {
      collections = collections.filter((col) => evalSuffix(c, col.suffix));
      continue;
    }
    const simple = !usesUnnest(c) && simpleMatch(c, resolveCol, rootScope);
    if (simple) { mergeMatch(rootMatch, simple); continue; }
    (usesUnnest(c) ? postExpr : preExpr).push(c);
  }
  const preStages = [];
  if (Object.keys(rootMatch).length) preStages.push({ $match: rootMatch });
  const whereScope = { elems: [], where: true };
  if (preExpr.length) preStages.push({ $match: { $expr: and(preExpr.map((c) => ex(c, whereScope))) } });
  const postWhere = postExpr.length ? [{ $match: { $expr: and(postExpr.map((c) => ex(c, whereScope))) } }] : [];

  // ── SELECT / GROUP BY ──────────────────────────────────────────────────────
  const items = ast.columns;
  const hasStar = items.some((c) => c.star);
  const grouped = ast.groupBy.length > 0 || items.some((c) => !c.star && containsAggregate(c.expr)) || (ast.having && containsAggregate(ast.having));
  if (hasStar) state.star = true;
  const names = [];
  const usedNames = new Set();
  const nameFor = (c, i) => {
    let name = c.alias ?? (c.expr.type === "col" ? c.expr.path[c.expr.path.length - 1] : c.expr.type === "field" ? c.expr.name : `f${i}_`);
    if (usedNames.has(name)) {
      if (c.alias) throw new SqlError(`Duplicate column names in the result are not supported. Found duplicate(s): ${name}`);
      let k = 1;
      while (usedNames.has(`${name}_${k}`)) k++;
      name = `${name}_${k}`;
    }
    if (name.startsWith("$") || name.includes(".")) throw new SqlError(`Invalid column name ${name}`);
    usedNames.add(name);
    return name;
  };
  const selected = items.map((c, i) => (c.star ? null : { ...c, name: nameFor(c, i) }));
  for (const s of selected) if (s) names.push(s.name);
  const aliasExpr = new Map(selected.filter(Boolean).map((s) => [s.name, s.expr]));

  const stages = [];
  let emptyAggregateDefaults = null;
  const hidden = [];
  const sortSpec = {};
  const orderTargets = [];

  if (grouped) {
    if (hasStar) throw new SqlError("SELECT * expands to columns that are neither grouped nor aggregated");
    const keyExprs = ast.groupBy.map((g) => {
      if (g.type === "lit" && g.int) {
        const s = selected[g.v - 1];
        if (!s) throw new SqlError(`GROUP BY ordinal ${g.v} is out of range`);
        return s.expr;
      }
      if (g.type === "col" && g.path.length === 1 && aliasExpr.has(g.path[0])) return aliasExpr.get(g.path[0]);
      return g;
    });
    const keyIndex = new Map(keyExprs.map((k, i) => [strip(k), i]));
    const accumulators = {};
    const aggIndex = new Map();
    const defaults = {};
    const aliasing = new Set();
    const post = {}; // post-group fix-ups for accumulators that need finishing (distinct counts, joins)
    const hook = (e) => {
      const k = strip(e);
      if (keyIndex.has(k)) return `$_id.g${keyIndex.get(k)}`;
      if (e.type === "func" && AGGREGATES.has(e.name)) {
        if (!aggIndex.has(k)) {
          const id = `a${aggIndex.size}`;
          aggIndex.set(k, id);
          const [acc, fin, dflt] = accumulator(e, (a) => ex(a, rootScope));
          accumulators[id] = acc;
          defaults[id] = dflt;
          post[id] = fin ? fin(`$${id}`) : `$${id}`;
        }
        return post[aggIndex.get(k)];
      }
      // HAVING / ORDER BY may name a SELECT alias (HAVING dau > 0).
      if (e.type === "col" && e.path.length === 1 && aliasExpr.has(e.path[0]) && !aliasing.has(e.path[0])) {
        aliasing.add(e.path[0]);
        try { return ex(aliasExpr.get(e.path[0]), rootScope, hook); } finally { aliasing.delete(e.path[0]); }
      }
      if (e.type === "col") {
        const k0 = e.path[0];
        if (unnests.has(k0) && keyExprs.some((g) => g.type === "col" && g.path[0] === k0 && g.path.length === 1)) return undefined;
        throw new SqlError(`SELECT list expression references column ${e.path.join(".")} which is neither grouped nor aggregated`);
      }
      return undefined;
    };
    const project = { _id: 0 };
    for (const s of selected) project[s.name] = ex(s.expr, rootScope, hook);
    let having = null;
    if (ast.having) having = ex(ast.having, rootScope, hook);
    ast.orderBy.forEach((o, i) => {
      const target = outputTarget(o.expr, selected, names);
      if (target) { sortSpec[target] = o.desc ? -1 : 1; return; }
      const h = `__s${i}`;
      project[h] = ex(o.expr, rootScope, hook);
      hidden.push(h);
      sortSpec[h] = o.desc ? -1 : 1;
    });
    const groupId = keyExprs.length ? Object.fromEntries(keyExprs.map((k, i) => [`g${i}`, ex(k, rootScope)])) : null;
    stages.push({ $group: { _id: groupId, ...accumulators } });
    if (!keyExprs.length) emptyAggregateDefaults = { _id: null, ...defaults };
    if (having) { project.__having = having; hidden.push("__having"); }
    stages.push({ $project: project });
    if (having) stages.push({ $match: { __having: true } });
    // aggregate query without GROUP BY over zero rows still returns one row (BigQuery semantics)
  } else if (hasStar) {
    const extras = {};
    for (const s of selected) if (s) extras[s.name] = ex(s.expr, rootScope);
    const starItem = items.find((c) => c.star);
    for (const [alias, u] of unnests) extras[alias] = `$${u.field}`;
    for (const u of unnests.values()) if (u.offsetAlias) extras[u.offsetAlias] = `$${u.offsetField}`;
    if (starItem.qualifier && unnests.has(starItem.qualifier)) {
      stages.push({ $replaceWith: { $mergeObjects: [`$${unnests.get(starItem.qualifier).field}`, extras] } });
    } else if (Object.keys(extras).length) stages.push({ $addFields: extras });
    ast.orderBy.forEach((o, i) => {
      const t = o.expr.type === "col" && o.expr.path.length === 1 && extras[o.expr.path[0]] ? o.expr.path[0] : null;
      if (t) { sortSpec[t] = o.desc ? -1 : 1; return; }
      if (o.expr.type === "lit" && o.expr.int) throw new SqlError("ORDER BY ordinals can't be used with SELECT *");
      const h = `__s${i}`;
      stages.push({ $addFields: { [h]: ex(o.expr, rootScope) } });
      hidden.push(h);
      sortSpec[h] = o.desc ? -1 : 1;
    });
    const drop = [...starItem.except, ...[...unnests.values()].flatMap((u) => [u.field, u.offsetField].filter(Boolean))];
    if (table.wildcard) drop.push("_TABLE_SUFFIX");
    state.starDrop = [...new Set(drop), ...hidden];
  } else {
    const project = { _id: 0 };
    for (const s of selected) project[s.name] = ex(s.expr, rootScope);
    if (!ast.distinct) {
      ast.orderBy.forEach((o, i) => {
        const target = outputTarget(o.expr, selected, names);
        if (target) { sortSpec[target] = o.desc ? -1 : 1; return; }
        const h = `__s${i}`;
        project[h] = ex(o.expr, rootScope);
        hidden.push(h);
        sortSpec[h] = o.desc ? -1 : 1;
      });
    }
    stages.push({ $project: project });
  }

  if (ast.distinct) {
    stages.push({ $group: { _id: "$$ROOT" } }, { $replaceWith: "$_id" });
    if (grouped || !hasStar) {
      for (const o of ast.orderBy) {
        const target = outputTarget(o.expr, selected, names);
        if (!target) throw new SqlError("ORDER BY clause expression references a column that isn't in the SELECT DISTINCT list");
        if (!(target in sortSpec)) sortSpec[target] = o.desc ? -1 : 1;
      }
    }
  }
  if (Object.keys(sortSpec).length) stages.push({ $sort: sortSpec });
  if (ast.offset) stages.push({ $skip: ast.offset });
  if (ast.limit != null) stages.push({ $limit: ast.limit });
  const drop = state.starDrop ?? hidden;
  if (drop.length) stages.push({ $unset: drop });

  // ── Assemble: base collection + unions ────────────────────────────────────
  if (!collections.length) throw new SqlError("No tables match the wildcard and _TABLE_SUFFIX filter");
  const branch = (col) => [...(table.wildcard ? [{ $addFields: { _TABLE_SUFFIX: col.suffix } }] : []), ...preStages];
  const [first, ...others] = collections;
  const pipeline = [
    ...branch(first),
    ...others.map((col) => ({ $unionWith: { coll: col.name, pipeline: branch(col) } })),
    ...unwindStages,
    ...postWhere,
    ...stages,
  ];

  return {
    db: table.db,
    collection: first.name,
    collections,
    pipeline,
    columns: hasStar ? null : names,
    rootFields: state.star ? null : [...state.rootFields],
    nondeterministic: state.nondeterministic,
    emptyAggregateDefaults,
    postGroupStages: emptyAggregateDefaults ? stages.slice(stages.findIndex((s) => s.$group) + 1) : null,
    warnings: state.warnings,
  };

}

// ── Helpers ─────────────────────────────────────────────────────────────────
function accumulator(e, x) {
  const arg = e.args[0];
  switch (e.name) {
    case "COUNT":
      if (e.star) return [{ $sum: 1 }, null, 0];
      if (e.distinct) return [{ $addToSet: x(arg) }, (r) => ({ $size: { $filter: { input: r, cond: { $ne: ["$$this", null] } } } }), []];
      return [{ $sum: { $cond: [{ $eq: [{ $ifNull: [x(arg), null] }, null] }, 0, 1] } }, null, 0];
    case "APPROX_COUNT_DISTINCT": return [{ $addToSet: x(arg) }, (r) => ({ $size: { $filter: { input: r, cond: { $ne: ["$$this", null] } } } }), []];
    case "COUNTIF": return [{ $sum: { $cond: [x(arg), 1, 0] } }, null, 0];
    case "SUM":
      if (e.distinct) return [{ $addToSet: x(arg) }, (r) => ({ $sum: r }), []];
      // SUM over only NULLs is NULL in BigQuery; $sum gives 0, so count the non-null inputs too.
      return [{ $push: { $ifNull: [x(arg), "$$REMOVE"] } }, (r) => ({ $cond: [{ $eq: [{ $size: r }, 0] }, null, { $sum: r }] }), []];
    case "AVG": return [{ $avg: x(arg) }, null, null];
    case "MIN": return [{ $min: x(arg) }, null, null];
    case "MAX": return [{ $max: x(arg) }, null, null];
    case "ANY_VALUE": return [{ $first: x(arg) }, null, null];
    case "LOGICAL_AND": return [{ $min: x(arg) }, null, null];
    case "LOGICAL_OR": return [{ $max: x(arg) }, null, null];
    case "ARRAY_AGG": {
      if (e.orderBy?.length) {
        const keys = Object.fromEntries(e.orderBy.map((o, i) => [`k${i}`, x(o.expr)]));
        const sortBy = Object.fromEntries(e.orderBy.map((o, i) => [`k${i}`, o.desc ? -1 : 1]));
        return [{ $push: { v: x(arg), ...keys } }, (r) => sliceTo({ $map: { input: { $sortArray: { input: r, sortBy } }, in: "$$this.v" } }, e.limit), []];
      }
      return [e.distinct ? { $addToSet: x(arg) } : { $push: x(arg) }, e.limit ? (r) => sliceTo(r, e.limit) : null, []];
    }
    case "STRING_AGG": {
      const sep = e.args[1]?.type === "lit" ? e.args[1].v : ",";
      return [{ $push: x(arg) }, (r) => joinStrings(r, sep), null];
    }
    default: throw new SqlError(`Unsupported aggregate ${e.name}`);
  }
}

const sliceTo = (arr, n) => (n ? { $slice: [arr, n] } : arr);
const joinStrings = (arr, sep) => ({
  $reduce: { input: { $filter: { input: arr, cond: { $ne: ["$$this", null] } } }, initialValue: null, in: { $cond: [{ $eq: ["$$value", null] }, { $toString: "$$this" }, { $concat: ["$$value", sep, { $toString: "$$this" }] }] } },
});

function cast(v, to, safe) {
  const type = { STRING: "string", INT64: "long", INTEGER: "long", INT: "long", FLOAT64: "double", FLOAT: "double", NUMERIC: "decimal", BIGNUMERIC: "decimal", BOOL: "bool", BOOLEAN: "bool", TIMESTAMP: "date" }[to];
  if (to === "DATE") return { $dateToString: { date: toDate(v), format: "%Y-%m-%d" } };
  if (!type) throw new SqlError(`CAST to ${to} isn't supported`);
  // BigQuery casts FLOAT64 → INT64 by rounding; $toLong truncates.
  const input = type === "long" ? { $cond: [{ $eq: [{ $type: v }, "double"] }, { $round: [v, 0] }, v] } : v;
  return { $convert: { input, to: type, ...(safe ? { onError: null } : {}), onNull: null } };
}

function extract(part, v, tz) {
  const d = toDate(v);
  const op = { YEAR: "$year", MONTH: "$month", DAY: "$dayOfMonth", DAYOFWEEK: "$dayOfWeek", DAYOFYEAR: "$dayOfYear", HOUR: "$hour", MINUTE: "$minute", SECOND: "$second", MILLISECOND: "$millisecond", WEEK: "$week", ISOWEEK: "$isoWeek", ISOYEAR: "$isoWeekYear" }[part];
  if (part === "DATE") return { $dateToString: { date: d, format: "%Y-%m-%d", timezone: tz } };
  if (part === "QUARTER") return { $ceil: { $divide: [{ $month: { date: d, timezone: tz } }, 3] } };
  if (!op) throw new SqlError(`EXTRACT ${part} isn't supported`);
  return { [op]: { date: d, timezone: tz } };
}

// A value used as a date: Date stays; 'YYYY-MM-DD' / ISO strings are parsed; numbers are millis.
function toDate(v, timezone) {
  return { $switch: { branches: [{ case: { $eq: [{ $type: v }, "date"] }, then: v }, { case: { $eq: [{ $type: v }, "string"] }, then: { $dateFromString: { dateString: v, ...(timezone ? { timezone } : {}), onError: null } } }], default: { $convert: { input: v, to: "date", onError: null, onNull: null } } } };
}

function timeUnit(u) {
  const unit = { MICROSECOND: "millisecond", MILLISECOND: "millisecond", SECOND: "second", MINUTE: "minute", HOUR: "hour", DAY: "day", WEEK: "week", MONTH: "month", QUARTER: "quarter", YEAR: "year" }[u.toUpperCase()];
  if (!unit) throw new SqlError(`Unsupported date part ${u}`);
  return unit;
}

// BigQuery format elements → MongoDB $dateToString (most are the same).
function bqFormat(arg) {
  if (arg.type !== "lit" || typeof arg.v !== "string") throw new SqlError("The format must be a string literal");
  return arg.v.replace(/%F/g, "%Y-%m-%d").replace(/%T/g, "%H:%M:%S").replace(/%e/g, "%d").replace(/%E\*?S/g, "%S");
}

function likeToRegex(p) {
  let r = "^";
  for (const ch of p) r += ch === "%" ? ".*" : ch === "_" ? "." : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return r + "$";
}

function flattenAnd(e) {
  if (!e) return [];
  return e.type === "and" ? e.args.flatMap(flattenAnd) : [e];
}
const and = (list) => (list.length === 1 ? list[0] : { $and: list });

function referencesAny(e, names) {
  if (!e || typeof e !== "object") return false;
  if (e.type === "col" && names.includes(e.path[0])) return true;
  return Object.values(e).some((v) => (Array.isArray(v) ? v.some((x) => referencesAny(x, names)) : typeof v === "object" && referencesAny(v, names)));
}

function onlySuffix(e) {
  let found = false;
  const ok = (n) => {
    if (!n || typeof n !== "object") return true;
    if (n.type === "col") { if (n.path.length === 1 && n.path[0] === "_TABLE_SUFFIX") { found = true; return true; } return false; }
    if (n.type === "subquery" || n.type === "exists" || n.type === "func") return n.type === "func" && ["CONCAT", "SUBSTR", "LOWER", "UPPER", "FORMAT_DATE", "REPLACE"].includes(n.name) && n.args.every(ok);
    return Object.values(n).every((v) => (Array.isArray(v) ? v.every(ok) : typeof v !== "object" || ok(v)));
  };
  return ok(e) && found;
}

function evalSuffix(e, suffix) {
  const v = (n) => {
    switch (n.type) {
      case "lit": return n.v;
      case "col": return suffix;
      case "cmp": { const a = v(n.left), b = v(n.right); return { "=": a === b, "!=": a !== b, "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b }[n.op]; }
      case "between": { const a = v(n.arg); return a >= v(n.lo) && a <= v(n.hi); }
      case "in": return n.list.map(v).includes(v(n.arg));
      case "like": return new RegExp(likeToRegex(n.pattern.v)).test(v(n.arg));
      case "and": return n.args.every(v);
      case "or": return n.args.some(v);
      case "not": return !v(n.arg);
      case "func":
        if (n.name === "CONCAT") return n.args.map(v).join("");
        if (n.name === "SUBSTR") { const [s, p, l] = n.args.map(v); return String(s).substr(p - 1, l); }
        if (n.name === "LOWER") return String(v(n.args[0])).toLowerCase();
        if (n.name === "UPPER") return String(v(n.args[0])).toUpperCase();
        if (n.name === "REPLACE") { const [s, a, b] = n.args.map(v); return String(s).replaceAll(a, b); }
        return true;
      default: return true;
    }
  };
  return !!v(e);
}

// `field op literal` (and IN / IS NULL / BETWEEN / prefix LIKE) → plain query, so indexes apply.
function simpleMatch(c, resolveCol, scope) {
  const path = (n) => {
    if (n.type !== "col") return null;
    if (n.path[0] === "_TABLE_SUFFIX") return null;
    const r = resolveCol(n.path, scope);
    return r.startsWith("$") && !r.startsWith("$$") ? r.slice(1) : null;
  };
  const isLit = (n) => n.type === "lit" && n.v !== null;
  if (c.type === "cmp") {
    const flip = { "<": ">", "<=": ">=", ">": "<", ">=": "<=", "=": "=", "!=": "!=" };
    let [l, r, op] = [c.left, c.right, c.op];
    if (!path(l) && path(r)) [l, r, op] = [r, l, flip[op]];
    const p = path(l);
    if (!p || !isLit(r)) return null;
    const m = { "=": "$eq", "!=": "$ne", "<": "$lt", "<=": "$lte", ">": "$gt", ">=": "$gte" }[op];
    return { [p]: { [m]: r.v } };
  }
  if (c.type === "in" && path(c.arg) && c.list.every(isLit)) return { [path(c.arg)]: { $in: c.list.map((x) => x.v) } };
  if (c.type === "isnull" && path(c.arg)) return { [path(c.arg)]: c.not ? { $ne: null } : { $eq: null } };
  if (c.type === "between" && path(c.arg) && isLit(c.lo) && isLit(c.hi)) return { [path(c.arg)]: { $gte: c.lo.v, $lte: c.hi.v } };
  if (c.type === "like" && path(c.arg) && isLit(c.pattern) && /^[^%_]*%$/.test(c.pattern.v)) {
    return { [path(c.arg)]: { $regex: "^" + c.pattern.v.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") } };
  }
  return null;
}

function mergeMatch(target, m) {
  for (const [k, v] of Object.entries(m)) {
    if (!(k in target)) target[k] = v;
    else {
      target.$and = target.$and ?? [];
      target.$and.push({ [k]: v });
    }
  }
}

// ORDER BY alias / ordinal / an expression identical to a SELECT item → that output column.
function outputTarget(e, selected, names) {
  if (e.type === "lit" && e.int) {
    const name = names[e.v - 1];
    if (!name) throw new SqlError(`ORDER BY ordinal ${e.v} is out of range`);
    return name;
  }
  if (e.type === "col" && e.path.length === 1 && names.includes(e.path[0])) return e.path[0];
  const key = strip(e);
  const hit = selected.find((s) => s && strip(s.expr) === key);
  return hit ? hit.name : null;
}
