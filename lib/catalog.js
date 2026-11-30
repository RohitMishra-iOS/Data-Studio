// Metadata: databases, collections (tables), views and their stats — what BigQuery's Explorer and
// Details tab show. Nothing here reads documents except Details' oldest/newest document times.
import { config } from "./config.js";
import { mongo } from "./mongo.js";
import { SqlError } from "./sql/parser.js";

const SYSTEM_DBS = new Set(["admin", "local", "config"]);
const SHARD = /^(.*?_)(\d{8})$/; // events_20261127 → events_ + 20261127 (date-sharded tables)

export async function listDatabases() {
  if (config.databases.length) return config.databases;
  const client = await mongo();
  try {
    const { databases } = await client.db("admin").command({ listDatabases: 1, nameOnly: true, authorizedDatabases: true });
    const names = databases.map((d) => d.name).filter((n) => !SYSTEM_DBS.has(n) && n !== config.studioDb);
    if (!names.includes(config.defaultDb)) names.unshift(config.defaultDb);
    return names.sort((a, b) => (a === config.defaultDb ? -1 : b === config.defaultDb ? 1 : a.localeCompare(b)));
  } catch (err) {
    if (err.status === 503) throw err; // can't connect at all: say so
    return [config.defaultDb]; // connected, but not allowed to list databases
  }
}

export async function listCollections(dbName) {
  const client = await mongo();
  const all = await client.db(dbName).listCollections({}, { nameOnly: false, authorizedCollections: true }).toArray();
  return all
    .filter((c) => !c.name.startsWith("system."))
    .map((c) => ({ name: c.name, type: c.type === "view" ? "view" : c.type === "timeseries" ? "timeseries" : "table", viewOn: c.options?.viewOn ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Explorer tree for one database. A collection name with a dot is shown as dataset.table
 * (`analytics_dmart-ready.events_20261127` → dataset `analytics_dmart-ready`), and tables that
 * differ only in a YYYYMMDD suffix are grouped like BigQuery's date-sharded tables (`events_ (14)`).
 */
export async function databaseTree(dbName) {
  const collections = await listCollections(dbName);
  const datasets = new Map();
  const loose = [];
  for (const c of collections) {
    const dot = c.name.indexOf(".");
    if (dot > 0) {
      const ds = c.name.slice(0, dot);
      if (!datasets.has(ds)) datasets.set(ds, []);
      datasets.get(ds).push({ ...c, table: c.name.slice(dot + 1) });
    } else loose.push({ ...c, table: c.name });
  }
  const group = (list) => {
    const shards = new Map();
    const out = [];
    for (const c of list) {
      const m = c.type === "table" ? SHARD.exec(c.table) : null;
      if (m) {
        if (!shards.has(m[1])) shards.set(m[1], []);
        shards.get(m[1]).push({ suffix: m[2], collection: c.name });
      } else out.push({ kind: c.type, name: c.table, collection: c.name, viewOn: c.viewOn });
    }
    for (const [prefix, list2] of shards) {
      if (list2.length === 1) { out.push({ kind: "table", name: `${prefix}${list2[0].suffix}`, collection: list2[0].collection }); continue; }
      list2.sort((a, b) => a.suffix.localeCompare(b.suffix));
      out.push({ kind: "sharded", name: prefix, count: list2.length, shards: list2, collection: list2[list2.length - 1].collection });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  };
  return {
    database: dbName,
    datasets: [...datasets].sort(([a], [b]) => a.localeCompare(b)).map(([name, list]) => ({ name, tables: group(list) })),
    tables: group(loose),
  };
}

/**
 * A FROM path → collections. Accepted forms (backticks optional):
 *   db.dataset.table   dataset.table   table   project.db.dataset.table   …and `events_*` wildcards.
 * The first segment is a database when one by that name exists; otherwise the default database.
 */
export async function resolveTable(parts) {
  const dbs = await listDatabases();
  let dbName = config.defaultDb;
  let rest = parts;
  if (parts.length > 1 && dbs.includes(parts[0])) [dbName, ...rest] = parts;
  else if (parts.length > 2 && dbs.includes(parts[1])) [, dbName, ...rest] = parts; // project.db.…
  const name = rest.join(".");
  const label = [dbName, ...rest].join(".");
  // INFORMATION_SCHEMA views are handled by the planner.
  const infoAt = rest.findIndex((p) => p.toUpperCase() === "INFORMATION_SCHEMA");
  if (infoAt >= 0) return { db: dbName, info: { dataset: rest.slice(0, infoAt).join(".") || null, view: (rest[infoAt + 1] ?? "").toUpperCase() }, label };
  const collections = await listCollections(dbName);
  if (name.endsWith("*")) {
    const prefix = name.slice(0, -1);
    const matches = collections.filter((c) => c.type !== "view" && c.name.startsWith(prefix) && c.name.length > prefix.length);
    if (!matches.length) throw new SqlError(`Not found: Table ${label} — no tables in database ${dbName} start with "${prefix}"`);
    return { db: dbName, wildcard: true, label, collections: matches.map((c) => ({ name: c.name, suffix: c.name.slice(prefix.length) })) };
  }
  const hit = collections.find((c) => c.name === name);
  if (!hit) throw new SqlError(`Not found: Table ${label} was not found in database ${dbName}`);
  return { db: dbName, wildcard: false, label, collections: [{ name, suffix: null }], view: hit.type === "view" };
}

/** Details tab: size, row count, indexes, view definition (BigQuery tables.get). */
export async function tableDetails(dbName, collName) {
  const client = await mongo();
  const db = client.db(dbName);
  const [info] = await db.listCollections({ name: collName }).toArray();
  if (!info) throw new SqlError(`Not found: Table ${dbName}.${collName}`);
  if (info.type === "view") {
    return { type: "view", database: dbName, collection: collName, viewOn: info.options.viewOn, pipeline: info.options.pipeline ?? [] };
  }
  const [stats] = await db.collection(collName).aggregate([{ $collStats: { storageStats: { scale: 1 }, count: {} } }]).toArray().catch(() => [null]);
  const s = stats?.storageStats ?? {};
  const indexes = await db.collection(collName).indexes().catch(() => []);
  const edge = async (dir) => db.collection(collName).find({}, { projection: { _id: 1 } }).sort({ _id: dir }).limit(1).next().catch(() => null);
  const [oldest, newest] = await Promise.all([edge(1), edge(-1)]);
  const idTime = (d) => (d?._id && typeof d._id.getTimestamp === "function" ? d._id.getTimestamp().toISOString() : null);
  const shard = SHARD.exec(collName.split(".").pop());
  // $collStats isn't available on every hosted tier; then count rows and leave sizes unknown.
  const rows = stats?.count ?? s.count ?? (await db.collection(collName).estimatedDocumentCount().catch(() => null));
  return {
    type: info.type === "timeseries" ? "timeseries" : "table",
    database: dbName,
    collection: collName,
    rows,
    logicalBytes: s.size ?? null,
    physicalBytes: s.storageSize ?? null,
    avgRowBytes: s.avgObjSize ?? null,
    indexBytes: s.totalIndexSize ?? null,
    indexes: indexes.map((i) => ({ name: i.name, key: i.key, unique: !!i.unique, ttlSeconds: i.expireAfterSeconds ?? null })),
    capped: !!info.options?.capped,
    timeseries: info.options?.timeseries ?? null,
    validator: info.options?.validator ?? null,
    firstInsert: idTime(oldest),
    lastInsert: idTime(newest),
    shard: shard ? { prefix: shard[1], date: shard[2] } : null,
  };
}

/** Cheap fingerprint of a collection's contents, for the results cache: count + newest _id. */
export async function fingerprint(dbName, collName) {
  const db = (await mongo()).db(dbName);
  const [count, newest] = await Promise.all([
    db.collection(collName).estimatedDocumentCount().catch(() => -1),
    db.collection(collName).find({}, { projection: { _id: 1 } }).sort({ _id: -1 }).limit(1).next().catch(() => null),
  ]);
  return `${count}:${newest ? String(newest._id) : ""}`;
}
