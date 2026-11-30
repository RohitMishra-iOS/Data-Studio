"use client";
import { useState } from "react";

export default function Login() {
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError(null);
    const r = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user, password }) });
    setBusy(false);
    if (r.ok) window.location.href = "/";
    else setError((await r.json().catch(() => ({}))).error ?? "Sign-in failed");
  };
  return (
    <div className="login">
      <form onSubmit={submit}>
        <h1><span className="brand-mark">DM</span> DM Data Studio</h1>
        <p className="note">Sign in to browse and query the DM platform&apos;s MongoDB.</p>
        <input className="field" placeholder="Name" autoComplete="username" value={user} onChange={(e) => setUser(e.target.value)} aria-label="Name" required />
        <input className="field" placeholder="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Password" required />
        {error && <div className="err">{error}</div>}
        <button className="btn primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </div>
  );
}
