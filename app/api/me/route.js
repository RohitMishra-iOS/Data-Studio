import { handler, currentUser } from "@/lib/http.js";
import { authEnabled } from "@/lib/auth.js";
import { config } from "@/lib/config.js";
import { mongo } from "@/lib/mongo.js";

export const GET = handler(async () => {
  let info = {};
  let connectionError = null;
  try { info = await (await mongo()).db("admin").command({ buildInfo: 1 }); } catch (err) { connectionError = err.message; }
  return { user: await currentUser(), authEnabled: authEnabled(), defaultDb: config.defaultDb, studioDb: config.studioDb, mongoVersion: info.version ?? null, host: config.mongoUri.replace(/\/\/[^@]*@/, "//***@").replace(/^mongodb(\+srv)?:\/\//, "").split("/")[0].split("?")[0], maxBytesBilled: config.maxBytesBilled, connectionError };
});
