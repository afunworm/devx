// The bot library: import { Bot } from "devx/bot".
// It keeps the connection, answers what was missed while offline, and hands your code one message at a time per conversation.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { conversationLabel, MAX_BODY, normalizeChannel, normalizeUsername, type Conversation, type FileInfo, type Message, type ServerMessage } from "@devx/protocol";
import { Api, ApiError } from "./api.js";
import { defaultServer } from "./config.js";
import { Connection } from "./connection.js";

export interface BotOptions {
  /** From `/bots create <name>`. Default: the DEVX_TOKEN environment variable. */
  token?: string;
  /** Default: DEVX_URL, or the server this package was downloaded from. */
  serverUrl?: string;
  /** Answer messages missed while the bot was off, up to this old. Default 60; 0 = none. */
  catchUpMinutes?: number;
  log?: (text: string) => void;
}

export interface HistoryEntry {
  from: string;
  /** Written by this bot. */
  mine: boolean;
  text: string;
  file: FileInfo | null;
  at: Date;
}

/** How long an answer is kept while the server can't be reached. */
const UNREACHABLE_MS = 10 * 60_000;
const TYPING_MS = 3_000;
/** Live updates: at most one per this time, and again after a while without any, so that it stays on screen. */
const PROGRESS_MS = 400;
const PROGRESS_AGAIN_MS = 6_000;
const RETRY_MS = 10_000;
const RETRIES = 6;
const REMEMBER = 2_000;

/** Splits a long text into messages the server accepts, at line breaks or spaces where possible. */
export function splitText(text: string, max = MAX_BODY): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max + 1);
    let at = head.lastIndexOf("\n");
    if (at < max / 2) at = head.lastIndexOf(" ");
    if (at < max / 2) at = /[\uD800-\uDBFF]/.test(rest[max - 1]!) ? max - 1 : max; // never inside an emoji
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** A message for the bot. */
export class BotMessage {
  readonly id: number;
  /** Who wrote it. */
  readonly from: string;
  /** The text, without the "@bot" it starts with. */
  readonly text: string;
  readonly file: FileInfo | null;
  readonly at: Date;

  constructor(
    private readonly bot: Bot,
    readonly raw: Message,
    readonly conversation: Conversation,
  ) {
    this.id = raw.id;
    this.from = raw.username;
    this.text = bot.withoutName(raw.body);
    this.file = raw.file;
    this.at = new Date(raw.createdAt);
  }

  /** "#general", "@mary" or "◆ website". */
  get where(): string {
    return conversationLabel(this.conversation, this.bot.name);
  }

  /** Answers in the same conversation. Long texts become several messages. */
  async reply(text: string): Promise<void> {
    await this.bot.post(this.conversation.id, text);
  }

  /**
   * Shows what the bot is thinking or doing right now, live, below the messages. Call it as often as you like with the whole
   * text so far. It isn't saved: the next reply takes its place. Everyone in the conversation sees it.
   */
  progress(text: string): void {
    this.bot.progress(this.conversation.id, text, false);
  }

  /** Like progress(), for the answer itself while it's being written: "is thinking…" becomes "is typing…". Finish with reply(). */
  writing(text: string): void {
    this.bot.progress(this.conversation.id, text, true);
  }

  async replyWithFile(name: string, content: Buffer): Promise<void> {
    await this.bot.api.upload(this.conversation.id, name, content);
  }

  /** The conversation up to and including this message, oldest first: only what the bot may see. */
  async history(limit = 20): Promise<HistoryEntry[]> {
    const { messages } = await this.bot.api.history(this.conversation.id, { before: this.id + 1, limit });
    return messages.map((m) => ({ from: m.username, mine: m.username === this.bot.name, text: this.bot.withoutName(m.body), file: m.file, at: new Date(m.createdAt) }));
  }
}

export class Bot {
  /** Its name in the chat, known once started. */
  name = "";
  readonly api: Api;
  private readonly conn: Connection;
  private readonly log: (text: string) => void;
  private readonly maxAgeMs: number;
  private handler: ((msg: BotMessage) => unknown) | null = null;
  private conversations = new Map<number, Conversation>();
  /** Where each conversation had been read up to when it was first seen. */
  private floor = new Map<number, number>();
  /** Newest message received per conversation. */
  private newest = new Map<number, number>();
  private seen = new Set<number>();
  private queues = new Map<number, Promise<void>>();
  /** Messages received while catching up, to handle in order once that's done. */
  private buffer: { m: Message; missed: boolean }[] | null = null;
  private more = new Set<number>();
  private stopping = false;
  private live = new Map<number, { text: string; writing: boolean; sentAt: number; timer: NodeJS.Timeout | null }>();
  private started: { resolve: () => void; reject: (err: Error) => void } | null = null;

  constructor(opts: BotOptions = {}) {
    const token = opts.token ?? process.env.DEVX_TOKEN;
    if (!token) throw new Error("No token. Set DEVX_TOKEN to the one /bots create showed.");
    const serverUrl = opts.serverUrl ?? process.env.DEVX_URL ?? defaultServer();
    this.log = opts.log ?? ((t) => console.log(`${new Date().toISOString()} ${t}`));
    this.maxAgeMs = (opts.catchUpMinutes ?? 60) * 60_000;
    this.api = new Api(serverUrl, token);
    this.conn = new Connection(serverUrl, token);
    this.conn.on("message", (m) => this.onServer(m));
    this.conn.on("state", (state, detail) => {
      if (state === "offline") this.log(`Not connected to ${serverUrl}: ${detail}`);
      if (state !== "signed-out") return;
      const err = new Error("The server refused the token. An admin can make a new one: /bots renew-token <name>");
      if (this.started) this.started.reject(err);
      else this.log(err.message);
      this.started = null;
    });
  }

  /** Called for each message to the bot: every one in a dm, those that mention it elsewhere (or all, if an admin allowed that). */
  onMessage(handler: (msg: BotMessage) => unknown): this {
    this.handler = handler;
    return this;
  }

  /** Connects, and reconnects whenever the connection drops. Resolves once connected; rejects if the token is refused. */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.started = { resolve, reject };
      this.conn.start();
    });
  }

  /** Disconnects after finishing what it's answering. */
  async stop(): Promise<void> {
    this.handler = null;
    this.stopping = true;
    await Promise.all(this.queues.values());
    this.conn.close();
  }

  /** Posts without being asked: to "#channel", "@user" or a group's name. The bot has to be in it already. */
  async send(to: string, text: string): Promise<void> {
    const c = [...this.conversations.values()].find((x) =>
      to.startsWith("#") ? x.type === "channel" && x.name === normalizeChannel(to) : to.startsWith("@") ? x.type === "dm" && x.members.includes(normalizeUsername(to)) : x.type === "group" && x.name === to,
    );
    if (!c) throw new Error(`${this.name} isn't in ${to}. Invite it, or write it first in a dm.`);
    await this.post(c.id, text);
  }

  /** @internal */
  withoutName(body: string): string {
    const at = `@${this.name}`;
    if (!body.toLowerCase().startsWith(at.toLowerCase())) return body;
    const rest = body.slice(at.length);
    return /^([\s,:]|$)/.test(rest) ? rest.replace(/^[\s,:]+/, "") : body;
  }

  /** @internal */
  progress(conversationId: number, text: string, writing: boolean): void {
    const live = this.live.get(conversationId) ?? { text: "", writing, sentAt: 0, timer: null };
    this.live.set(conversationId, live);
    live.writing = writing;
    live.text = text.length > MAX_BODY ? text.slice(-MAX_BODY) : text; // the end is what's new
    live.timer ??= setTimeout(() => {
      live.timer = null;
      live.sentAt = Date.now();
      this.conn.send({ type: "progress", conversationId, text: live.text, writing: live.writing });
    }, Math.max(0, live.sentAt + PROGRESS_MS - Date.now()));
  }

  /** The next message takes its place; without one, `clear` takes it away. */
  private endProgress(conversationId: number, clear: boolean) {
    const live = this.live.get(conversationId);
    if (!live) return;
    if (live.timer) clearTimeout(live.timer);
    this.live.delete(conversationId);
    if (clear) this.conn.send({ type: "progress", conversationId, text: "" });
  }

  /** @internal Waits when the server says the bot posts too much, and keeps trying while it can't be reached. */
  async post(conversationId: number, text: string): Promise<void> {
    this.endProgress(conversationId, !text.trim());
    for (const body of splitText(text)) {
      const ref = randomUUID(); // a post whose confirmation got lost isn't posted twice
      const giveUp = Date.now() + UNREACHABLE_MS;
      let limited = 0;
      for (let wait = 1_000; ; wait = Math.min(wait * 2, 15_000)) {
        try {
          await this.api.post(conversationId, body, ref);
          break;
        } catch (err) {
          if (!(err instanceof ApiError)) throw err;
          if (err.status === 429 && ++limited < RETRIES) await sleep(RETRY_MS);
          else if ((err.status === 0 || err.status >= 500) && !this.stopping && Date.now() < giveUp) {
            if (wait === 1_000) this.log(`Couldn't post an answer, trying again: ${err.message}`);
            await sleep(wait);
          } else throw err;
        }
      }
    }
  }

  private track(c: Conversation) {
    this.conversations.set(c.id, c);
    if (!this.floor.has(c.id)) this.floor.set(c.id, c.lastReadMessageId);
  }

  private onServer(m: ServerMessage): void {
    switch (m.type) {
      case "hello": {
        this.name = m.user.username;
        this.conversations.clear();
        for (const c of m.conversations) this.track(c);
        this.log(`Connected as ${this.name}, in ${m.conversations.length} conversation${m.conversations.length === 1 ? "" : "s"}`);
        this.buffer ??= []; // not emptied: the last connection may have dropped while catching up
        this.more.clear();
        this.catchUp([...this.conversations.keys()]);
        this.started?.resolve();
        this.started = null;
        return;
      }
      case "conversation":
        return this.track(m.conversation);
      case "removed":
        this.conversations.delete(m.conversationId);
        this.floor.delete(m.conversationId);
        return;
      case "history":
        for (const x of m.messages) this.receive(x, true);
        if (m.more) this.more.add(m.conversationId);
        return;
      case "msg":
        // While catching up, changed messages are old ones sent again.
        return this.receive(m.message, !!this.buffer && m.message.editedAt !== null);
      case "pong": {
        // Everything asked for by catchUp has arrived.
        if (this.more.size) {
          const ids = [...this.more];
          this.more.clear();
          return this.catchUp(ids);
        }
        const missed = (this.buffer ?? []).sort((a, b) => a.m.id - b.m.id);
        this.buffer = null;
        for (const x of missed) this.take(x.m, x.missed);
        return;
      }
      case "error":
        return this.log(`The server says: ${m.message}`);
    }
  }

  private catchUp(ids: number[]) {
    if (ids.length) this.conn.send({ type: "catchup", conversations: ids.map((id) => ({ conversationId: id, after: Math.max(this.newest.get(id) ?? 0, this.floor.get(id) ?? 0) })) });
    this.conn.send({ type: "ping" });
  }

  private receive(m: Message, missed: boolean) {
    this.newest.set(m.conversationId, Math.max(this.newest.get(m.conversationId) ?? 0, m.id));
    if (this.buffer) this.buffer.push({ m, missed });
    else this.take(m, missed);
  }

  private take(m: Message, missed: boolean) {
    const c = this.conversations.get(m.conversationId);
    if (!c || m.username === this.name || m.kind === "system" || this.seen.has(m.id) || m.id <= (this.floor.get(m.conversationId) ?? 0)) return;
    this.seen.add(m.id);
    if (this.seen.size > REMEMBER) this.seen.delete(this.seen.values().next().value!);
    if (missed && Date.now() - new Date(m.createdAt).getTime() > this.maxAgeMs) return;
    const queue = (this.queues.get(c.id) ?? Promise.resolve()).then(() => this.handle(new BotMessage(this, m, c)));
    this.queues.set(c.id, queue);
    void queue.then(() => this.queues.get(c.id) === queue && this.queues.delete(c.id));
  }

  private async handle(msg: BotMessage): Promise<void> {
    if (!this.handler) return;
    // Marked as read before answering: a message that crashes the bot isn't tried again at every start.
    this.conn.send({ type: "read", conversationId: msg.conversation.id, messageId: msg.id });
    const typing = () => {
      this.conn.send({ type: "typing", conversationId: msg.conversation.id });
      const live = this.live.get(msg.conversation.id);
      if (live && !live.timer && Date.now() - live.sentAt > PROGRESS_AGAIN_MS) this.progress(msg.conversation.id, live.text, live.writing);
    };
    typing();
    const timer = setInterval(typing, TYPING_MS);
    try {
      await this.handler(msg);
    } catch (err) {
      this.log(`Couldn't answer ${msg.from} in ${msg.where}: ${(err as Error).stack ?? err}`);
      await msg.reply("Sorry, something went wrong. The details are in my log.").catch(() => {});
    } finally {
      clearInterval(timer);
      this.endProgress(msg.conversation.id, true);
    }
  }
}
