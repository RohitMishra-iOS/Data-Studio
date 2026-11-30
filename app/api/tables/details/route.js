import { handler, bad } from "@/lib/http.js";
import { tableDetails } from "@/lib/catalog.js";
export const dynamic = "force-dynamic";
export const GET = handler(async (req) => {
  const q = req.nextUrl.searchParams;
  if (!q.get("db") || !q.get("collection")) throw bad("db and collection are required");
  return tableDetails(q.get("db"), q.get("collection"));
});
