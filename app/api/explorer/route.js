import { handler } from "@/lib/http.js";
import { listDatabases } from "@/lib/catalog.js";
import { config } from "@/lib/config.js";
export const dynamic = "force-dynamic";
export const GET = handler(async () => ({ databases: await listDatabases(), defaultDb: config.defaultDb }));
