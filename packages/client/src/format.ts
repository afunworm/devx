// Small display helpers for the TUI.
import type { DetailRow } from "@devx/protocol";
import { schemeOf, type Message } from "@devx/protocol";

const COMMAND_RE =
  /(?<![^\s(])(\/(?:dm|new|groups?|create|join|channels|who|people|gif|invite|leave|edit|delete|rename|topic|mute|unmute|threads?|archive|notify|upload|paste|view|themes?|open|connectors?|settings?|changelog|ssh|export|users?|bots?|plugins?|servers?|search|post|clear|team|yes|help|logout|quit)(?![\w/.-])|\/\/text\b)/g;

/** Splits hints into plain text and the /commands in them (only real ones, so file paths aren't colored). */
export function splitCommands(text: string, plugins: readonly string[] = []): { text: string; command: boolean }[] {
  const re = plugins.length ? new RegExp(`${COMMAND_RE.source}|(?<![^\\s(])\\/(?:${plugins.join("|")})(?![\\w/.-])`, "g") : COMMAND_RE;
  const out: { text: string; command: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), command: false });
    out.push({ text: m[0], command: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at), command: false });
  return out;
}

/** A stable color per username, from the theme's palette. */
export function userColor(username: string, palette: readonly string[]): string {
  let h = 0;
  for (const ch of username) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length]!;
}

/** `10:02` today, `12-17 10:02` on other days (local time). */
/** A name for a narrow column. The mark after someone outside stays. */
export function shortName(name: string, max = 12): string {
  if (displayWidth(name) <= max) return name;
  const mark = / [⇄→✎]$/.exec(name)?.[0] ?? "";
  return `${name.slice(0, max - 1 - mark.length).trimEnd()}…${mark}`;
}

/** Around a message in a conversation with someone outside: who gets it, and whether it arrived, or that it stayed here. */
export function outMarks(m: Pick<Message, "out" | "team">): { to: string; state: string; failed: boolean; team?: boolean } | null {
  if (!m.out) return m.team ? { to: "team only: ", state: "", failed: false, team: true } : null;
  const { to, state, error } = m.out;
  return { to: `→ ${to}: `, state: state === "failed" ? ` ✗ not sent${error ? `: ${error}` : ""}` : state === "sending" ? " ⋯ sending" : "", failed: state === "failed" };
}

/** Above a message from outside that has them, like an email: its title, and then who, when and to whom. */
export function detailLines(m: Pick<Message, "outside">): { title?: string; rest: string[] } | null {
  const o = m.outside;
  if (!o?.details) return null;
  const { title, to, cc, at } = o.details;
  const from = o.address && o.address !== o.name ? `${o.name} <${o.address}>` : o.name;
  const when = at ? new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "";
  return { ...(title ? { title } : {}), rest: [[`From ${from}`, when], [to && `To ${to}`, cc && `Cc ${cc}`]].map((l) => l.filter(Boolean).join(" · ")).filter(Boolean) };
}

export function formatTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
}

/** "2026-12-19 10:02 (3 days ago)", for where the time is the point. */
export function fullTime(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const two = (n: number) => String(n).padStart(2, "0");
  const min = Math.trunc((now - d.getTime()) / 60_000);
  const [n, what] = Math.abs(min) < 60 ? [min, "minute"] : Math.abs(min) < 48 * 60 ? [Math.trunc(min / 60), "hour"] : [Math.trunc(min / 1440), "day"];
  const some = `${Math.abs(n)} ${what}${Math.abs(n) === 1 ? "" : "s"}`;
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())} (${n === 0 ? "now" : n < 0 ? `in ${some}` : `${some} ago`})`;
}

/** Names and values in two columns, under their headings. */
export function detailText(rows: readonly DetailRow[]): string {
  const width = Math.min(18, Math.max(0, ...rows.map((r) => ("name" in r ? displayWidth(r.name) : 0))));
  return rows
    .flatMap((r, i) => {
      if ("heading" in r) return [...(i ? [""] : []), r.heading];
      const value = [r.text, r.at && fullTime(r.at)].filter(Boolean).join(" · ");
      return [`  ${r.name}${" ".repeat(Math.max(0, width - displayWidth(r.name)))}  ${value}`];
    })
    .join("\n");
}

/** Terminal columns a string takes (wide characters and most emoji take two). */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 32 || (cp >= 0x300 && cp <= 0x36f) || cp === 0x200d || cp === 0x2060 || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
    w += (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0x1f300 && cp <= 0x1faff) ? 2 : 1;
  }
  return w;
}

/** One line's worth of it, with … for the rest. */
export function cutTo(s: string, width: number): string {
  if (displayWidth(s) <= width) return s;
  let out = "";
  for (const ch of s) {
    if (displayWidth(out + ch) > width - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/** How many terminal rows `text` takes when word-wrapped at `width` columns (like Ink's wrap). */
export function rowsFor(text: string, width: number): number {
  if (width <= 0) return 1;
  let rows = 0;
  for (const line of text.split("\n")) {
    let n = 1;
    let col = 0;
    for (const word of line.split(" ")) {
      const w = displayWidth(word);
      const need = col === 0 ? w : col + 1 + w;
      if (need <= width) col = need;
      else if (w <= width) {
        n++;
        col = w;
      } else {
        // a word longer than the line is broken across rows
        if (col > 0) n++;
        n += Math.ceil(w / width) - 1;
        col = w % width || width;
      }
    }
    rows += n;
  }
  return rows;
}

/** The last rows of a text, as it wraps at `width` columns. */
export function lastRows(text: string, width: number, count: number): string[] {
  const rows: string[] = [];
  for (const line of text.trimEnd().split("\n")) {
    let row = "";
    for (let word of line.split(" ")) {
      while (displayWidth(word) > width) {
        if (row) rows.push(row);
        row = "";
        let part = "";
        for (const ch of word) {
          if (displayWidth(part + ch) > width) break;
          part += ch;
        }
        if (!part) break;
        rows.push(part);
        word = word.slice(part.length);
      }
      if (row && displayWidth(row) + 1 + displayWidth(word) > width) {
        rows.push(row);
        row = word;
      } else row = row ? `${row} ${word}` : word;
    }
    rows.push(row);
  }
  return rows.filter((r) => r.trim()).slice(-count);
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]]/g;

/** Splits text into plain parts and URLs. `links`: other addresses that are links here, because an admin allowed the plugin they're from. */
export function linkify(text: string, links: readonly string[] = []): { text: string; url?: string }[] {
  const others = links.filter(schemeOf).map((l) => `(?<!\\S)${l.replace(/[^\w]/g, "\\$&")}(?!\\S)`);
  const re = others.length ? new RegExp([...others, URL_RE.source].join("|"), "g") : URL_RE;
  const out: { text: string; url?: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], url: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** An OSC 8 terminal hyperlink (Ctrl+click in Windows Terminal, click in most others). */
export function osc8(url: string, text: string): string {
  return `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
}

/** `Today`, `Yesterday`, `Tue Dec 16`, `Dec 16 2025` (other years). */
export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  const opts: Intl.DateTimeFormatOptions =
    d.getFullYear() === now.getFullYear() ? { weekday: "short", month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" };
  return d.toLocaleDateString("en-US", opts).replace(/,/g, "");
}

export const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString();

/** Fuzzy match score (higher is better), or -1. Letters must appear in order; consecutive and word-start hits score more. */
export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase().replace(/\s+/g, "");
  const t = text.toLowerCase();
  if (!q) return 0;
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const at = t.indexOf(ch, ti);
    if (at < 0) return -1;
    score += 1;
    if (at === prev + 1) score += 3;
    if (at === 0 || /[\s#@◆:._-]/.test(t[at - 1]!)) score += 2;
    prev = at;
    ti = at + 1;
  }
  return score - t.length * 0.01;
}

/** Splits text at the @names of people who exist: `who` is that name, or null for the rest. */
export function splitNames(text: string, known: { has(name: string): boolean }): { text: string; who: string | null }[] {
  const out: { text: string; who: string | null }[] = [];
  let at = 0;
  for (const m of text.matchAll(/(?<![\w@.-])@([a-z0-9][a-z0-9_.-]*)/gi)) {
    let name = m[1]!;
    while (!known.has(name.toLowerCase()) && /[.\-_]$/.test(name)) name = name.slice(0, -1); // "thanks @mary."
    if (!known.has(name.toLowerCase())) continue;
    if (m.index > at) out.push({ text: text.slice(at, m.index), who: null });
    at = m.index + 1 + name.length;
    out.push({ text: text.slice(m.index, at), who: name.toLowerCase() });
  }
  if (at < text.length) out.push({ text: text.slice(at), who: null });
  return out;
}

export { mentions, splitMentions } from "@devx/protocol";

/** Images /view can show. */
export const VIEWABLE = /^image\/(png|jpeg|gif)$/;
