// The connector library: import { Connector } from "devx/connector".
// It describes itself to the chat, opens every channel it's given (each with its own settings), keeps trying while the chat
// can't be reached, and makes sure that a command is never carried out twice. CONNECTORS.md has the contract behind it.
import { setTimeout as sleep } from "node:timers/promises";
import type { KeyName } from "@devx/protocol";
import { MAX_BODY } from "@devx/protocol";
import { ApiError } from "./api.js";
import { splitText } from "./bot.js";
import { defaultServer } from "./config.js";

/** Something wrong with the request itself: trying again won't help. */
export { ApiError } from "./api.js";

export interface Setting {
  name: string;
  about: string;
  /** Typed in a hidden input, and never shown again. */
  secret?: boolean;
  /** A channel isn't opened until it has all of these. */
  required?: boolean;
  example?: string;
  /** The only values it can have. */
  choices?: string[];
  /** It's only used, and only needed, while these others have one of these values: { provider: ["gmail", "imap"] }. */
  when?: Record<string, string[]>;
  /** What it starts with in a new channel. Not for secrets. Channels that are there already keep what they have. */
  default?: string;
}

/** How to set it up, step by step: /connectors setup shows it. See "Guides" in the docs. */
export interface Guide {
  /** Markdown. {channel} and {name-of-a-setting} are filled in. */
  text: string;
  /** As for a setting. */
  when?: Record<string, string[]>;
}

/** Someone outside. */
export interface Person {
  name: string;
  address?: string;
}

/** A conversation with someone outside. `ref` is your own id for it. All that's left out stays as it is. */
export interface ThreadInput {
  ref: string;
  /** Needed the first time. With a message it's only for a new thread, so nobody's renaming is undone. */
  title?: string;
  /** Who gets what's sent: "Jane", or by command: { reply: "Jane", replyall: "Jane, Tom" }. */
  to?: string | Record<string, string>;
  /** Username of who takes care of it, or null. */
  assignee?: string | null;
  pinned?: boolean;
  archived?: boolean;
  /** With a command's answer: it counts as unread again for who used it. */
  unread?: true;
  /** Something small of yours (16 KB of JSON) that comes back as thread.data with each command, like what to answer to. */
  data?: object | null;
}

/** Something you posted, and how it stood at your side when you last said so (left out: you never did). */
export interface Posted {
  ref: string;
  /** Its conversation's. */
  thread: string;
  /** When it was posted here. */
  at: string;
  gone?: boolean;
  read?: boolean;
}
/** How one of them stands at your side now. All that's left out stays as it is. */
export interface SyncInput {
  ref: string;
  /** Put away there: archived, deleted, moved. */
  gone?: boolean;
  /** Read there, which counts for everyone here. */
  read?: boolean;
  /** It was done from here, by your own command or `opened`: it's only noted. */
  here?: boolean;
}

/** A conversation, as you get it with a command. */
export interface Thread {
  ref: string;
  title: string;
  data: any;
}

export interface MessageInput {
  /** Your own id for it. The same one again is ignored, so after a restart you can simply send the last few again. */
  ref: string;
  from: Person;
  text: string;
  /** Its conversation. Without it, the message goes into the channel itself. */
  thread?: ThreadInput;
  /** Refs of earlier messages, the nearest first. If `thread` is new but the chat has one of these, the message goes to that one's thread. */
  answers?: string[];
  /** "out": sent to them from elsewhere, like from a phone's mail app. "note": a note kept there. Default "in": from them. */
  how?: "in" | "out" | "note";
  /** Shown above the text, with the sender's address, like an email's subject. `at`: when it was written. Ignored by servers from before 2.16. */
  details?: { title?: string; to?: string; cc?: string; at?: Date | string };
  /** How many files come right after it, with `of`. The channel's line for a new thread then says so. */
  files?: number;
  /** The ref of a message it belongs to, so it isn't announced in the channel by itself. */
  of?: string;
}

export interface FileInput {
  ref: string;
  from: Person;
  name: string;
  content: Uint8Array;
  /** The ref of a thread that exists already. */
  thread?: string;
  how?: "in" | "out" | "note";
  /** The ref of the message it was attached to. Then only that message is announced in the channel. */
  of?: string;
}

/** Who used a command. */
export interface RunUser {
  username: string;
  ssoVerified?: boolean;
  sso?: { issuer: string; subject: string } | null;
}

export interface SentFile {
  name: string;
  size: number;
  contentType: string;
  content(): Promise<Buffer>;
}

export interface Run<State = unknown> {
  channel: Channel<State>;
  /** The conversation it was used in. Always there for commands with where: "thread". */
  thread: Thread | null;
  text: string;
  user: RunUser;
  /** For commands with file: true. */
  file?: SentFile;
  /** It was started before, but not finished: the connector stopped in between. Only with `retry: true`. */
  again: boolean;
}

/** What a command did. All of it is optional. */
export interface RunResult {
  /** For who used it. */
  text?: string;
  /** One line for everyone in that conversation, like "mary marked this as spam". */
  note?: string;
  /** Who it went to in the end. */
  to?: string;
  /** Your id for what was sent, so that its copy in "Sent" isn't taken for a new message. */
  ref?: string;
  /** Changes to a thread, or a new one. */
  thread?: ThreadInput;
  /** With a new `thread`: the first message, sent by who used the command. */
  sent?: { text: string; ref?: string; to?: string };
}

export interface Command<State = unknown> {
  hint: string;
  /** An example of the text it takes. Leave it out if it takes none. */
  example?: string;
  optional?: boolean;
  where: "channel" | "thread";
  /** The text goes to someone outside. */
  sends?: boolean;
  /** With `sends`: the text starts with who gets it, like "tom@acme.com, jane@acme.com Text". People see those while they type. */
  addressed?: boolean;
  confirm?: boolean;
  /** It sends the last file its user uploaded in the thread. */
  file?: boolean;
  /** Carry it out again after the connector stopped halfway. Only if doing it twice does no harm. */
  retry?: boolean;
  /**
   * Messages without a command can go out as this one, where an admin made replies direct (/channels set replies direct). They arrive as if people
   * had typed it, so there's nothing else to do. Only one command, with where: "thread", sends and an example.
   */
  plain?: boolean;
  /** A function key to suggest for it: F4 to F10 or F12. People's own keys come first. One with `sends` is only typed into the input. */
  key?: Exclude<KeyName, "F1" | "F2" | "F3">;
  /** Throw an Error to say it didn't work: its message is shown to who used it. */
  run(r: Run<State>): RunResult | string | void | Promise<RunResult | string | void>;
}

type Stop = () => unknown;

export interface ConnectorOptions<State = unknown> {
  about: string;
  settings?: Setting[];
  guides?: Guide[];
  commands?: Record<string, Command<State>>;
  /**
   * Called for every channel that has all it needs, also after its settings changed. Start watching the mailbox, and return what
   * stops that. If it throws, people see why in /connectors, and it's tried again later.
   */
  open?(channel: Channel<State>): Stop | void | Promise<Stop | void>;
  /** A thread was archived in the chat (or reopened by writing in it): do the same at your side. `{ note }` in the answer is shown in the thread, and an Error to who did it. */
  archived?(e: { channel: Channel<State>; thread: Thread; archived: boolean; user: RunUser }): unknown;
  /** Someone here has read what came in, for example to mark it as read at your side too. Once for each person, until something new comes in. */
  opened?(e: { channel: Channel<State>; thread: Thread; user: RunUser }): unknown;
  /**
   * Someone here is typing something for someone outside, or stopped: pass it on, if the other side can show that. It comes again
   * every few seconds while they type. `true` instead of a function: you only say who's typing there, with channel.typing().
   */
  typing?: true | ((e: { channel: Channel<State>; thread: Pick<Thread, "ref">; user: { username: string }; on: boolean }) => unknown);
  /** From `/connectors create <name>`. Default: the DEVX_TOKEN environment variable. */
  token?: string;
  /** Default: DEVX_URL, or the server this package was downloaded from. */
  serverUrl?: string;
  log?: (text: string) => void;
}

interface ChannelData {
  id: number;
  type: string;
  name: string;
  settings: Record<string, string>;
  ready: boolean;
  state: unknown;
}
interface Me {
  name: string;
  channels: ChannelData[];
  leftOut: string[];
  /** Servers from before 2.14 don't say. */
  features?: string[];
}
interface Typing {
  channel: number;
  thread: { ref: string };
  user: { username: string };
  on: boolean;
}
interface Event {
  id: number;
  type: string;
  channel?: number;
  thread?: Thread | null;
  command?: string;
  text?: string;
  user?: RunUser;
  file?: { name: string; size: number; contentType: string; url: string };
  archived?: boolean;
  again?: boolean;
}

const WAIT_S = 25;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;
const STOPPED = "The connector stopped while it was doing this. Check whether it was done before you try again.";

/** One of the connector's channels, with its own settings and state. */
export class Channel<State = unknown> {
  /** @internal */
  stop: Stop | null = null;
  /** @internal */
  closed = false;
  /** @internal Once the first try to open it is over, whether that worked or not. */
  tried: Promise<void> = Promise.resolve();
  readonly id: number;
  readonly name: string;
  readonly settings: Readonly<Record<string, string>>;
  private saved: State | null;

  /** @internal */
  constructor(
    private readonly connector: Connector<State>,
    readonly data: ChannelData,
  ) {
    this.id = data.id;
    this.name = data.name;
    this.settings = data.settings;
    this.saved = data.state as State | null;
  }

  /** What you kept with saveState, like how far a mailbox was read. Null: nothing yet, so start from now, not with years of mail. */
  get state(): State | null {
    return this.saved;
  }

  /** Keeps something small (32 KB of JSON) for this channel, also when the connector is moved or reinstalled. */
  async saveState(state: State | null): Promise<void> {
    this.saved = state;
    await this.connector.call("POST", "/channel", { channel: this.id, state });
  }

  /** Says in /connectors what's wrong here, like a password that isn't accepted. Null: it works again. */
  async problem(text: string | null): Promise<void> {
    await this.connector.call("POST", "/channel", { channel: this.id, problem: text });
  }

  /**
   * Posts a message from outside. It returns once the chat has it, however long that takes, so save your state after it.
   * The answer: the ref of the thread it's in, for its files. Null: in the channel itself, or deleted since.
   */
  async message(m: MessageInput): Promise<string | null> {
    const text = m.text.trim() || "(empty)";
    const long = text.length > MAX_BODY;
    const note = "\n… (too long for a message: all of it is in message.txt)";
    const first = long ? splitText(text, MAX_BODY - note.length)[0]! + note : text;
    const { ref: thread = null } = await this.connector.call<{ ref?: string | null }>("POST", "/messages", { channel: this.id, ref: m.ref, from: m.from, text: first, ...(m.files ? { files: m.files } : {}), ...(m.of ? { of: m.of } : {}), ...(m.how ? { how: m.how } : {}), ...(m.thread ? { thread: m.thread } : {}), ...(m.details ? { details: m.details } : {}), ...(m.answers?.length ? { answers: m.answers.slice(0, 100) } : {}) });
    if (long && (thread || !m.thread)) await this.file({ ref: `${m.ref}#text`, of: m.of ?? m.ref, from: m.from, name: "message.txt", content: Buffer.from(text), ...(m.how ? { how: m.how } : {}), ...(thread ? { thread } : {}) });
    return thread;
  }

  /** It was changed outside. Null: deleted. */
  async change(ref: string, text: string | null): Promise<void> {
    const cut = text === null ? null : (splitText(text, MAX_BODY)[0] ?? "(empty)");
    await this.connector.call("POST", "/messages/change", { channel: this.id, ref, text: cut });
  }

  /** What came in lately and is here, to compare it with your side. The newest first, at most 5000. Needs "sync" in `features`. */
  async posted(): Promise<Posted[]> {
    return (await this.connector.call<{ messages: Posted[] }>("GET", `/messages?channel=${this.id}`)).messages;
  }

  /** Says what became of messages at your side: the chat archives, reopens and marks as read what changed. Needs "sync" in `features`. */
  async sync(list: SyncInput[]): Promise<void> {
    // What's still there first, so that nothing is archived because the rest of its conversation comes with the next part.
    const all = [...list].sort((a, b) => Number(a.gone ?? false) - Number(b.gone ?? false));
    for (let at = 0; at < all.length; ) {
      const part: SyncInput[] = [];
      for (let size = 0; at < all.length && part.length < 500 && size < 40_000; at++) {
        part.push(all[at]!);
        size += Buffer.byteLength(JSON.stringify(all[at]));
      }
      await this.connector.call("POST", "/messages/sync", { channel: this.id, messages: part });
    }
  }

  /** Posts a file from outside, for example an attachment. Post its message first. */
  async file(f: FileInput): Promise<void> {
    // These are in the request's address, which has a limit: one absurdly long name must not stop everything after it.
    const name = f.name.length > 200 ? f.name.slice(0, 180) + f.name.slice(-20) : f.name;
    const q = new URLSearchParams({ channel: String(this.id), ref: f.ref, name, from: f.from.name.slice(0, 200) });
    if (f.from.address) q.set("address", f.from.address.slice(0, 300));
    if (f.thread) q.set("thread", f.thread);
    if (f.how) q.set("how", f.how);
    if (f.of) q.set("of", f.of);
    await this.connector.call("POST", `/files?${q}`, f.content);
  }

  /**
   * Someone outside is typing in this thread, or stopped. Say it again every few seconds while they do: without that, it's gone
   * after about 10. It's fine if one gets lost, so this never throws, and does nothing on servers from before 2.14.
   */
  async typing(threadRef: string, name: string, on: boolean): Promise<void> {
    await this.connector.typingThere({ channel: this.id, thread: threadRef, name: name.slice(0, 200), on });
  }

  /** Makes a thread, or changes one: title, who it's for, assignee, pinned, archived. */
  async thread(t: ThreadInput): Promise<void> {
    await this.connector.call("POST", "/threads", { channel: this.id, ...t });
  }
}

export class Connector<State = unknown> {
  /** Its name in the chat, known once started. */
  name = "";
  private readonly token: string;
  private readonly serverUrl: string;
  private readonly log: (text: string) => void;
  private readonly commands: Record<string, Command<State>>;
  private readonly channels = new Map<number, Channel<State>>();
  /** Commands in one conversation go one after the other. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly ending = new AbortController();
  private loop: Promise<void> | null = null;
  /** What the chat server can do: "plain", "typing". Empty on servers from before 2.14. Known once started. */
  features: readonly string[] = [];

  constructor(private readonly opts: ConnectorOptions<State>) {
    const token = opts.token ?? process.env.DEVX_TOKEN;
    if (!token) throw new Error("No token. Set DEVX_TOKEN to the one /connectors create showed.");
    this.token = token;
    this.serverUrl = opts.serverUrl ?? process.env.DEVX_URL ?? defaultServer();
    this.commands = opts.commands ?? {};
    this.log = opts.log ?? ((t) => console.log(`${new Date().toISOString()} ${t}`));
  }

  /** Connects and opens its channels. Resolves once that's done; rejects if the chat refuses the token or the description. */
  async start(): Promise<void> {
    const me = await this.call<Me>("PUT", "", {
      v: 1,
      about: this.opts.about,
      settings: this.opts.settings ?? [],
      ...(this.opts.guides ? { guides: this.opts.guides } : {}),
      commands: Object.entries(this.commands).map(([name, { run: _, retry: __, ...c }]) => ({ name, ...c })),
      ...(this.opts.typing ? { typing: true } : {}), // older servers ignore what they don't know
      ...(this.opts.opened ? { opened: true } : {}),
    });
    this.name = me.name;
    this.features = me.features ?? [];
    this.log(`Connected as ${me.name}, in ${me.channels.length} channel${me.channels.length === 1 ? "" : "s"}`);
    if (me.leftOut.length) this.log(`The chat has its own ${me.leftOut.map((c) => `/${c}`).join(", ")}: give yours another name`);
    this.setChannels(me.channels);
    this.loop = this.listen();
    this.loop.catch((err: Error) => {
      this.log(`Stopped: ${err.message}`);
      process.exitCode = 1;
      void this.stop();
    });
  }

  /** Stops after finishing the commands it's busy with. */
  async stop(): Promise<void> {
    this.ending.abort();
    await this.loop?.catch(() => {});
    await Promise.all(this.queues.values());
    await Promise.all([...this.channels.values()].map((c) => this.close(c)));
    this.channels.clear();
  }

  // ---------------------------------------------------------------- requests

  /** @internal Keeps trying while the chat can't be reached or is busy. Throws when it says no. */
  async call<T = unknown>(method: string, path: string, body?: unknown, opts: { once?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    for (let wait = 1_000; ; wait = Math.min(wait * 2, 30_000)) {
      try {
        return await this.request<T>(method, path, body, opts);
      } catch (err) {
        const status = err instanceof ApiError ? err.status : -1;
        if (opts.once || opts.signal?.aborted || !(status === 0 || status === 429 || status >= 500)) throw err;
        if (wait === 1_000) this.log(`Trying again: ${(err as Error).message}`);
        // Commands that are being finished still get a few tries after stop().
        if (this.ending.signal.aborted && wait > 4_000) throw err;
        await sleep(wait, undefined, { signal: opts.signal }).catch(() => {});
      }
    }
  }

  private async request<T>(method: string, path: string, body: unknown, { timeoutMs = 60_000, signal }: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
    const raw = body instanceof Uint8Array;
    let res: Response;
    try {
      res = await fetch(new URL(`/api/connector${path}`, this.serverUrl), {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { "content-type": raw ? "application/octet-stream" : "application/json" }) },
        ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
        redirect: "manual",
        signal: AbortSignal.any([AbortSignal.timeout(raw ? 30 * 60_000 : timeoutMs), ...(signal ? [signal] : [])]),
      });
    } catch (err) {
      throw new ApiError(0, `Can't reach ${this.serverUrl} (${(err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message})`);
    }
    const answer = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (res.status === 401) throw new ApiError(401, "The chat refused the token. An admin can make a new one: /connectors renew-token <name>");
    if (!res.ok) throw new ApiError(res.status, answer?.error ?? `HTTP ${res.status}`);
    if (!answer) throw new ApiError(0, `${this.serverUrl} gave no usable answer: is something else in front of it?`);
    return answer;
  }

  /** @internal */
  async typingThere(body: object): Promise<void> {
    if (!this.features.includes("typing")) return;
    await this.call("POST", "/typing", body, { once: true, timeoutMs: 10_000 }).catch((err: Error) => this.log(`typing: ${err.message}`));
  }

  private typingHere(t: Typing): void {
    const { typing } = this.opts;
    const channel = this.channels.get(t.channel);
    if (typeof typing !== "function" || !channel?.data.ready) return;
    void (async () => typing({ channel, thread: t.thread, user: t.user, on: t.on }))().catch((err: Error) => this.log(`typing: ${err.message}`));
  }

  // ---------------------------------------------------------------- channels

  private setChannels(list: ChannelData[]): void {
    const same = (a: ChannelData, b: ChannelData) => a.ready === b.ready && a.name === b.name && JSON.stringify(a.settings) === JSON.stringify(b.settings);
    for (const [id, c] of this.channels) {
      const now = list.find((x) => x.id === id);
      if (now && same(now, c.data)) continue;
      this.channels.delete(id);
      void this.close(c);
    }
    for (const data of list) {
      if (this.channels.has(data.id)) continue;
      const c = new Channel<State>(this, data);
      this.channels.set(data.id, c);
      if (data.ready) c.tried = new Promise((tried) => void this.open(c, tried));
      else this.log(`${data.name}: waiting for its settings`);
    }
  }

  private async open(c: Channel<State>, tried: () => void): Promise<void> {
    for (let wait = FIRST_RETRY_MS; !c.closed; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
      try {
        const stop = (await this.opts.open?.(c)) ?? null;
        if (c.closed) return void (tried(), await stop?.());
        c.stop = stop;
        tried();
        this.log(`${c.name}: open`);
        return await c.problem(null);
      } catch (err) {
        tried();
        if (c.closed) return;
        this.log(`${c.name}: ${(err as Error).stack ?? err}`);
        await c.problem((err as Error).message || "It couldn't be opened").catch(() => {});
        await sleep(wait, undefined, { signal: this.ending.signal }).catch(() => {});
        if (this.ending.signal.aborted) return;
      }
    }
  }

  private async close(c: Channel<State>): Promise<void> {
    c.closed = true;
    try {
      await c.stop?.();
    } catch (err) {
      this.log(`${c.name}: couldn't stop: ${(err as Error).message}`);
    }
    c.stop = null;
  }

  // ------------------------------------------------------------------ events

  private async listen(): Promise<void> {
    const { signal } = this.ending;
    let after = 0;
    let waiting: Event[] = [];
    while (!signal.aborted) {
      let events: Event[];
      let typing: Typing[];
      try {
        ({ events, typing = [] } = await this.call<{ events: Event[]; typing?: Typing[] }>("GET", `/events?after=${after}&wait=${waiting.length ? 0 : WAIT_S}`, undefined, { timeoutMs: (WAIT_S + 15) * 1000, signal }));
      } catch (err) {
        if (signal.aborted) return;
        throw err;
      }
      // Asking again told the chat that we have the earlier ones. Only now they're started: if we stop halfway, it marks them as
      // `again` next time, and nothing is sent twice.
      for (const e of waiting) this.take(e);
      for (const t of typing) this.typingHere(t);
      waiting = events;
      after = events.at(-1)?.id ?? after;
    }
  }

  private take(e: Event): void {
    if (e.type === "channels") {
      void this.call<Me>("GET", "").then((me) => this.setChannels(me.channels), (err: Error) => this.log(err.message));
      return;
    }
    const key = `${e.channel} ${e.thread?.ref ?? ""}`;
    const queue = (this.queues.get(key) ?? Promise.resolve()).then(() => this.handle(e));
    this.queues.set(key, queue);
    void queue.then(() => this.queues.get(key) === queue && this.queues.delete(key));
  }

  private async handle(e: Event): Promise<void> {
    let answer: object = {};
    try {
      const channel = this.channels.get(e.channel ?? -1);
      if (!channel) throw new Error("That channel isn't open");
      await Promise.race([channel.tried, sleep(60_000, undefined, { ref: false })]); // at the start, commands can come first
      if (e.type === "archived") {
        const r = (await this.opts.archived?.({ channel, thread: e.thread!, archived: !!e.archived, user: e.user! })) as { note?: unknown } | null | undefined;
        if (typeof r?.note === "string") answer = { note: r.note };
      } else if (e.type === "opened") await this.opts.opened?.({ channel, thread: e.thread!, user: e.user! });
      else if (e.type === "run") {
        const c = this.commands[e.command!];
        if (!c) throw new Error(`This connector doesn't have /${e.command} anymore`);
        if (!channel.data.ready) throw new Error("This channel isn't set up yet. An admin can: /connectors set");
        if (e.again && !c.retry) throw new Error(STOPPED);
        const { file } = e;
        const r = await c.run({
          channel,
          thread: e.thread ?? null,
          text: e.text ?? "",
          user: e.user!,
          again: !!e.again,
          ...(file ? { file: { name: file.name, size: file.size, contentType: file.contentType, content: () => this.download(file.url) } } : {}),
        });
        answer = typeof r === "string" ? { text: r } : (r ?? {});
      }
    } catch (err) {
      this.log(`${e.type === "run" ? `/${e.command}` : e.type}: ${(err as Error).stack ?? err}`);
      answer = { error: (err as Error).message || "It didn't work" };
    }
    await this.finish(e, answer);
  }

  private async finish(e: Event, answer: object): Promise<void> {
    try {
      await this.call("POST", `/events/${e.id}`, answer);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return; // the thread or channel is gone
      this.log(`Couldn't report what became of /${e.command ?? e.type}: ${(err as Error).message}`);
      // It was done, but the answer itself was wrong: don't leave it open, or it counts as unfinished.
      // Something that went out must not look as if it didn't. For the rest, like /assign, the chat's no is the answer.
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && !("error" in answer))
        await this.call("POST", `/events/${e.id}`, this.commands[e.command ?? ""]?.sends ? { text: `It was done, but the connector's answer was wrong: ${err.message}` } : { error: err.message }).catch(() => {});
    }
  }

  private async download(url: string): Promise<Buffer> {
    const res = await fetch(new URL(url, this.serverUrl), { signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok) throw new Error(res.status === 404 ? "That file is gone" : `Couldn't get the file (HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }
}
