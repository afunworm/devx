#!/usr/bin/env node
// devx — the /dev/x terminal client.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { conversationLabel, formatBytes, normalizeUsername, type Conversation } from "@devx/protocol";
import { Api, ApiError } from "./api.js";
import { configPath, defaultServer, downloadedFrom, isSSH, loadConfig, saveConfig, type ClientConfig } from "./config.js";
import { runChat } from "./embed.js";
import { detectImageMode, imageModes, type ImageMode } from "./images.js";
import { updateCommand } from "./model.js";
import { createNotifier } from "./notify.js";
import { findServer, firstServer, hostOf, knownServers, nameOf, putLogin, removeServer } from "./servers.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const HELP = `/dev/x ${version} — terminal chat

Usage:
  devx                          open the chat, with all your servers; add one there
  devx servers                  your servers, and who you are there
  devx servers open <name>      open the chat there
  devx servers add [address]    open the chat and sign in to another one
  devx servers remove <name>    sign out there and forget it
  devx servers first <name>     the one that the commands below are for
  devx --server <name> …        …or say it each time

  devx whoami                   who you are there
  devx logout                   sign out this device
  devx devices                  your signed-in devices
  devx devices revoke <id>      sign out one of them
  devx keys                     your SSH keys (for ssh -p 1122 devx.internal)
  devx keys add [file.pub | "ssh-ed25519 AAAA…"]
                                   add one (default: ~/.ssh/id_ed25519.pub, id_ecdsa.pub, id_rsa.pub)
  devx keys remove <id>
  devx send <#chan|@user|group> [text]   post a message (text from stdin if omitted)
  devx upload <file> <#chan|@user|group> post a file
  devx notify [auto|bell|off]   how new messages alert you
  devx images [auto|sixel|kitty|iterm|blocks|off]   image previews (/view)
  devx test-notify              send a test notification

In the chat, /help lists the commands.
Config: ${configPath()}
`;

function fail(msg: string): never {
  throw new Error(msg);
}

function signedIn(cfg: ClientConfig): Api {
  if (!cfg.serverUrl || !cfg.token) fail(`Not signed in${cfg.serverUrl ? ` to ${hostOf(cfg.serverUrl)}` : ""}. Start devx and sign in there`);
  return new Api(cfg.serverUrl, cfg.token);
}

/** The server for a command: the first one, or the one after --server. */
let server: string | undefined;
function config(): ClientConfig {
  const cfg = loadConfig();
  return server === undefined ? cfg : firstServer(cfg, findServer(cfg, server));
}

const deviceName = () => `${os.hostname()}${isSSH() ? " (ssh)" : ""}`;

/** Finds a conversation by #channel, @user (dm) or group name. */
async function findConversation(api: Api, me: string, target: string): Promise<Conversation> {
  const { conversations } = await api.conversations();
  const t = target.trim().toLowerCase();
  const match = conversations.find((c) => {
    const label = conversationLabel(c, me).toLowerCase();
    return label === t || label === `#${t}` || (c.type === "group" && (c.name ?? "").toLowerCase() === t.replace(/^◆\s*/, ""));
  });
  if (!match) {
    const hint = t.startsWith("@") ? ` Open a dm with ${normalizeUsername(t)} in the chat first (/dm ${t}).` : "";
    fail(`No conversation "${target}" of yours.${hint}`);
  }
  return match;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function keys(args: string[]) {
  const api = signedIn(config());
  if (args[0] === "add") {
    // A pasted key ("ssh-ed25519 AAAA… name"), quoted or not, or a file.
    const pasted = /^(ssh-|ecdsa-|sk-)\S+(\s|$)/.test(args[1] ?? "") ? args.slice(1).join(" ").trim() : null;
    const file: string | null = pasted
      ? null
      : (args[1] ??
        ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"].map((f) => path.join(os.homedir(), ".ssh", f)).find((f) => fs.existsSync(f)) ??
        fail('No ~/.ssh/id_*.pub found. Make one with: ssh-keygen -t ed25519   (or: devx keys add <file.pub | "ssh-ed25519 AAAA…">)'));
    const text = pasted ?? fs.readFileSync(file!, "utf8").trim();
    const { key } = await api.addKey(text, pasted ? undefined : args[2]);
    return console.log(`Added ${key.algo} key ${key.fingerprint} (${key.name}).`);
  }
  if (args[0] === "remove" || args[0] === "rm") {
    const id = Number(args[1]);
    if (!Number.isInteger(id)) fail("Usage: devx keys remove <id>");
    await api.removeKey(id);
    return console.log(`Removed key ${id}.`);
  }
  const { keys } = await api.keys();
  if (!keys.length) return console.log("No SSH keys. Add one with: devx keys add");
  for (const k of keys)
    console.log(`${String(k.id).padStart(4)}  ${k.fingerprint}  ${k.algo.padEnd(20)} ${k.name}${k.lastUsedAt ? `  (used ${new Date(k.lastUsedAt).toLocaleString()})` : ""}`);
}

/** `signIn`: starts with signing in, to this address if it isn't empty. */
async function chat(signIn?: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail("The chat needs a terminal. To post from a script: devx send");
  const cfg = loadConfig();
  const ssh = isSSH();
  const { update } = await runChat({
    notifications: cfg.notifications ?? "auto",
    images: cfg.images ?? "auto",
    localFiles: true,
    clipboard: !ssh,
    remote: ssh,
    version,
    downloadedFrom: downloadedFrom(),
    deviceName: deviceName(),
    suggested: process.env.DEVX_URL || defaultServer(),
    signIn,
  });
  if (update) {
    const lines = [`devx update: ${update.from} → ${update.to}`, `Run: ${updateCommand(update.serverUrl)}`];
    const w = Math.max(...lines.map((l) => l.length)) + 4;
    console.log(["", `╭${"─".repeat(w)}╮`, ...lines.map((l) => `│  ${l.padEnd(w - 2)}│`), `╰${"─".repeat(w)}╯`].join("\n"));
  }
  process.exit(0);
}

async function servers(args: string[]) {
  const cfg = loadConfig();
  const [action, name] = args;
  if (action === "add") return chat(name ?? "");
  if (action === "open" || action === "remove" || action === "first") {
    if (!name) fail(`Usage: devx servers ${action} <name or host>`);
    if (action === "remove") return console.log(await removeServer(name));
    const s = findServer(cfg, name);
    if (action === "first") {
      saveConfig(firstServer(cfg, s));
      return console.log(`Commands like devx send now go to ${nameOf(cfg, s.serverUrl)}.`);
    }
    saveConfig({ ...cfg, lastServer: new URL(s.serverUrl).origin });
    return chat();
  }
  if (action) fail("Use: devx servers [open <name> | first <name> | add <address> | remove <name>]");
  const all = knownServers(cfg);
  if (!all.length) return console.log("None yet. Run: devx");
  const pad = Math.max(...all.map((s) => nameOf(cfg, s.serverUrl).length));
  for (const [i, s] of all.entries()) console.log(`${i === 0 ? "→" : " "} ${nameOf(cfg, s.serverUrl).padEnd(pad)}  ${s.serverUrl}  ${s.token ? (s.username ?? "") : "signed out"}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--server");
  if (at >= 0) server = argv.splice(at, 2)[1] ?? fail("Usage: devx --server <name or host> …");
  const [cmd, ...args] = argv;
  switch (cmd) {
    case undefined:
      if (server !== undefined) return servers(["open", server]);
      return chat();
    case "login": // what it was until 2.0
      return chat(args.find((a) => !a.startsWith("--")) ?? "");
    case "servers":
      return servers(args);
    case "logout": {
      const cfg = config();
      const api = signedIn(cfg);
      await api.logout().catch((err: ApiError) => {
        if (err.status !== 401) throw err;
      });
      const { token: _t, deviceId: _d, ...rest } = cfg;
      saveConfig(putLogin(loadConfig(), { serverUrl: cfg.serverUrl!, username: rest.username }));
      return console.log("Signed out.");
    }
    case "whoami": {
      const cfg = config();
      const api = signedIn(cfg);
      const [{ user, deviceId }, info] = await Promise.all([api.me(), api.info()]);
      console.log(`${user.username}${user.isAdmin ? " (admin)" : ""} on ${cfg.serverUrl}, device ${deviceId}`);
      return console.log(`server ${info.version}${info.ssh ? ` · ssh on port ${info.ssh.port}` : ""}${info.sso ? " · sso" : ""} · uploads up to ${formatBytes(info.maxUploadBytes)}`);
    }
    case "devices": {
      const api = signedIn(config());
      if (args[0] === "revoke") {
        const id = Number(args[1]);
        if (!Number.isInteger(id)) fail("Usage: devx devices revoke <id>");
        await api.revokeDevice(id);
        return console.log(`Device ${id} signed out.`);
      }
      const { devices } = await api.devices();
      for (const d of devices) {
        const last = d.lastUsedAt ? new Date(d.lastUsedAt).toLocaleString() : "never";
        console.log(`${String(d.id).padStart(4)}  ${d.name.padEnd(28)} last used ${last}${d.current ? "  ← this one" : ""}`);
      }
      return;
    }
    case "keys":
      return keys(args);
    case "send": {
      const cfg = config();
      const api = signedIn(cfg);
      if (!args[0]) fail("Usage: devx send <#channel|@user|group> [text]   (or pipe the text in)");
      const text = args.slice(1).join(" ") || (await readStdin());
      if (!text.trim()) fail("Nothing to send");
      const conv = await findConversation(api, cfg.username ?? "", args[0]);
      await api.post(conv.id, text.replace(/\s+$/, ""));
      return;
    }
    case "upload": {
      const cfg = config();
      const api = signedIn(cfg);
      if (args.length < 2) fail("Usage: devx upload <file> <#channel|@user|group>");
      const file = path.resolve(args[0]!);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) fail(`No such file: ${file}`);
      const conv = await findConversation(api, cfg.username ?? "", args[1]!);
      const { message } = await api.upload(conv.id, path.basename(file), file);
      return console.log(`Posted ${message.file?.name} (${formatBytes(message.file?.size ?? 0)}): ${new URL(message.file!.url, cfg.serverUrl).href}`);
    }
    case "notify": {
      const cfg = config();
      const mode = args[0];
      if (!mode) return console.log(`Notifications: ${cfg.notifications ?? "auto"}${isSSH() ? " (SSH session: bell only)" : ""}`);
      if (mode !== "auto" && mode !== "bell" && mode !== "off") fail("Use: devx notify auto|bell|off");
      saveConfig({ ...loadConfig(), notifications: mode });
      return console.log(`Notifications: ${mode}`);
    }
    case "images": {
      const cfg = config();
      const mode = args[0] as ImageMode | undefined;
      if (!mode) return console.log(`Image previews: ${cfg.images ?? "auto"} (detected here: ${detectImageMode()})`);
      if (!imageModes.includes(mode)) fail(`Use: devx images ${imageModes.join("|")}`);
      saveConfig({ ...loadConfig(), images: mode });
      return console.log(`Image previews: ${mode}`);
    }
    case "test-notify":
      createNotifier(config().notifications ?? "auto")("/dev/x", "Notifications work 🎉");
      return console.log("Sent.");
    case "-v":
    case "--version":
    case "version":
      return console.log(version);
    case "-h":
    case "--help":
    case "help":
      return console.log(HELP);
    default:
      fail(`Unknown command: ${cmd}\n\n${HELP}`);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
