import { handler } from "@/lib/http.js";
import { getResults } from "@/lib/jobs.js";
export const dynamic = "force-dynamic";
export const GET = handler(async (req, { params }) => {
  const q = req.nextUrl.searchParams;
  const r = await getResults(params.id, { startIndex: Number(q.get("startIndex") ?? 0), maxResults: Number(q.get("maxResults") ?? 50) });
  if (!r) throw Object.assign(new Error("Not found: job " + params.id), { status: 404 });
  return r;
});
