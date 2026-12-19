// For each server shown: channels (#), groups (◆) and threads (↳), then people (@), to write privately. With unread counts.
import React from "react";
import { Box, Text } from "ink";
import type { Conversation } from "@devx/protocol";
import type { Hub, Session } from "../hub.js";
import type { ChatModel } from "../model.js";
import { displayWidth } from "../format.js";
import { people, shares, split, type Person } from "../people.js";
import type { Theme } from "../themes.js";
import { Dim, useTheme } from "./theme.js";

const DOTS = { online: "●", away: "◐", offline: "○" } as const;

/** Each server has its own color, wherever its name is. */
export const serverColor = (theme: Theme, hub: Hub, s: Session): string => theme.users[hub.sessions.indexOf(s) % theme.users.length]!;

/** The part of a list that fits, with `at` in view. */
function around<T>(list: T[], at: number, rows: number): T[] {
  const start = Math.max(0, Math.min(Math.max(0, at) - Math.floor(rows / 2), list.length - rows));
  return list.slice(start, start + rows);
}

/** Someone picked with Ctrl+P and the arrow keys, or with Tab. */
export interface Choosing {
  /** With Tab, which then goes on to the conversations. */
  tab?: boolean;
  session: Session;
  name: string;
}

export function Sidebar({ hub, width, height, choosing }: { hub: Hub; width: number; height: number; choosing: Choosing | null }) {
  const theme = useTheme();
  const inner = width - 1; // right border
  const blocks = hub.shown.map((session) => {
    const model = session.chat?.model;
    return { session, model, convs: model?.convs.filter((c) => c.type !== "dm") ?? [], persons: model ? people(model) : [] };
  });
  // Titles above conversations and people, where there's one server; its name, where there are several.
  const titles = blocks.length < 2 && !hub.several;
  // Some air between servers, unless there's hardly room for the lists themselves
  const gap = blocks.length > 1 && height >= blocks.length * 6 ? 1 : 0;
  const heights = shares(height - gap * (blocks.length - 1), blocks.map((b) => 1 + b.convs.length + b.persons.length + (titles && b.persons.length ? 1 : 0)));
  let number = 0;
  return (
    <Box flexDirection="column" width={width} height={height} borderStyle="single" borderTop={false} borderBottom={false} borderLeft={false} borderColor={theme.border}>
      {blocks.map((b, i) => {
        const first = number;
        number += b.model?.convs.length ?? 0;
        return (
          <React.Fragment key={b.session.serverUrl}>
            {gap && i ? <Text> </Text> : null}
            <Block {...b} hub={hub} titles={titles} width={inner} height={heights[i]!} first={first} choosing={choosing} />
          </React.Fragment>
        );
      })}
    </Box>
  );
}

interface BlockProps {
  session: Session;
  model?: ChatModel;
  convs: Conversation[];
  persons: Person[];
  hub: Hub;
  titles: boolean;
  width: number;
  height: number;
  /** How many conversations come before this server's. */
  first: number;
  choosing: Choosing | null;
}

function Block({ session, model, convs, persons, hub, titles, width, height, first, choosing }: BlockProps) {
  const theme = useTheme();
  const line = (text: string) => text.padEnd(width).slice(0, width);
  const here = session === hub.active && !hub.signIn;
  const open = here && !choosing ? model?.current : null;
  const chosen = choosing?.session === session ? choosing.name : null;
  const middle = titles && persons.length > 0;
  const [convRows, peopleRows] = split(Math.max(0, height - 1 - (middle ? 1 : 0)), convs.length, persons.length);
  const online = persons.filter((p) => p.presence !== "offline").length;
  const unread = hub.unread(session);
  const state = !session.chat ? "signed out" : session.chat.conn.state === "online" ? "" : "offline";
  const right = state || (unread ? `(${unread})` : "");
  const name = ` ${session.name}`.slice(0, width - right.length - 2);
  if (height < 1) return null;
  return (
    <Box flexDirection="column" height={height}>
      {titles ? (
        <Dim bold>{line(" Conversations")}</Dim>
      ) : (
        <Text wrap="truncate">
          <Text bold color={serverColor(theme, hub, session)} underline={here}>
            {name}
          </Text>
          {" ".repeat(Math.max(1, width - displayWidth(name) - right.length - 1))}
          {state ? <Dim>{right}</Dim> : <Text color={theme.unread}>{right}</Text>}
        </Text>
      )}
      {model
        ? around(convs, convs.findIndex((c) => c.id === model.current), convRows).map((c) => <Row key={c.id} c={c} model={model} first={first} width={width} active={c.id === open} />)
        : null}
      {middle ? choosing ? <Text color={theme.accent} bold>{line(choosing.tab ? " Enter: write them" : " ↑↓ Enter, Esc")}</Text> : <Dim bold>{line(` People, ${online} online`)}</Dim> : null}
      {model
        ? around(persons, persons.findIndex((p) => (chosen !== null ? p.name === chosen : p.dm?.id === model.current)), peopleRows).map((p) => (
            <Row key={`@${p.name}`} c={p.dm} person={p} model={model} first={first} width={width} active={chosen !== null ? p.name === chosen : !!p.dm && p.dm.id === open} />
          ))
        : null}
    </Box>
  );
}

function Row({ c, person, model, first, width, active }: { c?: Conversation; person?: Person; model: ChatModel; first: number; width: number; active: boolean }) {
  const theme = useTheme();
  const icon = person ? DOTS[person.presence] : c?.parentId ? (c.connector?.pinned ? "★" : "↳") : c?.type === "channel" ? "#" : "◆";
  const iconColor = person ? { online: theme.ok, away: theme.warn, offline: theme.dim ?? "gray" }[person.presence] : c?.type === "channel" ? theme.channel : theme.group;
  const name = person ? `@${person.name}` : (c?.name ?? "?");
  const mention = !!c && model.mentioned.has(c.id);
  const unread = c?.unread ?? 0;
  const muted = c?.notify === "mute";
  const badge = unread ? (mention ? `@${unread}` : String(unread)) : muted ? "∅" : "";
  const index = c ? first + model.convs.indexOf(c) : 9;
  const num = index < 9 ? String(index + 1) : " ";
  const indent = c?.parentId ? " " : "";
  // " 1 # general        (3)"
  const room = width - 5 - (badge ? displayWidth(badge) + 3 : 0) - indent.length;
  const shownName = displayWidth(name) > room ? name.slice(0, Math.max(1, room - 1)) + "…" : name;
  const pad = Math.max(0, width - 5 - indent.length - displayWidth(shownName) - (badge ? displayWidth(badge) + 2 : 0));
  const dim = (muted || person?.presence === "offline") && !active && !unread;
  return (
    <Text color={dim && theme.dim ? theme.dim : theme.text} inverse={active} bold={active || unread > 0} dimColor={dim && !theme.dim} wrap="truncate">
      {active ? num : <Dim>{num}</Dim>} {indent}
      <Text color={active ? undefined : iconColor}>{icon}</Text> {shownName}
      {" ".repeat(pad)}
      {badge ? (
        <Text color={active ? undefined : mention ? theme.mention : muted ? (theme.dim ?? "gray") : theme.unread}>{unread ? `(${badge})` : ` ${badge}`}</Text>
      ) : null}{" "}
    </Text>
  );
}
