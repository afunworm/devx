// Where you can go: conversations, people (opens a dm) and channels (joins them). For Ctrl+K and the web app's search.
import { fuzzyScore } from "./format.js";
import type { ChatModel } from "./model.js";

export interface Choice {
  key: string;
  label: string;
  hint: string;
  go(): void;
}

export type ChoiceChannel = { name: string; joined: boolean; members: number };

export function choices(model: ChatModel, channels: ChoiceChannel[], query: string): Choice[] {
  const out: Choice[] = model.convs.map((c) => ({
    key: `c${c.id}`,
    label: c.parentId ? `${model.label(c)}  ${model.label(model.parent(c) ?? c)}` : model.label(c),
    hint: c.unread ? `${c.unread} unread` : c.type === "dm" ? (model.users.get(model.peer(c)!) ?? "") : `${c.members.length} members`,
    go: () => model.open(c.id),
  }));
  const dmWith = new Set(model.convs.filter((c) => c.type === "dm").map((c) => model.peer(c)));
  for (const [u, p] of model.users)
    if (!dmWith.has(u) && u !== model.me) out.push({ key: `u${u}`, label: `@${u}`, hint: `${p} · start a dm`, go: () => void model.submit(`/dm @${u}`) });
  for (const ch of channels)
    if (!ch.joined) out.push({ key: `j${ch.name}`, label: `#${ch.name}`, hint: `${ch.members} members · join`, go: () => void model.submit(`/join #${ch.name}`) });
  return rank(out, query);
}

/** The best matches first. `where`: the server of each, which can be typed too. */
export function rank<T extends Choice>(list: T[], query: string, where?: (c: T) => string): T[] {
  if (!query) return list;
  return list
    .map((c) => ({ c, s: Math.max(fuzzyScore(query, c.label), where ? fuzzyScore(query, `${where(c)} ${c.label}`) : -1) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.c);
}
