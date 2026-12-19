// Client config: %APPDATA%\devx\config.json on Windows, ~/.config/devx/config.json elsewhere.
// DEVX_CONFIG overrides the path (handy for running two clients as two users on one machine).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Theme } from "@devx/protocol";
import type { SyncState } from "./sync.js";

/** A server and this device's login there (no token: signed out). */
export interface ServerLogin {
  serverUrl: string;
  token?: string;
  username?: string;
  deviceId?: number;
}

export interface ClientConfig {
  /** The server that `devx send` and the other commands use. The chat connects to all of them. */
  serverUrl?: string;
  token?: string;
  username?: string;
  deviceId?: number;
  /** The other servers this device knows (see servers.ts). */
  servers?: ServerLogin[];
  /** What you call a server (/servers rename), by its address. */
  names?: Record<string, string>;
  /** /servers sync: which server keeps the list (sync.ts). */
  sync?: SyncState;
  /** The chat: the server you were on last, all servers in the sidebar or one, and the color theme. */
  lastServer?: string;
  allServers?: boolean;
  theme?: string;
  /** If it's one that somebody made: its colors, and the server it's from. So it's there before connecting, and on other servers. */
  themeColors?: { from: string; theme: Theme };
  /** "auto" (desktop toast locally, bell over SSH), "bell", or "off". */
  notifications?: "auto" | "bell" | "off";
  /** Image previews (/view): auto-detect, or force a protocol. */
  images?: "auto" | "sixel" | "kitty" | "iterm" | "blocks" | "off";
}

/** The server this client was downloaded from: it writes its address into dist/defaults.json of the package it serves. */
export function downloadedFrom(): string | undefined {
  try {
    const { serverUrl } = JSON.parse(fs.readFileSync(new URL("./defaults.json", import.meta.url), "utf8")) as { serverUrl?: string };
    return serverUrl || undefined;
  } catch {
    return undefined; // run from the repo: no defaults.json
  }
}

export const defaultServer = (): string => downloadedFrom() ?? "http://devx.internal";

export function configPath(): string {
  if (process.env.DEVX_CONFIG) return path.resolve(process.env.DEVX_CONFIG);
  const base =
    process.platform === "win32"
      ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
      : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "devx", "config.json");
}

export function loadConfig(): ClientConfig {
  try {
    return JSON.parse(fs.readFileSync(configPath(), "utf8")) as ClientConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Can't read ${configPath()}: ${(err as Error).message}`);
  }
}

/** Writes the config readable by the owner only (it holds the device token). */
export function saveConfig(cfg: ClientConfig): void {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600); // also tighten a file that already existed (no-op on Windows, where %APPDATA% is per-user)
  } catch {
    /* ignore */
  }
}

/** Running inside an SSH session: no desktop notifications or clipboard there. */
export const isSSH = (): boolean => !!(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT);
