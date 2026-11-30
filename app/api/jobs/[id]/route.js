import { handler } from "@/lib/http.js";
import { getJob } from "@/lib/jobs.js";
export const dynamic = "force-dynamic";
export const GET = handler(async (_req, { params }) => {
  const job = await getJob(params.id);
  if (!job) throw Object.assign(new Error("Not found: job " + params.id), { status: 404 });
  return job;
});
