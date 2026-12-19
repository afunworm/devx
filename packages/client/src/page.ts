// What gets a page of its own: lists, help and plugins' longer answers as they are, and longer texts in simple
// Markdown (headings, lists and paragraphs).
import { displayWidth, linkify } from "./format.js";
import type { Span } from "./markdown.js";

export type Page = {
  title: string;
  hint?: string;
  /** Next to the title, also after scrolling. */
  state?: string;
  /** What /connectors setup is about: this conversation. */
  setup?: number;
  /** Tab: to a panel where it's filled in. */
  fill?(): void;
} & ({ markdown: string } | Formatted | PageText);

/** With all the formatting of messages. It takes the whole window, so that commands can be copied from it. */
export interface Formatted {
  formatted: string;
}

export interface PageText {
  text: string;
  /** It's from a plugin, and also a note in the conversation. */
  answer?: boolean;
  /** Addresses in it that are links, besides http(s). */
  links?: string[];
}

export interface PageRow {
  parts: Span[];
  heading?: boolean;
}

/** Section titles of our own lists, like ADMIN in /help, or IN #support in /connectors info. */
export const isHeading = (line: string): boolean => /^([A-Z][A-Z ,]+(, like .*)?|IN [#◆].*)$/.test(line);

/** Text as rows that fit. Columns stay, and every piece of a link that's cut opens all of it. */
export function textRows({ text, answer, links }: PageText, width: number): PageRow[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const rows: PageRow[] = [];
    const heading = !answer && isHeading(line);
    const indent = " ".repeat(Math.min(/^ */.exec(line)![0].length + 2, Math.floor(width / 3)));
    let row: PageRow = { parts: [], ...(heading ? { heading } : {}) };
    let used = 0;
    const add = (t: string, url?: string) => {
      const last = row.parts.at(-1);
      if (last && last.url === url) last.text += t;
      else row.parts.push({ text: t, ...(url ? { url } : {}) });
      used += displayWidth(t);
    };
    const next = () => {
      rows.push(row);
      row = { parts: [], ...(heading ? { heading } : {}) };
      used = 0;
      add(indent);
    };
    for (const part of linkify(line.replace(/\t/g, "    "), links))
      for (const word of part.url ? [part.text] : (part.text.match(/\s+|\S+/g) ?? [])) {
        if (used + displayWidth(word) <= width) {
          add(word, part.url);
          continue;
        }
        if (!word.trim()) {
          next(); // the break takes the place of the space
          continue;
        }
        if (used > indent.length) next();
        for (const ch of word) {
          if (used + displayWidth(ch) > width && used > indent.length) next();
          add(ch, part.url);
        }
      }
    return [...rows, row];
  });
}

export interface PageBlock {
  kind: "heading" | "item" | "text";
  text: string;
}

export function pageBlocks(markdown: string): PageBlock[] {
  return markdown
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith("# ")) // the page has a title already
    .map((l) => {
      const [, mark = "", text = ""] = /^\s*(#{2,} |[-*] )?(.*)$/.exec(l)!;
      return { kind: mark.startsWith("#") ? "heading" : mark ? "item" : "text", text: text.replace(/\*\*|`/g, "") };
    });
}

/** The same, as lines that fit. */
export function pageLines(markdown: string, width: number): { text: string; heading?: boolean }[] {
  const out: { text: string; heading?: boolean }[] = [];
  for (const { kind, text } of pageBlocks(markdown)) {
    if (kind !== "item" && out.length) out.push({ text: "" });
    const [first, rest] = kind === "item" ? ["• ", "  "] : ["", ""];
    let line = first;
    let empty = true;
    for (let word of text.split(/\s+/)) {
      if (!empty && displayWidth(`${line} ${word}`) > width) {
        out.push({ text: line, ...(kind === "heading" ? { heading: true } : {}) });
        line = rest;
        empty = true;
      }
      while (displayWidth(line + word) > width && word.length > 1) {
        // Longer than a line by itself, like an address
        let n = Math.max(1, word.length - 1);
        while (n > 1 && displayWidth(line + word.slice(0, n)) > width) n--;
        out.push({ text: line + word.slice(0, n) });
        word = word.slice(n);
        line = rest;
      }
      line += (empty ? "" : " ") + word;
      empty = false;
    }
    out.push({ text: line, ...(kind === "heading" ? { heading: true } : {}) });
  }
  return out;
}
