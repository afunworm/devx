// The servers this device knows, with one login for each. The first is at the top of the config file (as before there could be
// several, so older clients still read it); the others are in `servers`.
import { Api, ApiError } from "./api.js";
import { loadConfig, saveConfig, type ClientConfig, type ServerLogin } from "./config.js";

const same = (a: string | undefined, b: string) => !!a && URL.canParse(a) && new URL(a).origin === b;

/** A name or address inside a network, where plain http is usual. */
export function insideAddress(host: string): boolean {
  if (/^[\d.]+$/.test(host)) return /^(10|127)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  return !host.includes(".") || /\.(internal|local|lan|localhost|home\.arpa)$/i.test(host);
}

/** "chat.example.com" or a full URL → its origin. Without http(s)://: https, except for names and addresses inside a network. */
export function serverAddress(text: string): string {
  const t = text.trim();
  const bad = () => new Error(`Not a server address: ${t || "(empty)"} (e.g. http://devx.internal)`);
  let url = t;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    if (!URL.canParse(`http://${t}`)) throw bad();
    const host = new URL(`http://${t}`).hostname;
    url = `${insideAddress(host) ? "http" : "https"}://${t}`;
  }
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw bad();
  return new URL(url).origin;
}

export const hostOf = (serverUrl: string): string => (URL.canParse(serverUrl) ? new URL(serverUrl).host : serverUrl);

/** Every known server, the one in use first. */
export function knownServers(cfg: ClientConfig): ServerLogin[] {
  const { serverUrl, token, username, deviceId } = cfg;
  const others = (cfg.servers ?? []).filter((s) => !same(serverUrl, new URL(s.serverUrl).origin));
  return serverUrl ? [{ serverUrl, token, username, deviceId }, ...others] : others;
}

export const loginFor = (cfg: ClientConfig, serverUrl: string): ServerLogin | undefined => knownServers(cfg).find((s) => same(s.serverUrl, new URL(serverUrl).origin));

/** Adds a login, or replaces the one for that server, in its place. */
export function putLogin(cfg: ClientConfig, login: ServerLogin): ClientConfig {
  const origin = new URL(login.serverUrl).origin;
  const { serverUrl, token, username, deviceId } = login;
  if (!cfg.serverUrl || same(cfg.serverUrl, origin)) return { ...cfg, serverUrl, token, username, deviceId, servers: knownServers(cfg).filter((s) => !same(s.serverUrl, origin)) };
  const others = knownServers(cfg).slice(1);
  const i = others.findIndex((s) => same(s.serverUrl, origin));
  return { ...cfg, servers: i < 0 ? [...others, { serverUrl, token, username, deviceId }] : others.map((s, j) => (j === i ? { serverUrl, token, username, deviceId } : s)) };
}

/** Makes a known server the first one: what the commands outside the chat use. */
export function firstServer(cfg: ClientConfig, login: ServerLogin): ClientConfig {
  const origin = new URL(login.serverUrl).origin;
  const { serverUrl, token, username, deviceId } = login;
  return { ...cfg, serverUrl, token, username, deviceId, servers: knownServers(cfg).filter((s) => !same(s.serverUrl, origin)) };
}

/** What you call it, or its host. */
export const nameOf = (cfg: ClientConfig, serverUrl: string): string => cfg.names?.[new URL(serverUrl).origin] ?? hostOf(serverUrl);

export function renameServer(cfg: ClientConfig, serverUrl: string, name: string): ClientConfig {
  const to = name.trim().toLowerCase();
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,15}$/u.test(to)) throw new Error("A name is up to 16 letters, digits, dots and dashes, like work");
  if (knownServers(cfg).some((s) => !same(s.serverUrl, new URL(serverUrl).origin) && [nameOf(cfg, s.serverUrl), hostOf(s.serverUrl)].includes(to))) throw new Error(`There's another server called ${to}`);
  return { ...cfg, names: { ...cfg.names, [new URL(serverUrl).origin]: to } };
}

export function forgetServer(cfg: ClientConfig, serverUrl: string): ClientConfig {
  const origin = new URL(serverUrl).origin;
  const [first, ...servers] = knownServers(cfg).filter((s) => !same(s.serverUrl, origin));
  const names = { ...cfg.names };
  delete names[origin];
  return { ...cfg, serverUrl: first?.serverUrl, token: first?.token, username: first?.username, deviceId: first?.deviceId, servers, names };
}

/** By its name, address, host, or the start of one if only one fits. */
export function findServer(cfg: ClientConfig, name: string): ServerLogin {
  const all = knownServers(cfg);
  const n = name.trim().toLowerCase().replace(/\/+$/, "");
  const starts = all.filter((s) => n && (hostOf(s.serverUrl).startsWith(n) || nameOf(cfg, s.serverUrl).startsWith(n)));
  const found = all.find((s) => nameOf(cfg, s.serverUrl) === n) ?? all.find((s) => s.serverUrl.toLowerCase() === n || hostOf(s.serverUrl) === n) ?? (starts.length === 1 ? starts[0] : undefined);
  if (!found) throw new Error(starts.length > 1 ? `Which one? ${starts.map((s) => nameOf(cfg, s.serverUrl)).join(", ")}` : `This device doesn't know the server ${name}`);
  return found;
}

/** Signs out there and forgets it. */
export async function removeServer(name: string): Promise<string> {
  const s = findServer(loadConfig(), name);
  const called = nameOf(loadConfig(), s.serverUrl);
  let left = "";
  if (s.token)
    await new Api(s.serverUrl, s.token).logout().catch((err: ApiError) => {
      if (err.status !== 401) left = ` It couldn't be reached, so it still lists this device: sign it out there with devx devices.`;
    });
  saveConfig(forgetServer(loadConfig(), s.serverUrl));
  return `Removed ${called}.${left}`;
}
