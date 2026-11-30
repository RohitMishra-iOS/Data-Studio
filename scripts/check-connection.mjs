// Diagnoses "can't connect to MongoDB" step by step: Node version → DNS (SRV) → TCP to each host on
// port 27017 → TLS handshake → MongoDB ping and permissions. Reads MONGODB_URI from .env.local.
//   npm run check
import fs from "node:fs";
import dns from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { MongoClient } from "mongodb";

for (const file of [".env.local", ".env"]) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
const uri = process.env.MONGODB_URI;
const ok = (s) => console.log(`  ✓ ${s}`);
const bad = (s) => console.log(`  ✗ ${s}`);
const step = (s) => console.log(`\n${s}`);
if (!uri) { bad("MONGODB_URI is not set (in .env.local)"); process.exit(1); }
console.log(`MongoDB: ${uri.replace(/\/\/([^:]+):[^@]*@/, "//$1:****@")}`);

step("1. Node.js");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 18 || (major === 18 && minor < 18)) bad(`Node ${process.versions.node} is too old — install Node 20 or 22 LTS`);
else ok(`Node ${process.versions.node}, OpenSSL ${process.versions.openssl}`);

const srv = uri.startsWith("mongodb+srv://");
const hostPart = uri.replace(/^mongodb(\+srv)?:\/\//, "").replace(/^[^@]*@/, "").split(/[/?]/)[0];
let hosts = hostPart.split(",").map((h) => { const [host, port] = h.split(":"); return { host, port: Number(port ?? 27017) }; });

step("2. DNS");
if (srv) {
  let records;
  try {
    records = await dns.resolveSrv(`_mongodb._tcp.${hostPart}`);
    ok(`SRV record lists ${records.length} server(s): ${records.map((r) => r.name).join(", ")}`);
  } catch (e) {
    bad(`This network's DNS can't look up _mongodb._tcp.${hostPart}: ${e.code ?? e.message}`);
    try {
      const pub = new dns.Resolver();
      pub.setServers(["1.1.1.1", "8.8.8.8"]);
      records = await pub.resolveSrv(`_mongodb._tcp.${hostPart}`);
      (await import("node:dns")).default.setServers(["1.1.1.1", "8.8.8.8"]); // the driver uses these too
      ok(`Public DNS (1.1.1.1, 8.8.8.8) answers: ${records.map((r) => r.name).join(", ")}`);
      console.log("    → Studio switches to public DNS automatically when this happens.");
    } catch (e2) {
      bad(`Public DNS failed too: ${e2.code ?? e2.message}`);
      console.log("    → Use Atlas's standard connection string (mongodb://host1:27017,host2:27017,host3:27017/?tls=true&authSource=admin) or another network.");
      process.exit(1);
    }
  }
  hosts = records.map((r) => ({ host: r.name, port: r.port }));
}

step("3. TCP port 27017 (firewalls)");
const tcp = (h) => new Promise((resolve) => {
  const s = net.connect({ host: h.host, port: h.port, timeout: 8000 });
  s.once("connect", () => { s.destroy(); resolve(null); });
  s.once("timeout", () => { s.destroy(); resolve("timed out"); });
  s.once("error", (e) => resolve(e.code ?? e.message));
});
let tcpFailed = 0;
for (const h of hosts) {
  const err = await tcp(h);
  if (err) { tcpFailed++; bad(`${h.host}:${h.port} — ${err}`); } else ok(`${h.host}:${h.port} reachable`);
}
if (tcpFailed === hosts.length) {
  console.log("    → Nothing reaches port 27017. Your network (office firewall, Wi-Fi, VPN) blocks it. Try a mobile hotspot to confirm, then ask IT to allow outbound TCP 27017 to *.mongodb.net.");
  process.exit(1);
}

const usesTls = srv || /[?&](tls|ssl)=true/i.test(uri);
if (usesTls) step("4. TLS handshake");
const handshake = (h, extra = {}) => new Promise((resolve) => {
  const s = tls.connect({ host: h.host, port: h.port, servername: h.host, timeout: 10000, ...extra });
  s.once("secureConnect", () => { const issuer = s.getPeerCertificate()?.issuer?.O; s.destroy(); resolve({ issuer }); });
  s.once("timeout", () => { s.destroy(); resolve({ err: "timed out" }); });
  s.once("error", (e) => resolve({ err: e.code ?? e.message }));
});
let tlsFailed = 0;
for (const h of usesTls ? hosts : []) {
  const r = await handshake(h);
  if (r.err) { tlsFailed++; bad(`${h.host} — ${r.err}`); }
  else ok(`${h.host} — certificate issued by ${r.issuer ?? "?"}`);
}
let tlsMode = "default";
if (usesTls && tlsFailed === hosts.length) {
  // Node 24+ / OpenSSL 3.5 send a large post-quantum key share; some networks reset it.
  const variants = [
    ["classic", { ecdhCurve: "X25519:prime256v1:secp384r1" }, "classic key exchange (no post-quantum key share)"],
    ["tls12", { maxVersion: "TLSv1.2" }, "TLS 1.2"],
  ];
  tlsMode = null;
  for (const [name, extra, label] of variants) {
    const r = await handshake(hosts[0], extra);
    if (r.err) { bad(`${hosts[0].host} with ${label} — ${r.err}`); continue; }
    ok(`${hosts[0].host} with ${label} — works`);
    tlsMode = name;
    break;
  }
  if (!tlsMode) {
    console.log("    → The port opens but every TLS handshake is reset. Usually a security tool or VPN inspecting traffic (Zscaler, Netskope, antivirus web shields) or a proxy. Turn it off or try a hotspot; on an office network ask IT to exclude *.mongodb.net from TLS inspection. Or run Studio on Render next to the DM server (see README).");
    process.exit(1);
  }
  console.log(`    → Your network resets the default handshake but accepts the ${tlsMode} one. Studio falls back to it automatically; to skip the retry, add MONGODB_TLS_COMPAT=${tlsMode} to .env.local.`);
}

step(`${usesTls ? 5 : 4}. MongoDB sign-in and permissions`);
const modes = { default: {}, classic: { ecdhCurve: "X25519:prime256v1:secp384r1" }, tls12: { secureProtocol: "TLSv1_2_method" } };
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000, ...modes[tlsMode] });
try {
  await client.connect();
  const { version } = await client.db("admin").command({ buildInfo: 1 });
  ok(`Connected — MongoDB ${version}`);
  const db = process.env.MONGODB_DB ?? "dm";
  const names = (await client.db(db).listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
  ok(`Database "${db}" has ${names.length} collection(s)${names.length ? `: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}` : ""}`);
  const studio = client.db(process.env.STUDIO_DB ?? "dm_studio").collection("_connection_check");
  await studio.insertOne({ at: new Date() });
  await studio.drop();
  ok(`Can write to "${process.env.STUDIO_DB ?? "dm_studio"}" (jobs and results)`);
  console.log("\nAll good — start Studio and press ↻ in the Explorer.");
} catch (e) {
  bad(e.message);
  if (/auth/i.test(e.message)) console.log("    → Wrong user or password in MONGODB_URI (encode @ as %40), or the user doesn't exist in Atlas → Database Access.");
  else if (/not authorized/i.test(e.message)) console.log("    → The user can read but not write to STUDIO_DB. In Atlas → Database Access give it readWrite on dm_studio (or \"Read and write to any database\").");
} finally {
  await client.close();
}
