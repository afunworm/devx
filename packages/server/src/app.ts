// HTTP (login, history, files, search, keys, SSO, client install) and WebSocket (live chat) on one port.
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { detailKinds, type DetailRow } from "@devx/protocol";
import {
  CHANNEL_RE,
  formatBytes,
  LoginRequestSchema,
  SetupRequestSchema,
  SavedServersSchema,
  type SshCode,
  serverSettings,
  type SettingName,
  MAX_BODY,
  mentions,
  botModes,
  type BotMode,
  MAX_GROUP_NAME,
  THEME_NAME,
  ThemeSchema,
  normalizeChannel,
  normalizeUsername,
  parseClientMessage,
  PROTOCOL_VERSION,
  USERNAME_RE,
  type ClientMessage,
  type HistoryResponse,
  type LoginResponse,
  type Presence,
  type ServerInfo,
  type ServerMessage,
  type SsoPollResponse,
  userActions,
  type AdminUser,
  type BotInfo,
  type Message,
  type PluginAnswer,
  type SshKey,
  type User,
  linkScheme,
  schemeOf,
} from "@devx/protocol";
import { downloadGiphy } from "devx/gif";
import { hashPassword, newInviteCode, normalizeInvite, RateLimiter, sha256, verifyPassword } from "./auth.js";
import { filesDir, type ServerConfig } from "./config.js";
import { cleanFileName, contentTypeFor, newFileId, removeFile, saveUpload, serveFile, TooLarge } from "./files.js";
import { Export, EXPORT_PATH } from "./export.js";
import { GiphyError, GiphySearch } from "./giphy.js";
import { GithubError } from "./github.js";
import { Builtin } from "./builtin.js";
import { ConnectorError, Connectors } from "./connectors.js";
import { isTheme } from "devx/themes";
import { Import, ImportError } from "./import.js";
import { Installed } from "./installed.js";
import { newKeyId, secretOf } from "./key.js";
import { type Answer, PluginError, PluginHost, cleanLine, postedBody, postedLinks, PLUGIN_NAME_RE, type PluginLimits, pluginUrl, THING_RE, type PluginUser } from "./plugins.js";
import { fingerprintOf, parsePublicKey } from "./sshkeys.js";
import { bytes, Details, span } from "./details.js";
import { Settings } from "./settings.js";
import { SsoBroker, SsoError } from "./sso.js";
import { StoreError, type AuthedDevice, type Store } from "./store.js";
import { withServerUrl } from "./tarball.js";
import { repoRoot } from "./config.js";
import { cookieToken, sameOrigin, sessionCookie, WEB_HEADER, WebFiles } from "./webapp.js";
import { baseFrom, changelogHtml, docsHtml, docsText, welcomeHtml, welcomeText } from "./welcome.js";

const MAX_JSON_BYTES = 64 * 1024;
/** What an import starts with: it lists every file. */
const MAX_IMPORT_LIST = 64 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;
/** Messages, edits and uploads a bot may post per minute: a broken one can't flood the chat. */
const BOT_POSTS_PER_MINUTE = 30;
/** Bots talk where they were invited, and can't start or change conversations. */
/** Live updates (`progress`) a bot may send per minute; more are dropped, since the next one replaces them anyway. */
const BOT_PROGRESS_PER_MINUTE = 300;
/** Plugin commands a person may run per minute. */
const RUNS_PER_MINUTE = 30;
/** Messages without a command that go outside: room for somebody in several live chats. */
const PLAIN_PER_MINUTE = 120;
/** How long a plugin's answer can be posted, and how many are kept. Only in memory. */
const ANSWER_MS = 60 * 60_000;
const MAX_ANSWERS = 1000;
const MAX_THEMES = 50;
const SSH_CODE_MINUTES = 10;
const BOT_MESSAGES: ReadonlySet<ClientMessage["type"]> = new Set(["ping", "send", "edit", "read", "typing", "progress", "presence", "catchup", "leave"]);
const BOT_PATHS = /^\/(api\/(me|upload|conversations|conversations\/\d+\/messages|channels|users|search)|upload)$/;
/** After a reconnect, edits and deletions this recent are sent again. */
const CATCHUP_EDITS_MS = 30 * 86_400_000;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Client {
  ws: WebSocket;
  auth: AuthedDevice;
  alive: boolean;
  status: "online" | "away";
}

export interface App {
  settings: Settings;
  server: http.Server;
  /** Closes every socket of a device (after it was revoked). */
  disconnectDevice(deviceId: number): void;
  /** Re-sends a changed message (e.g. its file expired) to the conversation's members. */
  republish(messageId: number): void;
  /** It's being moved (/export): nothing may change. */
  readOnly(): boolean;
  /** Headers for requests this process makes for an SSH user, so that login limits count their address, not loopback. */
  headersFor(ip: string): Record<string, string>;
  /** Tells a user (in every open chat of theirs) that an SSH key was added to their account. */
  keyAdded(userId: number, key: SshKey): void;
  close(): Promise<void>;
}

export type AppConfig = Pick<ServerConfig, "dataDir" | "key" | "maxUploadBytes" | "fileRetentionDays" | "sshPort" | "allowExport" | "oidc" | "defaultLogin" | "giphyApiKey" | "pluginRunner" | "publicUrl" | "clientTarball" | "webDir" | "version">;

/** What still works while the server is read-only (/export). */
const READING = new Set<ClientMessage["type"]>(["ping", "presence", "catchup"]);

export function createApp(
  store: Store,
  cfg: AppConfig,
  opts: { log?: (msg: string) => void; fetch?: typeof fetch; pluginLimits?: PluginLimits; connectorRunMs?: number; connectorTypingMs?: number; restart?: () => void } = {},
): App {
  const log = opts.log ?? ((m: string) => console.log(`${new Date().toISOString()} ${m}`));
  const perUser = new RateLimiter(5, 15 * 60_000); // 5 failures per ip+username per 15 min
  const perIp = new RateLimiter(20, 15 * 60_000); //  20 failures per ip per 15 min
  const botPosts = new RateLimiter(BOT_POSTS_PER_MINUTE, 60_000);
  const botProgress = new RateLimiter(BOT_PROGRESS_PER_MINUTE, 60_000);
  const runs = new RateLimiter(RUNS_PER_MINUTE, 60_000);
  const plainRuns = new RateLimiter(PLAIN_PER_MINUTE, 60_000);
  const installed = new Installed(store, cfg.key, cfg.pluginRunner, opts.fetch);
  const plugins = new PluginHost(store, cfg.key, log, opts.pluginLimits, (plugin, conflicts) => {
    const text = `The plugin ${plugin.name} can't have ${conflicts.map((c) => `/${c.name} (${c.owner ? `the plugin ${c.owner} has it` : "it's the chat's own"})`).join(", ")}. Its other commands work.`;
    for (const set of clients.values()) for (const c of set) if (store.getUserById(c.auth.user.id)?.isAdmin) sendTo(c, { type: "notice", text });
  }, installed);
  /** Plugins we're waiting for (watchPlugin). */
  const watching = new Map<number, NodeJS.Timeout>();
  /** Plugins' answers that can still be posted, each by the session that got it. Null: a private one, which we don't keep. */
  const answers = new Map<string, { deviceId: number; plugin: string; pluginId: number; command: string; answer: Answer | null; at: number }>();
  /** The latest messages posted over HTTP with a `ref`, so that trying again doesn't post twice. */
  const posted = new Map<string, Message>();
  const clients = new Map<number, Set<Client>>(); // userId → sockets
  let sso: SsoBroker | null = null;
  let giphy: GiphySearch | null = null;
  const settings = new Settings(store, cfg.key, cfg, () => {
    // Sign-ins that are waiting for approval go on, unless SSO itself changed.
    if (JSON.stringify(sso?.settings ?? null) !== JSON.stringify(cfg.oidc)) sso = cfg.oidc ? new SsoBroker({ ...cfg.oidc }, opts.fetch) : null;
    giphy = cfg.giphyApiKey ? new GiphySearch(cfg.giphyApiKey, opts.fetch) : null;
  });
  const fileDir = filesDir(cfg);
  const exporting = new Export(store, cfg.dataDir, fileDir, cfg.version, cfg.key);
  const importing = new Import(cfg.dataDir, cfg.key);
  const web = new WebFiles(cfg.webDir, cfg.version);

  // -------------------------------------------------------------- helpers

  const bearer = (req: http.IncomingMessage): AuthedDevice | null => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (m) return store.authenticate(m[1]!);
    // The web app's cookie. Browsers add it by themselves, so another site's page could be behind the request.
    const token = cookieToken(req);
    if (!token || ((req.method !== "GET" || req.headers.upgrade) && !sameOrigin(req))) return null;
    return store.authenticate(token);
  };

  /** The answer to a sign-in. The web app gets its token as a cookie. */
  const sendSignIn = (req: http.IncomingMessage, res: http.ServerResponse, r: LoginResponse | SsoPollResponse) => {
    if (r.status !== "ok" || !req.headers[WEB_HEADER]) return send(res, 200, r);
    res.setHeader("set-cookie", sessionCookie(r.token));
    send(res, 200, { ...r, token: "" });
  };

  // Only this process knows the secret, so nobody else can choose the address they are counted under.
  const proxySecret = randomBytes(24).toString("hex");
  /** From this process's SSH server, for someone who connected to it. */
  const overSsh = (req: http.IncomingMessage) => req.headers["x-devx-secret"] === proxySecret;
  const ipOf = (req: http.IncomingMessage): string => {
    const ip = req.headers["x-devx-ip"];
    return typeof ip === "string" && overSsh(req) ? ip : (req.socket.remoteAddress ?? "?");
  };

  const readJson = (req: http.IncomingMessage, max = MAX_JSON_BYTES): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > max) {
          reject(new HttpError(413, "Request too large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new HttpError(400, "Invalid JSON"));
        }
      });
      req.on("error", reject);
    });

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const sendTo = (c: Client, msg: ServerMessage) => c.ws.readyState === WebSocket.OPEN && c.ws.send(JSON.stringify(msg));

  const emit = (userId: number, msg: ServerMessage) => {
    for (const c of clients.get(userId) ?? []) sendTo(c, msg);
  };

  /** To every person. Bots don't hear about accounts and who's online. */
  const emitAll = (msg: ServerMessage) => {
    for (const set of clients.values()) for (const c of set) if (!c.auth.user.bot) sendTo(c, msg);
  };

  /** Sends a message to every member of its conversation (bots: only if they may see it). */
  const publish = (conversationId: number, message: Message) => {
    for (const uid of store.memberIds(conversationId)) if (!store.isBot(uid) || store.botSees(message.id, uid)) emit(uid, { type: "msg", message });
    pushLine(message.threadId ?? conversationId);
  };

  /** Tells the people in its channel where a conversation from outside stands now. `only`: just this person. */
  const pushLine = (threadId: number, only?: number) => {
    const parent = store.isOutsideThread(threadId) ? store.parentOf(threadId) : null;
    if (parent === null) return;
    for (const uid of only === undefined ? store.memberIds(parent) : [only]) {
      if (!clients.has(uid) || store.isBot(uid)) continue;
      const lines = store.lines(parent, uid, threadId);
      emit(uid, { type: "lines", conversationId: parent, lines, ...(lines.length ? {} : { gone: [threadId] }) });
    }
  };

  /** Counts something a bot posts, and refuses it when it posts too much. */
  const botMayPost = (user: User) => {
    if (!user.bot) return;
    const key = String(user.id);
    if (botPosts.blocked(key)) throw new HttpError(429, `Too many messages (limit ${BOT_POSTS_PER_MINUTE} a minute)`);
    botPosts.fail(key);
  };

  const botTag = (bot: boolean | undefined) => (bot ? { bot: true } : {});

  /** Sends each member their own view of a conversation; `opener` (one socket) switches to it. */
  const pushConversation = (conversationId: number, opener?: Client) => {
    for (const uid of store.memberIds(conversationId)) {
      const conversation = store.getConversation(conversationId, uid);
      if (!conversation) continue;
      for (const c of clients.get(uid) ?? []) sendTo(c, { type: "conversation", conversation, open: c === opener });
    }
    pushLine(conversationId);
  };

  const system = (conversationId: number, text: string) => publish(conversationId, store.addSystemMessage(conversationId, text));

  /** "mary, helper (a bot: …)" */
  const named = (users: User[], conversationId: number) => {
    const what = (u: User) => {
      if (store.parentOf(conversationId) !== null) return "every message in this thread";
      if (!store.readsAll(conversationId, u.id)) return `the messages that mention @${u.username}`;
      return store.botMode(conversationId) === "all" ? "every message here" : "every message while only one person is here";
    };
    return users.map((u) => (u.bot ? `${u.username} (a bot: it gets ${what(u)})` : u.username)).join(", ");
  };

  /** Says so when bots started or stopped reading everything because someone came or left. */
  const tellBotChanges = () => {
    const changes = store.takeBotChanges();
    for (const id of new Set(changes.map((c) => c.conversationId)))
      for (const all of [true, false]) {
        const bots = changes.filter((c) => c.conversationId === id && c.all === all).map((c) => store.getUserById(c.botId)?.username).filter(Boolean);
        if (!bots.length || !store.conversationType(id)) continue;
        const one = bots.length === 1;
        const set = `/${store.conversationType(id)}s set bots`;
        pushConversation(id);
        system(
          id,
          all
            ? `Only one person is here now, so ${bots.join(", ")} (${one ? "a bot" : "bots"}) ${one ? "gets" : "get"} every message from now on. To change that: ${set}`
            : `More than one person is here now, so ${bots.join(", ")} (${one ? "a bot" : "bots"}) only ${one ? "gets" : "get"} messages with ${bots.map((b) => `@${b}`).join(", ")}. To change that: ${set}`,
        );
      }
  };

  /** Brings a bot that reads everything into the open threads too. */
  const joinThreads = (conversationId: number, bot: User, by: User) => {
    for (const t of store.listThreads(conversationId, bot.id))
      if (!t.archived && store.addMember(t.id, bot.id)) {
        pushConversation(t.id);
        system(t.id, `${by.username} added ${named([bot], t.id)}`);
      }
  };

  /** Before a message is added to a thread: reopens it, and brings in who it mentions. Others in the channel aren't bothered. */
  const beforePost = (conversationId: number, author: User, body: string) => {
    const parent = store.parentOf(conversationId);
    if (parent === null) return;
    const reopened = store.isArchived(conversationId);
    if (reopened) {
      store.setArchived(conversationId, false);
      connectors.archived(conversationId, false, author);
    }
    const added = !body.includes("@")
      ? []
      : store
          .memberIds(parent)
          .map((id) => store.getUserById(id)!)
          .filter((u) => !(author.bot && u.bot) && mentions(body, u.username) && store.addMember(conversationId, u.id));
    if (reopened || added.length) pushConversation(conversationId);
    if (added.length) system(conversationId, `${author.username} added ${named(added, conversationId)}`);
  };

  /** Takes someone out of a conversation and its threads. */
  const removeFrom = (conversationId: number, userId: number) => {
    const ids = [conversationId, ...store.threadsOf(conversationId, userId)];
    for (const id of ids) {
      store.removeMember(id, userId);
      emit(userId, { type: "removed", conversationId: id });
    }
    for (const id of ids.slice(1)) pushConversation(id);
  };

  const builtin = new Builtin(log, () => {
    const { address, port } = server.address() as AddressInfo;
    const host = address === "::" || address === "0.0.0.0" ? "127.0.0.1" : address;
    return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  });
  const connectors = new Connectors({
    store,
    builtin,
    key: cfg.key,
    fileDir,
    maxUploadBytes: () => cfg.maxUploadBytes,
    log,
    publish,
    push: pushConversation,
    system,
    notice: (userId, text) => emit(userId, { type: "notice", text }),
    beforePost: (conversationId, author) => beforePost(conversationId, author, ""), // it's for someone outside: an @name in it calls nobody here
    typing: (conversationId, username, on) => {
      for (const uid of store.memberIds(conversationId)) if (!store.isBot(uid)) emit(uid, on ? { type: "typing", conversationId, username, outside: true } : { type: "typingEnd", conversationId, username });
    },
    ...(opts.connectorRunMs ? { runMs: opts.connectorRunMs } : {}),
    ...(opts.connectorTypingMs ? { typingEndMs: opts.connectorTypingMs } : {}),
  });

  const presenceOf = (userId: number): Presence => {
    const set = clients.get(userId);
    if (!set?.size) return "offline";
    return [...set].some((c) => c.status === "online") ? "online" : "away";
  };

  const presenceList = (me: User) => {
    const ids = new Map([...clients.keys()].map((id) => [store.getUserById(id)?.username, presenceOf(id)] as const));
    const around = me.bot ? new Set(store.usernamesAround(me.id)) : null;
    return store
      .accounts()
      .filter((u) => !around || around.has(u.username))
      .map(({ username, bot }) => ({ username, presence: ids.get(username) ?? ("offline" as Presence), ...botTag(bot) }));
  };

  /** Runs `change`, then tells everyone if the user's presence changed. */
  const withPresence = (user: User, change: () => void) => {
    const before = presenceOf(user.id);
    change();
    const after = presenceOf(user.id);
    if (before !== after) emitAll({ type: "presence", username: user.username, presence: after, ...botTag(user.bot) });
  };

  const info = (): ServerInfo => ({
    ok: true,
    protocol: PROTOCOL_VERSION,
    version: cfg.version,
    sso: !!sso,
    login: sso && cfg.defaultLogin === "sso" ? "sso" : "password",
    ssh: cfg.sshPort ? { port: cfg.sshPort } : null,
    maxUploadBytes: cfg.maxUploadBytes,
    ...(store.hasPeople() ? {} : { setup: true as const }),
  });

  const issueToken = (user: { id: number; username: string; isAdmin: boolean }, deviceName: string, ip: string, how: "password" | "sso" | "code", ssoVerified = how === "sso") => {
    const { token, deviceId } = store.createDevice(user.id, deviceName, { ssoVerified });
    log(`login (${how}): ${user.username} on "${deviceName}" (device ${deviceId}) from ${ip}`);
    return { status: "ok" as const, token, deviceId, user: { id: user.id, username: user.username, isAdmin: user.isAdmin } };
  };

  // ----------------------------------------------------------------- http

  /** Only in the log: who can read that runs the server. In memory: a restart makes a new one. */
  const setupCode = newInviteCode();
  const NEW_SERVER = "This server is new, nobody has an account yet. Set it up with the newest /dev/x or the web app: the setup code is in the server's log.";

  /** Throws if it's wrong, or if the server is set up already. */
  function checkSetup(code: string, ip: string): void {
    if (store.hasPeople()) throw new HttpError(409, "This server is already set up. Sign in instead.");
    if (perIp.blocked(ip)) throw new HttpError(429, "Too many wrong codes. Try again in 15 minutes.");
    if (sha256(normalizeInvite(code)) === sha256(normalizeInvite(setupCode))) return;
    perIp.fail(ip);
    log(`setup: wrong code from ${ip}`);
    throw new HttpError(401, "That's not the setup code. It's in the server's log; after a restart there is a new one.");
  }

  /** Everything from another server (its /export), instead of a first account. */
  async function importRoute(req: http.IncomingMessage, res: http.ServerResponse, method: string, what: string): Promise<void> {
    checkSetup(String(req.headers["x-setup-code"] ?? ""), ipOf(req));
    if (method === "POST" && !what) return send(res, 200, importing.begin(await readJson(req, MAX_IMPORT_LIST)));
    if (method === "PUT" && what === "db") await importing.saveDb(req);
    else if (method === "PUT" && what.startsWith("files/")) await importing.saveFile(req, what.slice(6));
    else if (method === "POST" && what === "finish") {
      const { address } = await readJson(req);
      const result = importing.finish(typeof address === "string" && URL.canParse(address) ? new URL(address).origin : null);
      log(`import: ${result.people} people, ${result.messages} messages, ${result.files} files. Starting again with them`);
      res.once("close", () => opts.restart?.());
      return send(res, 200, result);
    } else throw new HttpError(404, "Not found");
    send(res, 200, { ok: true });
  }

  /** Makes the first account. */
  async function setup(req: http.IncomingMessage): Promise<LoginResponse> {
    const parsed = SetupRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw new HttpError(400, "Expected code, and account with username, password and deviceName");
    const { code, account, address } = parsed.data;
    const ip = ipOf(req);
    checkSetup(code, ip);
    if (!account) return { status: "set-password" };
    const username = newUsername(account.username);
    const hash = await hashPassword(account.password);
    checkSetup(code, ip); // someone was faster
    const { user } = store.createUser(username, { admin: true });
    store.setPassword(user.id, hash);
    log(`setup: ${username} is the admin`);
    if (address && !store.getSetting("public-url"))
      try {
        settings.set("public-url", new URL(address).origin);
      } catch {
        /* not one we can use */
      }
    return issueToken(user, account.deviceName, ip, "password");
  }

  async function login(req: http.IncomingMessage): Promise<LoginResponse> {
    const parsed = LoginRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw new HttpError(400, "Expected username, secret and deviceName");
    const { secret, newPassword, deviceName } = parsed.data;
    const username = normalizeUsername(parsed.data.username);
    const ip = ipOf(req);
    const userKey = `${ip}|${username}`;
    if (!store.hasPeople()) throw new HttpError(409, NEW_SERVER);
    if (perUser.blocked(userKey) || perIp.blocked(ip)) throw new HttpError(429, "Too many failed logins. Try again in 15 minutes.");

    const fail = () => {
      perUser.fail(userKey);
      perIp.fail(ip);
      log(`login failed: ${username} from ${ip}`);
      return new HttpError(401, "Wrong username, password or invite code");
    };

    const user = store.getUserByName(username);
    if (!user) throw fail();

    if (store.checkInvite(user.id, secret)) {
      if (!newPassword) return { status: "set-password" };
      store.setPassword(user.id, await hashPassword(newPassword));
      log(`password set: ${username}`);
    } else if (!user.passwordHash || !(await verifyPassword(secret, user.passwordHash))) {
      throw fail();
    }
    perUser.reset(userKey);
    return issueToken(user, deviceName, ip, "password");
  }

  /** /ssh: codes by their hash, in memory only. One for each person; it ends with the sign-in of the device that asked for it. */
  const sshCodes = new Map<string, { userId: number; deviceId: number; ssoVerified: boolean; expires: number }>();

  const hostFingerprint = (): string | null => {
    try {
      return fingerprintOf(Buffer.from(String(store.getSetting("ssh-host-pub")).split(" ")[1]!, "base64"));
    } catch {
      return null; // the SSH server didn't start
    }
  };

  const details = new Details({
    store,
    connectors,
    plugins,
    presenceOf,
    dataDir: cfg.dataDir,
    server: (admin) => [
      { name: "version", text: cfg.version },
      { name: "running for", text: span(process.uptime() * 1000) },
      { name: "address", text: cfg.publicUrl ?? "not set (public-url)" },
      { name: "signing in", text: sso ? `password or SSO, ${cfg.defaultLogin === "sso" ? "SSO" : "password"} first` : "password" },
      { name: "SSH", text: cfg.sshPort ? [`port ${cfg.sshPort}`, hostFingerprint()].filter(Boolean).join(", ") : "off" },
      { name: "biggest file", text: bytes(cfg.maxUploadBytes) },
      { name: "files are kept", text: cfg.fileRetentionDays ? `${cfg.fileRetentionDays} days` : "forever" },
      { name: "GIF search", text: giphy ? "on" : "off" },
      ...(admin
        ? [
            ...(cfg.oidc ? [{ name: "SSO provider", text: cfg.oidc.issuer }] : []),
            { name: "GitHub plugins", text: cfg.pluginRunner ? "possible" : "not set up" },
            { name: "/export", text: cfg.allowExport ? "allowed" : "turned off" },
          ]
        : []),
    ],
  });

  async function detailsRoute(auth: AuthedDevice, kind: string, name: string): Promise<DetailRow[]> {
    const me = auth.user;
    if ((kind === "plugin" || kind === "connector") && !me.isAdmin) throw new HttpError(403, `Only admins can see ${kind}s`);
    if (kind === "server") return details.server(me);
    const rows = kind === "conversation" ? details.conversation(Number(name), me) : kind === "user" ? details.user(name, me) : kind === "plugin" ? await details.plugin(name, pluginUser(auth)) : details.connector(name, me);
    if (!rows) throw new HttpError(404, kind === "conversation" ? "No such conversation" : `No ${kind} named ${name.slice(0, 40)}`);
    return rows;
  }

  function makeSshCode(req: http.IncomingMessage, auth: AuthedDevice): SshCode {
    if (!cfg.sshPort) throw new HttpError(409, "SSH is turned off on this server (SSH_PORT)");
    // Or a borrowed machine could go on signing in after you left.
    if (store.deviceKind(auth.deviceId) === "ssh") throw new HttpError(409, "You're in an SSH session. Ask for a code on your own device or in the web app.");
    for (const [k, c] of sshCodes) if (c.userId === auth.user.id || c.expires < Date.now()) sshCodes.delete(k);
    const code = newInviteCode(2);
    sshCodes.set(sha256(normalizeInvite(code)), { userId: auth.user.id, deviceId: auth.deviceId, ssoVerified: auth.ssoVerified, expires: Date.now() + SSH_CODE_MINUTES * 60_000 });
    log(`ssh code: for ${auth.user.username}`);
    return { code, minutes: SSH_CODE_MINUTES, command: `ssh -p ${cfg.sshPort} ${new URL(cfg.publicUrl ?? baseFrom(req.headers.host)).hostname}`, fingerprint: hostFingerprint() };
  }

  async function useSshCode(req: http.IncomingMessage): Promise<LoginResponse> {
    if (!overSsh(req)) throw new HttpError(403, "These codes only work over SSH");
    const { code } = await readJson(req);
    const ip = ipOf(req);
    if (perIp.blocked(ip)) throw new HttpError(429, "Too many failed logins. Try again in 15 minutes.");
    const key = sha256(normalizeInvite(String(code ?? "")));
    const found = sshCodes.get(key);
    sshCodes.delete(key);
    const user = found && found.expires > Date.now() && store.deviceKind(found.deviceId) ? store.getUserById(found.userId) : null;
    if (!found || !user) {
      perIp.fail(ip);
      log(`login failed: ssh code from ${ip}`);
      throw new HttpError(401, "That code is wrong, used or too old. /ssh in the chat makes a new one.");
    }
    emit(user.id, { type: "notice", text: `Your code from /ssh was just used to sign in over SSH, from ${ip}. If that wasn't you, ask an admin for /users reset ${user.username}` });
    return issueToken(user, `ssh ${ip}`, ip, "code", found.ssoVerified);
  }

  async function ssoPoll(req: http.IncomingMessage): Promise<SsoPollResponse> {
    const { handle } = await readJson(req);
    if (typeof handle !== "string") throw new HttpError(400, "Expected handle");
    const r = await sso!.poll(handle);
    if (r.status === "pending") return r;
    const { claims } = r;
    const claimed = typeof claims[cfg.oidc!.usernameClaim] === "string" ? normalizeUsername(String(claims[cfg.oidc!.usernameClaim])) : "";
    let user = store.getUserBySsoSubject(claims.sub);
    if (!store.hasPeople()) throw new HttpError(409, NEW_SERVER); // or they'd get an account, but there'd be no admin
    if (!user && claimed) {
      const byName = store.getUserByName(claimed);
      if (byName?.bot) throw new HttpError(403, `${claimed} is a bot here, so you can't sign in with that name. Ask an admin.`);
      if (byName && byName.ssoSubject && byName.ssoSubject !== claims.sub) throw new HttpError(403, `${claimed} is linked to another SSO account`);
      if (byName) {
        user = store.getUserById(byName.id);
        log(`sso: linked ${claimed} to subject ${claims.sub}`);
      } else if (cfg.oidc!.autoCreate && USERNAME_RE.test(claimed)) {
        user = store.createUser(claimed).user;
        log(`sso: created ${claimed}`);
      }
    }
    if (!user) throw new HttpError(403, `No /dev/x account for ${claimed || claims.sub}. Ask an admin to create "${claimed || "<username>"}".`);
    store.setSso(user.id, claims.iss, claims.sub);
    return issueToken(user, r.deviceName, ipOf(req), "sso");
  }

  async function upload(req: http.IncomingMessage, url: URL, auth: AuthedDevice): Promise<unknown> {
    const conversationId = Number(url.searchParams.get("conversation"));
    const name = cleanFileName(url.searchParams.get("name") ?? "");
    if (!Number.isInteger(conversationId) || !store.isMember(conversationId, auth.user.id)) throw new HttpError(404, "No such conversation");
    botMayPost(auth.user);
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > cfg.maxUploadBytes) throw new HttpError(413, `Too large (limit ${formatBytes(cfg.maxUploadBytes)})`);
    const id = newFileId();
    let size: number;
    try {
      size = await saveUpload(req, fileDir, id, name, cfg.maxUploadBytes);
    } catch (err) {
      if (err instanceof TooLarge) throw new HttpError(413, `Too large (limit ${formatBytes(cfg.maxUploadBytes)})`);
      throw err;
    }
    if (exporting.closed) {
      removeFile(fileDir, id);
      throw new HttpError(409, exporting.closed); // it began while this came in
    }
    store.createFile({ id, userId: auth.user.id, name, size, contentType: contentTypeFor(name) });
    beforePost(conversationId, auth.user, "");
    const message = store.attachFile(id, conversationId, auth.user.id, `📎 ${name} (${formatBytes(size)})`, { team: connectors.staysHere(conversationId, auth.user, false) });
    publish(conversationId, message);
    log(`upload: ${auth.user.username} → ${name} (${formatBytes(size)}) in conversation ${conversationId}`);
    return { message };
  }

  /** Who is asking, for plugins: from the session, never from what the client sends. */
  const pluginUser = (auth: AuthedDevice): PluginUser => {
    const { username = auth.user.username, ssoIssuer = null, ssoSubject = null } = store.getUserById(auth.user.id) ?? {}; // null: deleted a moment ago
    const sso = ssoIssuer && ssoSubject ? { issuer: ssoIssuer, subject: ssoSubject } : null;
    return { username, ssoVerified: auth.ssoVerified && sso !== null, sso };
  };

  /** Sends this person's sessions the plugin commands they have now. */
  const tellCommands = (user: PluginUser) => {
    const who = JSON.stringify(user);
    for (const set of clients.values()) for (const c of set) if (c.auth.user.username === user.username && JSON.stringify(pluginUser(c.auth)) === who) sendTo(c, { type: "commands", things: plugins.commands(user) });
  };

  /** Looks for changed plugin commands in the background, and tells this person's sessions if there are any. */
  const updateCommands = (user: PluginUser, maxAge?: number): Promise<void> =>
    plugins.update(user, maxAge).then(
      (changed) => {
        if (changed) tellCommands(user);
      },
      (err: Error) => log(`plugins: ${err.stack ?? err}`),
    );

  /** A command that isn't the chat's own: a plugin's, if one has it. */
  async function runCommand(req: http.IncomingMessage, auth: AuthedDevice): Promise<PluginAnswer> {
    const asked = await readJson(req);
    if (typeof asked.thing !== "string" || (asked.action !== null && typeof asked.action !== "string") || typeof asked.text !== "string" || asked.text.length > MAX_BODY) throw new HttpError(400, "Expected thing, action and text");
    let { action, text } = asked as { action: string | null; text: string };
    const key = String(auth.user.id);
    if (runs.blocked(key)) throw new HttpError(429, `Too many commands (limit ${RUNS_PER_MINUTE} a minute)`);
    runs.fail(key);
    const found = await plugins.find(asked.thing);
    if (!found) throw new HttpError(404, `Unknown command /${asked.thing.slice(0, 40)}. Try /help`);
    const { plugin, thing } = found;
    // Here, not only in the suggestions: whoever may not use it can't, whatever their client sends.
    if (!store.mayUse(plugin.id, thing, auth.user.username)) throw new HttpError(403, `You don't have access to /${thing}. An admin can give it to you.`);
    const user = pluginUser(auth);
    // The client answers these itself, unless it doesn't know the command yet.
    if (action === "help" || action === "yes") throw new HttpError(422, `${plugin.name} isn't answering right now, so there's no help for /${thing}.`);
    if (action !== null && !plugins.commands(user).some((t) => t.name === thing)) {
      const meant = plugins.unlisted(plugin, thing, action, text);
      if (meant) ({ action, text } = meant);
      else if (!THING_RE.test(action)) throw new HttpError(502, `${plugin.name} isn't answering right now. Try again later.`);
    }
    if (action !== null && !THING_RE.test(action)) throw new HttpError(422, `/${thing} can't “${action.slice(0, 40)}”`);
    let answer;
    try {
      answer = await plugins.run(plugin, user, { thing, action, text });
    } catch (err) {
      if (!(err instanceof PluginError)) throw err;
      const maybe = "It may still have done it, so check before you try again.";
      const say = {
        unreachable: `${plugin.name} isn't answering right now. Try again later.`,
        refused: `${plugin.name} doesn't accept requests from this server. Please tell an admin.`,
        busy: `${plugin.name} is busy. Try again in a moment.`,
        timeout: `${plugin.name} took too long to answer. ${maybe}`,
        lost: `The connection to ${plugin.name} broke. ${maybe}`,
        setup: `${plugin.name} isn't set up yet. Please tell an admin.`,
        unavailable: `${plugin.name} can't run right now. Please tell an admin.`,
        full: "Plugins are using all the memory they have right now. Try again in a moment.",
        memory: `${plugin.name} used too much memory and was stopped. ${maybe}`,
        crashed: `${plugin.name} stopped with an error. ${maybe} Please tell an admin.`,
        invalid: `${plugin.name} gave an answer the chat can't use. ${maybe} Please tell an admin.`,
      };
      throw new HttpError(err.kind === "timeout" ? 504 : err.kind === "full" ? 503 : 502, say[err.kind]);
    }
    if ("error" in answer) throw new HttpError(422, answer.error);
    const id = randomBytes(16).toString("base64url");
    answers.set(id, { deviceId: auth.deviceId, plugin: plugin.name, pluginId: plugin.id, command: answer.private ? "" : ["/" + thing, action, text].filter(Boolean).join(" "), answer: answer.private ? null : answer, at: Date.now() });
    for (const [old, a] of answers) if (answers.size > MAX_ANSWERS || Date.now() - a.at > ANSWER_MS) answers.delete(old);
      else break;
    return { answer: id, ...answer };
  }

  /** Posts an answer (/post): our copy of it, so nobody can change what the plugin said. */
  async function postAnswer(req: http.IncomingMessage, auth: AuthedDevice): Promise<{ message: Message }> {
    const { answer: id, conversationId } = await readJson(req);
    const kept = typeof id === "string" ? answers.get(id) : undefined;
    if (!kept || kept.deviceId !== auth.deviceId || Date.now() - kept.at > ANSWER_MS) throw new HttpError(410, "That answer can't be posted anymore. Use the command again, then /post");
    if (!kept.answer) throw new HttpError(403, `${kept.plugin} marked this answer as private, so it can't be posted`);
    if (typeof conversationId !== "number" || !store.isMember(conversationId, auth.user.id)) throw new HttpError(404, "No such conversation");
    answers.delete(id as string);
    beforePost(conversationId, auth.user, ""); // reopens an archived thread; the text mentions nobody
    const names = store.accounts().map((u) => u.username);
    // What the plugin may link to now, which may have changed since.
    const links = postedLinks(kept.answer.links, store.listPlugins().find((p) => p.id === kept.pluginId)?.links ?? [], names);
    const body = postedBody({ ...kept.answer, links }, kept.command, names);
    const urls = links.map((l) => l.url).filter((url) => schemeOf(url) && body.includes(url));
    const message = store.addMessage(conversationId, auth.user.id, body, "text", kept.answer.plugin, { from: kept.pluginId, urls });
    publish(conversationId, message);
    return { message };
  }

  /** Ends a user's connections: 4001 = signed out; anything else makes the client reconnect. */
  const closeUser = (userId: number, code: number, reason: string) => {
    for (const c of [...(clients.get(userId) ?? [])]) c.ws.close(code, reason);
  };

  /** The bot named in a URL. */
  const namedBot = (encoded: string) => {
    let name = "";
    try {
      name = normalizeUsername(decodeURIComponent(encoded));
    } catch {
      /* not a name */
    }
    const bot = store.getUserByName(name);
    if (!bot?.bot || bot.connector) throw new HttpError(404, `No bot named ${name}`);
    return bot;
  };

  /** Removes an account and tells everyone. */
  const removeAccount = (user: User) => {
    const conversations = store.listConversations(user.id).map((c) => c.id);
    store.deleteUser(user.id);
    closeUser(user.id, 4001, "Signed out");
    for (const id of conversations) pushConversation(id);
    emitAll({ type: "userRemoved", username: user.username });
  };

  /** Bots, for admins (/bots in the chat). */
  async function adminBots(req: http.IncomingMessage, res: http.ServerResponse, method: string, p: string, me: User): Promise<void> {
    if (!me.isAdmin) throw new HttpError(403, "Only admins can manage bots");
    if (p === "/api/admin/bots" && method === "GET") {
      return send(res, 200, { bots: store.listBots().map(({ id, ...b }): BotInfo => ({ ...b, presence: presenceOf(id) })) });
    }
    if (p === "/api/admin/bots" && method === "POST") {
      const username = newUsername((await readJson(req)).username);
      const { token } = store.createBot(username);
      log(`admin: ${me.username} created bot ${username}`);
      emitAll({ type: "presence", username, presence: "offline", bot: true });
      return send(res, 200, { username, token });
    }
    const m = /^\/api\/admin\/bots\/([^/]+)(?:\/(token|access))?$/.exec(p);
    if (!m || method !== (m[2] ? "POST" : "DELETE")) throw new HttpError(404, "Not found");
    const bot = namedBot(m[1]!);
    if (m[2] === "access") {
      const { conversationId, all } = await readJson(req);
      const id = Number(conversationId);
      if (typeof all !== "boolean") throw new HttpError(400, "Expected conversationId and all");
      if (!store.isMember(id, me.id)) throw new HttpError(404, "No such conversation");
      if (!store.isMember(id, bot.id)) throw new HttpError(409, `${bot.username} isn't in this conversation. Add it with /invite @${bot.username}`);
      if (store.conversationType(id) === "dm" || store.parentOf(id) !== null) throw new HttpError(400, "A bot always gets every message in a dm or a thread. /bots remove takes it out of a thread");
      // Everyone in the conversation should know who reads along.
      if (store.setReadsAll(id, bot.id, all)) {
        log(`admin: ${me.username} set ${bot.username} to ${all ? "all messages" : "mentions only"} in conversation ${id}`);
        publish(id, store.addSystemMessage(id, all ? `${me.username} lets the bot ${bot.username} read every message here from now on` : `${me.username} limits the bot ${bot.username} to messages that mention it`));
        pushConversation(id);
        if (all) joinThreads(id, bot, me);
      }
      if (!all && store.readsAll(id, bot.id)) throw new HttpError(409, `${bot.username} still gets every message here. To change that: /${store.conversationType(id)}s set bots mentions`);
      return send(res, 200, { username: bot.username, all });
    }
    log(`admin: ${me.username} ${m[2] ? "replaced the token of" : "deleted"} bot ${bot.username}`);
    if (m[2] === "token") {
      const token = store.newBotToken(bot.id);
      send(res, 200, { username: bot.username, token });
      return closeUser(bot.id, 4001, "Signed out");
    }
    removeAccount(bot);
    return send(res, 200, { username: bot.username });
  }

  /** Plugins, for admins (/plugins in the chat). */
  /** Everyone who's here gets a plugin's change without waiting for their next command. */
  function pluginsChanged(maxAge = 1_000): void {
    const people = new Map<string, PluginUser>();
    for (const set of clients.values()) for (const c of set) if (!c.auth.user.bot) people.set(JSON.stringify(pluginUser(c.auth)), pluginUser(c.auth));
    for (const user of people.values()) tellCommands(user), void updateCommands(user, maxAge);
  }

  /** Asks a plugin that just got its secret until it answers, then tells the admin who's waiting for it. */
  function watchPlugin(id: number, userId: number): void {
    clearTimeout(watching.get(id));
    const every = opts.pluginLimits?.watchEveryMs ?? 4_000;
    const until = Date.now() + (opts.pluginLimits?.watchMs ?? 10 * 60_000);
    const wait = () => {
      const timer = setTimeout(() => void look().catch((err: Error) => log(`plugins: ${err.stack ?? err}`)), every);
      timer.unref();
      watching.set(id, timer);
      const look = async () => {
        const mine = () => watching.get(id) === timer; // no: it got another secret, was refreshed by hand, or we're closing
        const now = () => store.listPlugins().find((p) => p.id === id);
        const plugin = now();
        if (!plugin?.enabled) return void (mine() && watching.delete(id));
        let problem = "";
        try {
          await plugins.refresh(plugin);
        } catch (err) {
          if (!(err instanceof PluginError)) throw err;
          problem = err.message;
        }
        if (!mine()) return;
        const p = now();
        if (problem && p && Date.now() < until) return wait();
        watching.delete(id);
        if (!p) return;
        if (!problem) pluginsChanged(0);
        log(`plugin ${p.name}: ${problem ? `gave up waiting: ${problem}` : "connected"}`);
        emit(userId, {
          type: "notice",
          text: problem
            ? `${p.name} didn't answer: ${problem}. When that's fixed: /plugins refresh ${p.name}`
            : `${p.name} is connected${p.things.length ? `: ${p.things.map((c) => `/${c}`).join(", ")}` : ", but it has no commands yet"}`,
        });
      };
    };
    wait();
  }

  /** What went wrong with GitHub or an approval is for the admin to read. */
  async function github<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (err) {
      if (err instanceof GithubError) throw new HttpError(422, err.message);
      throw err;
    }
  }

  async function adminPlugins(req: http.IncomingMessage, res: http.ServerResponse, method: string, url: URL, me: User): Promise<void> {
    if (!me.isAdmin) throw new HttpError(403, "Only admins can manage plugins");
    const p = url.pathname;
    const address = async () => {
      try {
        return pluginUrl(String((await readJson(req)).url ?? ""));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, (err as Error).message);
      }
    };
    if (p === "/api/admin/plugins" && method === "GET") return send(res, 200, { plugins: await plugins.info(undefined, url.searchParams.has("quick")) });
    if (p === "/api/admin/plugins" && method === "POST") {
      const body = await readJson(req);
      const name = String(body.name ?? "").toLowerCase();
      if (!PLUGIN_NAME_RE.test(name)) throw new HttpError(400, "Plugin names are 2–24 characters: a-z, 0-9 and -, a letter first");
      let to: string;
      try {
        to = pluginUrl(String(body.url ?? ""));
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
      if (store.getPlugin(name)) throw new HttpError(409, `There's already a plugin named ${name}`);
      const plugin = store.addPlugin(name, to, newKeyId());
      log(`admin: ${me.username} added the plugin ${name} at ${plugin.url}`);
      watchPlugin(plugin.id, me.id);
      return send(res, 200, { name, secret: secretOf(cfg.key, plugin.keyId), watching: true });
    }
    if (p === "/api/admin/plugins/install" && method === "POST") {
      const { url: from, token } = await readJson(req);
      return send(res, 200, { approval: await github(() => installed.install(me.id, String(from ?? ""), typeof token === "string" && token.trim() ? token.trim() : null)) });
    }
    if (p === "/api/admin/plugins/access" && method === "POST") {
      const { target, who } = await readJson(req);
      const typed = String(target ?? "").toLowerCase();
      const command = typed.startsWith("/") ? ([typed.slice(1), `${typed.slice(1)}s`].find((c) => store.pluginFor(c)) ?? "") : "";
      const plugin = typed.startsWith("/") ? store.pluginFor(command) : store.getPlugin(typed);
      if (!plugin) throw new HttpError(404, typed.startsWith("/") ? `No plugin has the command ${typed.slice(0, 40)}. See /plugins` : `No plugin named ${typed.slice(0, 40)}. For a command, type it with its slash: /plugins access /lookup @mary`);
      if (!Array.isArray(who) || !who.length || who.length > 500 || !who.every((w) => typeof w === "string")) throw new HttpError(400, "Expected who: everyone, admins or @names");
      const names = new Set((who as string[]).map((w) => w.toLowerCase()));
      const everyone = names.delete("everyone");
      const admins = names.delete("admins");
      if (everyone && (admins || names.size)) throw new HttpError(400, "Either everyone, or admins and @names");
      const userIds = [...names].map((n) => {
        const u = store.getUserByName(normalizeUsername(n));
        if (!u || u.bot) throw new HttpError(404, u ? `${u.username} is a bot: bots can't use plugins' commands` : `No user named ${n.slice(0, 40)}`);
        return u.id;
      });
      store.setPluginAccess(plugin.id, command, { everyone, admins, userIds });
      log(`admin: ${me.username}: ${command ? `/${command}` : `plugin ${plugin.name}`} is for ${[...(everyone ? ["everyone"] : []), ...(admins ? ["admins"] : []), ...names].join(", ")}`);
      const [info] = await plugins.info(plugin.name, true);
      send(res, 200, { plugin: info });
      return pluginsChanged();
    }
    if (p === "/api/admin/plugins/approve" && method === "POST") {
      const { id } = await readJson(req);
      const { plugin, approval: a } = await github(async () => installed.approve(me.id, String(id), me.username));
      log(`admin: ${me.username}: plugin ${plugin.name}: ${a.kind} github.com/${a.repo} ${a.sha}`);
      const [info] = await plugins.info(plugin.name);
      send(res, 200, { plugin: info });
      return pluginsChanged(0);
    }
    const m = /^\/api\/admin\/plugins\/([a-z0-9-]+)(?:\/(check|on|off|address|secret|rename|update|rollback|setting|token|links))?$/.exec(p);
    if (!m || method !== (m[2] ? "POST" : "DELETE")) throw new HttpError(404, "Not found");
    const plugin = store.getPlugin(m[1]!);
    if (!plugin) throw new HttpError(404, `No plugin named ${m[1]}. See /plugins`);
    const { id, name } = plugin;
    const action = m[2] ?? "delete";
    if (plugin.sha === null && ["update", "rollback", "setting", "token"].includes(action)) throw new HttpError(409, `${name} isn't from GitHub: it runs at ${plugin.url}`);
    if (plugin.sha !== null && action === "address") throw new HttpError(409, `${name} is from GitHub, so it has no address to change`);
    if (action === "links") {
      const { schemes } = await readJson(req);
      if (!Array.isArray(schemes) || schemes.length > 20 || !schemes.every((s) => typeof s === "string")) throw new HttpError(400, "Expected schemes, at most 20");
      const all = (schemes as string[]).map((typed) => {
        const scheme = linkScheme(typed);
        if (scheme) return scheme;
        const shown = cleanLine(typed, 40);
        if (/^https?(:|$)/i.test(typed)) throw new HttpError(400, "http and https always work, so leave them out");
        if (/^[a-z][a-z0-9+.-]{1,31}(:\/{0,2})?$/i.test(typed)) throw new HttpError(403, `${shown} links are never allowed: they can run code, or open files and pages on people's own devices`);
        throw new HttpError(400, `${shown} isn't the start of a link. Type only what's before the colon, like rustdesk`);
      });
      store.setPluginLinks(id, [...new Set(all)].sort());
      log(`admin: ${me.username}: plugin ${name} may link to ${["http", "https", ...new Set(all)].join(", ")}`);
      const [info] = await plugins.info(name, true);
      return send(res, 200, { plugin: info });
    }
    if (action === "update") return send(res, 200, { approval: await github(() => installed.update(me.id, plugin)) });
    if (action === "rollback") return send(res, 200, { approval: await github(async () => installed.rollback(me.id, plugin)) });
    if (action === "setting" || action === "token") {
      const body = await readJson(req);
      const value = typeof body.value === "string" ? body.value.trim() : null;
      if (action === "token" ? !value : value === "") throw new HttpError(400, "Expected a value");
      if (value && value.length > 4_000) throw new HttpError(400, "That's too long (limit 4000 characters)");
      if (action === "token") installed.setToken(id, value!);
      else {
        const defs = store.repoPlugin(id)!.manifest.settings;
        const known = defs.map((s) => s.name);
        if (!known.includes(String(body.name))) throw new HttpError(404, `${name} has no setting ${String(body.name).slice(0, 40)}. ${known.length ? `It has ${known.join(", ")}` : "It has none"}`);
        const { choices } = defs.find((s) => s.name === body.name)!;
        if (value !== null && choices && !choices.includes(value)) throw new HttpError(400, `${String(body.name)} can be ${choices.join(", ")}`);
        installed.setSetting(id, String(body.name), value);
      }
      log(`admin: ${me.username}: plugin ${name}: ${value === null ? "removed" : "set"} ${action === "token" ? "its GitHub token" : String(body.name)}`); // never the value
      const [info] = await plugins.info(name, action === "token");
      send(res, 200, { plugin: info });
      return pluginsChanged(0);
    }
    const change = action === "address" ? { url: await address() } : action === "secret" ? { keyId: newKeyId() } : action === "on" || action === "off" ? { enabled: action === "on" } : null;
    if (action === "rename") {
      const to = String((await readJson(req)).name ?? "").toLowerCase();
      if (!PLUGIN_NAME_RE.test(to)) throw new HttpError(400, "Plugin names are 2–24 characters: a-z, 0-9 and -, a letter first");
      if (to !== name && store.getPlugin(to)) throw new HttpError(409, `There's already a plugin named ${to}`);
      store.updatePlugin(id, { name: to });
      log(`admin: ${me.username} renamed the plugin ${name} to ${to}`);
      send(res, 200, { name: to });
      return pluginsChanged();
    }
    const had = store.listPlugins().find((p) => p.id === id)?.things ?? [];
    if (change) store.updatePlugin(id, change);
    if (action === "delete") store.deletePlugin(id);
    if (plugin.sha !== null && (action === "delete" || action === "off")) await installed.stop(id);
    if (action !== "check") log(`admin: ${me.username}: plugin ${name}: ${action}${change?.url ? ` ${change.url}` : ""}`);
    // With a new secret it can't answer yet, so there's no point in checking it.
    const [info] = action === "delete" ? [] : await plugins.info(name, action === "secret");
    // One from GitHub gets its new secret from us.
    if (action === "secret" && plugin.sha !== null) return send(res, 200, { name });
    if (action === "secret" && plugin.enabled) watchPlugin(id, me.id);
    else if (action === "check" && info && !info.problem) clearTimeout(watching.get(id)), watching.delete(id);
    const has = info?.commands ?? [];
    const news = action === "check" ? { added: has.filter((c) => !had.includes(c)), removed: had.filter((c) => !has.includes(c)) } : {};
    send(res, 200, action === "secret" ? { name, secret: secretOf(cfg.key, change!.keyId!), watching: plugin.enabled } : action === "delete" ? { name } : { plugin: info, ...news });
    if (action !== "secret") pluginsChanged(action === "check" ? 0 : undefined);
  }

  /** Makes, changes (PUT) or deletes a theme. Everyone can make them and use each other's. */
  async function themes(req: http.IncomingMessage, res: http.ServerResponse, method: string, name: string, me: User): Promise<void> {
    const all = store.listThemes();
    const old = all.find((t) => t.name === name);
    if (old && old.by !== me.username && !me.isAdmin) throw new HttpError(403, `${name} is ${old.by ? `${old.by}'s` : "someone else's"}. Make your own from it: /themes create mine ${name}`);
    if (method === "DELETE") {
      if (!old) throw new HttpError(404, `No theme ${name} on this server. The ones that come with /dev/x stay`);
      store.deleteTheme(name);
    } else {
      const { theme, isNew } = await readJson(req);
      const r = ThemeSchema.safeParse(theme);
      if (!r.success || !THEME_NAME.test(name)) throw new HttpError(400, "That isn't a theme");
      if (isTheme(name)) throw new HttpError(409, `${name} comes with /dev/x. Give yours another name`);
      if (isNew && old) throw new HttpError(409, `There's a theme ${name} already`);
      if (!isNew && !old) throw new HttpError(404, `No theme ${name}`);
      if (!old && all.length >= MAX_THEMES) throw new HttpError(409, `There are ${MAX_THEMES} themes already. Delete one first`);
      store.saveTheme(name, { ...r.data, about: cleanLine(r.data.about, 60) }, me.id);
    }
    const now = store.listThemes();
    for (const set of clients.values()) for (const c of set) if (!c.auth.user.bot) sendTo(c, { type: "themes", themes: now });
    return send(res, 200, { themes: now });
  }

  /** Connectors, for admins (/connectors in the chat). */
  async function adminConnectors(req: http.IncomingMessage, res: http.ServerResponse, method: string, p: string, me: User): Promise<void> {
    if (!me.isAdmin) throw new HttpError(403, "Only admins can manage connectors");
    if (p === "/api/admin/connectors" && method === "GET") return send(res, 200, { connectors: connectors.list(me) });
    if (p === "/api/admin/connectors" && method === "POST") {
      const name = newUsername((await readJson(req)).name);
      const token = connectors.create(name);
      log(`admin: ${me.username} created connector ${name}`);
      return send(res, 200, { name, token });
    }
    const at = /^\/api\/admin\/conversations\/(\d+)\/connector$/.exec(p);
    if (at) {
      const id = Number(at[1]);
      if (method === "GET") return send(res, 200, { channel: connectors.info(id, me) });
      if (method === "DELETE") {
        const name = connectors.detach(id, me);
        log(`admin: ${me.username} took connector ${name} out of conversation ${id}`);
        return send(res, 200, { name });
      }
      const body = await readJson(req);
      if (method === "PUT") {
        const channel = connectors.attach(String(body.name ?? ""), id, me);
        log(`admin: ${me.username} put connector ${channel.connector} in conversation ${id}`);
        return send(res, 200, { channel });
      }
      if (method === "POST" && typeof body.plain === "boolean") {
        const channel = connectors.setPlain(id, body.plain, me);
        log(`admin: ${me.username}: connector ${channel.connector} in conversation ${id}: replies ${body.plain ? "direct" : "need a command"}`);
        return send(res, 200, { channel });
      }
      if (method === "POST") {
        const changes = body.settings && typeof body.settings === "object" ? (body.settings as Record<string, unknown>) : {};
        const channel = connectors.set(id, changes, me);
        log(`admin: ${me.username}: connector ${channel.connector} in conversation ${id}: changed ${Object.keys(changes).join(", ")}`); // never the values
        return send(res, 200, { channel });
      }
    }
    const m = /^\/api\/admin\/connectors\/([a-z0-9_.-]+)(\/token)?$/.exec(p);
    if (!m || method !== (m[2] ? "POST" : "DELETE")) throw new HttpError(404, "Not found");
    const name = m[1]!;
    const token = m[2] ? connectors.renewToken(name) : connectors.delete(name, me);
    log(`admin: ${me.username} ${m[2] ? "replaced the token of" : "deleted"} connector ${name}`);
    return send(res, 200, { name, ...(token ? { token } : {}) });
  }

  /** Deletes everything in a channel (/channels clear #name). GET: how much that is. */
  async function clearChannel(res: http.ServerResponse, method: string, id: number, me: User): Promise<void> {
    if (!me.isAdmin) throw new HttpError(403, "Only admins can clear a channel");
    if (store.conversationType(id) !== "channel") throw new HttpError(404, "No such channel");
    const size = store.channelSize(id);
    if (method === "GET") return send(res, 200, size);
    const { files, threads } = store.clearChannel(id);
    for (const file of files) removeFile(fileDir, file);
    log(`admin: ${me.username} cleared conversation ${id}: ${size.messages} messages, ${size.files} files, ${size.threads} threads`);
    for (const t of threads) for (const uid of t.members) emit(uid, { type: "removed", conversationId: t.id });
    pushConversation(id);
    return send(res, 200, size);
  }

  /** What bots read in a channel or group (/channels set bots all). */
  async function setBotMode(req: http.IncomingMessage, res: http.ServerResponse, id: number, me: User): Promise<void> {
    if (!me.isAdmin) throw new HttpError(403, "Only admins can change what bots read");
    const { mode } = await readJson(req);
    if (!(botModes as readonly unknown[]).includes(mode)) throw new HttpError(400, `Expected mode: ${botModes.join(", ")}`);
    if (!store.isMember(id, me.id)) throw new HttpError(404, "No such conversation");
    if (store.conversationType(id) === "dm" || store.parentOf(id) !== null) throw new HttpError(400, "A bot always gets every message in a dm or a thread");
    if (store.setBotMode(id, mode as BotMode)) {
      log(`admin: ${me.username} set bots to ${mode} in conversation ${id}`);
      pushConversation(id);
      // Everyone in the conversation should know who reads along.
      const what = { all: "lets bots read every message here from now on", mentions: "limits bots here to messages that mention them", auto: "lets bots read every message here only while one person is in it" };
      system(id, `${me.username} ${what[mode as BotMode]}`);
      if (mode === "all") for (const bot of store.botsReadingAll(id)) joinThreads(id, store.getUserById(bot)!, me);
    }
    return send(res, 200, { mode });
  }

  /** Checks the name of an account to create. */
  const newUsername = (typed: unknown): string => {
    const username = normalizeUsername(String(typed ?? ""));
    if (!USERNAME_RE.test(username)) throw new HttpError(400, "Usernames are 2–32 characters: a-z, 0-9, and . _ - (not first)");
    if (store.getUserByName(username)) throw new HttpError(409, `${username} already exists`);
    return username;
  };

  /** Account management for admins (/users in the chat). */
  async function adminUsers(req: http.IncomingMessage, res: http.ServerResponse, method: string, p: string, auth: AuthedDevice): Promise<void> {
    const me = auth.user;
    if (!me.isAdmin) throw new HttpError(403, "Only admins can manage users");
    if (p === "/api/admin/users" && method === "GET") {
      const users = store.listUsers().filter((u) => !u.bot).map(
        (u): AdminUser => ({
          username: u.username,
          isAdmin: u.isAdmin,
          sso: u.ssoSubject !== null,
          state: u.hasInvite && !u.passwordHash && !u.ssoSubject ? "invited" : "active",
          devices: u.devices,
          keys: u.keys,
          presence: presenceOf(u.id),
          lastSeenAt: u.lastSeenAt,
        }),
      );
      return send(res, 200, { users });
    }
    if (p === "/api/admin/users" && method === "POST") {
      const username = newUsername((await readJson(req)).username);
      const { user, invite } = store.createUser(username);
      log(`admin: ${me.username} created ${username}`);
      emitAll({ type: "presence", username, presence: "offline" });
      for (const c of store.listConversations(user.id)) pushConversation(c.id);
      return send(res, 200, { username, invite });
    }

    const m = /^\/api\/admin\/users\/([^/]+)(?:\/([a-z]+))?$/.exec(p);
    const action = method === "DELETE" && !m?.[2] ? "delete" : method === "POST" ? m?.[2] : undefined;
    if (!m || !action || !(action === "delete" || (userActions as readonly string[]).includes(action))) throw new HttpError(404, "Not found");
    let name: string;
    try {
      name = normalizeUsername(decodeURIComponent(m[1]!));
    } catch {
      throw new HttpError(400, "Bad username");
    }
    const user = store.getUserByName(name);
    if (!user) throw new HttpError(404, `No user named ${name}`);
    if (user.bot) throw new HttpError(409, `${user.username} is a ${user.connector ? "connector. Manage it with /connectors" : "bot. Manage it with /bots"}`);
    if ((action === "demote" || action === "delete") && user.isAdmin && store.listUsers().filter((u) => u.isAdmin).length === 1)
      throw new HttpError(409, `${user.username} is the only admin. Promote someone else first.`);
    log(`admin: ${me.username} ${action} ${user.username}`);
    switch (action) {
      case "reset": {
        const invite = store.resetUser(user.id);
        send(res, 200, { username: user.username, invite });
        return closeUser(user.id, 4001, "Signed out");
      }
      case "signout": {
        const devices = store.revokeAllDevices(user.id).length;
        send(res, 200, { username: user.username, devices });
        return closeUser(user.id, 4001, "Signed out");
      }
      case "promote":
      case "demote":
        store.setAdmin(user.id, action === "promote");
        send(res, 200, { username: user.username });
        if (user.isAdmin !== (action === "promote")) closeUser(user.id, 1012, "Account changed"); // reconnects with the new rights
        return;
      case "delete": {
        send(res, 200, { username: user.username });
        return removeAccount(user);
      }
    }
  }

  /** /settings */
  async function adminSettings(req: http.IncomingMessage, res: http.ServerResponse, method: string, me: User): Promise<void> {
    if (!me.isAdmin) throw new HttpError(403, "Only admins can see and change the settings");
    if (method === "GET") return send(res, 200, { settings: settings.list() });
    if (method !== "POST") throw new HttpError(404, "Not found");
    const { name, value } = await readJson(req);
    if (!serverSettings.some((s) => s.name === name) || (value !== null && typeof value !== "string")) throw new HttpError(400, "Expected the name of a setting, and value: text or null");
    let notes: string[];
    try {
      notes = settings.set(name as SettingName, value as string | null);
    } catch (err) {
      throw new HttpError(400, `${name}: ${(err as Error).message}`);
    }
    log(`admin: ${me.username} ${value === null ? "unset" : "set"} ${name}`);
    if (String(name).startsWith("sso-") && sso) {
      const problem = await sso.check();
      notes.push(problem ? `SSO doesn't work yet: ${problem}` : "SSO is on, and the provider answers.");
    }
    send(res, 200, { setting: settings.list().find((s) => s.name === name), notes });
  }

  /** /export: for admins to start and stop it, and for the new server with its code (through the client of who sets it up). */
  async function exportRoute(req: http.IncomingMessage, res: http.ServerResponse, method: string, m: RegExpExecArray): Promise<void> {
    const off = "/export is turned off on this server (ALLOW_EXPORT in its environment)";
    const code = req.headers["x-export-code"];
    if (typeof code === "string") {
      if (!cfg.allowExport) throw new HttpError(403, off);
      const ok = exporting.check(code, ipOf(req));
      if (ok === "blocked") throw new HttpError(429, "Too many wrong codes. Try again in 15 minutes.");
      if (!ok) throw new HttpError(401, "That's not the code from /export. An admin gets a new one there with /export yes");
      if (method === "POST" && m[1] === "done") {
        const { to } = await readJson(req);
        exporting.done(cleanLine(String(to ?? ""), 200) || "a new one");
        log(`export: done, everything is on ${exporting.status().to}`);
        emitAll({ type: "notice", text: exporting.closed! });
        return send(res, 200, exporting.status());
      }
      if (method !== "GET" || m[1] === "done") throw new HttpError(404, "Not found");
      if (!m[1]) {
        log(`export: snapshot for ${ipOf(req)}`);
        return send(res, 200, exporting.info());
      }
      if (!exporting.serve(m[2], res)) throw new HttpError(404, "It isn't there");
      return;
    }
    const me = bearer(req)?.user;
    if (!me) throw new HttpError(401, "Missing or invalid token. Sign in again: start devx");
    if (!me.isAdmin || m[1]) throw new HttpError(403, "Only admins can do that");
    if (method === "GET") return send(res, 200, exporting.status());
    if (method === "DELETE") {
      const was = exporting.closed;
      exporting.undo();
      if (was) {
        connectors.runBuiltin();
        log(`export: ${me.username} stopped it`);
        emitAll({ type: "notice", text: "This server isn't moving after all: everything works as before." });
      }
      return send(res, 200, exporting.status());
    }
    if (method !== "POST") throw new HttpError(404, "Not found");
    // Stopping one that had started still works, or the server would stay read-only.
    if (!cfg.allowExport) throw new HttpError(403, off);
    const first = !exporting.closed;
    const made = exporting.start();
    if (first) {
      builtin.close();
      emitAll({ type: "notice", text: `${me.username} is moving this server to a new one. Until that's done you can read here, but not write.` });
    }
    log(`export: ${me.username} made a code; this server is read-only now`);
    send(res, 200, { code: made });
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://devx");
    const p = url.pathname;
    const method = req.method ?? "GET";
    let m: RegExpExecArray | null;

    // ---- public
    if (method === "GET" && (p === "/" || p === "/install")) {
      const welcome = { base: baseFrom(req.headers.host), version: cfg.version, sshPort: cfg.sshPort, sso: sso !== null, ssoDefault: info().login === "sso", setup: !store.hasPeople() };
      const html = (req.headers.accept ?? "").includes("text/html");
      res.writeHead(200, { "content-type": `text/${html ? "html" : "plain"}; charset=utf-8`, "cache-control": "no-cache", vary: "Accept" });
      res.end(html ? welcomeHtml(welcome) : welcomeText(welcome));
      return;
    }
    if (method === "GET" && (m = /^\/docs(?:\/(plugins|connectors))?(\.md)?$/.exec(p))) {
      const about = (m[1] ?? "bots") as "bots" | "plugins" | "connectors";
      const file = path.join(repoRoot(), `${about.toUpperCase()}.md`);
      if (!fs.existsSync(file)) throw new HttpError(404, "The docs aren't included in this server");
      const text = docsText(fs.readFileSync(file, "utf8"), baseFrom(req.headers.host));
      const html = !m[2] && (req.headers.accept ?? "").includes("text/html");
      res.writeHead(200, { "content-type": `text/${html ? "html" : "markdown"}; charset=utf-8`, "cache-control": "no-cache", vary: "Accept" });
      res.end(html ? docsHtml(text, about) : text);
      return;
    }
    if (method === "GET" && p === "/changelog") {
      const file = path.join(repoRoot(), "CHANGELOG.md");
      if (!fs.existsSync(file)) throw new HttpError(404, "The changelog isn't included in this server");
      const markdown = fs.readFileSync(file, "utf8");
      const html = (req.headers.accept ?? "").includes("text/html");
      res.writeHead(200, { "content-type": `text/${html ? "html" : "plain"}; charset=utf-8`, "cache-control": "no-cache", vary: "Accept" });
      res.end(html ? changelogHtml(markdown) : markdown);
      return;
    }
    if (method === "GET" && (p === "/health" || p === "/api/info")) return send(res, 200, info());
    if ((m = /^\/f\/([^/]+)\/([^/]+)$/.exec(p)) && (method === "GET" || method === "HEAD")) {
      if (!serveFile(store, fileDir, m[1]!, m[2]!, req, res)) throw new HttpError(404, "No such file (or it expired)");
      return;
    }
    if (method === "GET" && p === "/install/devx.tgz") {
      if (!fs.existsSync(cfg.clientTarball)) throw new HttpError(404, "The client package wasn't built into this server (npm run pack:client)");
      res.writeHead(200, { "content-type": "application/gzip", "content-disposition": 'attachment; filename="devx.tgz"', "cache-control": "no-cache" });
      res.end(withServerUrl(fs.readFileSync(cfg.clientTarball), cfg.publicUrl ?? baseFrom(req.headers.host)));
      return;
    }
    if ((method === "GET" || method === "HEAD") && (m = /^\/webapp(?:\/([\w.-]*))?$/.exec(p))) {
      if (!web.serve(m[1] ?? "", req, res, url.searchParams.get("v"))) throw new HttpError(404, "The web app wasn't built into this server (npm run build)");
      return;
    }
    if (method === "POST" && p === "/api/setup") return sendSignIn(req, res, await setup(req));
    if (method === "POST" && p === "/api/ssh-code/use") return send(res, 200, await useSshCode(req));
    if (method === "POST" && p === "/api/login") return sendSignIn(req, res, await login(req));
    if (method === "POST" && p === "/api/sso/start") {
      if (!sso) throw new HttpError(404, "SSO isn't configured on this server");
      const { deviceName } = await readJson(req);
      return send(res, 200, await sso.start(typeof deviceName === "string" && deviceName ? deviceName.slice(0, 100) : "sso device"));
    }
    if (method === "POST" && p === "/api/sso/poll") {
      if (!sso) throw new HttpError(404, "SSO isn't configured on this server");
      return sendSignIn(req, res, await ssoPoll(req));
    }

    if ((m = /^\/api\/import(?:\/(.+))?$/.exec(p))) return importRoute(req, res, method, m[1] ?? "");
    if ((m = EXPORT_PATH.exec(p))) return exportRoute(req, res, method, m);

    // ---- everything below needs a device token
    const auth = bearer(req);
    if (!auth) throw new HttpError(401, "Missing or invalid token. Sign in again: start devx");
    const me = auth.user;
    if (p === "/api/connector" || p.startsWith("/api/connector/")) {
      if (!auth.connector) throw new HttpError(403, "That's for connectors. See /docs/connectors");
      if (exporting.closed) throw new HttpError(503, exporting.closed); // it tries again, which is right if this is undone
      const answer = await connectors.handle(req, method, url, me.id, () => readJson(req));
      return res.destroyed ? undefined : send(res, 200, answer);
    }
    if (auth.connector) throw new HttpError(403, "A connector can only use /api/connector. See /docs/connectors");
    if (me.bot && !BOT_PATHS.test(p)) throw new HttpError(403, "Bots can't do that");

    if (exporting.closed && method !== "GET" && p !== "/api/logout" && !p.startsWith("/api/devices/")) throw new HttpError(409, exporting.closed);

    if (method === "POST" && (p === "/upload" || p === "/api/upload")) return send(res, 200, await upload(req, url, auth));
    if (method === "GET" && p === "/api/me") return send(res, 200, { user: me, deviceId: auth.deviceId });
    if (method === "GET" && p === "/api/devices") return send(res, 200, { devices: store.listDevices(me.id, auth.deviceId) });
    if (method === "POST" && p === "/api/logout") {
      store.revokeDevice(me.id, auth.deviceId);
      if (cookieToken(req)) res.setHeader("set-cookie", sessionCookie(""));
      log(`logout: ${me.username} (device ${auth.deviceId})`);
      send(res, 200, { ok: true });
      app.disconnectDevice(auth.deviceId);
      return;
    }
    if (method === "DELETE" && (m = /^\/api\/devices\/(\d+)$/.exec(p))) {
      const id = Number(m[1]);
      if (!store.revokeDevice(me.id, id)) throw new HttpError(404, "No such device");
      log(`device revoked: ${me.username} device ${id}`);
      app.disconnectDevice(id);
      return send(res, 200, { ok: true });
    }
    if (method === "POST" && p === "/api/ssh-code") return send(res, 200, makeSshCode(req, auth));
    if (p === "/api/servers") {
      if (method === "GET") return send(res, 200, { servers: store.getServers(me.id) });
      if (method === "PUT") {
        const list = SavedServersSchema.safeParse((await readJson(req)).servers);
        if (!list.success) throw new HttpError(400, "Expected servers: up to 50, each with serverUrl and maybe name");
        store.setServers(me.id, list.data);
      } else if (method === "DELETE") store.setServers(me.id, null);
      else throw new HttpError(404, "Not found");
      return send(res, 200, { ok: true });
    }
    if (method === "GET" && p === "/api/keys") return send(res, 200, { keys: store.listSshKeys(me.id) });
    if (method === "POST" && p === "/api/keys") {
      const body = await readJson(req);
      let parsed;
      try {
        parsed = parsePublicKey(String(body.key ?? ""));
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
      try {
        const key = store.addSshKey(me.id, { ...parsed, name: String(body.name || parsed.comment || parsed.algo).slice(0, 100) }, auth.ssoVerified);
        log(`ssh key added: ${me.username} ${key.fingerprint}`);
        app.keyAdded(me.id, key);
        return send(res, 200, { key });
      } catch (err) {
        if (err instanceof StoreError) throw new HttpError(409, err.message);
        throw err;
      }
    }
    if (method === "DELETE" && (m = /^\/api\/keys\/(\d+)$/.exec(p))) {
      if (!store.deleteSshKey(me.id, Number(m[1]))) throw new HttpError(404, "No such key");
      return send(res, 200, { ok: true });
    }
    if (p === "/api/admin/users" || p.startsWith("/api/admin/users/")) return adminUsers(req, res, method, p, auth);
    if (p === "/api/admin/settings") return adminSettings(req, res, method, me);
    if (p === "/api/admin/bots" || p.startsWith("/api/admin/bots/")) return adminBots(req, res, method, p, me);
    if (p === "/api/admin/plugins" || p.startsWith("/api/admin/plugins/")) return adminPlugins(req, res, method, url, me);
    if ((method === "PUT" || method === "DELETE") && (m = /^\/api\/themes\/([a-z0-9-]{1,32})$/.exec(p))) return themes(req, res, method, m[1]!, me);
    if (p === "/api/admin/connectors" || p.startsWith("/api/admin/connectors/") || /^\/api\/admin\/conversations\/\d+\/connector$/.test(p)) return adminConnectors(req, res, method, p, me);
    if (method === "POST" && p === "/api/connectors/run") {
      const { conversationId, command, text, plain, sure } = await readJson(req);
      if (typeof conversationId !== "number" || typeof command !== "string" || typeof text !== "string") throw new HttpError(400, "Expected conversationId, command and text");
      const key = String(me.id);
      const limiter = plain === true ? plainRuns : runs;
      if (limiter.blocked(key)) throw new HttpError(429, plain === true ? `Too many messages (limit ${PLAIN_PER_MINUTE} a minute)` : `Too many commands (limit ${RUNS_PER_MINUTE} a minute)`);
      limiter.fail(key);
      return send(res, 200, await connectors.run(me, pluginUser(auth), conversationId, command, text, plain === true ? { sure: sure === true } : undefined));
    }
    if (method === "POST" && (m = /^\/api\/admin\/conversations\/(\d+)\/bots$/.exec(p))) return setBotMode(req, res, Number(m[1]), me);
    if ((method === "GET" || method === "POST") && (m = /^\/api\/admin\/conversations\/(\d+)\/clear$/.exec(p))) return clearChannel(res, method, Number(m[1]), me);
    if (method === "DELETE" && (m = /^\/api\/conversations\/(\d+)\/bots\/([^/]+)$/.exec(p))) {
      // Any member can take a bot out again: a private group may have no admin.
      const id = Number(m[1]);
      if (!store.isMember(id, me.id)) throw new HttpError(404, "No such conversation");
      const bot = namedBot(m[2]!);
      if (store.conversationType(id) === "dm" || !store.isMember(id, bot.id)) throw new HttpError(409, `${bot.username} isn't in this conversation`);
      removeFrom(id, bot.id);
      publish(id, store.addSystemMessage(id, `${me.username} removed the bot ${bot.username}`));
      pushConversation(id);
      return send(res, 200, { username: bot.username });
    }
    if (method === "GET" && p === "/api/conversations") return send(res, 200, { conversations: store.listConversations(me.id) });
    if (method === "GET" && p === "/api/commands") {
      // What's known, at once: a plugin that's slow or down delays nobody. What changed follows over the WebSocket.
      const user = pluginUser(auth);
      const update = updateCommands(user, url.searchParams.has("fresh") ? 1_000 : undefined);
      if (url.searchParams.has("fresh")) await update;
      return send(res, 200, { things: plugins.commands(user) });
    }
    if (method === "POST" && p === "/api/commands/run") return send(res, 200, await runCommand(req, auth));
    if (method === "POST" && p === "/api/commands/post") return send(res, 200, await postAnswer(req, auth));
    if (method === "GET" && (m = /^\/api\/details\/([a-z]+)$/.exec(p)) && (detailKinds as readonly string[]).includes(m[1]!)) return send(res, 200, { rows: await detailsRoute(auth, m[1]!, url.searchParams.get("name") ?? "") });
    if (method === "GET" && p === "/api/channels") return send(res, 200, { channels: store.listChannels(me.id).filter((c) => !me.bot || c.joined).map((c) => ({ ...c, online: store.memberIds(c.id).filter((id) => presenceOf(id) !== "offline").length })) });
    if (method === "GET" && p === "/api/users") return send(res, 200, { users: presenceList(me) });
    if (method === "GET" && p === "/api/gifs") {
      if (!giphy) throw new HttpError(404, "Searching GIFs isn't set up on this server (an admin can: /settings set giphy-key). A link works: /gif <GIPHY link>");
      const q = (url.searchParams.get("q") ?? "").trim();
      if (!q) throw new HttpError(400, "Expected q");
      try {
        return send(res, 200, { gifs: await giphy.search(q) });
      } catch (err) {
        if (err instanceof GiphyError) throw new HttpError(502, err.message);
        throw err;
      }
    }
    if (method === "GET" && (m = /^\/api\/gifs\/([A-Za-z0-9]{5,40})$/.exec(p))) {
      // For the web app: phones only talk to this server, not to GIPHY.
      let gif: Buffer;
      try {
        gif = await downloadGiphy(m[1]!, url.searchParams.get("size") === "preview" ? "preview" : "full", opts.fetch);
      } catch (err) {
        throw new HttpError(502, (err as Error).message);
      }
      res.writeHead(200, { "content-type": "image/gif", "content-length": gif.length, "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400" });
      res.end(gif);
      return;
    }
    if (method === "GET" && p === "/api/search") {
      const q = url.searchParams.get("q") ?? "";
      const conv = Number(url.searchParams.get("conversation") ?? 0) || undefined;
      return send(res, 200, { hits: store.search(me.id, q, { conversationId: conv, limit: Number(url.searchParams.get("limit") ?? 30) }) });
    }
    if (method === "POST" && (m = /^\/api\/conversations\/(\d+)\/messages$/.exec(p))) {
      // For scripts: echo "deploy done" | devx send "#it"
      const id = Number(m[1]);
      if (!store.isMember(id, me.id)) throw new HttpError(404, "No such conversation");
      const { body, ref } = await readJson(req);
      // The same post again: its sender never got our answer.
      const key = typeof ref === "string" && ref && ref.length <= 64 ? `${me.id}:${id}:${ref}` : null;
      const before = key && posted.get(key);
      if (before) return send(res, 200, { message: before });
      const text = typeof body === "string" ? body.replace(/\s+$/, "") : "";
      if (!text.trim() || text.length > MAX_BODY) throw new HttpError(400, `Message must be 1–${MAX_BODY} characters`);
      botMayPost(me);
      beforePost(id, me, text);
      const message = store.addMessage(id, me.id, text, "text", null, undefined, { team: connectors.staysHere(id, me, false) });
      if (key) {
        posted.set(key, message);
        if (posted.size > 1000) posted.delete(posted.keys().next().value!);
      }
      publish(id, message);
      return send(res, 200, { message });
    }
    if (method === "GET" && (m = /^\/api\/conversations\/(\d+)\/threads$/.exec(p))) {
      const id = Number(m[1]);
      if (!store.isMember(id, me.id)) throw new HttpError(404, "No such conversation");
      return send(res, 200, { threads: store.listThreads(id, me.id) });
    }
    if (method === "GET" && (m = /^\/api\/conversations\/(\d+)\/messages$/.exec(p))) {
      const id = Number(m[1]);
      if (!store.isMember(id, me.id)) throw new HttpError(404, "No such conversation");
      const before = url.searchParams.get("before");
      const limit = url.searchParams.get("limit");
      const out: HistoryResponse = store.history(id, { before: before ? Number(before) : undefined, limit: limit ? Number(limit) : undefined, bot: me.bot ? me.id : undefined });
      if (!me.bot && connectors.isHome(id)) out.lines = store.lines(id, me.id);
      return send(res, 200, out);
    }
    throw new HttpError(404, "Not found");
  }

  const server = http.createServer((req, res) => {
    route(req, res).finally(tellBotChanges).catch((err: unknown) => {
      if (err instanceof HttpError || err instanceof SsoError || err instanceof ConnectorError || err instanceof ImportError) {
        if (!res.headersSent) send(res, err.status, { error: err.message });
        req.resume();
        return;
      }
      log(`error: ${(err as Error).stack ?? err}`);
      if (!res.headersSent) send(res, 500, { error: "Internal error" });
    });
  });

  // ------------------------------------------------------------ websocket

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_JSON_BYTES });

  server.once("listening", () => {
    if (exporting.closed) log(`export: ${exporting.closed}`);
    else connectors.runBuiltin();
    if (!store.hasPeople()) log(`setup: nobody has an account yet. Add this server in /dev/x, or open /webapp, with this setup code: ${setupCode}`);
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://devx");
    const auth = url.pathname === "/ws" ? bearer(req) : null;
    if (!auth || auth.connector) {
      socket.write(`HTTP/1.1 ${auth ? "403 Forbidden" : url.pathname === "/ws" ? "401 Unauthorized" : "404 Not Found"}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnect(ws, auth));
  });

  function onConnect(ws: WebSocket, auth: AuthedDevice) {
    const client: Client = { ws, auth, alive: true, status: "online" };
    const me = auth.user;
    withPresence(me, () => {
      let set = clients.get(me.id);
      if (!set) clients.set(me.id, (set = new Set()));
      set.add(client);
    });
    log(`connected: ${me.username} (device ${auth.deviceId})`);

    const reply = (msg: ServerMessage) => sendTo(client, msg);
    reply({ type: "hello", protocol: PROTOCOL_VERSION, user: me, conversations: store.listConversations(me.id), users: presenceList(me), theme: store.getTheme(me.id), ...(me.bot ? {} : { themes: store.listThemes(), keys: store.getKeys(me.id) }), version: cfg.version, ...(me.isAdmin && !cfg.allowExport ? { export: false } : {}) });

    ws.on("pong", () => (client.alive = true));
    ws.on("message", (data) => {
      const msg = parseClientMessage(data.toString());
      if (!msg) return reply({ type: "error", message: "Invalid message" });
      try {
        try {
          handle(msg);
        } finally {
          tellBotChanges();
        }
      } catch (err) {
        if (err instanceof HttpError || err instanceof StoreError) return reply({ type: "error", message: err.message, ref: "ref" in msg ? msg.ref : undefined });
        log(`error handling ${msg.type} from ${me.username}: ${(err as Error).stack ?? err}`);
        reply({ type: "error", message: "Internal error" });
      }
    });
    ws.on("close", () => {
      withPresence(me, () => {
        const set = clients.get(me.id);
        set?.delete(client);
        if (set && !set.size) {
          clients.delete(me.id);
          connectors.leftTyping(me.id);
        }
      });
      log(`disconnected: ${me.username} (device ${auth.deviceId})`);
    });

    const fail = (message: string): never => {
      throw new HttpError(400, message);
    };
    const member = (conversationId: number) => {
      if (!store.isMember(conversationId, me.id)) fail("Not a member of that conversation");
      return store.conversationType(conversationId)!;
    };
    const resolveUsers = (names: string[]) =>
      names.map((n) => {
        const u = store.getUserByName(normalizeUsername(n));
        return (u?.connector ? null : u) ?? fail(`No user named ${normalizeUsername(n)}`);
      });

    function handle(msg: ClientMessage) {
      if (me.bot && !BOT_MESSAGES.has(msg.type)) return fail(`Bots can't do that (${msg.type})`);
      if (exporting.closed && !READING.has(msg.type)) return msg.type === "read" || msg.type === "close" || msg.type.startsWith("typing") || msg.type === "progress" ? undefined : fail(exporting.closed);
      switch (msg.type) {
        case "ping":
          return reply({ type: "pong" });

        case "send": {
          const body = msg.body.replace(/\s+$/, "");
          if (!body.trim()) return;
          member(msg.conversationId);
          botMayPost(me);
          beforePost(msg.conversationId, me, body);
          // Never outside, whatever is on there: a client that doesn't know about plain messages can't show that they'd leave.
          publish(msg.conversationId, store.addMessage(msg.conversationId, me.id, body, "text", null, undefined, { team: connectors.staysHere(msg.conversationId, me, msg.team) }));
          const command = msg.team || me.bot ? null : connectors.plainIn(msg.conversationId);
          if (command) reply({ type: "notice", text: `That stayed in the chat: only the people here see it. /${command} sends it. If you expected it to go out by itself, update your devx.` });
          return;
        }

        case "edit": {
          const m = store.getMessage(msg.messageId);
          if (!m || !store.isMember(m.conversationId, me.id)) return fail("No such message");
          if (m.kind !== "text" || m.username !== me.username) return fail("You can only edit your own text messages");
          if (m.plugin) return fail("A plugin's answer can't be edited");
          if (m.out) return fail("That went to someone outside, so it can't be changed anymore");
          const body = msg.body.replace(/\s+$/, "");
          if (!body.trim() || body === m.body) return;
          botMayPost(me);
          store.editMessage(m.id, body);
          publish(m.conversationId, store.getMessage(m.id)!);
          return;
        }

        case "delete": {
          // Looked up now, not at connect: the user may have been promoted or demoted since.
          if (!store.getUserById(me.id)?.isAdmin) return fail("Only admins can delete messages");
          const m = store.getMessage(msg.messageId);
          if (!m || !store.isMember(m.conversationId, me.id) || m.kind === "system") return fail("No such message");
          const own = m.username === me.username;
          for (const id of store.deleteMessage(m.id, own ? `${me.username} deleted their message` : `message from ${m.username} deleted by ${me.username}`)) removeFile(fileDir, id);
          log(`delete: ${me.username} deleted message ${m.id} from ${m.username} in conversation ${m.conversationId}`);
          publish(m.conversationId, store.getMessage(m.id)!);
          return;
        }

        case "read":
          if (store.isMember(msg.conversationId, me.id)) {
            store.markRead(msg.conversationId, me.id, msg.messageId);
            if (connectors.opened(msg.conversationId, me)) pushLine(msg.conversationId, me.id);
          }
          return;

        case "close": {
          const id = msg.conversationId;
          if (!store.isMember(id, me.id)) return;
          if (!store.isPassing(id, me.id)) return reply({ type: "conversation", conversation: store.getConversation(id, me.id)!, open: false });
          store.removeMember(id, me.id);
          emit(me.id, { type: "removed", conversationId: id });
          return pushConversation(id);
        }

        case "dm": {
          const [other] = resolveUsers([msg.username]);
          const { id, created } = store.getOrCreateDm(me.id, other!.id);
          reply({ type: "conversation", conversation: store.getConversation(id, me.id)!, open: true });
          if (created && other!.id !== me.id) emit(other!.id, { type: "conversation", conversation: store.getConversation(id, other!.id)!, open: false });
          return;
        }

        case "join": {
          const name = normalizeChannel(msg.name);
          if (!CHANNEL_RE.test(name)) fail("Channel names: up to 32 characters, a-z 0-9 _ -");
          let id = store.getChannelByName(name);
          if (id === null) {
            id = store.createChannel(name, me.id);
            pushConversation(id, client);
            system(id, `${me.username} created #${name}`);
          } else if (store.addMember(id, me.id)) {
            pushConversation(id, client);
            system(id, `${me.username} joined`);
          } else {
            reply({ type: "conversation", conversation: store.getConversation(id, me.id)!, open: true });
          }
          return;
        }

        case "group": {
          const name = msg.name.trim();
          if (!name || name.length > MAX_GROUP_NAME) fail(`Group names: 1–${MAX_GROUP_NAME} characters`);
          const others = resolveUsers(msg.usernames).filter((u) => u.id !== me.id);
          const id = store.createGroup(name, me.id, others.map((u) => u.id));
          pushConversation(id, client);
          system(id, `${me.username} created the group${others.length ? ` with ${named(others, id)}` : ""}`);
          return;
        }

        case "thread": {
          const type = member(msg.conversationId);
          const parent = msg.conversationId;
          if (type === "dm" || store.parentOf(parent) !== null) fail("Threads live in channels and groups");
          const name = msg.name.trim();
          if (!name || name.length > MAX_GROUP_NAME) fail(`Thread names: 1–${MAX_GROUP_NAME} characters`);
          let id = store.findThread(parent, name);
          if (id !== null) {
            const joined = store.addMember(id, me.id);
            if (joined && store.isOutsideThread(id)) store.setPassing(id, me.id, true);
            const news = connectors.opened(id, me);
            if (joined) pushConversation(id, client);
            else reply({ type: "conversation", conversation: store.getConversation(id, me.id)!, open: true });
            if (news) pushLine(id, me.id);
            return;
          }
          const bots = store.botsReadingAll(parent).map((b) => store.getUserById(b)!);
          id = store.createThread(parent, name, me.id, bots.map((b) => b.id));
          pushConversation(id, client);
          system(id, `${me.username} started this thread${bots.length ? ` with ${named(bots, id)}` : ""}`);
          system(parent, `${me.username} started a thread: ${name}   (see /threads)`);
          return;
        }

        case "archive": {
          member(msg.conversationId);
          if (store.parentOf(msg.conversationId) === null) fail("Only threads can be archived");
          if (store.isArchived(msg.conversationId)) return;
          system(msg.conversationId, `${me.username} archived this thread`);
          store.setArchived(msg.conversationId, true);
          connectors.archived(msg.conversationId, true, me);
          pushConversation(msg.conversationId);
          return;
        }

        case "invite": {
          const type = member(msg.conversationId);
          if (type === "dm") fail("You can't add people to a dm. Start a group: /groups create name @user");
          const parent = store.parentOf(msg.conversationId);
          const invited = resolveUsers(msg.usernames);
          const outside = parent === null ? undefined : invited.find((u) => !store.isMember(parent, u.id));
          if (outside) fail(`${outside.username} isn't in the channel or group this thread is in. Invite them there first`);
          const added = invited.filter((u) => store.addMember(msg.conversationId, u.id));
          if (!added.length) fail("They're already members");
          pushConversation(msg.conversationId);
          system(msg.conversationId, `${me.username} added ${named(added, msg.conversationId)}`);
          return;
        }

        case "leave": {
          const type = member(msg.conversationId);
          if (type === "dm") fail("You can't leave a dm (try /mute)");
          if (type === "channel" && !me.bot && store.getChannelByName("general") === msg.conversationId) fail("Everyone stays in #general (try /mute)");
          removeFrom(msg.conversationId, me.id);
          system(msg.conversationId, `${me.username} left`);
          pushConversation(msg.conversationId);
          return;
        }

        case "rename": {
          const type = member(msg.conversationId);
          if (type === "dm") fail("Dms don't have names");
          let name = msg.name.trim();
          if (type === "channel") {
            name = normalizeChannel(name);
            if (!CHANNEL_RE.test(name)) fail("Channel names: up to 32 characters, a-z 0-9 _ -");
            if (store.getChannelByName("general") === msg.conversationId) fail("#general keeps its name");
            if (store.getChannelByName(name) !== null) fail(`#${name} already exists`);
          } else if (!name || name.length > MAX_GROUP_NAME) fail(`Group names: 1–${MAX_GROUP_NAME} characters`);
          store.rename(msg.conversationId, name);
          connectors.renamed(msg.conversationId);
          pushConversation(msg.conversationId);
          system(msg.conversationId, `${me.username} renamed this to ${type === "channel" ? "#" : ""}${name}`);
          return;
        }

        case "topic": {
          member(msg.conversationId);
          const topic = msg.topic.trim() || null;
          store.setTopic(msg.conversationId, topic);
          pushConversation(msg.conversationId);
          system(msg.conversationId, topic ? `${me.username} set the topic: ${topic}` : `${me.username} cleared the topic`);
          return;
        }

        case "notify": {
          member(msg.conversationId);
          store.setNotify(msg.conversationId, me.id, msg.level);
          emit(me.id, { type: "conversation", conversation: store.getConversation(msg.conversationId, me.id)!, open: false });
          return;
        }

        case "keys":
          if (msg.conversationId !== undefined) member(msg.conversationId);
          return emit(me.id, { type: "keys", keys: store.changeKeys(me.id, String(msg.conversationId ?? "all"), msg.keys) });
        case "theme":
          store.setTheme(me.id, msg.theme);
          return emit(me.id, { type: "theme", theme: msg.theme });

        case "typing": {
          if (!store.isMember(msg.conversationId, me.id)) return;
          for (const uid of store.memberIds(msg.conversationId))
            if (uid !== me.id && !store.isBot(uid)) emit(uid, { type: "typing", conversationId: msg.conversationId, username: me.username });
          return;
        }

        case "typingOut":
          return connectors.typing(me, msg.conversationId, msg.on, msg.command, msg.plain);

        case "progress": {
          if (!me.bot) return fail("Only bots can do that");
          const key = String(me.id);
          if (!store.isMember(msg.conversationId, me.id) || (msg.text && botProgress.blocked(key))) return;
          botProgress.fail(key);
          for (const uid of store.memberIds(msg.conversationId)) if (!store.isBot(uid)) emit(uid, { type: "progress", conversationId: msg.conversationId, username: me.username, text: msg.text, writing: msg.writing });
          return;
        }

        case "presence":
          withPresence(me, () => (client.status = msg.status));
          return;

        case "catchup": {
          const bot = me.bot ? me.id : undefined;
          for (const { conversationId, after } of msg.conversations) {
            if (!store.isMember(conversationId, me.id)) continue;
            const { messages, more } = store.messagesAfter(conversationId, after, undefined, bot);
            if (messages.length || more) reply({ type: "history", conversationId, messages, more });
            if (more) continue; // they reload the conversation anyway
            if (!me.bot && connectors.isHome(conversationId)) reply({ type: "lines", conversationId, lines: store.lines(conversationId, me.id), all: true });
            const since = new Date(Date.now() - CATCHUP_EDITS_MS).toISOString();
            for (const message of store.changedSince(conversationId, after, since, bot)) reply({ type: "msg", message });
          }
          return;
        }
      }
    }
  }

  const heartbeat = setInterval(() => {
    for (const set of clients.values())
      for (const c of set) {
        // Dead connection, or its device was signed out (by devx-admin in another process).
        if (!c.alive || !store.deviceExists(c.auth.deviceId)) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        c.ws.ping();
      }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const app: App = {
    settings,
    readOnly: () => exporting.closed !== null,
    server,
    disconnectDevice(deviceId) {
      for (const set of clients.values()) for (const c of set) if (c.auth.deviceId === deviceId) c.ws.close(4001, "Signed out");
    },
    republish(messageId) {
      const message = store.getMessage(messageId);
      if (message) publish(message.conversationId, message);
    },
    headersFor: (ip) => ({ "x-devx-ip": ip, "x-devx-secret": proxySecret }),
    keyAdded(userId, key) {
      emit(userId, { type: "notice", text: `SSH key added to your account: ${key.name} (${key.fingerprint}). Not you? Ask an admin to reset your account.` });
    },
    close() {
      clearInterval(heartbeat);
      for (const t of watching.values()) clearTimeout(t);
      watching.clear();
      builtin.close();
      connectors.close();
      for (const set of clients.values()) for (const c of set) c.ws.terminate();
      wss.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return app;
}
