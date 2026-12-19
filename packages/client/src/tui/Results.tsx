// What /search found, instead of the conversation: ↑↓ and Enter opens it there, at that message.
import React from "react";
import { Box, Text, useInput } from "ink";
import type { ChatModel, Results as Found } from "../model.js";
import { Dim, useTheme } from "./theme.js";

export function Results({ model, results, width, height }: { model: ChatModel; results: Found; width: number; height: number }) {
  const theme = useTheme();
  const { hits, index } = results;
  const visible = Math.max(1, height - 2);
  const start = Math.max(0, Math.min(index - Math.floor(visible / 2), hits.length - visible));
  useInput((_ch, key) => {
    if (key.escape) return model.closeResults();
    if (key.return) return void model.openHit(index);
    if (key.upArrow || (key.tab && key.shift)) return model.pickHit(index - 1);
    if (key.downArrow || key.tab) return model.pickHit(index + 1);
    if (key.pageUp || key.pageDown) return model.pickHit(index + (key.pageUp ? -visible : visible));
  });
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold color={theme.accent} wrap="truncate">
        {model.resultsTitle()}
      </Text>
      <Dim>{"↑↓ choose · Enter open · Esc close".padEnd(width).slice(0, width)}</Dim>
      {hits.slice(start, start + visible).map((h, i) => {
        const active = start + i === index;
        const { where, when, who } = model.hitLabel(h);
        return (
          <Text key={h.message.id} color={theme.text} inverse={active} wrap="truncate">
            {` ${where.padEnd(14)} ${when}  ${who}: `}
            {h.snippet
              .replace(/\s+/g, " ")
              .split(/(\u0001[^\u0002]*\u0002)/)
              .map((p, j) =>
                p.startsWith("\u0001") ? (
                  <Text key={j} bold underline={active} color={active ? undefined : "black"} backgroundColor={active ? undefined : theme.match}>
                    {p.slice(1, -1)}
                  </Text>
                ) : (
                  p
                ),
              )}
          </Text>
        );
      })}
    </Box>
  );
}
