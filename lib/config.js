// Settings, from environment variables (see README → Configuration).
const num = (v, d) => (v === undefined || v === "" ? d : Number(v));

export const config = {
  mongoUri: process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017",
  // Database queried when a table name has no database part, and opened first in the Explorer.
  defaultDb: process.env.MONGODB_DB ?? "dm",
  // Databases shown in the Explorer (comma-separated). Empty: every database the user can list.
  databases: (process.env.STUDIO_DATABASES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  // Where Studio keeps jobs, saved queries, the results cache and temporary result tables.
  studioDb: process.env.STUDIO_DB ?? "dm_studio",
  // Documents sampled to infer a collection's schema.
  sampleSize: num(process.env.STUDIO_SCHEMA_SAMPLE, 500),
  // Rows kept per query result (the rest is dropped, and the job says so).
  maxResultRows: num(process.env.STUDIO_MAX_RESULT_ROWS, 100_000),
  // Query time limit (MongoDB maxTimeMS).
  maxQueryMs: num(process.env.STUDIO_MAX_QUERY_MS, 300_000),
  // Cached results and temporary result tables are kept this long (BigQuery: about 24 h).
  resultTtlHours: num(process.env.STUDIO_RESULT_TTL_HOURS, 24),
  // Default for the "maximum bytes billed" safety limit; 0 = no limit.
  maxBytesBilled: num(process.env.STUDIO_MAX_BYTES_BILLED, 0),
};
