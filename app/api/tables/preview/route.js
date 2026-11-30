import { handler, bad } from "@/lib/http.js";
import { previewRows } from "@/lib/preview.js";
export const dynamic = "force-dynamic";
export const GET = handler(async (req) => {
  const q = req.nextUrl.searchParams;
  if (!q.get("db") || !q.get("collection")) throw bad("db and collection are required");
  return previewRows(q.get("db"), q.get("collection"), {
    pageToken: q.get("pageToken"),
    maxResults: Number(q.get("maxResults") ?? 50),
    selectedFields: (q.get("selectedFields") ?? "").split(",").filter(Boolean),
  });
});
