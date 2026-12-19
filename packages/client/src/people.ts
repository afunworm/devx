// Everyone you can write privately, for the lower half of the sidebar (and the web app's list).
import type { Conversation } from "@devx/protocol";
import type { ChatModel } from "./model.js";

export interface Person {
  name: string;
  /** Your dm with them, once there is one. */
  dm?: Conversation;
  presence: "online" | "away" | "offline";
  bot: boolean;
}

/** People you already write with first (they keep their place), then everyone else, online ones first. */
export function people(model: ChatModel): Person[] {
  const person = (name: string, dm?: Conversation): Person => ({ name, dm, presence: model.users.get(name) ?? "offline", bot: model.bots.has(name) });
  const known = model.convs.filter((c) => c.type === "dm").map((c) => person(model.peer(c)!, c));
  const have = new Set(known.map((p) => p.name));
  const rank = { online: 0, away: 1, offline: 2 };
  const others = [...model.users.keys()]
    .filter((u) => u !== model.me && !have.has(u))
    .map((u) => person(u))
    .sort((a, b) => rank[a.presence] - rank[b.presence] || a.name.localeCompare(b.name));
  return [...known, ...others];
}

/** Opens the dm with someone, or starts it. */
export function write(model: ChatModel, p: Person): void {
  if (p.dm) model.open(p.dm.id);
  else void model.submit(`/dm @${p.name}`);
}

/** How many rows of the sidebar go to conversations and to people: both get what they need if it fits, else people at most half. */
export function split(rows: number, conversations: number, persons: number): [number, number] {
  const below = Math.min(persons, Math.max(Math.floor(rows / 2), rows - conversations));
  return [rows - below, below];
}

/** Divides rows among lists: each gets what it needs if it can, and what's left over goes to those that need more. Nobody gets nothing, as long as there are rows. */
export function shares(rows: number, needs: number[]): number[] {
  const got = needs.map(() => 0);
  let left = rows;
  for (let hungry = needs.map((_, i) => i); left > 0 && hungry.length; ) {
    const each = Math.max(1, Math.floor(left / hungry.length));
    for (const i of hungry) {
      const more = Math.min(each, needs[i]! - got[i]!, left);
      got[i]! += more;
      left -= more;
    }
    hungry = hungry.filter((i) => got[i]! < needs[i]!);
  }
  return got;
}
