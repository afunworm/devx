// Microsoft 365, with the Graph API: passwords don't work for IMAP there. It signs in as an app, not as a person.
// Every request asks for immutable ids: the others change when an email is moved, or when a draft is sent.
import { setTimeout as sleep } from "node:timers/promises";
import { type Forward, gone, isAnswer, type Mail, type Mailbox, newText, onTop, type Outgoing, type Person, type Place, Refused, type Sent, unsure } from "./mail.js";

export interface GraphOptions {
  address: string;
  tenant: string;
  clientId: string;
  secret: string;
  /** For tests. */
  login?: string;
  graph?: string;
}
interface State {
  /** Nothing from before this moment. */
  start: string;
  /** Of each folder: the latest change that was read. */
  folders: Record<string, string>;
}
interface Key {
  id: string;
}
interface GraphPerson {
  emailAddress?: { name?: string; address?: string };
}
interface GraphMail {
  id: string;
  conversationId: string;
  subject?: string | null;
  from?: GraphPerson | null;
  replyTo?: GraphPerson[];
  toRecipients?: GraphPerson[];
  ccRecipients?: GraphPerson[];
  receivedDateTime: string;
  lastModifiedDateTime: string;
  hasAttachments?: boolean;
  isDraft?: boolean;
  body?: { content?: string };
}
interface GraphFile {
  "@odata.type"?: string;
  id: string;
  name?: string;
  size?: number;
  isInline?: boolean;
}

const FIELDS = "id,conversationId,subject,from,replyTo,toRecipients,ccRecipients,receivedDateTime,lastModifiedDateTime,hasAttachments,isDraft,body";
const FOLDERS = ["inbox", "sentitems"];
const PLACES: Record<Place, string> = { trash: "deleteditems", spam: "junkemail", archive: "archive" };
/** Changes become visible a little later than they happen. */
const OVERLAP_MS = 2 * 60_000;
const MIN_INLINE = 15 * 1024;
/** Above this, a file has to go up in pieces. */
const DIRECT_FILE = 2.5 * 1024 * 1024;
const PIECE = 10 * 320 * 1024; // below 4 MB, and a multiple of 320 KB
const MAX_SEEN = 20_000;

const people = (list: (GraphPerson | null | undefined)[] | null | undefined): Person[] =>
  (list ?? []).flatMap((p) => (p?.emailAddress?.address ? [{ name: p.emailAddress.name ?? "", address: p.emailAddress.address }] : []));
const recipients = (list: Person[]) => list.map((p) => ({ emailAddress: { address: p.address, ...(p.name ? { name: p.name } : {}) } }));
const cause = (err: unknown): string => ((err as Error).cause as { code?: string } | undefined)?.code ?? (err as Error).message;

class GraphError extends Error {
  constructor(
    /** 0: no answer. */
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class GraphMailbox implements Mailbox {
  private token: { value: string; until: number } | null = null;
  /** Read already, in this run: an email comes again with every change to it, like being read. */
  private readonly seen = new Set<string>();
  private readonly ending = new AbortController();
  private readonly root: string;

  constructor(private readonly o: GraphOptions) {
    this.root = `${o.graph ?? "https://graph.microsoft.com"}/v1.0/users/${encodeURIComponent(o.address)}`;
  }

  private signal = (ms: number) => AbortSignal.any([this.ending.signal, AbortSignal.timeout(ms)]);

  private async signIn(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    let res: Response;
    try {
      res = await fetch(`${this.o.login ?? "https://login.microsoftonline.com"}/${encodeURIComponent(this.o.tenant)}/oauth2/v2.0/token`, {
        method: "POST",
        body: new URLSearchParams({ client_id: this.o.clientId, client_secret: this.o.secret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }),
        signal: this.signal(30_000),
      });
    } catch (err) {
      throw new Error(`Can't reach Microsoft to sign in: ${cause(err)}`);
    }
    const a = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
    if (!a.access_token) {
      const code = /AADSTS\d+/.exec(a.error_description ?? "")?.[0] ?? a.error ?? `HTTP ${res.status}`;
      const why: Record<string, string> = {
        AADSTS7000215: "the client-secret is wrong. It has to be the secret's value, not its ID",
        AADSTS7000222: "the client-secret has expired. Make a new one in Entra",
        AADSTS700016: "there's no app with this client-id in this tenant",
        AADSTS90002: "there's no tenant with this tenant-id",
        AADSTS900023: "the tenant-id isn't one",
      };
      const text = `Microsoft refused the sign-in: ${why[code] ?? code}`;
      throw res.status >= 500 || res.status === 429 ? new Error(text) : new Refused(text);
    }
    this.token = { value: a.access_token, until: Date.now() + ((a.expires_in ?? 3600) - 300) * 1000 };
    return this.token.value;
  }

  /** `path`: below the mailbox, or a whole address from an earlier answer. */
  private async request(method: string, path: string, body: unknown, ms: number, format = "text"): Promise<Response> {
    const url = path.startsWith("http") ? path : this.root + path;
    // The token must not go anywhere else.
    if (new URL(url).origin !== new URL(this.root).origin) throw new Error("Microsoft 365 answered with an address somewhere else");
    for (let attempt = 1; ; attempt++) {
      const token = await this.signIn();
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            prefer: `IdType="ImmutableId", outlook.body-content-type="${format}"`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : method === "POST" ? { body: "" } : {}), // that sends Content-Length: 0
          signal: this.signal(ms),
        });
      } catch (err) {
        throw new GraphError(0, `Can't reach Microsoft 365: ${cause(err)}`);
      }
      if (res.ok) return res;
      const { error = {} } = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      if (res.status === 401 && attempt === 1) {
        this.token = null;
        continue;
      }
      // Too busy: nothing was done.
      if (res.status === 429 && attempt <= 4) {
        await sleep(Math.min(Number(res.headers.get("retry-after")) || 2 ** attempt, 60) * 1000, undefined, { signal: this.ending.signal });
        continue;
      }
      throw new GraphError(res.status, `Microsoft 365: ${error.message || error.code || `HTTP ${res.status}`}`);
    }
  }

  /** Null: an answer without content. */
  private async call<T = unknown>(method: string, path: string, body?: unknown, format?: "html"): Promise<T> {
    const text = await (await this.request(method, path, body, 60_000, format)).text();
    return (text ? JSON.parse(text) : null) as T;
  }

  async check(): Promise<void> {
    try {
      await this.call("GET", "/mailFolders/inbox?$select=id");
    } catch (err) {
      if (!(err instanceof GraphError)) throw err;
      if (err.status === 401 || err.status === 403) throw new Refused(`The app may not read ${this.o.address}. It needs Mail.ReadWrite and Mail.Send for this mailbox. New permissions can take up to 2 hours to work`);
      if (err.status === 404) throw new Refused(`There's no mailbox ${this.o.address} in this Microsoft 365, or it has no Exchange license`);
      throw err;
    }
  }

  async *news(saved: unknown): AsyncGenerator<{ mail: Mail | null; state: State }> {
    if (!saved) {
      const now = new Date().toISOString();
      yield { mail: null, state: { start: now, folders: Object.fromEntries(FOLDERS.map((f) => [f, now])) } };
      return;
    }
    const state = structuredClone(saved as State);
    for (const folder of FOLDERS) {
      const from = new Date(Date.parse(state.folders[folder] ?? state.start) - OVERLAP_MS).toISOString();
      // By their last change, not by date: then an email that's moved out of the junk folder comes too.
      const query = new URLSearchParams({ $filter: `lastModifiedDateTime ge ${from}`, $orderby: "lastModifiedDateTime asc", $select: FIELDS, $top: "25" });
      let next: string | undefined = `/mailFolders/${folder}/messages?${query}`;
      while (next) {
        const page: { value: GraphMail[]; "@odata.nextLink"?: string } = await this.call("GET", next);
        for (const m of page.value) {
          const skip = this.seen.has(m.id) || m.isDraft || Date.parse(m.receivedDateTime) < Date.parse(state.start);
          const mail = skip ? null : await this.read(m, folder === "sentitems");
          if (Date.parse(m.lastModifiedDateTime) > Date.parse(state.folders[folder] ?? state.start)) state.folders[folder] = m.lastModifiedDateTime;
          if (mail) yield { mail, state: structuredClone(state) };
          this.see(m.id); // only now: if it couldn't be posted, it comes again
        }
        next = page["@odata.nextLink"];
      }
    }
  }

  async *older(since: Date): AsyncGenerator<Mail | null> {
    const found: { id: string; at: string; sent: boolean }[] = [];
    for (const folder of FOLDERS) {
      const query = new URLSearchParams({ $filter: `receivedDateTime ge ${since.toISOString()}`, $orderby: "receivedDateTime asc", $select: "id,receivedDateTime", $top: "200" });
      let next: string | undefined = `/mailFolders/${folder}/messages?${query}`;
      while (next) {
        const page: { value: GraphMail[]; "@odata.nextLink"?: string } = await this.call("GET", next);
        for (const m of page.value) found.push({ id: m.id, at: m.receivedDateTime, sent: folder === "sentitems" });
        next = page["@odata.nextLink"];
      }
    }
    // Both folders together, so that answers come after what they answer.
    for (const { id, sent } of found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
      let m: GraphMail;
      try {
        m = await this.call<GraphMail>("GET", `/messages/${encodeURIComponent(id)}?$select=${FIELDS}`);
      } catch (err) {
        if (!(err instanceof GraphError) || err.status !== 404) throw err;
        yield null;
        continue;
      }
      yield m.isDraft ? null : await this.read(m, sent);
      this.see(id);
    }
  }

  private see(id: string): void {
    this.seen.add(id);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value!);
  }

  private async read(m: GraphMail, sent: boolean): Promise<Mail> {
    const body = m.body?.content ?? "";
    const subject = m.subject?.trim() ?? "";
    const at = `/messages/${encodeURIComponent(m.id)}/attachments`;
    // Pictures within the text don't count as attachments there.
    const files = m.hasAttachments || /\[cid:/i.test(body) ? (await this.call<{ value: GraphFile[] }>("GET", `${at}?$select=id,name,size,isInline`)).value : [];
    const type = (f: GraphFile) => f["@odata.type"] ?? "";
    return {
      ref: m.id,
      thread: m.conversationId,
      answers: [],
      subject,
      from: people([m.from])[0] ?? { name: "", address: "" },
      replyTo: people(m.replyTo),
      to: people(m.toRecipients),
      cc: people(m.ccRecipients),
      text: newText(body, subject, isAnswer(subject)),
      out: sent,
      files: files
        .filter((f) => !type(f).endsWith("referenceAttachment") && !(f.isInline && (f.size ?? 0) < MIN_INLINE))
        .map((f, i) => ({
          name: `${f.name || `file-${i + 1}`}${type(f).endsWith("itemAttachment") ? ".eml" : ""}`,
          content: async () => Buffer.from(await (await this.request("GET", `${at}/${encodeURIComponent(f.id)}/$value`, undefined, 10 * 60_000)).arrayBuffer()),
        })),
      key: { id: m.id } satisfies Key,
      at: new Date(m.receivedDateTime),
      markRead: () => this.setRead(m.id, true),
    };
  }

  private async setRead(id: string, isRead: boolean): Promise<void> {
    await this.call("PATCH", `/messages/${encodeURIComponent(id)}`, { isRead });
  }

  async inbox(since: Date): Promise<Map<string, { read: boolean }>> {
    const query = new URLSearchParams({ $filter: `receivedDateTime ge ${since.toISOString()}`, $orderby: "receivedDateTime asc", $select: "id,isRead", $top: "1000" });
    const all = new Map<string, { read: boolean }>();
    let next: string | undefined = `/mailFolders/inbox/messages?${query}`;
    while (next) {
      const page: { value: { id: string; isRead?: boolean }[]; "@odata.nextLink"?: string } = await this.call("GET", next);
      for (const m of page.value) all.set(m.id, { read: !!m.isRead });
      next = page["@odata.nextLink"];
    }
    return all;
  }

  async mark(thread: string, _refs: string[], read: boolean): Promise<string[]> {
    const all = await this.conversation(thread);
    const some = read ? all : all.slice(-1);
    for (const m of some) await this.setRead(m.id, read);
    return some.map((m) => m.id);
  }

  /** A conversation's emails in the inbox, oldest first. Sorted here: Microsoft can't do both at once. */
  private async conversation(thread: string): Promise<{ id: string; receivedDateTime: string }[]> {
    const query = new URLSearchParams({ $filter: `conversationId eq '${thread.replace(/'/g, "''")}'`, $select: "id,receivedDateTime", $top: "200" });
    const { value } = await this.call<{ value: { id: string; receivedDateTime: string }[] }>("GET", `/mailFolders/inbox/messages?${query}`);
    return value.sort((a, b) => Date.parse(a.receivedDateTime) - Date.parse(b.receivedDateTime));
  }

  async send(m: Outgoing, known: (ref: string) => void): Promise<Sent> {
    const key = m.key as Key | undefined;
    const content = { toRecipients: recipients(m.to), ccRecipients: recipients(m.cc), body: { contentType: "text", content: m.text } };
    // A draft first: that's how to know its id, and nothing has gone out if the file doesn't work.
    const draft = key ? await this.call<GraphMail>("POST", `/messages/${encodeURIComponent(key.id)}/createReply`, {}) : await this.call<GraphMail>("POST", "/messages", { subject: m.subject, ...content });
    const path = `/messages/${encodeURIComponent(draft.id)}`;
    try {
      // Exactly who and what the chat showed, whatever Outlook made of it.
      if (key) await this.call("PATCH", path, { ...content, bccRecipients: [] });
      if (m.file) await this.attach(path, m.file);
    } catch (err) {
      await this.call("DELETE", path).catch(() => {});
      throw err;
    }
    return this.sendDraft(draft, known);
  }

  async forward(m: Forward, known: (ref: string) => void): Promise<Sent> {
    // Outlook puts the email and its attachments into the draft.
    const draft = await this.call<GraphMail>("POST", `/messages/${encodeURIComponent((m.key as Key).id)}/createForward`, {}, "html").catch((err) => {
      throw err instanceof GraphError && err.status === 404 ? gone() : err;
    });
    const path = `/messages/${encodeURIComponent(draft.id)}`;
    try {
      await this.call("PATCH", path, { toRecipients: recipients(m.to), ccRecipients: [], bccRecipients: [], ...(m.text ? { body: { contentType: "html", content: onTop(m.text, draft.body?.content ?? "") } } : {}) });
    } catch (err) {
      await this.call("DELETE", path).catch(() => {});
      throw err;
    }
    return this.sendDraft(draft, known);
  }

  private async sendDraft(draft: GraphMail, known: (ref: string) => void): Promise<Sent> {
    const path = `/messages/${encodeURIComponent(draft.id)}`;
    known(draft.id);
    this.see(draft.id);
    try {
      await this.call("POST", `${path}/send`);
    } catch (err) {
      const status = err instanceof GraphError ? err.status : 0;
      this.seen.delete(draft.id);
      if (status === 0 || status >= 500) throw unsure((err as Error).message);
      await this.call("DELETE", path).catch(() => {});
      throw status === 403 ? new Error(`The app may not send as ${this.o.address}. It needs Mail.Send for this mailbox`) : err;
    }
    return { ref: draft.id, thread: draft.conversationId, key: { id: draft.id } satisfies Key };
  }

  private async attach(path: string, file: { name: string; content: Buffer }): Promise<void> {
    const size = file.content.length;
    if (size < DIRECT_FILE) {
      await this.call("POST", `${path}/attachments`, { "@odata.type": "#microsoft.graph.fileAttachment", name: file.name, contentBytes: file.content.toString("base64") });
      return;
    }
    const { uploadUrl } = await this.call<{ uploadUrl: string }>("POST", `${path}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: "file", name: file.name, size } });
    for (let at = 0; at < size; at += PIECE) {
      const part = file.content.subarray(at, at + PIECE);
      // The address itself is the permission: no token here.
      const headers = { "content-type": "application/octet-stream", "content-range": `bytes ${at}-${at + part.length - 1}/${size}` };
      const res = await fetch(uploadUrl, { method: "PUT", headers, body: new Uint8Array(part), signal: this.signal(5 * 60_000) });
      if (!res.ok) throw new Error(`Microsoft 365 didn't take the file (HTTP ${res.status}). It may be too large for an email`);
    }
  }

  async move(thread: string, _refs: string[], to: Place): Promise<number> {
    const value = await this.conversation(thread);
    for (const m of value) await this.call("POST", `/messages/${encodeURIComponent(m.id)}/move`, { destinationId: PLACES[to] });
    return value.length;
  }

  async close(): Promise<void> {
    this.ending.abort();
  }
}
