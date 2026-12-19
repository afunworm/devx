// A page of its own instead of the conversation, for lists, help, plugins' longer answers and /changelog.
// You can type below it meanwhile, so it only takes the keys that the input has no use for.
import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { layout, parseMarkdown } from "../markdown.js";
import { headingColor } from "../themes.js";
import { displayWidth } from "../format.js";
import { helpRows, pageLines, textRows, type Page as Content, type PageRow } from "../page.js";
import { Link } from "./Link.js";
import { Dim, Hint, useTheme } from "./theme.js";

interface Props {
  page: Content;
  plugins: readonly string[];
  width: number;
  height: number;
  /** off: something else has the keyboard. typing: there's text in the input, so ↑/↓ are its keys. menu: so is Esc. */
  keys: "all" | "typing" | "menu" | "off";
  onClose(): void;
  /** How far each /connectors setup was read: it closes for every command that's sent, and goes on there. */
  tops: Map<number, number>;
}

export function Page({ page, plugins, width, height, keys, onClose, tops }: Props) {
  const theme = useTheme();
  const [scroll, setScroll] = useState({ page, top: 0 });
  const top = page.setup !== undefined ? (tops.get(page.setup) ?? 0) : scroll.page === page ? scroll.top : 0; // another page starts at its top
  const answer = "text" in page && page.answer;
  const body: (PageRow & { dim?: boolean })[] = "text" in page ? (page.rows ? helpRows(page.rows, width - 1) : textRows(page, width - 1)) : "formatted" in page ? layout(parseMarkdown(page.formatted, true) ?? [], width - 1).map((parts) => ({ parts })) : pageLines(page.markdown, width - 1).map(({ text, heading }) => ({ parts: [{ text }], heading }));
  const lines = page.hint ? [...textRows({ text: page.hint }, width - 1).map((r) => ({ ...r, dim: true })), { parts: [] }, ...body] : body;
  const visible = Math.max(1, height - (page.state ? 3 : 2));
  const last = Math.max(0, lines.length - visible);
  const at = Math.min(top, last); // the window may have grown
  useInput(
    (_ch, key) => {
      if (key.escape) return keys === "menu" ? undefined : onClose();
      if (key.meta) return;
      const free = keys === "all";
      const to = key.pageUp ? at - visible + 1 : key.pageDown ? at + visible - 1 : free && key.upArrow ? at - 1 : free && key.downArrow ? at + 1 : free && key.home ? 0 : free && key.end ? last : at;
      if (to === at) return;
      const next = Math.max(0, Math.min(last, to));
      if (page.setup !== undefined) tops.set(page.setup, next);
      setScroll({ page, top: next });
    },
    { isActive: keys !== "off" },
  );
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold color={theme.title} wrap="truncate">
        {page.title}
      </Text>
      {page.state ? (
        <Text wrap="truncate" color={page.state.startsWith("ready") ? theme.ok : theme.warn}>
          {page.state}
        </Text>
      ) : null}
      <Dim>{`↑↓ PgUp PgDn scroll · ${page.fill ? "Tab fill it in · " : ""}Esc close${last ? ` · ${Math.round((at / last) * 100)}%` : ""}`.padEnd(width).slice(0, width)}</Dim>
      {lines.slice(at, at + visible).map((l, i) => (
        <Text key={at + i} bold={l.heading} color={l.heading ? headingColor(theme) : l.dim ? (theme.dim ?? "gray") : theme.text} wrap="truncate">
          {l.parts.length
            ? l.parts.map((p, j) =>
                p.url ? (
                  <Link key={j} url={p.url}>
                    {p.text}
                  </Link>
                ) : "formatted" in page ? (
                  <Text key={j} bold={!!p.bold} italic={!!p.italic} color={p.code ? theme.accent : p.dim ? (theme.dim ?? "gray") : undefined}>
                    {p.text || " "}
                  </Text>
                ) : l.heading ? (
                  <Text key={j}>{p.text}</Text>
                ) : p.dim ? (
                  <Dim key={j}>{p.text}</Dim>
                ) : answer || "markdown" in page ? (
                  <Text key={j}>{p.text || " "}</Text>
                ) : (
                  <Hint key={j} plugins={plugins}>
                    {p.text || " "}
                  </Hint>
                ),
              )
            : " "}
          {l.heading && "text" in page ? <Text bold={false} color={theme.border}>{` ${"─".repeat(Math.max(0, width - 2 - displayWidth(l.parts.map((p) => p.text).join(""))))}`}</Text> : null}
        </Text>
      ))}
    </Box>
  );
}
