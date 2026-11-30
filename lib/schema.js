// Schema tab: MongoDB has no fixed schema, so Studio infers one from a random sample of documents
// and shows it the way BigQuery does — name, type, mode (NULLABLE / REPEATED), nested RECORDs as a
// tree — plus how often each field is present in the sample. Cached per collection for 10 minutes.
import { BSON } from "mongodb";
import { config } from "./config.js";
import { mongo } from "./mongo.js";
import { describe } from "./descriptions.js";

const cache = new Map();
const TTL_MS = 10 * 60 * 1000;

const BQ_TYPE = {
  string: "STRING", int: "INTEGER", long: "INTEGER", double: "FLOAT", decimal: "NUMERIC", bool: "BOOLEAN",
  date: "TIMESTAMP", timestamp: "TIMESTAMP", objectId: "STRING", binData: "BYTES", object: "RECORD", regex: "STRING",
  null: null, array: null, minKey: "STRING", maxKey: "STRING", javascript: "STRING", symbol: "STRING", uuid: "STRING",
};

function bsonType(v) {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return "array";
  if (v instanceof Date) return "date";
  switch (v?._bsontype) {
    case "ObjectId": return "objectId";
    case "Long": return "long";
    case "Int32": return "int";
    case "Double": return "double";
    case "Decimal128": return "decimal";
    case "Binary": return v.sub_type === 4 ? "uuid" : "binData";
    case "Timestamp": return "timestamp";
    case "BSONRegExp": return "regex";
    default: break;
  }
  if (typeof v === "string") return "string";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "double";
  if (typeof v === "bigint") return "long";
  if (typeof v === "object") return "object";
  return "string";
}

const newNode = (name) => ({ name, present: 0, nulls: 0, types: new Map(), repeated: false, children: new Map(), bytes: 0 });

function observe(node, v) {
  const t = bsonType(v);
  if (t === "array") {
    node.repeated = true;
    for (const el of v) observeValue(node, el);
    if (!v.length) node.types.set("array", (node.types.get("array") ?? 0) + 1);
    return;
  }
  observeValue(node, v);
}
function observeValue(node, v) {
  const t = bsonType(v);
  if (t === "null") { node.nulls++; return; }
  if (t === "array") { node.types.set("array", (node.types.get("array") ?? 0) + 1); return; } // array of arrays
  node.types.set(t, (node.types.get(t) ?? 0) + 1);
  if (t === "object") for (const [k, cv] of Object.entries(v)) {
    if (!node.children.has(k)) node.children.set(k, newNode(k));
    const child = node.children.get(k);
    child.present++;
    observe(child, cv);
  }
}

function toField(node, path, sampled, parentPresent) {
  const types = [...node.types.keys()].filter((t) => t !== "array");
  const bq = [...new Set(types.map((t) => BQ_TYPE[t]).filter(Boolean))];
  let type = bq.length === 1 ? bq[0] : bq.length === 0 ? (node.repeated ? "STRING" : "NULL") : bq.every((t) => ["INTEGER", "FLOAT", "NUMERIC"].includes(t)) ? "FLOAT" : "JSON";
  if (node.children.size && type !== "RECORD" && type !== "JSON") type = "JSON";
  const field = {
    name: node.name,
    path,
    type,
    mode: node.repeated ? "REPEATED" : "NULLABLE",
    bsonTypes: types.length ? types : ["null"],
    // Share of documents (or of the parent's occurrences) that have this field non-null.
    coverage: parentPresent ? Math.min(1, (node.present - (node.repeated ? 0 : node.nulls)) / parentPresent) : 0,
    description: describe(path),
  };
  if (node.children.size) field.fields = [...node.children.values()].map((c) => toField(c, `${path}.${c.name}`, sampled, Math.max(1, totalOccurrences(node))));
  return field;
}
const totalOccurrences = (node) => [...node.types.entries()].filter(([t]) => t === "object").reduce((a, [, n]) => a + n, 0);

export async function inferSchema(dbName, collName, { refresh = false } = {}) {
  const key = `${dbName}\u0000${collName}`;
  const hit = cache.get(key);
  if (hit && !refresh && Date.now() - hit.at < TTL_MS) return hit.schema;
  const coll = (await mongo()).db(dbName).collection(collName);
  const docs = await coll.aggregate([{ $sample: { size: config.sampleSize } }], { maxTimeMS: 30_000 }).toArray();
  const root = newNode("");
  const fieldBytes = new Map();
  for (const d of docs) {
    root.present++;
    observeValue(root, d);
    for (const [k, v] of Object.entries(d)) fieldBytes.set(k, (fieldBytes.get(k) ?? 0) + BSON.calculateObjectSize({ [k]: v }) - 5);
  }
  const fields = [...root.children.values()].map((c) => toField(c, c.name, docs.length, Math.max(1, docs.length)));
  // _id first, then in document order
  fields.sort((a, b) => (a.name === "_id" ? -1 : b.name === "_id" ? 1 : 0));
  const avgDocBytes = docs.length ? docs.reduce((a, d) => a + BSON.calculateObjectSize(d), 0) / docs.length : 0;
  const schema = {
    database: dbName,
    collection: collName,
    sampled: docs.length,
    inferredAt: new Date().toISOString(),
    fields,
    // average stored bytes per document for each top-level field — what a query that reads the
    // field "processes", for the dry-run estimate
    avgFieldBytes: Object.fromEntries([...fieldBytes].map(([k, v]) => [k, v / Math.max(1, docs.length)])),
    avgDocBytes,
  };
  cache.set(key, { at: Date.now(), schema });
  return schema;
}

/** BigQuery-style type text: ARRAY<STRUCT<key STRING, value STRUCT<…>>> — for INFORMATION_SCHEMA. */
export function typeText(field) {
  const inner = field.fields ? `STRUCT<${field.fields.map((f) => `${f.name} ${typeText(f)}`).join(", ")}>` : bqScalar(field.type);
  return field.mode === "REPEATED" ? `ARRAY<${inner}>` : inner;
}
const bqScalar = (t) => ({ INTEGER: "INT64", FLOAT: "FLOAT64", BOOLEAN: "BOOL", RECORD: "STRUCT<>", NULL: "STRING" }[t] ?? t);

export function flattenFields(fields, out = []) {
  for (const f of fields) {
    out.push(f);
    if (f.fields) flattenFields(f.fields, out);
  }
  return out;
}
