// The email connector: each channel is a mailbox, each thread a conversation. It uses /dev/x only through devx/connector, like
// anyone's connector could.
import { setTimeout as sleep } from "node:timers/promises";
import { ApiError, type Channel, Connector, type ConnectorOptions, type Run, type RunResult, type SyncInput, type ThreadInput } from "devx/connector";
import { about, commands, settings } from "./describe.js";
import { type GraphOptions, GraphMailbox } from "./graph.js";
import { type ImapOptions, ImapMailbox } from "./imap.js";
import { distinct, fitting, type Mail, type Mailbox, parseAddresses, parseCompose, parseForward, type Person, type Place, Refused, reSubject, same, titleOf, who } from "./mail.js";

const CHECK_MS = 20_000;
const DAY_MS = 86_400_000;
const MAX_DAYS = 30;
const MAX_WAIT_MS = 5 * 60_000;
/** Every how many checks the whole inbox is compared. */
const FOLLOW_EVERY = 3;
/** One failed check can be anything. After this many it's worth telling people. */
const FAILS = 3;
/** More than fit in what's kept with a thread. Leaving some out silently would be worse than not offering it. */
const MAX_RECIPIENTS = 60;

/** What's kept with a thread: how to answer its latest email. */
interface Data {
  key: unknown;
  subject: string;
  /** /reply */
  to: Person[];
  /** Only if somebody added them, with /recipients. */
  cc?: Person[];
  /** /replyall. Null: too many. */
  all: { to: Person[]; cc: Person[] } | null;
  /** The latest emails, to find them in the mailbox. */
  refs: string[];
  /** The email to forward, if that's not `key`: our own answer isn't what people want to pass on. */
  came?: unknown;
  /** Who it was before /recipients changed it. */
  was?: Pick<Data, "to" | "all">;
}

export interface EmailOptions extends Pick<ConnectorOptions, "token" | "serverUrl" | "log"> {
  /** For tests. */
  checkMs?: number;
  tls?: ImapOptions["tls"];
  microsoft?: Pick<GraphOptions, "login" | "graph">;
}

/** The chat keeps 16 KB with a thread. */
const MAX_DATA = 15_000;
function fit(d: Data): Data {
  const size = (x: Data) => JSON.stringify(x).length;
  if (size(d) <= MAX_DATA) return d;
  if (d.was) return fit({ ...d, was: undefined });
  const bare = (list: Person[]) => list.map((p) => ({ name: "", address: p.address }));
  const short: Data = { ...d, subject: d.subject.slice(0, 500), to: bare(d.to), ...(d.cc ? { cc: bare(d.cc) } : {}), all: d.all && { to: bare(d.all.to), cc: bare(d.all.cc) } };
  if (size(short) <= MAX_DATA) return short;
  const less = { ...short, all: null };
  return size(less) <= MAX_DATA ? less : { ...less, to: [] };
}

function recipientsOf(m: Mail, own: string): Pick<Data, "to" | "all"> {
  // An answer to what we sent goes to those we sent it to.
  const first = m.out ? m.to : m.replyTo.length ? m.replyTo : [m.from];
  const to = distinct(first, [own]);
  const all = { to: distinct([...to, ...m.to], [own]), cc: distinct(m.cc, [own, ...m.to.map((p) => p.address), ...to.map((p) => p.address)]) };
  return { to: (to.length ? to : distinct(first)).slice(0, MAX_RECIPIENTS), all: all.to.length + all.cc.length > MAX_RECIPIENTS ? null : all };
}

const shownTo = (d: Pick<Data, "to" | "cc" | "all">): Record<string, string> => ({ "": who([...d.to, ...(d.cc ?? [])]), forward: "the addresses you type first", replyall: d.all ? who([...d.all.to, ...d.all.cc]) || who(d.to) : "too many people" });

/** One mailbox and its channel. */
class Desk {
  /** Being sent right now, or sent by us: not news when it shows up in the sent folder. */
  private readonly ours = new Set<string>();
  private readonly ending = new AbortController();
  private loop: Promise<void> = Promise.resolve();
  private followAt = 0;
  /** Not in the inbox, at the last look. Only what's missing twice is gone: one odd answer mustn't archive everything. */
  private missing = new Set<string>();
  /** Emails being changed from here right now, and how often that happened: a look at the inbox meanwhile says nothing sure. */
  private changing = 0;
  private changes = 0;

  constructor(
    private readonly channel: Channel,
    readonly box: Mailbox,
    private readonly log: (text: string) => void,
    private readonly checkMs: number,
  ) {}

  private get own(): string {
    return this.channel.settings.address!.trim();
  }

  /** Rejects if the mailbox can't be opened. */
  async start(): Promise<void> {
    try {
      await this.box.check();
      await this.read();
    } catch (err) {
      await this.box.close();
      throw err;
    }
    this.loop = this.watch();
  }

  async stop(): Promise<void> {
    this.ending.abort();
    await this.box.close();
    await this.loop;
  }

  private async watch(): Promise<void> {
    const { signal } = this.ending;
    let fails = 0;
    let told = false;
    while (!signal.aborted) {
      await sleep(Math.min(this.checkMs * 2 ** fails, Math.max(MAX_WAIT_MS, this.checkMs)), undefined, { signal }).catch(() => {});
      if (signal.aborted) return;
      try {
        await this.read();
        fails = 0;
        if (told) await this.channel.problem(null);
        told = false;
      } catch (err) {
        if (signal.aborted) return;
        fails++;
        this.log(`${this.channel.name}: ${(err as Error).message}`);
        if (told || (fails < FAILS && !(err instanceof Refused))) continue;
        told = await this.channel.problem((err as Error).message).then(() => true, () => false);
      }
    }
  }

  private async read(): Promise<void> {
    // The first time, this only notes where to start from.
    if (this.channel.state === null) await this.news();
    await this.earlier();
    await this.news();
    await this.follow();
  }

  /** What people did in the mailbox itself: put away, brought back, read. The chat has the rest of the rules (its docs: "Put away at your side"). */
  private async follow(): Promise<void> {
    const how = this.channel.settings["follow-mailbox"] ?? "all";
    if (how === "no" || Date.now() < this.followAt || this.changing || this.ending.signal.aborted) return;
    const { changes } = this;
    const posted = await this.channel.posted();
    const refs = new Set(posted.map((m) => m.ref));
    // "<email>#1" and "<email>#text" are its files
    const mails = posted.filter((m) => !refs.has(m.ref.replace(/#(\d+|text)$/, "")) || !/#(\d+|text)$/.test(m.ref));
    this.followAt = Date.now() + FOLLOW_EVERY * this.checkMs;
    if (!mails.length) return;
    // It may have come in long before it was posted: see days-back
    const inbox = await this.box.inbox(new Date(Math.min(...mails.map((m) => Date.parse(m.at))) - (MAX_DAYS + 1) * DAY_MS));
    if (this.changing || this.changes !== changes) return void (this.followAt = 0);
    // If every email counts as read once it's here, that says nothing
    const reads = how === "all" && this.channel.settings["mark-read"] !== "always";
    const missing = new Set<string>();
    const list: SyncInput[] = [];
    for (const m of mails) {
      const there = inbox.get(m.ref);
      if (there) {
        const now = { ...(m.gone !== false ? { gone: false } : {}), ...(reads && m.read !== there.read ? { read: there.read } : {}) };
        if (Object.keys(now).length) list.push({ ref: m.ref, ...now });
      } else if (!m.gone) {
        if (this.missing.has(m.ref)) list.push({ ref: m.ref, gone: true });
        else missing.add(m.ref);
      }
    }
    this.missing = missing;
    if (missing.size) this.followAt = 0;
    await this.channel.sync(list);
  }

  private async change<T>(f: () => Promise<T>): Promise<T> {
    this.changing++;
    try {
      return await f();
    } finally {
      this.changing--;
      this.changes++;
    }
  }

  /** The last days, if somebody wants them, now or later. Stopped halfway, it starts again: the chat has each email only once. */
  private async earlier(): Promise<void> {
    const days = Number(this.channel.settings["days-back"] ?? 0);
    const state = this.channel.state as { back?: number };
    if (days <= (state.back ?? 0)) return;
    for await (const mail of this.box.older(new Date(Date.now() - days * DAY_MS))) {
      if (this.ending.signal.aborted) return;
      if (mail && !this.ours.has(mail.ref)) await this.post(mail);
    }
    await this.channel.saveState({ ...state, back: days });
  }

  private async news(): Promise<void> {
    for await (const { mail, state } of this.box.news(this.channel.state)) {
      if (this.ending.signal.aborted) return;
      if (mail && !this.ours.has(mail.ref)) await this.post(mail);
      await this.channel.saveState(state);
    }
  }

  private async post(m: Mail): Promise<void> {
    const from = { name: m.from.name || m.from.address || "unknown", address: m.from.address };
    const how = m.out ? ("out" as const) : ("in" as const);
    const recipients = recipientsOf(m, this.own);
    const data = fit({ key: m.key, subject: m.subject, ...recipients, refs: fitting([...new Set([m.ref, ...m.answers])].slice(0, 20), 4_000) });
    const thread: ThreadInput = { ref: m.thread, title: titleOf(m.subject), to: shownTo(data), data };
    const at = m.at && !Number.isNaN(m.at.getTime()) ? m.at : undefined;
    const details = { title: m.subject.trim() || "(no subject)", to: who(m.to), cc: who(m.cc), ...(at ? { at } : {}) };
    const message = (text: string) => this.channel.message({ ref: m.ref, from, how, text, thread, details, files: m.files.length, answers: m.answers.slice(0, 100) });
    let into: string | null;
    let shown = true;
    try {
      into = await message(m.text || (m.files.length ? "(only attachments)" : "(empty)"));
    } catch (err) {
      // One strange email must not hold up all the others.
      if (!(err instanceof ApiError) || ![400, 422].includes(err.status)) throw err;
      shown = false;
      this.log(`${this.channel.name}: an email couldn't be shown: ${err.message}`);
      into = await this.channel.message({ ref: m.ref, from: { name: "unknown" }, how, text: "(An email that can't be shown here. It's in the mailbox.)", thread: { ref: m.thread, title: "(an email)" } });
    }
    if (into === null) return; // deleted here since, with its files
    for (const [i, f] of m.files.entries()) {
      const ref = `${m.ref}#${i + 1}`;
      try {
        await this.channel.file({ ref, of: m.ref, from, how, name: f.name, content: await f.content(), thread: into });
      } catch (err) {
        if (!(err instanceof ApiError) || ![400, 413].includes(err.status)) throw err;
        await this.channel.message({ ref, of: m.ref, from, how, text: `📎 ${f.name.slice(0, 200)} isn't here, only in the mailbox: ${err.message}`, thread: { ref: into } });
      }
    }
    if (shown && !m.out && this.channel.settings["mark-read"] === "always")
      await this.change(async () => {
        await m.markRead();
        await this.channel.sync([{ ref: m.ref, read: true, here: true }]);
      }).catch((err: Error) => this.log(`${this.channel.name}: couldn't mark an email as read: ${err.message}`));
  }

  private signed(text: string, user: string): string {
    const signature = this.channel.settings.signature?.replaceAll("\\n", "\n").replaceAll("{user}", user);
    return signature ? `${text}${text ? "\n\n" : ""}${signature}` : text;
  }

  private async send(m: Parameters<Mailbox["send"]>[0]) {
    let ref = "";
    try {
      return await this.box.send(m, (r) => this.ours.add((ref = r)));
    } catch (err) {
      // If it went out after all, its copy in the sent folder should show up here.
      this.ours.delete(ref);
      throw err;
    }
  }

  async reply({ thread, text, user, file }: Run, all = false): Promise<RunResult> {
    const d = thread!.data as Data | null;
    if (!d?.to.length) throw new Error("There's nobody to answer here. Answer it in the mailbox");
    if (all && !d.all) throw new Error(`There are more than ${MAX_RECIPIENTS} people in it. Answer it in the mailbox`);
    const { to, cc } = all && d.all!.to.length ? d.all! : { to: d.to, cc: d.cc ?? [] };
    const sent = await this.send({ to, cc, subject: reSubject(d.subject), text: this.signed(text, user.username), key: d.key, ...(file ? { file: { name: file.name, content: await file.content() } } : {}) });
    if (["opened", "answered", "always"].includes(this.channel.settings["mark-read"] ?? "")) await this.mark(thread!, true).catch((err: Error) => this.log(`${this.channel.name}: couldn't mark emails as read: ${err.message}`));
    const data = fit({ ...d, key: sent.key, came: d.came ?? d.key, refs: fitting([sent.ref, ...d.refs].slice(0, 20), 4_000) });
    return { ref: sent.ref, to: who([...to, ...cc]), thread: { ref: thread!.ref, data }, ...(sent.note ? { note: sent.note } : {}) };
  }

  /** The thread stays as it is: replies still go to who wrote, until somebody answers what was forwarded. */
  async forward({ thread, text, user }: Run): Promise<RunResult> {
    const d = thread!.data as Data | null;
    if (!d) throw new Error("There's no email to forward here. Do it in the mailbox");
    const m = parseForward(text);
    let ref = "";
    try {
      const sent = await this.box.forward({ to: m.to, text: this.signed(m.text, user.username), key: d.came ?? d.key }, (r) => this.ours.add((ref = r)));
      return { ref: sent.ref, to: who(m.to), ...(sent.note ? { note: sent.note } : {}) };
    } catch (err) {
      this.ours.delete(ref);
      throw err;
    }
  }

  /** Who gets the replies, until the next email comes in: that one says it anew. */
  recipients({ thread, text, user }: Run): RunResult {
    const d = thread!.data as Data | null;
    if (!d) throw new Error("There's nobody to answer here. Answer it in the mailbox");
    const usage = "/recipients add tom@acme.com, /recipients cc tom@acme.com, /recipients remove tom@acme.com, /recipients set tom@acme.com (only them), /recipients reset";
    const now = (x: Data) => {
      const part = (to: Person[], cc: Person[]) => `${who(to) || "nobody"}${cc.length ? `, Cc: ${who(cc)}` : ""}`;
      return `/reply goes to ${part(x.to, x.cc ?? [])}\n/replyall goes to ${x.all ? part(x.all.to, x.all.cc) : "too many people, so only from the mailbox"}`;
    };
    if (!text.trim()) return { text: `${now(d)}\n\nChange it, until the next email comes in:\n${usage.replaceAll(", /", "\n/")}` };
    const [, typed = "", rest = ""] = /^(\S+)\s*([^]*)$/.exec(text.trim()) ?? [];
    const action = typed.toLowerCase();
    const was = d.was ?? { to: d.to, all: d.all };
    const save = (to: Pick<Data, "to" | "cc" | "all">, note: string, kept?: Data["was"]): RunResult => {
      const data = fit({ ...d, ...to, was: kept });
      return { text: now(data), note: `${user.username} ${note}`, thread: { ref: thread!.ref, to: shownTo(data), data } };
    };
    if (action === "reset" && !rest) {
      if (!d.was) throw new Error("Nobody changed who gets the replies");
      return save({ ...d.was, cc: undefined }, "set the recipients of replies back");
    }
    if (!["add", "cc", "remove", "set"].includes(action)) throw new Error(`Write it like this: ${usage}`);
    const some = parseAddresses(rest, `Write it like this: /recipients ${action} tom@acme.com`);
    if (some.some((p) => same(p.address, this.own))) throw new Error(`${this.own} is this mailbox`);
    const known = [...d.to, ...(d.cc ?? []), ...(d.all ? [...d.all.to, ...d.all.cc] : [])];
    const named = some.map((p) => known.find((k) => same(k.address, p.address)) ?? p);
    const addresses = some.map((p) => p.address);
    if (action === "set") return save({ to: named, cc: undefined, all: { to: named, cc: [] } }, `made replies go only to ${who(named)}`, was);
    if (action === "remove") {
      const missing = addresses.find((a) => !known.some((k) => same(k.address, a)));
      if (missing) throw new Error(`${missing} doesn't get the replies`);
    }
    const change = ({ to, cc }: { to: Person[]; cc: Person[] }) => ({
      to: [...distinct(to, addresses), ...(action === "add" ? named : [])],
      cc: [...distinct(cc, addresses), ...(action === "cc" ? named : [])],
    });
    const reply = change({ to: d.to, cc: d.cc ?? [] });
    const all = d.all && change(d.all);
    if (!reply.to.length) throw new Error("Then /reply would go to nobody. Add somebody first, or: /recipients set tom@acme.com");
    if (reply.to.length + reply.cc.length > MAX_RECIPIENTS) throw new Error(`That's more than ${MAX_RECIPIENTS} people`);
    const words = action === "add" ? `added ${who(named)} to the replies` : action === "cc" ? `added ${who(named)} to the replies, as Cc` : `took ${who(named)} out of the replies`;
    return save({ to: reply.to, cc: reply.cc.length ? reply.cc : undefined, all: all && (all.to.length + all.cc.length > MAX_RECIPIENTS ? null : all) }, words, was);
  }

  async compose({ text, user }: Run): Promise<RunResult> {
    const m = parseCompose(text);
    const sent = await this.send({ to: m.to, cc: [], subject: m.subject, text: this.signed(m.text, user.username) });
    const recipients = { to: m.to, all: { to: m.to, cc: [] } };
    const data = fit({ key: sent.key, subject: m.subject, ...recipients, refs: [sent.ref] });
    return { thread: { ref: sent.thread, title: titleOf(m.subject), to: shownTo(recipients), data }, sent: { text: m.text, ref: sent.ref, to: who(m.to) }, ...(sent.note ? { text: sent.note } : {}) };
  }

  async mark(thread: { ref: string; data: unknown }, read: boolean): Promise<number> {
    return this.change(async () => {
      const refs = await this.box.mark(thread.ref, (thread.data as Data | null)?.refs ?? [], read);
      // Whoever did it here did it for themselves
      await this.channel.sync(refs.map((ref) => ({ ref, read, here: true })));
      return refs.length;
    });
  }

  async move(thread: { ref: string; data: unknown }, to: Place): Promise<number> {
    return this.change(() => this.box.move(thread.ref, (thread.data as Data | null)?.refs ?? [], to));
  }
}

export function emailConnector(o: EmailOptions = {}): Connector {
  const log = o.log ?? ((t: string) => console.log(t));
  const desks = new Map<number, Desk>();
  const desk = (channel: Channel): Desk => {
    const d = desks.get(channel.id);
    if (!d) throw new Error("The mailbox isn't connected right now. An admin sees why with /connectors");
    return d;
  };
  const count = (n: number) => `${n} email${n === 1 ? "" : "s"}`;
  const moved = (to: Place, words: string) => async ({ channel, thread, user }: Run) => {
    const n = await desk(channel).move(thread!, to);
    return { note: `${user.username} moved this to the ${words} (${count(n)})`, thread: { ref: thread!.ref, archived: true } };
  };
  const marked = (read: boolean) => async ({ channel, thread }: Run) => {
    const n = await desk(channel).mark(thread!, read);
    if (!n) throw new Error("None of its emails are in the mailbox's inbox");
    return read ? `Marked as read in the mailbox: ${count(n)}` : { text: "Marked its latest email as unread, here and in the mailbox", thread: { ref: thread!.ref, unread: true as const } };
  };
  return new Connector({
    ...(o.token ? { token: o.token } : {}),
    ...(o.serverUrl ? { serverUrl: o.serverUrl } : {}),
    log,
    about,
    settings,
    commands: {
      reply: { ...commands.reply, run: (r) => desk(r.channel).reply(r) },
      replyall: { ...commands.replyall, run: (r) => desk(r.channel).reply(r, true) },
      replyfile: { ...commands.replyfile, run: (r) => desk(r.channel).reply(r) },
      forward: { ...commands.forward, run: (r) => desk(r.channel).forward(r) },
      recipients: { ...commands.recipients, run: (r) => desk(r.channel).recipients(r) },
      compose: { ...commands.compose, run: (r) => desk(r.channel).compose(r) },
      assign: {
        ...commands.assign,
        retry: true,
        run: ({ thread, text, user }) => {
          const name = text.trim().replace(/^@/, "");
          const nobody = same(name, "nobody");
          return { thread: { ref: thread!.ref, assignee: nobody ? null : name }, note: nobody ? `${user.username} assigned this to nobody` : `${user.username} assigned this to ${name}` };
        },
      },
      pin: { ...commands.pin, retry: true, run: ({ thread }) => ({ thread: { ref: thread!.ref, pinned: true } }) },
      unpin: { ...commands.unpin, retry: true, run: ({ thread }) => ({ thread: { ref: thread!.ref, pinned: false } }) },
      markread: { ...commands.markread, retry: true, run: marked(true) },
      markunread: { ...commands.markunread, retry: true, run: marked(false) },
      trash: { ...commands.trash, retry: true, run: moved("trash", "trash") },
      spam: { ...commands.spam, retry: true, run: moved("spam", "spam folder") },
    },
    async open(channel) {
      const s = channel.settings;
      const address = s.address!.trim();
      if (!/^[^\s@]+@[^\s@]+$/.test(address)) throw new Error(`address has to be like support@acme.com, not ${address}`);
      const days = s["days-back"]?.trim() ?? "0";
      if (!/^\d{1,2}$/.test(days) || Number(days) > MAX_DAYS) throw new Error(`days-back has to be a number from 0 to ${MAX_DAYS}`);
      const gmail = s.provider === "gmail";
      const box: Mailbox =
        s.provider === "microsoft365"
          ? new GraphMailbox({ address, tenant: s["tenant-id"]!, clientId: s["client-id"]!, secret: s["client-secret"]!, ...o.microsoft })
          : new ImapMailbox({
              address,
              user: (!gmail && s.login) || address,
              password: gmail ? s.password!.replace(/\s/g, "") : s.password!, // Google shows it in groups of four
              imap: gmail ? "imap.gmail.com" : s["imap-host"]!,
              smtp: gmail ? "smtp.gmail.com" : s["smtp-host"]!,
              ...(s["sender-name"] ? { name: s["sender-name"] } : {}),
              gmail,
              log,
              ...(o.tls ? { tls: o.tls } : {}),
            });
      const d = new Desk(channel, box, log, o.checkMs ?? CHECK_MS);
      await d.start();
      desks.set(channel.id, d);
      return async () => {
        if (desks.get(channel.id) === d) desks.delete(channel.id);
        await d.stop();
      };
    },
    async opened({ channel, thread }) {
      if (channel.settings["mark-read"] === "opened") await desk(channel).mark(thread, true);
    },
    async archived({ channel, thread, archived, user }) {
      if (!archived || channel.settings.archive === "no") return;
      const n = await desk(channel).move(thread, "archive");
      if (n) return { note: `${user.username} archived this in the mailbox too (${count(n)})` };
    },
  });
}
