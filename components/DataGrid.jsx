"use client";
import { useState } from "react";

// One value, formatted by type. Nested records and arrays show as compact JSON that expands.
export function Cell({ v, type }) {
  const [open, setOpen] = useState(false);
  if (v === null || v === undefined) return <span className="cell null">null</span>;
  if (typeof v === "number") return <span className="cell numv">{type === "FLOAT" && Number.isInteger(v) ? v.toFixed(1) : String(v)}</span>;
  if (typeof v === "boolean") return <span className="cell bool">{String(v)}</span>;
  if (typeof v === "object") {
    const text = JSON.stringify(v);
    if (text.length <= 120 || open) {
      return (
        <span className="cell json">
          {open ? JSON.stringify(v, null, 2) : text}
          {open && <> <button className="more" onClick={() => setOpen(false)}>less</button></>}
        </span>
      );
    }
    return (
      <span className="cell json">
        {text.slice(0, 110)}… <button className="more" onClick={() => setOpen(true)}>{Array.isArray(v) ? `${v.length} items` : "more"}</button>
      </span>
    );
  }
  const s = String(v);
  if (type === "TIMESTAMP" && /^\d{4}-\d{2}-\d{2}T/.test(s)) return <span className="cell str">{s.replace("T", " ").replace(/\.000Z$|Z$/, "")} UTC</span>;
  if (s.length > 300 && !open) return <span className="cell str">{s.slice(0, 280)}… <button className="more" onClick={() => setOpen(true)}>more</button></span>;
  return <span className="cell str">{s}</span>;
}

export function DataGrid({ columns, rows, startIndex = 0, schema, fill = false }) {
  const types = Object.fromEntries((schema ?? []).map((c) => [c.name, c.type]));
  if (!columns.length) return <p className="note">No columns.</p>;
  return (
    <div className={`grid-wrap ${fill ? "fill" : ""}`} tabIndex={0} aria-label="Results grid">
      <table className="data">
        <thead>
          <tr>
            <th className="rownum">Row</th>
            {columns.map((c) => <th key={c}>{c}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={startIndex + i}>
              <td className="rownum">{startIndex + i + 1}</td>
              {columns.map((c) => <td key={c} className={typeof r[c] === "number" ? "num" : ""}><Cell v={r[c]} type={types[c]} /></td>)}
            </tr>
          ))}
          {!rows.length && <tr><td className="rownum" /><td colSpan={columns.length} className="cell null">There is no data to display.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

/** Columns for rows that have no fixed column list (Preview): keys in first-seen order, _id first. */
export function columnsOf(rows) {
  const seen = new Set();
  const out = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); out.push(k); }
  return out.sort((a, b) => (a === "_id" ? -1 : b === "_id" ? 1 : 0));
}
