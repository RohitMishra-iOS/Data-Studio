// Query jobs, the way BigQuery runs them:
//   1. validate (dry run) → 2. check the results cache → 3. create the job → 4. run the
//   aggregation → 5. write the rows to a temporary results table (in the Studio database, named
//   _anon_<job>, kept ~24 h) → 6. the console polls the job and pages the results.
// Jobs and saved queries live in the Studio database (STUDIO_DB); source data is only read.
import crypto from "node:crypto";
import { BSON } from "mongodb";
const { EJSON } = BSON;
import { config } from "./config.js";
import { mongo, studioDb } from "./mongo.js";
import { plan, estimate, cacheKey } from "./planner.js";
import { fingerprint } from "./catalog.js";
import { SqlError } from "./sql/parser.js";
import { plainRow, resultSchema } from "./values.js";

const running = new Map(); // jobId → { cancelled }

const jobs = async () => (await studioDb()).collection("jobs");
let indexed = false;
async function ensureIndexes() {
  if (indexed) return;
  indexed = true;
  const db = await studioDb();
  await Promise.all([
    db.collection("jobs").createIndexes([{ key: { user: 1, createdAt: -1 } }, { key: { createdAt: -1 } }]),
    db.collection("query_cache").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("saved_queries").createIndex({ owner: 1, name: 1 }),
  ]).catch(() => {});
}

const newJobId = () => `studio_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

/** Dry run: plan + bytes estimate, no job. */
export async function dryRun(sql) {
  try {
    const p = await plan(sql);
    const est = await estimate(p);
    return {
      valid: true,
      ...est,
      tables: est.tables,
      collections: p.compiled.collections?.map((c) => c.name) ?? [],
      pipeline: EJSON.stringify(p.compiled.pipeline, null, 2, { relaxed: true }),
      cacheable: !p.compiled.nondeterministic && !p.info,
      warnings: p.compiled.warnings,
    };
  } catch (err) {
    if (err instanceof SqlError) return { valid: false, error: err.message, pos: err.pos ?? null };
    throw err;
  }
}

/** Creates a job and runs it in the background. Returns the job document right away. */
export async function insertJob({ sql, user, useQueryCache = true, maximumBytesBilled = config.maxBytesBilled }) {
  await ensureIndexes();
  await cleanup().catch(() => {});
  const col = await jobs();
  const job = {
    _id: newJobId(),
    user,
    query: sql,
    state: "PENDING",
    createdAt: new Date(),
    configuration: { useQueryCache, maximumBytesBilled: maximumBytesBilled || null },
    statistics: {},
    error: null,
  };
  await col.insertOne(job);
  running.set(job._id, { cancelled: false });
  runJob(job).catch(async (err) => {
    await col.updateOne({ _id: job._id }, { $set: { state: "DONE", endedAt: new Date(), error: { message: err.message, reason: err instanceof SqlError ? "invalidQuery" : "internalError" } } });
  }).finally(() => running.delete(job._id));
  return publicJob(job);
}

async function runJob(job) {
  const col = await jobs();
  const started = new Date();
  await col.updateOne({ _id: job._id }, { $set: { state: "RUNNING", startedAt: started } });
  const p = await plan(job.query);
  const temp = p.info ? [{ db: p.info.db, collection: p.info.collection }] : [];
  const sources = p.noFrom ? [] : p.compiled.collections.map((c) => `${p.compiled.db}.${c.name}`);

  // Results cache — same query text, same table contents (BigQuery: cached results, no charge).
  const cacheable = job.configuration.useQueryCache && !p.compiled.nondeterministic && !p.info && !p.noFrom;
  let key = null;
  if (cacheable) {
    const fps = {};
    for (const c of p.compiled.collections) fps[c.name] = await fingerprint(p.compiled.db, c.name);
    key = cacheKey(job.query, fps);
    const hit = await (await studioDb()).collection("query_cache").findOne({ _id: key, expiresAt: { $gt: new Date() } });
    const original = hit && (await col.findOne({ _id: hit.jobId, state: "DONE", error: null }));
    if (original) {
      const ended = new Date();
      await col.updateOne({ _id: job._id }, {
        $set: {
          state: "DONE", endedAt: ended, results: original.results, expiresAt: original.expiresAt, sources,
          pipeline: original.pipeline, plan: original.plan ?? null, execution: original.execution ?? null, cacheOf: original._id,
          statistics: { ...original.statistics, cacheHit: true, totalBytesProcessed: 0, totalBytesBilled: 0, elapsedMs: ended - started, startedAt: started, endedAt: ended },
        },
      });
      return;
    }
  }

  const est = await estimate(p);
  const limit = job.configuration.maximumBytesBilled;
  if (limit && est.totalBytesBilled > limit) {
    throw new SqlError(`Query exceeded limit for bytes billed: ${limit}. ${est.totalBytesBilled} or higher required.`);
  }

  const client = await mongo();
  const sdb = await studioDb();
  const resultsName = `_anon_${job._id}`;
  const out = sdb.collection(resultsName);
  const source = p.noFrom ? sdb : client.db(p.compiled.db);
  const opts = { maxTimeMS: config.maxQueryMs, allowDiskUse: true, comment: job._id };
  const cursor = p.noFrom || p.compiled.collections[0]?.name === "__none"
    ? source.aggregate(p.compiled.pipeline, opts)
    : source.collection(p.compiled.collection).aggregate(p.compiled.pipeline, opts);

  let n = 0;
  let truncated = false;
  let batch = [];
  const sample = [];
  const flush = async () => { if (batch.length) await out.insertMany(batch, { ordered: true }); batch = []; };
  for await (const doc of cursor) {
    if (running.get(job._id)?.cancelled) { await cursor.close(); throw new Error("Job cancelled"); }
    if (n >= config.maxResultRows) { truncated = true; break; }
    if (sample.length < 500) sample.push(doc);
    batch.push({ __row: n++, r: doc });
    if (batch.length >= 1000) await flush();
  }
  await cursor.close().catch(() => {});
  await flush();
  // Aggregates with no GROUP BY over zero rows still return one row (COUNT(*) = 0).
  if (n === 0 && p.compiled.emptyAggregateDefaults) {
    const [row] = await sdb.aggregate([{ $documents: [p.compiled.emptyAggregateDefaults] }, ...p.compiled.postGroupStages]).toArray();
    if (row) { await out.insertOne({ __row: 0, r: row }); sample.push(row); n = 1; }
  }
  if (n === 0) await sdb.createCollection(resultsName).catch(() => {});
  await out.createIndex({ __row: 1 }).catch(() => {});

  const ended = new Date();
  const columns = p.compiled.columns ?? deriveColumns(sample);
  const expiresAt = new Date(ended.getTime() + config.resultTtlHours * 3600_000);
  const statistics = {
    startedAt: started, endedAt: ended, elapsedMs: ended - started,
    totalBytesProcessed: est.totalBytesProcessed, totalBytesBilled: est.totalBytesBilled,
    tables: est.tables, cacheHit: false, totalRows: n, truncated,
  };
  await col.updateOne({ _id: job._id }, {
    $set: {
      state: "DONE", endedAt: ended, sources, expiresAt, statistics,
      results: { db: sdb.databaseName, collection: resultsName, columns, schema: resultSchema(columns, sample) },
      pipeline: EJSON.stringify(p.compiled.pipeline, null, 2, { relaxed: true }),
      plan: { db: p.compiled.db, collection: p.noFrom ? null : p.compiled.collection },
      temp,
    },
  });
  if (key) await sdb.collection("query_cache").updateOne({ _id: key }, { $set: { jobId: job._id, expiresAt } }, { upsert: true });
}

function deriveColumns(rows) {
  const cols = [];
  const seen = new Set();
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); cols.push(k); }
  return cols;
}

export async function getJob(id) {
  const job = await (await jobs()).findOne({ _id: id });
  return job ? publicJob(job) : null;
}

function publicJob(j) {
  return {
    jobId: j._id,
    user: j.user,
    query: j.query,
    state: j.state,
    createdAt: j.createdAt,
    startedAt: j.startedAt ?? null,
    endedAt: j.endedAt ?? null,
    configuration: j.configuration,
    statistics: j.statistics ?? {},
    error: j.error ?? null,
    results: j.results ? { db: j.results.db, collection: j.results.collection, columns: j.results.columns, schema: j.results.schema } : null,
    expiresAt: j.expiresAt ?? null,
    sources: j.sources ?? [],
    pipeline: j.pipeline ?? null,
    cacheOf: j.cacheOf ?? null,
  };
}

/** One page of results (BigQuery jobs.getQueryResults): startIndex + maxResults. */
export async function getResults(id, { startIndex = 0, maxResults = 50 } = {}) {
  const job = await (await jobs()).findOne({ _id: id });
  if (!job) return null;
  if (job.state !== "DONE" || job.error || !job.results) return { job: publicJob(job), rows: [], totalRows: 0 };
  if (job.expiresAt && job.expiresAt < new Date()) return { job: publicJob(job), rows: [], totalRows: 0, expired: true };
  const coll = (await mongo()).db(job.results.db).collection(job.results.collection);
  const docs = await coll.find({ __row: { $gte: startIndex } }).sort({ __row: 1 }).limit(Math.min(maxResults, 10_000)).toArray();
  return {
    job: publicJob(job),
    totalRows: job.statistics.totalRows,
    startIndex,
    rows: docs.map((d) => plainRow(d.r)),
  };
}

/** All result rows as a stream of plain objects (downloads). */
export async function* allResults(id) {
  const job = await (await jobs()).findOne({ _id: id });
  if (!job?.results) return;
  const coll = (await mongo()).db(job.results.db).collection(job.results.collection);
  for await (const d of coll.find({}).sort({ __row: 1 })) yield plainRow(d.r);
}

export async function history({ user, scope = "personal", limit = 50 }) {
  const filter = scope === "project" ? {} : { user };
  const list = await (await jobs()).find(filter, { projection: { pipeline: 0, results: 0 } }).sort({ createdAt: -1 }).limit(limit).toArray();
  return list.map(publicJob);
}

export async function cancelJob(id) {
  const r = running.get(id);
  if (r) r.cancelled = true;
  // Stop the server-side operation too, when the user is allowed to.
  try {
    const admin = (await mongo()).db("admin");
    const ops = await admin.aggregate([{ $currentOp: { allUsers: true } }, { $match: { "command.comment": id } }]).toArray();
    for (const op of ops) await admin.command({ killOp: 1, op: op.opid });
  } catch { /* not permitted: the job stops at the next batch */ }
  await (await jobs()).updateOne({ _id: id, state: { $ne: "DONE" } }, { $set: { state: "DONE", endedAt: new Date(), error: { message: "Job cancelled by the user", reason: "stopped" } } });
  return getJob(id);
}

/**
 * Execution details: re-runs the pipeline with explain("executionStats") and turns the result into
 * stages (READ / FILTER / UNNEST / AGGREGATE / SORT / COMPUTE / LIMIT) with rows in and out and time.
 * Done on demand and stored on the job.
 */
export async function executionDetails(id) {
  const col = await jobs();
  const job = await col.findOne({ _id: id });
  if (!job || !job.pipeline || !job.plan?.collection) return null;
  if (job.execution) return job.execution;
  const pipeline = EJSON.parse(job.pipeline, { relaxed: false });
  const db = (await mongo()).db(job.plan.db);
  const explain = await db.collection(job.plan.collection).aggregate(pipeline, { allowDiskUse: true, maxTimeMS: config.maxQueryMs }).explain("executionStats");
  const execution = summarizeExplain(explain, pipeline);
  await col.updateOne({ _id: id }, { $set: { execution } });
  return execution;
}

const READ_STAGES = new Set(["COLLSCAN", "IXSCAN", "FETCH", "IDHACK", "COUNT_SCAN", "DISTINCT_SCAN", "EOF", "SCAN", "SEEK", "IXSEEK", "NLJ", "LIMITSKIP_SCAN"]);
const PLAN_KIND = { GROUP: "AGGREGATE", HASH_AGG: "AGGREGATE", BLOCK_HASHAGG: "AGGREGATE", AGG_PROJECT: "AGGREGATE", FILTER: "FILTER", PROJECT: "COMPUTE", LIMIT_SKIP: "LIMIT", HASHJOIN: "JOIN", SORT: "SORT", SORT_KEY_GENERATOR: "SORT", LIMIT: "LIMIT", SKIP: "LIMIT", UNWIND: "UNNEST", PROJECTION_DEFAULT: "COMPUTE", PROJECTION_SIMPLE: "COMPUTE", PROJECTION_COVERED: "COMPUTE", PROJECTION: "COMPUTE", MATCH: "FILTER", EQ_LOOKUP: "JOIN", REPLACE_ROOT: "COMPUTE", UNPACK_TS_BUCKET: "READ" };

// executionStages tree (child → parent order), skipping the scan nodes the READ stage covers.
function planChain(node) {
  const out = [];
  const walk = (n) => {
    if (!n) return;
    walk(n.inputStage ?? n.inputStages?.[0] ?? n.outerStage);
    const stage = String(n.stage).toUpperCase();
    const kind = PLAN_KIND[stage] ?? (READ_STAGES.has(stage) ? "READ" : stage);
    const prev = out[out.length - 1];
    if (prev && prev.kind === kind && kind === "COMPUTE") { prev.recordsWritten = n.nReturned ?? prev.recordsWritten; return; } // merge chained projections
    out.push({
      kind,
      stage,
      label: n.stage,
      recordsRead: null,
      recordsWritten: n.nReturned ?? null,
      ms: n.executionTimeMillisEstimate ?? null,
      detail: n.filter ?? n.groupBySlots ?? n.sortPattern ?? null,
    });
  };
  walk(node);
  for (let i = 1; i < out.length; i++) out[i].recordsRead = out[i - 1].recordsWritten;
  return out.map(({ stage, ...rest }) => ({ ...rest, stage, label: stage.toLowerCase() }));
}

function stageKind(name) {
  return { $cursor: "READ", $match: "FILTER", $unwind: "UNNEST", $group: "AGGREGATE", $sort: "SORT", $project: "COMPUTE", $addFields: "COMPUTE", $set: "COMPUTE", $replaceWith: "COMPUTE", $replaceRoot: "COMPUTE", $limit: "LIMIT", $skip: "LIMIT", $unset: "COMPUTE", $unionWith: "UNION", $documents: "READ", $sortArray: "SORT" }[name] ?? name.replace("$", "").toUpperCase();
}

export function summarizeExplain(explain, pipeline) {
  const stages = [];
  const read = (es, qp) => {
    const winning = qp?.winningPlan?.queryPlan ?? qp?.winningPlan ?? {};
    const index = JSON.stringify(winning).match(/"indexName":"([^"]+)"/)?.[1] ?? null;
    return {
      kind: "READ",
      label: index ? `Index scan (${index})` : "Collection scan",
      recordsRead: es?.totalDocsExamined ?? null,
      keysExamined: es?.totalKeysExamined ?? null,
      recordsWritten: es?.nReturned ?? null,
      ms: es?.executionTimeMillis ?? es?.executionTimeMillisEstimate ?? null,
    };
  };
  if (Array.isArray(explain.stages)) {
    let prev = null;
    for (const s of explain.stages) {
      const name = Object.keys(s).find((k) => k.startsWith("$"));
      if (name === "$cursor") {
        const st = read(s.$cursor.executionStats, s.$cursor.queryPlanner);
        // Stages the server pushed down into the cursor (GROUP, SORT, PROJECTION… on MongoDB 7+).
        const chain = planChain(s.$cursor.executionStats?.executionStages);
        const scan = chain.find((n) => READ_STAGES.has(n.stage));
        if (scan && st.recordsRead == null) st.recordsRead = scan.recordsWritten;
        const inner = chain.filter((n) => !READ_STAGES.has(n.stage));
        stages.push(st);
        prev = st.recordsWritten;
        if (inner.length) {
          st.recordsWritten = inner[0].recordsRead ?? st.recordsWritten;
          for (const n of inner) stages.push(n);
          prev = s.nReturned ?? inner[inner.length - 1].recordsWritten;
        }
        continue;
      }
      stages.push({ kind: stageKind(name), label: name, recordsRead: prev, recordsWritten: s.nReturned ?? null, ms: s.executionTimeMillisEstimate ?? null, detail: s[name] });
      prev = s.nReturned ?? prev;
    }
  } else {
    // Whole pipeline pushed down to the query engine (SBE): one plan tree.
    const st = read(explain.executionStats, explain.queryPlanner);
    stages.push(st);
    for (const s of pipeline) {
      const name = Object.keys(s)[0];
      if (name === "$match" && stages.length === 1) continue;
      stages.push({ kind: stageKind(name), label: name, recordsRead: null, recordsWritten: null, ms: null, detail: s[name] });
    }
    if (stages.length) stages[stages.length - 1].recordsWritten = explain.executionStats?.nReturned ?? null;
  }
  return {
    totalMs: explain.executionStats?.executionTimeMillis ?? stages.reduce((a, s) => a + (s.ms ?? 0), 0),
    stages,
    raw: EJSON.stringify(explain, null, 2, { relaxed: true }).slice(0, 200_000),
  };
}

/** Drops result tables of expired jobs and temporary INFORMATION_SCHEMA tables. */
let lastCleanup = 0;
export async function cleanup() {
  if (Date.now() - lastCleanup < 10 * 60_000) return;
  lastCleanup = Date.now();
  const col = await jobs();
  const sdb = await studioDb();
  const expired = await col.find({ expiresAt: { $lt: new Date() }, resultsDropped: { $ne: true } }).limit(500).toArray();
  for (const j of expired) {
    if (j.results && !j.cacheOf) await sdb.collection(j.results.collection).drop().catch(() => {});
    await col.updateOne({ _id: j._id }, { $set: { resultsDropped: true } });
  }
  const names = await sdb.listCollections({ name: { $regex: "^_info_" } }, { nameOnly: true }).toArray();
  for (const n of names) {
    const stats = await sdb.collection(n.name).find({}, { projection: { _id: 1 } }).limit(1).next();
    const age = stats?._id?.getTimestamp ? Date.now() - stats._id.getTimestamp().getTime() : Infinity;
    if (age > 3600_000) await sdb.collection(n.name).drop().catch(() => {});
  }
}

// ── Saved queries ───────────────────────────────────────────────────────────
export async function listSaved(user) {
  const list = await (await studioDb()).collection("saved_queries").find({ $or: [{ owner: user }, { shared: true }] }).sort({ updatedAt: -1 }).toArray();
  return list.map((q) => ({ id: String(q._id), name: q.name, sql: q.sql, owner: q.owner, shared: !!q.shared, updatedAt: q.updatedAt }));
}
export async function saveQuery(user, { id, name, sql, shared }) {
  const col = (await studioDb()).collection("saved_queries");
  const { ObjectId } = await import("mongodb");
  if (id) {
    const r = await col.findOneAndUpdate({ _id: new ObjectId(id), owner: user }, { $set: { name, sql, shared: !!shared, updatedAt: new Date() } }, { returnDocument: "after" });
    if (!r) throw new Error("Saved query not found, or not yours");
    return { id, name, sql, owner: user, shared: !!shared };
  }
  const r = await col.insertOne({ name, sql, owner: user, shared: !!shared, createdAt: new Date(), updatedAt: new Date() });
  return { id: String(r.insertedId), name, sql, owner: user, shared: !!shared };
}
export async function deleteSaved(user, id) {
  const { ObjectId } = await import("mongodb");
  await (await studioDb()).collection("saved_queries").deleteOne({ _id: new ObjectId(id), owner: user });
}
