// Ctrl+K: fuzzy-find a conversation, a person (opens a dm) or a channel (joins it), on every server.
import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { choices, rank, type Choice, type ChoiceChannel } from "../choices.js";
import type { Hub, Session } from "../hub.js";
import { serverColor } from "./Sidebar.js";
import { Dim, useTheme } from "./theme.js";

export function Switcher({ hub, width, height, onClose }: { hub: Hub; width: number; height: number; onClose(): void }) {
  const theme = useTheme();
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const [channels, setChannels] = useState(new Map<Session, ChoiceChannel[]>());

  useEffect(() => {
    for (const s of hub.sessions)
      s.chat?.api.channels().then(
        (r) => setChannels((m) => new Map(m).set(s, r.channels)),
        () => {},
      );
  }, [hub]);

  // The open server's come first.
  const all = [...hub.sessions].sort((a, b) => Number(b === hub.active) - Number(a === hub.active)).flatMap((session): (Choice & { session: Session })[] => (session.chat ? choices(session.chat.model, channels.get(session) ?? [], "").map((c) => ({ ...c, session })) : []));
  const found = rank(all, query, hub.several ? (c) => c.session.name : undefined);

  const visible = Math.max(1, height - 3);
  const index = Math.min(sel, Math.max(0, found.length - 1));
  const start = Math.max(0, Math.min(index - visible + 1, found.length - visible));

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "k")) return onClose();
    if (key.return) {
      const c = found[index];
      onClose();
      if (!c) return;
      hub.activate(c.session);
      return c.go();
    }
    if (key.upArrow || (key.shift && key.tab)) return setSel(Math.max(0, index - 1));
    if (key.downArrow || key.tab) return setSel(Math.min(found.length - 1, index + 1));
    if (key.backspace || key.delete) {
      setQuery((q) => q.slice(0, -1));
      return setSel(0);
    }
    if (key.ctrl && input === "u") return setQuery("");
    if (!key.ctrl && !key.meta && input && !/[\x00-\x1f]/.test(input)) {
      setQuery((q) => q + input);
      setSel(0);
    }
  });

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text color={theme.text}>
        <Text color={theme.accent} bold>
          Go to:{" "}
        </Text>
        {query}
        <Text inverse> </Text>
      </Text>
      <Dim>{"↑↓ choose · Enter go · Esc close".padEnd(width).slice(0, width)}</Dim>
      {found.slice(start, start + visible).map((c, i) => {
        const active = start + i === index;
        return (
          <Text key={`${c.session.serverUrl} ${c.key}`} color={theme.text} inverse={active} wrap="truncate">
            {" "}
            {hub.several ? <Text color={active ? undefined : serverColor(theme, hub, c.session)}>{`${c.session.name} `}</Text> : null}
            {c.label}
            {active ? `  ${c.hint}` : <Dim>{`  ${c.hint}`}</Dim>}
          </Text>
        );
      })}
      {found.length === 0 ? <Dim> No matches</Dim> : null}
    </Box>
  );
}
