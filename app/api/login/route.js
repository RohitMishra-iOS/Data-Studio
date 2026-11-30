import { NextResponse } from "next/server";
import { COOKIE, authEnabled, checkPassword, sessionFor } from "@/lib/auth.js";

export async function POST(req) {
  const { user, password } = await req.json().catch(() => ({}));
  if (!authEnabled()) return NextResponse.json({ user: "local" });
  if (!user || !checkPassword(String(user), String(password ?? ""))) return NextResponse.json({ error: "Wrong name or password" }, { status: 401 });
  const res = NextResponse.json({ user });
  res.cookies.set(COOKIE, await sessionFor(String(user)), { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" && process.env.STUDIO_INSECURE_COOKIE !== "1", path: "/", maxAge: 60 * 60 * 24 * 14 });
  return res;
}
export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(COOKIE);
  return res;
}
