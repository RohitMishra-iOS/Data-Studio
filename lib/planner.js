// SQL → executable plan + dry-run estimate (BigQuery's query validator).
//
// "Bytes processed" follows BigQuery's on-demand rule: a query pays for the columns it reads, in
// every table it reads. Per collection that is Σ(average stored bytes of each top-level field the
// query names) × document count; SELECT * reads whole documents. Billed bytes are rounded up to
// the MB with a 10 MB minimum per table, and a cache hit bills 0.
import crypto from "node:crypto";
import { parse, SqlError } from "./sql/parser.js";
import { compile } from "./sql/compile.js";
import { resolveTable, listCollections, tableDetails } from "./catalog.js";
import { inferSchema, typeText, flattenFields } from "./schema.js";
import { mongo, studioDb } from "./mongo.js";

const MB = 1024 * 1024;

export async function plan(sql) {
  const ast = parse(sql);
  if (!ast.from.length) {
    // SELECT without FROM: evaluate the expressions once.
    const compiled = compile({ ...ast, from: [] }, { db: null, collections: [{ name: "__none", suffix: null }], wildcard: false, label: "" });
    return { ast, compiled: { ...compiled, pipeline: [{ $documents: [{}] }, ...compiled.pipeline] }, table: null, info: null, noFrom: true };
  }
  if (ast.from[0].kind !== "table") throw new SqlError("FROM must start with a table");
  let table = await resolveTable(ast.from[0].path);
  let info = null;
  if (table.info) {
    info = await materializeInformationSchema(table.db, table.info);
    table = { db: info.db, wildcard: false, label: table.label, collections: [{ name: info.collection, suffix: null }], virtual: true };
  }
  if (table.view) table.collections = table.collections.map((c) => ({ ...c, view: true }));
  const compiled = compile(ast, table);
  return { ast, compiled, table, info };
}

export async function estimate(p) {
  if (p.noFrom || p.info) return { totalBytesProcessed: 0, totalBytesBilled: 0, tables: [] };
  const db = (await mongo()).db(p.compiled.db);
  const cols = p.compiled.collections;
  // One schema sample (the newest table) gives each field's share of a document; every table's
  // own size scales it. Sampling every daily table would make the validator slow on big datasets.
  const sampleFrom = cols.reduce((a, c) => (c.name > a.name ? c : a), cols[0]);
  const schema = await inferSchema(p.compiled.db, sampleFrom.name);
  const share = !p.compiled.rootFields
    ? 1
    : schema.avgDocBytes > 0
      ? Math.min(1, p.compiled.rootFields.reduce((a, f) => a + (schema.avgFieldBytes[f] ?? 0), 0) / schema.avgDocBytes)
      : 0;
  const tables = await Promise.all(cols.map(async (c) => {
    const [stats] = await db.collection(c.name).aggregate([{ $collStats: { storageStats: {} } }]).toArray().catch(() => [null]);
    const count = stats?.storageStats?.count ?? (await db.collection(c.name).estimatedDocumentCount().catch(() => 0));
    // $collStats isn't available on every hosted tier: fall back to the sampled average size
    const size = stats?.storageStats?.size ?? Math.round(count * (schema.avgDocBytes || 0));
    return { collection: c.name, rows: count, bytes: Math.round(size * share) };
  }));
  const total = tables.reduce((a, t) => a + t.bytes, 0);
  const billed = tables.reduce((a, t) => a + Math.max(10 * MB, Math.ceil(t.bytes / MB) * MB), 0);
  return { totalBytesProcessed: total, totalBytesBilled: billed, tables };
}

/** Results-cache key: the exact query text + a fingerprint of every table it reads. */
export function cacheKey(sql, fingerprints) {
  return crypto.createHash("sha256").update(sql).update("\u0000").update(JSON.stringify(fingerprints)).digest("hex");
}

// ── INFORMATION_SCHEMA ──────────────────────────────────────────────────────
// SCHEMATA (datasets), TABLES, COLUMNS, COLUMN_FIELD_PATHS. Like BigQuery, these run as query
// jobs: the rows are built from the catalog and inferred schemas, written to a temporary
// collection, and the query runs over that.
async function materializeInformationSchema(dbName, { dataset, view }) {
  const collections = await listCollections(dbName);
  const inDataset = (name) => (dataset ? name.startsWith(dataset + ".") : true);
  const split = (name) => {
    const dot = name.indexOf(".");
    return dot > 0 ? [name.slice(0, dot), name.slice(dot + 1)] : [null, name];
  };
  let rows;
  switch (view) {
    case "SCHEMATA": {
      const ds = [...new Set(collections.map((c) => split(c.name)[0]).filter(Boolean))];
      rows = ds.map((d) => ({ catalog_name: dbName, schema_name: d }));
      break;
    }
    case "TABLES": {
      rows = [];
      for (const c of collections.filter((c) => inDataset(c.name))) {
        const [ds, t] = split(c.name);
        const d = c.type === "view" ? null : await tableDetails(dbName, c.name).catch(() => null);
        rows.push({ table_catalog: dbName, table_schema: ds, table_name: t, table_type: c.type === "view" ? "VIEW" : "BASE TABLE", row_count: d?.rows ?? null, size_bytes: d?.logicalBytes ?? null, collection: c.name });
      }
      break;
    }
    case "COLUMNS":
    case "COLUMN_FIELD_PATHS": {
      rows = [];
      for (const c of collections.filter((c) => c.type !== "view" && inDataset(c.name))) {
        const [ds, t] = split(c.name);
        const schema = await inferSchema(dbName, c.name);
        if (view === "COLUMNS") {
          schema.fields.forEach((f, i) => rows.push({ table_catalog: dbName, table_schema: ds, table_name: t, column_name: f.name, ordinal_position: i + 1, is_nullable: "YES", data_type: typeText(f), description: f.description || null }));
        } else {
          for (const f of flattenFields(schema.fields)) rows.push({ table_catalog: dbName, table_schema: ds, table_name: t, column_name: f.path.split(".")[0], field_path: f.path, data_type: typeText(f), description: f.description || null });
        }
      }
      break;
    }
    default:
      throw new SqlError(`Not found: INFORMATION_SCHEMA.${view || "?"} (available: SCHEMATA, TABLES, COLUMNS, COLUMN_FIELD_PATHS)`);
  }
  const sdb = await studioDb();
  const name = `_info_${crypto.randomBytes(6).toString("hex")}`;
  if (rows.length) await sdb.collection(name).insertMany(rows);
  else await sdb.createCollection(name);
  return { db: sdb.databaseName, collection: name, rows: rows.length };
}
