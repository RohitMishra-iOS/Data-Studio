import { handler } from "@/lib/http.js";
import { cancelJob } from "@/lib/jobs.js";
export const POST = handler(async (_req, { params }) => cancelJob(params.id));
