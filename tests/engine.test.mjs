// Engine tests against a seeded database (npm run seed first):
//   MONGODB_DB=dm_studio_demo node --test tests/engine.test.mjs
// Each result is checked against the same answer computed directly with the MongoDB driver.
import test from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { insertJob, getJob, getResults, dryRun, executionDetails, history, cancelJob } from "../lib/jobs.js";
import { databaseTree, tableDetails } from "../lib/catalog.js";
import { inferSchema } from "../lib/schema.js";
import { previewRows } from "../lib/preview.js";

const DB = process.env.MONGODB_DB ?? "dm_studio_demo";
const DS = "analytics_dmart-ready";
const client = await new MongoClient(process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017").connect();
const db = client.db(DB);
const shards = (await db.listCollections({ name: { $regex: `^${DS}\\.events_\\d{8}$` } }).toArray()).map((c) => c.name).sort();
const latest = shards[shards.length - 1];
const all = async (match = {}) => (await Promise.all(shards.map((s) => db.collection(s).find(match).toArray()))).flat();

async function run(sql, opts = {}) {
  const j = await insertJob({ sql, user: opts.user ?? "tester", useQueryCache: opts.cache ?? false, maximumBytesBilled: opts.maxBytes ?? 0 });
  let job;
  for (let i = 0; i < 300; i++) {
    job = await getJob(j.jobId);
    if (job.state === "DONE") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (job.error && !opts.allowError) throw new Error(job.error.message);
  const res = job.error ? { rows: [] } : await getResults(j.jobId, { maxResults: 10_000 });
  return { job, rows: res.rows };
}

test.after(() => client.close().then(() => setTimeout(() => process.exit(0), 50)));

test("Explorer: datasets, date-sharded tables grouped, views", async () => {
  const tree = await databaseTree(DB);
  const ds = tree.datasets.find((d) => d.name === DS);
  const sharded = ds.tables.find((t) => t.kind === "sharded" && t.name === "events_");
  assert.equal(sharded.count, shards.length);
  assert.equal(sharded.collection, latest);
  assert.ok(ds.tables.some((t) => t.kind === "view" && t.name === "purchases_today"));
  assert.ok(tree.tables.some((t) => t.name === "devices"));
});

test("Schema: inferred GA4 layout with nested and repeated records", async () => {
  const s = await inferSchema(DB, latest);
  const f = Object.fromEntries(s.fields.map((x) => [x.name, x]));
  assert.equal(f.event_name.type, "STRING");
  assert.equal(f.event_timestamp.type, "INTEGER");
  assert.equal(f.event_params.mode, "REPEATED");
  assert.equal(f.event_params.type, "RECORD");
  const value = f.event_params.fields.find((x) => x.name === "value");
  assert.deepEqual(value.fields.map((x) => x.name), ["string_value", "int_value", "float_value", "double_value"]);
  assert.equal(f.items.mode, "REPEATED");
  assert.ok(f.items.fields.some((x) => x.name === "item_name" && x.type === "STRING"));
  assert.match(f.event_name.description, /name of the event/);
});

test("Details and Preview read metadata / stored rows only", async () => {
  const d = await tableDetails(DB, latest);
  assert.equal(d.rows, await db.collection(latest).countDocuments());
  assert.ok(d.logicalBytes > 0 && d.indexes.some((i) => i.name === "event_name_1"));
  const view = await tableDetails(DB, `${DS}.purchases_today`);
  assert.equal(view.type, "view");
  const p1 = await previewRows(DB, latest, { maxResults: 7 });
  assert.equal(p1.rows.length, 7);
  const p2 = await previewRows(DB, latest, { maxResults: 7, pageToken: p1.nextPageToken });
  assert.notEqual(p2.rows[0]._id, p1.rows[0]._id);
  const sel = await previewRows(DB, latest, { maxResults: 3, selectedFields: ["event_name"] });
  assert.deepEqual(Object.keys(sel.rows[0]).sort(), ["_id", "event_name"]);
});

test("GA4 example query: wildcard + _TABLE_SUFFIX pruning + UNNEST subqueries", async () => {
  const lo = shards[shards.length - 4].slice(-8), hi = latest.slice(-8);
  const { rows, job } = await run(`
    SELECT event_date, event_name, user_pseudo_id,
      (SELECT value.int_value FROM UNNEST(event_params) WHERE key = 'ga_session_id') AS session_id,
      (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'DM_screen') AS screen,
      device.operating_system_version, app_info.version
    FROM \`${DB}.${DS}.events_*\`
    WHERE _TABLE_SUFFIX BETWEEN '${lo}' AND '${hi}' AND platform = 'IOS'`);
  const expected = (await Promise.all(shards.slice(-4).map((s) => db.collection(s).countDocuments({ platform: "IOS" })))).reduce((a, b) => a + b, 0);
  assert.equal(rows.length, expected);
  assert.equal(job.statistics.tables.length, 4, "only the 4 tables in range are read");
  // app_remove (logged by the server, outside any session) has no session parameters
  assert.ok(rows.every((r) => r.event_name === "app_remove" || (typeof r.session_id === "number" && typeof r.screen === "string")));
  assert.deepEqual(job.results.columns, ["event_date", "event_name", "user_pseudo_id", "session_id", "screen", "operating_system_version", "version"]);
});

test("GROUP BY with COUNT, COUNT(DISTINCT), ORDER BY alias DESC", async () => {
  const { rows } = await run(`SELECT event_name, COUNT(*) AS events, COUNT(DISTINCT user_pseudo_id) AS users FROM \`${DS}.events_*\` GROUP BY event_name ORDER BY events DESC, event_name`);
  const docs = await all();
  const by = {};
  for (const d of docs) (by[d.event_name] ??= { n: 0, u: new Set() }).n++, by[d.event_name].u.add(d.user_pseudo_id);
  for (const r of rows) {
    assert.equal(r.events, by[r.event_name].n, r.event_name);
    assert.equal(r.users, by[r.event_name].u.size);
  }
  assert.equal(rows.length, Object.keys(by).length);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].events >= rows[i].events);
});

test("UNNEST(items) join: purchased quantity and revenue per product", async () => {
  const { rows } = await run(`
    SELECT item.item_name, SUM(item.quantity) AS qty, ROUND(SUM(item.item_revenue), 2) AS revenue
    FROM \`${DS}.events_*\`, UNNEST(items) AS item
    WHERE event_name = 'purchase'
    GROUP BY 1 ORDER BY revenue DESC`);
  const by = {};
  for (const d of await all({ event_name: "purchase" })) for (const it of d.items) {
    by[it.item_name] ??= { q: 0, r: 0 };
    by[it.item_name].q += Number(it.quantity);
    by[it.item_name].r += Number(it.item_revenue);
  }
  assert.equal(rows.length, Object.keys(by).length);
  for (const r of rows) {
    assert.equal(r.qty, by[r.item_name].q);
    assert.equal(r.revenue, Math.round(by[r.item_name].r * 100) / 100);
  }
});

test("Daily active users per platform, with PARSE_DATE and HAVING", async () => {
  const { rows } = await run(`
    SELECT PARSE_DATE('%Y%m%d', event_date) AS day, platform, COUNT(DISTINCT user_pseudo_id) AS dau
    FROM \`${DS}.events_*\`
    GROUP BY day, platform
    HAVING dau > 0
    ORDER BY day DESC, platform LIMIT 6`);
  assert.equal(rows.length, 6);
  assert.match(rows[0].day, /^\d{4}-\d{2}-\d{2}$/);
  const day = rows[0].day.replaceAll("-", "");
  const expected = new Set((await db.collection(`${DS}.events_${day}`).find({ platform: rows[0].platform }).toArray()).map((d) => d.user_pseudo_id)).size;
  assert.equal(rows[0].dau, expected);
});

test("Sessions: purchase funnel with COUNTIF and SAFE_DIVIDE", async () => {
  const { rows } = await run(`
    SELECT COUNTIF(event_name = 'view_item') AS views, COUNTIF(event_name = 'add_to_cart') AS carts,
      COUNTIF(event_name = 'purchase') AS purchases,
      ROUND(SAFE_DIVIDE(COUNTIF(event_name = 'purchase'), COUNTIF(event_name = 'view_item')) * 100, 1) AS conversion_pct
    FROM \`${DS}.events_*\``);
  const docs = await all();
  const c = (n) => docs.filter((d) => d.event_name === n).length;
  assert.deepEqual(rows[0], { views: c("view_item"), carts: c("add_to_cart"), purchases: c("purchase"), conversion_pct: Math.round((c("purchase") / c("view_item")) * 1000) / 10 });
});

test("SELECT * EXCEPT, LIMIT/OFFSET, DISTINCT, IN, LIKE, CASE, CAST", async () => {
  const star = await run(`SELECT * EXCEPT(event_params, items) FROM \`${latest}\` ORDER BY event_timestamp LIMIT 3 OFFSET 1`);
  assert.equal(star.rows.length, 3);
  assert.ok(!("event_params" in star.rows[0]) && "event_name" in star.rows[0] && "_id" in star.rows[0]);
  const distinct = await run(`SELECT DISTINCT platform FROM \`${DS}.events_*\` ORDER BY platform`);
  assert.deepEqual(distinct.rows.map((r) => r.platform), ["ANDROID", "IOS"]);
  const misc = await run(`SELECT event_name, CASE WHEN event_name LIKE 'view%' THEN 'browse' ELSE 'other' END AS kind, CAST(event_timestamp AS STRING) AS ts
    FROM \`${latest}\` WHERE event_name IN ('view_item', 'purchase') LIMIT 50`);
  assert.ok(misc.rows.length > 0);
  for (const r of misc.rows) {
    assert.equal(r.kind, r.event_name.startsWith("view") ? "browse" : "other");
    assert.match(r.ts, /^\d+$/);
  }
});

test("Aggregate over zero rows returns one row; WITH OFFSET; EXISTS; IN UNNEST", async () => {
  const zero = await run(`SELECT COUNT(*) AS n, SUM(event_timestamp) AS s FROM \`${latest}\` WHERE event_name = 'no_such_event'`);
  assert.deepEqual(zero.rows, [{ n: 0, s: null }]);
  const off = await run(`SELECT p.key, pos FROM \`${latest}\`, UNNEST(event_params) AS p WITH OFFSET AS pos WHERE event_name = 'session_start' LIMIT 3`);
  assert.deepEqual(off.rows.map((r) => r.pos), [0, 1, 2]);
  const ex = await run(`SELECT COUNT(*) AS n FROM \`${latest}\` WHERE EXISTS (SELECT 1 FROM UNNEST(items) WHERE item_category = 'Gifts')`);
  const expected = await db.collection(latest).countDocuments({ "items.item_category": "Gifts" });
  assert.equal(ex.rows[0].n, expected);
  const inArr = await run(`SELECT COUNT(*) AS n FROM \`${latest}\` WHERE 'Gifts' IN UNNEST(items.item_category)`);
  assert.equal(inArr.rows[0].n, expected);
});

test("Timestamps: TIMESTAMP_MICROS, FORMAT_TIMESTAMP, EXTRACT, DATE with time zone", async () => {
  const { rows } = await run(`SELECT event_timestamp, TIMESTAMP_MICROS(event_timestamp) AS ts, FORMAT_TIMESTAMP('%Y-%m-%d %H:%M', TIMESTAMP_MICROS(event_timestamp), 'Asia/Kolkata') AS ist,
    EXTRACT(HOUR FROM TIMESTAMP_MICROS(event_timestamp)) AS utc_hour, DATE(TIMESTAMP_MICROS(event_timestamp), 'Asia/Kolkata') AS d FROM \`${latest}\` LIMIT 5`);
  for (const r of rows) {
    const t = new Date(r.event_timestamp / 1000);
    assert.equal(r.ts, t.toISOString());
    assert.equal(r.utc_hour, t.getUTCHours());
    const ist = new Date(t.getTime() + 5.5 * 3600_000).toISOString();
    assert.equal(r.ist, `${ist.slice(0, 10)} ${ist.slice(11, 16)}`);
    assert.equal(r.d, ist.slice(0, 10));
  }
});

test("INFORMATION_SCHEMA.COLUMNS and TABLES", async () => {
  const cols = await run(`SELECT column_name, data_type FROM \`${DB}.${DS}.INFORMATION_SCHEMA.COLUMNS\` WHERE table_name = '${latest.slice(DS.length + 1)}' ORDER BY ordinal_position`);
  const names = cols.rows.map((r) => r.column_name);
  assert.equal(names[0], "_id");
  assert.ok(names.includes("event_params"));
  assert.match(cols.rows.find((r) => r.column_name === "event_params").data_type, /^ARRAY<STRUCT<key STRING, value STRUCT<string_value STRING/);
  const tables = await run(`SELECT table_name, table_type FROM \`${DB}.INFORMATION_SCHEMA.TABLES\` WHERE table_schema = '${DS}' ORDER BY table_name`);
  assert.equal(tables.rows.filter((r) => r.table_type === "BASE TABLE").length, shards.length);
  assert.ok(tables.rows.some((r) => r.table_type === "VIEW"));
});

test("Dry run: column-based bytes, errors, maximumBytesBilled", async () => {
  const one = await dryRun(`SELECT event_name FROM \`${latest}\``);
  const star = await dryRun(`SELECT * FROM \`${latest}\``);
  assert.ok(one.valid && star.valid);
  assert.ok(one.totalBytesProcessed > 0 && one.totalBytesProcessed < star.totalBytesProcessed / 5, "one column costs far less than SELECT *");
  assert.equal(one.totalBytesBilled, 10 * 1024 * 1024, "10 MB minimum per table");
  const bad = await dryRun("SELEC 1");
  assert.equal(bad.valid, false);
  assert.match(bad.error, /Syntax error/);
  const missing = await dryRun("SELECT * FROM `nope.nothing`");
  assert.match(missing.error, /Not found: Table/);
  const ungrouped = await dryRun(`SELECT event_name, platform, COUNT(*) FROM \`${latest}\` GROUP BY event_name`);
  assert.match(ungrouped.error, /neither grouped nor aggregated/);
  const limited = await run(`SELECT * FROM \`${DS}.events_*\``, { maxBytes: 1024, allowError: true });
  assert.match(limited.job.error.message, /exceeded limit for bytes billed/);
});

test("Results cache: identical query hits the cache; data change or new text misses it", async () => {
  const sql = `SELECT event_name, COUNT(*) AS n FROM \`${latest}\` GROUP BY 1 ORDER BY 1 -- run ${Date.now()}`;
  const first = await run(sql, { cache: true });
  const second = await run(sql, { cache: true });
  assert.equal(first.job.statistics.cacheHit, false);
  assert.equal(second.job.statistics.cacheHit, true);
  assert.equal(second.job.statistics.totalBytesBilled, 0);
  assert.deepEqual(second.rows, first.rows);
  const spaced = await run(sql + " ", { cache: true });
  assert.equal(spaced.job.statistics.cacheHit, false, "any text change misses the cache");
  const now = await run(`SELECT CURRENT_TIMESTAMP() AS t, COUNT(*) AS n FROM \`${latest}\``, { cache: true });
  const again = await run(`SELECT CURRENT_TIMESTAMP() AS t, COUNT(*) AS n FROM \`${latest}\``, { cache: true });
  assert.equal(again.job.statistics.cacheHit, false, "CURRENT_TIMESTAMP disables caching");
  assert.ok(now.rows.length === 1);
});

test("Execution details, history and job errors", async () => {
  const { job } = await run(`SELECT event_name, COUNT(*) AS n FROM \`${latest}\` WHERE platform = 'IOS' GROUP BY 1`, { user: "alice" });
  const ex = await executionDetails(job.jobId);
  assert.equal(ex.stages[0].kind, "READ");
  assert.ok(ex.stages.some((s) => s.kind === "AGGREGATE"));
  const personal = await history({ user: "alice" });
  assert.equal(personal[0].jobId, job.jobId);
  assert.ok(personal.every((j) => j.user === "alice"));
  const project = await history({ user: "alice", scope: "project" });
  assert.ok(project.some((j) => j.user === "tester"));
  const failed = await run("SELECT nope( FROM x", { allowError: true });
  assert.match(failed.job.error.message, /Syntax error/);
  const cancelled = await cancelJob(failed.job.jobId);
  assert.equal(cancelled.state, "DONE");
});
