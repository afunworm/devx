// What Gmail, IMAP and Microsoft 365 have in common.

export interface Person {
  name: string;
  address: string;
}
export interface MailFile {
  name: string;
  content(): Promise<Buffer>;
}
/** An email that was found in the mailbox. */
export interface Mail {
  /** Its id, the same in every folder. */
  ref: string;
  /** Its conversation, as far as the email itself says. */
  thread: string;
  /** The emails before it, the nearest first. */
  answers: string[];
  subject: string;
  from: Person;
  /** Where answers go, if not to `from`. */
  replyTo: Person[];
  to: Person[];
  cc: Person[];
  text: string;
  /** Sent from this mailbox, with another program. */
  out: boolean;
  files: MailFile[];
  /** What's needed to answer it. */
  key: unknown;
  /** When it came in. */
  at?: Date;
  /** Marks it as read in the mailbox. */
  markRead(): Promise<void>;
}
export interface Outgoing {
  to: Person[];
  cc: Person[];
  subject: string;
  text: string;
  file?: { name: string; content: Buffer };
  /** The email it answers (Mail.key). */
  key?: unknown;
}
export interface Forward {
  to: Person[];
  /** Above the email. */
  text: string;
  /** The email it's about (Mail.key). */
  key: unknown;
}
export interface Sent {
  ref: string;
  thread: string;
  key: unknown;
  /** Something the sender should know, although it was sent. */
  note?: string;
}
export type Place = "trash" | "spam" | "archive";

export interface Mailbox {
  /** Signs in, to see whether that works. */
  check(): Promise<void>;
  /** What's new, oldest first, each with the state to keep once it's done with. Without a state: only what comes from now on. */
  news(state: unknown): AsyncGenerator<{ mail: Mail | null; state: unknown }>;
  /** What came in and was sent since then, oldest first. Null: gone again. */
  older(since: Date): AsyncGenerator<Mail | null>;
  /** `known` is called with the new email's id before it's sent: then it isn't news. */
  send(m: Outgoing, known: (ref: string) => void): Promise<Sent>;
  /** With its attachments, as it was. It stays part of the conversation, so answers to it come in there too. */
  forward(m: Forward, known: (ref: string) => void): Promise<Sent>;
  /** Moves a conversation's emails out of the inbox. How many there were. */
  move(thread: string, refs: string[], to: Place): Promise<number>;
  /** Marks what's in the inbox of a conversation as read, or its latest email as unread. Which ones. */
  mark(thread: string, refs: string[], read: boolean): Promise<string[]>;
  /** What's in the inbox now, of what came in since then, and whether it's read. */
  inbox(since: Date): Promise<Map<string, { read: boolean }>>;
  close(): Promise<void>;
}

/** A wrong password, or something else that trying again soon won't help. */
export class Refused extends Error {}
/** Nobody knows whether it was sent. */
export const unsure = (why: string): Error => new Error(`${why}. It may have been sent all the same: look in the mailbox's sent folder before you try again`);

export const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
/** Each address once. */
export const distinct = (list: Person[], without: string[] = []): Person[] => {
  const seen = new Set(without.map((a) => a.toLowerCase()));
  return list.filter((p) => p.address && !seen.has(p.address.toLowerCase()) && seen.add(p.address.toLowerCase()));
};

/** The first ones, up to so many characters. */
export const fitting = (list: string[], characters: number): string[] => list.filter((x) => (characters -= x.length) >= 0);

/** With the address: a name can say anything. */
const one = (p: Person): string => (p.name && !same(p.name, p.address) ? `${p.name} <${p.address}>` : p.address);
/** For "→ …": who gets it. */
export function who(list: Person[]): string {
  const shown: string[] = [];
  for (const p of list) {
    if (shown.length && [...shown, one(p)].join(", ").length > 160) return `${shown.join(", ")} and ${list.length - shown.length} more`;
    shown.push(one(p).slice(0, 160));
  }
  return shown.join(", ");
}

const RE = "re|aw|sv|antw|odp|ref|rif|res|vs";
const FORWARD = "fwd?|wg|tr|rv";
const PREFIX = new RegExp(`^\\s*((${RE}|${FORWARD})\\s*(\\[\\d+\\])?\\s*:\\s*)+`, "i");
export const isAnswer = (subject: string): boolean => new RegExp(`^\\s*(${RE})\\s*(\\[\\d+\\])?\\s*:`, "i").test(subject);
const isForward = (subject: string): boolean => new RegExp(`^\\s*(${FORWARD})\\s*:`, "i").test(subject);
/** A thread's title: the subject without "Re:". */
export const titleOf = (subject: string): string => subject.replace(PREFIX, "").replace(/\s+/g, " ").trim() || "(no subject)";
export const fwdSubject = (subject: string): string => (isForward(subject) ? subject : `Fwd: ${subject}`.trim());
export const gone = (): Error => new Error("That email isn't in the mailbox anymore");

const asHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r?\n/g, "<br>\n");
/** Text above an email's HTML, which is a page of its own. */
export function onTop(text: string, html: string): string {
  const top = text ? `<div>${asHtml(text)}</div><br>\n` : "";
  const body = /<body\b[^>]*>/i.exec(html);
  return body ? html.slice(0, body.index + body[0].length) + top + html.slice(body.index + body[0].length) : top + html;
}

export const reSubject = (subject: string): string => (/^\s*re\s*:/i.test(subject) ? subject : `Re: ${subject}`.trim());

/**
 * What's new in an answer, without the earlier emails below it. Only what's clearly a copy is left out: if in doubt, all of it
 * stays, like with answers written between the quoted lines, and everything that was forwarded.
 */
export function newText(text: string, subject: string, answers: boolean): string {
  // Newsletters have lines of invisible characters at the top, which would push the text out of sight.
  const all = text.replace(/\r\n?/g, "\n").replace(/^(?:[^\S\n]|[\u00ad\u034f\u200b-\u200f\u2060\ufeff])+$/gm, "").replace(/[ \t\u00a0]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!answers || isForward(subject)) return all;
  const lines = all.split("\n");
  // From here on, every line is quoted.
  let quoted = lines.length;
  while (quoted > 0 && (!lines[quoted - 1]!.trim() || lines[quoted - 1]!.startsWith(">"))) quoted--;
  if (!lines.slice(quoted).some((l) => l.startsWith(">"))) quoted = lines.length;
  let cut = lines.length;
  for (let i = 0; i < quoted; i++) {
    const l = lines[i]!;
    const below = lines.slice(i + 1, i + 12).filter((x) => x.trim());
    const header = (x = "") => /^\*?(from|von|de|da|van|fra|från)\*?\s?:\*?\s.+/i.test(x);
    const headers = (some: string[]) => some.slice(0, 5).filter((x) => /^[^:@\s][^:@]{0,18}:\*?\s/.test(x)).length >= 2;
    // Outlook: "From:", "Sent:", "To:", "Subject:", in any of these languages. Or its "Original Message".
    if (/^-{2,}\s*(original message|ursprüngliche nachricht|message d'origine|mensaje original)\s*-{2,}$/i.test(l) || (header(l) && headers(below))) {
      cut = i > 0 && /^_{10,}$/.test(lines[i - 1]!) ? i - 1 : i;
      break;
    }
  }
  if (cut === lines.length && quoted < lines.length) {
    cut = quoted;
    while (cut > 0 && !lines[cut - 1]!.trim()) cut--;
    // "On … Jane wrote:", which some programs break in two.
    if (/:$/.test(lines[cut - 1] ?? "")) for (let n = 0; n < 3 && cut > 0 && lines[cut - 1]!.trim(); n++) cut--;
  }
  return lines.slice(0, cut).join("\n").trim() || all;
}

const ADDRESS = /^[^\s@<>",;:()[\]\\]+@[^\s@<>",;:()[\]\\]+\.[^\s@<>",;:()[\]\\.]+$/;
const FIRST = /^((?:[^\s,|]+\s*,\s*)*[^\s,|]+)/;
/** "jane@acme.com, tom@acme.com" */
export function parseAddresses(typed: string, usage: string): Person[] {
  const all = typed.split(/[\s,;]+/).map((a) => a.replace(/^<|>$/g, "")).filter(Boolean);
  const wrong = all.find((a) => !ADDRESS.test(a));
  if (wrong || !all.length) throw new Error(wrong ? `“${wrong}” isn't an email address. ${usage}` : usage);
  return distinct(all.map((address) => ({ name: "", address })));
}

/** "jane@acme.com, tom@acme.com Text" */
export function parseForward(typed: string): { to: Person[]; text: string } {
  const usage = "Write it like this: /forward tom@acme.com Can you check this?";
  const first = FIRST.exec(typed.trim())?.[1] ?? "";
  return { to: parseAddresses(first, usage), text: typed.trim().slice(first.length).trim() };
}

/** "jane@acme.com, tom@acme.com Subject | Text", or the text on the lines below. */
export function parseCompose(typed: string): { to: Person[]; subject: string; text: string } {
  const usage = "Write it like this: /compose jane@acme.com Subject | Your text";
  const m = /^((?:[^\s,|]+\s*,\s*)*[^\s,|]+)[ \t]+([^|\n]+?)[ \t]*(?:\||\n)\s*([^]+)$/.exec(typed.trim());
  if (!m) throw new Error(usage);
  const to = m[1]!.split(",").map((a) => a.trim());
  const wrong = to.find((a) => !ADDRESS.test(a));
  if (wrong) throw new Error(`“${wrong}” isn't an email address. ${usage}`);
  return { to: distinct(to.map((address) => ({ name: "", address }))), subject: m[2]!.trim(), text: m[3]!.trim() };
}
