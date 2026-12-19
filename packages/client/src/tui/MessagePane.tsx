// The messages of the open conversation, newest at the bottom, with day separators,
// a "new" divider, clickable links, @mention highlighting and scrollback.
import React from "react";
import { Box, Text } from "ink";
import { formatBytes, type Message } from "@devx/protocol";
import type { Item } from "../items.js";
import type { ChatModel } from "../model.js";
import { detailLines, displayWidth, formatTime, linkify, outMarks, rowsFor, shortName, splitNames, userColor, VIEWABLE } from "../format.js";
import { Link } from "./Link.js";
import { Dim, Hint, useTheme } from "./theme.js";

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

export function itemRows(item: Item, width: number, nameW: number): number {
  switch (item.kind) {
    case "day":
    case "marker":
      return 1;
    case "notice":
      return rowsFor(item.n.text.replace(/[\u0001\u0002]/g, ""), width - 2);
    case "msg":
      if (item.m.kind === "system") return rowsFor(`· ${item.m.body}`, width - TIME_W - 1);
      return [...aboveText(item.m), bodyText(item.m)].reduce((n, t) => n + rowsFor(t, width - TIME_W - nameW - 2), 0);
  }
}

/** Names in a plugin's answer mention nobody. */
const NOBODY: ReadonlyMap<string, unknown> = new Map();

/** Shown after a bot's name. */
const BOT_TAG = " bot";

export function nameWidth(items: Item[], bots: ReadonlySet<string> = new Set()): number {
  return Math.max(4, ...items.map((i) => (i.kind === "msg" ? displayWidth(shortName(i.m.username)) + (bots.has(i.m.username) ? BOT_TAG.length : 0) : 0)));
}

/** Picks the items that fit, ending `scroll` items above the bottom. */
export function windowItems(items: Item[], scroll: number, width: number, height: number, nameW: number): Item[] {
  const out: Item[] = [];
  let used = 0;
  for (let i = items.length - 1 - scroll; i >= 0; i--) {
    const h = itemRows(items[i]!, width, nameW);
    if (used + h > height && out.length) break;
    used += h;
    out.unshift(items[i]!);
  }
  return out;
}

/** How far the list can scroll up: the oldest items then fill the pane from its top. */
export function topScroll(items: Item[], width: number, height: number, nameW: number): number {
  let used = 0;
  let fit = 0;
  while (fit < items.length && (used += itemRows(items[fit]!, width, nameW)) <= height) fit++;
  return Math.max(0, items.length - Math.max(fit, 1));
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
          splitNames(part.text, users).map((p, j) =>
            p.who === me ? (
              <Text key={`${i}.${j}`} color="black" backgroundColor={theme.highlight}>
                {p.text}
              </Text>
            ) : (
              <Text key={`${i}.${j}`} color={p.who ? theme.mention : undefined}>
                {p.text}
              </Text>
            ),
          )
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
}

export function MessagePane({ model, items, width, height, linkBase, numbers, marked }: Props) {
  const theme = useTheme();
  const nameW = nameWidth(items, model.bots);
  return (
    <Box flexDirection="column" height={height} width={width} justifyContent="flex-end" overflow="hidden">
      {items.length === 0 ? (
        <Dim>{model.current === null ? "No conversations." : model.isLoaded(model.current) ? "No messages yet. Say hi 👋" : "Loading…"}</Dim>
      ) : (
        items.map((item) => {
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
                    ) : (
                      <Body text={m.body} me={model.me} users={m.plugin || m.out || m.outside ? NOBODY : model.users} edited={!!m.editedAt && !m.out} out={outMarks(m)} plugin={m.plugin} links={m.plugin ? m.links : undefined} />
                    )}
                  </Box>
                </Box>
              );
            }
          }
        })
      )}
    </Box>
  );
}
