import { handler, bad, currentUser } from "@/lib/http.js";
import { insertJob, history } from "@/lib/jobs.js";
export const dynamic = "force-dynamic";
export const POST = handler(async (req) => {
  const body = await req.json();
  if (!body.sql?.trim()) throw bad("Empty query");
  return insertJob({ sql: body.sql, user: await currentUser(), useQueryCache: body.useQueryCache !== false, maximumBytesBilled: Number(body.maximumBytesBilled) || 0 });
});
export const GET = handler(async (req) => {
  const scope = req.nextUrl.searchParams.get("scope") === "project" ? "project" : "personal";
  return { jobs: await history({ user: await currentUser(), scope, limit: 100 }) };
});
