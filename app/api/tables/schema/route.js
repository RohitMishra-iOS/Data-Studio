import { handler, bad } from "@/lib/http.js";
import { inferSchema } from "@/lib/schema.js";
export const dynamic = "force-dynamic";
export const GET = handler(async (req) => {
  const q = req.nextUrl.searchParams;
  if (!q.get("db") || !q.get("collection")) throw bad("db and collection are required");
  return inferSchema(q.get("db"), q.get("collection"), { refresh: q.get("refresh") === "1" });
});
