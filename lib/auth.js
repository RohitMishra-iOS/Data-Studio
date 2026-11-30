// Sign-in: STUDIO_USERS="rohit:secret,alice:other" (each person gets their own query history), or
// STUDIO_PASSWORD (one shared password; people type their name). Neither set: no sign-in (local use).
// The session cookie is "<name>.<HMAC>", signed with STUDIO_SECRET.
const enc = new TextEncoder();
export const COOKIE = "dm_studio_session";

export function users() {
  const list = (process.env.STUDIO_USERS ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
    const i = s.indexOf(":");
    return [s.slice(0, i), s.slice(i + 1)];
  });
  return new Map(list);
}
export const authEnabled = () => users().size > 0 || !!process.env.STUDIO_PASSWORD;

function secret() {
  return process.env.STUDIO_SECRET || `dm-studio:${process.env.STUDIO_USERS ?? ""}:${process.env.STUDIO_PASSWORD ?? ""}`;
}
async function hmac(text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const b64 = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/"))));

export async function sessionFor(name) {
  const n = b64(name);
  return `${n}.${await hmac(n)}`;
}
export async function userFromCookie(value) {
  if (!authEnabled()) return "local";
  if (!value) return null;
  const [n, sig] = value.split(".");
  if (!n || !sig || (await hmac(n)) !== sig) return null;
  try { return unb64(n); } catch { return null; }
}
export function checkPassword(name, password) {
  const list = users();
  if (list.size) return list.get(name) === password;
  return !!process.env.STUDIO_PASSWORD && password === process.env.STUDIO_PASSWORD && name.trim().length > 0;
}
