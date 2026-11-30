"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { sql as sqlLang, StandardSQL } from "@codemirror/lang-sql";
import { keymap, EditorView } from "@codemirror/view";
import { Prec } from "@codemirror/state";
import { api, bytes, int, duration, when } from "./util.js";
import { DataGrid } from "./DataGrid.jsx";

const PAGE_SIZES = [50, 100, 200, 500];

export function QueryTab({ tab, onUpdate, onSaved, tables, onRan }) {
  const [validation, setValidation] = useState(null);
  const [job, setJob] = useState(null);
  const [page, setPage] = useState({ start: 0, size: 50 });
  const [result, setResult] = useState(null);
  const [view, setView] = useState("results");
  const [execution, setExecution] = useState(null);
  const [menu, setMenu] = useState(null); // "settings" | "save"
  const [saveName, setSaveName] = useState(tab.savedName ?? "");
  const [now, setNow] = useState(Date.now());
  const editorRef = useRef(null);
  const runStart = useRef(0); // browser clock: server and browser clocks can differ
  const sql = tab.sql;
  const settings = tab.settings ?? { useQueryCache: true, maximumBytesBilled: "" };

  // Query validator: dry run while typing (free; BigQuery's "This query will process …").
  // Only the answer for the latest text is shown; older answers that arrive late are dropped.
  const validationSeq = useRef(0);
  useEffect(() => {
    if (!sql.trim()) { setValidation(null); return; }
    const seq = ++validationSeq.current;
    setValidation((v) => (v ? { ...v, pending: true } : { pending: true }));
    const t = setTimeout(() => {
      api("/api/queries/dryrun", { method: "POST", body: { sql } }).then(
        (r) => { if (seq === validationSeq.current) setValidation(r); },
        (e) => { if (seq === validationSeq.current) setValidation({ valid: false, error: e.message }); },
      );
    }, 400);
    return () => clearTimeout(t);
  }, [sql]);

  // Re-attach to the tab's last job (switching tabs, opening from history).
  useEffect(() => {
    if (tab.jobId && (!job || job.jobId !== tab.jobId)) api(`/api/jobs/${tab.jobId}`).then(setJob).catch(() => {});
  }, [tab.jobId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll a running job until DONE (BigQuery's console polls jobs.get the same way).
  useEffect(() => {
    if (!job || job.state === "DONE") return;
    const t = setInterval(async () => {
      setNow(Date.now());
      const j = await api(`/api/jobs/${job.jobId}`).catch(() => null);
      if (j && j.state === "DONE") { setJob(j); onRan?.(); }
    }, 400);
    return () => clearInterval(t);
  }, [job?.jobId, job?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setResult(null);
    setExecution(null);
    if (job?.state !== "DONE" || job.error) return;
    api(`/api/jobs/${job.jobId}/results?startIndex=${page.start}&maxResults=${page.size}`).then(setResult, (e) => setResult({ error: e.message }));
  }, [job?.jobId, job?.state, page.start, page.size]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if ((view === "execution" || view === "graph") && job?.state === "DONE" && !job.error && !execution) {
      api(`/api/jobs/${job.jobId}/execution`).then(setExecution, (e) => setExecution({ error: e.message }));
    }
  }, [view, job?.jobId, job?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = useCallback(async () => {
    const view = editorRef.current;
    const sel = view?.state.selection.main;
    const text = sel && !sel.empty ? view.state.sliceDoc(sel.from, sel.to) : sql; // run the selection, if any
    if (!text.trim()) return;
    setMenu(null);
    runStart.current = Date.now();
    setNow(Date.now());
    setPage((p) => ({ ...p, start: 0 }));
    setView("results");
    try {
      const j = await api("/api/jobs", { method: "POST", body: { sql: text, useQueryCache: settings.useQueryCache, maximumBytesBilled: settings.maximumBytesBilled ? Math.round(Number(settings.maximumBytesBilled) * 1024 * 1024) : 0 } });
      setJob(j);
      onUpdate({ jobId: j.jobId });
    } catch (e) {
      setJob({ jobId: null, state: "DONE", error: { message: e.message } });
    }
  }, [sql, settings.useQueryCache, settings.maximumBytesBilled, onUpdate]);

  const cancel = async () => { if (job?.jobId) setJob(await api(`/api/jobs/${job.jobId}/cancel`, { method: "POST" })); };

  const save = async () => {
    if (!saveName.trim()) return;
    const saved = await api("/api/saved", { method: "POST", body: { id: tab.savedId, name: saveName.trim(), sql, shared: !!tab.savedShared } });
    onUpdate({ savedId: saved.id, savedName: saved.name, title: saved.name });
    setMenu(null);
    onSaved?.();
  };

  const extensions = useMemo(() => [
    sqlLang({ dialect: StandardSQL, upperCaseKeywords: true, schema: tables }),
    Prec.highest(keymap.of([{ key: "Mod-Enter", run: () => { run(); return true; } }])),
    EditorView.lineWrapping,
  ], [run, tables]);

  const wrapRef = useRef(null);
  const drag = (e) => {
    const box = wrapRef.current.getBoundingClientRect();
    const move = (ev) => {
      const pct = Math.min(80, Math.max(15, ((ev.clientY - box.top) / box.height) * 100));
      wrapRef.current.style.setProperty("--editor-h", `${pct}%`);
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    e.preventDefault();
  };

  const runningMs = job && job.state !== "DONE" ? Math.max(0, now - (runStart.current || now)) : 0;

  return (
    <div className="query" ref={wrapRef}>
      <div className="qbar" style={{ position: "relative" }}>
        {job && job.state !== "DONE"
          ? <button className="btn primary" onClick={cancel}>■ Cancel</button>
          : <button className="btn primary" onClick={run} disabled={!sql.trim()} title="Run (Ctrl/⌘ + Enter). With text selected, runs just the selection.">▶ Run</button>}
        <button className="btn" onClick={() => setMenu(menu === "save" ? null : "save")}>{tab.savedId ? "Save" : "Save query"}</button>
        <button className="btn ghost" onClick={() => setMenu(menu === "settings" ? null : "settings")} aria-expanded={menu === "settings"}>⚙ More</button>
        {menu === "settings" && (
          <div className="menu" style={{ top: 44, left: 180 }}>
            <b>Query settings</b>
            <label><input type="checkbox" checked={settings.useQueryCache} onChange={(e) => onUpdate({ settings: { ...settings, useQueryCache: e.target.checked } })} /> Use cached results</label>
            <label>Maximum bytes billed (MB) <input className="field" style={{ width: 110 }} inputMode="decimal" placeholder="no limit" value={settings.maximumBytesBilled} onChange={(e) => onUpdate({ settings: { ...settings, maximumBytesBilled: e.target.value.replace(/[^0-9.]/g, "") } })} /></label>
            <p className="note" style={{ margin: "8px 0 0" }}>The query fails before it runs if it would bill more than this.</p>
          </div>
        )}
        {menu === "save" && (
          <div className="menu" style={{ top: 44, left: 80 }}>
            <b>{tab.savedId ? "Update saved query" : "Save query"}</b>
            <label>Name <input className="field" autoFocus value={saveName} onChange={(e) => setSaveName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} /></label>
            <label><input type="checkbox" checked={!!tab.savedShared} onChange={(e) => onUpdate({ savedShared: e.target.checked })} /> Share with everyone who uses Studio</label>
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}><button className="btn primary small" onClick={save}>Save</button><button className="btn small" onClick={() => setMenu(null)}>Cancel</button></div>
          </div>
        )}
        <Validator v={validation} />
      </div>
      <div className="editor">
        <CodeMirror value={sql} height="100%" extensions={extensions} onChange={(v) => onUpdate({ sql: v })} onCreateEditor={(view) => { editorRef.current = view; }}
          basicSetup={{ highlightActiveLine: true, foldGutter: false, autocompletion: true }} theme={typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"} aria-label="SQL query" />
      </div>
      <div className="splitter" onPointerDown={drag} role="separator" aria-label="Resize editor" />
      <div className="results">
        {!job && <div className="running" style={{ color: "var(--text-3)" }}>Run a query to see its results here. Ctrl/⌘ + Enter runs it.</div>}
        {job && job.state !== "DONE" && <div className="running"><div className="spin" /> Query running… {duration(runningMs)}</div>}
        {job && job.state === "DONE" && (
          <>
            <div className="subtabs" role="tablist">
              {[["results", "Results"], ["json", "JSON"], ["job", "Job information"], ["execution", "Execution details"], ["graph", "Execution graph"]].map(([k, label]) => (
                <button key={k} className={`subtab ${view === k ? "active" : ""}`} onClick={() => setView(k)} role="tab" aria-selected={view === k}>{label}</button>
              ))}
              <span className="spacer" />
              {job.statistics?.cacheHit && <span className="note" style={{ margin: "auto 0" }}>⚡ Results from cache</span>}
            </div>
            <div className={`pane ${view === "results" && !job.error ? "fill" : ""}`}>
              {job.error && view !== "job" ? <div className="banner error">{job.error.message}</div> : (
                <>
                  {view === "results" && <ResultsView job={job} result={result} page={page} setPage={setPage} />}
                  {view === "json" && (result?.rows ? <pre className="json-view">{JSON.stringify(result.rows, null, 2)}</pre> : <Spinner />)}
                  {view === "job" && <JobInfo job={job} />}
                  {view === "execution" && <ExecutionDetails job={job} ex={execution} />}
                  {view === "graph" && <ExecutionGraph ex={execution} />}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Validator({ v }) {
  if (!v) return <div className="validator" />;
  if (v.pending && v.valid === undefined) return <div className="validator pending" role="status"><span className="dot">○</span><span>Validating…</span></div>;
  if (!v.valid) return <div className="validator bad" role="status"><span className="dot">●</span><span>{v.error}</span></div>;
  return (
    <div className="validator ok" role="status" title={`Billed: ${bytes(v.totalBytesBilled)} (10 MB minimum per table)${v.tables?.length ? ` · ${v.tables.length} table(s)` : ""}`}>
      <span className="dot">✓</span><span>This query will process {bytes(v.totalBytesProcessed)} when run.</span>
    </div>
  );
}

const Spinner = () => <div className="running"><div className="spin" /> Loading…</div>;

function ResultsView({ job, result, page, setPage }) {
  if (!result) return <Spinner />;
  if (result.error) return <div className="banner error">{result.error}</div>;
  if (result.expired) return <div className="banner warn">These results have expired (temporary results are kept for 24 hours). Run the query again.</div>;
  const total = result.totalRows ?? 0;
  return (
    <>
      {job.statistics?.truncated && <div className="banner warn">The result had more rows than Studio keeps ({int(total)}); the rest were dropped. Add a LIMIT or aggregate further.</div>}
      <DataGrid columns={job.results.columns} rows={result.rows} startIndex={page.start} schema={job.results.schema} fill />
      <div className="pager">
        <a className="btn small" href={`/api/jobs/${job.jobId}/download?format=csv`}>Save as CSV</a>
        <a className="btn small" href={`/api/jobs/${job.jobId}/download?format=json`}>Save as JSON</a>
        <span className="spacer" />
        <label>Results per page <select className="field" value={page.size} onChange={(e) => setPage({ start: 0, size: Number(e.target.value) })}>{PAGE_SIZES.map((n) => <option key={n}>{n}</option>)}</select></label>
        <span>{total ? `${int(page.start + 1)} – ${int(Math.min(total, page.start + page.size))}` : "0"} of {int(total)}</span>
        <button className="icon-btn" aria-label="First page" disabled={page.start === 0} onClick={() => setPage({ ...page, start: 0 })}>«</button>
        <button className="icon-btn" aria-label="Previous page" disabled={page.start === 0} onClick={() => setPage({ ...page, start: Math.max(0, page.start - page.size) })}>‹</button>
        <button className="icon-btn" aria-label="Next page" disabled={page.start + page.size >= total} onClick={() => setPage({ ...page, start: page.start + page.size })}>›</button>
      </div>
    </>
  );
}

function JobInfo({ job }) {
  const s = job.statistics ?? {};
  return (
    <>
      <div className="kv">
        <div>Job ID</div><div className="mono">{job.jobId ?? "—"}</div>
        <div>User</div><div>{job.user}</div>
        <div>Creation time</div><div>{when(job.createdAt)}</div>
        <div>Start time</div><div>{when(job.startedAt)}</div>
        <div>End time</div><div>{when(job.endedAt)}</div>
        <div>Duration</div><div>{duration(s.elapsedMs)}</div>
        <div>Bytes processed</div><div>{bytes(s.totalBytesProcessed)}{s.cacheHit ? " (results cache)" : ""}</div>
        <div>Bytes billed</div><div>{bytes(s.totalBytesBilled)}</div>
        <div>Rows</div><div>{int(s.totalRows)}</div>
        <div>Use cached results</div><div>{job.configuration?.useQueryCache ? "Yes" : "No"}{s.cacheHit && job.cacheOf ? <> — reused job <span className="mono">{job.cacheOf}</span></> : ""}</div>
        <div>Maximum bytes billed</div><div>{job.configuration?.maximumBytesBilled ? bytes(job.configuration.maximumBytesBilled) : "No limit"}</div>
        <div>Tables read</div><div className="mono">{job.sources?.length ? job.sources.join("\n") : "—"}</div>
        <div>Destination table</div><div className="mono">{job.results ? `${job.results.db}.${job.results.collection}` : "—"}{job.expiresAt ? <span style={{ color: "var(--text-3)", fontFamily: "var(--sans)" }}> (temporary, expires {when(job.expiresAt)})</span> : ""}</div>
        <div>Status</div><div>{job.error ? <span className="err-ico">✕ {job.error.message}</span> : <span className="ok-ico">✓ Complete</span>}</div>
      </div>
      {s.tables?.length > 0 && (
        <>
          <h3 className="section">Bytes by table</h3>
          <div className="grid-wrap" style={{ maxWidth: 860 }}>
            <table className="data"><thead><tr><th>Table</th><th>Rows</th><th>Bytes processed</th></tr></thead>
              <tbody>{s.tables.map((t) => <tr key={t.collection}><td className="mono">{t.collection}</td><td className="num">{int(t.rows)}</td><td className="num">{bytes(t.bytes)}</td></tr>)}</tbody>
            </table>
          </div>
        </>
      )}
      {job.pipeline && (<><h3 className="section">MongoDB aggregation pipeline</h3><pre className="json-view">{job.pipeline}</pre></>)}
    </>
  );
}

function ExecutionDetails({ job, ex }) {
  if (!ex) return <Spinner />;
  if (ex.error) return <div className="banner error">{ex.error}</div>;
  if (ex.unavailable) return <div className="banner">Execution details aren't available for this job (results from cache, INFORMATION_SCHEMA or a query without FROM).</div>;
  return (
    <>
      <p className="note">Measured by re-running the pipeline with MongoDB&apos;s explain (&quot;executionStats&quot;). Query time {duration(job.statistics?.elapsedMs)} · engine time {duration(ex.totalMs)}</p>
      <div className="grid-wrap">
        <table className="data">
          <thead><tr><th>#</th><th>Step</th><th>Detail</th><th>Records read</th><th>Records written</th><th>Time</th></tr></thead>
          <tbody>
            {ex.stages.map((s, i) => (
              <tr key={i}>
                <td className="rownum">S{String(i).padStart(2, "0")}</td>
                <td><span className="kind">{s.kind}</span></td>
                <td className="mono">{s.label}{s.keysExamined != null && s.keysExamined > 0 ? ` · ${int(s.keysExamined)} index keys` : ""}</td>
                <td className="num">{int(s.recordsRead)}</td>
                <td className="num">{int(s.recordsWritten)}</td>
                <td className="num">{s.ms != null ? `${s.ms} ms` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details style={{ marginTop: 14 }}><summary>Raw explain output</summary><pre className="json-view">{ex.raw}</pre></details>
    </>
  );
}

function ExecutionGraph({ ex }) {
  if (!ex) return <Spinner />;
  if (ex.error || ex.unavailable) return <div className="banner">{ex.error ?? "No execution graph for this job."}</div>;
  return (
    <div className="stage-graph">
      {ex.stages.map((s, i) => (
        <div key={i}>
          {i > 0 && <div className="stage-arrow"><span>{s.recordsRead != null ? `${int(s.recordsRead)} rows` : ""}</span></div>}
          <div className="stage">
            <b>S{String(i).padStart(2, "0")}: {s.kind}</b>
            <div className="meta mono">{s.label}</div>
            <div className="meta">{s.recordsWritten != null ? `${int(s.recordsWritten)} rows out` : ""}{s.ms != null ? ` · ${s.ms} ms` : ""}</div>
          </div>
        </div>
      ))}
    </div>
  );
}
