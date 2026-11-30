import { handler } from "@/lib/http.js";
import { databaseTree } from "@/lib/catalog.js";
export const dynamic = "force-dynamic";
export const GET = handler(async (_req, { params }) => databaseTree(params.db));
