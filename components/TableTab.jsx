"use client";
import { useEffect, useState } from "react";
import { api, bytes, int, when, quoteTable } from "./util.js";
import { DataGrid, columnsOf } from "./DataGrid.jsx";

// A table tab: Schema / Details / Preview, as in BigQuery. All three read metadata or stored rows —
// no query job runs.
export function TableTab({ tab, onQuery, onUpdate }) {
  const { db, kind } = tab;
  const collection = tab.collection;
  const [view, setView] = useState(tab.view ?? "schema");
  const isView = kind === "view";
  const shard = tab.shards?.find((s) => s.collection === collection);

  useEffect(() => { if (isView && view === "preview") setView("schema"); }, [isView, view]);

  const shortName = collection.includes(".") ? collection.slice(collection.indexOf(".") + 1) : collection;
  return (
    <>
      <div className="table-head">
        <h2><span aria-hidden="true">{isView ? "◫" : "▦"}</span><span title={`${db}.${collection}`}>{tab.shards ? tab.shardPrefix : shortName}</span></h2>
        {tab.shards && (
          <select className="field" aria-label="Table date" value={collection} onChange={(e) => onUpdate({ collection: e.target.value })}>
            {[...tab.shards].reverse().map((s) => <option key={s.collection} value={s.collection}>{s.suffix.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3")}</option>)}
          </select>
        )}
        <span className="spacer" />
        <button className="btn" onClick={() => onQuery(defaultQuery(db, collection, tab))}>▶ Query</button>
        <button className="btn ghost" title="Copy the table ID" onClick={() => navigator.clipboard?.writeText(`${db}.${tab.shards ? tab.shards[0].collection.replace(/\d{8}$/, "*") : collection}`)}>Copy ID</button>
      </div>
      <div className="subtabs" role="tablist">
        {["schema", "details", ...(isView ? [] : ["preview"])].map((v) => (
          <button key={v} role="tab" aria-selected={view === v} className={`subtab ${view === v ? "active" : ""}`} onClick={() => setView(v)}>{v[0].toUpperCase() + v.slice(1)}</button>
        ))}
      </div>
      <div className={`pane ${view === "preview" ? "fill" : ""}`}>
        {view === "schema" && <SchemaView db={db} collection={isView ? collection : collection} isView={isView} shard={shard} />}
        {view === "details" && <DetailsView db={db} collection={collection} shards={tab.shards} />}
        {view === "preview" && <PreviewView db={db} collection={collection} />}
      </div>
    </>
  );
}

function defaultQuery(db, collection, tab) {
  const table = tab.shards ? `\`${db}.${tab.shards[0].collection.replace(/\d{8}$/, "*")}\`` : quoteTable(db, collection);
  const where = tab.shards ? `\nWHERE _TABLE_SUFFIX BETWEEN '${tab.shards[Math.max(0, tab.shards.length - 7)].suffix}' AND '${tab.shards[tab.shards.length - 1].suffix}'` : "";
  return `SELECT *\nFROM ${table}${where}\nLIMIT 1000`;
}

function SchemaView({ db, collection, isView }) {
  const [schema, setSchema] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState({});
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    setSchema(null); setError(null);
    api(`/api/tables/schema?db=${encodeURIComponent(db)}&collection=${encodeURIComponent(collection)}${refresh ? "&refresh=1" : ""}`).then(setSchema, (e) => setError(e.message));
  }, [db, collection, refresh]);
  if (error) return <div className="banner error">{error}</div>;
  if (!schema) return <Loading />;
  const rows = [];
  const walk = (fields, depth) => {
    for (const f of fields) {
      rows.push({ f, depth });
      if (f.fields && open[f.path]) walk(f.fields, depth + 1);
    }
  };
  walk(schema.fields, 0);
  const all = (fields, acc = {}) => { for (const f of fields) if (f.fields) { acc[f.path] = true; all(f.fields, acc); } return acc; };
  return (
    <>
      <p className="note">
        <span>Inferred from {int(schema.sampled)} sampled document{schema.sampled === 1 ? "" : "s"}{isView ? " of the view" : ""} — MongoDB doesn't store a schema.</span>
        <button className="btn small ghost" onClick={() => setOpen(all(schema.fields))}>Expand all</button>
        <button className="btn small ghost" onClick={() => setOpen({})}>Collapse all</button>
        <button className="btn small ghost" onClick={() => setRefresh((n) => n + 1)}>Resample</button>
      </p>
      {!schema.fields.length && <div className="banner">This table has no documents, so there's no schema to show.</div>}
      {!!schema.fields.length && (
        <div className="grid-wrap">
          <table className="data">
            <thead><tr><th>Field name</th><th>Type</th><th>Mode</th><th>Present in</th><th>Description</th></tr></thead>
            <tbody>
              {rows.map(({ f, depth }) => (
                <tr key={f.path}>
                  <td>
                    <span className="schema-name" style={{ paddingLeft: depth * 20 }}>
                      {f.fields ? <button className="twist" aria-label={open[f.path] ? "Collapse" : "Expand"} onClick={() => setOpen((o) => ({ ...o, [f.path]: !o[f.path] }))}>{open[f.path] ? "▾" : "▸"}</button> : <span className="twist" />}
                      {f.name}
                    </span>
                  </td>
                  <td><span className="badge" title={`BSON: ${f.bsonTypes.join(", ")}`}>{f.type}</span></td>
                  <td><span className="badge">{f.mode}</span></td>
                  <td><span className="coverage"><i><b style={{ width: `${Math.round(f.coverage * 100)}%` }} /></i>{Math.round(f.coverage * 100)}%</span></td>
                  <td style={{ color: "var(--text-2)", minWidth: 260 }}>{f.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function DetailsView({ db, collection, shards }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    setD(null); setError(null);
    api(`/api/tables/details?db=${encodeURIComponent(db)}&collection=${encodeURIComponent(collection)}`).then(setD, (e) => setError(e.message));
  }, [db, collection]);
  if (error) return <div className="banner error">{error}</div>;
  if (!d) return <Loading />;
  if (d.type === "view") {
    return (
      <>
        <div className="kv">
          <div>Table ID</div><div className="mono">{db}.{collection}</div>
          <div>Table type</div><div>View</div>
          <div>Source table</div><div className="mono">{db}.{d.viewOn}</div>
        </div>
        <div className="banner" style={{ marginTop: 14 }}>A view has no stored rows, so it has no Preview — query it instead.</div>
        <h3 className="section">View definition (aggregation pipeline)</h3>
        <pre className="json-view">{JSON.stringify(d.pipeline, null, 2)}</pre>
      </>
    );
  }
  return (
    <>
      <div className="kv">
        <div>Table ID</div><div className="mono">{db}.{collection}</div>
        <div>Table type</div><div>{d.type === "timeseries" ? "Time series collection" : d.capped ? "Capped collection" : "Collection"}</div>
        <div>Number of rows</div><div>{int(d.rows)}</div>
        <div>Total logical bytes</div><div>{bytes(d.logicalBytes)}</div>
        <div>Total physical bytes</div><div>{bytes(d.physicalBytes)} <span style={{ color: "var(--text-3)" }}>(compressed on disk)</span></div>
        <div>Average row size</div><div>{bytes(d.avgRowBytes)}</div>
        <div>Index size</div><div>{bytes(d.indexBytes)}</div>
        <div>Sharded by date</div><div>{shards ? `Yes — ${shards.length} daily tables (${shards[0].suffix} … ${shards[shards.length - 1].suffix}), query them together as ${d.shard?.prefix}*` : d.shard ? `Daily table for ${d.shard.date}` : "No"}</div>
        <div>First row inserted</div><div>{when(d.firstInsert)}</div>
        <div>Last row inserted</div><div>{when(d.lastInsert)}</div>
        {d.timeseries && <><div>Time field</div><div className="mono">{d.timeseries.timeField}</div></>}
      </div>
      <h3 className="section">Indexes (clustering)</h3>
      <div className="grid-wrap" style={{ maxWidth: 860 }}>
        <table className="data">
          <thead><tr><th>Name</th><th>Keys</th><th>Unique</th><th>TTL</th></tr></thead>
          <tbody>
            {d.indexes.map((i) => (
              <tr key={i.name}><td className="mono">{i.name}</td><td className="mono">{Object.entries(i.key).map(([k, v]) => `${k} ${v === 1 ? "ASC" : v === -1 ? "DESC" : v}`).join(", ")}</td><td>{i.unique ? "Yes" : ""}</td><td>{i.ttlSeconds != null ? `${i.ttlSeconds} s` : ""}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      {d.validator && <><h3 className="section">Validation rules</h3><pre className="json-view">{JSON.stringify(d.validator, null, 2)}</pre></>}
    </>
  );
}

function PreviewView({ db, collection }) {
  const [pages, setPages] = useState([null]); // page tokens; index = page number
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(50);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { setPages([null]); setPage(0); }, [db, collection, size]);
  useEffect(() => {
    setData(null); setError(null);
    const token = pages[page];
    api(`/api/tables/preview?db=${encodeURIComponent(db)}&collection=${encodeURIComponent(collection)}&maxResults=${size}${token ? `&pageToken=${token}` : ""}`).then((d) => {
      setData(d);
      if (d.nextPageToken) setPages((p) => { const c = [...p]; c[page + 1] = d.nextPageToken; return c; });
    }, (e) => setError(e.message));
  }, [db, collection, page, size, pages[page]]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <div className="banner error">{error}</div>;
  if (!data) return <Loading />;
  const start = page * size;
  return (
    <>
      <p className="note">Stored rows read directly, in _id order. Preview doesn't run a query, so it's free and doesn't use the results cache.</p>
      <DataGrid columns={columnsOf(data.rows)} rows={data.rows} startIndex={start} fill />
      <div className="pager">
        <label>Results per page <select className="field" value={size} onChange={(e) => setSize(Number(e.target.value))}>{[10, 50, 100, 200].map((n) => <option key={n}>{n}</option>)}</select></label>
        <span>{data.rows.length ? `${int(start + 1)} – ${int(start + data.rows.length)}` : "0"} of {int(data.totalRows)}</span>
        <button className="icon-btn" aria-label="Previous page" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>‹</button>
        <button className="icon-btn" aria-label="Next page" disabled={!data.nextPageToken} onClick={() => setPage((p) => p + 1)}>›</button>
      </div>
    </>
  );
}

export const Loading = () => <div className="running"><div className="spin" /> Loading…</div>;
