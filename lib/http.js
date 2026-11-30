import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE, userFromCookie } from "./auth.js";
import { SqlError } from "./sql/parser.js";

export async function currentUser() {
  return (await userFromCookie((await cookies()).get(COOKIE)?.value)) ?? "anonymous";
}

/** Wraps a route handler: JSON out, errors as { error } with a sensible status. */
export function handler(fn) {
  return async (req, ctx) => {
    try {
      const out = await fn(req, { ...ctx, params: ctx?.params ? await ctx.params : {} });
      return out instanceof Response ? out : NextResponse.json(out);
    } catch (err) {
      const status = err instanceof SqlError || err.status === 400 ? 400 : err.status ?? (/not found/i.test(err.message) ? 404 : 500);
      if (status === 500) console.error("[studio]", err);
      return NextResponse.json({ error: err.message }, { status });
    }
  };
}
export const bad = (message) => Object.assign(new Error(message), { status: 400 });
