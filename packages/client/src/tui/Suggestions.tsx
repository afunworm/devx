// The list above the input while typing a /command or an @name.
import React from "react";
import { Box, Text } from "ink";
import type { Suggestion } from "../complete.js";
import { Dim, useTheme } from "./theme.js";

export function Suggestions({ items, selected, width, height }: { items: Suggestion[]; selected: number; width: number; height: number }) {
  const theme = useTheme();
  const top = Math.max(0, Math.min(selected - Math.floor(height / 2), items.length - height));
  const labelW = Math.min(Math.max(...items.map((i) => i.label.length)), Math.floor(width / 2));
  return (
    <Box flexDirection="column" width={width} height={height}>
      {items.slice(top, top + height).map((it, i) => {
        const on = top + i === selected;
        return (
          <Text key={it.label} wrap="truncate">
            <Text color={theme.accent} bold={on}>{`${on ? "›" : " "} ${it.label.slice(0, labelW).padEnd(labelW)}`}</Text>
            <Dim>{`  ${it.hint}${on ? "  (Tab)" : ""}`}</Dim>
          </Text>
        );
      })}
    </Box>
  );
}
