// Connectors: programs that bring conversations from elsewhere (email, another chat) into a channel. CONNECTORS.md is the contract.
// A connector calls us, never the other way around, and gets only the commands meant for it: never what people write here.
// Each channel belongs to one connector at most; one connector can have many channels, each with its own settings.
import type http from "node:http";
import { connectorKeys, NO_ADDRESS, typedAddresses } from "@devx/protocol";
import { formatBytes, MAX_BODY, MAX_GROUP_NAME, normalizeUsername, type ConnectorAnswer, type ConnectorChannel, type ConnectorCommand, type ConnectorInfo, type ConnectorSetting, type Message, type User, repliesText } from "@devx/protocol";
import { BUILT_IN } from "devx/commands";
import { newConnectorToken } from "./auth.js";
import { cleanFileName, contentTypeFor, newFileId, removeFile, saveUpload, TooLarge } from "./files.js";
import { decrypt, encrypt } from "./key.js";
import { cleanLine, cleanText, type PluginUser, THING_RE, withoutMentions } from "./plugins.js";
import { INCOMING, fileUrl, type MessageExtra, outsideName, type Store } from "./store.js";

const VERSION = 1;
/** How long a connector may wait for something new. */
const MAX_WAIT_S = 50;
/** Between two of its requests for events, a connector still counts as running. */
const ONLINE_MS = 10_000;
/** How long someone waits for what their command did. */
const RUN_MS = 45_000;
/** What a connector may post per minute: room for a busy mailbox, not for a loop. */
const POSTS_PER_MINUTE = 600;
/** Saying who's typing there has its own limit, so that it never holds up messages. */
const TYPING_PER_MINUTE = 600;
/** A connector hears at most this often that somebody is still typing. */
const TYPING_EVERY_MS = 3_000;
/** Without another sign of it, somebody here stopped typing. */
const TYPING_END_MS = 6_000;
/** Older than that, nobody needs to know it anymore. */
const TYPING_OLD_MS = 10_000;
/** What this server can do, for connectors that also have to work with older ones. */
const FEATURES = ["plain", "typing", "details", "opened", "keys", "addressed", "sync"];
const MAX_SETTINGS = 30;
const MAX_COMMANDS = 30;
const MAX_STATE = 32 * 1024;
const MAX_DATA = 16 * 1024;
const MAX_REF = 1_000;
const MAX_EVENTS = 50;
/** For a connector that compares its side with what's here: how far back, and how much at most. */
const POSTED_OPEN_DAYS = 90;
const POSTED_ARCHIVED_DAYS = 30;
const MAX_POSTED = 5_000;
const MAX_SYNC = 500;
/** The line in the channel about a new conversation. */
const MAX_PREVIEW = 160;
const MAX_GUIDES = 10;
const MAX_GUIDE = 12_000;

type Obj = Record<string, unknown>;
interface Described {
  about: string;
  settings: ConnectorSetting[];
  commands: ConnectorCommand[];
  guides?: { text: string; when?: Record<string, string[]> }[];
  leftOut: string[];
  /** It wants to know who's typing for outside, and says who's typing there. */
  typing?: true;
  /** It wants to know when someone reads a conversation. */
  opened?: true;
}
interface TypingNews {
  channelId: number;
  ref: string;
  username: string;
  on: boolean;
  at: number;
}
interface EventRow {
  id: number;
  channel_id: number | null;
  conversation_id: number | null;
  message_id: number | null;
  user_id: number | null;
  type: string;
  body: string;
  acked: number;
}

export class ConnectorError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const bad = (message: string): never => {
  throw new ConnectorError(400, message);
};
const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** What the chat server does for connectors. */
export interface ConnectorHost {
  store: Store;
  /** For its settings' secrets. */
  key: Buffer;
  fileDir: string;
  maxUploadBytes(): number;
  log(text: string): void;
  publish(conversationId: number, message: Message): void;
  push(conversationId: number): void;
  system(conversationId: number, text: string): void;
  notice(userId: number, text: string): void;
  /** Someone outside is typing in this thread, or stopped. */
  typing(conversationId: number, username: string, on: boolean): void;
  /** Reopens an archived thread before someone's message is added to it. */
  beforePost(conversationId: number, author: User): void;
  runMs?: number;
  typingEndMs?: number;
  /** Those that come with /dev/x (builtin.ts). */
  builtin?: {
    /** What it says about itself. Null: there's none by that name. */
    describe(name: string): unknown;
    names(): string[];
    running(name: string): boolean;
    start(name: string, token: string): void;
    stop(name: string): void;
  };
}

/** Is it used, with these other settings? */
const applies = (s: Pick<ConnectorSetting, "when">, values: Record<string, string>): boolean => Object.entries(s.when ?? {}).every(([name, some]) => some.includes(values[name] ?? ""));

/** Puts the channel and what's set already into a guide. A value that could be more than a value, in a command that's copied, stays out. */
export const fillGuide = (text: string, channel: string, settings: ConnectorSetting[], values: Record<string, string>): string =>
  text.replace(/\{channel\} ?/g, channel && `${channel} `).replace(/\{([a-z][a-z0-9-]*)\}/g, (all, name: string) => {
    const s = settings.find((x) => x.name === name);
    if (!s) return all;
    return !s.secret && /^[\w.@:+-]+$/.test(values[name] ?? "") ? values[name]! : `<${name}>`;
  });

/** Checks what a connector says about itself. One mistake makes all of it invalid, with a message that says which. */
export function parseDescribe(body: unknown): Described {
  if (!isObject(body) || body.v !== VERSION) return bad(`Expected "v": ${VERSION}`);
  const list = (v: unknown, at: string, max: number): Obj[] => (v === undefined ? [] : Array.isArray(v) && v.length <= max && v.every(isObject) ? v : bad(`${at} must be a list of objects, at most ${max}`));
  const text = (v: unknown, at: string, max: number): string => (typeof v === "string" ? cleanLine(v, max) : bad(`${at} must be text`));
  const flag = (v: unknown, at: string, name: string): Obj => (v === undefined || v === false ? {} : v === true ? { [name]: true } : bad(`${at}.${name} must be true or false`));
  const example = (v: unknown, at: string): { example?: string } => (v === undefined ? {} : { example: text(v, `${at}.example`, 60) });
  const once = (names: string[], at: string) => names.forEach((n, i) => names.indexOf(n) !== i && bad(`${at} has ${n} twice`));
  const words = (v: unknown, at: string): string[] => (Array.isArray(v) && v.length && v.length <= 20 && v.every((x) => typeof x === "string" && /^[\w.-]{1,40}$/.test(x)) ? (v as string[]) : bad(`${at} must be a list of words, at most 20`));
  const choices = (v: unknown, at: string): { choices?: string[] } => (v === undefined ? {} : { choices: words(v, `${at}.choices`) });
  const when = (v: unknown, at: string): { when?: Record<string, string[]> } =>
    v === undefined ? {} : isObject(v) ? { when: Object.fromEntries(Object.entries(v).map(([name, some]) => [name, words(some, `${at}.when.${cleanLine(name, 40)}`)])) } : bad(`${at}.when must be like {"provider": ["gmail"]}`);
  const settings = list(body.settings, "settings", MAX_SETTINGS).map((s, i): ConnectorSetting => {
    const at = `settings[${i}]`;
    if (typeof s.name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(s.name)) bad(`${at}.name must be a-z, 0-9 and -, a letter first, at most 32 characters`);
    const setting: ConnectorSetting = { name: s.name as string, about: text(s.about, `${at}.about`, 120), ...flag(s.secret, at, "secret"), ...flag(s.required, at, "required"), ...example(s.example, at), ...choices(s.choices, at), ...when(s.when, at) };
    if (s.default === undefined) return setting;
    const value = text(s.default, `${at}.default`, 200);
    if (!value || s.secret || (setting.choices && !setting.choices.includes(value))) bad(`${at}.default must be ${s.secret ? "left out for a secret" : setting.choices ? "one of its choices" : "text"}`);
    return { ...setting, default: value };
  });
  const commands = list(body.commands, "commands", MAX_COMMANDS).map((c, i): ConnectorCommand => {
    const at = `commands[${i}]`;
    if (typeof c.name !== "string" || !THING_RE.test(c.name)) bad(`${at}.name must be 2 to 24 of a-z and 0-9, a letter first`);
    if (c.where !== "channel" && c.where !== "thread") bad(`${at}.where must be "channel" or "thread"`);
    if (c.file === true && (c.where !== "thread" || c.sends !== true)) bad(`${at}.file needs "where": "thread" and "sends": true`);
    if (c.plain === true && (c.where !== "thread" || c.sends !== true || typeof c.example !== "string" || !c.example.trim())) bad(`${at}.plain needs "where": "thread", "sends": true and an "example" of its text`);
    if (c.addressed === true && (c.sends !== true || c.plain === true)) bad(`${at}.addressed needs "sends": true, and can't have "plain"`);
    // With these, every message would take a file with it, or ask first.
    if (c.plain === true && (c.file || c.confirm)) bad(`${at}.plain can't have "${c.file ? "file" : "confirm"}"`);
    if (c.key !== undefined && !(connectorKeys as readonly unknown[]).includes(c.key)) bad(`${at}.key must be one of ${connectorKeys.join(", ")}`);
    return {
      name: c.name as string,
      hint: text(c.hint, `${at}.hint`, 60),
      where: c.where as string,
      ...example(c.example, at),
      ...flag(c.optional, at, "optional"),
      ...flag(c.sends, at, "sends"),
      ...flag(c.addressed, at, "addressed"),
      ...flag(c.confirm, at, "confirm"),
      ...flag(c.file, at, "file"),
      ...flag(c.plain, at, "plain"),
      ...(c.key ? { key: c.key as string } : {}),
    };
  });
  const guides = list(body.guides, "guides", MAX_GUIDES).map((g, i) => {
    const at = `guides[${i}]`;
    if (typeof g.text !== "string" || !g.text.trim() || g.text.length > MAX_GUIDE) bad(`${at}.text must be text, at most ${MAX_GUIDE} characters`);
    return { text: (g.text as string).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""), ...when(g.when, at) };
  });
  for (const [i, g] of guides.entries()) for (const name of Object.keys(g.when ?? {})) if (!settings.some((o) => o.name === name)) bad(`guides[${i}].when: there's no setting ${cleanLine(name, 40)}`);
  once(settings.map((s) => s.name), "settings");
  for (const s of settings) for (const name of Object.keys(s.when ?? {})) if (name === s.name || !settings.some((o) => o.name === name && !o.when)) bad(`${s.name}.when: ${cleanLine(name, 40)} must be another setting, that's always used`);
  once(commands.map((c) => c.name), "commands");
  once(commands.flatMap((c) => c.key ?? []), "commands");
  if (commands.filter((c) => c.plain).length > 1) bad("Only one command can have plain: true");
  return {
    about: text(body.about, "about", 120),
    settings,
    ...(guides.length ? { guides } : {}),
    commands: commands.filter((c) => !BUILT_IN.has(c.name)),
    leftOut: commands.filter((c) => BUILT_IN.has(c.name)).map((c) => c.name),
    ...flag(body.typing, "the description", "typing"),
    ...flag(body.opened, "the description", "opened"),
  };
}

export class Connectors {
  /** Connectors waiting for something new. */
  private readonly waiting = new Map<number, { wake: () => void; replace: () => void }>();
  private readonly seen = new Map<number, number>();
  /** How often its token stopped being valid: a request from before that says nothing anymore. */
  private readonly tokens = new Map<number, number>();
  /** People waiting for what their command did, by event. */
  private readonly runs = new Map<number, (r: ConnectorAnswer | { error: string }) => void>();
  private readonly posts = new Map<number, { n: number; until: number }>();
  private readonly typings = new Map<number, { n: number; until: number }>();
  /** People typing for outside, by thread and person. Like all about typing, only in memory. */
  private readonly typers = new Map<string, { userId: number; connectorId: number; channelId: number; ref: string; username: string; on: boolean; toldAt: number; timer: NodeJS.Timeout }>();
  /** What each connector still has to hear about them, the latest for each. */
  private readonly typingNews = new Map<number, Map<string, TypingNews>>();

  constructor(private readonly host: ConnectorHost) {
    // Whoever typed these got an error when the server stopped, so they must not happen after all.
    this.db.prepare("DELETE FROM connector_events WHERE type = 'run' AND message_id IS NULL AND acked = 0").run();
  }

  private get store() {
    return this.host.store;
  }
  private get db() {
    return this.host.store.db;
  }

  close(): void {
    for (const t of this.typers.values()) clearTimeout(t.timer);
    this.typers.clear();
    for (const w of [...this.waiting.values()]) w.wake();
    for (const done of [...this.runs.values()]) done({ error: "The server is restarting." });
  }

  // --------------------------------------------------------------- lookups

  private described(connectorId: number): Described | null {
    const json = this.db.prepare("SELECT describe FROM connectors WHERE user_id = ?").pluck().get(connectorId) as string | null | undefined;
    return json ? (JSON.parse(json) as Described) : null;
  }

  /** The connector of a channel or group, or of the one a thread is in. */
  private at(conversationId: number): { channelId: number; connectorId: number; name: string } | null {
    const channelId = this.store.parentOf(conversationId) ?? conversationId;
    const r = this.db
      .prepare("SELECT c.connector_id AS connectorId, u.username AS name FROM connector_channels c JOIN users u ON u.id = c.connector_id WHERE c.conversation_id = ?")
      .get(channelId) as { connectorId: number; name: string } | undefined;
    return r ? { channelId, ...r } : null;
  }

  private channelsOf(connectorId: number): number[] {
    return this.db.prepare("SELECT conversation_id FROM connector_channels WHERE connector_id = ? ORDER BY conversation_id").pluck().all(connectorId) as number[];
  }

  private thread(conversationId: number): { ref: string; title: string; to: Record<string, string>; data: unknown } | null {
    const r = this.db.prepare("SELECT t.ref, t.recipients, t.data, c.name FROM connector_threads t JOIN conversations c ON c.id = t.conversation_id WHERE t.conversation_id = ?").get(conversationId) as
      | { ref: string; recipients: string | null; data: string | null; name: string }
      | undefined;
    return r ? { ref: r.ref, title: r.name, to: r.recipients ? (JSON.parse(r.recipients) as Record<string, string>) : {}, data: r.data ? (JSON.parse(r.data) as unknown) : null } : null;
  }

  private conversation(id: number): { type: string; name: string } {
    return this.db.prepare("SELECT type, name FROM conversations WHERE id = ?").get(id) as { type: string; name: string };
  }
  private label(id: number): string {
    const { type, name } = this.conversation(id);
    return type === "channel" ? `#${name}` : name;
  }

  private online(connectorId: number): boolean {
    return this.waiting.has(connectorId) || Date.now() - (this.seen.get(connectorId) ?? 0) < ONLINE_MS;
  }

  // -------------------------------------------------------------- settings

  private aad = (channelId: number, name: string) => `connector ${channelId} ${name}`;

  private values(channelId: number): Record<string, string> {
    const rows = this.db.prepare("SELECT name, value FROM connector_settings WHERE conversation_id = ?").all(channelId) as { name: string; value: Buffer }[];
    const out: Record<string, string> = {};
    for (const r of rows) {
      const value = decrypt(this.host.key, this.aad(channelId, r.name), r.value);
      if (value !== null) out[r.name] = value;
    }
    return out;
  }

  /** What the connector gets about a channel. */
  private view(channelId: number) {
    const all = this.values(channelId);
    const defs = (this.described(this.at(channelId)!.connectorId)?.settings ?? []).filter((s) => applies(s, all));
    const settings = Object.fromEntries(defs.filter((s) => s.name in all).map((s) => [s.name, all[s.name]!]));
    const state = this.db.prepare("SELECT state FROM connector_channels WHERE conversation_id = ?").pluck().get(channelId) as string | null;
    const { type, name } = this.conversation(channelId);
    return { id: channelId, type, name, settings, ready: defs.every((s) => !s.required || s.name in settings), state: state === null ? null : (JSON.parse(state) as unknown) };
  }

  private me(connectorId: number) {
    return {
      v: VERSION,
      name: this.store.getUserById(connectorId)!.username,
      channels: this.channelsOf(connectorId).map((id) => this.view(id)),
      leftOut: this.described(connectorId)?.leftOut ?? [],
      maxText: MAX_BODY,
      maxFileBytes: this.host.maxUploadBytes(),
      features: FEATURES,
    };
  }

  private channelInfo(channelId: number, me: User): ConnectorChannel {
    const { connectorId, name } = this.at(channelId)!;
    const { problem, plain } = this.db.prepare("SELECT problem, plain FROM connector_channels WHERE conversation_id = ?").get(channelId) as { problem: string | null; plain: string | null };
    const command = this.plainCommand(connectorId);
    const { type, name: channel } = this.conversation(channelId);
    // A private group is nobody's business who isn't in it: not its name, nor what's connected to it.
    const label = type === "channel" ? `#${channel}` : this.store.isMember(channelId, me.id) ? `◆ ${channel}` : null;
    const values = label === null ? {} : this.values(channelId);
    const { guides, settings = [] } = this.described(connectorId) ?? {};
    const guide = guides?.filter((g) => applies(g, values)).map((g) => fillGuide(g.text, label!.startsWith("#") ? label! : "", settings, values)).join("\n\n");
    return {
      id: channelId,
      label,
      connector: name,
      problem: label === null ? null : problem,
      ...(label !== null && command ? { plain: { command, on: plain === command } } : {}),
      ...(label !== null && guide !== undefined ? { guide } : {}),
      settings: label === null ? [] : settings.map((s) => ({ ...s, set: s.name in values, ...(applies(s, values) ? {} : { off: true }), ...(!s.secret && s.name in values ? { value: values[s.name]! } : {}) })),
    };
  }

  // ---------------------------------------------------------------- events

  private addEvent(connectorId: number, type: string, body: Obj, at: { channelId?: number; conversationId?: number; messageId?: number; userId?: number } = {}): number {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO connector_events (connector_id, channel_id, conversation_id, message_id, user_id, type, body) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(connectorId, at.channelId ?? null, at.conversationId ?? null, at.messageId ?? null, at.userId ?? null, type, JSON.stringify(body));
    this.waiting.get(connectorId)?.wake();
    return Number(lastInsertRowid);
  }

  /** Its channels, or their settings, aren't what they were: it should ask for them again. */
  private channelsChanged(connectorId: number): void {
    this.addEvent(connectorId, "channels", {});
  }

  private events(connectorId: number, after: number): Obj[] {
    const rows = this.db.prepare("SELECT * FROM connector_events WHERE connector_id = ? AND id > ? ORDER BY id LIMIT ?").all(connectorId, after, MAX_EVENTS) as EventRow[];
    return rows.map((r) => {
      const thread = r.conversation_id === null ? null : this.thread(r.conversation_id);
      // As it was when the command was used: it has to go to the people it said, also if someone else wrote in the meantime.
      const { data = thread?.data, ...body } = JSON.parse(r.body) as Obj;
      return {
        id: r.id,
        type: r.type,
        ...(r.channel_id === null ? {} : { channel: r.channel_id, thread: thread && { ref: thread.ref, title: thread.title, data } }),
        ...body,
        ...(r.acked ? { again: true } : {}),
      };
    });
  }

  /** Answers when there's something, or after `wait` seconds. `after`: it has everything up to this one, and starts on it now. */
  private async poll(url: URL, req: http.IncomingMessage, connectorId: number): Promise<{ events: Obj[]; typing?: Obj[] }> {
    const num = (name: string) => Math.max(0, Math.floor(Number(url.searchParams.get(name) ?? 0)) || 0);
    const after = num("after");
    const token = this.tokens.get(connectorId);
    if (after) {
      this.db.prepare("DELETE FROM connector_events WHERE connector_id = ? AND id <= ? AND type = 'channels'").run(connectorId, after);
      this.db.prepare("UPDATE connector_events SET acked = 1 WHERE connector_id = ? AND id <= ? AND acked = 0").run(connectorId, after);
    }
    this.waiting.get(connectorId)?.replace();
    const until = Date.now() + Math.min(num("wait"), MAX_WAIT_S) * 1000;
    let events = this.events(connectorId, after);
    if (!events.length && !this.typingNews.get(connectorId)?.size && until > Date.now()) {
      const { socket } = req;
      const gone = await new Promise<boolean>((resolve, reject) => {
        const done = (f: () => void) => {
          clearTimeout(timer);
          socket.off("close", left);
          if (this.waiting.get(connectorId) === mine) this.waiting.delete(connectorId);
          f();
        };
        const mine = {
          wake: () => done(() => resolve(false)),
          replace: () => done(() => reject(new ConnectorError(409, "Another copy of this connector is running with the same token"))),
        };
        const left = () => done(() => resolve(true));
        const timer = setTimeout(mine.wake, until - Date.now());
        socket.once("close", left);
        this.waiting.set(connectorId, mine);
      });
      if (gone) return { events: [] };
      events = this.events(connectorId, after);
    }
    if (this.tokens.get(connectorId) === token) this.seen.set(connectorId, Date.now());
    const typing = this.takeTyping(connectorId);
    return { events, ...(typing ? { typing } : {}) };
  }

  // ---------------------------------------------------------------- typing

  /** Undefined: it doesn't want to know. */
  private takeTyping(connectorId: number): Obj[] | undefined {
    const news = [...(this.typingNews.get(connectorId)?.values() ?? [])];
    this.typingNews.delete(connectorId);
    if (!this.described(connectorId)?.typing) return undefined;
    return news.filter((n) => Date.now() - n.at < TYPING_OLD_MS).map((n) => ({ channel: n.channelId, thread: { ref: n.ref }, user: { username: n.username }, on: n.on }));
  }

  private tellTyping(key: string, on: boolean): void {
    const t = this.typers.get(key)!;
    t.on = on;
    if (on) t.toldAt = Date.now();
    if (!this.online(t.connectorId)) return; // by the time it's back, it's over
    let news = this.typingNews.get(t.connectorId);
    if (!news) this.typingNews.set(t.connectorId, (news = new Map()));
    news.set(key, { channelId: t.channelId, ref: t.ref, username: t.username, on, at: Date.now() });
    this.waiting.get(t.connectorId)?.wake();
  }

  private stopTyping(key: string): void {
    if (this.typers.get(key)?.on) this.tellTyping(key, false);
  }

  /** Someone here types something that would leave the chat, or no longer does. What they type isn't known here. */
  typing(me: User, conversationId: number, on: boolean, name = "", plain = false): void {
    const key = `${conversationId} ${me.id}`;
    if (!on) return this.stopTyping(key);
    const c = this.at(conversationId);
    const described = c && this.described(c.connectorId);
    const thread = this.thread(conversationId);
    if (!c || !described?.typing || !thread || !this.store.isMember(conversationId, me.id)) return;
    const leaves = plain ? this.plainAt(c.channelId) === name && this.confirmed(c.channelId, me.id) : described.commands.some((x) => x.name === name && x.sends && x.where === "thread");
    if (!leaves) return this.stopTyping(key);
    const before = this.typers.get(key);
    clearTimeout(before?.timer);
    const timer = setTimeout(() => {
      this.stopTyping(key);
      this.typers.delete(key);
    }, this.host.typingEndMs ?? TYPING_END_MS);
    timer.unref();
    this.typers.set(key, { userId: me.id, connectorId: c.connectorId, channelId: c.channelId, ref: thread.ref, username: me.username, on: before?.on ?? false, toldAt: before?.toldAt ?? 0, timer });
    if (Date.now() - (before?.toldAt ?? 0) >= TYPING_EVERY_MS) this.tellTyping(key, true);
  }

  /** They're gone. */
  leftTyping(userId: number): void {
    for (const [key, t] of this.typers) if (t.userId === userId) this.stopTyping(key);
  }

  /** Someone outside is typing. Shown to the people in that thread, if there is one. */
  private typingThere(connectorId: number, body: Obj) {
    if (!this.described(connectorId)?.typing) bad('Say "typing": true in PUT /api/connector first');
    const channelId = this.ownChannel(connectorId, body.channel);
    const ref = this.ref(body.thread, "thread");
    if (typeof body.on !== "boolean") bad("on must be true or false");
    const name = outsideName({ name: this.outside({ name: body.name }, undefined).name });
    this.count(this.typings, connectorId, TYPING_PER_MINUTE, "signs of typing");
    const id = this.threadId(channelId, ref);
    if (id !== null) this.host.typing(id, name, body.on as boolean);
    return { ok: true };
  }

  // ------------------------------------------------ messages without a command

  /** The command that messages without one could go out as. */
  private plainCommand(connectorId: number): string | null {
    return this.described(connectorId)?.commands.find((c) => c.plain)?.name ?? null;
  }
  /** The one they do go out as in this channel. Null: they stay in the chat. */
  private plainAt(channelId: number): string | null {
    return (this.db.prepare("SELECT plain FROM connector_channels WHERE conversation_id = ?").pluck().get(channelId) as string | null | undefined) ?? null;
  }
  private confirmed(channelId: number, userId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM connector_plain_ok WHERE conversation_id = ? AND user_id = ?").get(channelId, userId);
  }

  /** The command that messages without one go out as in this conversation. Null: they stay here. */
  plainIn(conversationId: number): string | null {
    return this.thread(conversationId) ? this.plainAt(this.at(conversationId)!.channelId) : null;
  }

  /** Whether a message that stays in the chat has to say so: next to others that were sent without a command, it's not obvious. */
  staysHere(conversationId: number, author: User, team: boolean | undefined): boolean {
    if (author.bot || !this.thread(conversationId)) return false;
    return !!team || this.plainIn(conversationId) !== null;
  }

  private savePlain(channelId: number, command: string | null, text: string): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE connector_channels SET plain = ? WHERE conversation_id = ?").run(command, channelId);
      this.db.prepare("DELETE FROM connector_plain_ok WHERE conversation_id = ?").run(channelId); // on again later: everyone is asked again
    })();
    this.host.push(channelId);
    this.host.system(channelId, text);
  }

  /** /channels set replies direct */
  setPlain(conversationId: number, on: boolean, me: User): ConnectorChannel {
    const c = this.mine(conversationId, me);
    const command = this.plainCommand(c.connectorId);
    if (!command) throw new ConnectorError(409, `Replies can't be direct in ${this.label(conversationId)}: ${c.name} only sends what's typed with one of its commands`);
    if ((this.plainAt(conversationId) === command) !== on) this.savePlain(conversationId, on ? command : null, `${repliesText(this.label(conversationId), on, command)} Set by ${me.username}.`);
    return this.channelInfo(conversationId, me);
  }

  // ------------------------------------------------ what connectors may do

  /** The channel named in a request: one of its own, or it doesn't exist. */
  private ownChannel(connectorId: number, id: unknown): number {
    const r = typeof id === "number" && this.db.prepare("SELECT 1 FROM connector_channels WHERE conversation_id = ? AND connector_id = ?").get(id, connectorId);
    if (!r) throw new ConnectorError(404, "That channel isn't yours (anymore)");
    return id as number;
  }

  private ref(v: unknown, at = "ref"): string {
    return typeof v === "string" && v && v.length <= MAX_REF ? v : bad(`${at} must be text, 1 to ${MAX_REF} characters`);
  }

  private names(): string[] {
    return this.store.accounts().map((u) => u.username);
  }

  private text(v: unknown): string {
    const text = typeof v === "string" ? cleanText(v) : "";
    if (!text.trim()) bad("text is missing or empty");
    if (text.length > MAX_BODY) bad(`text is too long: ${text.length} of ${MAX_BODY} characters. Send all of it as a file too`);
    return withoutMentions(text, this.names()).slice(0, MAX_BODY);
  }

  private outside(from: unknown, how: unknown): NonNullable<Message["outside"]> {
    if (!isObject(from) || typeof from.name !== "string") return bad('Expected from: {"name": "Jane Doe", "address": "jane@acme.com"}');
    if (how !== undefined && how !== "in" && how !== "out" && how !== "note") bad('how must be "in", "out" or "note"');
    const line = (v: unknown, max: number) => (typeof v === "string" ? cleanLine(v.replace(/[⇄→✎]/g, ""), max) : "");
    const address = line(from.address, 200);
    return { name: line(from.name, 60) || address || "unknown", ...(address ? { address } : {}), ...(how && how !== "in" ? { how: how as string } : {}) };
  }

  /** Shown above a message, like an email's subject. */
  private details(v: unknown): Pick<NonNullable<Message["outside"]>, "details"> {
    if (v === undefined || v === null) return {};
    if (!isObject(v)) return bad('details must be like {"title": "Invoice 1042", "to": "support@acme.com", "at": "2026-12-19T10:02:00Z"}');
    const line = (name: string, max: number) => {
      const t = v[name];
      if (t === undefined || t === null) return {};
      if (typeof t !== "string") return bad(`details.${name} must be text`);
      const clean = cleanLine(t, max);
      return clean ? { [name]: clean } : {};
    };
    const at = v.at === undefined || v.at === null ? null : new Date(typeof v.at === "string" ? v.at : NaN);
    if (at && Number.isNaN(at.getTime())) bad("details.at must be a time like 2026-12-19T10:02:00Z");
    const details = { ...line("title", 200), ...line("to", 300), ...line("cc", 300), ...(at ? { at: at.toISOString() } : {}) };
    return Object.keys(details).length ? { details } : {};
  }

  private threadId(channelId: number, ref: string): number | null {
    return (this.db.prepare("SELECT conversation_id FROM connector_threads WHERE channel_id = ? AND ref = ?").pluck().get(channelId, ref) as number | undefined) ?? null;
  }

  /** A title no other thread there has, so that /threads open finds each. */
  private freeTitle(channelId: number, wanted: string, not?: number): string {
    const others = this.db.prepare("SELECT name FROM conversations WHERE parent_id = ? AND id IS NOT ?").pluck().all(channelId, not ?? null) as string[];
    const taken = new Set(others.map((n) => n.toLowerCase()));
    for (let n = 1; ; n++) {
      const end = n === 1 ? "" : ` (${n})`;
      const title = cleanLine(wanted, MAX_GROUP_NAME - end.length) + end;
      if (!taken.has(title.toLowerCase())) return title;
    }
  }

  /** Makes the thread with this ref if it's new, and changes what's given. */
  private saveThread(connectorId: number, channelId: number, t: Obj): { id: number; created: boolean } {
    const ref = this.ref(t.ref, "thread.ref");
    const known = this.threadId(channelId, ref);
    if (t.title !== undefined && (typeof t.title !== "string" || !cleanLine(t.title, MAX_GROUP_NAME))) bad("thread.title must be text");
    if (known === null && t.title === undefined) throw new ConnectorError(404, "There's no thread with that ref yet: send its title too");
    for (const key of ["pinned", "archived"]) if (t[key] !== undefined && typeof t[key] !== "boolean") bad(`thread.${key} must be true or false`);
    const data = t.data === undefined ? undefined : t.data === null ? null : isObject(t.data) ? JSON.stringify(t.data) : bad("thread.data must be an object, or null");
    if (data && data.length > MAX_DATA) bad(`thread.data is too large (limit ${formatBytes(MAX_DATA)})`);
    let to: Record<string, string> | undefined;
    if (t.to !== undefined) {
      const given = typeof t.to === "string" ? { "": t.to } : t.to;
      if (!isObject(given) || Object.keys(given).length > MAX_COMMANDS || !Object.values(given).every((v) => typeof v === "string")) bad('thread.to must be text, or text by command: {"reply": "Jane", "replyall": "Jane, Tom"}');
      to = Object.fromEntries(Object.entries(given as Record<string, string>).map(([k, v]) => [cleanLine(k, 24), cleanLine(v, 200)]));
    }
    let assignee: User | null | undefined;
    if (t.assignee !== undefined) {
      if (t.assignee !== null && typeof t.assignee !== "string") bad("thread.assignee must be a username, or null");
      const name = t.assignee === null ? null : normalizeUsername(t.assignee as string);
      const user = name ? this.store.getUserByName(name) : null;
      if (name !== null && (!user || user.bot || !this.store.isMember(channelId, user.id))) throw new ConnectorError(422, `${name.slice(0, 40)} isn't in ${this.label(channelId)}`);
      assignee = user;
    }
    const before = known === null ? null : (this.db.prepare("SELECT assignee_id FROM connector_threads WHERE conversation_id = ?").pluck().get(known) as number | null);
    const id = this.db.transaction((): number => {
      let id = known;
      if (id === null) {
        const added = this.db
          .prepare("INSERT INTO conversations (type, name, parent_id, created_by, created_at) VALUES ('group', ?, ?, ?, ?)")
          .run(this.freeTitle(channelId, t.title as string), channelId, connectorId, new Date().toISOString());
        id = Number(added.lastInsertRowid);
        this.db.prepare("INSERT INTO connector_threads (conversation_id, channel_id, ref) VALUES (?, ?, ?)").run(id, channelId, ref);
      } else if (t.title !== undefined) this.store.rename(id, this.freeTitle(channelId, t.title as string, id));
      if (data !== undefined) this.db.prepare("UPDATE connector_threads SET data = ? WHERE conversation_id = ?").run(data, id);
      if (to) this.db.prepare("UPDATE connector_threads SET recipients = ? WHERE conversation_id = ?").run(JSON.stringify(to), id);
      if (t.pinned !== undefined) this.db.prepare("UPDATE connector_threads SET pinned = ? WHERE conversation_id = ?").run(t.pinned ? 1 : 0, id);
      if (assignee !== undefined) {
        this.db.prepare("UPDATE connector_threads SET assignee_id = ? WHERE conversation_id = ?").run(assignee?.id ?? null, id);
        if (assignee) {
          this.store.addMember(id, assignee.id);
          this.store.setPassing(id, assignee.id, false);
        }
      }
      if (t.archived !== undefined && t.archived !== this.store.isArchived(id)) this.store.setArchived(id, t.archived as boolean);
      return id;
    })();
    this.host.push(id);
    if (assignee && assignee.id !== before) this.host.notice(assignee.id, `“${this.conversation(id).name}” in ${this.label(channelId)} is assigned to you now`);
    return { id, created: known === null };
  }

  /** The message with this ref, if it was posted before. Undefined: it wasn't. */
  private had(channelId: number, ref: string): { id: number | null } | undefined {
    return this.db.prepare("SELECT message_id AS id FROM connector_refs WHERE channel_id = ? AND ref = ?").get(channelId, ref) as { id: number | null } | undefined;
  }
  /** The thread that a message is in. */
  private threadOf(channelId: number, ref: string): string | undefined {
    const sql = "SELECT t.ref FROM connector_refs r JOIN messages m ON m.id = r.message_id JOIN connector_threads t ON t.conversation_id = m.conversation_id WHERE r.channel_id = ? AND r.ref = ?";
    return this.db.prepare(sql).pluck().get(channelId, ref) as string | undefined;
  }
  private keepRef(channelId: number, ref: string, messageId: number): void {
    this.db.prepare("INSERT OR IGNORE INTO connector_refs (channel_id, ref, message_id) VALUES (?, ?, ?)").run(channelId, ref, messageId);
  }

  /** Posts something from outside. `add` puts it in the conversation. */
  private arrive(connectorId: number, channelId: number, thread: Obj | null, ref: string, outside: NonNullable<Message["outside"]>, preview: string, add: (conversationId: number, extra: MessageExtra) => Message, { of, files = 0 }: { of?: string; files?: number } = {}) {
    // Archiving comes last: the message itself may reopen the thread.
    const { archived, ...rest } = thread ?? {};
    // Only for a new one: people may have renamed it since.
    if (thread && this.threadId(channelId, this.ref(thread.ref, "thread.ref")) !== null) delete rest.title;
    const saved = thread ? this.saveThread(connectorId, channelId, rest) : null;
    const id = saved?.id ?? channelId;
    let announce = false;
    if (saved && !outside.how) {
      const reopen = this.store.isArchived(id);
      // What belongs to a message isn't news of its own: the channel has that message's line already.
      const part = of !== undefined && !!this.had(channelId, of);
      announce = saved.created || reopen || (!part && (!this.store.memberIds(id).length || this.store.readerLeft(id, channelId)));
      if (reopen) {
        this.store.setArchived(id, false);
        this.host.push(id);
      }
    }
    const message = this.db.transaction(() => {
      const m = add(id, { outside });
      this.keepRef(channelId, ref, m.id);
      return m;
    })();
    this.host.publish(id, message);
    if (announce && archived !== true) {
      // Nobody is in the thread yet, or not everyone knows it's open again, so it's said in the channel.
      const line = `↳ ${this.conversation(id).name}: ${preview.replace(/\s+/g, " ").trim()}`;
      const more = files ? `  📎 ${files}` : "";
      const body = withoutMentions(line.length + more.length > MAX_PREVIEW ? `${cleanLine(line, MAX_PREVIEW - 1 - more.length)}…${more}` : line + more, this.names());
      const { details: _, ...from } = outside; // only in the conversation itself
      this.host.publish(channelId, this.store.addMessage(channelId, connectorId, body, "text", null, undefined, { outside: from, threadId: id }));
    }
    if (thread && archived !== undefined) this.saveThread(connectorId, channelId, { ref: rest.ref, archived });
    return { id: message.id, ...(thread ? { thread: id, ref: rest.ref } : {}) };
  }

  private mayPost = (connectorId: number): void => this.count(this.posts, connectorId, POSTS_PER_MINUTE, "messages");

  private count(all: Map<number, { n: number; until: number }>, connectorId: number, limit: number, what: string): void {
    const now = Date.now();
    let p = all.get(connectorId);
    if (!p || p.until < now) all.set(connectorId, (p = { n: 0, until: now + 60_000 }));
    if (++p.n > limit) throw new ConnectorError(429, `Too many ${what} (limit ${limit} a minute)`);
  }

  private message(connectorId: number, body: Obj) {
    const channelId = this.ownChannel(connectorId, body.channel);
    const ref = this.ref(body.ref);
    const before = this.had(channelId, ref);
    if (before) return { ...before, repeated: true, ...(body.thread ? { ref: this.threadOf(channelId, ref) ?? null } : {}) };
    const outside = { ...this.outside(body.from, body.how), ...this.details(body.details) };
    const text = this.text(body.text);
    let thread = body.thread === undefined || body.thread === null ? null : isObject(body.thread) ? body.thread : bad("thread must be an object");
    const answers = body.answers === undefined ? [] : Array.isArray(body.answers) && body.answers.length <= 100 ? body.answers : bad("answers must be a list of refs, at most 100");
    if (thread && this.threadId(channelId, this.ref(thread.ref, "thread.ref")) === null) {
      // What it answers came in earlier: it belongs there, whatever the connector thinks the conversation is.
      for (const a of answers) {
        const known = this.threadOf(channelId, this.ref(a, "answers"));
        if (known === undefined) continue;
        thread = { ...thread, ref: known };
        break;
      }
    }
    const files = body.files === undefined ? 0 : Number.isInteger(body.files) && (body.files as number) >= 0 && (body.files as number) <= 999 ? (body.files as number) : bad("files must be how many there are");
    const of = body.of === undefined ? undefined : this.ref(body.of, "of");
    this.mayPost(connectorId);
    return this.arrive(connectorId, channelId, thread, ref, outside, text, (id, extra) => this.store.addMessage(id, connectorId, text, "text", null, undefined, extra), { of, files });
  }

  /** What came in from outside lately, the newest first, and how it stood there when the connector last said so. */
  private posted(connectorId: number, channel: number): { messages: object[] } {
    const channelId = this.ownChannel(connectorId, channel);
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT r.ref, t.ref AS thread, i.created_at AS at, r.gone, r.read
         FROM connector_threads t CROSS JOIN conversations c ON c.id = t.conversation_id CROSS JOIN messages i ON i.conversation_id = c.id CROSS JOIN connector_refs r ON r.message_id = i.id
         WHERE t.channel_id = ? AND (c.archived_at IS NULL OR c.archived_at >= ?) AND i.created_at >= ? AND ${INCOMING} ORDER BY i.id DESC LIMIT ${MAX_POSTED}`,
      )
      .all(channelId, ago(POSTED_ARCHIVED_DAYS), ago(POSTED_OPEN_DAYS)) as { ref: string; thread: string; at: string; gone: number | null; read: number | null }[];
    return { messages: rows.map(({ gone, read, ...r }) => ({ ...r, ...(gone === null ? {} : { gone: gone === 1 }), ...(read === null ? {} : { read: read === 1 }) })) };
  }

  /**
   * How messages stand outside now: put away there, or read. Only changes do something here, so nobody's work is undone by hearing
   * the same again. `here`: it was done from here, so it's noted and nothing else.
   */
  private sync(connectorId: number, body: Obj): { changed: number } {
    const channelId = this.ownChannel(connectorId, body.channel);
    if (!Array.isArray(body.messages) || body.messages.length > MAX_SYNC) bad(`messages must be a list, at most ${MAX_SYNC} at once`);
    const list = (body.messages as unknown[]).map((m) => {
      if (!isObject(m)) return bad("messages must be objects with a ref");
      for (const key of ["gone", "read", "here"]) if (m[key] !== undefined && typeof m[key] !== "boolean") bad(`${key} must be true or false`);
      return { ref: this.ref(m.ref), gone: m.gone as boolean | undefined, read: m.read as boolean | undefined, here: m.here === true };
    });
    const find = this.db.prepare(
      `SELECT r.gone, r.read, i.id, i.conversation_id AS thread, (SELECT MAX(s.message_id) FROM connector_seen s WHERE s.conversation_id = i.conversation_id) AS seen
       FROM connector_refs r JOIN messages i ON i.id = r.message_id JOIN connector_threads t ON t.conversation_id = i.conversation_id WHERE r.channel_id = ? AND r.ref = ? AND ${INCOMING}`,
    );
    const save = this.db.prepare("UPDATE connector_refs SET gone = ?, read = ? WHERE channel_id = ? AND ref = ?");
    const threads = new Map<number, { left?: true; back?: true; read?: true; unread?: true }>();
    const changed = new Set<number>();
    this.db.transaction(() => {
      for (const { ref, gone, read, here } of list) {
        const was = find.get(channelId, ref) as { gone: number | null; read: number | null; id: number; thread: number; seen: number | null } | undefined;
        if (!was) continue; // deleted here, or never posted
        save.run(gone === undefined ? was.gone : Number(gone), read === undefined ? was.read : Number(read), channelId, ref);
        if (here) continue;
        const t = threads.get(was.thread) ?? {};
        threads.set(was.thread, t);
        if (gone && was.gone !== 1) t.left = true;
        if (gone === false && was.gone === 1) t.back = true;
        // Said for the first time: if someone here has read it, that may be why it's read there
        if (read && was.read !== 1 && !(was.read === null && (was.seen ?? 0) >= was.id)) t.read = true;
        if (read === false && was.read === 1) t.unread = true;
      }
      for (const [id, t] of threads) {
        const now = this.db
          .prepare(
            `SELECT c.archived_at IS NOT NULL AS archived, t.pinned, t.assignee_id AS assignee,
                    EXISTS (SELECT 1 FROM messages i JOIN connector_refs r ON r.message_id = i.id WHERE i.conversation_id = c.id AND r.gone = 0) AS there,
                    EXISTS (SELECT 1 FROM messages i JOIN connector_refs r ON r.message_id = i.id WHERE i.conversation_id = c.id AND r.gone IS NOT 1 AND r.read = 0) AS unread
             FROM conversations c JOIN connector_threads t ON t.conversation_id = c.id WHERE c.id = ?`,
          )
          .get(id) as { archived: number; pinned: number; assignee: number | null; there: number; unread: number };
        if (t.read && !now.unread) (this.store.seeThreadForAll(id, channelId), changed.add(id));
        else if (t.unread) (this.store.unseeThreadForAll(id), changed.add(id));
        if (t.back && now.archived) (this.store.setArchived(id, false), changed.add(id));
        // Pinned, or someone's: they still want it here
        else if (t.left && !now.archived && !now.there && !now.pinned && now.assignee === null) (this.store.setArchived(id, true), changed.add(id));
      }
    })();
    for (const id of changed) this.host.push(id);
    return { changed: changed.size };
  }

  /** It was changed or deleted (text null) at the other side. */
  private change(connectorId: number, body: Obj) {
    const channelId = this.ownChannel(connectorId, body.channel);
    const had = this.had(channelId, this.ref(body.ref));
    if (!had) throw new ConnectorError(404, "There's no message with that ref");
    const m = had.id ? this.store.getMessage(had.id) : null;
    if (!m || m.kind === "system") return { changed: false }; // deleted here already
    if (!m.outside) throw new ConnectorError(409, "That message was written in the chat, so it can't be changed from outside");
    if (body.text === null) for (const file of this.store.deleteMessage(m.id, `${m.outside.name} deleted their message`)) removeFile(this.host.fileDir, file);
    else {
      const text = this.text(body.text);
      if (m.kind !== "text" || text === m.body) return { changed: false };
      this.store.editMessage(m.id, text);
    }
    this.host.publish(m.conversationId, this.store.getMessage(m.id)!);
    return { changed: true };
  }

  private async file(req: http.IncomingMessage, url: URL, connectorId: number) {
    const q = (name: string) => url.searchParams.get(name) ?? undefined;
    const channelId = this.ownChannel(connectorId, Number(q("channel")));
    const ref = this.ref(q("ref"));
    const before = this.had(channelId, ref);
    if (before) {
      req.resume();
      return { ...before, repeated: true };
    }
    const thread = q("thread") === undefined ? null : { ref: this.ref(q("thread"), "thread") };
    if (thread && this.threadId(channelId, thread.ref) === null) throw new ConnectorError(404, "There's no thread with that ref yet: post its message first");
    const of = q("of") === undefined ? undefined : this.ref(q("of"), "of");
    const outside = this.outside({ name: q("from"), address: q("address") }, q("how"));
    const name = cleanFileName(q("name") ?? "");
    const max = this.host.maxUploadBytes();
    const tooLarge = new ConnectorError(413, `Too large (limit ${formatBytes(max)})`);
    if (Number(req.headers["content-length"] ?? 0) > max) throw tooLarge;
    this.mayPost(connectorId);
    const id = newFileId();
    const size = await saveUpload(req, this.host.fileDir, id, name, max).catch((err: Error) => {
      throw err instanceof TooLarge ? tooLarge : err;
    });
    try {
      // While it was coming in, the same one may have been posted, or the channel taken away.
      this.ownChannel(connectorId, channelId);
      const again = this.had(channelId, ref);
      if (again) return { ...again, repeated: true };
      const label = `📎 ${withoutMentions(name, this.names())} (${formatBytes(size)})`;
      return this.arrive(connectorId, channelId, thread, ref, outside, label, (conversationId, extra) => {
        this.store.createFile({ id, userId: connectorId, name, size, contentType: contentTypeFor(name) });
        return this.store.attachFile(id, conversationId, connectorId, label, extra);
      }, { of });
    } finally {
      if (!this.store.getFile(id)) removeFile(this.host.fileDir, id);
    }
  }

  /** What it keeps for a channel, like how far it has read a mailbox, and what's wrong with it. */
  private saveChannel(connectorId: number, body: Obj) {
    const id = this.ownChannel(connectorId, body.channel);
    if ("state" in body) {
      const state = JSON.stringify(body.state ?? null);
      if (state.length > MAX_STATE) bad(`state is too large (limit ${formatBytes(MAX_STATE)})`);
      this.db.prepare("UPDATE connector_channels SET state = ? WHERE conversation_id = ?").run(state === "null" ? null : state, id);
    }
    if ("problem" in body) {
      if (body.problem !== null && typeof body.problem !== "string") bad("problem must be text or null");
      const problem = body.problem === null ? null : cleanLine(body.problem as string, 300) || null;
      const before = this.db.prepare("SELECT problem FROM connector_channels WHERE conversation_id = ?").pluck().get(id) as string | null;
      this.db.prepare("UPDATE connector_channels SET problem = ? WHERE conversation_id = ?").run(problem, id);
      const { name } = this.at(id)!;
      if (problem !== before) this.host.log(`connector ${name}, conversation ${id}: ${problem ?? "works again"}`);
      if (problem && !before) for (const u of this.store.listUsers()) if (u.isAdmin && this.store.isMember(id, u.id)) this.host.notice(u.id, `The connector ${name} has a problem in ${this.label(id)}: ${problem}. Step by step: /connectors setup ${this.label(id).startsWith("#") ? this.label(id) : "there"}`);
    }
    return { ok: true };
  }

  /** What became of an event: a command, or a thread that was archived or reopened here. */
  private finish(connectorId: number, eventId: number, body: Obj) {
    const e = this.db.prepare("SELECT * FROM connector_events WHERE id = ? AND connector_id = ?").get(eventId, connectorId) as EventRow | undefined;
    if (!e) throw new ConnectorError(404, "There's no such event (anymore)");
    const line = (v: unknown, at: string, max: number): string | undefined => (v === undefined || v === null ? undefined : typeof v === "string" ? cleanLine(v, max) || undefined : bad(`${at} must be text`));
    const failed = body.error === undefined || body.error === null ? null : (line(body.error, "error", 300) ?? "It didn't work");
    if (body.text !== undefined && body.text !== null && typeof body.text !== "string") bad("text must be text");
    const text = body.text ? cleanText(body.text as string).slice(0, 16 * 1024) : "";
    const answer: ConnectorAnswer = text ? { text } : {};
    if (e.type === "run" && e.channel_id !== null) this.finishRun(connectorId, e, e.channel_id, body, failed, answer, line);
    if (e.type === "archived" && e.conversation_id !== null) {
      const note = line(body.note, "note", 300);
      const { archived, user } = JSON.parse(e.body) as { archived: boolean; user: { username: string } };
      const who = this.store.getUserByName(user.username);
      if (failed && who) this.host.notice(who.id, `“${this.conversation(e.conversation_id).name}” is ${archived ? "archived" : "open again"} in the chat, but not outside. ${failed}`);
      else if (note && !failed) this.host.system(e.conversation_id, note);
    }
    this.db.prepare("DELETE FROM connector_events WHERE id = ?").run(eventId);
    const waits = this.runs.get(eventId);
    if (waits) waits(failed ? { error: failed } : answer);
    else if (e.type === "run" && e.message_id === null && e.user_id !== null && (failed || text)) this.host.notice(e.user_id, `/${(JSON.parse(e.body) as { command: string }).command}: ${failed ?? text}`);
    return { ok: true };
  }

  private finishRun(connectorId: number, e: EventRow, channelId: number, body: Obj, failed: string | null, answer: ConnectorAnswer, line: (v: unknown, at: string, max: number) => string | undefined): void {
    const to = line(body.to, "to", 200);
    const note = line(body.note, "note", 300);
    const author = e.user_id === null ? null : this.store.getUserById(e.user_id);
    let where = e.conversation_id;
    if (!failed) {
      if (body.thread !== undefined && !isObject(body.thread)) bad("thread must be an object");
      if (body.sent !== undefined && (!isObject(body.sent) || !body.thread)) bad("sent needs thread too: the conversation it began");
      const ref = body.ref === undefined ? undefined : this.ref(body.ref);
      const sent = body.sent as Obj | undefined;
      const sentText = sent ? this.text(sent.text) : "";
      const sentRef = sent?.ref === undefined ? undefined : this.ref(sent.ref, "sent.ref");
      if (body.thread) {
        const saved = this.saveThread(connectorId, channelId, body.thread as Obj);
        if (sent || saved.created) {
          where = answer.open = saved.id;
          if (author && this.store.isMember(channelId, author.id) && this.store.addMember(saved.id, author.id)) this.host.push(saved.id);
        }
        if (sent && author && !(sentRef && this.had(channelId, sentRef))) {
          const out = { to: line(sent.to, "sent.to", 200) ?? this.recipients(saved.id, ""), state: "sent" };
          const m = this.store.addMessage(saved.id, author.id, sentText, "text", null, undefined, { out });
          if (sentRef) this.keepRef(channelId, sentRef, m.id);
          this.host.publish(saved.id, m);
        }
      }
      // For who used it: everyone reads for themselves.
      if (isObject(body.thread) && body.thread.unread === true && e.user_id !== null) {
        const id = this.threadId(channelId, this.ref(body.thread.ref, "thread.ref"));
        if (id !== null) {
          this.store.unseeThread(id, e.user_id);
          this.host.push(id);
        }
      }
      // So that its copy in "Sent", when that's read, isn't taken for a new message.
      if (e.message_id !== null && ref) this.keepRef(channelId, ref, e.message_id);
    }
    const m = e.message_id === null ? null : this.store.getMessage(e.message_id);
    if (m?.out) {
      this.store.setOut(m.id, { to: to ?? m.out.to, state: failed ? "failed" : "sent", ...(failed ? { error: failed } : {}) });
      this.host.publish(m.conversationId, this.store.getMessage(m.id)!);
    }
    if (note && !failed && where !== null) this.host.system(where, note);
  }

  /** Everything under /api/connector: only for connectors, and all they can use. */
  async handle(req: http.IncomingMessage, method: string, url: URL, connectorId: number, json: () => Promise<Obj>): Promise<unknown> {
    const p = url.pathname.slice("/api/connector".length);
    const object = async () => {
      const body: unknown = await json();
      return isObject(body) ? body : bad("Expected a JSON object");
    };
    if (p === "" && method === "GET") return this.me(connectorId);
    if (p === "" && method === "PUT") {
      const now = parseDescribe(await object());
      const described = JSON.stringify(now);
      if (described !== (this.db.prepare("SELECT describe FROM connectors WHERE user_id = ?").pluck().get(connectorId) as string | null)) {
        this.db.prepare("UPDATE connectors SET describe = ? WHERE user_id = ?").run(described, connectorId);
        const plain = now.commands.find((c) => c.plain)?.name;
        for (const id of this.channelsOf(connectorId)) {
          const before = this.plainAt(id);
          // Nobody agreed to another command.
          if (before && before !== plain) this.savePlain(id, null, `${repliesText(this.label(id), false, plain)} This changed because ${this.at(id)!.name} did.`);
          else this.host.push(id); // its commands are new
        }
      }
      return this.me(connectorId);
    }
    if (p === "/events" && method === "GET") return this.poll(url, req, connectorId);
    if (p === "/messages" && method === "GET") return this.posted(connectorId, Number(url.searchParams.get("channel")));
    if (method === "POST") {
      const m = /^\/events\/(\d{1,15})$/.exec(p);
      if (m) return this.finish(connectorId, Number(m[1]), await object());
      if (p === "/messages") return this.message(connectorId, await object());
      if (p === "/messages/sync") return this.sync(connectorId, await object());
      if (p === "/messages/change") return this.change(connectorId, await object());
      if (p === "/files") return this.file(req, url, connectorId);
      if (p === "/typing") return this.typingThere(connectorId, await object());
      if (p === "/channel") return this.saveChannel(connectorId, await object());
      if (p === "/threads") {
        const { channel, ...thread } = await object();
        return { thread: this.saveThread(connectorId, this.ownChannel(connectorId, channel), thread).id };
      }
    }
    throw new ConnectorError(404, "Not found. See /docs/connectors");
  }

  // ----------------------------------------------------------- what people do

  private recipients(threadId: number, command: string): string {
    const to = this.thread(threadId)?.to ?? {};
    return to[command] || to[""] || this.at(threadId)?.name || "outside";
  }

  /**
   * Someone uses a connector's command. `user`: who they are, from their session. `plain`: they wrote a message without a command,
   * and their client showed that it goes out. `sure`: they just confirmed that, which is needed once.
   */
  async run(me: User, user: PluginUser, conversationId: number, name: string, text: string, plain?: { sure: boolean }): Promise<ConnectorAnswer> {
    if (!this.store.isMember(conversationId, me.id)) throw new ConnectorError(404, "No such conversation");
    const c = this.at(conversationId);
    const command = c && this.described(c.connectorId)?.commands.find((x) => x.name === name);
    if (!c || !command) throw new ConnectorError(404, `Unknown command /${cleanLine(name, 40)}. Try /help`);
    const thread = this.thread(conversationId);
    if (command.where === "thread" && !thread) throw new ConnectorError(409, `/${name} is for a conversation from outside. Open one first: /open`);
    if (command.example && !command.optional && !text.trim()) throw new ConnectorError(400, `Usage: /${name} ${command.example}`);
    if (!command.example && text.trim()) throw new ConnectorError(400, `Nothing goes after /${name}`);
    if (text.length > MAX_BODY) throw new ConnectorError(400, `Too long (limit ${MAX_BODY} characters)`);
    if (plain) {
      if (this.plainAt(c.channelId) !== name) throw new ConnectorError(409, "Replies aren't direct here anymore. Nothing was sent.");
      if (!this.confirmed(c.channelId, me.id)) {
        if (!plain.sure) throw new ConnectorError(409, "This goes to someone outside, which has to be confirmed once. Nothing was sent.");
        this.db.prepare("INSERT OR IGNORE INTO connector_plain_ok (conversation_id, user_id) VALUES (?, ?)").run(c.channelId, me.id);
        this.host.push(c.channelId);
      }
    }
    const online = this.online(c.connectorId);
    const at = { channelId: c.channelId, conversationId, userId: me.id };

    if (command.sends && command.where === "thread") {
      let file: Obj | undefined;
      let shown = text;
      if (command.file) {
        const f = this.db
          .prepare(
            `SELECT f.id, f.name, f.size, f.content_type AS contentType FROM files f JOIN messages m ON m.id = f.message_id
             WHERE m.conversation_id = ? AND m.user_id = ? AND m.kind = 'file' AND f.expired = 0 ORDER BY m.id DESC LIMIT 1`,
          )
          .get(conversationId, me.id) as { id: string; name: string; size: number; contentType: string } | undefined;
        if (!f) throw new ConnectorError(409, `Upload the file here first. /${name} then sends the last one you uploaded.`);
        file = { name: f.name, size: f.size, contentType: f.contentType, url: fileUrl(f.id, f.name) };
        shown = `${text}${text ? "\n" : ""}📎 ${f.name}`.slice(0, MAX_BODY);
      }
      this.stopTyping(`${conversationId} ${me.id}`);
      this.host.beforePost(conversationId, me);
      const m = this.store.addMessage(conversationId, me.id, shown || `/${name}`, "text", null, undefined, { out: { to: command.addressed ? cleanLine(typedAddresses(text), 200) || NO_ADDRESS : this.recipients(conversationId, name), state: "sending" } });
      this.host.publish(conversationId, m);
      this.addEvent(c.connectorId, "run", { command: name, text, user, data: thread!.data, ...(file ? { file } : {}) }, { ...at, messageId: m.id });
      return online ? {} : { note: `${c.name} isn't running right now. It sends this as soon as it's back.` };
    }

    if (!online) throw new ConnectorError(503, `${c.name} isn't running right now. Nothing was done. Try again later.`);
    const id = this.addEvent(c.connectorId, "run", { command: name, text, user }, at);
    const answer = await new Promise<ConnectorAnswer | { error: string } | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), this.host.runMs ?? RUN_MS);
      this.runs.set(id, (r) => (clearTimeout(timer), resolve(r)));
    });
    this.runs.delete(id);
    if (!answer) {
      // If it never got it, it must not do it later, when nobody expects that anymore.
      if (this.db.prepare("DELETE FROM connector_events WHERE id = ? AND acked = 0").run(id).changes) throw new ConnectorError(504, `${c.name} isn't answering. Nothing was done. Try again later.`);
      throw new ConnectorError(504, `${c.name} is still busy with that, and may still do it. So look before you try again.`);
    }
    if ("error" in answer) throw new ConnectorError(422, answer.error);
    return answer;
  }

  /** Someone here archived a thread, or reopened it by writing in it. */
  archived(conversationId: number, archived: boolean, by: User): void {
    const c = this.at(conversationId);
    if (c && this.thread(conversationId)) this.addEvent(c.connectorId, "archived", { archived, user: { username: by.username } }, { channelId: c.channelId, conversationId });
  }

  /** Is this a connector's channel (not a thread in it)? */
  isHome(conversationId: number): boolean {
    return this.at(conversationId)?.channelId === conversationId;
  }

  /** Someone has a conversation from outside on their screen. True: there was something new in it for them. */
  opened(conversationId: number, me: User): boolean {
    if (me.bot || !this.store.isOutsideThread(conversationId) || !this.store.seeThread(conversationId, me.id)) return false;
    const c = this.at(conversationId);
    if (c && this.described(c.connectorId)?.opened) this.addEvent(c.connectorId, "opened", { user: { username: me.username } }, { channelId: c.channelId, conversationId });
    return true;
  }

  renamed(conversationId: number): void {
    const c = this.at(conversationId);
    if (c?.channelId === conversationId) this.channelsChanged(c.connectorId);
  }

  // ---------------------------------------------------------------- admins

  list(me: User): ConnectorInfo[] {
    const unused = (this.host.builtin?.names() ?? [])
      .filter((name) => !this.store.getUserByName(name))
      .map((name): ConnectorInfo => {
        const d = parseDescribe(this.host.builtin!.describe(name));
        return { name, about: d.about, online: false, lastSeenAt: null, known: true, settings: d.settings, commands: d.commands.map((c) => c.name), leftOut: [], builtin: true, channels: [] };
      });
    const rows = this.db
      .prepare("SELECT u.id, u.username, c.builtin, (SELECT MAX(last_used_at) FROM devices d WHERE d.user_id = u.id) AS lastSeenAt FROM connectors c JOIN users u ON u.id = c.user_id ORDER BY u.username")
      .all() as { id: number; username: string; builtin: number; lastSeenAt: string | null }[];
    const used = rows.map((r): ConnectorInfo => {
      const d = this.described(r.id);
      return {
        name: r.username,
        about: d?.about ?? "",
        online: this.online(r.id),
        lastSeenAt: d ? r.lastSeenAt : null,
        known: d !== null,
        settings: d?.settings ?? [],
        commands: d?.commands.map((c) => c.name) ?? [],
        leftOut: d?.leftOut ?? [],
        ...(r.builtin ? { builtin: true } : {}),
        channels: this.channelsOf(r.id).map((id) => this.channelInfo(id, me)),
      };
    });
    return [...used, ...unused].sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------------------------------------------------- those that come with /dev/x

  private isBuiltin(id: number): boolean {
    return !!this.db.prepare("SELECT builtin FROM connectors WHERE user_id = ?").pluck().get(id);
  }

  /** Runs those that have a channel, and no others. Each start gets a token of its own, which is never shown or kept. */
  runBuiltin(): void {
    const { builtin } = this.host;
    const rows = this.db.prepare("SELECT c.user_id AS id, u.username AS name FROM connectors c JOIN users u ON u.id = c.user_id WHERE c.builtin = 1").all() as { id: number; name: string }[];
    for (const { id, name } of rows) {
      const needed = this.channelsOf(id).length > 0;
      if (!builtin || needed === builtin.running(name)) continue;
      this.forget(id);
      this.store.revokeAllDevices(id);
      if (needed) builtin.start(name, this.newToken(id));
      else builtin.stop(name);
    }
  }

  private named(name: string): number {
    const u = this.store.getUserByName(name.toLowerCase());
    if (!u?.connector) throw new ConnectorError(404, `No connector named ${cleanLine(name, 40)}. See /connectors`);
    return u.id;
  }

  private newToken(id: number): string {
    return this.store.createDevice(id, "connector", { token: newConnectorToken() }).token;
  }

  /** `name` is a valid and free username. */
  create(name: string): string {
    if (this.host.builtin?.describe(name)) throw new ConnectorError(409, `${name} comes with /dev/x, so there's nothing to create. Give it a channel: /connectors attach ${name} #channel`);
    return this.insert(name);
  }
  private insert(name: string): string {
    return this.db.transaction(() => {
      const id = Number(this.db.prepare("INSERT INTO users (username, is_bot, is_connector, created_at) VALUES (?, 1, 1, ?)").run(name, new Date().toISOString()).lastInsertRowid);
      this.db.prepare("INSERT INTO connectors (user_id) VALUES (?)").run(id);
      return this.newToken(id);
    })();
  }

  renewToken(name: string): string {
    const id = this.named(name);
    if (this.isBuiltin(id)) throw new ConnectorError(409, `${name} comes with /dev/x and needs no token`);
    this.store.revokeAllDevices(id);
    this.forget(id);
    return this.newToken(id);
  }

  /** Ends what it's waiting for. */
  private forget(id: number): void {
    this.tokens.set(id, (this.tokens.get(id) ?? 0) + 1);
    this.waiting.get(id)?.replace();
    this.seen.delete(id);
    this.typingNews.delete(id);
  }

  delete(name: string, me: User): void {
    const id = this.named(name);
    for (const channel of this.channelsOf(id)) this.remove(channel, me);
    this.runBuiltin();
    this.forget(id);
    this.store.deleteUser(id);
  }

  attach(name: string, conversationId: number, me: User): ConnectorChannel {
    this.reachable(conversationId, me);
    const own = name.toLowerCase();
    const fresh = !this.store.getUserByName(own) && this.host.builtin?.describe(own);
    const id = fresh ? -1 : this.named(name);
    if (this.store.conversationType(conversationId) === "dm" || this.store.parentOf(conversationId) !== null) throw new ConnectorError(400, "A connector needs a channel or a group");
    const now = this.at(conversationId);
    if (now) throw new ConnectorError(409, now.connectorId === id ? `${now.name} is already in ${this.label(conversationId)}` : `${this.label(conversationId)} belongs to ${now.name}. A channel can only have one connector.`);
    if (fresh) {
      this.insert(own);
      this.db.prepare("UPDATE connectors SET builtin = 1, describe = ? WHERE user_id = ?").run(JSON.stringify(parseDescribe(fresh)), this.named(own));
    }
    this.db.prepare("INSERT INTO connector_channels (conversation_id, connector_id) VALUES (?, ?)").run(conversationId, this.named(own));
    for (const s of this.described(this.named(own))?.settings ?? []) if (s.default) this.saveSetting(conversationId, s.name, s.default);
    this.runBuiltin();
    this.host.push(conversationId);
    for (const t of this.followed(conversationId)) this.host.push(t);
    this.host.system(conversationId, `${me.username} connected ${name.toLowerCase()} here. Each conversation from outside gets a thread: /open opens it. What you write stays in the chat, except what you send with one of its commands.`);
    this.channelsChanged(this.named(own));
    return this.channelInfo(conversationId, me);
  }

  /** The channel and its threads stay, as they are. What wasn't sent yet isn't sent anymore. */
  detach(conversationId: number, me: User): string {
    const { name } = this.mine(conversationId, me);
    this.remove(conversationId, me);
    this.runBuiltin();
    return name;
  }

  private remove(conversationId: number, me: User): void {
    const c = this.at(conversationId)!;
    const open = this.db.prepare("SELECT id, message_id FROM connector_events WHERE channel_id = ? AND type = 'run'").all(conversationId) as { id: number; message_id: number | null }[];
    this.db.prepare("DELETE FROM connector_channels WHERE conversation_id = ?").run(conversationId);
    for (const [key, t] of this.typers) if (t.channelId === conversationId) (clearTimeout(t.timer), this.typers.delete(key), this.typingNews.get(t.connectorId)?.delete(key));
    for (const e of open) {
      const m = e.message_id === null ? null : this.store.getMessage(e.message_id);
      if (m?.out) {
        this.store.setOut(m.id, { to: m.out.to, state: "failed", error: `${c.name} was disconnected` });
        this.host.publish(m.conversationId, this.store.getMessage(m.id)!);
      }
      this.runs.get(e.id)?.({ error: `${c.name} was disconnected` });
    }
    for (const id of [conversationId, ...this.followed(conversationId)]) this.host.push(id);
    this.host.system(conversationId, `${me.username} disconnected ${c.name} from here`);
    this.channelsChanged(c.connectorId);
  }

  /** The open threads that someone has in their list. */
  private followed(channelId: number): number[] {
    return this.db.prepare("SELECT id FROM conversations c WHERE parent_id = ? AND archived_at IS NULL AND EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id)").pluck().all(channelId) as number[];
  }

  /** Admins manage every public channel, and the groups they're in. */
  private reachable(conversationId: number, me: User): void {
    const type = this.store.conversationType(conversationId);
    if (!type || (type !== "channel" && !this.store.isMember(conversationId, me.id))) throw new ConnectorError(404, "No such conversation");
  }
  private mine(conversationId: number, me: User) {
    this.reachable(conversationId, me);
    const c = this.at(conversationId);
    if (c?.channelId !== conversationId) throw new ConnectorError(409, "There's no connector there. See /connectors");
    return c;
  }

  info(conversationId: number, me: User): ConnectorChannel {
    this.mine(conversationId, me);
    return this.channelInfo(conversationId, me);
  }

  private saveSetting(channelId: number, name: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO connector_settings (conversation_id, name, value) VALUES (?, ?, ?)").run(channelId, name, encrypt(this.host.key, this.aad(channelId, name), value));
  }

  /** Null: forget it. All of them or none. */
  set(conversationId: number, changes: Obj, me: User): ConnectorChannel {
    const c = this.mine(conversationId, me);
    const defs = this.described(c.connectorId)?.settings ?? [];
    const known = defs.map((s) => s.name);
    const entries = Object.entries(changes);
    if (!entries.length) bad("Nothing to change");
    for (const [name, value] of entries) {
      if (!known.includes(name)) throw new ConnectorError(404, `${c.name} has no setting ${cleanLine(name, 40)}. ${known.length ? `It has ${known.join(", ")}` : "It has none, or it hasn't connected yet"}`);
      if (value !== null && (typeof value !== "string" || !value.trim() || value.length > 4_000)) bad(`${name}: expected 1 to 4000 characters`);
      const { choices } = defs.find((s) => s.name === name)!;
      if (value !== null && choices && !choices.includes((value as string).trim())) bad(`${name} can be ${choices.join(", ")}`);
    }
    this.db.transaction(() => {
      for (const [name, value] of entries)
        if (value === null) this.db.prepare("DELETE FROM connector_settings WHERE conversation_id = ? AND name = ?").run(conversationId, name);
        else this.saveSetting(conversationId, name, (value as string).trim());
      // What was wrong may be right now. If it isn't, the connector says so.
      this.db.prepare("UPDATE connector_channels SET problem = NULL WHERE conversation_id = ?").run(conversationId);
    })();
    this.channelsChanged(c.connectorId);
    return this.channelInfo(conversationId, me);
  }
}
