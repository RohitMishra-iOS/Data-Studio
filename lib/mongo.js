import dns from "node:dns";
import { MongoClient } from "mongodb";
import { config } from "./config.js";

// Turns low-level connection errors into a message that says what to check.
function explain(err) {
  const m = err?.message ?? String(err);
  const atlas = config.mongoUri.startsWith("mongodb+srv://") || /mongodb\.net/.test(config.mongoUri);
  let hint = "";
  if (/querySrv|EBADRESP|ESERVFAIL|ENOTFOUND/i.test(m) && atlas) {
    hint = " — the DNS lookup for the Atlas cluster failed even through public DNS. Use Atlas's standard connection string (mongodb://host1,host2,host3/?tls=true&authSource=admin) or another network.";
  } else if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|Server selection timed out|tlsv1 alert|SSL/i.test(m)) {
    hint = atlas
      ? " — the connection to MongoDB Atlas was cut. Run `npm run check` to see which step fails. Usual causes: this computer's IP isn't in Atlas → Network Access, or a VPN, firewall or ISP blocks port 27017 or resets the TLS handshake."
      : " — check that MongoDB is running and reachable at MONGODB_URI.";
  } else if (/Authentication failed|bad auth/i.test(m)) {
    hint = " — wrong user name or password in MONGODB_URI (special characters such as @ must be URL-encoded, e.g. %40).";
  }
  return Object.assign(new Error(`Can't connect to MongoDB: ${m}${hint}`), { status: 503 });
}

// TLS handshake variants. Node 24+ / OpenSSL 3.5 open every TLS connection with a large
// post-quantum key share (X25519MLKEM768); some routers, firewalls and ISPs reset handshakes that
// big. "classic" offers only the usual groups (small handshake); "tls12" uses TLS 1.2. Both are
// still fully encrypted and verified.
export const TLS_MODES = {
  default: {},
  classic: { ecdhCurve: "X25519:prime256v1:secp384r1" },
  tls12: { secureProtocol: "TLSv1_2_method" },
};
const RESET = /ECONNRESET|socket hang up|EPIPE|handshake|Client network socket disconnected|ETIMEDOUT|Server selection timed out/i;

async function connect(mode) {
  const client = new MongoClient(config.mongoUri, { appName: "dm-data-studio", maxPoolSize: 20, serverSelectionTimeoutMS: 15_000, ...TLS_MODES[mode] });
  await client.connect();
  return client;
}

// MONGODB_TLS_COMPAT: auto (default: try default, then classic, then tls12) | off | classic | tls12
// mongodb+srv:// needs a DNS SRV lookup; some networks' DNS (many mobile networks) can't answer it.
// Then use public DNS for this process (MONGODB_DNS_SERVERS to choose, "system" to never switch).
async function ensureSrvDns() {
  if (!config.mongoUri.startsWith("mongodb+srv://")) return;
  const host = config.mongoUri.replace(/^mongodb\+srv:\/\//, "").replace(/^[^@]*@/, "").split(/[/?]/)[0];
  const wanted = (process.env.MONGODB_DNS_SERVERS ?? "").trim();
  if (wanted && wanted !== "system") { dns.setServers(wanted.split(",").map((x) => x.trim())); return; }
  if (wanted === "system") return;
  try { await dns.promises.resolveSrv(`_mongodb._tcp.${host}`); } catch {
    dns.setServers(["1.1.1.1", "8.8.8.8"]);
    console.log("[studio] this network's DNS can't look up MongoDB's SRV record; using public DNS (1.1.1.1, 8.8.8.8)");
  }
}

async function connectWithFallback() {
  await ensureSrvDns();
  const setting = (process.env.MONGODB_TLS_COMPAT ?? "auto").toLowerCase();
  const modes = setting === "off" || setting === "default" ? ["default"] : TLS_MODES[setting] ? [setting] : ["default", "classic", "tls12"];
  let first;
  for (const mode of modes) {
    try {
      const client = await connect(mode);
      if (mode !== "default") console.log(`[studio] connected to MongoDB using the "${mode}" TLS handshake (set MONGODB_TLS_COMPAT=${mode} to use it straight away)`);
      return client;
    } catch (err) {
      first ??= err;
      if (!RESET.test(err.message)) throw err; // a password or permission problem: no point retrying
    }
  }
  throw first;
}

// One client per server process (kept on globalThis so Next.js dev reloads don't open more).
export async function mongo() {
  const g = globalThis;
  if (!g.__dmStudioMongo) {
    g.__dmStudioMongo = connectWithFallback().catch((err) => {
      g.__dmStudioMongo = null; // try again on the next request
      throw explain(err);
    });
  }
  return g.__dmStudioMongo;
}

export async function studioDb() {
  return (await mongo()).db(config.studioDb);
}
