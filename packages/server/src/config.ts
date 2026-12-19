import fs from "node:fs";
import path from "node:path";
import { keyFrom } from "./key.js";

/** How the server runs: from environment variables, and what admins set in the chat (settings.ts keeps that part up to date). */
export interface ServerConfig {
  /** Address to listen on. 127.0.0.1 by default; 0.0.0.0 inside Docker (only the host and the container's own networks can reach it). */
  host: string;
  port: number;
  /** Folder for the SQLite database, uploaded files and the SSH host key. */
  dataDir: string;
  /** From ENCRYPTION_KEY. */
  key: Buffer;
  /** The address people use (e.g. http://devx.internal). Used for links shown in SSH sessions. */
  publicUrl: string | null;
  maxUploadBytes: number;
  /** Delete uploaded files after this many days (0 = keep forever). */
  fileRetentionDays: number;
  /** SSH-native mode port (0 = off). */
  sshPort: number;
  /** False (ALLOW_EXPORT=no): /export is hidden and refused. Only in the environment, so that no admin can turn it on in the chat. */
  allowExport: boolean;
  oidc: { issuer: string; clientId: string; clientSecret: string | null; usernameClaim: string; autoCreate: boolean } | null;
  /** What signing in starts with. */
  defaultLogin: "sso" | "password";
  /** For searching GIFs with /gif (null = only links). */
  giphyApiKey: string | null;
  /** The runner for plugins from GitHub: its socket, and the file its gateway reads our key from. Null: not set up. */
  pluginRunner: { socket: string; gatewayKey: string } | null;
  /** The client package served at /install/devx.tgz, if built. */
  clientTarball: string;
  /** The built web app, served at /webapp. */
  webDir: string;
  version: string;
}

const num = (v: string | undefined, def: number, name: string): number => {
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid ${name}: ${v}`);
  return n;
};

/** A typo must not leave something on that was meant to be off. */
const yesNo = (v: string | undefined, def: boolean, name: string): boolean => {
  const s = v?.trim().toLowerCase();
  if (!s) return def;
  if (["yes", "on", "true", "1"].includes(s)) return true;
  if (["no", "off", "false", "0"].includes(s)) return false;
  throw new Error(`Invalid ${name}: ${v}. Use yes or no`);
};

export const repoRoot = () => path.resolve(import.meta.dirname, "..", "..", "..");

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = num(env.PORT, 8080, "PORT");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid PORT: ${env.PORT}`);
  const sshPort = num(env.SSH_PORT, 1122, "SSH_PORT");
  let version = "0.0.0";
  try {
    version = (JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string }).version;
  } catch {
    /* ignore */
  }
  return {
    host: env.HOST || "127.0.0.1",
    port,
    dataDir: path.resolve(env.DATA_DIR || path.join(repoRoot(), "data")),
    key: keyFrom(env.ENCRYPTION_KEY),
    // Admins set these in the chat (settings.ts). Here are the defaults.
    publicUrl: null,
    maxUploadBytes: 50 * 1024 * 1024,
    fileRetentionDays: 0,
    oidc: null,
    defaultLogin: "password",
    giphyApiKey: null,
    sshPort,
    allowExport: yesNo(env.ALLOW_EXPORT, true, "ALLOW_EXPORT"),
    pluginRunner: env.PLUGIN_RUNNER_SOCKET && env.PLUGIN_GATEWAY_KEY ? { socket: env.PLUGIN_RUNNER_SOCKET, gatewayKey: env.PLUGIN_GATEWAY_KEY } : null,
    clientTarball: path.resolve(env.CLIENT_TARBALL || path.join(repoRoot(), "dist-pack", "devx.tgz")),
    webDir: path.join(repoRoot(), "packages", "web", "dist"),
    version,
  };
}

export function dbPath(cfg: Pick<ServerConfig, "dataDir">): string {
  return path.join(cfg.dataDir, "devx.sqlite");
}

export function filesDir(cfg: Pick<ServerConfig, "dataDir">): string {
  return path.join(cfg.dataDir, "files");
}
