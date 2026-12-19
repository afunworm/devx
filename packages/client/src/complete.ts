// What to suggest above the input: commands, then their @users, #channels and options; @mentions in messages.
import { serverSettings, type ConnectorInfo } from "@devx/protocol";
import { actionsOf, everyActionOf, isThing, pluginName } from "./commands.js";
import type { PluginCommand } from "./commands.js";
import { COLORS, THEMES } from "./themes.js";

export interface Suggestion {
  /** What it puts in the input, instead of the word being typed. */
  insert: string;
  label: string;
  hint: string;
}

export interface CompletionContext {
  /** Usage ("/dm @user") and what it does. */
  commands: [string, string][];
  me: string;
  isAdmin?: boolean;
  users: { username: string; presence: string; bot?: boolean }[];
  /** Of the open conversation. */
  members: string[];
  /** Who can be @mentioned: in a thread, everyone in its channel. Default: the members. */
  mentionable?: string[];
  /** Plugins' commands. */
  plugins?: ReadonlyMap<string, PluginCommand>;
  /** The plugins themselves, for /plugins. */
  pluginList?: { name: string; hint: string; commands: string[]; settings: string[] | null }[];
  /** Themes made on this server, and whether I may change them. */
  themes?: { name: string; hint: string; mine: boolean }[];
  /** For /connectors. */
  connectors?: ConnectorInfo[];
  /** What sends a reply in the open channel, if replies could also be direct there. */
  replyCommand?: string;
  /** Commands of the connector here that take a @name. */
  takeNames?: string[];
  /** Threads of the open channel or group. */
  threads?: { name: string; hint: string }[];
  /** The other servers this device knows. */
  servers?: { name: string; hint: string }[];
  /** Channels that can be joined. */
  channels: { name: string; hint: string }[];
  /** Those I'm in. */
  joined?: { name: string; hint: string }[];
  /** My private groups. */
  groups?: string[];
}

/** Which list each command's first argument (or every one) comes from. */
const ARGS: Record<string, "users" | "members" | "outsiders" | "channels" | string[]> = {
  dm: "users",
  msg: "users",
  new: "users",
  group: "users",
  invite: "outsiders",
  add: "outsiders",
  delete: "members",
  del: "members",
  join: "channels",
  j: "channels",
  notify: ["all", "mentions", "mute"],
};
const BOT_MODES: [string, string][] = [
  ["all", "every message, no @ needed"],
  ["mentions", "only messages with @name"],
  ["auto", "all while you're alone with them"],
];
const SEVERAL = new Set(["new", "group", "invite", "add"]);
/** Suggestions for the last word of `text` (the cursor is at its end). */
export function complete(text: string, ctx: CompletionContext): { word: string; items: Suggestion[] } {
  const word = /\S*$/.exec(text)![0];
  const none = { word, items: [] };
  const found = (items: Suggestion[]) => {
    // Nothing left to complete: the list would only be in the way.
    if (items.length === 1 && items[0]!.insert.trim() === word) {
      // "/channels" is complete: on to what can come after it.
      if (!text.startsWith("/") || word.startsWith("@") || !items[0]!.insert.endsWith(" ")) return none;
      return { word, items: complete(`${text} `, ctx).items.map((i) => ({ ...i, insert: `${word} ${i.insert}` })) };
    }
    return { word, items };
  };
  const people = (names: string[], prefix: string) => {
    const presence = new Map(ctx.users.map((u) => [u.username, u.presence]));
    const bots = new Set(ctx.users.filter((u) => u.bot).map((u) => u.username));
    const rank = (n: string) => ({ online: 0, away: 1 })[presence.get(n) ?? ""] ?? 2;
    return names
      .filter((n) => n !== ctx.me && n.startsWith(prefix.toLowerCase()))
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
      .map((n) => ({ insert: `@${n} `, label: `@${n}`, hint: `${bots.has(n) ? "bot, " : ""}${presence.get(n) ?? "offline"}` }));
  };

  if (!text.startsWith("/") || text.startsWith("//")) return word.startsWith("@") ? found(people(ctx.mentionable ?? ctx.members, word.slice(1))) : none;

  const args = text.slice(1).split(/\s+/);
  const cmd = args[0]!.toLowerCase();
  if (args.length === 1) {
    const seen = new Set<string>();
    const items: Suggestion[] = [];
    for (const [usage, hint] of ctx.commands) {
      const name = usage.split(" ")[0]!;
      if (seen.has(name) || !name.startsWith(text.toLowerCase())) continue;
      seen.add(name);
      items.push({ insert: usage.includes(" ") || name === "/theme" || name.slice(1) in ARGS || isThing(name.slice(1)) || ctx.plugins?.get(name.slice(1))?.actions.length ? `${name} ` : name, label: usage, hint });
    }
    return found(items);
  }

  const options = (list: [string, string][]) => found(list.filter(([o]) => o.startsWith(word.toLowerCase())).map(([o, hint]) => ({ insert: o, label: o.trim(), hint })));
  if (ctx.takeNames?.includes(cmd)) {
    if (args.length > 2) return none;
    const at = word.replace(/^@/, "").toLowerCase();
    return found([...people(ctx.mentionable ?? ctx.members, at), ...(ctx.me.startsWith(at) ? [{ insert: `@${ctx.me} `, label: `@${ctx.me}`, hint: "you" }] : [])]);
  }
  if (cmd === "open") return args.length === 2 && word ? complete(`/thread ${word}`, ctx) : none;
  const themes = (end: string, all: boolean) =>
    options([...(all ? Object.entries(THEMES).map(([n, t]): [string, string] => [n, t.about]) : []), ...(ctx.themes ?? []).filter((t) => all || t.mine).map((t): [string, string] => [t.name, t.hint])].map(([n, hint]) => [`${n}${end}`, hint]));
  const colors = () => options(["about", ...COLORS, "users"].map((c) => [`${c}=`, c === "users" ? "for names, with commas between" : ""]));
  if (cmd === "theme") return args.length === 2 ? themes("", true) : complete(text.replace(/^\/theme/i, "/themes"), ctx);
  if (cmd === "thread")
    return args.length === 2 ? found((ctx.threads ?? []).filter((t) => t.name.toLowerCase().startsWith(word.toLowerCase())).map((t) => ({ insert: t.name, label: t.name, hint: t.hint }))) : none;
  const plugin = isThing(cmd) ? undefined : ctx.plugins?.get(pluginName(cmd, ctx.plugins) ?? "");
  if (plugin) return args.length === 2 ? found(plugin.actions.filter((a) => a.name.startsWith(word.toLowerCase())).map((a) => ({ insert: a.example ? `${a.name} ` : a.name, label: a.example ? `${a.name} ${a.example}` : a.name, hint: a.hint }))) : none;
  // "/channels create …", and the older "/user …" and "/bot …".
  const thing = isThing(cmd) ? cmd : ["channel", "user", "bot", "server", "plugin", "setting", "connector"].includes(cmd) ? `${cmd}s` : "";
  if (thing) {
    const actions = actionsOf(thing, ctx.isAdmin ?? false);
    if (args.length === 2) return found(actions.filter((a) => a.name.startsWith(word.toLowerCase())).map((a) => ({ insert: a.example ? `${a.name} ` : a.name, label: a.name, hint: a.hint })));
    const from = everyActionOf(thing, ctx.isAdmin ?? false).find((a) => a.name === args[1]!.toLowerCase())?.from;
    // A new group's name comes first, so people only come up after an @.
    if (from === "people") return word.startsWith("@") ? complete(`/new ${args.slice(2).join(" ")}`, ctx) : none;
    if (from === "settings") {
      if (args.length === 3) return options([["bots ", "what bots read in this one"], ...(ctx.replyCommand ? [["replies ", "direct, or with a command"] as [string, string]] : [])]);
      const what = args[2]!.toLowerCase();
      if (args.length > 4 || !ctx.isAdmin) return none;
      if (what === "replies" && ctx.replyCommand) return options([["direct", "what you type goes to them"], ["command", `only /${ctx.replyCommand} sends`]]);
      return what === "bots" ? options(BOT_MODES) : none;
    }
    if (from === "plugins") {
      const all = ctx.pluginList ?? [];
      const what = args[1]!.toLowerCase();
      if (what === "access") {
        if (args.length > 3) {
          const some = word.startsWith("@") ? [] : [["admins", "every admin"], ["everyone", "no limit"]].filter(([o]) => o!.startsWith(word.toLowerCase())).map(([o, hint]) => ({ insert: `${o} `, label: o!, hint: hint! }));
          const taken = new Set(args.slice(3, -1).map((a) => a.replace(/^@/, "").toLowerCase()));
          return found([...some.filter((s) => !taken.has(s.label)), ...people(ctx.users.filter((u) => !u.bot && !taken.has(u.username)).map((u) => u.username), word.replace(/^@/, "")), ...(ctx.me.startsWith(word.replace(/^@/, "").toLowerCase()) && !taken.has(ctx.me) ? [{ insert: `@${ctx.me} `, label: `@${ctx.me}`, hint: "you" }] : [])]);
        }
        return found(all.flatMap((p) => [...p.commands.map((c) => ({ insert: `/${c} `, label: `/${c}`, hint: p.name })), { insert: `${p.name} `, label: p.name, hint: "all its commands" }]).filter((s) => s.label.startsWith(word.toLowerCase())));
      }
      const settings = ["set", "unset"].includes(what);
      if (settings && args.length === 4) return found((all.find((p) => p.name === args[2]!.toLowerCase())?.settings ?? []).filter((s) => s.startsWith(word.toUpperCase())).map((s) => ({ insert: s, label: s, hint: "" })));
      if (settings || ["update", "rollback", "github-token"].includes(what)) return args.length > 3 ? none : found(all.filter((p) => p.settings && p.name.startsWith(word.toLowerCase())).map((p) => ({ insert: settings ? `${p.name} ` : p.name, label: p.name, hint: p.hint })));
    }
    if (from === "themes") {
      const what = args[1]!.toLowerCase();
      if (args.length === 3) return themes(what === "set" ? " " : "", what === "colors");
      return what === "set" && !word.includes("=") ? colors() : none;
    }
    if (thing === "themes" && args[1]!.toLowerCase() === "create" && args.length > 3) return word.includes("=") ? none : args.length === 4 && word ? themes(" ", true) : colors();
    if (from === "connectors" || from === "connectorchannels") {
      const all = ctx.connectors ?? [];
      const what = args[1]!.toLowerCase();
      const low = word.toLowerCase();
      if (from === "connectors" && args.length === 3) return found(all.filter((c) => c.name.startsWith(low)).map((c) => ({ insert: what === "attach" ? `${c.name} ` : c.name, label: c.name, hint: c.about })));
      if (what === "attach" && args.length === 4) {
        const taken = new Set(all.flatMap((c) => c.channels.map((x) => x.label)));
        return complete(`/join ${word}`, { ...ctx, channels: [...(ctx.joined ?? []), ...ctx.channels].filter((c) => !taken.has(`#${c.name}`)) });
      }
      if (from === "connectors") return none;
      const channels = all.flatMap((c) => c.channels.map((x) => ({ ...x, about: c.name }))).filter((x) => x.label?.startsWith("#"));
      const only = ["detach", "setup", "configure"].includes(what); // nothing comes after the channel
      if (args.length === 3) return found(channels.filter((x) => x.label!.startsWith(`#${low.replace(/^#/, "")}`)).map((x) => ({ insert: only ? x.label! : `${x.label} `, label: x.label!, hint: x.about })));
      const picked = channels.find((x) => x.label === args[2]!.toLowerCase());
      const valued = what === "set" && args.length === 5 ? picked?.settings.find((s) => s.name === args[3]!.toLowerCase()) : undefined;
      if (valued?.choices) return options(valued.choices.map((c) => [c, ""]));
      if (args.length > 4 || only || !picked) return none;
      return found(
        picked.settings
          .filter((s) => s.name.startsWith(low) && (what === "set" ? !s.off : s.set))
          .map((s) => ({ insert: what === "set" && !s.secret ? `${s.name} ` : s.name, label: s.name, hint: `${s.set ? "✓ " : s.required ? "missing: " : ""}${s.about}` })),
      );
    }
    if (!from || args.length > 3) return none;
    if (from === "serversettings") return found(serverSettings.filter((s) => s.name.startsWith(word.toLowerCase())).map((s) => ({ insert: args[1]!.toLowerCase() === "set" && !s.secret ? `${s.name} ` : s.name, label: s.name, hint: s.about })));
    if (from === "plugins") return found((ctx.pluginList ?? []).filter((p) => p.name.startsWith(word.toLowerCase())).map((p) => ({ insert: ["address", "rename", "allow-links"].includes(args[1]!.toLowerCase()) ? `${p.name} ` : p.name, label: p.name, hint: p.hint })));
    if (from === "servers") return found((ctx.servers ?? []).filter((s) => s.name.startsWith(word.toLowerCase())).map((s) => ({ insert: args[1]!.toLowerCase() === "rename" ? `${s.name} ` : s.name, label: s.name, hint: s.hint })));
    if (from === "channels") return complete(`/join ${word}`, ctx);
    if (from === "groups") return found((ctx.groups ?? []).filter((g) => g.toLowerCase().startsWith(word.toLowerCase())).map((g) => ({ insert: g, label: g, hint: "" })));
    if (from === "joined") return complete(`/join ${word}`, { ...ctx, channels: ctx.joined ?? [] });
    if (from === "allchannels") return complete(`/join ${word}`, { ...ctx, channels: [...(ctx.joined ?? []), ...ctx.channels] });
    if (from === "threads") return complete(`/thread ${word}`, ctx);
    return found(people(ctx.users.filter((u) => !!u.bot === (from === "bots")).map((u) => u.username), word.replace(/^@/, "")));
  }
  const from = Object.hasOwn(ARGS, cmd) ? ARGS[cmd] : undefined;
  if (!from || (args.length > 2 && !SEVERAL.has(cmd))) return none;
  if (Array.isArray(from)) return options(from.map((o) => [o, ""]));
  if (from === "channels") return found(ctx.channels.filter((c) => c.name.startsWith(word.replace(/^#/, "").toLowerCase())).map((c) => ({ insert: `#${c.name}`, label: `#${c.name}`, hint: c.hint })));
  // /new takes a name first, so people only come up after an @.
  if ((cmd === "new" || cmd === "group") && !word.startsWith("@")) return none;
  const taken = new Set(args.slice(1, -1).map((a) => a.replace(/^@/, "").toLowerCase()));
  const all = ctx.users.map((u) => u.username);
  const names = from === "members" ? ctx.members : from === "outsiders" ? all.filter((u) => !ctx.members.includes(u)) : all;
  return found(people(names.filter((n) => !taken.has(n)), word.replace(/^@/, "")));
}
