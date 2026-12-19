// HTTP calls to the server.
import fs from "node:fs";
import { Readable } from "node:stream";
import type { DetailKind, DetailRow } from "@devx/protocol";
import type { BotMode,
  AdminUser,
  BotInfo,
  ChannelInfo,
  ConnectorAnswer,
  ConnectorChannel,
  ConnectorInfo,
  SavedTheme,
  Theme,
  Conversation,
  Device,
  GifHit,
  HistoryResponse,
  LoginRequest,
  LoginResponse,
  Message,
  PluginAnswer,
  PluginApproval, PluginInfo,
  PluginThing,
  Presence,
  SearchHit,
  SavedServer,
  ServerInfo,
  SshCode,
  ExportStatus,
  ServerSetting,
  SettingName,
  SetupRequest,
  SshKey,
  SsoPollResponse,
  SsoStartResponse,
  ThreadInfo,
  User,
  UserAction,
} from "@devx/protocol";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class Api {
  constructor(
    readonly serverUrl: string,
    private readonly token?: string,
    private readonly headers: Record<string, string> = {},
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, raw?: { body: NonNullable<RequestInit["body"]>; length: number; timeoutMs: number }, timeoutMs = 15_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(new URL(path, this.serverUrl), {
        method,
        headers: {
          ...this.headers,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(raw ? { "content-type": "application/octet-stream", "content-length": String(raw.length) } : {}),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: raw ? raw.body : body !== undefined ? JSON.stringify(body) : undefined,
        // A /dev/x server never redirects these. Whoever does mustn't get the password or token sent along.
        redirect: "manual",
        signal: AbortSignal.timeout(raw?.timeoutMs ?? timeoutMs),
        ...(raw ? { duplex: "half" } : {}),
      } as RequestInit);
    } catch (err) {
      const cause = (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message;
      throw new ApiError(0, `Can't reach ${this.serverUrl} (${cause}). Are you connected to Pangolin?`);
    }
    this.checkAnswer(res);
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`);
    return data as T;
  }

  /** /dev/x always answers with JSON. A web page or a redirect is from something in front of it, or from another site. */
  private checkAnswer(res: Response): void {
    const moved = res.status >= 300 && res.status < 400;
    if (/json/.test(res.headers.get("content-type") ?? "") || !(moved || res.ok || res.status === 401 || res.status === 403)) return;
    const here = new URL(this.serverUrl);
    const location = res.headers.get("location");
    const to = location && URL.canParse(location, here.href) ? new URL(location, here) : null;
    if (to?.host === here.host && to.protocol !== here.protocol) throw new ApiError(0, `Use ${to.origin} instead`);
    if (res.ok) throw new ApiError(0, `${this.serverUrl} is a website, not a /dev/x server`);
    throw new ApiError(0, `${to && to.host !== here.host ? to.host : "Something"} asks for a sign-in before ${this.serverUrl} can be reached, and /dev/x can't pass that. If it's Pangolin: use the private address, or turn off authentication for this public one.`);
  }

  setup(req: SetupRequest) {
    return this.call<LoginResponse>("POST", "/api/setup", req);
  }
  login(req: LoginRequest) {
    return this.call<LoginResponse>("POST", "/api/login", req);
  }
  me() {
    return this.call<{ user: User; deviceId: number }>("GET", "/api/me");
  }
  devices() {
    return this.call<{ devices: Device[] }>("GET", "/api/devices");
  }
  revokeDevice(id: number) {
    return this.call<{ ok: true }>("DELETE", `/api/devices/${id}`);
  }
  logout() {
    return this.call<{ ok: true }>("POST", "/api/logout", {});
  }
  info(timeoutMs?: number) {
    return this.call<ServerInfo>("GET", "/api/info", undefined, undefined, timeoutMs);
  }
  conversations() {
    return this.call<{ conversations: Conversation[] }>("GET", "/api/conversations");
  }
  details(kind: DetailKind, name: string | number = "") {
    return this.call<{ rows: DetailRow[] }>("GET", `/api/details/${kind}?name=${encodeURIComponent(name)}`);
  }
  channels() {
    return this.call<{ channels: ChannelInfo[] }>("GET", "/api/channels");
  }
  users() {
    return this.call<{ users: { username: string; presence: Presence; bot?: boolean }[] }>("GET", "/api/users");
  }
  search(q: string, conversationId?: number) {
    const p = new URLSearchParams({ q });
    if (conversationId) p.set("conversation", String(conversationId));
    return this.call<{ hits: SearchHit[] }>("GET", `/api/search?${p}`);
  }
  threads(conversationId: number) {
    return this.call<{ threads: ThreadInfo[] }>("GET", `/api/conversations/${conversationId}/threads`);
  }
  /** `quick`: without checking whether they answer. */
  /** A code to sign in with over SSH. */
  sshCode() {
    return this.call<SshCode>("POST", "/api/ssh-code", {});
  }
  /** /export: whether it's on, start it (or a new code), stop it. */
  exportStatus() {
    return this.call<ExportStatus>("GET", "/api/export");
  }
  startExport() {
    return this.call<{ code: string }>("POST", "/api/export", {});
  }
  stopExport() {
    return this.call<ExportStatus>("DELETE", "/api/export");
  }
  useSshCode(code: string) {
    return this.call<LoginResponse>("POST", "/api/ssh-code/use", { code });
  }
  /** My list of servers there. Null: it isn't kept there. */
  savedServers() {
    return this.call<{ servers: SavedServer[] | null }>("GET", "/api/servers");
  }
  saveServers(servers: SavedServer[] | null) {
    return servers ? this.call<{ ok: true }>("PUT", "/api/servers", { servers }) : this.call<{ ok: true }>("DELETE", "/api/servers");
  }
  settings() {
    return this.call<{ settings: ServerSetting[] }>("GET", "/api/admin/settings");
  }
  /** Null: back to the default. */
  setSetting(name: SettingName, value: string | null) {
    return this.call<{ setting: ServerSetting; notes: string[] }>("POST", "/api/admin/settings", { name, value });
  }
  adminPlugins(quick = false) {
    return this.call<{ plugins: PluginInfo[] }>("GET", `/api/admin/plugins${quick ? "?quick=1" : ""}`);
  }
  addPlugin(name: string, url: string) {
    return this.call<{ name: string; secret: string; watching?: boolean }>("POST", "/api/admin/plugins", { name, url });
  }
  /** From GitHub: what it is and what it asks for. Nothing happens until `approvePlugin`. `approval` null: nothing new. */
  installPlugin(url: string, token?: string) {
    return this.call<{ approval: PluginApproval }>("POST", "/api/admin/plugins/install", { url, token });
  }
  changePlugin(name: string, how: "update" | "rollback") {
    return this.call<{ approval: PluginApproval | null }>("POST", `/api/admin/plugins/${encodeURIComponent(name)}/${how}`);
  }
  approvePlugin(id: string) {
    return this.call<{ plugin: PluginInfo }>("POST", "/api/admin/plugins/approve", { id });
  }
  /** `value` null: forget it. */
  setPlugin(name: string, setting: string, value: string | null) {
    return this.call<{ plugin: PluginInfo }>("POST", `/api/admin/plugins/${encodeURIComponent(name)}/setting`, { name: setting, value });
  }
  pluginToken(name: string, value: string) {
    return this.call<{ plugin: PluginInfo }>("POST", `/api/admin/plugins/${encodeURIComponent(name)}/token`, { value });
  }
  /** `target`: "/command", or a plugin's name for all of them. */
  pluginAccess(target: string, who: string[]) {
    return this.call<{ plugin: PluginInfo }>("POST", "/api/admin/plugins/access", { target, who });
  }
  /** What its links may start with, besides http and https: all of them. */
  pluginLinks(name: string, schemes: string[]) {
    return this.call<{ plugin: PluginInfo }>("POST", `/api/admin/plugins/${encodeURIComponent(name)}/links`, { schemes });
  }
  renamePlugin(name: string, to: string) {
    return this.call<{ name: string }>("POST", `/api/admin/plugins/${encodeURIComponent(name)}/rename`, { name: to });
  }
  adminPlugin(name: string, action: "check" | "on" | "off" | "address" | "secret" | "delete", url?: string) {
    const p = `/api/admin/plugins/${encodeURIComponent(name)}`;
    return this.call<{ plugin?: PluginInfo; added?: string[]; removed?: string[]; secret?: string; watching?: boolean }>(action === "delete" ? "DELETE" : "POST", action === "delete" ? p : `${p}/${action}`, url === undefined ? undefined : { url });
  }
  /** The plugin commands I have. `fresh`: ask the plugins first. Servers before 1.15 say 404. */
  commands(fresh = false) {
    return this.call<{ things: PluginThing[] }>("GET", `/api/commands${fresh ? "?fresh=1" : ""}`);
  }
  /** A plugin's command. The error's message is for who asked. */
  runCommand(thing: string, action: string | null, text: string) {
    return this.call<PluginAnswer>("POST", "/api/commands/run", { thing, action, text });
  }
  /** Posts a plugin's answer to a conversation. */
  postAnswer(answer: string, conversationId: number) {
    return this.call<{ message: Message }>("POST", "/api/commands/post", { answer, conversationId });
  }
  searchGifs(q: string) {
    return this.call<{ gifs: GifHit[] }>("GET", `/api/gifs?${new URLSearchParams({ q })}`);
  }
  /** `ref`: the same one when trying again, so it's only posted once. */
  post(conversationId: number, body: string, ref?: string) {
    return this.call<{ message: Message }>("POST", `/api/conversations/${conversationId}/messages`, { body, ref });
  }
  keys() {
    return this.call<{ keys: SshKey[] }>("GET", "/api/keys");
  }
  addKey(key: string, name?: string) {
    return this.call<{ key: SshKey }>("POST", "/api/keys", { key, name });
  }
  removeKey(id: number) {
    return this.call<{ ok: true }>("DELETE", `/api/keys/${id}`);
  }
  adminUsers() {
    return this.call<{ users: AdminUser[] }>("GET", "/api/admin/users");
  }
  adminAddUser(username: string) {
    return this.call<{ username: string; invite: string }>("POST", "/api/admin/users", { username });
  }
  adminUser(username: string, action: UserAction | "delete") {
    const p = `/api/admin/users/${encodeURIComponent(username)}`;
    return this.call<{ username: string; invite?: string; devices?: number }>(action === "delete" ? "DELETE" : "POST", action === "delete" ? p : `${p}/${action}`);
  }
  bots() {
    return this.call<{ bots: BotInfo[] }>("GET", "/api/admin/bots");
  }
  addBot(username: string) {
    return this.call<{ username: string; token: string }>("POST", "/api/admin/bots", { username });
  }
  newBotToken(username: string) {
    return this.call<{ username: string; token: string }>("POST", `/api/admin/bots/${encodeURIComponent(username)}/token`);
  }
  deleteBot(username: string) {
    return this.call<{ username: string }>("DELETE", `/api/admin/bots/${encodeURIComponent(username)}`);
  }
  /** Makes a theme, or changes one. */
  saveTheme(name: string, theme: Theme, isNew: boolean) {
    return this.call<{ themes: SavedTheme[] }>("PUT", `/api/themes/${encodeURIComponent(name)}`, { theme, isNew });
  }
  deleteTheme(name: string) {
    return this.call<{ themes: SavedTheme[] }>("DELETE", `/api/themes/${encodeURIComponent(name)}`);
  }
  connectors() {
    return this.call<{ connectors: ConnectorInfo[] }>("GET", "/api/admin/connectors");
  }
  addConnector(name: string) {
    return this.call<{ name: string; token: string }>("POST", "/api/admin/connectors", { name });
  }
  newConnectorToken(name: string) {
    return this.call<{ name: string; token: string }>("POST", `/api/admin/connectors/${encodeURIComponent(name)}/token`);
  }
  deleteConnector(name: string) {
    return this.call<{ name: string }>("DELETE", `/api/admin/connectors/${encodeURIComponent(name)}`);
  }
  attachConnector(name: string, conversationId: number) {
    return this.call<{ channel: ConnectorChannel }>("PUT", `/api/admin/conversations/${conversationId}/connector`, { name });
  }
  detachConnector(conversationId: number) {
    return this.call<{ name: string }>("DELETE", `/api/admin/conversations/${conversationId}/connector`);
  }
  connectorAt(conversationId: number) {
    return this.call<{ channel: ConnectorChannel }>("GET", `/api/admin/conversations/${conversationId}/connector`);
  }
  /** Null: forget it. */
  setConnector(conversationId: number, settings: Record<string, string | null>) {
    return this.call<{ channel: ConnectorChannel }>("POST", `/api/admin/conversations/${conversationId}/connector`, { settings });
  }
  /** Whether messages without a command go outside there. */
  setPlain(conversationId: number, plain: boolean) {
    return this.call<{ channel: ConnectorChannel }>("POST", `/api/admin/conversations/${conversationId}/connector`, { plain });
  }
  /**
   * A command of the connector here. The server waits for what it did, up to 45 seconds. `plain`: it was a message without a command.
   * The server refuses that if those don't go out (anymore), or if `sure` is missing the first time.
   */
  runConnector(conversationId: number, command: string, text: string, plain?: { sure: boolean }) {
    return this.call<ConnectorAnswer>("POST", "/api/connectors/run", { conversationId, command, text, ...(plain ? { plain: true, sure: plain.sure } : {}) }, undefined, 60_000);
  }
  /** Every message in a conversation, or only mentions. */
  setBotAccess(username: string, conversationId: number, all: boolean) {
    return this.call<{ username: string; all: boolean }>("POST", `/api/admin/bots/${encodeURIComponent(username)}/access`, { conversationId, all });
  }
  /** Deletes every message, file and thread of a channel. Without `sure`: how much that would be. */
  clearChannel(id: number, sure = false) {
    return this.call<{ messages: number; files: number; threads: number }>(sure ? "POST" : "GET", `/api/admin/conversations/${id}/clear`);
  }
  /** What every bot in a channel or group reads. */
  setBotMode(conversationId: number, mode: BotMode) {
    return this.call<{ mode: BotMode }>("POST", `/api/admin/conversations/${conversationId}/bots`, { mode });
  }
  removeBot(username: string, conversationId: number) {
    return this.call<{ username: string }>("DELETE", `/api/conversations/${conversationId}/bots/${encodeURIComponent(username)}`);
  }
  /** What changed in each version, as Markdown. */
  async changelog(): Promise<string> {
    let res: Response;
    try {
      res = await fetch(new URL("/changelog", this.serverUrl), { headers: { accept: "text/plain" }, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new ApiError(0, `Can't reach ${this.serverUrl}`);
    }
    if (!res.ok || !/^text\/plain/.test(res.headers.get("content-type") ?? "")) throw new ApiError(res.status, "This server has no changelog");
    return res.text();
  }
  ssoStart(deviceName: string) {
    return this.call<SsoStartResponse>("POST", "/api/sso/start", { deviceName });
  }
  ssoPoll(handle: string) {
    return this.call<SsoPollResponse>("POST", "/api/sso/poll", { handle });
  }
  /** Uploads a file (path on disk, or bytes) and posts it to the conversation. */
  upload(conversationId: number, name: string, source: string | Uint8Array) {
    const q = new URLSearchParams({ conversation: String(conversationId), name });
    const length = typeof source === "string" ? fs.statSync(source).size : source.length;
    const body = typeof source === "string" ? (Readable.toWeb(fs.createReadStream(source)) as unknown as NonNullable<RequestInit["body"]>) : new Uint8Array(source); // a copy: fetch wants a plain ArrayBuffer behind it
    return this.call<{ message: Message }>("POST", `/upload?${q}`, undefined, { body, length, timeoutMs: 30 * 60_000 });
  }
  /** Downloads a file link (relative /f/… or absolute). */
  async download(url: string, maxBytes = 50 * 1024 * 1024): Promise<Buffer> {
    const res = await fetch(new URL(url, this.serverUrl), { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new ApiError(res.status, res.status === 404 ? "That file is gone (expired or deleted)" : `HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new ApiError(413, "Too large to preview");
    return buf;
  }
  history(conversationId: number, opts: { before?: number; limit?: number } = {}) {
    const q = new URLSearchParams();
    if (opts.before) q.set("before", String(opts.before));
    if (opts.limit) q.set("limit", String(opts.limit));
    return this.call<HistoryResponse>("GET", `/api/conversations/${conversationId}/messages?${q}`);
  }
}
