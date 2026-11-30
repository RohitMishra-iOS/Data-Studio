// Event schema v2 (fixed-key params, every value as text): conversion + the queries Studio's
// examples use. Seeds its own database:  node --test tests/v2-layout.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { MongoClient } from "mongodb";

const DB = "dm_v2_test";
process.env.MONGODB_DB = DB;
const URI = process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017";
const client = await new MongoClient(URI).connect();
await client.db(DB).dropDatabase();
const seeded = spawnSync(process.execPath, ["scripts/seed.mjs", "4", "--v2"], { env: { ...process.env, MONGODB_DB: DB }, encoding: "utf8" });
assert.equal(seeded.status, 0, seeded.stderr);

const { insertJob, getJob, getResults } = await import("../lib/jobs.js");
const { inferSchema } = await import("../lib/schema.js");
const db = client.db(DB);
const DS = "analytics_dmart-ready";
const shards = (await db.listCollections({ name: { $regex: `^${DS}\\.events_\\d{8}$` } }).toArray()).map((c) => c.name).sort();
const all = async (match = {}) => (await Promise.all(shards.map((s) => db.collection(s).find(match).toArray()))).flat();
const keys = await db.collection("analytics_param_keys").findOne({ _id: DS });

async function run(sql) {
  const j = await insertJob({ sql, user: "v2", useQueryCache: false });
  let job;
  for (let i = 0; i < 300; i++) { job = await getJob(j.jobId); if (job.state === "DONE") break; await new Promise((r) => setTimeout(r, 50)); }
  if (job.error) throw new Error(job.error.message);
  return (await getResults(j.jobId, { maxResults: 10_000 })).rows;
}
test.after(() => client.close().then(() => setTimeout(() => process.exit(0), 50)));

test("stored rows: fixed keys in one entry, every value text or null", async () => {
  const rows = await all();
  assert.ok(rows.length > 100);
  const leaves = (v, out = []) => {
    if (Array.isArray(v)) v.forEach((x) => leaves(x, out));
    else if (v && typeof v === "object" && !v._bsontype) Object.entries(v).forEach(([k, x]) => k !== "_id" && leaves(x, out));
    else out.push(v);
    return out;
  };
  for (const r of rows) {
    assert.equal(r.event_params.length, 1);
    assert.deepEqual(Object.keys(r.event_params[0]), keys.event_params);
    assert.deepEqual(Object.keys(r.user_properties[0]), keys.user_properties);
    assert.ok(leaves(r).every((v) => v === null || typeof v === "string"), `non-text value in ${r.event_name}`);
  }
});

test("Schema tab: params are a REPEATED RECORD of STRING fields", async () => {
  const s = await inferSchema(DB, shards[shards.length - 1], { refresh: true });
  const f = Object.fromEntries(s.fields.map((x) => [x.name, x]));
  assert.equal(f.event_timestamp.type, "STRING");
  assert.equal(f.event_params.mode, "REPEATED");
  assert.ok(f.event_params.fields.every((x) => x.type === "STRING" || x.type === "NULL"));
  assert.match(f.event_params.fields.find((x) => x.name === "DM_screen").description, /Event parameter DM_screen/);
});

test("reading params: UNNEST alias and [OFFSET(0)] both work", async () => {
  const rows = await run(`SELECT event_name, user_pseudo_id, p.ga_session_id AS session_id, event_params[OFFSET(0)].DM_screen AS screen
    FROM \`${DS}.events_*\`, UNNEST(event_params) AS p WHERE platform = 'IOS'`);
  const raw = await all({ platform: "IOS" });
  assert.equal(rows.length, raw.length);
  const byUser = new Set(raw.map((r) => `${r.user_pseudo_id}|${r.event_params[0].ga_session_id}|${r.event_params[0].DM_screen}`));
  assert.ok(rows.every((r) => byUser.has(`${r.user_pseudo_id}|${r.session_id}|${r.screen}`)));
});

test("sums with CAST: purchased quantity and revenue per product", async () => {
  const rows = await run(`SELECT item.item_name, SUM(CAST(item.quantity AS INT64)) AS qty, ROUND(SUM(CAST(item.item_revenue AS FLOAT64)), 2) AS revenue
    FROM \`${DS}.events_*\`, UNNEST(items) AS item WHERE event_name = 'purchase' GROUP BY 1 ORDER BY revenue DESC`);
  const by = {};
  for (const d of await all({ event_name: "purchase" })) for (const it of d.items) {
    by[it.item_name] ??= { q: 0, r: 0 };
    by[it.item_name].q += Number(it.quantity);
    by[it.item_name].r += Number(it.item_revenue);
  }
  assert.equal(rows.length, Object.keys(by).length);
  for (const r of rows) { assert.equal(r.qty, by[r.item_name].q); assert.equal(r.revenue, Math.round(by[r.item_name].r * 100) / 100); }
});

test("time from text timestamps; revenue by day", async () => {
  const rows = await run(`SELECT DATE(TIMESTAMP_MICROS(CAST(event_timestamp AS INT64)), 'Asia/Kolkata') AS day,
      ROUND(SUM(SAFE_CAST(event_params[OFFSET(0)].value AS FLOAT64)), 2) AS revenue
    FROM \`${DS}.events_*\` WHERE event_name = 'purchase' GROUP BY day ORDER BY day`);
  const raw = await all({ event_name: "purchase" });
  const total = raw.reduce((a, r) => a + Number(r.event_params[0].value), 0);
  assert.equal(Math.round(rows.reduce((a, r) => a + r.revenue, 0) * 100), Math.round(total * 100));
  assert.ok(rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.day)));
});
