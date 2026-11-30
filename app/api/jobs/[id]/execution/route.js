import { handler } from "@/lib/http.js";
import { executionDetails } from "@/lib/jobs.js";
export const dynamic = "force-dynamic";
export const GET = handler(async (_req, { params }) => (await executionDetails(params.id)) ?? { stages: [], unavailable: true });
