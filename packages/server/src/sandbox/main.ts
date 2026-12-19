// Starts one of the two containers for plugins from GitHub: `node main.js runner` or `node main.js gateway`.
import fs from "node:fs";
import { createGateway } from "./gateway.js";
import { OWN_MB, Runner } from "./runner.js";

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
const stop = (close: () => unknown) => {
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => void Promise.resolve(close()).then(() => process.exit(0)));
};
const env = process.env;
const out = env.GATEWAY_SOCKET || "/run/devx-out/gateway.sock";

if (process.argv[2] === "gateway") {
  const keyFile = env.GATEWAY_KEY_FILE || "/run/devx-gateway/key";
  const key = () => {
    try {
      return fs.readFileSync(keyFile, "utf8").trim();
    } catch {
      return ""; // the chat server hasn't written it yet: nothing gets through
    }
  };
  const server = createGateway({ key, log, blocked: (env.PLUGIN_BLOCK_IPS ?? "").split(/[\s,]+/).filter(Boolean) });
  fs.rmSync(out, { force: true });
  server.listen(out, () => {
    fs.chmodSync(out, 0o666);
    log("gateway: ready");
  });
  stop(() => (server.closeAllConnections(), server.close()));
} else if (process.argv[2] === "runner") {
  const mb = (name: string, def: number) => {
    const n = Number(env[name] || def);
    if (!Number.isInteger(n) || n < 64) throw new Error(`Invalid ${name}: ${env[name]} (megabytes, at least 64)`);
    return n;
  };
  const totalMb = mb("PLUGIN_MEMORY_MB", 512);
  const eachMb = mb("PLUGIN_MEMORY_EACH_MB", 128);
  if (totalMb < eachMb + OWN_MB) throw new Error(`PLUGIN_MEMORY_MB must be at least PLUGIN_MEMORY_EACH_MB + ${OWN_MB}`);
  const runner = new Runner({ dir: "/plugins", deno: "/usr/local/bin/deno", gatewaySocket: out, totalMb, eachMb, log });
  await runner.listen(env.RUNNER_SOCKET || "/run/devx-runner/runner.sock");
  const why = runner.refuses;
  log(why ? `runner: REFUSING to run plugins: ${why}` : `runner: ready (${totalMb} MB for all plugins, ${eachMb} MB each)`);
  stop(() => runner.close());
} else throw new Error("Usage: node main.js runner|gateway");
