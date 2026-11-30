import { handler, currentUser } from "@/lib/http.js";
import { deleteSaved } from "@/lib/jobs.js";
export const DELETE = handler(async (_req, { params }) => { await deleteSaved(await currentUser(), params.id); return { ok: true }; });
