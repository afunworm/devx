// The messages of the open conversation, newest at the bottom, with day separators,
// a "new" divider, clickable links, @mention highlighting and scrollback.
import React from "react";
import { Box, Text } from "ink";
import { formatBytes, type Message } from "@devx/protocol";
import type { Item } from "../items.js";
import type { ChatModel } from "../model.js";
import { detailLines, displayWidth, formatTime, linkify, outMarks, rowsFor, shortName, splitNames, userColor, VIEWABLE } from "../format.js";
import { blocksOf, layout, type Block, type Span } from "../markdown.js";
import { Link } from "./Link.js";
import { Dim, Hint, useTheme } from "./theme.js";
import { headingColor } from "../themes.js";

const TIME_W = 5;

function bodyText(m: Message): string {
  if (m.kind === "file" && m.file) return `📎 ${m.file.name} (${formatBytes(m.file.size)})${m.file.expired ? " — expired" : VIEWABLE.test(m.file.contentType) ? "  /view" : ""}`;
  const out = outMarks(m);
  if (out) return `${out.to}${m.body}${out.state}`;
  return m.plugin ? `${m.body} ✓ ${m.plugin}` : m.editedAt ? `${m.body} (edited)` : m.body;
}

const aboveText = (m: Message): string[] => {
  const d = detailLines(m);
  return d ? [...(d.title ? [d.title] : []), ...d.rest] : [];
};

/** What an email says above its text. */
function Details({ m }: { m: Message }) {
  const theme = useTheme();
  const d = detailLines(m);
  if (!d) return null;
  return (
    <>
      {d.title ? (
        <Text wrap="wrap" color={theme.text} bold>
          {d.title}
        </Text>
      ) : null}
      {d.rest.map((l) => (
        <Dim key={l} wrap="wrap">
          {l}
        </Dim>
      ))}
    </>
  );
}

type Bots = ReadonlySet<string>;
const bodyWidth = (width: number, nameW: number) => width - TIME_W - nameW - 2;

/** The rows of a message with formatting, as they're drawn. */
function formattedRows(m: Message, blocks: Block[], width: number): Span[][] {
  const out = outMarks(m);
  return layout(blocks, width, out?.to ? { text: out.to, dim: true, italic: true } : undefined, m.editedAt ? { text: " (edited)", dim: true } : undefined);
}

export function itemRows(item: Item, width: number, nameW: number, bots: Bots = new Set()): number {
  switch (item.kind) {
    case "day":
    case "marker":
      return 1;
    case "notice":
      return rowsFor(item.n.text.replace(/[\u0001\u0002]/g, ""), width - 2);
    case "msg":
      if (item.m.kind === "system") return rowsFor(`· ${item.m.body}`, width - TIME_W - 1);
      {
        const w = bodyWidth(width, nameW);
        const blocks = blocksOf(item.m, bots);
        if (blocks) return aboveText(item.m).reduce((n, t) => n + rowsFor(t, w), 0) + formattedRows(item.m, blocks, w).length;
        return [...aboveText(item.m), bodyText(item.m)].reduce((n, t) => n + rowsFor(t, w), 0);
      }
  }
}

/**
 * How many rows of this message don't fit in the pane, if it can be scrolled through: only one with formatting, whose rows are
 * known. Others show their end.
 */
export function overflow(item: Item, width: number, height: number, nameW: number, bots: Bots = new Set()): number {
  if (item.kind !== "msg" || item.m.kind !== "text" || !blocksOf(item.m, bots)) return 0;
  return Math.max(0, itemRows(item, width, nameW, bots) - height);
}

/** Names in a plugin's answer mention nobody. */
const NOBODY: ReadonlyMap<string, unknown> = new Map();

/** Shown after a bot's name. */
const BOT_TAG = " bot";

export function nameWidth(items: Item[], bots: ReadonlySet<string> = new Set()): number {
  return Math.max(4, ...items.map((i) => (i.kind === "msg" ? displayWidth(shortName(i.m.username)) + (bots.has(i.m.username) ? BOT_TAG.length : 0) : 0)));
}

/** Picks the items that fit, ending `scroll` items above the bottom. */
export function windowItems(items: Item[], scroll: number, width: number, height: number, nameW: number, bots: Bots = new Set()): Item[] {
  const out: Item[] = [];
  let used = 0;
  for (let i = items.length - 1 - scroll; i >= 0; i--) {
    const h = itemRows(items[i]!, width, nameW, bots);
    if (used + h > height && out.length) break;
    used += h;
    out.unshift(items[i]!);
  }
  return out;
}

/** How far the list can scroll up: the oldest items then fill the pane from its top. */
export function topScroll(items: Item[], width: number, height: number, nameW: number, bots: Bots = new Set()): number {
  let used = 0;
  let fit = 0;
  while (fit < items.length && (used += itemRows(items[fit]!, width, nameW, bots)) <= height) fit++;
  return Math.max(0, items.length - Math.max(fit, 1));
}

/** Text in which @names of people stand out. */
function Names({ text, me, users }: { text: string; me: string; users: ReadonlyMap<string, unknown> }) {
  const theme = useTheme();
  return (
    <>
      {splitNames(text, users).map((p, i) =>
        p.who === me ? (
          <Text key={i} color="black" backgroundColor={theme.highlight}>
            {p.text}
          </Text>
        ) : (
          <Text key={i} color={p.who ? theme.mention : undefined}>
            {p.text}
          </Text>
        ),
      )}
    </>
  );
}

/** A message with formatting: wrapped already, one row for each. */
function Formatted({ rows, me, users }: { rows: Span[][]; me: string; users: ReadonlyMap<string, unknown> }) {
  const theme = useTheme();
  return (
    <>
      {rows.map((row, r) => (
        <Text key={r} wrap="truncate" color={theme.text} bold={!!row[0]?.heading}>
          {row.length ? null : " "}
          {row.map((s, i) =>
            s.url ? (
              <Text key={i} bold={!!s.bold} italic={!!s.italic}>
                <Link url={s.url}>{s.text}</Link>
              </Text>
            ) : s.dim ? (
              <Dim key={i} italic={!!s.italic}>
                {s.text}
              </Dim>
            ) : (
              <Text key={i} bold={!!s.bold} italic={!!s.italic} color={s.code ? theme.accent : s.heading ? headingColor(theme) : undefined}>
                {s.code ? s.text : <Names text={s.text} me={me} users={users} />}
              </Text>
            ),
          )}
        </Text>
      ))}
    </>
  );
}

function Body({ text, me, users, edited, plugin, links, out }: { out: ReturnType<typeof outMarks>; links?: string[]; text: string; me: string; users: ReadonlyMap<string, unknown>; edited: boolean; plugin?: string }) {
  const theme = useTheme();
  return (
    <Text wrap="wrap" color={theme.text}>
      {out ? out.team ? <Dim italic>{out.to}</Dim> : <Text color={theme.warn}>{out.to}</Text> : null}
      {linkify(text, links).map((part, i) =>
        part.url ? (
          <Link key={i} url={part.url}>
            {part.text}
          </Link>
        ) : (
          <Names key={i} text={part.text} me={me} users={users} />
        ),
      )}
      {out?.state ? out.failed ? <Text color={theme.error}>{out.state}</Text> : <Dim>{out.state}</Dim> : null}
      {edited ? <Dim> (edited)</Dim> : null}
      {plugin ? <Dim>{` ✓ ${plugin}`}</Dim> : null}
    </Text>
  );
}

/** Text with its links clickable. */
function Linked({ text, links }: { text: string; links?: string[] }) {
  return (
    <>
      {linkify(text, links).map((p, i) =>
        p.url ? (
          <Link key={i} url={p.url}>
            {p.text}
          </Link>
        ) : (
          <Text key={i}>{p.text}</Text>
        ),
      )}
    </>
  );
}

function Highlighted({ text }: { text: string }) {
  const theme = useTheme();
  // search snippets mark matches with \u0001 … \u0002
  const parts = text.split(/(\u0001[^\u0002]*\u0002)/);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("\u0001") ? (
          <Text key={i} color="black" backgroundColor={theme.match}>
            {p.slice(1, -1)}
          </Text>
        ) : (
          <Text key={i}>{p}</Text>
        ),
      )}
    </>
  );
}

interface Props {
  model: ChatModel;
  items: Item[];
  width: number;
  height: number;
  /** Absolute base for /f/… links (http://devx.internal). */
  linkBase: string;
  /** Shown instead of the time while /edit or /delete is being typed. */
  numbers: Map<number, number> | null;
  /** The message someone searched for. */
  marked?: number;
  /** Rows of the last message that are hidden below, while it's scrolled through (`overflow`). */
  cut?: number;
}

export function MessagePane({ model, items, width, height, linkBase, numbers, marked, cut = 0 }: Props) {
  const theme = useTheme();
  const nameW = nameWidth(items, model.bots);
  return (
    <Box flexDirection="column" height={height} width={width} justifyContent="flex-end" overflow="hidden">
      {items.length === 0 ? (
        <Dim>{model.current === null ? "No conversations." : model.isLoaded(model.current) ? "No messages yet. Say hi 👋" : "Loading…"}</Dim>
      ) : (
        // Nothing may shrink: Ink would then draw rows of a message that doesn't fit on top of each other
        items.map((item, at) => (
          <Box key={item.key} flexShrink={0} flexDirection="column">
            {(() => {
          switch (item.kind) {
            case "day": {
              const label = ` ${item.label} `;
              const side = Math.max(2, Math.floor((width - displayWidth(label)) / 2));
              return (
                <Dim key={item.key}>
                  {"─".repeat(side)}
                  {label}
                  {"─".repeat(Math.max(0, width - side - displayWidth(label)))}
                </Dim>
              );
            }
            case "marker":
              return (
                <Text key={item.key} color={theme.error}>
                  {"── new ".padEnd(width, "─")}
                </Text>
              );
            case "notice":
              return (
                <Box key={item.key} width={width}>
                  <Text color={item.n.tone === "error" ? theme.error : item.n.tone === "search" ? theme.accent : item.n.tone === "answer" ? theme.text : (theme.dim ?? "gray")} wrap="wrap">
                    {"» "}
                    {item.n.tone === "search" ? <Highlighted text={item.n.text} /> : item.n.tone === "answer" ? <Linked text={item.n.text} links={item.n.links} /> : <Hint plugins={model.pluginNames}>{item.n.text}</Hint>}
                  </Text>
                </Box>
              );
            case "msg": {
              const m = item.m;
              if (m.kind === "system")
                return (
                  <Box key={item.key} width={width}>
                    <Box flexShrink={0}>
                      <Dim>{formatTime(m.createdAt).padEnd(TIME_W)} </Dim>
                    </Box>
                    <Dim italic wrap="wrap">
                      · {m.body}
                    </Dim>
                  </Box>
                );
              const name = shortName(m.username);
              const blocks = blocksOf(m, model.bots);
              const tag = model.bots.has(m.username) ? BOT_TAG : "";
              return (
                <Box key={item.key} width={width}>
                  <Box flexShrink={0}>
                    {numbers?.has(m.id) ? (
                      <Text color={theme.accent} bold>
                        {`${String(numbers.get(m.id)).padStart(TIME_W - 1)}  `}
                      </Text>
                    ) : m.id === marked ? (
                      <Text color="black" backgroundColor={theme.match}>
                        {`${formatTime(m.createdAt).padEnd(TIME_W)}▶`}
                      </Text>
                    ) : (
                      <Dim>{formatTime(m.createdAt).padEnd(TIME_W)} </Dim>
                    )}
                    <Text color={userColor(m.username, theme.users)} bold>
                      {name}
                    </Text>
                    {tag ? <Dim>{tag}</Dim> : null}
                    <Text>{" ".repeat(Math.max(0, nameW - displayWidth(name) - tag.length) + 1)}</Text>
                  </Box>
                  <Box flexGrow={1} flexShrink={1} flexDirection="column">
                    <Details m={m} />
                    {m.kind === "file" && m.file ? (
                      <Text wrap="wrap">
                        {m.team ? <Dim italic>team only: </Dim> : null}
                        {"📎 "}
                        {m.file.expired ? (
                          <Text strikethrough dimColor>
                            {m.file.name}
                          </Text>
                        ) : (
                          <Link url={new URL(m.file.url, linkBase).href}>{m.file.name}</Link>
                        )}
                        <Dim>
                          {` (${formatBytes(m.file.size)})`}
                          {m.file.expired ? " — expired" : ""}
                        </Dim>
                        {!m.file.expired && VIEWABLE.test(m.file.contentType) ? <Hint>{"  /view"}</Hint> : null}
                      </Text>
                    ) : blocks ? (
                      <Formatted rows={formattedRows(m, blocks, bodyWidth(width, nameW)).slice(0, at === items.length - 1 && cut ? -cut : undefined)} me={model.me} users={m.outside ? NOBODY : model.users} />
                    ) : (
                      <Body text={m.body} me={model.me} users={m.plugin || m.out || m.outside ? NOBODY : model.users} edited={!!m.editedAt && !m.out} out={outMarks(m)} plugin={m.plugin} links={m.plugin ? m.links : undefined} />
                    )}
                  </Box>
                </Box>
              );
            }
          }
            })()}
          </Box>
        ))
      )}
    </Box>
  );
}
