import { handler, bad, currentUser } from "@/lib/http.js";
import { listSaved, saveQuery } from "@/lib/jobs.js";
export const dynamic = "force-dynamic";
export const GET = handler(async () => ({ queries: await listSaved(await currentUser()) }));
export const POST = handler(async (req) => {
  const b = await req.json();
  if (!b.name?.trim() || !b.sql?.trim()) throw bad("A saved query needs a name and SQL");
  return saveQuery(await currentUser(), b);
});
