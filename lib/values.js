// BSON values → JSON the browser can show, keeping enough to format them (BigQuery-style types).
export function plain(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(plain);
  if (v instanceof Date) return isNaN(v) ? null : v.toISOString();
  switch (v._bsontype) {
    case "Long": { const n = v.toNumber(); return Number.isSafeInteger(n) ? n : v.toString(); }
    case "Int32": case "Double": return v.valueOf();
    case "Decimal128": return v.toString();
    case "ObjectId": return v.toHexString();
    case "Binary": return v.sub_type === 4 ? v.toUUID?.().toString() ?? v.toString("base64") : v.toString("base64");
    case "Timestamp": return v.toString();
    case "BSONRegExp": return `/${v.pattern}/${v.options}`;
    default: break;
  }
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = plain(x);
    return o;
  }
  return v;
}

export const plainRow = (r) => plain(r);

function typeOf(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return "ARRAY";
  if (v instanceof Date) return "TIMESTAMP";
  switch (v._bsontype) {
    case "Long": case "Int32": return "INTEGER";
    case "Double": return "FLOAT";
    case "Decimal128": return "NUMERIC";
    case "ObjectId": return "STRING";
    default: break;
  }
  if (typeof v === "number") return Number.isInteger(v) ? "INTEGER" : "FLOAT";
  if (typeof v === "boolean") return "BOOLEAN";
  if (typeof v === "object") return "RECORD";
  return "STRING";
}

/** Result columns with their types, from the first rows (results have no stored schema). */
export function resultSchema(columns, rows) {
  return columns.map((name) => {
    const types = new Set();
    let repeated = false;
    for (const r of rows) {
      const v = r?.[name];
      const t = typeOf(v);
      if (t === "ARRAY") { repeated = true; for (const el of v) { const et = typeOf(el); if (et) types.add(et); } }
      else if (t) types.add(t);
    }
    const list = [...types];
    const type = list.length === 1 ? list[0] : list.length === 0 ? "STRING" : list.every((t) => t === "INTEGER" || t === "FLOAT") ? "FLOAT" : "JSON";
    return { name, type, mode: repeated ? "REPEATED" : "NULLABLE" };
  });
}
