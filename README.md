# DM Data Studio

A BigQuery Studio–style web console for the DM platform's MongoDB. Browse databases and collections like BigQuery datasets and tables, see each table's inferred **Schema**, **Details** and **Preview** without running a query, and query with **BigQuery SQL**: it runs as a job on MongoDB's aggregation engine, with a dry-run estimate, a results cache, query history and execution details.

It's a separate app from the admin console. It needs only a MongoDB connection string.

## Quick start

```bash
npm install
cp .env.example .env.local          # set MONGODB_URI, MONGODB_DB and a sign-in
npm run build && npm start          # http://localhost:3100
```

If the Explorer shows a connection error, run `npm run check`. It tests DNS, port 27017, the TLS handshake, sign-in and permissions one at a time, and says what to fix.

To try it without production data, seed a demo database first. This writes 14 days of GA4-shaped events for two apps, plus profiles, devices and a view:

```bash
MONGODB_DB=dm_studio_demo npm run seed
```

## Deploy on Render

If your MongoDB is on Atlas and your own network blocks port 27017 (common on office networks and some ISPs), run Studio where the DM server runs:

1. Push this folder to a Git repository.
2. In Render, choose **New → Blueprint**, pick the repo, and Render reads `render.yaml`. Alternatively, choose **New → Web Service** with build command `npm ci && npm run build` and start command `npm start`.
3. Set `MONGODB_URI` (the same value as the DM server's) and `STUDIO_USERS`. `STUDIO_SECRET` is generated for you.
4. Open the `https://…onrender.com` address and sign in.

Studio listens on `$PORT` when it's set (Render sets it), otherwise on 3100.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MONGODB_URI` | `mongodb://127.0.0.1:27017` | Connection string (Atlas `mongodb+srv://…` works) |
| `MONGODB_TLS_COMPAT` | `auto` | TLS handshake: `auto` tries the default, then `classic` (no post-quantum key share: a small handshake that some routers and ISPs need with Node 24+ / OpenSSL 3.5), then `tls12`. Set `classic` or `tls12` to skip the retries, or `off` for the default only |
| `MONGODB_DNS_SERVERS` | *(auto)* | DNS servers for `mongodb+srv://` lookups. By default, if this network's DNS can't answer the SRV lookup, Studio switches to 1.1.1.1 and 8.8.8.8; `system` never switches |
| `MONGODB_DB` | `dm` | Default database: used when a table name has no database part, and opened first in the Explorer |
| `STUDIO_DATABASES` | *(all)* | Comma-separated databases to show; empty = every database the user can list |
| `STUDIO_DB` | `dm_studio` | Where Studio keeps jobs, saved queries, the results cache and temporary result tables |
| `STUDIO_USERS` | — | Sign-ins, `name:password,name2:password2`. Each person gets their own Personal history |
| `STUDIO_PASSWORD` | — | One shared password instead (people type their name). With neither set, there is no sign-in (local use only) |
| `STUDIO_SECRET` | *(derived)* | Key that signs session cookies; set a long random value in production |
| `STUDIO_SCHEMA_SAMPLE` | `500` | Documents sampled to infer a schema |
| `STUDIO_MAX_RESULT_ROWS` | `100000` | Rows kept per query result (the job says when more were dropped) |
| `STUDIO_MAX_QUERY_MS` | `300000` | Query time limit (MongoDB `maxTimeMS`) |
| `STUDIO_RESULT_TTL_HOURS` | `24` | How long cached and temporary results are kept |
| `STUDIO_MAX_BYTES_BILLED` | `0` | Default "maximum bytes billed" limit (0 = none); can be changed per query |

**MongoDB permissions.** Studio only reads your data. Give it a user with `read` on the databases to browse and `readWrite` on `STUDIO_DB`. `clusterMonitor` is optional; it lets Cancel stop a running query on the server immediately.

## How it maps to BigQuery Studio

| BigQuery | DM Data Studio (MongoDB) |
|---|---|
| Project → dataset → table | Connection → database → collection. A collection named `analytics_dmart-ready.events_20261127` shows as dataset `analytics_dmart-ready`, table `events_20261127` |
| Date-sharded tables `events_ (14)` | Collections ending in `_YYYYMMDD` are grouped, with a date picker; query them together as `events_*` |
| Explorer (datasets.list, tables.list) | `listDatabases`, `listCollections`: metadata only |
| **Schema** tab | Inferred from a random `$sample` of documents (MongoDB has no stored schema): name, BigQuery type, mode (NULLABLE / REPEATED), nested RECORDs as a tree, how often each field is present, and GA4 field descriptions |
| **Details** tab (tables.get) | `$collStats`: rows, logical and physical bytes, average row size, indexes (BigQuery's clustering), first and last insert, view definitions |
| **Preview** tab (tabledata.list) | Reads stored rows by `_id` with page tokens. No query job, so nothing is cached or billed. Views have no Preview, as in BigQuery |
| Query validator (dry run) | Parses and plans as you type: "This query will process 221 KB when run." |
| Bytes processed / billed | On-demand rule: bytes of the **columns the query names** × rows in each table read. `SELECT *` reads whole documents. Billed = rounded up to the MB, with a 10 MB minimum per table |
| Partition pruning | `_TABLE_SUFFIX` conditions are evaluated before the query runs, so tables outside the range are never read |
| Results cache | Same query text and unchanged tables (document count + newest `_id`) → cached results, 0 bytes billed. Any text change, `CURRENT_TIMESTAMP()` / `CURRENT_DATE()`, or turning off "Use cached results" misses the cache |
| Job (jobs.insert, jobs.get) | Each run is a job in `STUDIO_DB.jobs`, with ID, user, times, bytes, rows and status. The console polls it until DONE |
| Temporary results table | `STUDIO_DB._anon_<job id>`, paged with `startIndex` / `maxResults`, dropped after 24 h |
| Results / JSON / Job information | The same three tabs, plus Save as CSV and Save as JSON |
| Execution details / graph | MongoDB `explain("executionStats")`, shown as stages (READ, FILTER, UNNEST, AGGREGATE, SORT, COMPUTE, LIMIT, UNION) with rows in and out and time. On MongoDB 7+ the server pushes much of the work into the read stage, and the stages show that |
| Personal / Project history | Your jobs / everyone's jobs; click one to reopen it with its results |
| Saved queries | Per user, optionally shared with everyone |
| INFORMATION_SCHEMA | `SCHEMATA`, `TABLES`, `COLUMNS`, `COLUMN_FIELD_PATHS`, built from the catalog and the inferred schemas |
| maximumBytesBilled | ⚙ More → Maximum bytes billed: the job fails before it runs if it would bill more |

## SQL reference

GoogleSQL (BigQuery) syntax, translated to a MongoDB aggregation pipeline. Job information shows the pipeline for every query.

```sql
-- Event schema v2: params are one entry with fixed keys; every value is text
SELECT
  event_date, event_name, user_pseudo_id,
  p.ga_session_id AS session_id,                 -- or event_params[OFFSET(0)].ga_session_id
  p.DM_screen AS screen,
  device.operating_system_version, app_info.version
FROM `dm.analytics_dmart-ready.events_*`, UNNEST(event_params) AS p
WHERE _TABLE_SUFFIX BETWEEN '20261120' AND '20261127' AND platform = 'IOS';

-- Numbers are stored as text: CAST before doing maths
SELECT item.item_name,
  SUM(CAST(item.quantity AS INT64)) AS qty,
  ROUND(SUM(CAST(item.item_revenue AS FLOAT64)), 2) AS revenue
FROM `analytics_dmart-ready.events_*`, UNNEST(items) AS item
WHERE event_name = 'purchase'
GROUP BY 1 ORDER BY revenue DESC;

-- Timestamps too
SELECT DATE(TIMESTAMP_MICROS(CAST(event_timestamp AS INT64)), 'Asia/Kolkata') AS day, COUNT(*) AS events
FROM `analytics_dmart-ready.events_*` GROUP BY day ORDER BY day;
```

GA4's original layout (`UNNEST(event_params) WHERE key = '…'` subqueries) works too, for tables that haven't been converted.

- **Tables:** `` `db.dataset.table` ``, `` `dataset.table` ``, `table` (default database), `project.db.…`; wildcards `events_*` with `_TABLE_SUFFIX`.
- **Clauses:**
  - `SELECT [DISTINCT]`, `* EXCEPT(…)`, `alias.*`
  - `WHERE`, `GROUP BY` (expressions, aliases or ordinals), `HAVING`, `ORDER BY … ASC|DESC`, `LIMIT … OFFSET …`
  - `, UNNEST(arr) AS x`, `CROSS JOIN UNNEST`, `LEFT JOIN UNNEST`, `WITH OFFSET`
- **Subqueries over arrays:** scalar `(SELECT … FROM UNNEST(…) WHERE … [ORDER BY …] [LIMIT n])`, including `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `STRING_AGG` and `ARRAY_AGG` inside; `EXISTS(SELECT … FROM UNNEST(…))`; `x IN UNNEST(arr)`.
- **Operators:** `= != <> < <= > >=`, `AND OR NOT`, `IN (…)`, `BETWEEN`, `LIKE`, `IS [NOT] NULL / TRUE / FALSE`, `+ - * / %`, `||`, `CASE`, `IF`, `CAST` / `SAFE_CAST`, `arr[OFFSET(n)]` / `arr[ORDINAL(n)]`.
- **Aggregates:** `COUNT(*)`, `COUNT([DISTINCT] x)`, `COUNTIF`, `SUM`, `AVG`, `MIN`, `MAX`, `ANY_VALUE`, `ARRAY_AGG` (with `ORDER BY` and `LIMIT`), `STRING_AGG`, `APPROX_COUNT_DISTINCT`, `LOGICAL_AND`, `LOGICAL_OR`.
- **Strings:** `LOWER`, `UPPER`, `LENGTH`, `CONCAT`, `SUBSTR`, `LEFT`, `RIGHT`, `TRIM`, `REPLACE`, `SPLIT`, `STARTS_WITH`, `ENDS_WITH`, `CONTAINS_SUBSTR`, `STRPOS`, `REGEXP_CONTAINS`, `REGEXP_EXTRACT`.
- **Numbers:** `ROUND`, `TRUNC`, `ABS`, `FLOOR`, `CEIL`, `SQRT`, `POW`, `LN`, `LOG10`, `EXP`, `MOD`, `DIV`, `SAFE_DIVIDE`, `GREATEST`, `LEAST`, `SIGN`, `RAND`.
- **Time:**
  - Constructors and conversions: `TIMESTAMP_MICROS`, `TIMESTAMP_MILLIS`, `TIMESTAMP_SECONDS`, `UNIX_MICROS`, `UNIX_MILLIS`, `UNIX_SECONDS`, `TIMESTAMP`, `DATE(ts [, tz])`, `DATETIME`, `CURRENT_DATE`, `CURRENT_TIMESTAMP`
  - Formatting and parsing: `FORMAT_TIMESTAMP` / `FORMAT_DATE`, `PARSE_DATE`, `PARSE_TIMESTAMP`
  - Arithmetic: `DATE_ADD` / `DATE_SUB` / `TIMESTAMP_ADD` / `TIMESTAMP_SUB` with `INTERVAL n DAY|HOUR|…`, `DATE_DIFF`, `TIMESTAMP_DIFF`, `DATE_TRUNC`, `TIMESTAMP_TRUNC`
  - Parts: `EXTRACT(YEAR|MONTH|DAY|HOUR|… FROM ts)`
- **Arrays and nulls:** `ARRAY_LENGTH`, `ARRAY_TO_STRING`, `ARRAY_REVERSE`, `COALESCE`, `IFNULL`, `NULLIF`.
- **Dates** are returned as `YYYY-MM-DD` strings, and timestamps as UTC times.

**Not supported:**
- **Joins between two tables:** MongoDB joins are `$lookup`.
- **Other unsupported SQL:** `WITH` / CTEs, window functions, and subqueries in `FROM` or `IN (SELECT …)`.
- **Writes:** INSERT, UPDATE, DELETE and DDL. Studio is read-only by design.

The validator reports anything unsupported before the query runs.

## Event schema v2: converting stored events

`scripts/convert-events.mjs` converts every `analytics_*.events_YYYYMMDD` table to the v2 layout:

- `event_params`, `user_properties` and `items[].item_params` become a list with **one entry holding a fixed set of keys** (like `items`), instead of `[{key, value:{string_value, int_value, …}}]`.
- **Every scalar value is text** (`event_timestamp`, `price`, `quantity`, true/false, dates…). `null`, objects and lists keep their shape, and `_id` is unchanged.
- The fixed keys are discovered from all stored events, per app dataset, plus the SDKs' automatic keys. They are saved in `analytics_param_keys`, which the DM server uses to write new events the same way.

```bash
node scripts/convert-events.mjs --dry-run     # shows the keys found and rows to convert; changes nothing
node scripts/convert-events.mjs               # backs up each table to <db>_backup_v1, then converts
```

Options: `--db <name>` (default `MONGODB_DB`), `--dataset analytics_<app>`, `--no-backup`. It reads `.env.local`, is safe to run again (converted rows are skipped, and only gain keys added since), and records the run in `dm_migrations` as `event_schema_v2`. To undo, copy the tables back from the backup database.

## Tests

```bash
MONGODB_DB=dm_studio_demo npm run seed
MONGODB_DB=dm_studio_demo npm run test:engine       # 15 engine tests, checked against MongoDB directly
node --test tests/v2-layout.test.mjs                # event schema v2: conversion + queries
STUDIO_USERS="rohit:pw,alice:pw2" MONGODB_DB=dm_studio_demo npm start &
node tests/ui.test.mjs ./screenshots                # 24 browser checks
```

## Project layout

```
lib/sql/parser.js    GoogleSQL subset → AST
lib/sql/compile.js   AST → aggregation pipeline (wildcards, pruning, UNNEST, GROUP BY, functions)
lib/planner.js       table resolution, INFORMATION_SCHEMA, dry-run bytes estimate, cache key
lib/jobs.js          jobs, results cache, temporary results, history, cancel, execution details, saved queries
lib/catalog.js       Explorer tree, Details, table resolution
lib/schema.js        schema inference (types, modes, nesting, coverage, bytes per field)
lib/preview.js       Preview (stored rows, page tokens)
app/api/…            HTTP API used by the UI
components/…         Explorer, table tabs, query editor, results, history
scripts/seed.mjs     demo data
```
