// What a conversation shows, oldest first: messages, notes, days and the "new" divider. For the TUI and the web app.
import type { Message } from "@devx/protocol";
import { dayLabel, sameDay } from "./format.js";
import type { ChatModel, Notice } from "./model.js";

export type Item =
  | { kind: "msg"; key: string; m: Message }
  | { kind: "notice"; key: string; n: Notice }
  | { kind: "day"; key: string; label: string }
  | { kind: "marker"; key: string };

/** Everything to show for a conversation, oldest first. */
export function buildItems(model: ChatModel, id: number | null): Item[] {
  if (id === null) return (model.notices.get(-1) ?? []).map((n) => ({ kind: "notice", key: `n${n.id}`, n }));
  const msgs = (model.messages.get(id) ?? []).flatMap((m) => model.shown(m) ?? []);
  const notes = [...(model.notices.get(id) ?? [])];
  const marker = model.markers.get(id);
  const items: Item[] = [];
  let ni = 0;
  const flushNotes = (upTo: number) => {
    while (ni < notes.length && notes[ni]!.afterId <= upTo) {
      const n = notes[ni++]!;
      items.push({ kind: "notice", key: `n${n.id}`, n });
    }
  };
  flushNotes(0);
  let prev: Message | undefined;
  let markerShown = false;
  for (const m of msgs) {
    if (!prev || !sameDay(prev.createdAt, m.createdAt)) items.push({ kind: "day", key: `d${m.id}`, label: dayLabel(m.createdAt) });
    if (marker !== undefined && !markerShown && m.id > marker && m.username !== model.me && m.kind !== "system") {
      items.push({ kind: "marker", key: `mk${m.id}` });
      markerShown = true;
    }
    items.push({ kind: "msg", key: `m${m.id}`, m });
    flushNotes(m.id);
    prev = m;
  }
  flushNotes(Number.MAX_SAFE_INTEGER);
  return items;
}
