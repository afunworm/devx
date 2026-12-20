// Formatting in messages: Markdown, for what's on screen only. The message itself stays as it was sent, so /edit, search and
// copying have the original. Bots get all of it. For people, _ and # stay as typed, so that __init__.py and "# restart nginx"
// aren't changed. What comes from outside (email) is formatted like a bot's. What's sent there isn't, so you see what they get, and
// neither is a plugin's answer. For the TUI and the web app.
import type { Message } from "@devx/protocol";
import { displayWidth, linkify } from "./format.js";

export interface Span {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  url?: string;
  /** Not from the message: "(edited)", "team only:", the lines of a table. */
  dim?: boolean;
  /** In a heading: it gets the theme's color for those. */
  heading?: boolean;
}
export type Block =
  | { kind: "text" | "heading" | "quote"; spans: Span[] }
  /** `mark`: • or 1. */
  | { kind: "item"; mark: string; indent: number; spans: Span[] }
  | { kind: "code"; text: string; lang?: string }
  | { kind: "table"; head: Span[][]; rows: Span[][][]; right: boolean[] }
  | { kind: "rule" };

// ------------------------------------------------------------- inside a line

type Piece = Span | { delim: "*" | "_"; n: number; open: boolean; close: boolean };

const SPACE = /^\s?$/; // also the start or end of the line
const PUNCT = /^[\p{P}\p{S}]$/u;
const LINK = /\[([^[\]\n]+)\]\((https?:\/\/[^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)(?:\s+"[^"\n]*")?\)/y;
const URL_AT = /https?:\/\//iy;
const MAX_URL = 60;

/** Where a link really goes. A long one shows its server, so that part can't be hidden. */
function shownUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const all = /^[\x21-\x7e]+$/.test(url) ? url : u.href; // no look-alike letters
    return all.length <= MAX_URL && !u.username && !u.password ? all : `${u.protocol}//${u.host}/…`;
  } catch {
    return null;
  }
}

/** May a run of * or _ between these two characters start or end something? */
function sides(char: string, before: string, after: string, bot: boolean): { open: boolean; close: boolean } {
  const left = !SPACE.test(after) && (!PUNCT.test(after) || SPACE.test(before) || PUNCT.test(before));
  const right = !SPACE.test(before) && (!PUNCT.test(before) || SPACE.test(after) || PUNCT.test(after));
  if (char === "_") return { open: left && (!right || PUNCT.test(before)), close: right && (!left || PUNCT.test(after)) };
  // count(*) and sum(*) are no italics
  if (bot) return { open: left && after !== ")", close: right && before !== "(" };
  // People also type *.log, /var/*/x and 2*3*4: only around words.
  return { open: left && (SPACE.test(before) || /[([{"'“—-]/.test(before)) && !/[)\].,;:/\\]/.test(after), close: right && !/[([{/\\]/.test(before) && (SPACE.test(after) || /[)\]}.,;:!?"'”—-]/.test(after)) };
}

export function inline(src: string, bot: boolean): Span[] {
  const pieces: Piece[] = [];
  let plain = "";
  const flush = () => {
    if (plain) pieces.push({ text: plain });
    plain = "";
  };
  let noTicks = 0; // a run of this many ` has no end further on
  for (let i = 0; i < src.length; ) {
    const c = src[i]!;
    if (c === "\\" && bot && /[*_`[\]#|~]/.test(src[i + 1] ?? "")) {
      plain += src[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const run = /^`+/.exec(src.slice(i))![0];
      if (!(noTicks & (1 << Math.min(run.length, 30)))) {
        const end = new RegExp(`(?<!\`)${run}(?!\`)`, "g");
        end.lastIndex = i + run.length;
        const at = end.exec(src)?.index;
        if (at !== undefined) {
          const inner = src.slice(i + run.length, at);
          flush();
          for (const p of linkify(/^ .*\S.* $/.test(inner) ? inner.slice(1, -1) : inner)) pieces.push({ text: p.text, code: true, ...(p.url ? { url: p.url } : {}) });
          i = at + run.length;
          continue;
        }
        noTicks |= 1 << Math.min(run.length, 30);
      }
      plain += run;
      i += run.length;
      continue;
    }
    if (c === "[") {
      LINK.lastIndex = i;
      const m = LINK.exec(src);
      const shown = m && shownUrl(m[2]!);
      if (m && shown) {
        flush();
        const url = m[2]!;
        if (m[1] === url) pieces.push({ text: url, url });
        else pieces.push(...inline(m[1]!, bot).map((s) => ({ ...s, url })), { text: ` (${shown})`, dim: true });
        i += m[0].length;
        continue;
      }
    }
    if (c === "h" || c === "H") {
      URL_AT.lastIndex = i;
      if (URL_AT.test(src)) {
        // Its * and _ belong to it, except the ones that end **https://…**
        const first = linkify(src.slice(i))[0]!;
        const url = first.url?.replace(/\*+$/, "");
        if (url) {
          flush();
          pieces.push({ text: url, url });
          i += url.length;
          continue;
        }
      }
    }
    if (c === "*" || (c === "_" && bot)) {
      let n = 1;
      while (src[i + n] === c) n++;
      const s = sides(c, src[i - 1] ?? "", src[i + n] ?? "", bot);
      if (n <= 3 && (s.open || s.close)) {
        flush();
        pieces.push({ delim: c, n, ...s });
      } else plain += c.repeat(n);
      i += n;
      continue;
    }
    plain += c;
    i++;
  }
  flush();

  for (let end = 0; end < pieces.length; end++) {
    const closer = pieces[end]!;
    if (!("delim" in closer) || !closer.close) continue;
    for (let at = end - 1; at >= 0 && closer.n > 0; at--) {
      const opener = pieces[at]!;
      if (!("delim" in opener) || opener.delim !== closer.delim || !opener.open || !opener.n) continue;
      while (opener.n > 0 && closer.n > 0) {
        // ** needs ** and * needs *: a left over star is text
        const two = opener.n >= 2 && closer.n >= 2;
        if (!two && opener.n + closer.n > 2 && (opener.n === 2 || closer.n === 2)) break;
        for (let k = at + 1; k < end; k++) {
          const p = pieces[k]!;
          if ("delim" in p) p.open = p.close = false;
          else if (two) p.bold = true;
          else p.italic = true;
        }
        opener.n -= two ? 2 : 1;
        closer.n -= two ? 2 : 1;
      }
    }
  }
  const out: Span[] = [];
  for (const p of pieces) {
    const s: Span = "delim" in p ? { text: p.delim.repeat(p.n) } : p;
    if (!s.text) continue;
    const last = out.at(-1);
    if (last && sameLook(last, s)) last.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

const sameLook = (a: Span, b: Span) => !a.bold === !b.bold && !a.italic === !b.italic && !a.code === !b.code && !a.dim === !b.dim && a.url === b.url;

// ------------------------------------------------------------------- lines

const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const ITEM = /^(\s*)([-*]|\d{1,9}[.)])\s+(\S.*)$/;
const DASHES = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** The cells of a table's row; \| is a | in a cell. */
function cells(line: string): string[] {
  const t = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return t.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}

/** Null: nothing to format, show it as it is. */
export function parseMarkdown(body: string, bot: boolean): Block[] | null {
  const lines = body.split("\n");
  const out: Block[] = [];
  let formatted = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence && !fence[3]!.includes("`")) {
      const [, pad, mark, info] = fence as unknown as [string, string, string, string];
      const lang = /^\s*[\w+#.-]*\s*$/.test(info);
      const code: string[] = lang ? [] : [info];
      for (i++; i < lines.length; i++) {
        const l = lines[i]!;
        const rest = l.trimEnd();
        if (rest.trimStart().startsWith(mark) && !rest.trimStart().replace(new RegExp(`^${mark[0]}+`), "")) break;
        const inner = l.slice(Math.min(pad.length, l.length - l.trimStart().length));
        // ```one line
        // the last one```
        if (rest.endsWith(mark)) {
          code.push(inner.trimEnd().slice(0, -mark.length));
          break;
        }
        code.push(inner);
      }
      out.push({ kind: "code", text: code.join("\n"), ...(lang && info.trim() ? { lang: info.trim() } : {}) });
      formatted = true;
      continue;
    }
    const under = lines[i + 1];
    if (line.includes("|") && under?.includes("|") && DASHES.test(under)) {
      const head = cells(line);
      const marks = cells(under);
      if (head.length === marks.length) {
        const rows: string[][] = [];
        for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) {
          const r = cells(lines[i]!);
          // Nothing gets lost: cells too many go into the last one
          rows.push(head.map((_, c) => (c === head.length - 1 ? r.slice(c).join(" | ") : (r[c] ?? ""))));
        }
        i--;
        out.push({ kind: "table", head: head.map((c) => inline(c, bot)), rows: rows.map((r) => r.map((c) => inline(c, bot))), right: marks.map((m) => /^[^:].*:$/.test(m)) });
        formatted = true;
        continue;
      }
    }
    if (bot) {
      const heading = /^ {0,3}#{1,6}\s+(.*?)(\s+#+)?\s*$/.exec(line);
      if (heading?.[1]) {
        out.push({ kind: "heading", spans: inline(heading[1], bot) });
        formatted = true;
        continue;
      }
      if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
        out.push({ kind: "rule" });
        formatted = true;
        continue;
      }
    }
    const quote = /^ {0,3}>(?: (.*))?$/.exec(line);
    if (quote) {
      out.push({ kind: "quote", spans: inline(quote[1] ?? "", bot) });
      formatted = true;
      continue;
    }
    const item = ITEM.exec(line);
    // "* * * * * /usr/bin/backup" is a line of a crontab
    if (item && !/^[-*]\s/.test(item[3]!)) {
      const [, pad, mark, rest] = item as unknown as [string, string, string, string];
      out.push({ kind: "item", mark: /\d/.test(mark) ? mark : "•", indent: Math.min(displayWidth(pad.replace(/\t/g, "    ")), 8), spans: inline(rest, bot) });
      formatted = true;
      continue;
    }
    const spans = inline(line, bot);
    if (spans.some((s) => s.bold || s.italic || s.code || s.dim) || spans.map((s) => s.text).join("") !== line) formatted = true;
    out.push({ kind: "text", spans });
  }
  return formatted ? out : null;
}

const parsed = new WeakMap<Message, { bot: boolean; blocks: Block[] | null }>();

/** A message's formatting, if it may have any. */
export function blocksOf(m: Message, bots: { has(name: string): boolean }): Block[] | null {
  if (m.kind !== "text" || m.plugin || m.out) return null;
  // A channel's line about a conversation from outside (↳) is only its beginning, in one line
  if (m.outside && m.threadId) return null;
  const bot = !!m.outside || bots.has(m.username);
  let known = parsed.get(m);
  if (known?.bot !== bot) parsed.set(m, (known = { bot, blocks: parseMarkdown(m.body, bot) }));
  return known!.blocks;
}

const textOf = (spans: Span[]) => spans.map((s) => s.text).join("");

/** Without the marks, for a notification. */
export function withoutMarks(body: string, bot: boolean): string {
  return (
    parseMarkdown(body, bot)
      ?.map((b) => (b.kind === "code" ? b.text : b.kind === "rule" ? "" : b.kind === "table" ? [b.head, ...b.rows].map((r) => r.map(textOf).join(", ")).join("\n") : b.kind === "item" ? `${b.mark} ${textOf(b.spans)}` : textOf(b.spans)))
      .join("\n") ?? body
  );
}

/** A table this wide doesn't fit: show each row as lines like "Name: value". */
export const tableWidth = (t: Extract<Block, { kind: "table" }>): number => columns(t).reduce((n, w) => n + w + 3, -3);
const columns = (t: Extract<Block, { kind: "table" }>) => t.head.map((h, c) => Math.max(1, ...[h, ...t.rows.map((r) => r[c]!)].map((x) => displayWidth(textOf(x)))));

// ------------------------------------------------------ rows of a terminal

/** Wraps at words. Every row keeps the look of its parts. */
export function wrapSpans(spans: Span[], width: number): Span[][] {
  const chars = spans.flatMap((span) => Array.from(span.text.replace(/\t/g, "    "), (ch) => ({ ch, span, w: displayWidth(ch) })));
  const rows: Span[][] = [];
  let from = 0;
  do {
    let to = from;
    let used = 0;
    let space = -1;
    while (to < chars.length && (used + chars[to]!.w <= width || to === from)) {
      if (chars[to]!.ch === " ") space = to;
      used += chars[to++]!.w;
    }
    let next = to;
    if (to < chars.length) {
      if (chars[to]!.ch === " ") next = to + 1;
      else if (space > from) (to = space), (next = space + 1);
    }
    const row: Span[] = [];
    let was: Span | null = null;
    for (const c of chars.slice(from, to)) {
      if (c.span === was) row.at(-1)!.text += c.ch;
      else row.push({ ...c.span, text: c.ch });
      was = c.span;
    }
    rows.push(row);
    from = next;
  } while (from < chars.length);
  return rows;
}

/** `before` and `after`: what the chat adds, like "(edited)". */
export function layout(blocks: Block[], width: number, before?: Span, after?: Span): Span[][] {
  const w = Math.max(width, 4);
  const rows: Span[][] = [];
  const hang = (first: Span, spans: Span[], every = false) => {
    const n = displayWidth(first.text);
    wrapSpans(spans, Math.max(w - n, 2)).forEach((r, i) => rows.push([i && !every ? { text: " ".repeat(n) } : first, ...r]));
  };
  const last = blocks.length - 1;
  if (before && blocks[0]?.kind !== "text") rows.push([before]);
  blocks.forEach((b, i) => {
    const more = after && i === last ? [after] : [];
    switch (b.kind) {
      case "text":
        return void rows.push(...wrapSpans([...(before && !i ? [before] : []), ...b.spans, ...more], w));
      case "heading":
        return void rows.push(...wrapSpans([...b.spans.map((s) => ({ ...s, bold: true, heading: true })), ...more], w));
      case "quote":
        return hang({ text: "│ ", dim: true }, [...b.spans, ...more], true);
      case "item":
        return hang({ text: `${" ".repeat(Math.min(b.indent, w >> 1))}${b.mark} ` }, [...b.spans, ...more]);
      case "rule":
        rows.push([{ text: "─".repeat(Math.min(w, 24)), dim: true }]);
        break;
      case "code":
        if (b.lang) rows.push([{ text: `  ${b.lang}`, dim: true }]);
        for (const l of b.text.split("\n")) hang({ text: "  " }, [{ text: l, code: true }]);
        break;
      case "table":
        rows.push(...tableRows(b, w));
    }
    if (after && i === last) rows.push([{ ...after, text: after.text.trimStart() }]);
  });
  return rows;
}

function tableRows(t: Extract<Block, { kind: "table" }>, width: number): Span[][] {
  const bold = (s: Span[]) => s.map((x) => ({ ...x, bold: true }));
  const line: Span = { text: " │ ", dim: true };
  if (tableWidth(t) <= width) {
    const cols = columns(t);
    const row = (r: Span[][]) =>
      r.flatMap((c, i) => {
        const pad = " ".repeat(cols[i]! - displayWidth(textOf(c)));
        return [...(i ? [line] : []), ...(t.right[i] ? [{ text: pad }, ...c] : [...c, { text: i < r.length - 1 ? pad : "" }])].filter((s) => s.text);
      });
    return [row(t.head.map(bold)), [{ text: cols.map((n) => "─".repeat(n)).join("─┼─"), dim: true }], ...t.rows.map(row)];
  }
  if (!t.rows.length) return wrapSpans(t.head.flatMap((h, i) => [...(i ? [line] : []), ...bold(h)]), width);
  return t.rows.flatMap((r, n) => [
    ...(n ? [[{ text: "─".repeat(Math.min(width, 8)), dim: true }]] : []),
    ...r.flatMap((c, i) => (textOf(c) ? wrapSpans(textOf(t.head[i]!) ? [...bold(t.head[i]!), { text: ": " }, ...c] : c, width) : [])),
  ]);
}
