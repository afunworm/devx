// The convention for commands that manage things: "/things" lists them, "/things action name" does something with one.
// Commands about the open conversation or a message stay one word (/invite, /leave, /edit…): they're used all the time.
// The older forms (/create, /new, /thread, /user, /bot…) keep working, but nothing shows them anymore.
import type { PluginThing } from "@devx/protocol";

export interface Action {
  name: string;
  /** An example of what it takes, for the usage text. None: it takes nothing. */
  example?: string;
  /** It also does something without it. */
  optional?: boolean;
  hint: string;
  admin?: boolean;
  /** Works, but isn't shown: there's a better way now. */
  hidden?: boolean;
  /** What to suggest after it. */
  from?: "channels" | "allchannels" | "joined" | "groups" | "threads" | "users" | "bots" | "people" | "servers" | "settings" | "plugins" | "serversettings" | "connectors" | "connectorchannels" | "themes";
  /** The command (and its first word) that carries it out in ChatModel. */
  runs: [string, string?];
}

interface Thing {
  about: string;
  /** All of it is for admins. */
  admin?: boolean;
  runs: [string, string?];
  actions: Action[];
}

export const THINGS: Record<string, Thing> = {
  channels: {
    about: "list them",
    runs: ["channels"],
    actions: [
      { name: "info", example: "#name", optional: true, hint: "all about it, or the open one", from: "allchannels", runs: ["thinginfo", "channel"] },
      { name: "create", example: "#name", hint: "new public channel", runs: ["join"] },
      { name: "join", example: "#name", hint: "join it", from: "channels", runs: ["join"] },
      { name: "clear", example: "#name", hint: "delete everything in it; asks first", admin: true, from: "allchannels", runs: ["clearchannel"] },
      { name: "configure", example: "#name", optional: true, hint: "its settings, on a page", from: "joined", runs: ["configure", "channel"] },
      { name: "set", example: "bots all", optional: true, hint: "", hidden: true, from: "settings", runs: ["set"] },
    ],
  },
  groups: {
    about: "your private groups",
    runs: ["groups"],
    actions: [
      { name: "info", example: "name", optional: true, hint: "all about it, or the open one", from: "groups", runs: ["thinginfo", "group"] },
      { name: "create", example: "name @user", hint: "new private group", from: "people", runs: ["new"] },
      { name: "configure", example: "name", optional: true, hint: "its settings, on a page", from: "groups", runs: ["configure", "group"] },
      { name: "set", example: "bots all", optional: true, hint: "", hidden: true, from: "settings", runs: ["set"] },
    ],
  },
  threads: {
    about: "of this channel or group",
    runs: ["threads"],
    actions: [
      { name: "info", example: "name", optional: true, hint: "all about it, or the open one", from: "threads", runs: ["thinginfo", "thread"] },
      { name: "create", example: "name", hint: "start one here", runs: ["thread"] },
      { name: "open", example: "name", hint: "also an archived one", from: "threads", runs: ["openthread"] },
      { name: "archive", hint: "done with the open one", runs: ["archive"] },
      { name: "configure", hint: "the open one's name and more", runs: ["configure", "thread"] },
    ],
  },
  users: {
    about: "everyone, and who's online",
    runs: ["users"],
    actions: [
      { name: "info", example: "mary", optional: true, hint: "all about them, or you", from: "users", runs: ["thinginfo", "user"] },
      { name: "create", example: "mary", hint: "new account and invite code", admin: true, runs: ["user", "add"] },
      { name: "configure", example: "mary", optional: true, hint: "who's an admin", admin: true, from: "users", runs: ["configure", "users"] },
      { name: "reset", example: "mary", hint: "lost laptop: cut off all access", admin: true, from: "users", runs: ["user", "reset"] },
      { name: "signout", example: "mary", hint: "sign out their devices", admin: true, from: "users", runs: ["user", "signout"] },
      { name: "promote", example: "mary", hint: "make them an admin", admin: true, from: "users", runs: ["user", "promote"] },
      { name: "demote", example: "mary", hint: "no longer an admin", admin: true, from: "users", runs: ["user", "demote"] },
      { name: "delete", example: "mary", hint: "delete the account", admin: true, from: "users", runs: ["user", "delete"] },
    ],
  },
  bots: {
    about: "every bot",
    runs: ["bot", "list"],
    actions: [
      { name: "info", example: "helper", optional: true, hint: "what it reads, and more", from: "bots", runs: ["thinginfo", "bot"] },
      { name: "remove", example: "helper", hint: "take it out of here", from: "bots", runs: ["bot", "remove"] },
      { name: "create", example: "helper", hint: "new bot; shows its token", admin: true, runs: ["bot", "add"] },
      { name: "configure", example: "helper", optional: true, hint: "what they read, and where", admin: true, from: "bots", runs: ["configure", "bots"] },
      { name: "all", example: "helper", hint: "reads everything, no @ needed", admin: true, hidden: true, from: "bots", runs: ["bot", "all"] },
      { name: "mentions", example: "helper", hint: "only messages with @helper", admin: true, hidden: true, from: "bots", runs: ["bot", "mentions"] },
      { name: "renew-token", example: "helper", hint: "new token; old one stops", admin: true, from: "bots", runs: ["bot", "token"] },
      { name: "token", example: "helper", hint: "", admin: true, hidden: true, from: "bots", runs: ["bot", "token"] }, // until 1.17
      { name: "delete", example: "helper", hint: "delete it", admin: true, from: "bots", runs: ["bot", "delete"] },
    ],
  },
  plugins: {
    about: "and whether each one answers",
    admin: true,
    runs: ["plugin", "list"],
    actions: [
      { name: "info", example: "dice", optional: true, hint: "all about it", admin: true, from: "plugins", runs: ["thinginfo", "plugin"] },
      { name: "connect", example: "dice http://dice:8080", hint: "a running app; shows its secret", admin: true, runs: ["plugin", "add"] },
      { name: "install", example: "https://github.com/someone/weather", hint: "from GitHub; asks first", admin: true, runs: ["plugin", "install"] },
      { name: "refresh", example: "dice", hint: "ask it for its commands again", admin: true, from: "plugins", runs: ["plugin", "check"] },
      { name: "rename", example: "dice games", hint: "another name for it", admin: true, from: "plugins", runs: ["plugin", "rename"] },
      { name: "access", example: "/dice @mary", optional: true, hint: "who can use what: @names, admins, everyone", admin: true, from: "plugins", runs: ["plugin", "access"] },
      { name: "allow-links", example: "portal rustdesk", hint: "other links it may send than http(s); or: none", admin: true, from: "plugins", runs: ["plugin", "links"] },
      { name: "setup", example: "weather", hint: "how to, and its settings", admin: true, from: "plugins", runs: ["plugin", "setup"] },
      { name: "configure", example: "weather", optional: true, hint: "settings, access, address, links", admin: true, from: "plugins", runs: ["plugin", "set"] },
      { name: "set", example: "weather API_KEY", optional: true, hint: "", admin: true, hidden: true, from: "plugins", runs: ["plugin", "set"] },
      { name: "unset", example: "weather API_KEY", hint: "", admin: true, hidden: true, from: "plugins", runs: ["plugin", "unset"] },
      { name: "update", example: "weather", hint: "from GitHub; shows changes, asks first", admin: true, from: "plugins", runs: ["plugin", "update"] },
      { name: "rollback", example: "weather", hint: "back to the version before", admin: true, from: "plugins", runs: ["plugin", "rollback"] },
      { name: "github-token", example: "weather", hint: "for a private repository; hidden input", admin: true, from: "plugins", runs: ["plugin", "token"] },
      // What these were called until 1.16, and the last one until 1.17
      { name: "create", example: "dice http://dice:8080", hint: "", admin: true, hidden: true, runs: ["plugin", "add"] },
      { name: "check", example: "dice", hint: "", admin: true, hidden: true, from: "plugins", runs: ["plugin", "check"] },
      { name: "secret", example: "dice", hint: "", admin: true, hidden: true, from: "plugins", runs: ["plugin", "secret"] },
      { name: "links", example: "portal rustdesk", hint: "", admin: true, hidden: true, from: "plugins", runs: ["plugin", "links"] }, // in 2.1.0
      { name: "address", example: "dice http://…", hint: "it moved", admin: true, from: "plugins", runs: ["plugin", "address"] },
      { name: "off", example: "dice", hint: "its commands stop; it keeps their names", admin: true, from: "plugins", runs: ["plugin", "off"] },
      { name: "on", example: "dice", hint: "back on", admin: true, from: "plugins", runs: ["plugin", "on"] },
      { name: "renew-secret", example: "dice", hint: "new secret; the old one stops", admin: true, from: "plugins", runs: ["plugin", "secret"] },
      { name: "delete", example: "dice", hint: "delete it", admin: true, from: "plugins", runs: ["plugin", "delete"] },
    ],
  },
  connectors: {
    about: "email and other chats, in channels",
    admin: true,
    runs: ["connector", "list"],
    actions: [
      { name: "info", example: "email", optional: true, hint: "all about it", admin: true, from: "connectors", runs: ["thinginfo", "connector"] },
      { name: "create", example: "helpdesk", hint: "for your own program; shows its token", admin: true, runs: ["connector", "create"] },
      { name: "attach", example: "email #support", hint: "give it a channel", admin: true, from: "connectors", runs: ["connector", "attach"] },
      { name: "setup", example: "#support", optional: true, hint: "how to, step by step", admin: true, from: "connectorchannels", runs: ["connector", "setup"] },
      { name: "configure", example: "#support", optional: true, hint: "its settings for that channel", admin: true, from: "connectorchannels", runs: ["connector", "set"] },
      { name: "set", example: "#support provider gmail", optional: true, hint: "", admin: true, hidden: true, from: "connectorchannels", runs: ["connector", "set"] },
      { name: "unset", example: "#support signature", hint: "", admin: true, hidden: true, from: "connectorchannels", runs: ["connector", "unset"] },
      { name: "plain", example: "#support on", optional: true, hint: "", admin: true, hidden: true, from: "connectorchannels", runs: ["connector", "plain"] }, // in 2.14: /channels set replies
      { name: "detach", example: "#support", optional: true, hint: "take it out; threads stay", admin: true, from: "connectorchannels", runs: ["connector", "detach"] },
      { name: "renew-token", example: "helpdesk", hint: "new token; old one stops", admin: true, from: "connectors", runs: ["connector", "renew-token"] },
      { name: "delete", example: "helpdesk", hint: "delete it", admin: true, from: "connectors", runs: ["connector", "delete"] },
    ],
  },
  themes: {
    about: "list color themes",
    runs: ["theme"],
    actions: [
      { name: "create", example: "sunset amber", hint: "your own, from that one", runs: ["themes", "create"] },
      { name: "configure", example: "sunset", optional: true, hint: "change its colors", from: "themes", runs: ["themes", "set"] },
      { name: "set", example: "sunset title=#ff8800", optional: true, hint: "", hidden: true, from: "themes", runs: ["themes", "set"] },
      { name: "colors", example: "sunset", optional: true, hint: "show its colors", from: "themes", runs: ["themes", "colors"] },
      { name: "delete", example: "sunset", hint: "delete it", from: "themes", runs: ["themes", "delete"] },
    ],
  },
  settings: {
    about: "yours, and what you manage",
    runs: ["setting", "list"],
    actions: [
      { name: "server", hint: "this server's: uploads, GIFs, SSO…", admin: true, runs: ["setting", "server"] },
      { name: "set", example: "upload-limit 100", hint: "", admin: true, hidden: true, from: "serversettings", runs: ["setting", "set"] },
      { name: "unset", example: "upload-limit", hint: "", admin: true, hidden: true, from: "serversettings", runs: ["setting", "unset"] },
    ],
  },
  keys: {
    about: "F1 to F12: what yours do",
    runs: ["key", "list"],
    actions: [{ name: "configure", example: "F9", optional: true, hint: "a command on each key", runs: ["key", "configure"] }],
  },
  // Only in the terminal client: the web app and SSH belong to one server.
  servers: {
    about: "your servers",
    runs: ["servers"],
    actions: [
      { name: "info", example: "host", optional: true, hint: "all about it, or this one", from: "servers", runs: ["thinginfo", "server"] },
      { name: "add", example: "address", optional: true, hint: "sign in to another one", runs: ["server", "add"] },
      { name: "open", example: "host", hint: "go to it", from: "servers", runs: ["server", "open"] },
      { name: "next", hint: "go to the next one", runs: ["server", "next"] },
      { name: "all", hint: "all in the sidebar, or one", runs: ["server", "all"] },
      { name: "configure", hint: "what you call each one", runs: ["server", "configure"] },
      { name: "rename", example: "host work", hint: "what you call it", from: "servers", runs: ["server", "rename"] },
      { name: "login", example: "host", optional: true, hint: "sign in there again", from: "servers", runs: ["server", "login"] },
      { name: "sync", example: "host", optional: true, hint: "keep the list there", from: "servers", runs: ["server", "sync"] },
      { name: "remove", example: "host", hint: "sign out there, forget it", from: "servers", runs: ["server", "remove"] },
    ],
  },
};

/**
 * Every word the chat itself understands after a slash, older forms and the web app's included. Plugins can't have these.
 * A test compares it with ChatModel's commands.
 */
export const BUILT_IN: ReadonlySet<string> = new Set([
  ...Object.keys(THINGS),
  ...Object.keys(THINGS).map((t) => t.slice(0, -1)),
  ...("q quit exit help ssh export changelog clear dm msg theme themes create join j open next previous prev openthread clearchannel thinginfo configure archive new invite add edit delete del set leave part rename topic key mute unmute notify " +
    "who members people online gif giphy upload up paste view img search find s logout post more team yes").split(" "),
]);

/** A plugin's command, with what it takes. */
export type PluginCommand = Pick<PluginThing, "about" | "list" | "actions" | "default">;

/** A plugin's command as typed, one or several: "device" finds "devices". */
export const pluginName = (typed: string, plugins: ReadonlyMap<string, unknown> | undefined): string | undefined => [typed, `${typed}s`].find((n) => plugins?.has(n));

/** What "/dice …" asks of its plugin, or what to answer instead: the same rules as for our own. */
export function resolvePlugin(thing: string, t: PluginCommand, rest: string): { action: string | null; text: string } | { answer: string; error: boolean; unknown?: boolean } {
  const typed = /^\S*/.exec(rest)![0];
  const first = typed.toLowerCase();
  const text = rest.slice(typed.length).trim();
  const help = pluginUsage(thing, t);
  if (first === "help") return { answer: help, error: false };
  if (!first || first === "list") return t.list ? { action: null, text: "" } : { answer: help, error: false };
  const action = t.actions.find((a) => a.name === first) ?? (first === "add" ? t.actions.find((a) => a.name === "create") : undefined);
  if (!action && t.default) return { action: t.default, text: rest };
  if (!action) return { answer: `/${thing} can't “${typed}”. It can:\n${help}`, error: true, unknown: true };
  if (action.example && !text && !action.optional) return { answer: `Usage: /${thing} ${action.name} ${action.example}`, error: true };
  if (!action.example && text) return { answer: `Nothing goes after /${thing} ${action.name}`, error: true };
  return { action: action.name, text };
}

const table = (rows: [string, string][]): string => {
  const width = Math.max(...rows.map(([c]) => c.length));
  return rows.map(([c, hint]) => `  ${c.padEnd(width)}  ${hint}`).join("\n");
};
const pluginUsage = (thing: string, t: PluginCommand): string =>
  table([...(t.list || !t.actions.length ? [[`/${thing}`, t.about] as [string, string]] : []), ...t.actions.map((a): [string, string] => [`/${thing} ${a.name === t.default ? `[${a.name}]` : a.name}${a.example ? ` ${a.example}` : ""}`, a.hint])]);

export const isThing = (cmd: string): boolean => Object.hasOwn(THINGS, cmd);
export const actionsOf = (thing: string, admin: boolean): Action[] => THINGS[thing]!.actions.filter((a) => !a.hidden && (admin || !a.admin));

/** Also those that aren't shown: once typed, what comes after them is still suggested. */
export const everyActionOf = (thing: string, admin: boolean): Action[] => THINGS[thing]!.actions.filter((a) => admin || !a.admin);

export function usage(thing: string, admin: boolean): string {
  const rows: [string, string][] = [[`/${thing}`, THINGS[thing]!.about], ...actionsOf(thing, admin).map((a): [string, string] => [`/${thing} ${a.name}${a.example ? ` ${a.example}` : ""}`, a.hint])];
  return [table(rows), ...(thing === "bots" ? ["They answer in a dm, or when you write @name.", "Bring one in with /invite @helper", "What they read: /bots configure"] : thing === "channels" || thing === "groups" ? [`With a connector, send what's typed: /${thing} configure, replies: direct`] : [])].join("\n");
}

export interface Line {
  cmd: string;
  args: string[];
  /** Everything after the command, as typed. */
  rest: string;
}

/** Turns "/channels create #it" into the command that does it. A string is what to answer instead. */
export function resolve(line: Line, admin: boolean): Line | { answer: string; error: boolean } {
  let { cmd } = line;
  const first = line.args[0]?.toLowerCase() ?? "";
  const tail = line.rest.slice(first.length).trim();
  // One thing or several, people type both. "/thread name", "/group name", "/user" and "/bot" meant something before.
  const plural = `${cmd}s`;
  if (isThing(plural) && (cmd === "channel" || cmd === "server" || cmd === "plugin" || cmd === "setting" || cmd === "key" || cmd === "connector" || (first === "create" && tail) || (first === "info" && (cmd === "user" || cmd === "bot" || ((cmd === "group" || cmd === "thread") && !tail))) || (cmd === "group" && first === "set" && /^((bots|replies)\b|$)/i.test(tail)) || (cmd === "thread" && ((first === "open" && tail) || (first === "archive" && /^(next)?$/i.test(tail)))) || (cmd === "theme" && THINGS.themes!.actions.some((a) => a.name === first)))) cmd = plural;
  if (!isThing(cmd)) return line;

  const to = ([c, word]: [string, string?], rest: string): Line => {
    const all = [word, rest].filter(Boolean).join(" ");
    return { cmd: c, args: all ? all.split(/\s+/) : [], rest: all };
  };
  if (THINGS[cmd]!.admin && !admin) return { answer: `Only admins can use /${cmd}`, error: true };
  if (!first || first === "list") return to(THINGS[cmd]!.runs, "");
  if (first === "help") return { answer: usage(cmd, admin), error: false };
  if (first === "yes" && cmd === "servers") return to(["server", "yes"], "");
  if (first === "yes" && (cmd === "users" || cmd === "bots" || cmd === "plugins" || cmd === "settings" || cmd === "connectors")) return to([cmd.slice(0, -1), "yes"], "");
  if (first === "yes" && (cmd === "channels" || cmd === "groups")) return to(["set", "yes"], "");
  // "configure" opens the settings everywhere, whatever the command for it is called
  if (first === "configure" && cmd === "settings") return to(THINGS[cmd]!.runs, "");
  const also = first === "configure" ? "set" : first === "set" && cmd === "keys" ? "configure" : first;
  const action = THINGS[cmd]!.actions.find((a) => a.name === first) ?? THINGS[cmd]!.actions.find((a) => a.name === also) ?? (first === "add" ? THINGS[cmd]!.actions.find((a) => a.name === "create") : undefined);
  if (!action && cmd === "themes") return { ...line, cmd: "theme" }; // "/themes amber" switches too
  if (!action) return { answer: `/${cmd} can't “${first}”. It can:\n${usage(cmd, admin)}`, error: true };
  if (action.admin && !admin) return { answer: `Only admins can do that. You can use:\n${usage(cmd, admin)}`, error: true };
  if (action.example && !tail && !action.optional) return { answer: `Usage: /${cmd} ${action.name} ${action.example}`, error: true };
  if (!action.example && tail && !(action.name === "archive" && tail.toLowerCase() === "next")) return { answer: `/${cmd} ${action.name} is about the one that's open. Open it first: /${cmd} open ${tail}`, error: true };
  return to(action.runs, tail);
}
