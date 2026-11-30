// One-time conversion of stored events to the fixed-key, text-value layout (DM event schema v2).
//
//   event_params / user_properties / items[].item_params:
//     [{ key, value: { string_value | int_value | float_value | double_value } }, …]
//       → [{ <every known key>: "<value as text>" | null }]          (one entry, fixed keys)
//   every other scalar in the row (event_timestamp, price, quantity, true/false, dates…) → text;
//   null, objects and lists keep their shape; _id is left alone.
//
// The fixed keys come from the data itself: every key that appears in any stored event (old or
// already converted), per app dataset, plus the SDKs' automatic keys. They are saved in the
// `analytics_param_keys` collection, which the DM server reads to write new events the same way.
//
// Before converting a table it is copied to the backup database (<db>_backup_v1), once.
// Safe to run again: converted rows are recognised and only gain keys that were added since.
//
//   node scripts/convert-events.mjs --dry-run      # report keys and row counts, change nothing
//   node scripts/convert-events.mjs                # back up and convert
// Options: --db <name> (default MONGODB_DB), --dataset analytics_<app> (default: all), --no-backup
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

for (const file of [".env.local", ".env"]) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const DRY = args.includes("--dry-run");
const BACKUP = !args.includes("--no-backup");
const uri = process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017";
const dbName = arg("--db") ?? process.env.MONGODB_DB ?? "dm";
const onlyDataset = arg("--dataset");
const BATCH = 500;

// Keys the SDKs and server add automatically: always part of the fixed set, in this order.
export const AUTOMATIC_EVENT_KEYS = [
  "ga_session_id", "ga_session_number", "engaged_session_event", "engagement_time_msec", "session_engaged",
  "DM_event_origin", "DM_screen", "DM_screen_class", "DM_screen_id",
  "DM_previous_screen", "DM_previous_class", "DM_previous_id", "DM_previous_app_version", "DM_previous_os_version",
  "first_open_time", "previous_first_open_count", "update_with_analytics", "system_app", "system_app_update",
  "detected_by", "previous_installation_id", "device_install_key",
  "currency", "value", "transaction_id", "tax", "shipping", "coupon", "payment_type", "shipping_tier",
  "item_list_id", "item_list_name", "promotion_id", "promotion_name", "creative_name", "creative_slot",
  "search_term", "method", "content_type", "item_id", "level", "score", "success", "virtual_currency_name",
];
export const AUTOMATIC_USER_KEYS = ["first_open_time", "membership"];

const EVENTS_TABLE = /^(analytics_[^.]+)\.events_(intraday_)?\d{8}$/;

// ── value → text ────────────────────────────────────────────────────────────
// Decimals keep 15 significant digits, so 14.850000000000001 (floating-point noise) is "14.85".
const num = (n) => (Number.isFinite(n) ? String(Number.isInteger(n) ? n : Number(n.toPrecision(15))) : null);
export function text(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return num(v);
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return isNaN(v) ? null : v.toISOString();
  switch (v._bsontype) {
    case "Long": case "Int32": case "Decimal128": case "Timestamp": return v.toString();
    case "Double": return num(v.valueOf());
    case "ObjectId": return v.toHexString();
    case "Binary": return v.toString("base64");
    default: return undefined; // not a scalar
  }
}

// GA4 typed value {string_value, int_value, float_value, double_value} → the one value as text.
function typedValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || value._bsontype) return text(value);
  for (const k of ["string_value", "int_value", "double_value", "float_value"]) {
    if (value[k] !== null && value[k] !== undefined) return text(value[k]);
  }
  return null;
}

const isOldParams = (list) => Array.isArray(list) && list.some((p) => p && typeof p === "object" && "key" in p && ("value" in p));

/** [{key, value}] (old) or [{k: v}] (converted) → { key: "text" } */
function paramsToMap(list) {
  const out = {};
  if (!Array.isArray(list)) return out;
  if (isOldParams(list)) {
    for (const p of list) if (p?.key != null) out[p.key] = typedValue(p.value);
  } else {
    for (const entry of list) if (entry && typeof entry === "object") for (const [k, v] of Object.entries(entry)) out[k] = v === null ? null : text(v) ?? JSON.stringify(v);
  }
  return out;
}

/** { key: "text" } → [{ every fixed key: value | null, …extra keys }] */
export function fixedEntry(map, keys) {
  const entry = {};
  for (const k of keys) entry[k] = map[k] ?? null;
  for (const [k, v] of Object.entries(map)) if (!(k in entry)) entry[k] = v; // a key newer than the list
  return [entry];
}

/** Every scalar → text; objects and arrays recurse; null stays null. */
export function stringifyScalars(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(stringifyScalars);
  const t = text(v);
  if (t !== undefined) return t;
  if (typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = stringifyScalars(x);
    return o;
  }
  return String(v);
}

/** One stored event → v2 layout. */
export function convertRow(row, keys) {
  const { _id, event_params, user_properties, items, ...rest } = row;
  const out = { _id, ...stringifyScalars(rest) };
  out.event_params = fixedEntry(paramsToMap(event_params), keys.event_params);
  out.user_properties = fixedEntry(paramsToMap(user_properties), keys.user_properties);
  out.items = Array.isArray(items)
    ? items.map((it) => {
      const { item_params, ...fields } = it ?? {};
      return { ...stringifyScalars(fields), item_params: fixedEntry(paramsToMap(item_params), keys.item_params) };
    })
    : [];
  // keep the original field order: event_* first, as GA4 lays it out
  const ordered = {};
  for (const k of Object.keys(row)) ordered[k] = out[k];
  return ordered;
}

export function isConverted(row, keys) {
  if (typeof row.event_timestamp !== "string" && row.event_timestamp != null) return false;
  for (const [field, list] of [["event_params", keys.event_params], ["user_properties", keys.user_properties]]) {
    const v = row[field];
    if (!Array.isArray(v) || v.length !== 1 || isOldParams(v)) return false;
    for (const k of list) if (!(k in v[0])) return false; // a key added since: refresh
  }
  return true;
}

// ── key discovery ───────────────────────────────────────────────────────────
async function discoverKeys(db, tables) {
  const found = { event_params: new Map(), user_properties: new Map(), item_params: new Map() };
  const add = (m, k, n) => m.set(k, (m.get(k) ?? 0) + n);
  for (const t of tables) {
    const c = db.collection(t);
    const old = (field) => c.aggregate([{ $project: { p: `$${field}` } }, { $unwind: "$p" }, { $match: { "p.key": { $exists: true } } }, { $group: { _id: "$p.key", n: { $sum: 1 } } }]).toArray();
    const conv = (field) => c.aggregate([{ $project: { p: `$${field}` } }, { $unwind: "$p" }, { $match: { "p.key": { $exists: false } } }, { $project: { k: { $objectToArray: "$p" } } }, { $unwind: "$k" }, { $match: { "k.v": { $ne: null } } }, { $group: { _id: "$k.k", n: { $sum: 1 } } }]).toArray();
    for (const field of ["event_params", "user_properties"]) {
      for (const r of [...(await old(field)), ...(await conv(field))]) add(found[field], r._id, r.n);
    }
    const items = await c.aggregate([{ $project: { i: "$items" } }, { $unwind: "$i" }, { $project: { p: "$i.item_params" } }, { $unwind: "$p" },
      { $project: { k: { $cond: [{ $ifNull: ["$p.key", false] }, [{ k: "$p.key", v: 1 }], { $objectToArray: "$p" }] } } }, { $unwind: "$k" }, { $group: { _id: "$k.k", n: { $sum: 1 } } }]).toArray();
    for (const r of items) add(found.item_params, r._id, r.n);
  }
  return found;
}

const ordered = (auto, found) => {
  const seen = [...found.keys()];
  const autoKnown = auto.filter((k) => found.has(k) || ["ga_session_id", "ga_session_number", "engaged_session_event", "DM_event_origin", "DM_screen", "DM_screen_class", "DM_screen_id", "currency", "value"].includes(k));
  return [...new Set([...autoKnown, ...seen.filter((k) => !auto.includes(k)).sort()])];
};

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  const host = uri.replace(/^mongodb(\+srv)?:\/\//, "").replace(/^[^@]*@/, "").split(/[/?]/)[0];
  console.log(`Connecting to ${host} (database "${dbName}")…`);
  // Same connection as the Studio app: TLS handshake and public-DNS fallbacks (MONGODB_TLS_COMPAT, MONGODB_DNS_SERVERS).
  const { mongo } = await import("../lib/mongo.js");
  const client = await mongo();
  const db = client.db(dbName);
  const all = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => EVENTS_TABLE.test(n)).sort();
  const byDataset = new Map();
  for (const t of all) {
    const ds = EVENTS_TABLE.exec(t)[1];
    if (onlyDataset && ds !== onlyDataset) continue;
    if (!byDataset.has(ds)) byDataset.set(ds, []);
    byDataset.get(ds).push(t);
  }
  if (!byDataset.size) {
    console.log(`No analytics_*.events_YYYYMMDD tables in database "${dbName}".`);
    // point at the database that has them (MONGODB_DB / --db may name another one)
    try {
      const { databases } = await client.db().admin().listDatabases({ nameOnly: true });
      for (const { name } of databases.filter((d) => !d.name.endsWith("_backup_v1"))) {
        const n = (await client.db(name).listCollections({}, { nameOnly: true }).toArray()).filter((c) => EVENTS_TABLE.test(c.name)).length;
        if (n) console.log(`  → database "${name}" has ${n} event table(s): run again with --db ${name}`);
      }
    } catch { /* the user may not be allowed to list databases */ }
    await client.close();
    return;
  }
  console.log(`${DRY ? "DRY RUN — nothing will change. " : ""}Database "${dbName}": ${[...byDataset.values()].flat().length} event table(s) in ${byDataset.size} dataset(s).`);

  const registry = db.collection("analytics_param_keys");
  for (const [ds, tables] of byDataset) {
    console.log(`\n${ds} (${tables.length} tables)`);
    const found = await discoverKeys(db, tables);
    const existing = (await registry.findOne({ _id: ds })) ?? {};
    const merge = (list, add) => [...new Set([...(list ?? []), ...add])];
    const keys = {
      event_params: merge(existing.event_params, ordered(AUTOMATIC_EVENT_KEYS, found.event_params)),
      user_properties: merge(existing.user_properties, ordered(AUTOMATIC_USER_KEYS, found.user_properties)),
      item_params: merge(existing.item_params, [...found.item_params.keys()].sort()),
    };
    for (const f of ["event_params", "user_properties", "item_params"]) {
      console.log(`  ${f} keys (${keys[f].length}): ${keys[f].join(", ") || "—"}`);
    }
    if (!DRY) await registry.updateOne({ _id: ds }, { $set: { ...keys, schemaVersion: 2, updatedAt: new Date() } }, { upsert: true });

    for (const t of tables) {
      // A dropped connection (some networks reset long TLS sessions) retries the table: converted
      // rows are skipped and the backup is made once, so repeating is safe.
      for (let attempt = 1; ; attempt++) {
        try { await convertTable(t); break; } catch (err) {
          if (attempt >= 4 || !/closed|ECONNRESET|timed out|network|socket|EPIPE|ETIMEDOUT/i.test(err.message)) throw err;
          console.log(`  ${t}: connection dropped (${err.message}) — retrying (${attempt}/3)…`);
          await new Promise((r) => setTimeout(r, 3000 * attempt));
        }
      }
    }
    async function convertTable(t) {
      const c = db.collection(t);
      const total = await c.countDocuments();
      const todo = await c.countDocuments({ $or: [{ event_timestamp: { $not: { $type: "string" } } }, { "event_params.key": { $exists: true } }, ...keys.event_params.map((k) => ({ [`event_params.0.${k}`]: { $exists: false } })).slice(0, 50)] });
      if (DRY) { console.log(`  ${t}: ${total} rows, about ${todo} to convert`); return; }
      if (BACKUP && todo > 0) {
        const bdb = client.db(`${dbName}_backup_v1`);
        const exists = (await bdb.listCollections({ name: t }, { nameOnly: true }).toArray()).length > 0;
        if (!exists) await c.aggregate([{ $match: {} }, { $out: { db: bdb.databaseName, coll: t } }]).toArray();
      }
      let converted = 0;
      let ops = [];
      for await (const row of c.find({})) {
        if (isConverted(row, keys)) continue;
        ops.push({ replaceOne: { filter: { _id: row._id }, replacement: convertRow(row, keys) } });
        if (ops.length >= BATCH) { await c.bulkWrite(ops, { ordered: false }); converted += ops.length; ops = []; }
      }
      if (ops.length) { await c.bulkWrite(ops, { ordered: false }); converted += ops.length; }
      // indexes on numeric fields still work on text; nothing to rebuild
      console.log(`  ${t}: ${converted} of ${total} rows converted${BACKUP && converted ? ` (backup: ${dbName}_backup_v1.${t})` : ""}`);
    }
  }
  if (!DRY) await db.collection("dm_migrations").updateOne({ _id: "event_schema_v2" }, { $set: { done_at: new Date(), datasets: [...byDataset.keys()] } }, { upsert: true });
  console.log(DRY ? "\nDry run finished. Run without --dry-run to convert." : "\nDone. To undo, copy the tables back from the backup database.");
  await client.close();
}

// Run when started as a script (on Windows argv[1] is "D:\\…\\convert-events.mjs", so compare as file URLs).
const startedAsScript = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (startedAsScript) main().then(() => process.exit(0), (e) => { console.error(`${e.message}\nNothing is lost: converted tables stay converted. Run the same command again to continue; if it keeps failing, try another network (e.g. your phone hotspot).`); process.exit(1); });