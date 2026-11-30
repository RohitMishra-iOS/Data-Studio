"use client";
import { useEffect, useState } from "react";
import { api } from "./util.js";

// Explorer: connection → databases → datasets → tables / date-sharded tables / views, plus saved
// queries. Comes from metadata only (listDatabases / listCollections), like BigQuery's tree.
export function Explorer({ me, active, onOpenTable, onOpenQuery, saved, onDeleteSaved, onTree, onClose }) {
  const [dbs, setDbs] = useState([]);
  const [trees, setTrees] = useState({});
  const [open, setOpen] = useState({});
  const [filter, setFilter] = useState("");
  const [error, setError] = useState(null);

  const loadDb = async (db) => {
    const t = await api(`/api/explorer/${encodeURIComponent(db)}`).catch((e) => ({ error: e.message }));
    setTrees((m) => ({ ...m, [db]: t }));
    onTree?.(db, t);
  };
  const load = async () => {
    setError(null);
    try {
      const r = await api("/api/explorer");
      setDbs(r.databases);
      setOpen((o) => ({ ...o, [`db:${r.defaultDb}`]: true }));
      await Promise.all(r.databases.map(loadDb));
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // New daily tables (events_YYYYMMDD) are created while the page is open: reload the tree when
  // the viewer comes back to the page, at most every 15 s.
  useEffect(() => {
    let last = Date.now();
    const onFocus = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 15_000) return;
      last = Date.now();
      load();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => { window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (k) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const f = filter.trim().toLowerCase();
  const match = (name) => !f || name.toLowerCase().includes(f);

  const tableRow = (db, t, depth) => {
    if (!match(t.name) && !match(t.collection)) return null;
    const id = `${db}/${t.collection}`;
    const icon = t.kind === "view" ? "◫" : t.kind === "sharded" ? "▤" : "▦";
    return (
      <div key={id} className={`tree-row ${active === `${db}/${t.kind === "sharded" ? t.name + "*" : t.collection}` ? "active" : ""}`} style={{ paddingLeft: 8 + depth * 18 }}
        onClick={() => onOpenTable({ db, ...t })} title={`${db}.${t.collection}`} role="treeitem">
        <span className="twist" />
        <span className="ico" aria-hidden="true">{icon}</span>
        <span className="name">{t.name}</span>
        {t.kind === "sharded" && <span className="count">({t.count})</span>}
        <span className="row-actions">
          <button className="icon-btn" style={{ width: 24, height: 24, fontSize: 12 }} title="Query this table" aria-label={`Query ${t.name}`}
            onClick={(e) => { e.stopPropagation(); onOpenTable({ db, ...t }, { query: true }); }}>▶</button>
        </span>
      </div>
    );
  };

  return (
    <aside className="explorer" aria-label="Explorer">
      <div className="explorer-head">
        <h2>Explorer</h2>
        <span>
          <button className="icon-btn" title="Refresh" aria-label="Refresh explorer" onClick={load}>↻</button>
          {onClose && <button className="icon-btn" title="Hide explorer" aria-label="Hide explorer" onClick={onClose}>«</button>}
        </span>
      </div>
      <div className="explorer-search"><input className="field" placeholder="Search tables" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Search tables" /></div>
      <div className="tree" role="tree">
        {error && <div className="banner error" style={{ margin: "0 12px" }}>{error}</div>}
        <div className="tree-row" style={{ paddingLeft: 8 }} onClick={() => toggle("root")}>
          <span className="twist">{open.root === false ? "▸" : "▾"}</span><span className="ico">⛁</span>
          <span className="name" style={{ fontWeight: 500 }}>{me?.host ?? "MongoDB"}</span>
        </div>
        {open.root !== false && dbs.map((db) => {
          const t = trees[db];
          const k = `db:${db}`;
          return (
            <div key={db}>
              <div className="tree-row" style={{ paddingLeft: 26 }} onClick={() => toggle(k)} role="treeitem" aria-expanded={!!open[k]}>
                <span className="twist">{open[k] ? "▾" : "▸"}</span><span className="ico">⊞</span><span className="name">{db}</span>
              </div>
              {open[k] && !t && <div className="tree-empty">Loading…</div>}
              {open[k] && t?.error && <div className="tree-empty">{t.error}</div>}
              {open[k] && t && !t.error && (
                <>
                  {t.datasets.map((ds) => {
                    const dk = `ds:${db}:${ds.name}`;
                    const visible = ds.tables.filter((x) => match(x.name) || match(x.collection) || match(ds.name));
                    if (f && !visible.length) return null;
                    const isOpen = f ? true : open[dk];
                    return (
                      <div key={dk}>
                        <div className="tree-row" style={{ paddingLeft: 44 }} onClick={() => toggle(dk)} role="treeitem" aria-expanded={!!isOpen}>
                          <span className="twist">{isOpen ? "▾" : "▸"}</span><span className="ico">▣</span><span className="name">{ds.name}</span>
                        </div>
                        {isOpen && ds.tables.map((x) => tableRow(db, x, 4))}
                      </div>
                    );
                  })}
                  {t.tables.map((x) => tableRow(db, x, 3))}
                  {!t.datasets.length && !t.tables.length && <div className="tree-empty">No collections</div>}
                </>
              )}
            </div>
          );
        })}
        <div className="tree-section">Saved queries</div>
        {!saved.length && <div className="tree-empty" style={{ paddingLeft: 16 }}>Saved queries appear here.</div>}
        {saved.filter((q) => match(q.name)).map((q) => (
          <div key={q.id} className="tree-row" style={{ paddingLeft: 8 }} onClick={() => onOpenQuery({ sql: q.sql, title: q.name, savedId: q.owner === me?.user ? q.id : undefined, savedName: q.name, savedShared: q.shared })} title={q.sql}>
            <span className="twist" /><span className="ico">≣</span><span className="name">{q.name}</span>
            {q.shared && <span className="count">· shared{q.owner !== me?.user ? ` by ${q.owner}` : ""}</span>}
            {q.owner === me?.user && (
              <span className="row-actions"><button className="icon-btn" style={{ width: 24, height: 24, fontSize: 12 }} aria-label={`Delete ${q.name}`} title="Delete" onClick={(e) => { e.stopPropagation(); onDeleteSaved(q); }}>✕</button></span>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}
