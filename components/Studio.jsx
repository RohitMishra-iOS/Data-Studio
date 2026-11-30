"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "./util.js";
import { Explorer } from "./Explorer.jsx";
import { TableTab } from "./TableTab.jsx";
import { QueryTab } from "./QueryTab.jsx";
import { History } from "./History.jsx";

const STORE = "dm-studio-tabs-v1";
let seq = 0;
const uid = () => `t${Date.now().toString(36)}${(seq++).toString(36)}`;

/** A sharded table tab with the Explorer's current shard list. */
function withShards(tab, fresh) {
  const oldLatest = tab.shards?.[tab.shards.length - 1]?.collection;
  const stillThere = fresh.shards.some((s) => s.collection === tab.collection);
  const collection = tab.collection === oldLatest || !stillThere ? fresh.collection : tab.collection;
  return { ...tab, shards: fresh.shards, shardPrefix: `${fresh.name} (${fresh.count})`, collection };
}

function loadTabs() {
  try { return JSON.parse(localStorage.getItem(STORE) ?? "null"); } catch { return null; }
}

export function Studio() {
  const [me, setMe] = useState(null);
  const [tabs, setTabs] = useState([]);
  const [active, setActive] = useState(null);
  const [saved, setSaved] = useState([]);
  const [historyKey, setHistoryKey] = useState(0);
  const [explorer, setExplorer] = useState(true);
  const [mobileExplorer, setMobileExplorer] = useState(false);
  const [schemaHints, setSchemaHints] = useState({});
  const [restored, setRestored] = useState(false);

  useEffect(() => {
    api("/api/me").then(setMe).catch(() => {});
    refreshSaved();
    const s = loadTabs();
    if (s?.tabs?.length) { setTabs(s.tabs); setActive(s.active ?? s.tabs[0].id); }
    setRestored(true);
  }, []);
  useEffect(() => {
    if (!restored) return;
    // per-viewer convenience: reopen the same tabs next time
    try { localStorage.setItem(STORE, JSON.stringify({ tabs: tabs.map(({ settings, ...t }) => ({ ...t, settings })), active })); } catch { /* storage unavailable */ }
  }, [tabs, active, restored]);

  const refreshSaved = () => api("/api/saved").then((r) => setSaved(r.queries)).catch(() => {});

  const update = useCallback((id, patch) => setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t))), []);
  const close = (id) => {
    setTabs((ts) => {
      const i = ts.findIndex((t) => t.id === id);
      const next = ts.filter((t) => t.id !== id);
      if (active === id) setActive(next[Math.max(0, i - 1)]?.id ?? null);
      return next;
    });
  };
  const openQuery = useCallback(({ sql = "", title, ...rest } = {}) => {
    const n = tabs.filter((t) => t.kind === "query").length + 1;
    const tab = { id: uid(), kind: "query", title: title ?? (n === 1 ? "Untitled query" : `Untitled ${n}`), sql, settings: { useQueryCache: true, maximumBytesBilled: "" }, ...rest };
    setTabs((ts) => [...ts, tab]);
    setActive(tab.id);
    setMobileExplorer(false);
  }, [tabs]);
  const openTable = useCallback((t, opts = {}) => {
    const key = t.kind === "sharded" ? `${t.db}/${t.name}*` : `${t.db}/${t.collection}`;
    const shards = t.kind === "sharded" ? t.shards : null;
    if (opts.query) {
      const table = shards ? `\`${t.db}.${shards[0].collection.replace(/\d{8}$/, "*")}\`` : `\`${t.db}.${t.collection}\``;
      const where = shards ? `\nWHERE _TABLE_SUFFIX BETWEEN '${shards[Math.max(0, shards.length - 7)].suffix}' AND '${shards[shards.length - 1].suffix}'` : "";
      openQuery({ sql: `SELECT *\nFROM ${table}${where}\nLIMIT 1000` });
      return;
    }
    const existing = tabs.find((x) => x.kind !== "query" && x.key === key);
    if (existing) {
      if (shards) setTabs((ts) => ts.map((x) => (x.id === existing.id ? withShards(x, t) : x)));
      setActive(existing.id); setMobileExplorer(false); return;
    }
    const tab = { id: uid(), kind: t.kind === "view" ? "view" : "table", key, db: t.db, collection: t.collection, title: t.kind === "sharded" ? `${t.name}*` : t.name, shards, shardPrefix: t.kind === "sharded" ? `${t.name} (${t.count})` : null };
    setTabs((ts) => [...ts, tab]);
    setActive(tab.id);
    setMobileExplorer(false);
  }, [tabs, openQuery]);

  // Open date-sharded tabs keep their own copy of the shard list (and it is saved in localStorage),
  // so bring them up to date whenever the Explorer loads a database: new daily tables appear in the
  // date picker, and a tab that was showing the newest day moves on to the new newest day.
  const syncShards = useCallback((db, tree) => {
    if (!tree || tree.error) return;
    const sharded = new Map();
    for (const x of [...tree.datasets.flatMap((ds) => ds.tables), ...tree.tables]) {
      if (x.kind === "sharded") sharded.set(`${db}/${x.name}*`, x);
    }
    setTabs((ts) => {
      let changed = false;
      const next = ts.map((tab) => {
        const fresh = tab.shards && tab.db === db ? sharded.get(tab.key) : null;
        if (!fresh || (fresh.shards.length === tab.shards.length && fresh.collection === tab.shards[tab.shards.length - 1]?.collection)) return tab;
        changed = true;
        return withShards(tab, fresh);
      });
      return changed ? next : ts;
    });
  }, []);

  // Table names for SQL autocomplete.
  const tables = useMemo(() => {
    const out = {};
    for (const [db, t] of Object.entries(schemaHints)) {
      if (!t || t.error) continue;
      for (const ds of t.datasets) for (const x of ds.tables) out[`${db}.${ds.name}.${x.kind === "sharded" ? x.name + "*" : x.name}`] = [];
      for (const x of t.tables) out[`${db}.${x.name}`] = [];
    }
    return out;
  }, [schemaHints]);

  const current = tabs.find((t) => t.id === active);
  const activeKey = current && current.kind !== "query" ? current.key : null;

  const signOut = async () => { await fetch("/api/login", { method: "DELETE" }); window.location.href = "/login"; };

  return (
    <div className="app">
      <header className="topbar">
        <button className="icon-btn" aria-label="Toggle explorer" onClick={() => { setExplorer((x) => !x); setMobileExplorer((x) => !x); }}>☰</button>
        <div className="brand"><span className="brand-mark">DM</span><span><b>DM Data Studio</b></span></div>
        {me && <span className="chip host" title={`Connected to ${me.host}`}>⛁ {me.host}{me.mongoVersion ? ` · MongoDB ${me.mongoVersion}` : ""}</span>}
        <span className="spacer" />
        {me && <span className="chip">{me.user}</span>}
        {me?.authEnabled && <button className="btn ghost small" onClick={signOut}>Sign out</button>}
      </header>
      <div className={`body ${explorer ? "" : "explorer-hidden"} ${mobileExplorer ? "explorer-open" : ""}`}>
        <Explorer me={me} active={activeKey} onOpenTable={openTable} onOpenQuery={openQuery} saved={saved}
          onDeleteSaved={async (q) => { await api(`/api/saved/${q.id}`, { method: "DELETE" }); refreshSaved(); }}
          onTree={(db, t) => { setSchemaHints((m) => ({ ...m, [db]: t })); syncShards(db, t); }} onClose={() => { setExplorer(false); setMobileExplorer(false); }} />
        <main className="workspace">
          <nav className="tabstrip" role="tablist" aria-label="Open tabs">
            {tabs.map((t) => (
              <div key={t.id} role="tab" aria-selected={t.id === active} className={`tab ${t.id === active ? "active" : ""}`} onClick={() => setActive(t.id)} title={t.title}>
                <span aria-hidden="true">{t.kind === "query" ? "≣" : t.kind === "view" ? "◫" : t.shards ? "▤" : "▦"}</span>
                <span className="label">{t.title}</span>
                <button className="x" aria-label={`Close ${t.title}`} onClick={(e) => { e.stopPropagation(); close(t.id); }}>×</button>
              </div>
            ))}
            <button className="tab-new" onClick={() => openQuery()}>＋ SQL query</button>
          </nav>
          <div className="tab-body">
            {!current && <Welcome me={me} onQuery={openQuery} />}
            {tabs.map((t) => (
              <div key={t.id} style={{ display: t.id === active ? "flex" : "none", flexDirection: "column", flex: 1, minHeight: 0 }}>
                {t.kind === "query"
                  ? <QueryTab tab={t} tables={tables} onUpdate={(p) => update(t.id, p)} onSaved={refreshSaved} onRan={() => setHistoryKey((k) => k + 1)} />
                  : <TableTab tab={t} onUpdate={(p) => update(t.id, p)} onQuery={(sql) => openQuery({ sql })} />}
              </div>
            ))}
          </div>
          <History refreshKey={historyKey} onOpen={(j) => openQuery({ sql: j.query, jobId: j.jobId, title: `Job ${j.jobId.slice(-8)}` })} />
        </main>
      </div>
    </div>
  );
}

function Welcome({ me, onQuery }) {
  const db = me?.defaultDb ?? "dm";
  const examples = [
    ["Events by name", "Event counts and users for the last 7 daily tables", `SELECT event_name, COUNT(*) AS events, COUNT(DISTINCT user_pseudo_id) AS users
FROM \`${db}.analytics_dmart-ready.events_*\`
WHERE _TABLE_SUFFIX >= FORMAT_DATE('%Y%m%d', DATE_SUB(CURRENT_DATE(), INTERVAL 7 DAY))
GROUP BY event_name
ORDER BY events DESC`],
    ["Event parameters", "Read the fixed event_params keys", `SELECT
  event_date,
  event_name,
  user_pseudo_id,
  p.ga_session_id AS session_id,
  p.DM_screen AS screen,
  device.operating_system_version,
  app_info.version
FROM \`${db}.analytics_dmart-ready.events_*\`, UNNEST(event_params) AS p
WHERE platform = 'IOS'
LIMIT 100`],
    ["Top products", "Purchased quantity and revenue per item", `SELECT item.item_name,
  SUM(CAST(item.quantity AS INT64)) AS quantity,
  ROUND(SUM(CAST(item.item_revenue AS FLOAT64)), 2) AS revenue
FROM \`${db}.analytics_dmart-ready.events_*\`, UNNEST(items) AS item
WHERE event_name = 'purchase'
GROUP BY 1
ORDER BY revenue DESC`],
    ["Table schemas", "Columns of every table, from INFORMATION_SCHEMA", `SELECT table_name, column_name, data_type
FROM \`${db}.analytics_dmart-ready.INFORMATION_SCHEMA.COLUMNS\`
ORDER BY table_name DESC, ordinal_position
LIMIT 200`],
  ];
  return (
    <div className="pane">
      <div className="welcome">
        <h1>Welcome to DM Data Studio</h1>
        <p>Browse your MongoDB like BigQuery: open a table in the Explorer to see its Schema, Details and Preview (no query runs), or write SQL — it runs as a job on MongoDB&apos;s aggregation engine, with a dry-run estimate, a 24-hour results cache and execution details.</p>
        <div className="cards">
          {examples.map(([title, desc, sql]) => (
            <div key={title} className="card" role="button" tabIndex={0} onClick={() => onQuery({ sql, title })} onKeyDown={(e) => e.key === "Enter" && onQuery({ sql, title })}>
              <b>{title}</b><span>{desc}</span>
            </div>
          ))}
        </div>
        <p style={{ marginTop: 24 }}><button className="btn primary" onClick={() => onQuery()}>＋ New SQL query</button></p>
      </div>
    </div>
  );
}
