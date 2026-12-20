// Gmail and any other mailbox with IMAP and SMTP.
import { randomUUID } from "node:crypto";
import { ImapFlow, type ListResponse } from "imapflow";
import { type AddressObject, simpleParser } from "mailparser";
import nodemailer, { type SendMailOptions as MailOptions } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { fitting, type Forward, fwdSubject, gone, type Mail, type Mailbox, newText, onTop, type Outgoing, type Person, type Place, Refused, type Sent, unsure, who } from "./mail.js";

export interface ImapOptions {
  address: string;
  user: string;
  password: string;
  imap: string;
  smtp: string;
  name?: string;
  gmail: boolean;
  /** For tests: a server with a certificate of its own. */
  tls?: { rejectUnauthorized: boolean };
  log: (text: string) => void;
}
interface State {
  folders: Record<string, { validity: string; uid: number }>;
  at: string;
}
interface Key {
  id: string;
  refs: string[];
}

/** Larger ones are cut: what's at the end, the attachments, stays in the mailbox. */
const MAX_SOURCE = 60 * 1024 * 1024;
const CUT_SOURCE = 2 * 1024 * 1024;
/** Logos and tracking pixels in signatures aren't worth a message. */
const MIN_INLINE = 15 * 1024;
const PARSE = { skipImageLinks: true, maxHtmlLengthToParse: 2 * 1024 * 1024 };
const PLACES: Record<Place, [string, RegExp]> = {
  trash: ["\\Trash", /^(trash|deleted( items| messages)?|bin)$/i],
  spam: ["\\Junk", /^(junk( e-?mail)?|spam|bulk mail)$/i],
  archive: ["\\Archive", /^archives?$/i],
};

/** Without <>. Nobody has one this long, but then it mustn't hold up the other emails. */
const bare = (id: string | undefined): string => (id ?? "").trim().replace(/^<|>$/g, "").slice(0, 900);
/** The first one and the last ones: enough for every mail program to find the conversation. */
const shorten = (refs: string[]): string[] => [...refs.slice(0, 1), ...fitting(refs.slice(1).slice(-9).reverse(), 3_000).reverse()];
const people = (a: AddressObject | AddressObject[] | undefined): Person[] =>
  (a ? [a].flat() : []).flatMap((o) => o.value.flatMap((v) => v.group ?? [v])).flatMap((v) => (v.address ? [{ name: v.name ?? "", address: v.address }] : []));
const hostPort = (typed: string, port: number): { host: string; port: number } => {
  const m = /^(.+?):(\d{1,5})$/.exec(typed.trim());
  return m ? { host: m[1]!, port: Number(m[2]) } : { host: typed.trim(), port };
};

/** An email as it's written, for the chat. `fallback`: its ref if it has none. */
export async function parseMail(source: Buffer, fallback: string, out: boolean, cut = false): Promise<Omit<Mail, "markRead">> {
  const p = await simpleParser(source, PARSE); // not skipTextToHtml: it also drops the text of emails that only have HTML
  const body = p.text?.trim() || !p.html ? (p.text ?? "") : ((await simpleParser(Buffer.from(`Content-Type: text/html; charset=utf-8\r\n\r\n${p.html}`), PARSE)).text ?? "");
  const ref = bare(p.messageId) || fallback;
  const parent = bare(p.inReplyTo?.trim().split(/\s+/)[0]);
  const listed = [p.references ?? []].flat().map(bare).filter((r) => r && r !== ref);
  const refs = listed.length || !parent ? listed : [parent];
  const answers = [...new Set([...(parent ? [parent] : []), ...[...refs].reverse()])];
  const subject = p.subject?.trim() ?? "";
  const left = cut ? "\n\n(This email is very large. Its attachments, and maybe some of its text, are only in the mailbox.)" : "";
  const wanted = cut ? [] : p.attachments.filter((a) => !(a.related && a.size < MIN_INLINE));
  return {
    ref,
    thread: refs[0] ?? ref,
    answers,
    subject,
    from: people(p.from)[0] ?? { name: "", address: "" },
    replyTo: people(p.replyTo),
    to: people(p.to),
    cc: people(p.cc),
    text: newText(body, subject, answers.length > 0) + left,
    out,
    files: wanted.map((a, i) => ({ name: a.filename || `file-${i + 1}${a.contentType === "message/rfc822" ? ".eml" : ""}`, content: async () => a.content })),
    key: { id: ref, refs: shorten(refs) } satisfies Key,
  };
}

export class ImapMailbox implements Mailbox {
  private client: ImapFlow | null = null;
  private connecting: Promise<ImapFlow> | null = null;
  private closed = false;
  private folders: ListResponse[] = [];
  /** The emails in the inbox by their number there. It never changes, so each is looked up once. */
  private refs: { validity: string; byUid: Map<number, string> } = { validity: "", byUid: new Map() };

  constructor(private readonly o: ImapOptions) {}

  private connect(): Promise<ImapFlow> {
    if (this.closed) return Promise.reject(new Error("The mailbox is closed"));
    if (this.client?.usable) return Promise.resolve(this.client);
    return (this.connecting ??= this.open().finally(() => (this.connecting = null)));
  }

  private async open(): Promise<ImapFlow> {
    const { host, port } = hostPort(this.o.imap, 993);
    const client = new ImapFlow({
      host,
      port,
      secure: port !== 143,
      ...(port === 143 ? { doSTARTTLS: true } : {}), // never a password over an open connection
      auth: { user: this.o.user, pass: this.o.password },
      logger: false,
      ...(this.o.tls ? { tls: this.o.tls } : {}),
    });
    client.on("error", (err: Error) => this.o.log(`${this.o.address}: ${err.message}`)); // the next check connects again
    try {
      await client.connect();
      this.folders = await client.list();
    } catch (err) {
      client.close();
      const e = err as Error & { authenticationFailed?: boolean; code?: string; responseText?: string };
      if (e.authenticationFailed) throw new Refused(this.o.gmail ? "Gmail doesn't accept the address and password. It has to be an app password, which needs 2-step verification" : `${host} doesn't accept the login and password`);
      throw new Error(`Can't read mail at ${host}:${port}: ${e.responseText ?? e.code ?? e.message}`);
    }
    if (this.closed) {
      client.close();
      throw new Error("The mailbox is closed");
    }
    return (this.client = client);
  }

  private folder(use: string, names: RegExp): string | undefined {
    return (this.folders.find((f) => f.specialUse === use) ?? this.folders.find((f) => names.test(f.name)))?.path;
  }
  private sentFolder = () => this.folder("\\Sent", /^sent( items| messages| mail)?$/i);

  private transport() {
    const { host, port } = hostPort(this.o.smtp, 465);
    const starttls = port === 587 || port === 25;
    return nodemailer.createTransport({
      host,
      port,
      secure: !starttls,
      requireTLS: starttls,
      auth: { user: this.o.user, pass: this.o.password },
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      socketTimeout: 90_000,
      ...(this.o.tls ? { tls: this.o.tls } : {}),
    });
  }

  async check(): Promise<void> {
    await this.connect();
    const t = this.transport();
    try {
      await t.verify();
    } catch (err) {
      const { host, port } = hostPort(this.o.smtp, 465);
      const e = err as Error & { code?: string };
      if (e.code === "EAUTH") throw new Refused(`${host} doesn't accept the login and password for sending`);
      throw new Error(`Can't send mail through ${host}:${port}: ${e.message}`);
    } finally {
      t.close();
    }
  }

  private async inFolder<T>(path: string, f: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = await this.connect();
    const lock = await client.getMailboxLock(path);
    try {
      return await f(client);
    } finally {
      lock.release();
    }
  }

  async *news(saved: unknown): AsyncGenerator<{ mail: Mail | null; state: State }> {
    await this.connect();
    const state: State = saved ? structuredClone(saved as State) : { folders: {}, at: new Date().toISOString() };
    const sent = this.sentFolder();
    // The inbox first: a copy of an email to ourselves counts as one that came in.
    for (const path of ["INBOX", ...(sent ? [sent] : [])]) {
      const known = state.folders[path];
      const { uids, validity, last } = await this.inFolder(path, async (client) => {
        await client.noop(); // what came in since the folder was opened
        const box = client.mailbox;
        if (!box) throw new Error(`Can't open ${path}`);
        const validity = String(box.uidValidity);
        const last = box.uidNext - 1;
        if (!known) return { uids: [], validity, last };
        // With another validity the numbers mean nothing anymore. Those that the chat has already are ignored there.
        const going = known.validity === validity;
        const found = await client.search(going ? { uid: `${known.uid + 1}:*` } : { since: new Date(Date.parse(state.at) - 2 * 86_400_000) }, { uid: true });
        return { uids: (found || []).filter((u) => u > (going ? known.uid : 0)).sort((a, b) => a - b), validity, last };
      });
      const step = (uid: number): State => {
        state.folders[path] = { validity, uid };
        state.at = new Date().toISOString();
        return structuredClone(state);
      };
      for (const uid of uids) yield { mail: await this.fetch(path, uid, validity, path === sent), state: step(uid) };
      if (known?.validity !== validity) yield { mail: null, state: step(Math.max(last, uids.at(-1) ?? 0)) };
    }
  }

  /** Null: it's gone again. Reading it here doesn't mark it as read. */
  private async fetch(path: string, uid: number, validity: string, sent: boolean): Promise<Mail | null> {
    const got = await this.inFolder(path, async (client) => {
      const about = await client.fetchOne(String(uid), { uid: true, size: true }, { uid: true });
      if (!about) return null;
      const cut = (about.size ?? 0) > MAX_SOURCE;
      const m = await client.fetchOne(String(uid), { uid: true, internalDate: true, source: cut ? { start: 0, maxLength: CUT_SOURCE } : true }, { uid: true });
      return m && m.source ? { source: m.source, cut, at: m.internalDate } : null;
    });
    if (!got) return null;
    return {
      ...(await parseMail(got.source, `${path} ${validity} ${uid}`, sent, got.cut)),
      ...(got.at ? { at: new Date(got.at) } : {}),
      markRead: () =>
        this.inFolder(path, async (client) => {
          const box = client.mailbox;
          if (box && String(box.uidValidity) === validity) await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
        }),
    };
  }

  async *older(since: Date): AsyncGenerator<Mail | null> {
    await this.connect();
    const sent = this.sentFolder();
    const found: { path: string; validity: string; uid: number; at: number }[] = [];
    for (const path of ["INBOX", ...(sent ? [sent] : [])])
      await this.inFolder(path, async (client) => {
        const box = client.mailbox;
        if (!box) throw new Error(`Can't open ${path}`);
        const validity = String(box.uidValidity);
        // The search only knows days, in the server's time zone.
        const uids = (await client.search({ since: new Date(since.getTime() - 86_400_000) }, { uid: true })) || [];
        if (!uids.length) return;
        for await (const m of client.fetch(uids, { uid: true, internalDate: true }, { uid: true })) {
          const at = m.internalDate ? new Date(m.internalDate).getTime() : 0;
          if (at >= since.getTime()) found.push({ path, validity, uid: m.uid, at });
        }
      });
    // Both folders together, so that answers come after what they answer.
    for (const m of found.sort((a, b) => a.at - b.at)) yield await this.fetch(m.path, m.uid, m.validity, m.path === sent);
  }

  /** A conversation's emails in the inbox, which has to be open. */
  private async conversation(client: ImapFlow, thread: string, refs: string[]): Promise<number[]> {
    const uids = new Set<number>();
    for (const r of new Set([thread, ...refs]))
      for (const name of ["message-id", "references", "in-reply-to"]) for (const u of (await client.search({ header: { [name]: r } }, { uid: true })) || []) uids.add(u);
    return [...uids].sort((a, b) => a - b);
  }

  /** Their refs, as `parseMail` makes them. The inbox has to be open. */
  private async refsOf(client: ImapFlow, uids: number[]): Promise<Map<number, string>> {
    const box = client.mailbox;
    if (!box) throw new Error("Can't open INBOX");
    const validity = String(box.uidValidity);
    if (this.refs.validity !== validity) this.refs = { validity, byUid: new Map() };
    const { byUid } = this.refs;
    const heads: { uid: number; head: Buffer }[] = [];
    const missing = uids.filter((u) => !byUid.has(u));
    for (let i = 0; i < missing.length; i += 500)
      for await (const m of client.fetch(missing.slice(i, i + 500), { uid: true, headers: ["message-id"] }, { uid: true })) heads.push({ uid: m.uid, head: m.headers ?? Buffer.alloc(0) });
    for (const { uid, head } of heads) byUid.set(uid, bare((await simpleParser(head, PARSE)).messageId) || `INBOX ${validity} ${uid}`);
    return new Map(uids.flatMap((u) => (byUid.has(u) ? [[u, byUid.get(u)!]] : [])));
  }

  async inbox(since: Date): Promise<Map<string, { read: boolean }>> {
    return this.inFolder("INBOX", async (client) => {
      await client.noop();
      const found = await client.search({ since }, { uid: true });
      // "false" is how the library says that it failed: that mustn't look like an empty inbox.
      if (!found) throw new Error("The mail server didn't say what's in the inbox");
      const unread = found.length ? await client.search({ since, seen: false }, { uid: true }) : [];
      if (!unread) throw new Error("The mail server didn't say what's unread");
      const un = new Set(unread);
      const all = new Map<string, { read: boolean }>();
      for (const [uid, ref] of await this.refsOf(client, found)) all.set(ref, { read: !un.has(uid) && (all.get(ref)?.read ?? true) });
      const here = new Set(found);
      for (const uid of this.refs.byUid.keys()) if (!here.has(uid)) this.refs.byUid.delete(uid);
      return all;
    });
  }

  async mark(thread: string, refs: string[], read: boolean): Promise<string[]> {
    return this.inFolder("INBOX", async (client) => {
      const all = await this.conversation(client, thread, refs);
      const uids = read ? all : all.slice(-1);
      if (!uids.length) return [];
      const done = read ? await client.messageFlagsAdd(uids, ["\\Seen"], { uid: true }) : await client.messageFlagsRemove(uids, ["\\Seen"], { uid: true });
      if (!done) throw new Error("The mail server didn't change them");
      return [...(await this.refsOf(client, uids)).values()];
    });
  }

  /** An email as it is in the mailbox, wherever it was moved to since. */
  private async source(id: string): Promise<{ source: Buffer; at?: Date } | null> {
    await this.connect();
    const usual = ["INBOX", this.sentFolder(), this.folder("\\All", /^all mail$/i), this.folder(...PLACES.archive), this.folder(...PLACES.trash)];
    const all = new Set([...usual.filter((p) => p !== undefined), ...this.folders.filter((f) => !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent")).map((f) => f.path)]);
    for (const path of all) {
      const found = await this.inFolder(path, async (client) => {
        const uid = ((await client.search({ header: { "message-id": id } }, { uid: true })) || []).at(-1);
        if (uid === undefined) return null;
        const about = await client.fetchOne(String(uid), { uid: true, size: true }, { uid: true });
        if (about && (about.size ?? 0) > MAX_SOURCE) throw new Error("That email is too large to forward from here. Do it in the mailbox");
        const m = await client.fetchOne(String(uid), { uid: true, internalDate: true, source: true }, { uid: true });
        return m && m.source ? { source: m.source, ...(m.internalDate ? { at: new Date(m.internalDate) } : {}) } : null;
      });
      if (found) return found;
    }
    return null;
  }

  async forward(m: Forward, known: (ref: string) => void): Promise<Sent> {
    const key = m.key as Key;
    const found = await this.source(key.id);
    if (!found) throw gone();
    const p = await simpleParser(found.source, { ...PARSE, keepCidLinks: true }); // its pictures stay where they are in the text
    const subject = p.subject?.trim() ?? "";
    const date = p.date ?? found.at;
    const about = [
      "---------- Forwarded message ---------",
      `From: ${who(people(p.from))}`,
      ...(date ? [`Date: ${date.toUTCString()}`] : []),
      `Subject: ${subject}`,
      `To: ${who(people(p.to))}`,
      ...(people(p.cc).length ? [`Cc: ${who(people(p.cc))}`] : []),
    ].join("\n");
    const top = `${m.text ? `${m.text}\n\n` : ""}${about}\n`;
    return this.deliver(
      { to: m.to, cc: [], subject: fwdSubject(subject), text: `${top}\n${p.text ?? ""}`, key },
      known,
      {
        ...(p.html ? { html: onTop(top, p.html) } : {}),
        attachments: p.attachments.map((a, i) => ({ filename: a.filename || `file-${i + 1}${a.contentType === "message/rfc822" ? ".eml" : ""}`, content: a.content, contentType: a.contentType, ...(a.cid ? { cid: a.cid } : {}), ...(a.related ? { contentDisposition: "inline" as const } : {}) })),
      },
    );
  }

  async send(m: Outgoing, known: (ref: string) => void): Promise<Sent> {
    return this.deliver(m, known, m.file ? { attachments: [{ filename: m.file.name, content: m.file.content }] } : {});
  }

  private async deliver(m: Outgoing, known: (ref: string) => void, more: Pick<MailOptions, "html" | "attachments">): Promise<Sent> {
    const key = m.key as Key | undefined;
    const ref = `${randomUUID()}@${this.o.address.split("@")[1]}`;
    const refs = key ? [...key.refs.filter((r) => r !== key.id), key.id] : [];
    const mail = new MailComposer({
      from: { name: this.o.name ?? "", address: this.o.address },
      to: m.to,
      cc: m.cc,
      subject: m.subject,
      text: m.text,
      messageId: `<${ref}>`,
      ...(key ? { inReplyTo: `<${key.id}>`, references: refs.map((r) => `<${r}>`) } : {}),
      ...more,
    });
    const raw = await mail.compile().build();
    known(ref);
    const t = this.transport();
    let note: string | undefined;
    try {
      const info = await t.sendMail({ envelope: { from: this.o.address, to: [...m.to, ...m.cc].map((p) => p.address) }, raw });
      if (info.rejected.length) note = `It was sent, but the mail server refused ${(info.rejected as (string | { address: string })[]).map((r) => (typeof r === "string" ? r : r.address)).join(", ")}`;
    } catch (err) {
      const e = err as Error & { code?: string; command?: string; response?: string; responseCode?: number };
      if (e.code === "EAUTH") throw new Error("The mail server doesn't accept the password anymore");
      // Without an answer from the server, and unless it never got that far, nobody knows what became of it.
      if (!e.responseCode && e.command !== "CONN" && !["EDNS", "ECONNREFUSED", "ETLS"].includes(e.code ?? "")) throw unsure(e.message);
      throw new Error(e.response ?? e.message);
    } finally {
      t.close();
    }
    if (!this.o.gmail) {
      // Gmail does this by itself.
      const kept = await this.connect()
        .then((client) => {
          const folder = this.sentFolder();
          return folder ? client.append(folder, raw, ["\\Seen"]) : false;
        })
        .catch(() => false);
      if (!kept) note ??= "It was sent, but there's no copy of it in the mailbox's sent folder";
    }
    return { ref, thread: refs[0] ?? ref, key: { id: ref, refs: shorten(refs) } satisfies Key, ...(note ? { note } : {}) };
  }

  async move(thread: string, refs: string[], to: Place): Promise<number> {
    await this.connect();
    const folder = this.folder(...PLACES[to]) ?? (to === "archive" ? this.folder("\\All", /^all mail$/i) : undefined);
    if (!folder) throw new Error(`This mailbox has no ${to} folder`);
    return this.inFolder("INBOX", async (client) => {
      const uids = await this.conversation(client, thread, refs);
      if (uids.length && !(await client.messageMove(uids, folder, { uid: true }))) throw new Error(`The mail server didn't move them to ${folder}`);
      return uids.length;
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.race([this.client?.logout(), new Promise((r) => setTimeout(r, 2_000).unref())]).catch(() => {});
    this.client?.close();
  }
}
