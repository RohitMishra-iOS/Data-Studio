"use client";
import { useEffect, useState } from "react";
import { api, bytes, duration, when } from "./util.js";

// Personal history (your jobs) and Project history (everyone's), as in BigQuery's bottom panel.
export function History({ refreshKey, onOpen }) {
  const [scope, setScope] = useState("personal");
  const [open, setOpen] = useState(false);
  const [jobs, setJobs] = useState(null);
  useEffect(() => {
    if (!open) return;
    api(`/api/jobs?scope=${scope}`).then((r) => setJobs(r.jobs), () => setJobs([]));
  }, [scope, open, refreshKey]);
  return (
    <section className={`history ${open ? "" : "closed"}`} aria-label="Query history">
      <div className="history-head">
        {["personal", "project"].map((s) => (
          <button key={s} className={`subtab ${open && scope === s ? "active" : ""}`} onClick={() => { setScope(s); setOpen(true); }}>{s === "personal" ? "Personal history" : "Project history"}</button>
        ))}
        <span className="spacer" />
        <button className="icon-btn" aria-label={open ? "Hide history" : "Show history"} onClick={() => setOpen((o) => !o)}>{open ? "▾" : "▴"}</button>
      </div>
      {open && (
        <div className="history-list">
          {!jobs && <div className="tree-empty">Loading…</div>}
          {jobs?.length === 0 && <div className="tree-empty" style={{ paddingLeft: 16 }}>No queries yet.</div>}
          {jobs?.map((j) => (
            <div key={j.jobId} className="hrow" onClick={() => onOpen(j)} title={j.query}>
              <span className={j.error ? "err-ico" : j.state === "DONE" ? "ok-ico" : ""}>{j.error ? "✕" : j.state === "DONE" ? "✓" : "…"}</span>
              <span className="t hide-sm">{when(j.createdAt)}</span>
              <span className="q">{j.query.replace(/\s+/g, " ")}</span>
              <span className="t">{j.error ? "Failed" : j.statistics?.cacheHit ? "cached" : bytes(j.statistics?.totalBytesProcessed)}</span>
              <span className="t hide-sm">{duration(j.statistics?.elapsedMs)}</span>
              <span className="t hide-sm">{scope === "project" ? j.user : ""}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
