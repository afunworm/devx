// /servers sync: the list of servers, kept on one of them, so that a new computer gets it at its first sign-in there.
// Only addresses and names, never logins. Nothing from that server changes this device by itself: servers are offered, with
// their address, and names of the ones already here stay. So it can't swap one server for another unnoticed.
import type { SavedServer } from "@devx/protocol";
import type { ClientConfig } from "./config.js";
import { hostOf, knownServers } from "./servers.js";

export interface SyncState {
  /** Where the list is. */
  serverUrl: string;
  /** What was on both sides the last time: tells what was added or removed here from what was elsewhere. */
  known: SavedServer[];
  /** Different here on purpose: offered and not taken, or removed on another computer but still in use here. */
  apart: string[];
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,15}$/u;

/** What a server sent, without what can't be right. */
export function cleanList(list: unknown): SavedServer[] {
  const out = new Map<string, SavedServer>();
  for (const x of Array.isArray(list) ? (list.slice(0, 50) as Partial<SavedServer>[]) : []) {
    const url = typeof x?.serverUrl === "string" && URL.canParse(x.serverUrl) ? new URL(x.serverUrl) : null;
    if (url && /^https?:$/.test(url.protocol)) out.set(url.origin, { serverUrl: url.origin, ...(typeof x.name === "string" && NAME.test(x.name) ? { name: x.name } : {}) });
  }
  return [...out.values()];
}

/** This device's servers, except the one that keeps the list. */
export function localList(cfg: ClientConfig, home: string): SavedServer[] {
  return knownServers(cfg)
    .map((s) => new URL(s.serverUrl).origin)
    .filter((url) => url !== home)
    .map((serverUrl) => ({ serverUrl, ...(cfg.names?.[serverUrl] ? { name: cfg.names[serverUrl] } : {}) }));
}

/** Brings both sides together. `list` goes to the server if `push`; `offer` is new from other computers. */
export function merge(local: SavedServer[], remote: SavedServer[], state: SyncState): { list: SavedServer[]; push: boolean; offer: SavedServer[]; state: SyncState } {
  const at = (list: SavedServer[], url: string) => list.find((s) => s.serverUrl === url);
  const apart = new Set(state.apart);
  let list = remote.filter((s) => s.serverUrl !== state.serverUrl);
  let push = false;
  for (const l of local) {
    const there = at(list, l.serverUrl);
    const before = at(state.known, l.serverUrl);
    if (there) {
      apart.delete(l.serverUrl);
      if (before && before.name !== l.name) {
        list = list.map((s) => (s === there ? l : s)); // renamed here
        push = true;
      }
    } else if (before) apart.add(l.serverUrl); // removed on another computer
    else if (!apart.has(l.serverUrl)) {
      list.push(l);
      push = true;
    }
  }
  for (const k of state.known)
    if (!at(local, k.serverUrl)) {
      apart.delete(k.serverUrl);
      if (!at(list, k.serverUrl)) continue;
      list = list.filter((s) => s.serverUrl !== k.serverUrl); // removed here
      push = true;
    }
  const offer = list.filter((s) => !at(local, s.serverUrl) && !apart.has(s.serverUrl));
  for (const s of offer) apart.add(s.serverUrl); // once is enough; /servers sync shows them again
  const known = local.filter((l) => at(list, l.serverUrl));
  return { list, push, offer, state: { serverUrl: state.serverUrl, known, apart: [...apart].filter((u) => at(list, u) || at(local, u)) } };
}

/** "home (https://chat.example.com)": the address always shows. */
export const described = (s: SavedServer): string => (s.name && s.name !== hostOf(s.serverUrl) ? `${s.name} (${s.serverUrl})` : s.serverUrl);
