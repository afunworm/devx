// A page of its own instead of the conversation, for lists, help, plugins' longer answers and /changelog.
// You can type below it meanwhile, so it only takes the keys that the input has no use for.
import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { pageLines, textRows, type Page as Content, type PageRow } from "../page.js";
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
}

export function Page({ page, plugins, width, height, keys, onClose }: Props) {
  const theme = useTheme();
  const [scroll, setScroll] = useState({ page, top: 0 });
  const top = scroll.page === page ? scroll.top : 0; // another page starts at its top
  const answer = "text" in page && page.answer;
  const body: (PageRow & { dim?: boolean })[] = "text" in page ? textRows(page, width - 1) : pageLines(page.markdown, width - 1).map(({ text, heading }) => ({ parts: [{ text }], heading }));
  const lines = page.hint ? [...textRows({ text: page.hint }, width - 1).map((r) => ({ ...r, dim: true })), { parts: [] }, ...body] : body;
  const visible = Math.max(1, height - 2);
  const last = Math.max(0, lines.length - visible);
  const at = Math.min(top, last); // the window may have grown
  useInput(
    (_ch, key) => {
      if (key.escape) return keys === "menu" ? undefined : onClose();
      if (key.meta) return;
      const free = keys === "all";
      const to = key.pageUp ? at - visible + 1 : key.pageDown ? at + visible - 1 : free && key.upArrow ? at - 1 : free && key.downArrow ? at + 1 : free && key.home ? 0 : free && key.end ? last : at;
      if (to !== at) setScroll({ page, top: Math.max(0, Math.min(last, to)) });
    },
    { isActive: keys !== "off" },
  );
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold color={theme.title} wrap="truncate">
        {page.title}
      </Text>
      <Dim>{`↑↓ PgUp PgDn scroll · Esc close${last ? ` · ${Math.round((at / last) * 100)}%` : ""}`.padEnd(width).slice(0, width)}</Dim>
      {lines.slice(at, at + visible).map((l, i) => (
        <Text key={at + i} bold={l.heading} color={l.heading ? theme.accent : l.dim ? (theme.dim ?? "gray") : theme.text} wrap="truncate">
          {l.parts.length
            ? l.parts.map((p, j) =>
                p.url ? (
                  <Link key={j} url={p.url}>
                    {p.text}
                  </Link>
                ) : answer || "markdown" in page ? (
                  <Text key={j}>{p.text || " "}</Text>
                ) : (
                  <Hint key={j} plugins={plugins}>
                    {p.text || " "}
                  </Hint>
                ),
              )
            : " "}
        </Text>
      ))}
    </Box>
  );
}
