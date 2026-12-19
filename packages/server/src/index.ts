// /dev/x server entry point: `node dist/index.js` (or `npm run server` from the repo root).
import { createApp } from "./app.js";
import { dbPath, filesDir, loadConfig } from "./config.js";
import { expireFiles } from "./files.js";
import { applyImport } from "./import.js";
import { checkKey } from "./key.js";
import { startSsh } from "./ssh.js";
import { Store } from "./store.js";

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
/** Something is set up wrong: say what, without a stack trace. */
const stop = (why: string): never => {
  log(why);
  process.exit(1);
};
let cfg: ReturnType<typeof loadConfig>;
try {
  cfg = loadConfig();
} catch (err) {
  stop((err as Error).message);
}
cfg = cfg!;
if (applyImport(cfg.dataDir)) log("import: everything is in place");
const store = new Store(dbPath(cfg));
if (!checkKey(store, cfg.key, process.env.ENCRYPTION_KEY_RESET === "yes"))
  stop("ENCRYPTION_KEY isn't the one this data was saved with. Put the old one back. If it's lost, also set ENCRYPTION_KEY_RESET=yes: then the new one is used, and plugins' secrets and the keys in /settings and /connectors have to be set again");
const stale = store.deleteEphemeralDevices();
if (stale) log(`removed ${stale} leftover SSH session token(s)`);
const app = createApp(store, cfg, { log, restart: () => void shutdown("import") });
if (cfg.oidc) log(`sso: ${cfg.oidc.issuer} (client ${cfg.oidc.clientId})`);

await new Promise<void>((resolve) => app.server.listen(cfg.port, cfg.host, resolve));
log(`/dev/x ${cfg.version} listening on http://${cfg.host}:${cfg.port} (data: ${cfg.dataDir})`);

let ssh: { close(): void } | null = null;
if (cfg.sshPort) {
  const loopback = cfg.host === "0.0.0.0" || cfg.host === "::" ? "127.0.0.1" : cfg.host;
  const serverUrl = `http://${loopback.includes(":") ? `[${loopback}]` : loopback}:${cfg.port}`;
  try {
    ssh = await startSsh({ store, port: cfg.sshPort, host: cfg.host, key: cfg.key, serverUrl, linkBase: () => cfg.publicUrl ?? serverUrl, log, keyAdded: app.keyAdded, headersFor: app.headersFor });
    log(`ssh: listening on ${cfg.host}:${cfg.sshPort}`);
  } catch (err) {
    log(`ssh: couldn't start on port ${cfg.sshPort}: ${(err as Error).message}`);
  }
}

// File retention: twice a day.
const sweep = () => {
  if (!cfg.fileRetentionDays || app.readOnly()) return;
  const ids = expireFiles(store, filesDir(cfg), cfg.fileRetentionDays);
  for (const id of ids) app.republish(id);
  if (ids.length) log(`files: expired ${ids.length} file(s) older than ${cfg.fileRetentionDays} days`);
};
sweep();
setInterval(sweep, 12 * 60 * 60 * 1000).unref();

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log(`${signal}: shutting down`);
  ssh?.close();
  await app.close();
  store.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
