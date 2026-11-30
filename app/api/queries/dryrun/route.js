import { handler, bad } from "@/lib/http.js";
import { dryRun } from "@/lib/jobs.js";
export const POST = handler(async (req) => {
  const { sql } = await req.json();
  if (!sql?.trim()) throw bad("Empty query");
  return dryRun(sql);
});
