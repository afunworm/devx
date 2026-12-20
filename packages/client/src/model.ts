// Chat state and commands, independent of the UI (the Ink app renders it; tests drive it directly).
import { Panel, type PanelSpec } from "./panel.js";
import { chatPanel, connectorPanel, connectorState, keysPanel, notifyPanel, pluginPanel, rootPanel, serverPanel, serversPanel, themePanel, type PanelHost, botsPanel, choosePanel, connectorChoices, pluginChoices, usersPanel, type Device } from "./panels.js";
import { chainOf, leavesTooEarly, pressed } from "./keys.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keyNames, type KeyMap, type KeyName, NO_ADDRESS, typedAddresses } from "@devx/protocol";
import type { DetailKind, DetailRow } from "@devx/protocol";
import {
  schemeOf,
  type BotMode,
  type AdminUser,
  conversationLabel,
  formatBytes,
  MAX_BODY,
  normalizeChannel,
  normalizeUsername,
  notifyLevels,
  type ClientMessage,
  type ConnectorChannel,
  type ConnectorCommand,
  type ConnectorInfo,
  type SavedTheme,
  THEME_NAME,
  type Conversation,
  type FileInfo,
  type GifHit,
  type Message,
  type NotifyLevel,
  type PluginAccess, PluginApproval, PluginInfo,
  type PluginThing,
  type Presence,
  type SearchHit,
  serverSettings,
  type ServerSetting,
  type ServerMessage, repliesText,
  type Line,
  type ThreadInfo,
} from "@devx/protocol";
import type { Api, ApiError } from "./api.js";
import { withoutMarks } from "./markdown.js";
import type { HelpRow } from "./page.js";
import { textRows, type Page } from "./page.js";
import type { ConnState } from "./connection.js";
import { detailText, cutTo, formatTime, mentions, VIEWABLE, shortName } from "./format.js";
import { resolve, pluginName, resolvePlugin, THINGS, usage } from "./commands.js";
import { complete, type Suggestion } from "./complete.js";
import { parseGiphy } from "./giphy.js";
import { changeTheme, DEFAULT_THEME, hardToRead, isTheme, THEMES, themeWords, type Theme } from "./themes.js";

const PAGE = 100;
/** Plugins' answers up to this many rows are only a note. */
/** How often an open /connectors setup looks whether it works by now. */
const SETUP_MS = 3000;
const SHORT = 6;
/** For going back to a message someone searched for: bigger steps, and how far at most. */
const FAR_PAGE = 500;
const FAR = 10_000;
/** How many results the server gives. */
const SEARCH_MAX = 30;
/** A message in the open conversation still notifies if you haven't typed for this long. */
const IDLE_MS = 30_000;
const TYPING_SEND_MS = 3_000;
const TYPING_SHOW_MS = 6_000;
/** Of someone outside, whose program may say it less often. */
const TYPING_OUTSIDE_MS = 10_000;
/** To a connector: a little more than the server's 3 seconds, or every other one would come too early. */
const TYPING_OUT_MS = 3_200;
/** What a bot is doing disappears when it goes quiet: it may have stopped. */
const PROGRESS_SHOW_MS = 15_000;
/** Plugin commands older than this are asked for again when someone starts typing one. */
const COMMANDS_MS = 60_000;

export interface Notice {
  id: number;
  /** Shown after this message id (0 = before everything loaded). */
  afterId: number;
  text: string;
  /** answer: a plugin's, as it is; what looks like a command in it isn't one of ours. */
  tone: "info" | "error" | "search" | "answer";
  /** Stays when the next command replaces the notes: only Esc or /clear hides it (e.g. an invite code, shown once). */
  sticky?: boolean;
  /** answer: addresses in it that are links, besides http(s). */
  links?: string[];
}

/** What /search found. */
export interface Results {
  query: string;
  hits: SearchHit[];
  /** The one that's picked. */
  index: number;
  /** On screen, instead of the conversation. Closed: one of them is open. */
  open: boolean;
  /** The conversation to go back to at the end. */
  from: number | null;
}

/** What /servers works with (hub.ts). */
export interface ServerBook {
  list(): { name: string; host: string; username?: string; signedIn: boolean; online: boolean; current: boolean; unread: number; version?: string }[];
  /** Empty: the one that's open. `api` null: signed out there. */
  info(name: string): { name: string; serverUrl: string; username?: string; api: Api | null; state: string };
  open(name: string): void;
  next(): void;
  /** All of them in the sidebar, or only the open one. */
  toggleAll(): void;
  /** Asks for the address if it's empty. */
  add(address: string): void;
  /** Again, for example with SSO this time. Empty: the one that's open. */
  login(name: string): void;
  rename(name: string, to: string): string;
  remove(name: string): Promise<string>;
  /** Keeps the list on that server. Empty: how it is now; "off" and "delete" end it. */
  sync(name: string): Promise<string>;
  /** Adds the servers that were offered. */
  yes(): string;
}

/** Commands that take the number of a message. While one is typed, the numbers show next to the messages: add new ones here. */
type Numbered = "edit" | "delete" | "open" | "view";

export interface ModelDeps {
  /** This client's version and its server, to offer updates (not set in SSH mode, which always runs the server's). */
  version?: string;
  serverUrl?: string;
  /** The server this client came from, which doesn't have to be one it's signed in to. */
  downloadedFrom?: string;
  api: Api;
  send(msg: ClientMessage): boolean;
  notify(title: string, body: string): void;
  /** Can /upload read files here? (Not in SSH-native mode: the files would be the server's.) */
  localFiles: boolean;
  /** Can /paste read a clipboard here? */
  clipboard: boolean;
  readClipboardImage?: () => Promise<Buffer | null>;
  downloadGiphy?: (id: string) => Promise<Uint8Array>;
  /** The web app: /help leaves out keys and commands it doesn't have. */
  web?: boolean;
  /** The servers this device knows (not in the web app and SSH mode, which belong to one). */
  servers?: ServerBook;
  /** Settings of this device, where it has any. */
  device?: Device;
  /** Keeps the theme on this device. Without it, it's kept on the server. */
  setTheme?(name: string, colors: Theme): void;
  now?: () => number;
}

const ADMIN_ROWS: [string, string][] = [
  ["/delete 3 4", "numbers show while you type it"],
  ["/delete -y 3 4", "-y: no question, in others too"],
  ["/channels clear", "delete everything in one"],
  ["/users", "also create, reset, promote…"],
  ["/bots", "also create, renew-token…"],
  ["/plugins", "also connect, install, access…"],
  ["/connectors", "email, other chats in channels"],
  ["/export", "move everything to a new server"],
];
const thingRows = Object.entries(THINGS).filter(([, t]) => !t.admin).flatMap(([thing, t]): [string, string][] => [
  [`/${thing}`, t.about],
  ...t.actions.filter((a) => !a.admin && !a.hidden).map((a): [string, string] => [`  ${a.name}${a.example ? ` ${a.example}` : ""}`, a.hint]),
]);
const HELP_ROWS: (string | [string, string])[] = [
  "KEYS",
  ["Ctrl+K", "switch conversation"],
  ["Ctrl+P", "people: pick one to write"],
  ["F1", "this help"],
  ["F2 to F12", "change them: /keys configure"],
  ["F10", "next server"],
  ["F12", "all servers, or one"],
  ["Tab", "complete a /command or @name"],
  ["Alt+↓, Alt+↑", "next, previous (also Tab)"],
  ["Alt+1..9", "jump to number"],
  ["PgUp, PgDn", "scroll"],
  ["Esc", "back to latest, or hide notes"],
  ["Esc Esc", "clear what you typed (↑: back)"],
  ["↑, ↓", "recall what you sent"],
  ["Ctrl+click", "open a link"],
  "TALK",
  ["/dm @user", "private chat"],
  ["/join #channel", "join a channel"],
  ["/edit", "your last message, or /edit 3"],
  ["/search words", "find messages, Enter opens one"],
  "LISTS, AND WHAT TO DO, like /channels create #it",
  ...thingRows,
  "THIS CONVERSATION",
  ["/who", "members, and who's online"],
  ["/invite @user", "add someone"],
  ["/leave", "leave it"],
  ["/rename name", "rename it"],
  ["/topic text", "set the topic"],
  ["/mute", "mute, or unmute"],
  ["/notify", "for each one: all, mentions, mute"],
  "FILES",
  ["/upload path", "send a file"],
  ["/paste", "send clipboard image"],
  ["/gif words", "find a GIF to send"],
  ["/view", "latest image (/view 2: 2nd)"],
  "OTHER",
  ["/changelog", "what changed in each version"],
  ["/ssh", "sign in over SSH with a code"],
  ["/theme name", "switch, remembered"],
  ["//text", "send text starting with /"],
  ["/clear", "hide notes, like Esc"],
  ["/quit", "or Ctrl+C"],
];

/** What the help and the suggestions list for an admin. */
const adminRows = (canExport: boolean) => ADMIN_ROWS.filter(([c]) => canExport || c !== "/export");

/** Without /servers and its actions where there's only one. */
const helpRows = (servers: boolean) => {
  const at = HELP_ROWS.findIndex((r) => r[0] === "/servers");
  return servers ? HELP_ROWS : HELP_ROWS.filter((r, i) => r[0] !== "F10" && r[0] !== "F12" && (i < at || i > at + THINGS["servers"]!.actions.length));
};

/** One short line per command, so it stays readable next to the sidebar on a small terminal. */
export const helpLines = (admin: boolean, servers = true, plugins: (string | [string, string])[] = [], canExport = true): string[] => asLines(appHelp(admin, servers, plugins, canExport));
const appHelp = (admin: boolean, servers: boolean, plugins: HelpRow[], canExport: boolean): HelpRow[] => [...helpRows(servers), ...plugins, ...(admin ? ["ADMIN", ...adminRows(canExport)] : [])];
const asLines = (rows: HelpRow[]): string[] => rows.map((r) => (typeof r === "string" ? r : `  ${r[0].padEnd(17)} ${r[1]}`));

const NOT_ON_THE_WEB = /^\/(quit|upload|paste|view)\b/;
const webHelp = (admin: boolean, plugins: HelpRow[], canExport: boolean): HelpRow[] => [
  ...helpRows(false).slice(helpRows(false).indexOf("TALK")).filter((r) => typeof r === "string" || !NOT_ON_THE_WEB.test(r[0])),
  ["/logout", "sign out of this device"] as [string, string],
  ...plugins,
  ...(admin ? ["ADMIN", ...adminRows(canExport)] : []),
].map((r): HelpRow => (typeof r === "string" ? r : [r[0], r[1].replace(", like Esc", "")]));

/** "120 messages, 3 files and 1 thread" */
function amount(n: { messages: number; files: number; threads: number }): string {
  const some = ([[n.messages, "message"], [n.files, "file"], [n.threads, "thread"]] as [number, string][]).filter(([k], i) => k || !i).map(([k, what]) => `${k} ${what}${k === 1 ? "" : "s"}`);
  return some.length > 1 ? `${some.slice(0, -1).join(", ")} and ${some.at(-1)}` : some[0]!;
}

const isNewer = (a: string, b: string): boolean => a.localeCompare(b, "en", { numeric: true }) > 0;

/** Installs the client this server serves (same version as the server). */
/** "1.7.0 from devx.internal" */
export const clientText = (d: Pick<ModelDeps, "version" | "downloadedFrom">): string => {
  const from = d.downloadedFrom && URL.canParse(d.downloadedFrom) ? new URL(d.downloadedFrom).host : "";
  return `${d.version ?? ""}${from ? ` from ${from}` : ""}`;
};

export const updateCommand = (serverUrl: string) => `npm i -g ${serverUrl}/install/devx.tgz`;

/** "@mary 1 2", "1,2,3". Null: something else is in it, so better nothing than a guess. */
function parsePicks(text: string): { who?: string; ns: number[] } | null {
  let who: string | undefined;
  const ns: number[] = [];
  for (const t of text.split(/[\s,]+/).filter(Boolean)) {
    if (/^\d+$/.test(t)) ns.push(Number(t));
    else if (who === undefined && !ns.length) who = t;
    else return null;
  }
  return { who, ns: [...new Set(ns)] };
}

/** Commands that ask first. In these, -y means: don't ask. Anywhere else it's just text. */
const ASKS = /^(del|delete|users?|bots?|plugins?|settings?|connectors?)$/;

export class ChatModel extends EventEmitter<{ change: []; view: [FileInfo]; gifs: [{ query: string; gifs: GifHit[]; conversationId: number }]; draft: [string]; quit: [] }> {
  me = "";
  isAdmin = false;
  /** Set when the server (and the client it offers) has another version than this client. */
  update: { from: string; to: string } | null = null;
  serverVersion?: string;
  conn: { state: ConnState; detail?: string } = { state: "connecting" };
  users = new Map<string, Presence>();
  /** Which of them are bots. */
  bots = new Set<string>();
  convs: Conversation[] = [];
  current: number | null = null;
  /** False while the open conversation isn't on screen (the web app shows its list, or is in the background): nothing gets marked as read. */
  looking = true;
  messages = new Map<number, Message[]>();
  /** Older messages exist on the server. */
  hasMore = new Map<number, boolean>();
  /** "New messages" divider position per conversation (the last read id when it was opened). */
  markers = new Map<number, number>();
  /** Conversations with an unread @mention of me. */
  mentioned = new Set<number>();
  notices = new Map<number, Notice[]>();
  typing = new Map<number, Map<string, number>>();
  private progress = new Map<number, Map<string, { text: string; writing: boolean; until: number }>>();
  /** A key of THEMES. */
  theme = DEFAULT_THEME;
  /** Those that people made on this server. */
  themes: SavedTheme[] = [];

  /** The message an empty /edit put in the input. */
  private editing: number | null = null;
  /** On screen instead of the conversation. */
  page: Page | null = null;
  /** Settings, on screen instead of the conversation. The input below only takes commands. */
  panel: Panel | null = null;
  results: Results | null = null;
  /** Counts how often the results came on screen, for the web app. */
  resultsShown = 0;
  /** The search result that's open. `ready`: its message is loaded. Screens bring it into view once, and mark it. */
  hit: { conversationId: number; messageId: number; ready: boolean } | null = null;
  /** What /channels clear asked to confirm. Any other command takes it back. */
  private settingUp: number | null = null;
  private clearing: { id: number; name: string } | null = null;
  /** After how many days /settings asked to delete files. */
  private keepFiles: string | null = null;
  /** What /delete asked to confirm. */
  private deleting: number[] = [];
  /** Whose history was asked for because of /open, so that it's asked only once if that fails. */
  private openFrom: number | null = null;
  /** The numbers on screen while a command that takes one is typed. They stay with their messages when new ones come in. */
  private numbered: { key: string; ids: number[] } | null = null;
  /** What /user asked to confirm. */
  private userChange: { action: "reset" | "promote" | "delete"; username: string } | null = null;

  /** What /bot asked to confirm. */
  private botChange: { action: "all" | "token" | "delete"; name: string; conversationId: number } | null = null;

  /** What /plugins asked to confirm. */
  private pluginChange: { action: "secret" | "delete"; name: string } | { action: "approve"; name: string; id: string } | null = null;
  /** What /connectors asked to confirm. */
  private connectorChange: { action: "renew-token" | "delete"; name: string } | { action: "detach"; id: number; label: string } | null = null;
  /** What a connector's own command asked to confirm. */
  private connectorAsk: { command: string; text: string; conversationId: number } | null = null;
  /** For completing /connectors. */
  private connectorList: ConnectorInfo[] | null = null;
  /** The next thing typed is a secret: the input hides it, and it goes to `done` and nowhere else. */
  asking: { label: string; done: (value: string) => Promise<void> } | null = null;

  /** Where /channels set bots all waits for a yes. */
  private botsHere: number | null = null;

  /** Plugins' commands, by name. */
  private plugins = new Map<string, PluginThing>();
  private pluginsAt = 0;
  /** What /post posts: the last plugin answer shown here, by conversation. */
  private answers = new Map<number, string>();

  /** For completing /join; fetched when it's first needed. */
  private channels: { name: string; hint: string }[] | null = null;
  /** The same for /plugins. */
  /** False: turned off on the server (ALLOW_EXPORT). */
  private canExport = true;
  private pluginList: { name: string; hint: string; commands: string[]; settings: string[] | null }[] | null = null;
  /** The same for /thread. */
  private threads: { parent: number; list: { name: string; hint: string }[] } | null = null;
  /** The thread /archive was used in: leave it once the server confirms. */
  private archiving: number | null = null;

  private loaded = new Set<number>();
  private loadingOlder = new Set<number>();
  private loading = new Map<number, Promise<void>>();
  /** What came over the socket while its conversation was loading: the history may have been read just before. */
  private arrived = new Map<number, Message[]>();
  private hadHello = false;
  private noticeSeq = 0;
  /** Counts what the person does, see stillHere. */
  private moves = 0;
  private lastTyped = 0;
  private lastTypingSent = 0;
  /** Where I'm typing something for someone outside, and when the server last heard so. */
  private typingOut: { conversationId: number; at: number } | null = null;
  /** The message without a command that asks whether it may go outside. */
  private plainAsk: { conversationId: number; text: string } | null = null;
  /** Those that were sent, one after the other: they must not overtake each other. */
  private plainQueue: Promise<void> = Promise.resolve();
  private now: () => number;

  constructor(private readonly deps: ModelDeps) {
    super();
    this.now = deps.now ?? Date.now;
  }

  private changed() {
    this.emit("change");
  }

  // ------------------------------------------------------------------ getters

  conversation(id: number | null = this.current): Conversation | undefined {
    return this.convs.find((c) => c.id === id);
  }

  label(c: Pick<Conversation, "type" | "name" | "members" | "parentId">): string {
    return conversationLabel(c, this.me);
  }

  /** The channel or group a thread is in. */
  parent(c: Conversation | undefined): Conversation | undefined {
    return c?.parentId ? this.conversation(c.parentId) : undefined;
  }

  /** For a dm: the other person. */
  peer(c: Conversation): string | null {
    return c.type === "dm" ? (c.members.find((m) => m !== this.me) ?? this.me) : null;
  }

  /** How many of these people are connected. */
  onlineIn(usernames: string[]): number {
    return usernames.filter((u) => (this.users.get(u) ?? "offline") !== "offline").length;
  }

  /** "● Online (2): …", one line per status. */
  private roster(usernames: string[]): string[] {
    const groups: [Presence, string][] = [
      ["online", "● Online"],
      ["away", "◐ Away"],
      ["offline", "○ Offline"],
    ];
    return groups.flatMap(([p, title]) => {
      const names = usernames.filter((u) => (this.users.get(u) ?? "offline") === p).sort().map((u) => (this.bots.has(u) ? `${u} (bot)` : u));
      return names.length ? [`${title} (${names.length}): ${names.join(", ")}`] : [];
    });
  }

  private everyone(): string {
    return ["Everyone (/dm @user to write someone):", ...this.roster([...this.users.keys()])].join("\n");
  }

  /** What to suggest for the text being typed (cursor at the end). */
  suggest(text: string): { word: string; items: Suggestion[] } {
    if (this.asking) return { word: "", items: [] };
    const toOpen = this.openList(text);
    if (toOpen) return toOpen;
    if (/^\/(j|join|channels? (join|clear)|connectors? attach)(\s|$)/i.test(text) && !this.channels) {
      this.channels = [];
      void this.deps.api.channels().then(
        ({ channels }) => {
          this.channels = channels.filter((c) => !c.joined).map((c) => ({ name: c.name, hint: c.topic ?? `${c.members} members` }));
          this.changed();
        },
        () => (this.channels = null),
      );
    }
    if (this.isAdmin && /^\/plugins?\s/i.test(text) && !this.pluginList) {
      this.pluginList = [];
      void this.deps.api.adminPlugins(true).then(
        ({ plugins }) => {
          this.pluginList = plugins.map((p) => ({ name: p.name, hint: p.enabled ? p.url : "off", commands: p.commands, settings: p.source?.settings.map((s) => s.name) ?? null }));
          this.changed();
        },
        () => (this.pluginList = null),
      );
    }
    if (this.isAdmin && /^\/connectors?\s/i.test(text) && !this.connectorList) {
      this.connectorList = [];
      void this.deps.api.connectors().then(
        ({ connectors }) => {
          this.connectorList = connectors;
          this.changed();
        },
        () => (this.connectorList = null),
      );
    }
    const home = this.parent(this.conversation()) ?? this.conversation();
    if (/^\/(threads?|open)\s/i.test(text) && home && home.type !== "dm" && this.threads?.parent !== home.id) {
      const mine: NonNullable<typeof this.threads> = { parent: home.id, list: [] };
      this.threads = mine;
      void this.deps.api.threads(home.id).then(
        ({ threads }) => {
          mine.list = threads.map((t) => ({ name: t.name, hint: t.archived ? "archived" : `${t.messages} messages` }));
          this.changed();
        },
        () => {},
      );
    }
    const rows = [...helpRows(!!this.deps.servers), ...(this.isAdmin ? adminRows(this.canExport) : [])].filter((r): r is [string, string] => typeof r !== "string" && /^\/\w/.test(r[0]));
    return complete(text, {
      plugins: this.plugins,
      pluginList: this.pluginList ?? [],
      themes: this.themes.map((t) => ({ name: t.name, hint: t.theme.about, mine: this.isAdmin || t.by === this.me })),
      connectors: this.connectorList ?? [],
      replyCommand: this.replies?.command,
      takeNames: this.hereCommands().filter((c) => c.example?.startsWith("@")).map((c) => c.name),
      commands: [...this.connectorRows(true), ...rows, ...this.pluginHelp().filter((r): r is [string, string] => typeof r !== "string" && r[0].startsWith("/")), ["/help", "every command and key"] as [string, string]].filter(([c]) => (this.deps.localFiles || !c.startsWith("/upload")) && (this.deps.clipboard || c !== "/paste") && !(this.deps.web && NOT_ON_THE_WEB.test(c))),
      me: this.me,
      users: [...this.users].map(([username, presence]) => ({ username, presence, bot: this.bots.has(username) })),
      isAdmin: this.isAdmin,
      members: this.conversation()?.members ?? [],
      mentionable: home?.members ?? [],
      threads: this.threads && this.threads.parent === home?.id ? this.threads.list : [],
      channels: this.channels ?? [],
      joined: this.convs.filter((c) => c.type === "channel").map((c) => ({ name: c.name!, hint: c.topic ?? "" })),
      groups: this.convs.filter((c) => c.type === "group" && !c.parentId).map((c) => c.name!),
      servers: /^\/servers?\s/i.test(text) ? this.deps.servers?.list().filter((s) => !s.current || /^\/\w+\s+(info|rename|login|remove|sync)\s/i.test(text)).map((s) => ({ name: s.name, hint: s.signedIn ? (s.username ?? "") : "signed out" })) : [],
    });
  }

  /** The names of plugins' commands, and of those of the connector here. */
  get pluginNames(): string[] {
    return [...this.plugins.keys(), ...(this.connector?.commands ?? []).map((c) => c.name)];
  }

  // ------------------------------------------------------------------- keys

  /** My own ones. Null: the server is from before 1.7. */
  myKeys: KeyMap | null = null;

  /**
   * What keys do here if I say nothing: help, going between servers, going through what a connector brings, and what it suggests
   * itself.
   */
  private suggestedKeys(): ReturnType<PanelHost["suggestedKeys"]> {
    const ours = (command: string) => ({ command, by: "/dev/x", everywhere: true });
    const several = (this.deps.servers?.list().length ?? 0) > 1;
    const always = { F1: ours("/help"), ...(several ? { F10: ours("/servers next"), F12: ours("/servers all") } : {}) };
    return { ...this.connectorKeys(this.connector), ...always };
  }
  private connectorKeys(k: { name: string; commands: ConnectorCommand[] } | null): Partial<Record<KeyName, { command: string; by: string }>> {
    if (!k) return {};
    const own = k.commands.flatMap((c) => (c.key && (keyNames as readonly string[]).includes(c.key) ? [[c.key, { command: `/${c.name}`, by: k.name }]] : []));
    const ours = { F2: "/open 1", F3: "/previous", F4: "/next", F6: "/archive next" };
    return { ...Object.fromEntries(Object.entries(ours).map(([key, command]) => [key, { command, by: "/dev/x" }])), ...Object.fromEntries(own) };
  }

  /** What each key does in the open conversation. `works`: the command can be used there. */
  keysHere(): { key: KeyName; command: string; from: string; works: boolean }[] {
    const c = this.conversation();
    const home = this.parent(c) ?? c;
    const suggested = this.suggestedKeys();
    return keyNames.flatMap((key) => {
      const here = home && this.myKeys?.[home.id]?.[key];
      const mine = this.myKeys?.all?.[key];
      const command = here ?? mine ?? suggested[key]?.command;
      if (!command || command === "off") return [];
      const from = here ? `yours, only in ${this.label(home)}` : mine ? "yours" : `from ${suggested[key]!.by}`;
      return [{ key, command, from, works: !!this.pressed(command) && !(chainOf(command).includes("/archive next") && !this.connector?.thread) }];
    });
  }

  /** To show where you type: "F5 markread". What's for here comes first. */
  keyHints(): { key: KeyName; label: string }[] {
    const some = this.keysHere().filter((k) => k.works && !(k.command === "/previous" && !this.openedBefore().length) && !(k.key === "F1" && k.command === "/help") && !/^\/servers (next|all)$/.test(k.command)); // the screen has these by itself
    return [...some.filter((k) => k.from !== "yours"), ...some.filter((k) => k.from === "yours")].map((k) => ({ key: k.key, label: cutTo(chainOf(k.command).length > 1 ? chainOf(k.command).map((c) => c.slice(1).split(" ")[0]).join("+") : k.command.slice(1), 16) }));
  }

  private pressed(command: string): "run" | "type" | null {
    const each = chainOf(command).map((c) => pressed(c, { isAdmin: this.isAdmin, here: this.hereCommands(), plugins: this.plugins }));
    return each.length === 1 ? each[0]! : each.every((x) => x === "run") && !leavesTooEarly(command) ? "run" : null;
  }

  /** Several commands on one key. It ends with the first one that doesn't work, asks something, or finds the person elsewhere. */
  private async runChain(commands: string[]): Promise<void> {
    if (this.chaining) return;
    this.chaining = true;
    const at = this.current;
    try {
      for (const [i, command] of commands.entries()) {
        const errors = this.errorsSaid;
        await this.submit(command);
        const next = commands[i + 1];
        if (!next) return;
        if (this.errorsSaid !== errors) return this.say(`So ${next} wasn't done.`, "error", at ?? undefined);
        if (this.connectorAsk || this.asking || this.panel) return;
        if (this.current !== at) return this.say(`${next} wasn't done: you're in another conversation now.`, "error");
      }
    } finally {
      this.chaining = false;
    }
  }
  private chaining = false;
  private errorsSaid = 0;

  /** A function key. `draft`: what's in the input, which stays there. `run`: as if it had been typed and sent. */
  pressKey(key: KeyName, draft: string, run: (command: string) => void): void {
    const k = this.keysHere().find((x) => x.key === key);
    if (!k || this.asking || this.panel) return;
    const refuse = (text: string) => {
      this.closePage();
      this.say(text, "error");
    };
    const chain = chainOf(k.command);
    const how = this.pressed(k.command);
    if (!how) return refuse(`${key} is ${k.command}, which doesn't work here.${chain.length > 1 ? " Of several, each has to work with only the key: nothing that needs more text or goes to someone outside." : ""} Change it: /keys configure ${key}`);
    if (how === "run") return chain.length > 1 ? void this.runChain(chain) : run(k.command);
    // It needs more text, or goes to someone outside: only Enter does that
    const text = draft.trim();
    if (text.startsWith("/")) return refuse(`There's a command in the input already. Send it or clear it first, then ${key}.`);
    this.emit("draft", `${k.command} ${text}`);
  }

  private async manageKeys([action, key = ""]: string[], still: () => boolean): Promise<void> {
    if (action === "list") {
      const here = this.conversation();
      const keys = this.keysHere();
      const free = keyNames.filter((k) => !keys.some((x) => x.key === k));
      const w = Math.max(0, ...keys.map((k) => k.command.length));
      return this.show(
        [`Keys${here ? ` in ${this.label(this.parent(here) ?? here)}` : ""} (change them: /keys configure):`, ...keys.map((k) => `  ${k.key.padEnd(4)} ${k.command.padEnd(w)}  ${k.from}`), ...(free.length ? [`  Free: ${free.join(", ")}`] : [])].join("\n"),
        still,
      );
    }
    if (!this.myKeys) return this.say("This server is too old for your own keys: it needs /dev/x 1.7", "error");
    const name = key.toUpperCase();
    if (name && name !== "F11" && !(keyNames as readonly string[]).includes(name)) return this.say(`${name.slice(0, 10)} can't have a command. These can: ${keyNames.join(", ")}`, "error");
    this.openPanel(keysPanel(this.panelHost), name ? `all ${name}` : undefined);
  }

  // ----------------------------------------------------------------- themes

  /** One that somebody made here, or that comes with /dev/x. */
  themeNamed(name: string): Theme | undefined {
    return this.themes.find((t) => t.name === name)?.theme ?? (isTheme(name) ? THEMES[name] : undefined);
  }
  /** Of the theme in use. If that was deleted: the default one's. */
  get colors(): Theme {
    return this.themeNamed(this.theme) ?? THEMES[DEFAULT_THEME]!;
  }

  private useTheme(name: string): void {
    this.theme = name;
    if (this.deps.setTheme) this.deps.setTheme(name, this.colors);
    else this.sendOrSay({ type: "theme", theme: name });
  }

  /** /themes create, set, colors and delete. */
  private async manageThemes([action, typed = "", ...words]: string[], still: () => boolean): Promise<void> {
    const name = typed.toLowerCase();
    const saved = (text: string, t: Theme) => {
      const hard = hardToRead(t);
      this.say(`${text}${hard.length ? `\nHard to read on ${t.background ?? "a dark background"}: ${hard.join(", ")}` : ""}`);
    };
    const unknown = (n: string) => this.say(`No theme “${n}”. See /themes`, "error");
    if (action === "colors") {
      const n = name || this.theme;
      const t = this.themeNamed(n);
      return t ? this.show([`Theme ${n} (change it, or make your own: /themes help):`, ...themeWords(t).map((w) => `  ${w}`)].join("\n"), still) : unknown(n);
    }
    if (action === "delete") {
      const t = this.themes.find((x) => x.name === name)?.theme;
      this.themes = (await this.deps.api.deleteTheme(name)).themes;
      return this.say(`Deleted the theme ${name}.${t ? ` To have it back: /themes create ${name} ${themeWords(t).join(" ")}` : ""}`);
    }
    const isNew = action === "create";
    if (isNew && !THEME_NAME.test(name)) return this.say("A theme's name is a-z, 0-9 and -, 24 characters at most", "error");
    if (isNew && THINGS.themes!.actions.some((a) => a.name === name)) return this.say(`“${name}” is a command. Give it another name`, "error");
    // From the one that's named first, or else the one in use.
    const from = isNew ? (words[0] && !words[0].includes("=") ? words.shift()!.toLowerCase() : this.theme) : name || this.theme;
    const base = this.themeNamed(from);
    if (!base) return unknown(from);
    if (!isNew && !words.length) return this.openPanel(themePanel(this.panelHost, from)!);
    const t = changeTheme(isNew ? { ...base, about: `${this.me}'s, from ${from}`.slice(0, 60) } : base, words);
    if (typeof t === "string") return this.say(t, "error");
    this.themes = (await this.deps.api.saveTheme(name, t, isNew)).themes;
    if (isNew) this.useTheme(name);
    this.changed();
    return saved(isNew ? `Made the theme ${name}, and you're using it now. Everyone here can, with /theme ${name}. Change it: /themes set ${name} title=#ff8800` : `Changed ${name}${this.theme === name ? "" : `. Look at it: /theme ${name}`}`, t);
  }

  // ------------------------------------------------------------- connectors

  /** Opens a thread of the open channel (or of the one this thread is in) that may not be in my list yet. */
  async openThread(id: number): Promise<void> {
    const home = this.openHome()?.id;
    if (this.conversation(id)) return this.open(id);
    if (home === undefined) return;
    try {
      const found = (await this.deps.api.threads(home)).threads.find((t) => t.id === id);
      if (!found) return this.say("That thread isn't there anymore", "error");
      this.sendOrSay({ type: "thread", conversationId: home, name: found.name });
    } catch (err) {
      this.say((err as Error).message, "error");
    }
  }

  /** The connector of the open channel, or of the one this thread is in. `thread`: it's a conversation from outside. */
  get connector(): { name: string; commands: ConnectorCommand[]; thread: NonNullable<Conversation["connector"]> | null; typing: boolean } | null {
    const c = this.conversation();
    const home = (this.parent(c) ?? c)?.connector;
    return home ? { name: home.name, commands: home.commands ?? [], thread: c?.connector?.linked ? c.connector : null, typing: !!home.typing } : null;
  }

  /** The command that a message without one goes out as in the open conversation. `ok`: I confirmed that once. Null: it stays here. */
  private plainHere(): { command: ConnectorCommand; ok: boolean } | null {
    const c = this.conversation();
    const plain = c?.connector?.linked ? this.parent(c)?.connector?.plain : undefined;
    const command = plain && this.connector!.commands.find((x) => x.name === plain.command);
    return command ? { command, ok: plain.ok } : null;
  }

  /** How replies work in the open channel, or the one this thread is in. Null: its connector can't have them direct, or there's none. */
  private get replies(): { command: string; direct: boolean } | null {
    return this.repliesIn(this.parent(this.conversation()) ?? this.conversation());
  }
  private repliesIn(conv: Conversation | null | undefined): { command: string; direct: boolean } | null {
    const home = conv?.connector;
    const command = home?.plain?.command ?? home?.commands?.find((c) => c.plain)?.name;
    return command ? { command, direct: !!home!.plain } : null;
  }

  /** /channels set replies direct */
  private async setReplies(conv: Conversation, words: string[]): Promise<void> {
    const home = this.parent(conv) ?? conv;
    if (home.type === "dm") return this.say("Nobody outside writes in a dm. This is for channels and groups with a connector.", "error");
    const where = this.label(home);
    const can = this.replies;
    if (!can) return this.say(home.connector ? `Replies can't be direct in ${where}: ${home.connector.name} only sends what's typed with one of its commands.` : `There's no connector in ${where}, so nobody outside writes there and there's nothing to reply to.`, "error");
    const cmds = `/${home.type}s`;
    const how = words[0]?.toLowerCase();
    if (words.length > 1 || (how && how !== "direct" && how !== "command")) return this.say(`Usage: ${cmds} set replies direct, or command`, "error");
    if (!how) return this.say(`${repliesText(where, can.direct, can.command)}\n${this.isAdmin ? `Change it with ${cmds} set replies ${can.direct ? "command" : "direct"}` : "Only admins can change it."}`);
    if (!this.isAdmin) return this.say("Only admins can change how replies work.", "error");
    const { channel } = await this.deps.api.setPlain(home.id, how === "direct");
    this.say(repliesText(where, !!channel.plain?.on, channel.plain?.command ?? can.command));
  }

  /** What `text` would go outside with, if I sent it now. */
  private leaves(text: string): { command: string; plain?: true } | null {
    if (!this.connector?.thread) return null;
    const [, typed, rest] = /^\/([a-z0-9]+)\s+(\S)?/i.exec(text) ?? [];
    if (typed) return rest && this.hereCommands().some((c) => c.name === typed.toLowerCase() && c.sends && c.where === "thread") ? { command: typed.toLowerCase() } : null;
    const plain = this.plainHere();
    return text.trim() && plain?.ok && !/^\/(?!\/)/.test(text) ? { command: plain.command.name, plain: true } : null;
  }

  /** Says that I'm typing for someone outside, or stopped, where the connector wants to know. Never what. */
  private tellTypingOut(text: string): void {
    const to = this.current !== null && this.connector?.typing ? this.leaves(text) : null;
    const before = this.typingOut;
    if (before && (!to || before.conversationId !== this.current)) {
      this.typingOut = null;
      this.deps.send({ type: "typingOut", conversationId: before.conversationId, on: false });
    }
    if (!to || (this.typingOut && this.now() - this.typingOut.at < TYPING_OUT_MS)) return;
    this.typingOut = { conversationId: this.current!, at: this.now() };
    this.deps.send({ type: "typingOut", conversationId: this.current!, on: true, ...to });
  }

  /** A message without a command, for someone outside. The first time in a channel, it asks. */
  private sendPlain(text: string, sure = false): Promise<void> | void {
    const { command, ok } = this.plainHere()!;
    const id = this.current!;
    if (!ok && !sure) {
      this.hideNotes(true);
      this.plainAsk = { conversationId: id, text };
      return this.say(`This goes to ${this.recipients(command)}. ${repliesText(this.label(this.parent(this.conversation())!), true)}\n  ${text}\nSend it, and don't ask again here: /yes`, "info", id);
    }
    const send = async () => {
      try {
        const r = await this.deps.api.runConnector(id, command.name, text, { sure });
        if (r.note) this.say(r.note, "info", id);
      } catch (err) {
        this.say(`${(err as Error).message}\n  ${text}`, "error", id);
      }
    };
    return (this.plainQueue = this.plainQueue.then(send));
  }

  /** Its commands that work in the open conversation. */
  private hereCommands(): ConnectorCommand[] {
    const k = this.connector;
    return (k?.commands ?? []).filter((c) => c.where !== "thread" || k!.thread);
  }

  /** Where the conversations in connectors' channels stand, by channel and thread. Not there: it isn't known (an older server). */
  private readonly lines = new Map<number, Map<number, Line>>();
  /** What came while the channel was loading. */
  private lineNews = new Map<number, Extract<ServerMessage, { type: "lines" }>[]>();
  private readonly lineCache = new WeakMap<Message, { body: string; m: Message }>();

  /** A message as it's shown. A channel's line about a conversation from outside says where that stands; null: it's archived, or has a later line. */
  shown(m: Message): Message | null {
    const lines = m.threadId && m.kind !== "system" ? this.lines.get(m.conversationId) : undefined;
    if (!lines) return m;
    const l = lines.get(m.threadId!);
    if (!l || m.id < (l.messageId ?? 0)) return null;
    const marks = [l.unread ? "●" : "", l.answered ? `↩ ${l.answered} ` : "", l.assignee && l.assignee !== l.answered ? `→ ${l.assignee} ` : ""].filter(Boolean).join(" ");
    if (!marks) return m;
    const body = m.body.replace(/^↳/, () => marks);
    const before = this.lineCache.get(m);
    if (before?.body === body) return before.m;
    const now = { ...m, body };
    this.lineCache.set(m, { body, m: now });
    return now;
  }

  private onLines(msg: Extract<ServerMessage, { type: "lines" }>): void {
    const id = msg.conversationId;
    if (this.loading.has(id)) this.lineNews.set(id, [...(this.lineNews.get(id) ?? []), msg]);
    const lines = msg.all ? new Map<number, Line>() : this.lines.get(id);
    if (!lines) return;
    for (const l of msg.lines) lines.set(l.threadId, l);
    for (const t of msg.gone ?? []) lines.delete(t);
    this.lines.set(id, lines);
    // Open again, and its line was left out when this channel was loaded.
    const list = this.messages.get(id) ?? [];
    if (this.loaded.has(id) && msg.lines.some((l) => l.messageId && l.messageId >= (list[0]?.id ?? 0) && !list.some((m) => m.id === l.messageId))) {
      this.loaded.delete(id);
      if (this.current === id) void this.load(id);
    }
    this.changed();
  }

  /** Opens the next conversation from outside that needs someone. False: there's none. */
  private async openNext(home: Conversation, still: () => boolean): Promise<boolean> {
    const { threads } = await this.deps.api.threads(home.id);
    if (!still()) return true;
    // Servers before 1.4 don't say what's unread: not followed means that nobody opened it here for me yet.
    const isUnread = (t: ThreadInfo) => t.unread ?? (this.conversation(t.id) ? this.conversation(t.id)!.unread > 0 : t.incoming !== false && !t.joined);
    // The list has pinned ones first, then the newest.
    const unread = threads.filter((t) => !t.archived && t.id !== this.current && t.messages > 0 && isUnread(t));
    const next = unread.find((t) => !t.assignee || t.assignee === this.me);
    if (!next) {
      const others = unread.length ? `, except ${unread.length} assigned to others: /threads` : "";
      this.say(`Nothing unread in ${this.label(home)}${others}.`);
      return false;
    }
    if (this.conversation(next.id)) this.open(next.id);
    else this.sendOrSay({ type: "thread", conversationId: home.id, name: next.name });
    return true;
  }

  /** Conversations from outside that I opened since this started, for each channel, the last one at the end. Going back changes nothing. */
  private trail = new Map<number, number[]>();
  private goingBack: number | null = null;

  /** Those before the open one, the closest first. In the channel itself: all of them. */
  private openedBefore(): number[] {
    const trail = this.trail.get(this.openHome()?.id ?? -1) ?? [];
    const at = trail.indexOf(this.current ?? -1);
    return (at < 0 ? [...trail] : trail.slice(0, at)).reverse();
  }

  private async openPrevious(home: Conversation, still: () => boolean): Promise<void> {
    const before = this.openedBefore();
    // Archived ones aren't in the sidebar anymore, and some may be deleted.
    const { threads } = before.length && !this.conversation(before[0]!) ? await this.deps.api.threads(home.id) : { threads: [] };
    if (!still()) return;
    const id = before.find((x) => this.conversation(x) || threads.some((t) => t.id === x));
    if (id === undefined) return this.say(`You haven't opened one before this in ${this.label(home)} since /dev/x started. /open and a space lists them.`);
    this.goingBack = id;
    if (this.conversation(id)) this.open(id);
    else this.sendOrSay({ type: "thread", conversationId: home.id, name: threads.find((t) => t.id === id)!.name });
  }

  /** For suggestions (`here`: only what works in this conversation) and /help. */
  private connectorRows(here: boolean): [string, string][] {
    const k = this.connector;
    if (!k) return [];
    return [...(k.thread ? [] : [["/open 2", "open what came in from outside"] as [string, string]]), ["/next", "open the next unread one"] as [string, string], ["/previous", "back to the one before"] as [string, string], ...(k.thread || !here ? [["/team text", "only for the people here"] as [string, string]] : []), ...(here ? this.hereCommands() : k.commands).map((c): [string, string] => [`/${c.name}${c.example ? ` ${c.example}` : ""}`, c.hint]), ...(k.thread || !here ? [["/archive", "done, until they write again"] as [string, string], ["/archive next", "and open the next unread one"] as [string, string]] : [])];
  }

  private connectorHelp(): (string | [string, string])[] {
    // A long example would push the hints out of their column.
    const rows = this.connectorRows(false).map(([c, hint]): [string, string] => [c.length > 17 ? c.split(" ")[0]! : c, hint]);
    const home = this.parent(this.conversation()) ?? this.conversation();
    if (this.replies) rows.push([`/${home!.type}s configure`, "replies direct, or not"]);
    return rows.length ? ["FROM OUTSIDE, IN THIS CHANNEL", ...rows] : [];
  }

  private recipients(c: ConnectorCommand): string {
    const k = this.connector!;
    return c.where === "thread" ? k.thread?.to?.[c.name] || k.thread?.to?.[""] || k.name : `someone outside, by ${k.name}`;
  }

  /**
   * Who gets what's being typed, where people outside could be meant. `out`: it leaves the chat. `plain`: without a command, so
   * this has to be in view all the time, also before anything is typed.
   */
  aim(text: string): { text: string; out: boolean; plain?: true } | null {
    const k = this.connector;
    if (!k || this.asking) return null;
    const plain = this.plainHere();
    if (plain && !/^\s*\/(?!\/)/.test(text)) return { text: `→ ${this.recipients(plain.command)}`, out: true, plain: true };
    if (!text.trim()) return null;
    if (plain && this.plainAsk && this.plainAsk.conversationId === this.current && /^\/yes\s*$/i.test(text)) return { text: `→ ${this.recipients(plain.command)}`, out: true };
    if (k.thread && /^\/team(\s|$)/i.test(text)) return { text: "Only people here see this.", out: false };
    const typed = /^\/([a-z0-9]+)(\s|$)/i.exec(text)?.[1]!.toLowerCase();
    if (typed) {
      const c = this.hereCommands().find((x) => x.name === typed && x.sends);
      if (!c) return null;
      return { text: `→ ${c.addressed ? typedAddresses(text.replace(/^\/\S+/, "")) || NO_ADDRESS : this.recipients(c)}`, out: true };
    }
    if (!k.thread || (text.startsWith("/") && !text.startsWith("//"))) return null;
    const answer = this.hereCommands().find((c) => c.sends && c.where === "thread" && c.example);
    return { text: `Only people here see this.${answer ? ` /${answer.name} answers ${this.recipients(answer)}` : ""}`, out: false };
  }

  /** A command of the connector here. False: it has none by that name. */
  private async runConnector(cmd: string, typed: string, pending: ChatModel["connectorAsk"]): Promise<boolean> {
    const k = this.connector;
    const c = k?.commands.find((x) => x.name === cmd);
    if (!k || !c) return false;
    const id = this.current!;
    const done = (text: string, error = true) => (this.say(text, error ? "error" : "info", id), true);
    let text = typed;
    let sure = !c.confirm;
    if (c.confirm && /^yes$/i.test(text)) {
      if (pending?.command !== cmd || pending.conversationId !== id) return done(`Nothing to confirm. Send /${cmd} first`);
      ({ text } = pending);
      sure = true;
    } else if (c.confirm && /^(-y|--yes)(\s|$)/i.test(text)) {
      text = text.replace(/^\S+\s*/, "");
      sure = true;
    }
    if (c.where === "thread" && !k.thread) return done(`/${cmd} is for a conversation from outside. Open one first: /open`);
    if (c.example && !text && !c.optional) return done(`Usage: /${cmd} ${c.example}`);
    if (!c.example && text) return done(`Nothing goes after /${cmd}`);
    if (text.length > MAX_BODY) return done(`Too long (${text.length}/${MAX_BODY} characters)`);
    if (!sure) {
      this.connectorAsk = { command: cmd, text, conversationId: id };
      return done(`${c.sends ? `Send this to ${this.recipients(c)}?` : `/${cmd}: ${c.hint}?`}${text ? `\n  ${text}` : ""}\nConfirm with: /${cmd} yes`, false);
    }
    const r = await this.during(`/${cmd}…`, () => this.deps.api.runConnector(id, cmd, text));
    if (r.note) this.say(r.note, "info", id);
    if (r.text) {
      this.say(`From ${k.name}, only you see this:`, "info", id);
      this.say(r.text, "answer", id);
      const page = { text: r.text, answer: true };
      if (this.current === id && this.watched && textRows(page, 70).length > SHORT) this.page = { title: `From ${k.name}`, hint: "Only you see this.", ...page };
      this.changed();
    }
    if (r.open && this.current === id) {
      for (let i = 0; i < 100 && !this.conversation(r.open); i++) await new Promise((f) => setTimeout(f, 50)); // it comes over the socket
      if (this.current === id) this.open(r.open);
    }
    return true;
  }

  private needsOf(ch: ConnectorChannel): string[] {
    const at = ch.label?.startsWith("#") ? `${ch.label} ` : "";
    return ch.settings.filter((s) => s.required && !s.set && !s.off).map((s) => `It needs ${s.name} (${s.about}): /connectors set ${at}${s.name}${s.secret ? "" : ` ${s.example ?? s.choices?.[0] ?? "value"}`}${s.choices ? ` (or ${s.choices.slice(1).join(", ")})` : ""}`);
  }
  private setupPage(ch: ConnectorChannel, label: string): Page {
    const at = label.startsWith("#") ? `${label} ` : "";
    const missing = ch.settings.filter((s) => s.required && !s.set && !s.off);
    const lines: string[] = [];
    if (ch.problem) lines.push(`**Problem:** ${ch.problem}`, "");
    lines.push(...ch.settings.filter((s) => !s.off && (s.set || s.required)).map((s) => `${s.set ? "✓" : "**missing:**"} ${s.name}${s.set && !s.secret ? `: ${s.value}` : s.secret && s.set ? " (hidden)" : ""}`));
    // Which steps there are depends on these
    const first = ch.guide ? undefined : missing.find((s) => s.choices);
    if (first) lines.push("", "## First", "", `Choose the ${first.name} (${first.about}). The steps for it are shown then:`, "```", ...first.choices!.map((c) => `/connectors set ${at}${first.name} ${c}`), "```");
    else if (ch.guide) lines.push("", ch.guide);
    else if (missing.length) lines.push("", "## What it needs", "", ...missing.flatMap((s) => [`${s.about}:`, "```", `/connectors set ${at}${s.name}${s.secret ? "" : ` ${s.example ?? "value"}`}`, "```"]));
    const state = connectorState(ch);
    return { title: `Set up ${ch.connector} in ${label}`, hint: "Send the commands below while you read: this page comes back after each. Or fill it in.", state, setup: ch.id, formatted: lines.join("\n"), fill: () => this.openPanel(connectorPanel(this.panelHost, ch), missing[0]?.name) };
  }
  /** Shows it, and keeps it up to date while it's open: whether something works is only known a little later. */
  private showSetup(ch: ConnectorChannel, label: string): void {
    this.panel = null;
    this.page = this.setupPage(ch, label);
    this.settingUp = ch.id;
    this.changed();
    const again = () => {
      const t: unknown = setTimeout(async () => {
        const open = this.page?.setup === ch.id ? this.page : null;
        if (!open) return;
        const now = await this.deps.api.connectorAt(ch.id).catch(() => null);
        if (this.page !== open) return;
        const next = now && this.setupPage(now.channel, label);
        if (next && JSON.stringify(next) !== JSON.stringify(open)) {
          this.page = next;
          this.changed();
        }
        again();
      }, SETUP_MS);
      (t as { unref?(): void }).unref?.(); // not in a browser
    };
    again();
  }
  private channelState(ch: ConnectorChannel): string {
    const missing = ch.settings.filter((s) => s.required && !s.set && !s.off).map((s) => s.name);
    return `${missing.length ? `needs ${missing.join(", ")}` : ch.problem ? `✗ ${ch.problem}` : "ready"}${ch.plain ? `   replies: ${ch.plain.on ? "direct" : `with /${ch.plain.command}`}` : ""}`;
  }

  /** /connectors, for admins. */
  private async manageConnectors(args: string[], sure: boolean, still: () => boolean): Promise<void> {
    const { api } = this.deps;
    const pending = this.connectorChange;
    this.connectorChange = null;
    let [action = "", first = ""] = args;
    action = action.toLowerCase();
    const docs = this.deps.serverUrl ? `How to write a connector, also for an AI to read:\n${new URL("/docs/connectors", this.deps.serverUrl).href}` : "How to write a connector: the install page, then Connector docs";
    const token = (t: string) => ["Its token, shown only now (double-click selects it):", t, docs].join("\n");
    if (action === "yes") {
      if (!pending) return this.say("Nothing to confirm. See /connectors help", "error");
      sure = true;
      action = pending.action;
      if (pending.action !== "detach") first = pending.name;
    }
    if (action === "list") {
      const { connectors } = await api.connectors();
      if (!connectors.length) return this.say("No connectors yet. One brings email or another chat into a channel. Make one with /connectors create helpdesk");
      const row = (c: ConnectorInfo) => [
        `${c.online ? "●" : "○"} ${c.name}   ${c.about || (c.known ? "" : "never connected yet")}${c.builtin ? ", comes with /dev/x" : ""}${!c.online && c.lastSeenAt ? `   not running, last seen ${formatTime(c.lastSeenAt)}` : ""}`,
        ...(c.commands.length ? [`    ${c.commands.map((x) => `/${x}`).join(" ")}`] : []),
        ...(c.leftOut.length ? [`    can't have ${c.leftOut.map((x) => `/${x}`).join(", ")}: the chat's own`] : []),
        ...(c.channels.length ? c.channels.map((ch) => `    ${ch.label ?? "a private group"}   ${ch.label === null ? "" : this.channelState(ch)}${ch.label?.startsWith("#") && (ch.problem || this.needsOf(ch).length) ? `\n      how to: /connectors setup ${ch.label}` : ""}`.trimEnd()) : [`    in no channel yet: /connectors attach ${c.name} #channel`]),
      ];
      return this.show(["Connectors (/connectors help: what you can do):", ...connectors.flatMap(row)].join("\n"), still);
    }
    if (action === "create") {
      if (args.length > 2) return this.say("Usage: /connectors create helpdesk", "error");
      const r = await api.addConnector(first);
      return this.say(`Created the connector ${r.name}. Start it with this token, then give it a channel: /connectors attach ${r.name} #channel\n${token(r.token)}`, "info", undefined, true);
    }
    if (action === "renew-token" || action === "delete") {
      const name = first.toLowerCase();
      if (!sure) {
        this.connectorChange = { action, name };
        return this.say(`${action === "delete" ? `Delete the connector ${name}? Its channels and their threads stay, but nothing new comes in, and its settings are gone.` : `Make a new token for ${name}? It stops working until it uses the new one.`}\nConfirm with: /connectors yes`);
      }
      if (action === "renew-token") return this.say(`New token for ${name}.\n${token((await api.newConnectorToken(name)).token)}`, "info", undefined, true);
      await api.deleteConnector(name);
      return this.say(`Deleted the connector ${name}.`);
    }

    // No channel, and nothing here: choose one
    if (action === "set" && args.length === 1 && !(this.parent(this.conversation()) ?? this.conversation())?.connector) {
      const some = connectorChoices(this.panelHost, (await api.connectors()).connectors);
      if (!some.length) return this.say("No channel has a connector with settings yet. Give one a channel: /connectors attach email #support", "error");
      return still() ? this.openPanel(some.length === 1 ? some[0]!.spec() : choosePanel(this.panelHost, "Which connector?", some)) : undefined;
    }

    // The rest is about a channel: the one that's named, or else the open one.
    const words = args.slice(action === "attach" ? 2 : 1);
    let at: { id: number; label: string };
    if (pending?.action === "detach" && sure && args[0] === "yes") at = pending;
    else if (words[0]?.startsWith("#")) {
      const name = normalizeChannel(words.shift()!);
      const found = this.convs.find((x) => x.type === "channel" && x.name === name) ?? (await api.channels()).channels.find((x) => x.name === name);
      if (!found) return this.say(`No channel #${name}. See /channels`, "error");
      at = { id: found.id, label: `#${name}` };
    } else {
      const here = this.parent(this.conversation()) ?? this.conversation();
      if (!here || here.type === "dm") return this.say(`Say which channel: /connectors ${action} ${action === "attach" ? `${first} ` : ""}#channel`, "error");
      at = { id: here.id, label: this.label(here) };
    }
    const name = at.label.startsWith("#") ? `${at.label} ` : ""; // a group has to be open
    const saved = (ch: ConnectorChannel, text: string) => {
      if (this.settingUp === at.id && this.watched) return this.showSetup(ch, at.label);
      const needs = this.needsOf(ch);
      this.say([text, ...(ch.settings.length && (needs.length || ch.guide !== undefined) ? [`Fill it in: /connectors configure ${name}`.trimEnd(), `Step by step: /connectors setup ${name}`.trimEnd()] : []), ...(needs.length ? needs : [`It has all it needs, and tries it now. /connectors shows whether it works.`])].join("\n"));
    };
    switch (action) {
      case "attach": {
        if (words.length) return this.say("Usage: /connectors attach email #support", "error");
        const { channel } = await api.attachConnector(first, at.id);
        return channel.settings.length ? saved(channel, `${channel.connector} is in ${at.label} now.`) : this.say(`${channel.connector} is in ${at.label} now. Once it runs, /connectors set ${name}shows its settings.`);
      }
      case "setup": {
        if (words.length) return this.say("Usage: /connectors setup #support", "error");
        const { channel } = await api.connectorAt(at.id);
        if (!channel.settings.length) return this.say(`${channel.connector} has nothing to set${channel.problem ? "" : ", or it hasn't connected yet"}.`);
        return this.showSetup(channel, at.label);
      }
      case "detach": {
        if (words.length) return this.say("Usage: /connectors detach #support", "error");
        if (!sure) {
          this.connectorChange = { action, ...at };
          return this.say(`Take the connector out of ${at.label}? Its threads stay, but nothing new comes in, and its settings for ${at.label} are gone.\nConfirm with: /connectors yes`);
        }
        const r = await api.detachConnector(at.id);
        return this.say(`${r.name} isn't in ${at.label} anymore.`);
      }
      case "plain": {
        const how = words[0]?.toLowerCase();
        if (words.length > 1 || (how && how !== "on" && how !== "off")) return this.say("Usage: open the channel, then /channels set replies direct, or command", "error");
        const { channel } = how ? await api.setPlain(at.id, how === "on") : await api.connectorAt(at.id);
        if (!channel.plain) return this.say(`Replies can't be direct in ${at.label}: ${channel.connector} only sends what's typed with one of its commands.`, "error");
        const { on, command } = channel.plain;
        return this.say(
          `${repliesText(at.label, on, command)}\nThere's a shorter way now. In ${at.label}: /${name ? "channels" : "groups"} set replies ${on ? "command" : "direct"}`,
        );
      }
      case "set":
      case "unset": {
        const { channel } = await api.connectorAt(at.id);
        const setting = (typed: string) => channel.settings.find((s) => s.name === typed.toLowerCase());
        const unknown = (typed: string) => this.say(`${channel.connector} has no setting “${typed}”. ${channel.settings.length ? `There are: ${channel.settings.map((s) => s.name).join(", ")}` : "It hasn't said which it has: start it first"}`, "error");
        const [typed = ""] = words;
        if (!typed) {
          if (!channel.settings.length) return this.say(`${channel.connector} has no settings${channel.problem ? "" : ", or it hasn't connected yet"}.`);
          return still() ? this.openPanel(connectorPanel(this.panelHost, channel)) : undefined;
        }
        const secretIn = (n: string) => this.say(`Don't type it here: send /connectors set ${name}${n}, and it's asked for, hidden. This one was in your input: better make a new one.`, "error");
        const changes: Record<string, string | null> = {};
        if (action === "unset") {
          for (const w of words) {
            const s = setting(w);
            if (!s) return unknown(w);
            changes[s.name] = null;
          }
          return saved((await api.setConnector(at.id, changes)).channel, `Forgot ${Object.keys(changes).join(", ")} for ${at.label}.`);
        }
        if (typed.includes("=") && !setting(typed)) {
          let last = "";
          for (const w of words) {
            const [, n, v] = /^([a-z][a-z0-9-]*)=(.*)$/i.exec(w) ?? [];
            const s = n ? setting(n) : undefined;
            if (n && !s && !last) return unknown(n);
            if (s?.secret) return secretIn(s.name);
            if (s) changes[(last = s.name)] = v!;
            else if (n && /^[a-z0-9-]+$/i.test(n)) return unknown(n);
            else changes[last] += ` ${w}`;
          }
        } else {
          const s = setting(typed);
          if (!s) return unknown(typed);
          const value = words.slice(1).join(" ");
          if (s.secret) {
            if (value) return secretIn(s.name);
            return this.ask(`${s.name} for ${at.label}: ${s.about}`, async (v) => saved((await api.setConnector(at.id, { [s.name]: v })).channel, `Saved ${s.name} for ${at.label}.`));
          }
          if (!value) return this.say(`${s.name}: ${s.about}\n  now: ${s.value ?? "not set"}\nChange it: /connectors set ${name}${s.name} ${s.example ?? "value"}`);
          changes[s.name] = value;
        }
        return saved((await api.setConnector(at.id, changes)).channel, `Saved ${Object.keys(changes).join(", ")} for ${at.label}.`);
      }
      default:
        return this.say(usage("connectors", true), "error");
    }
  }

  private setPlugins(things: PluginThing[]): void {
    this.plugins = new Map(things.map((t) => [t.name, t]));
    this.changed();
  }

  /** Gets the plugin commands. In the background, and quietly: without them everything else works. `fresh`: as they are right now. */
  private async loadPlugins(fresh = false): Promise<void> {
    this.pluginsAt = this.now();
    try {
      this.setPlugins((await this.deps.api.commands(fresh)).things);
    } catch {
      /* an older server, or no connection */
    }
  }

  private pluginHelp(): (string | [string, string])[] {
    if (!this.plugins.size) return [];
    return ["FROM PLUGINS", ["/post", "share the last answer here"], ...[...this.plugins.values()].flatMap((t): [string, string][] => [[`/${t.name}`, t.about], ...t.actions.map((a): [string, string] => [`  ${a.name}${a.example ? ` ${a.example}` : ""}`, a.hint])])];
  }

  isLoaded(id: number): boolean {
    return this.loaded.has(id);
  }

  /** What bots are thinking or writing in a conversation right now. */
  progressIn(id: number | null): { username: string; text: string; writing: boolean }[] {
    const now = this.now();
    return [...(this.progress.get(id ?? -1) ?? [])].filter(([, p]) => p.until > now).map(([username, { text, writing }]) => ({ username, text, writing }));
  }

  /** The messages that /edit, /delete, /open and /view can pick, newest first. `who`: only theirs. */
  private pickable(what: Numbered, who?: string): Message[] {
    if (what === "open") return (this.messages.get(this.openHome()?.id ?? -1) ?? []).filter((m) => m.threadId && this.shown(m)).reverse();
    const list = this.messages.get(this.current ?? -1) ?? [];
    return list.filter((m) => (what === "view" ? m.file && !m.file.expired && VIEWABLE.test(m.file.contentType) : what === "edit" ? m.kind === "text" && !m.plugin && !m.out && m.username === this.me : m.kind !== "system" && (!who || m.username === who) && this.shown(m))).reverse();
  }

  /** Where the conversations from outside are listed: the open channel, or the one this thread is in. */
  private openHome(): Conversation | undefined {
    const c = this.conversation();
    return this.parent(c) ?? c;
  }

  /** In a thread, its channel's messages aren't on screen: then the numbers for /open come with a list. */
  private openList(text: string): { word: string; items: Suggestion[] } | null {
    const [, word] = /^\/open\s+(\d*)$/i.exec(text) ?? [];
    const home = this.openHome();
    if (word === undefined || !home || home.id === this.current) return null;
    if (!this.loaded.has(home.id) && this.openFrom !== home.id) {
      this.openFrom = home.id;
      void this.load(home.id);
    }
    this.numbers(text); // from now on they stay the same
    const items = this.picks("open").flatMap((m, i): Suggestion[] => (m && String(i + 1).startsWith(word) ? [{ insert: String(i + 1), label: `${i + 1}  ${shortName(m.username)}`, hint: m.body.replace(/^↳ /, "") }] : []));
    return { word, items: items.length === 1 && items[0]!.insert === word ? [] : items.slice(0, 20) };
  }

  /** The same, at the numbers that were shown. Undefined: it was deleted since. */
  private picks(what: Numbered, who?: string): (Message | undefined)[] {
    const now = this.pickable(what, who);
    if (this.numbered?.key !== this.pickKey(what, who)) return now;
    const { ids } = this.numbered;
    const byId = new Map(now.map((m) => [m.id, m]));
    const last = ids.at(-1) ?? Infinity;
    return [...ids.map((id) => byId.get(id)), ...now.filter((m) => m.id < last)]; // older ones were loaded
  }
  private pickKey = (what: string, who?: string) => `${this.current} ${what} ${who ?? ""}`;

  /** While a command that takes one is being typed: the number of each message it can pick, by message id. */
  numbers(text: string): Map<number, number> | null {
    const edit = this.editing === null && /^\/edit(\s+\d*)?$/i.test(text);
    const open = /^\/open(\s+\d*)?$/i.test(text) && this.pickable("open").length > 0;
    const view = !this.deps.web && /^\/(view|img)(\s+\d*)?$/i.test(text);
    const del = this.isAdmin ? /^\/del(?:ete)?(?:\s+(.*))?$/i.exec(text) : null;
    const typed = del && parsePicks((del[1] ?? "").split(/\s+/).filter((a) => !a.startsWith("-")).join(" "));
    if (!edit && !open && !view && (!typed || (typed.who && !typed.who.startsWith("@")))) return (this.numbered = null);
    const name = typed?.who?.slice(1).toLowerCase();
    const what = open ? "open" : view ? "view" : edit ? "edit" : "delete";
    const who = name && this.users.has(name) ? name : undefined;
    const key = this.pickKey(what, who);
    if (this.numbered?.key !== key) this.numbered = { key, ids: this.pickable(what, who).map((m) => m.id) };
    return new Map(this.picks(what, who).flatMap((m, i): [number, number][] => (m ? [[m.id, i + 1]] : [])));
  }

  typingIn(id: number): string[] {
    const t = this.typing.get(id);
    if (!t) return [];
    const now = this.now();
    return [...t].filter(([, until]) => until > now).map(([u]) => u);
  }

  /** "hermes is thinking… · mary is typing…": a bot only types once it's writing its answer. */
  activity(id: number | null): string {
    if (id === null) return "";
    const live = this.progressIn(id);
    const writing = new Set(live.filter((p) => p.writing).map((p) => p.username));
    const busy = [...new Set([...this.typingIn(id), ...live.map((p) => p.username)])];
    const thinks = (u: string) => this.bots.has(u) && !writing.has(u);
    const part = (names: string[], doing: string) => (names.length ? [`${names.slice(0, 3).join(", ")} ${names.length === 1 ? "is" : "are"} ${doing}…`] : []);
    return [...part(busy.filter(thinks), "thinking"), ...part(busy.filter((u) => !thinks(u)), "typing")].join(" · ");
  }

  // ------------------------------------------------------------------ notices

  say(text: string, tone: Notice["tone"] = "info", conversationId = this.current ?? -1, sticky = false, links?: string[]): void {
    if (tone === "error") this.errorsSaid++;
    const list = this.messages.get(conversationId) ?? [];
    // Before the messages have loaded: after the newest one the server told us about, not above them all.
    const afterId = list.at(-1)?.id ?? this.conversation(conversationId)?.lastMessageId ?? 0;
    const notes = this.notices.get(conversationId) ?? [];
    for (const line of text.split("\n")) notes.push({ id: ++this.noticeSeq, afterId, text: line, tone, sticky, ...(links?.length ? { links } : {}) });
    this.notices.set(conversationId, notes.slice(-200));
    this.changed();
  }

  /** A list or help, on a page of its own. Its first line is the title, unless one is given. One line, or an answer to someone who's busy with something else by now: a note. */
  private show(text: string, still: () => boolean, title?: string, sticky = false): void {
    const lines = text.split("\n");
    if (lines.length < 2 || !still()) return this.say(text, "info", undefined, sticky);
    const [, first = "", hint] = title ? [] : (/^(.*?)(?: \(([^()]*)\))?:?$/.exec(lines.shift()!) ?? []);
    this.page = { title: title ?? first, ...(hint ? { hint } : {}), text: lines.join("\n") };
    this.changed();
  }

  /** Whether the person is still where they are now, without having typed, opened or sent anything since. */
  private stillHere(): () => boolean {
    const at = ++this.moves;
    return () => at === this.moves && this.watched;
  }

  /** The open conversation is on screen, and nothing covers it. */
  private get watched(): boolean {
    return this.looking && !this.page && !this.panel && !this.results?.open;
  }

  /** The conversation is on screen again: what came meanwhile is below the "new" divider, and read now. */
  private uncovered(): void {
    const c = this.conversation();
    if (!c || !this.watched) return;
    if (c.unread > 0) this.markers.set(c.id, c.lastReadMessageId);
    if (this.loaded.has(c.id)) this.markRead(c.id);
  }

  /** Hides the notes of the open conversation (Esc, /clear); with keepSticky, only those a new command replaces. */
  hideNotes(keepSticky = false): void {
    const id = this.current ?? -1;
    const notes = this.notices.get(id);
    if (!notes?.length) return;
    this.notices.set(id, keepSticky ? notes.filter((n) => n.sticky) : []);
    this.changed();
  }

  /** Shows a note while `work` runs. */
  async during<T>(text: string, work: () => Promise<T>): Promise<T> {
    const id = this.current ?? -1;
    this.say(text, "info", id);
    const note = this.noticeSeq;
    try {
      return await work();
    } finally {
      this.notices.set(id, (this.notices.get(id) ?? []).filter((n) => n.id !== note));
      this.changed();
    }
  }

  // ------------------------------------------------------------- connection

  setConn(state: ConnState, detail?: string): void {
    this.conn = { state, detail };
    this.changed();
  }

  handleServer(msg: ServerMessage): void {
    switch (msg.type) {
      case "hello":
        return this.onHello(msg);
      case "msg":
        return this.onMessage(msg.message);
      case "conversation": {
        const i = this.convs.findIndex((c) => c.id === msg.conversation.id);
        if (i >= 0) this.convs[i] = msg.conversation;
        else this.convs.push(msg.conversation);
        this.forgetCleared(msg.conversation);
        this.sortConvs();
        if (msg.conversation.archived && !msg.open) {
          // Gone from the list, but not from under someone reading it.
          const { id, parentId } = msg.conversation;
          if (this.current !== id) this.dropArchived();
          else if (this.archiving === id) this.open(parentId!);
          if (this.archiving === id) this.archiving = null;
          return this.changed();
        }
        if (msg.open) this.open(msg.conversation.id);
        else this.changed();
        return;
      }
      case "lines":
        return this.onLines(msg);
      case "theme": // changed in another of my sessions
        if (this.themeNamed(msg.theme)) this.theme = msg.theme;
        return this.changed();
      case "keys":
        this.myKeys = msg.keys;
        return this.changed();
      case "themes":
        this.themes = msg.themes;
        return this.changed();
      case "removed": {
        this.convs = this.convs.filter((c) => c.id !== msg.conversationId);
        this.messages.delete(msg.conversationId);
        this.loaded.delete(msg.conversationId);
        // What came from outside can still be found and opened by everyone in its channel.
        if (!this.closed.delete(msg.conversationId)) this.dropHits((m) => m.conversationId === msg.conversationId);
        if (this.current === msg.conversationId) this.openDefault();
        else this.changed();
        return;
      }
      case "history": {
        if (msg.more) {
          // Missed too much: start that conversation over.
          this.loaded.delete(msg.conversationId);
          this.messages.delete(msg.conversationId);
          if (this.current === msg.conversationId) void this.load(msg.conversationId);
          return this.changed();
        }
        for (const m of msg.messages) this.upsert(m);
        if (this.current === msg.conversationId) this.markRead(msg.conversationId);
        return this.changed();
      }
      case "presence":
        this.users.set(msg.username, msg.presence);
        if (msg.bot) this.bots.add(msg.username);
        else this.bots.delete(msg.username);
        if (msg.presence === "offline") for (const now of [...this.typing.values(), ...this.progress.values()]) now.delete(msg.username);
        return this.changed();
      case "notice":
        return this.say(msg.text, "info", undefined, true);
      case "commands":
        return this.setPlugins(msg.things);
      case "userRemoved":
        this.users.delete(msg.username);
        this.bots.delete(msg.username);
        return this.changed();
      case "typing": {
        let t = this.typing.get(msg.conversationId);
        if (!t) this.typing.set(msg.conversationId, (t = new Map()));
        const ms = msg.outside ? TYPING_OUTSIDE_MS : TYPING_SHOW_MS;
        t.set(msg.username, this.now() + ms);
        setTimeout(() => this.changed(), ms + 50).unref?.();
        return this.changed();
      }
      case "typingEnd":
        this.typing.get(msg.conversationId)?.delete(msg.username);
        return this.changed();
      case "progress": {
        let p = this.progress.get(msg.conversationId);
        if (!p) this.progress.set(msg.conversationId, (p = new Map()));
        const text = msg.text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
        if (text.trim()) {
          p.set(msg.username, { text, writing: msg.writing ?? false, until: this.now() + PROGRESS_SHOW_MS });
          setTimeout(() => this.changed(), PROGRESS_SHOW_MS + 50).unref?.();
        } else {
          p.delete(msg.username);
          this.typing.get(msg.conversationId)?.delete(msg.username); // done, without an answer
        }
        return this.changed();
      }
      case "error":
        return this.say(msg.message, "error");
      case "pong":
        return;
    }
  }

  private onHello(msg: Extract<ServerMessage, { type: "hello" }>) {
    this.me = msg.user.username;
    this.isAdmin = msg.user.isAdmin;
    this.canExport = msg.export !== false;
    this.themes = msg.themes ?? [];
    this.myKeys = msg.keys ?? null;
    this.theme = msg.theme && this.themeNamed(msg.theme) ? msg.theme : DEFAULT_THEME;
    this.users = new Map(msg.users.map((u) => [u.username, u.presence]));
    this.bots = new Set(msg.users.filter((u) => u.bot).map((u) => u.username));
    const ids = new Set(msg.conversations.map((c) => c.id));
    this.convs = msg.conversations;
    this.convs.forEach((c) => this.forgetCleared(c));
    this.sortConvs();
    for (const id of [...this.loaded]) if (!ids.has(id)) (this.loaded.delete(id), this.messages.delete(id));

    if (this.hadHello) {
      // Reconnected: ask for what we missed in every conversation we have loaded.
      const conversations = [...this.loaded].map((id) => {
        const list = this.messages.get(id) ?? [];
        return { conversationId: id, after: list.length ? list[list.length - 1]!.id : 0 };
      });
      if (conversations.length) this.deps.send({ type: "catchup", conversations });
    }
    this.hadHello = true;
    void this.loadPlugins();
    if (this.current !== null && ids.has(this.current)) {
      if (!this.loaded.has(this.current)) void this.load(this.current);
      this.changed();
    } else this.openDefault();

    this.serverVersion = msg.version;
    const mine = this.deps.version;
    // With several servers, an older one shouldn't ask for its older client: that would go back and forth.
    const wanted = (theirs: string, own: string) => isNewer(theirs, own) || (theirs !== own && (this.deps.servers?.list().length ?? 0) < 2);
    const update = mine && msg.version && wanted(msg.version, mine) ? { from: mine, to: msg.version } : null;
    if (update && update.to !== this.update?.to) this.say(`/dev/x ${update.from} → ${update.to} is available. Quit with Ctrl+C, then run:\n  ${updateCommand(this.deps.serverUrl ?? "")}`, "search", undefined, true);
    this.update = update;
    this.changed();
  }

  /** What an admin deleted from a channel (/channels clear) is gone here too, also from search results. */
  private forgetCleared({ id, clearedTo, unread }: Conversation) {
    if (clearedTo) this.dropHits((m) => m.conversationId === id && m.id <= clearedTo);
    const list = this.messages.get(id);
    if (!clearedTo || !list?.some((m) => m.id <= clearedTo)) return;
    this.messages.set(id, list.filter((m) => m.id > clearedTo));
    this.hasMore.set(id, false);
    if (!unread) this.mentioned.delete(id);
    if ((this.markers.get(id) ?? Infinity) < clearedTo) this.markers.delete(id);
  }
  private notCleared = (m: Message) => m.id > (this.conversation(m.conversationId)?.clearedTo ?? 0);

  private upsert(m: Message): boolean {
    if (!this.loaded.has(m.conversationId)) return false;
    const list = this.messages.get(m.conversationId) ?? [];
    const i = list.findIndex((x) => x.id === m.id);
    if (i >= 0) list[i] = m;
    else {
      // Usually appended; keep id order in any case.
      let at = list.length;
      while (at > 0 && list[at - 1]!.id > m.id) at--;
      list.splice(at, 0, m);
    }
    this.messages.set(m.conversationId, list);
    return i < 0;
  }

  private onMessage(m: Message) {
    if (this.loading.has(m.conversationId)) this.arrived.set(m.conversationId, [...(this.arrived.get(m.conversationId) ?? []), m]);
    if (m.editedAt && m.kind === "system") this.dropHits((x) => x.id === m.id); // deleted
    // An edit or deletion of a message that isn't loaded here: nothing to show, and not a new message.
    if (m.editedAt && !this.messages.get(m.conversationId)?.some((x) => x.id === m.id)) return;
    const c = this.conversation(m.conversationId);
    const isNew = this.upsert(m) || (!this.loaded.has(m.conversationId) && m.id > (c?.lastMessageId ?? 0)); // not one that changed
    const lines = m.threadId ? this.lines.get(m.conversationId) : undefined;
    if (lines && (lines.get(m.threadId!)?.messageId ?? 0) < m.id) lines.set(m.threadId!, { unread: true, ...lines.get(m.threadId!), threadId: m.threadId!, messageId: m.id }); // the server says more right after it
    if (!c || !isNew) return this.changed();
    const mine = m.username === this.me;
    if (mine && c.connector?.passing) delete c.connector.passing;
    const isCurrent = m.conversationId === this.current && this.watched;
    c.lastMessageId = Math.max(c.lastMessageId ?? 0, m.id);
    const typing = this.typing.get(m.conversationId);
    typing?.delete(m.username);
    // Their name there may be another one than in the message.
    if (typing && m.outside && !m.outside.how) for (const name of [...typing.keys()]) if (name.endsWith(" ⇄")) typing.delete(name);
    this.progress.get(m.conversationId)?.delete(m.username);
    if (m.kind === "system" || mine) {
      if (mine || isCurrent) c.lastReadMessageId = Math.max(c.lastReadMessageId, m.id);
      return this.changed();
    }
    const mentionable = !m.plugin && !m.out && !m.outside;
    const mentionsMe = mentionable && mentions(m.body, this.me);
    if (isCurrent) {
      c.lastReadMessageId = m.id;
      this.deps.send({ type: "read", conversationId: m.conversationId, messageId: m.id });
    } else {
      c.unread++;
      if (mentionsMe) this.mentioned.add(c.id);
    }
    const level: NotifyLevel = c.notify;
    const wanted = level === "all" || (level === "mentions" && mentionsMe);
    const watching = isCurrent && this.now() - this.lastTyped < IDLE_MS;
    if (wanted && !watching) {
      const where = this.label(c);
      const title = c.type === "dm" ? m.username : `${m.username} in ${where}`;
      this.deps.notify(mentionsMe ? `${title} (mentioned you)` : title, m.file ? `📎 ${m.file.name}` : mentionable || (m.outside && !m.threadId) ? withoutMarks(m.body, !!m.outside || this.bots.has(m.username)) : m.body);
    }
    this.changed();
  }

  private sortConvs() {
    const rank = { channel: 0, group: 1, dm: 2 } as const;
    const top = new Set(this.convs.filter((c) => !c.parentId).map((c) => c.id));
    const threads = this.convs.filter((c) => c.parentId && top.has(c.parentId)).sort((a, b) => Number(!!b.connector?.pinned) - Number(!!a.connector?.pinned) || a.id - b.id);
    // Each thread right below its channel, pinned ones first, then the oldest, so they keep their place.
    this.convs = this.convs
      .filter((c) => !threads.includes(c))
      .sort((a, b) => rank[a.type] - rank[b.type] || this.label(a).localeCompare(this.label(b)))
      .flatMap((c) => [c, ...threads.filter((t) => t.parentId === c.id)]);
  }

  /** Conversations from outside that I only looked at, until the server has taken me out of them. */
  private readonly closed = new Set<number>();

  /** I went on from this one. If I only looked at it, it leaves my list. */
  private passOn(id: number | null): void {
    const c = this.conversation(id);
    if (!c?.connector?.passing || !this.deps.send({ type: "close", conversationId: c.id })) return;
    this.closed.add(c.id);
    this.convs = this.convs.filter((x) => x !== c);
    this.loaded.delete(c.id);
    this.messages.delete(c.id);
  }

  private dropArchived() {
    this.convs = this.convs.filter((c) => !c.archived || c.id === this.current);
  }

  // ------------------------------------------------------------- navigation

  private openDefault() {
    const c = this.convs.find((x) => x.type === "channel" && x.name === "general") ?? this.convs[0];
    if (c) this.open(c.id);
    else {
      this.current = null;
      this.changed();
    }
  }

  open(id: number): void {
    const c = this.conversation(id);
    if (!c) return;
    this.moves++;
    if (this.hit?.conversationId !== id) this.endSearch(); // gone somewhere else
    this.page = null;
    this.panel = null;
    if (this.current !== id) {
      this.cancelAsking();
      this.tellTypingOut("");
      if (c.unread > 0) this.markers.set(id, c.lastReadMessageId);
      else this.markers.delete(id);
    }
    if (c.parentId && c.connector?.linked && this.goingBack !== id && this.current !== id) {
      // Where I was is one step back, also when I had gone back to it myself.
      const trail = this.trail.get(c.parentId) ?? [];
      const from = trail.filter((x) => x === this.current);
      this.trail.set(c.parentId, [...trail.filter((x) => x !== id && x !== this.current), ...from, id].slice(-100));
    }
    this.goingBack = null;
    const before = this.current;
    this.current = id;
    if (before !== id) this.passOn(before);
    this.dropArchived();
    if (this.loaded.has(id)) this.markRead(id);
    else void this.load(id);
    this.changed();
  }

  /** Next/previous conversation in sidebar order. */
  cycle(step: number): void {
    if (!this.convs.length) return;
    const i = this.convs.findIndex((c) => c.id === this.current);
    this.open(this.convs[(i + step + this.convs.length) % this.convs.length]!.id);
  }

  /** Whether the open conversation is on screen. */
  setLooking(looking: boolean): void {
    if (looking === this.looking) return;
    this.looking = looking;
    this.uncovered();
    this.changed();
  }

  private markRead(id: number) {
    if (!this.watched) return;
    const c = this.conversation(id);
    if (!c) return;
    const list = this.messages.get(id) ?? [];
    const last = Math.max(list.length ? list[list.length - 1]!.id : 0, c.lastMessageId ?? 0);
    if (last > c.lastReadMessageId || c.unread || this.lines.get(c.parentId ?? -1)?.get(id)?.unread) this.deps.send({ type: "read", conversationId: id, messageId: last });
    c.lastReadMessageId = Math.max(c.lastReadMessageId, last);
    c.unread = 0;
    this.mentioned.delete(id);
  }

  private load(id: number): Promise<void> {
    const now = this.loading.get(id) ?? this.loadNow(id).finally(() => (this.loading.delete(id), this.arrived.delete(id), this.lineNews.delete(id)));
    this.loading.set(id, now);
    return now;
  }

  private async loadNow(id: number) {
    try {
      const { messages: all, more, lines } = await this.deps.api.history(id, { limit: PAGE });
      if (lines) this.lines.set(id, new Map(lines.map((l) => [l.threadId, l])));
      const messages = all.filter(this.notCleared); // it may have been cleared meanwhile
      this.loaded.add(id);
      this.messages.set(id, messages);
      for (const m of this.arrived.get(id) ?? []) if (this.notCleared(m) && (!m.editedAt || messages.some((x) => x.id === m.id))) this.upsert(m);
      this.hasMore.set(id, more);
      for (const l of this.lineNews.get(id) ?? []) {
        for (const x of l.lines) this.lines.get(id)?.set(x.threadId, x);
        for (const t of l.gone ?? []) this.lines.get(id)?.delete(t);
      }
      if (this.current === id) this.markRead(id);
      this.changed();
    } catch (err) {
      this.say(`Couldn't load history: ${(err as Error).message}`, "error", id);
    }
  }

  /** Loads an older page (scrollback). Returns true if anything was added. */
  async loadOlder(id: number, limit = PAGE): Promise<boolean> {
    if (!this.hasMore.get(id) || this.loadingOlder.has(id)) return false;
    const list = this.messages.get(id) ?? [];
    if (!list.length) return false;
    this.loadingOlder.add(id);
    try {
      const { messages, more } = await this.deps.api.history(id, { before: list[0]!.id, limit });
      this.messages.set(id, [...messages.filter(this.notCleared), ...(this.messages.get(id) ?? [])]);
      this.hasMore.set(id, more && messages.every(this.notCleared));
      this.changed();
      return messages.length > 0;
    } catch (err) {
      this.say(`Couldn't load older messages: ${(err as Error).message}`, "error");
      return false;
    } finally {
      this.loadingOlder.delete(id);
    }
  }

  // ----------------------------------------------------------- settings panels

  private readonly panelHost: PanelHost = ((m: ChatModel): PanelHost => ({
    get api() {
      return m.deps.api;
    },
    get isAdmin() {
      return m.isAdmin;
    },
    get theme() {
      return m.theme;
    },
    get me() {
      return m.me;
    },
    themeNamed: (name) => m.themeNamed(name),
    madeThemes: () => m.themes,
    saveTheme: async (name, t) => {
      m.themes = (await m.deps.api.saveTheme(name, t, false)).themes;
      m.changed();
    },
    keys: () => m.myKeys,
    suggestedKeys: () => m.suggestedKeys(),
    connectorKeys: () => Object.assign({}, ...m.convs.flatMap((c) => (c.connector?.commands ? [m.connectorKeys({ name: c.connector.name, commands: c.connector.commands })] : [])).reverse()),
    changeKeys: (id, keys) => {
      if (!m.deps.send({ type: "keys", ...(id === null ? {} : { conversationId: id }), keys: keys as Record<KeyName, string | null> })) throw new Error("Not connected. Nothing was saved.");
      // The server says the same in a moment
      const scope = String(id ?? "all");
      m.myKeys = { ...m.myKeys, [scope]: Object.fromEntries(Object.entries({ ...m.myKeys?.[scope], ...keys }).filter((e): e is [string, string] => !!e[1])) };
    },
    conversations: () => m.convs.filter((c) => !c.parentId || c.id === m.current),
    servers: () => m.deps.servers ?? null,
    themeNames: () => [...new Set([...Object.keys(THEMES), ...m.themes.map((t) => t.name)])].sort(),
    useTheme: (name) => m.useTheme(name),
    label: (c) => m.label(c),
    here: () => {
      const conv = m.conversation();
      return conv ? { conv, home: m.parent(conv) ?? conv } : null;
    },
    replies: (home) => m.repliesIn(home),
    device: () => m.deps.device ?? null,
    send: (msg) => {
      if (!m.deps.send(msg)) throw new Error("Not connected. Nothing was saved.");
    },
    open: (spec) => m.openPanel(spec),
    guide: (ch, label) => m.showSetup(ch, label),
    pluginGuide: (p) => m.showPluginGuide(p),
  }))(this);

  openPanel(spec: PanelSpec, at?: string): void {
    const panel = new Panel(spec, () => this.changed());
    if (at) panel.goTo(at);
    this.page = null;
    this.settingUp = null;
    this.panel = panel;
    this.moves++;
    this.changed();
    if (!spec.state) return;
    // Whether something works is only known a little later.
    const again = () => {
      const t: unknown = setTimeout(async () => {
        if (this.panel !== panel) return;
        await panel.refresh();
        if (this.panel === panel) again();
      }, SETUP_MS);
      (t as { unref?(): void }).unref?.(); // not in a browser
    };
    again();
  }

  /** Esc in a panel: to where it was opened from. False: something isn't saved yet, and it says so. */
  leavePanel(): boolean {
    const { panel } = this;
    if (!panel) return true;
    if (!panel.mayLeave()) return false;
    if (panel.spec.back) {
      this.doing(panel.spec.back());
      return true;
    }
    this.panel = null;
    this.uncovered();
    this.changed();
    return true;
  }

  /** Enter on a row that opens something, or Tab for the steps. */
  openLink(open: () => unknown): void {
    if (this.panel?.mayLeave()) this.doing(open());
  }
  private doing(work: unknown): void {
    void Promise.resolve(work).catch((err: Error) => {
      this.panel = null;
      this.say(err.message, "error");
    });
  }

  private showPluginGuide(p: PluginInfo): void {
    const fill = p.source ? { fill: () => this.openPanel(pluginPanel(this.panelHost, p)) } : {};
    this.panel = null;
    this.page = { title: `Set up ${p.name}`, hint: `This is what the plugin says. Esc closes it.`, formatted: p.guide!, ...fill };
    this.changed();
  }

  closePage(): void {
    this.page = null;
    this.settingUp = null;
    this.uncovered();
    this.changed();
  }

  // ---------------------------------------------------------------- search

  private endSearch(): void {
    this.results = null;
    this.hit = null;
  }

  /** Esc in the results: back to where /search was typed. */
  closeResults(): void {
    const from = this.results?.from ?? null;
    this.endSearch();
    if (from !== null && from !== this.current) this.open(from);
    else this.uncovered();
    this.changed();
  }

  /** Esc at a result: the list again. */
  backToResults(): void {
    this.hit = null;
    if (this.results) {
      this.results.open = true;
      this.resultsShown++;
    }
    this.changed();
  }

  pickHit(index: number): void {
    if (!this.results) return;
    this.results.index = Math.max(0, Math.min(this.results.hits.length - 1, index));
    this.changed();
  }

  /** Opens a result: its conversation, loaded back to that message. */
  async openHit(index: number): Promise<void> {
    const found = this.results?.hits[index];
    if (!found) return;
    this.results!.index = index;
    this.results!.open = false;
    const { id: messageId, conversationId: id } = found.message;
    const hit: NonNullable<ChatModel["hit"]> = { conversationId: id, messageId, ready: false };
    this.hit = hit;
    const here = () => this.hit === hit; // not if you went somewhere else meanwhile
    this.changed();
    const { parentId, name } = found.conversation;
    if (!this.conversation(id) && parentId && name) {
      // An archived thread isn't in the list: the server brings it.
      this.sendOrSay({ type: "thread", conversationId: parentId, name });
      for (let i = 0; i < 100 && here() && !this.conversation(id); i++) await new Promise((r) => setTimeout(r, 50));
    }
    if (!here()) return;
    const problem = (text: string) => {
      this.hit = null;
      this.backToResults();
      this.say(text, "error");
    };
    if (!this.conversation(id)) return problem("That conversation isn't available anymore.");
    this.open(id);
    if (!this.loaded.has(id)) await this.load(id);
    for (;;) {
      if (!here()) return;
      const list = this.messages.get(id) ?? [];
      if (list.some((m) => m.id === messageId)) break;
      if (!this.loaded.has(id)) return problem("Couldn't load that conversation. Try again.");
      if (list.length >= FAR) return problem(`That message is more than ${FAR} messages back: too far to open here.`);
      if (this.loadingOlder.has(id)) await new Promise((r) => setTimeout(r, 30)); // scrolling did it already
      else if ((list[0]?.id ?? 0) <= messageId || !(await this.loadOlder(id, FAR_PAGE))) return here() ? problem("That message isn't there anymore.") : undefined;
    }
    hit.ready = true;
    this.changed();
  }

  resultsTitle(): string {
    const n = this.results?.hits.length ?? 0;
    return `${n} result${n === 1 ? "" : "s"} for “${this.results?.query ?? ""}”${n === SEARCH_MAX ? " (the newest)" : ""}`;
  }
  hitLabel(h: SearchHit): { where: string; when: string; who: string } {
    const d = new Date(h.message.createdAt);
    const two = (n: number) => String(n).padStart(2, "0");
    const year = d.getFullYear() === new Date(this.now()).getFullYear() ? "" : `${d.getFullYear()}-`;
    return { where: this.label(h.conversation), when: `${year}${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`, who: h.message.username };
  }

  /** Results whose message is gone. */
  private dropHits(gone: (m: Message) => boolean): void {
    const r = this.results;
    if (!r?.hits.some((h) => gone(h.message))) return;
    r.hits = r.hits.filter((h) => !gone(h.message));
    r.index = Math.max(0, Math.min(r.index, r.hits.length - 1));
    if (!r.hits.length) {
      this.endSearch();
      this.uncovered();
    }
  }

  // ----------------------------------------------------------------- input

  /** Call on every keystroke in the input. */
  typed(text: string): void {
    this.moves++;
    if (this.asking) return;
    if (this.page && this.numbers(text)) this.closePage(); // /edit and /delete: their numbers are next to the messages
    if (!/^\/edit\s/i.test(text)) this.editing = null; // gave up on the one picked
    this.lastTyped = this.now();
    this.tellTypingOut(text);
    if (/^\/(?!\/)/.test(text) && this.lastTyped - this.pluginsAt > COMMANDS_MS) void this.loadPlugins();
    if (this.current === null || !text || text.startsWith("/")) return;
    if (this.lastTyped - this.lastTypingSent > TYPING_SEND_MS) {
      this.lastTypingSent = this.lastTyped;
      this.deps.send({ type: "typing", conversationId: this.current });
    }
  }

  setAway(away: boolean): void {
    this.deps.send({ type: "presence", status: away ? "away" : "online" });
  }

  async submit(raw: string): Promise<void> {
    const text = raw.trim();
    const { settingUp } = this;
    if (this.panel && text) {
      this.panel = null; // whoever calls this has asked about changes that aren't saved
      this.uncovered();
    }
    if (this.page && text) this.closePage(); // what it does shows in the conversation, or on a page of its own
    // /connectors setup comes back after each of its commands, also when one asked for a password in between
    if (/^\/connectors? (set|unset) /i.test(text) || this.asking) this.settingUp = settingUp;
    this.moves++;
    if (this.asking) {
      const { done } = this.asking;
      if (!text) return this.cancelAsking();
      this.asking = null;
      this.hideNotes(true);
      this.changed();
      return done(text).catch((err: Error) => this.say(err.message, "error"));
    }
    if (!text) return;
    this.endSearch();
    this.lastTypingSent = 0;
    this.tellTypingOut("");
    if (text.startsWith("/") && !text.startsWith("//")) return this.command(text);
    if (this.current === null) return this.say("No conversation open", "error");
    const body = text.startsWith("//") ? text.slice(1) : raw.replace(/\s+$/, "");
    this.editing = null;
    if (body.length > MAX_BODY) return this.say(`Too long (${body.length}/${MAX_BODY} characters)`, "error");
    if (this.plainHere()) return this.sendPlain(body);
    this.sendHere(this.current, body);
  }

  /** It stays in the chat. */
  private sendHere(conversationId: number, body: string, team = false): void {
    if (!this.deps.send({ type: "send", conversationId, body, ...(team ? { team: true } : {}) })) this.say("Not connected — message not sent", "error");
  }

  async sendGif(conversationId: number, id: string, name: string): Promise<void> {
    await this.during("Getting the GIF from GIPHY…", async () => {
      if (!this.deps.downloadGiphy) throw new Error("GIFs aren't available here");
      return this.deps.api.upload(conversationId, name, await this.deps.downloadGiphy(id));
    });
  }

  /** Puts one of my messages in the input, to change it. */
  startEdit(messageId: number): void {
    const m = this.messages.get(this.current ?? -1)?.find((x) => x.id === messageId && x.kind === "text" && !x.plugin && !x.out && x.username === this.me);
    if (!m) return;
    this.editing = m.id;
    this.emit("draft", `/edit ${m.body}`);
  }

  /** Admins: deletes a message (ask first). */
  deleteMessage(messageId: number): void {
    this.sendOrSay({ type: "delete", messageId });
  }
  private deleteMessages(targets: Message[]): void {
    for (const [i, m] of targets.entries())
      if (!this.deps.send({ type: "delete", messageId: m.id })) return this.say(`Not connected${i ? `: only ${i} of ${targets.length} were deleted` : ""}`, "error");
  }

  private sendOrSay(msg: ClientMessage) {
    if (!this.deps.send(msg)) this.say("Not connected", "error");
  }

  /** /channels info, /users info and the like. */
  private async details(what: string, typed: string, still: () => boolean): Promise<void> {
    const { api } = this.deps;
    const here = this.conversation();
    const home = this.parent(here) ?? here;
    const get = async (title: string, kind: DetailKind, name: string | number): Promise<void> => {
      const { rows } = await this.during("Looking…", () => api.details(kind, name)).catch((err: Error) => {
        throw err.message === "Not found" ? new Error("This server is too old for that: it needs /dev/x 1.6") : err;
      });
      this.show(detailText(rows), still, title);
    };
    const which = (example: string) => this.say(`Which one? Like: /${what}s info ${example}. /${what}s lists them`, "error");
    const unknown = (text: string) => this.say(`${text}. See /${what}s`, "error");
    switch (what) {
      case "channel": {
        if (!typed) return home?.type === "channel" ? get(this.label(home), "conversation", home.id) : which("#general");
        const name = normalizeChannel(typed);
        const found = this.convs.find((c) => c.type === "channel" && c.name === name) ?? (await api.channels()).channels.find((c) => c.name === name);
        return found ? get(`#${name}`, "conversation", found.id) : unknown(`No channel #${name}`);
      }
      case "group": {
        const found = typed ? this.convs.find((c) => c.type === "group" && !c.parentId && c.name?.toLowerCase() === typed.toLowerCase()) : home?.type === "group" ? home : undefined;
        return found ? get(this.label(found), "conversation", found.id) : typed ? unknown(`You're in no private group ${typed}`) : which("website");
      }
      case "thread": {
        if (!typed) return here?.parentId ? get(this.label(here), "conversation", here.id) : which("fix the backup");
        if (!home || home.type === "dm") return this.say("Threads live in channels and groups. Open one first.", "error");
        const { threads } = await api.threads(home.id);
        const starts = threads.filter((t) => t.name.toLowerCase().startsWith(typed.toLowerCase()));
        const found = threads.find((t) => t.name.toLowerCase() === typed.toLowerCase()) ?? (starts.length === 1 ? starts[0] : undefined);
        return found ? get(found.name, "conversation", found.id) : starts.length ? this.say(`Which one? ${starts.slice(0, 5).map((t) => t.name).join(", ")}`, "error") : unknown(`No thread “${typed}” in ${this.label(home)}`);
      }
      case "user": {
        const name = typed ? normalizeUsername(typed) : here?.type === "dm" ? (this.peer(here) ?? this.me) : this.me;
        return get(name, "user", name);
      }
      case "bot": {
        const some = home?.members.filter((u) => this.bots.has(u)) ?? [];
        const name = typed ? normalizeUsername(typed) : some.length === 1 ? some[0]! : this.bots.size === 1 ? [...this.bots][0]! : "";
        return !name ? which("helper") : this.bots.has(name) ? get(name, "user", name) : unknown(`No bot named ${name}`);
      }
      case "plugin":
        return typed ? get(`Plugin ${typed.toLowerCase()}`, "plugin", typed.toLowerCase()) : which("dice");
      case "connector": {
        const name = typed.toLowerCase() || home?.connector?.name;
        return name ? get(`Connector ${name}`, "connector", name) : which("email");
      }
      case "server":
        return this.serverDetails(typed, still);
    }
  }

  private async serverDetails(typed: string, still: () => boolean): Promise<void> {
    const book = this.deps.servers;
    if (typed && !book) return this.say("From here only the server you're on: /servers info", "error");
    const { serverUrl, version } = this.deps;
    const at = book?.info(typed) ?? { name: serverUrl ? new URL(serverUrl).host : "This server", serverUrl: serverUrl ?? "", username: this.me, api: this.deps.api, state: this.conn.state };
    const client: DetailRow[] = [
      { heading: "FROM HERE" },
      ...(at.serverUrl ? [{ name: "connects to", text: at.serverUrl }] : []),
      { name: "connection", text: at.state },
      ...(at.username ? [{ name: "signed in as", text: at.username }] : []),
      ...(version ? [{ name: "your client", text: clientText(this.deps) }] : []),
    ];
    if (!at.api) return this.show(detailText([...client, { name: "more", text: `sign in first: /servers login ${at.name}` }]), still, at.name);
    const from = at.api;
    const t0 = Date.now();
    const { rows } = await this.during("Looking…", () =>
      from.details("server").catch(async (err: Error): Promise<{ rows: DetailRow[] }> => {
        if (err.message !== "Not found") throw err;
        const i = await from.info(); // an older server
        return { rows: [{ name: "version", text: `${i.version} (there's more to see from 1.6 on)` }, { name: "SSO", text: i.sso ? "yes" : "no" }, { name: "SSH", text: i.ssh ? `port ${i.ssh.port}` : "off" }, { name: "biggest file", text: `${Math.round(i.maxUploadBytes / 1048576)} MB` }] };
      }),
    );
    this.show(detailText([...rows, ...client, { name: "answered in", text: `${Date.now() - t0} ms` }]), still, at.name);
  }

  private async botList(): Promise<string> {
    if (!this.bots.size) return this.isAdmin ? "No bots yet. Make one with /bots create name" : "No bots yet. An admin can add one.";
    const dot = { online: "●", away: "◐", offline: "○" };
    const title = `${this.bots.size} bot${this.bots.size === 1 ? "" : "s"} (/dm @name tries one, /bots help: more):`;
    if (!this.isAdmin) return [title, ...[...this.bots].sort().map((b) => `${dot[this.users.get(b) ?? "offline"]} ${b}`)].join("\n");
    const { bots } = await this.deps.api.bots();
    return [
      title,
      ...bots.map((b) => `${dot[b.presence]} ${b.username.padEnd(14)} in ${b.conversations}${b.readsAll ? `, reads all of ${b.readsAll}` : ""}${b.presence === "offline" ? `, last seen ${b.lastSeenAt ? formatTime(b.lastSeenAt) : "never"}` : ""}`),
    ].join("\n");
  }

  private ask(label: string, done: (value: string) => Promise<void>): void {
    this.asking = { label, done };
    this.say(`${label}\nPaste or type it below. It stays hidden, and isn't a message. Enter saves it; Esc cancels.`);
  }

  cancelAsking(): void {
    if (!this.asking) return;
    this.asking = null;
    this.say("Cancelled. Nothing was saved.");
  }

  /** Who may use a plugin's commands. */
  private accessLines(p: PluginInfo): string[] {
    const who = (a: PluginAccess) => (a.everyone ? "everyone" : [...(a.admins ? ["admins"] : []), ...a.users.map((u) => `@${u}`)].join(", ") || "nobody");
    const all = p.access?.find((a) => a.command === null);
    return [`${p.name}: ${all ? who(all) : "everyone"}`, ...(p.access ?? []).filter((a) => a.command !== null).map((a) => `    /${a.command}: ${who(a)}`)];
  }

  /** What an admin has to decide about a plugin from GitHub. */
  private approval(a: PluginApproval): void {
    this.pluginChange = { action: "approve", name: a.name, id: a.id };
    const short = (sha: string) => sha.slice(0, 7);
    const n = (x: number, what: string) => `${x} ${what}${x === 1 ? "" : "s"}`;
    const more = a.added && [...a.added.hosts.map((h) => `web access to ${h}`), ...a.added.settings.map((s) => `the setting ${s}`), ...(a.added.identity ? ["THE SSO IDENTITY of everyone who uses it"] : [])];
    const c = a.changes;
    const title = { install: `Install the plugin ${a.name}?`, update: `Update ${a.name}, from ${short(a.from ?? "")} to ${short(a.sha)}?`, rollback: `Put ${a.name} back from ${short(a.from ?? "")} to ${short(a.sha)}?` }[a.kind];
    this.say(
      [
        title,
        ...(more?.length ? ["⚠ IT ASKS FOR MORE THAN BEFORE:", ...more.map((m) => `    ${m}`)] : []),
        `  ${a.about}`,
        `  from     https://github.com/${a.repo}${a.ref ? `/tree/${a.ref}` : ""}${a.private ? " (private)" : ""}`,
        `  commit   ${a.sha}`,
        `           ${a.date.slice(0, 10)} ${a.message}`,
        `  code     ${n(a.files, "file")}, ${formatBytes(a.bytes)}`,
        ...(c
          ? [
              `Changes: ${c.url}`,
              ...(c.rewritten ? ["    ⚠ The old version isn't part of its history anymore: it was rewritten."] : []),
              ...c.commits.map((x) => `    ${x.sha} ${x.message}`),
              ...(c.total > c.commits.length ? [`    and ${c.total - c.commits.length} more`] : []),
              ...(c.files.length ? [`    ${n(c.fileCount, "file")}: ${c.files.join(", ")}${c.fileCount > c.files.length ? ", …" : ""}`] : []),
            ]
          : []),
        "What it gets:",
        `    web       ${a.hosts.length ? a.hosts.join(", ") : "no access"}`,
        ...(a.settings.length ? a.settings.map((s, i) => `    ${i ? "        " : "settings"}  ${s.name}${s.required ? "" : " (optional)"}: ${s.about}`) : ["    settings  none"]),
        a.identity ? "    people    ⚠ the username AND THE SSO IDENTITY (issuer and subject) of everyone who uses it" : "    people    the username of who uses it",
        "It can send all of that, and what's typed in its commands, to those web addresses. Only install code you trust.",
        "Confirm with: /plugins yes",
      ].join("\n"),
    );
  }

  private needs(p: PluginInfo): string[] {
    return (p.source?.settings ?? []).filter((s) => s.required && !s.set).map((s) => `It needs ${s.name} (${s.about}): /plugins set ${p.name} ${s.name}`);
  }

  private pluginRow(p: PluginInfo): string[] {
    const s = p.source;
    const state = !p.enabled ? "○ off" : p.problem ? "✗" : "●";
    return [
      `${state} ${p.name}   ${p.url}${p.ms === undefined ? "" : `   answers in ${p.ms} ms`}`,
      ...(p.problem ? [`    ${p.problem}`] : []),
      `    ${p.commands.length ? p.commands.map((c) => `/${c}`).join(" ") : "no commands yet"}`,
      ...(s ? [`    commit ${s.sha.slice(0, 7)}; web: ${s.hosts.join(", ") || "no access"}${s.identity ? "; knows people's SSO identity" : ""}`] : []),
      ...(s?.settings.length ? [`    settings: ${s.settings.map((x) => `${x.name} ${x.set ? "✓" : x.required ? "missing" : "not set"}`).join(", ")}`] : []),
      ...(p.access?.length ? this.accessLines(p).map((l) => (l.startsWith(" ") ? l : `    only for ${l.slice(p.name.length + 2)}`)).filter((l) => l !== "    only for everyone") : []),
      ...(p.links?.length ? [`    links: also ${p.links.join(", ")}`] : []),
      ...this.pluginConflicts(p),
    ];
  }
  private pluginConflicts = (p: PluginInfo): string[] => p.conflicts.map((c) => `    can't have /${c.name}: ${c.owner ? `the plugin ${c.owner} has it` : "it's the chat's own"}`);

  /** /plugins, for admins. */
  private async manageSettings(args: string[], sure: boolean, still: () => boolean): Promise<void> {
    const { api } = this.deps;
    const pending = this.keepFiles;
    this.keepFiles = null;
    const row = (s: ServerSetting) => `${s.name.padEnd(19)} ${s.secret ? (s.set ? "set (hidden)" : "not set") : `${s.value ?? "not set"}${s.set || s.value === null ? "" : " (default)"}`}`;
    const [action, typed = ""] = args;
    const save = async (name: ServerSetting["name"], value: string | null) => {
      const { setting, notes } = await this.during("Saving…", () => api.setSetting(name, value));
      this.say([row(setting), ...notes].join("\n"));
    };
    if (action === "yes") return pending ? save("keep-files", pending) : this.say("Nothing to confirm. See /settings", "error");
    if (action === "list") {
      const spec = await rootPanel(this.panelHost);
      return still() ? this.openPanel(spec) : undefined;
    }
    if (action === "server") {
      const spec = await serverPanel(this.panelHost);
      return still() ? this.openPanel(spec) : undefined;
    }
    const def = serverSettings.find((s) => s.name === typed.toLowerCase());
    if (!def) return this.say(`No setting “${typed}”. There are: ${serverSettings.map((s) => s.name).join(", ")}`, "error");
    const { name, about, secret } = def;
    if (action === "unset") return save(name, null);
    const value = args.slice(2).join(" ");
    if (secret) {
      if (value) return this.say(`Don't type it here: send /settings set ${name}, and it's asked for, hidden. This one was in your input: better make a new one.`, "error");
      return this.ask(`${name}: ${about}`, (v) => save(name, v));
    }
    if (!value) {
      const now = (await api.settings()).settings.find((s) => s.name === name);
      return this.say([`${name}: ${about}`, `  now: ${now?.value ?? "not set"}`, `Change it: /settings set ${name} ${def.example}`].join("\n"));
    }
    const days = name === "keep-files" ? parseInt(value, 10) : 0;
    if (days > 0 && !sure) {
      this.keepFiles = value;
      return this.say(`Delete every uploaded file, in all conversations, once it's older than ${days} day${days === 1 ? "" : "s"}? That includes those already here, and can't be undone.\nConfirm with: /settings yes`);
    }
    return save(name, value);
  }

  private async managePlugins(args: string[], sure: boolean, still: () => boolean): Promise<void> {
    let [action = "", name = ""] = args.map((a) => a.toLowerCase());
    const pending = this.pluginChange;
    this.pluginChange = null;
    const api = this.deps.api;
    if (action === "yes" && pending?.action === "approve") {
      const { plugin } = await this.during(`Starting ${pending.name}…`, () => api.approvePlugin(pending.id));
      return this.say([`Done: ${plugin.name} is at commit ${plugin.source!.sha.slice(0, 7)}.`, ...this.needs(plugin), ...(this.needs(plugin).length ? [] : this.pluginRow(plugin))].join("\n"));
    }
    if (sure && ["install", "update", "rollback"].includes(action)) return this.say("-y doesn't work here: you need to see what it asks for before you say yes. Leave out the -y.", "error");
    if (action === "list") {
      const { plugins } = await this.during("Asking each plugin…", () => api.adminPlugins());
      if (!plugins.length) return this.say("No plugins yet. Connect a running app with /plugins connect name address, or install one from GitHub with /plugins install address");
      return this.show(["Plugins (/plugins help: what you can do):", ...plugins.flatMap((p) => this.pluginRow(p))].join("\n"), still);
    }
    const secret = (s: string) =>
      ["Its secret, shown only now (double-click selects it):", s, this.deps.serverUrl ? `How to write a plugin, also for an AI to read:\n${new URL("/docs/plugins", this.deps.serverUrl).href}` : "How to write a plugin: the install page, then “Plugin docs”."].join("\n");
    // The server keeps asking it, and tells us. Servers before 1.17 don't.
    const then = (name: string, watching?: boolean) => (watching ? `I'll tell you here as soon as ${name} answers, for the next 10 minutes.` : `Then: /plugins refresh ${name}`);
    const confirmed = action === "yes";
    if (confirmed) {
      if (!pending || pending.action === "approve") return this.say("Nothing to confirm. See /plugins help", "error");
      ({ action, name } = pending);
    } else if (action === "secret" || action === "delete") {
      if (!(await api.adminPlugins(true)).plugins.some((p) => p.name === name)) return this.say(`No plugin named ${name}. See /plugins`, "error");
      const what = action === "secret" ? `Make a new secret for ${name}? Its commands stop working until it uses the new one.` : `Delete the plugin ${name}? Its commands are gone, and other plugins can take their names.`;
      if (!sure) {
        this.pluginChange = { action, name };
        return this.say(`${what}\nConfirm with: /plugins yes`);
      }
    }
    switch (action) {
      case "add":
      case "address": {
        const url = args[2];
        if (!url || args.length > 3) return this.say(`Usage: /plugins ${action === "add" ? "connect" : "address"} ${name || "dice"} http://dice:8080`, "error");
        if (action === "add") {
          const r = await api.addPlugin(name, url);
          return this.say(`Give ${r.name} this secret and start it. ${then(r.name, r.watching)}\n${secret(r.secret)}`, "info", undefined, true);
        }
        const { plugin } = await this.during("Asking it…", () => api.adminPlugin(name, "address", url));
        return this.say(this.pluginRow(plugin!).join("\n"));
      }
      case "secret": {
        const r = await api.adminPlugin(name, "secret");
        if (!r.secret) return this.say(`${name} has a new secret. Nothing to do for you.`);
        return this.say(`New secret for ${name}. Give it to the app. ${then(name, r.watching)}\n${secret(r.secret!)}`, "info", undefined, true);
      }
      case "install": {
        const url = args[1]!;
        if (args.length > 3 || (args[2] && args[2].toLowerCase() !== "private")) return this.say("Usage: /plugins install https://github.com/someone/weather   (for a private repository, add: private)", "error");
        const get = async (token?: string) => this.approval((await this.during("Getting it from GitHub…", () => api.installPlugin(url, token))).approval);
        return args[2] ? this.ask(`A GitHub token for ${url}. Make one at https://github.com/settings/personal-access-tokens that can only read that repository (Contents: read-only).`, get) : get();
      }
      case "update":
      case "rollback": {
        const { approval } = await this.during("Asking GitHub…", () => api.changePlugin(name, action as "update" | "rollback"));
        return approval ? this.approval(approval) : this.say(`${name} is up to date.`);
      }
      case "token":
        if (args.length > 2) return this.say(`Don't type the token here: send /plugins github-token ${name}, and it's asked for, hidden. This one was in your input: better make a new one.`, "error");
        return this.ask(`A GitHub token for ${name}'s repository (Contents: read-only).`, async (value) => {
          await api.pluginToken(name, value);
          this.say(`Saved the token for ${name}.`);
        });
      case "setup":
      case "set":
      case "unset": {
        const setting = args[2]?.toUpperCase();
        if (!name) {
          const some = pluginChoices(this.panelHost, (await api.adminPlugins(true)).plugins);
          if (!some.length) return this.say("No plugins yet. See /plugins help", "error");
          return still() ? this.openPanel(some.length === 1 ? some[0]!.spec() : choosePanel(this.panelHost, "Which plugin?", some)) : undefined;
        }
        const p = (await api.adminPlugins(true)).plugins.find((x) => x.name === name);
        if (!p) return this.say(`No plugin named ${name}. See /plugins`, "error");
        if (action === "setup" || (action === "set" && !setting)) {
          if (action === "setup" && p.guide) return still() ? this.showPluginGuide(p) : undefined;
          return still() ? this.openPanel(pluginPanel(this.panelHost, p)) : undefined;
        }
        if (!p.source) return this.say(`${name} runs at ${p.url}, so its settings are there.`, "error");
        const s = p.source.settings.find((x) => x.name === setting);
        if (!s) {
          const text = p.source.settings.length ? [`Settings of ${name}:`, ...p.source.settings.map((x) => `  ${x.name}  ${x.about} (${x.set ? "set" : x.required ? "missing" : "optional, not set"})`), `Change one with: /plugins set ${name} ${p.source.settings[0]!.name}`].join("\n") : `${name} has no settings.`;
          return setting ? this.say(text, "error") : this.show(text, still);
        }
        const typed = args.slice(3).join(" ");
        if (typed && s.secret !== false) return this.say(`Don't type the value here: send /plugins set ${name} ${s.name}, and it's asked for, hidden. This one was in your input: better make a new one.`, "error");
        const save = async (value: string | null) => {
          const { plugin } = await this.during("Saving…", () => api.setPlugin(name, s.name, value));
          this.say([`${value === null ? "Forgot" : "Saved"} ${s.name} for ${name}.`, ...(this.needs(plugin).length ? this.needs(plugin) : this.pluginRow(plugin))].join("\n"));
        };
        if (action === "set" && s.secret === false)
          return typed ? save(typed) : this.say(`${s.name}: ${s.about}\n  now: ${s.value ?? "not set"}\nChange it: /plugins set ${name} ${s.name} ${s.choices ? s.choices.join(", or ") : "value"}`);
        return action === "unset" ? save(null) : this.ask(`${s.name} for ${name}: ${s.about}`, save);
      }
      case "access": {
        if (args.length > 2) {
          // "@admins" is someone's name, "admins" is every admin.
          const { plugin } = await api.pluginAccess(name, args.slice(2).map((a) => a.replace(/,$/, "")).filter(Boolean));
          return this.say(this.accessLines(plugin).join("\n"));
        }
        const { plugins } = await api.adminPlugins(true);
        const some = name ? plugins.filter((p) => p.name === name || [name.slice(1), `${name.slice(1)}s`].some((c) => name.startsWith("/") && p.commands.includes(c))) : plugins;
        if (some[0]?.name === name) return still() ? this.openPanel(pluginPanel(this.panelHost, some[0]), "access") : undefined;
        if (!some.length) return this.say(name ? `No plugin or command ${name}. See /plugins` : "No plugins yet.", "error");
        return this.show(["Who can use plugins' commands:", ...some.flatMap((p) => this.accessLines(p)), "Change it with: /plugins access /command @mary @tom, or admins, or everyone. A plugin's name instead of /command: all its commands."].join("\n"), still);
      }
      case "links": {
        const typed = args.slice(2).flatMap((a) => a.split(",")).filter(Boolean);
        const none = typed.length === 1 && typed[0]!.toLowerCase() === "none";
        // "Allow" adds to what it may send already.
        let p = (await api.adminPlugins(true)).plugins.find((x) => x.name === name);
        if (p && typed.length) p = (await api.pluginLinks(name, none ? [] : [...(p.links ?? []), ...typed])).plugin;
        if (!p) return this.say(name ? `No plugin named ${name}. See /plugins` : "Usage: /plugins allow-links portal rustdesk", "error");
        const now = p.links ?? [];
        return this.say(
          [
            `${p.name} may send links that start with: ${["http", "https", ...now].join(", ")}`,
            ...(typed.length ? [] : [`Allow another: /plugins allow-links ${p.name} ${now.includes("rustdesk") ? "vnc" : "rustdesk"}${now.length ? `\nTake them all back: /plugins allow-links ${p.name} none` : ""}`]),
            ...(now.length ? ["They open a program on people's own devices, so allow only what you know. Not every terminal can open them: see “Links” in the plugin docs."] : []),
          ].join("\n"),
        );
      }
      case "rename": {
        const to = args[2]?.toLowerCase();
        if (!to || args.length > 3) return this.say(`Usage: /plugins rename ${name || "dice"} games`, "error");
        const r = await api.renamePlugin(name, to);
        return this.say(`${name} is now called ${r.name}. Its commands and its secret stay the same.`);
      }
      case "delete":
        await api.adminPlugin(name, "delete");
        return this.say(`Deleted the plugin ${name}.`);
      case "check": {
        const { plugin, added, removed } = await this.during("Asking it…", () => api.adminPlugin(name, "check"));
        const n = plugin!.commands.length;
        if (plugin!.problem) return this.say(`${name}: ${plugin!.problem}${n ? `. It keeps its ${n} command${n === 1 ? "" : "s"}` : ""}`, "error");
        const list = (what: string, names?: string[]) => (names?.length ? [`${names.length} ${what}: ${names.map((c) => `/${c}`).join(", ")}`] : []);
        const news = [...list("new", added), ...list("gone", removed)];
        return this.say([`${name}: ${n} command${n === 1 ? "" : "s"}${plugin!.enabled ? "" : ", but it's off"}, ${news.join(", ") || "no new ones"}`, ...this.pluginConflicts(plugin!)].join("\n"));
      }
      case "on":
      case "off": {
        const { plugin } = await this.during("Asking it…", () => api.adminPlugin(name, action as "on" | "off"));
        return this.say(this.pluginRow(plugin!).join("\n"));
      }
      default:
        return this.say(usage("plugins", true), "error");
    }
  }

  /** A command that isn't ours: the server knows whether a plugin has it. */
  private async plugin(typed: string, rest: string, still: () => boolean): Promise<void> {
    const id = this.current ?? -1;
    const find = () => pluginName(typed, this.plugins);
    let thing = find() ?? typed;
    this.answers.delete(id); // /post is about what's on screen, also when this one fails
    const unknown = () => this.say(`Unknown command /${thing}. Try /help`, "error", id);
    if (!/^[a-z][a-z0-9]{1,23}$/.test(thing)) return unknown();
    const asked = () => (this.plugins.has(thing) ? resolvePlugin(thing, this.plugins.get(thing)!, rest) : null);
    let ask = asked();
    if (!ask || ("answer" in ask && ask.unknown)) {
      // Perhaps it's new.
      await this.during(`/${thing}…`, () => this.loadPlugins(true));
      thing = find() ?? typed;
      ask = asked();
    }
    if (ask && "answer" in ask) return ask.error ? this.say(ask.answer, "error", id) : this.show(ask.answer, still, `/${thing}: what it can do`);
    if (!ask) {
      // Not in our list. The server still knows it if its plugin is down, and then says so.
      const first = /^\S*/.exec(rest)![0];
      ask = { action: first && first.toLowerCase() !== "list" ? first : null, text: rest.slice(first.length).trim() };
    }
    const { action, text } = ask;
    if (text.length > MAX_BODY) return this.say(`Too long (limit ${MAX_BODY} characters)`, "error", id);
    try {
      const a = await this.during(`/${thing}…`, () => this.deps.api.runCommand(thing, action, text));
      if (id >= 0) this.answers.set(id, a.answer);
      this.say(`From ${a.plugin}, only you see this${a.private ? " (private: /post can't share it)" : id >= 0 ? " (/post shares it here)" : ""}:`, "info", id);
      const answer = [a.text, ...a.links.map((l) => (l.label ? `${l.label}: ${l.url}` : l.url))].join("\n");
      const links = a.links.map((l) => l.url).filter(schemeOf);
      this.say(answer, "answer", id, false, links);
      if (this.isAdmin && a.leftOut?.length) this.say(`Left out: ${a.leftOut.join(", ")} links, which ${a.plugin} may not send. To change that: /plugins allow-links ${a.plugin}`, "info", id);
      // A longer one is easier to read on a page. The note stays below it, for /post and for later.
      const page = { text: answer, answer: true, links };
      if (still() && textRows(page, 70).length > SHORT) {
        this.page = { title: `From ${a.plugin}`, hint: a.private ? "Only you see this. It's private: /post can't share it." : id >= 0 ? "Only you see this. /post shares it." : "Only you see this.", ...page };
        this.changed();
      }
    } catch (err) {
      // Servers without plugins say 404 too.
      if ((err as ApiError).status === 404) return unknown();
      this.say((err as Error).message, "error", id);
    }
  }

  private async command(text: string): Promise<void> {
    let [typed, ...words] = text.slice(1).trim().split(/\s+/);
    let typedRest = text.slice(1 + typed!.length).trim();
    const isYes = (a: string) => /^(-y|--yes)$/i.test(a);
    const cmdWord = typed!.toLowerCase();
    const sure = (ASKS.test(cmdWord) || (/^(channel|group)s?$/.test(cmdWord) && words.find((a) => !isYes(a))?.toLowerCase() === "set")) && words.some(isYes);
    if (sure) typedRest = (words = words.filter((a) => !isYes(a))).join(" ");
    const line = resolve({ cmd: cmdWord, args: words, rest: typedRest }, this.isAdmin);
    const c = this.conversation();
    const needConv = (): Conversation | never => {
      if (!c) throw new Error("No conversation open");
      return c;
    };
    this.channels = null;
    this.threads = null;
    this.pluginList = null;
    this.connectorList = null;
    this.openFrom = null;
    this.hideNotes(true); // each command replaces the notes of the one before
    const still = this.stillHere();
    if ("answer" in line) return line.error ? this.say(line.answer, "error") : this.show(line.answer, still, `/${cmdWord}: what you can do`);
    const { cmd, args, rest } = line;
    const clearing = this.clearing;
    this.clearing = null;
    const connectorAsk = this.connectorAsk;
    this.connectorAsk = null;
    const plainAsk = this.plainAsk;
    this.plainAsk = null;
    try {
      switch (cmd) {
        case "q":
        case "quit":
        case "exit":
          this.emit("quit");
          return;
        case "help":
        case "?": {
          const more = [...this.connectorHelp(), ...this.pluginHelp()];
          const rows = this.deps.web ? webHelp(this.isAdmin, more, this.canExport) : appHelp(this.isAdmin, !!this.deps.servers, more, this.canExport);
          this.show(asLines(rows).join("\n"), still, "Commands and keys");
          if (this.page && "text" in this.page) this.page.rows = rows;
          return;
        }
        case "clear":
          return this.hideNotes();
        case "team": {
          const conv = needConv();
          if (!conv.connector?.linked) return this.say("Nobody outside is in this conversation, so just write it", "error");
          if (!rest) return this.say("Usage: /team text   (only the people here see it)", "error");
          if (rest.length > MAX_BODY) return this.say(`Too long (${rest.length}/${MAX_BODY} characters)`, "error");
          return this.sendHere(conv.id, rest, true);
        }
        case "yes":
          if (!plainAsk || plainAsk.conversationId !== this.current) return this.say("Nothing to confirm", "error");
          if (!this.plainHere()) return this.say("Replies aren't direct here anymore. Nothing was sent.", "error");
          return await this.sendPlain(plainAsk.text, true);
        case "dm":
        case "msg": {
          if (!args[0]) return this.say("Usage: /dm @user", "error");
          return this.sendOrSay({ type: "dm", username: normalizeUsername(args[0]) });
        }
        case "themes":
          return await this.manageThemes(args, still);
        case "theme": {
          const name = args[0]?.toLowerCase();
          if (!name) return this.show(["Themes (/theme name):", ...[...Object.entries(THEMES).map(([n, t]) => [n, t.about]), ...this.themes.map((t) => [t.name, t.theme.about])].map(([n = "", about]) => `${n === this.theme ? "✓" : " "} ${n.padEnd(14)} ${about}`), "Make your own: /themes create sunset amber title=#ff8800"].join("\n"), still);
          if (!this.themeNamed(name)) return this.say(`No theme "${name}". Try: ${[...Object.keys(THEMES), ...this.themes.map((t) => t.name)].join(", ")}`, "error");
          this.useTheme(name);
          return this.say(`Theme: ${name}`);
        }
        case "create":
        case "join":
        case "j": {
          if (!args[0]) return this.say(`Usage: /${cmd} #channel`, "error");
          const name = normalizeChannel(args[0]);
          const existing = this.convs.find((x) => x.type === "channel" && x.name === name);
          if (existing) return this.open(existing.id);
          return this.sendOrSay({ type: "join", name });
        }
        case "channels": {
          const { channels } = await this.deps.api.channels();
          return this.show(
            ["Channels (/channels join #name, /channels create #name):", ...channels.map((ch) => `  ${ch.joined ? "✓" : " "} #${ch.name.padEnd(20)} ${String(ch.members).padStart(3)} members${ch.online === undefined ? "" : `, ${ch.online} online`}${ch.topic ? `  ${ch.topic}` : ""}`)].join("\n"),
            still,
          );
        }
        case "servers":
        case "server": {
          const book = this.deps.servers;
          if (!book) return this.say(`This ${this.deps.web ? "app" : "SSH session"} belongs to one server. Open the other one's address instead.`, "error");
          const [action, name = "", to = ""] = args;
          if (action === "next") return book.next();
          if (action === "all") return book.toggleAll();
          if (action === "configure") return this.openPanel(serversPanel(this.panelHost));
          if (action === "remove") return this.say(await book.remove(name));
          if (action === "rename") return to ? this.say(book.rename(name, to)) : this.say("Usage: /servers rename devx.internal work", "error");
          if (action === "login") return book.login(name);
          if (action === "add") return book.add(name);
          if (action === "sync") return this.say(await this.during("Looking…", () => book.sync(name)));
          if (action === "yes") return this.say(book.yes());
          if (action) return book.open(name);
          const list = book.list();
          const pad = Math.max(...list.map((s) => s.name.length));
          return this.show(
            [
              "Servers (/servers next, /servers all; their keys: /keys):",
              ...list.map((s) => `  ${s.current ? "✓" : " "} ${s.name.padEnd(pad)}  ${s.signedIn ? `${s.username ?? ""}${s.online ? "" : ", offline"}` : "signed out"}${s.unread ? `, ${s.unread} unread` : ""}${s.host === s.name ? "" : `  ${s.host}`}${s.version ? `  v${s.version}` : ""}`),
              ...(this.deps.version ? ["", `Your client: ${clientText(this.deps)}. It's the same one for all of them.`] : []),
            ].join("\n"),
            still,
          );
        }
        case "key":
          return await this.manageKeys(args, still);
        case "thinginfo":
          return await this.details(args[0] ?? "", args.slice(1).join(" "), still);
        case "groups": {
          const groups = this.convs.filter((x) => x.type === "group" && !x.parentId);
          if (!groups.length) return this.say("You're in no private groups yet. Start one: /groups create website @mary");
          return this.show(["Your private groups (/groups create name @user):", ...groups.map((g) => `  ${g.name}   ${g.members.join(", ")}`)].join("\n"), still);
        }
        case "open": {
          const conv = needConv();
          if (rest && !/^\d+$/.test(rest)) return await this.command(`/threads open ${rest}`);
          const from = this.openHome();
          if (from && !this.loaded.has(from.id)) await this.load(from.id);
          const line = this.picks("open")[rest ? Number(rest) - 1 : 0];
          if (!line) {
            return this.say(rest && this.pickable("open").length ? `There's no number ${rest} here. Type /open and a space to see the numbers; PgUp loads older messages.` : `Nothing came in from outside in ${this.label(from ?? conv)}. /threads lists its threads`, "error");
          }
          return await this.openThread(line.threadId!);
        }
        case "next": {
          const home = this.openHome();
          if (!home || !this.connector) return this.say("/next is for channels where email or another chat comes in", "error");
          if (rest) return this.say("Usage: /next. A certain one: /open 2", "error");
          return void (await this.openNext(home, still));
        }
        case "previous":
        case "prev": {
          const home = this.openHome();
          if (!home || !this.connector) return this.say("/previous is for channels where email or another chat comes in", "error");
          if (rest) return this.say("Usage: /previous. A certain one: /open 2", "error");
          return await this.openPrevious(home, still);
        }
        case "openthread": {
          const conv = needConv();
          const home = this.parent(conv) ?? conv;
          if (home.type === "dm") return this.say("Threads live in channels and groups. Open one first.", "error");
          const { threads } = await this.deps.api.threads(home.id);
          const found = threads.find((t) => t.name.toLowerCase() === rest.toLowerCase());
          if (!found) return this.say(`No thread “${rest}” in ${this.label(home)}. /threads lists them. To start it: /threads create ${rest}`, "error");
          return this.sendOrSay({ type: "thread", conversationId: home.id, name: found.name });
        }
        case "thread":
        case "threads": {
          const conv = needConv();
          const home = this.parent(conv) ?? conv;
          if (home.type === "dm") return this.say("Threads live in channels and groups. Open one first.", "error");
          if (rest) return this.sendOrSay({ type: "thread", conversationId: home.id, name: rest });
          const { threads } = await this.deps.api.threads(home.id);
          if (!threads.length) return this.say(`No threads in ${this.label(home)} yet. Start one: /threads create fix the backup`);
          const row = (t: (typeof threads)[number]) => `  ${t.joined && !t.archived ? "✓" : " "} ${t.name}   ${t.messages} message${t.messages === 1 ? "" : "s"}${t.lastMessageAt ? `, ${formatTime(t.lastMessageAt)}` : ""}${t.assignee ? `, ${t.assignee}` : ""}${t.pinned ? ", pinned" : ""}`;
          const open = threads.filter((t) => !t.archived);
          const archived = threads.filter((t) => t.archived);
          return this.show(
            [
              `Threads in ${this.label(home)} (/threads open name, ✓ in your list):`,
              ...open.map(row),
              ...(archived.length ? ["Archived (writing in one reopens it):", ...archived.slice(0, 20).map(row), ...(archived.length > 20 ? [`  and ${archived.length - 20} older: /search finds what's in them`] : [])] : []),
            ].join("\n"),
            still,
          );
        }
        case "archive": {
          const conv = needConv();
          if (!conv.parentId) return this.say("Only threads can be archived. Open one first, see /threads", "error");
          if (conv.archived) return this.say("It's archived already. Write something to reopen it.");
          const home = this.parent(conv);
          const next = rest.toLowerCase() === "next";
          if (rest && !next) return this.say("Usage: /archive, or /archive next", "error");
          if (next && (!home || !conv.connector?.linked)) return this.say("/archive next is for conversations from outside, like emails. Only /archive works here.", "error");
          if (!next) this.archiving = conv.id;
          this.sendOrSay({ type: "archive", conversationId: conv.id });
          if (!next || (await this.openNext(home!, still)) || this.current !== conv.id) return;
          this.open(home!.id);
          return this.say(`Archived. Nothing unread is left in ${this.label(home!)}.`);
        }
        case "new":
        case "group": {
          const members = args.filter((a) => a.startsWith("@")).map(normalizeUsername);
          const name = args.filter((a) => !a.startsWith("@")).join(" ").trim();
          if (!name) return this.say("Usage: /groups create name @user   e.g. /groups create website @mary", "error");
          return this.sendOrSay({ type: "group", name, usernames: members });
        }
        case "invite":
        case "add": {
          const conv = needConv();
          const names = args.map(normalizeUsername).filter(Boolean);
          if (!names.length) return this.say("Usage: /invite @user [@user…]", "error");
          return this.sendOrSay({ type: "invite", conversationId: conv.id, usernames: names });
        }
        case "edit": {
          const conv = needConv();
          const mine = this.picks("edit");
          // A number picks one; after that (or after a plain /edit), what's sent is the new text.
          if (!rest || (this.editing === null && /^\d+$/.test(rest))) {
            const picked = mine[rest ? Number(rest) - 1 : 0];
            if (!picked) return this.say(rest && mine.length ? `There's no number ${rest} here. Type /edit and a space to see the numbers; PgUp loads older messages.` : "You have no message here to edit", "error");
            this.editing = picked.id;
            this.emit("draft", `/edit ${picked.body}`);
            return;
          }
          if (rest.length > MAX_BODY) return this.say(`Too long (${rest.length}/${MAX_BODY} characters)`, "error");
          const target = mine.find((m) => m?.id === this.editing) ?? this.pickable("edit")[0];
          this.editing = null;
          if (!target) return this.say("You have no message here to edit", "error");
          return this.sendOrSay({ type: "edit", messageId: target.id, body: rest });
        }
        case "delete":
        case "del": {
          if (!this.isAdmin) return this.say("Only admins can delete messages. You can fix your last one with /edit", "error");
          const list = (this.messages.get(needConv().id) ?? []).filter((m) => m.kind !== "system");
          if (args[0] === "yes") {
            const targets = list.filter((m) => this.deleting.includes(m.id));
            this.deleting = [];
            if (!targets.length) return this.say("Nothing to delete. Pick a message first: /delete 3", "error");
            return this.deleteMessages(targets);
          }
          this.deleting = [];
          const picked = parsePicks(rest);
          if (!picked) return this.say("Expected numbers, like /delete 3 or /delete 1 2 3, or someone's: /delete @user 1 2. Nothing was deleted.", "error");
          if (!args[0]) return this.say("Which one? Type /delete and a space: the numbers show next to the messages. Then /delete 3, /delete 1 2 3, or /delete @user 2", "error");
          const who = picked.who ? normalizeUsername(picked.who) : "";
          const ns = picked.ns.length ? picked.ns : [1];
          const theirs = this.picks("delete", who || undefined);
          const from = who ? ` from ${who}` : "";
          if (!theirs.length) return this.say(`No messages${from} here`, "error");
          // All or nothing: a wrong number may mean that the others are wrong too.
          const missing = ns.filter((n) => !theirs[n - 1]);
          if (missing.length) return this.say(`There's no number ${missing.join(", ")}${from} here, so nothing was deleted. PgUp loads older messages.`, "error");
          const targets = ns.map((n) => theirs[n - 1]!).sort((a, b) => a.id - b.id);
          if (sure) return this.deleteMessages(targets);
          this.deleting = targets.map((m) => m.id);
          const one = targets.length === 1;
          const preview = (m: Message) => {
            const text = m.file ? `📎 ${m.file.name}` : m.body.replace(/\s+/g, " ");
            return `  ${formatTime(m.createdAt)} ${m.username}: ${text.length > 120 ? text.slice(0, 119) + "…" : text}`;
          };
          return this.say(
            [
              `Delete ${one ? "this message" : `these ${targets.length} messages`} for everyone? It can't be undone.`,
              ...targets.map(preview),
              `/delete yes  deletes ${one ? "it" : "them"}`,
              ...(one ? [`/delete ${who ? `@${who} ` : ""}${ns[0]! + 1}  picks the one before`] : []),
            ].join("\n"),
          );
        }
        case "users": {
          if (!this.isAdmin) return this.show(this.everyone(), still);
          const { users } = await this.deps.api.adminUsers();
          const dot = { online: "●", away: "◐", offline: "○" };
          const row = (u: AdminUser) => {
            const seen = u.presence !== "offline" ? u.presence : u.lastSeenAt ? formatTime(u.lastSeenAt) : "never";
            const tags = [u.isAdmin && "admin", u.sso && "sso", u.state === "invited" && "invited", u.keys && `${u.keys} ssh`].filter(Boolean).join(" ");
            return `${dot[u.presence]} ${u.username.padEnd(14)} ${seen.padEnd(11)} ${String(u.devices).padStart(2)} dev  ${tags}`.trimEnd();
          };
          return this.show([`${users.length} account${users.length === 1 ? "" : "s"} (/users help: what you can do):`, ...users.map(row)].join("\n"), still);
        }
        case "user": {
          if (!this.isAdmin) return this.say("Only admins can manage accounts", "error");
          let action = args[0]?.toLowerCase();
          let username = args[1] ? normalizeUsername(args[1]) : "";
          const pending = this.userChange;
          this.userChange = null;
          if (action === "yes") {
            if (!pending) return this.say("Nothing to confirm. See /users help", "error");
            ({ action, username } = pending);
          } else if (!action || !username) return action ? this.say(usage("users", true), "error") : this.show(usage("users", true), still, "/users: what you can do");
          else if (action === "reset" || action === "promote" || action === "delete") {
            if (!this.users.has(username)) return this.say(`No user named ${username}`, "error");
            const what = {
              reset: `Reset ${username}? Their password stops working, all their devices are signed out and their SSH keys are removed.`,
              promote: `Make ${username} an admin? They can then delete messages and manage accounts, yours included.`,
              delete: `Delete ${username}'s account? It can't be undone. Their messages stay, without their name. If they can still use SSO, also block them there.`,
            }[action];
            if (!sure) {
              this.userChange = { action, username };
              return this.say(`${what}\nConfirm with: /users yes`);
            }
          }
          const invite = (code: string) =>
            [`Invite code for ${username}: ${code}`, "It works once, for 7 days. Only you see this: send it to them.", `They start devx${this.deps.serverUrl ? `, with the server ${this.deps.serverUrl}` : ""}, and use the code as their password.`].join("\n");
          switch (action) {
            case "add": {
              const r = await this.deps.api.adminAddUser(username);
              return this.say(`Created ${username}.\n${invite(r.invite)}`, "info", undefined, true);
            }
            case "reset": {
              const r = await this.deps.api.adminUser(username, "reset");
              return this.say(`Reset ${username}: devices signed out, SSH keys removed.\n${invite(r.invite!)}`, "info", undefined, true);
            }
            case "signout": {
              const r = await this.deps.api.adminUser(username, "signout");
              return this.say(`Signed out ${r.devices} device${r.devices === 1 ? "" : "s"} of ${username}. They can sign in again, and their SSH keys still work (/users reset removes those).`);
            }
            case "promote":
            case "demote":
              await this.deps.api.adminUser(username, action);
              return this.say(`${username} is ${action === "promote" ? "now an admin" : "no longer an admin"}.`);
            case "delete":
              await this.deps.api.adminUser(username, "delete");
              return this.say(`Deleted ${username}'s account.`);
            default:
              return this.say(usage("users", true), "error");
          }
        }
        case "bot": {
          let action = args[0]?.toLowerCase() ?? "";
          let name = args[1] ? normalizeUsername(args[1]) : "";
          let here = this.current;
          const pending = this.botChange;
          this.botChange = null;
          const confirmed = action === "yes";
          if (confirmed) {
            if (!pending) return this.say("Nothing to confirm. See /bots help", "error");
            ({ action, name, conversationId: here } = pending);
          }
          if (action === "list") return this.show(await this.botList(), still);
          if (!action || !name) return action ? this.say(usage("bots", this.isAdmin), "error") : this.show(usage("bots", this.isAdmin), still, "/bots: what you can do");
          if ((action === "all" || action === "mentions") && this.conversation(here)?.parentId) return this.say("In a thread a bot always gets every message. /bots remove takes it out.", "error");
          if (action !== "remove" && !this.isAdmin) return this.say("Only admins can do that. You can use /bots and /bots remove", "error");
          if (action !== "add" && !this.bots.has(name)) return this.say(`No bot named ${name}. See /bots`, "error");
          if (!confirmed && !sure && (action === "all" || action === "token" || action === "delete")) {
            const conv = needConv();
            this.botChange = { action, name, conversationId: conv.id };
            const what = {
              all: `Let ${name} read every new message in ${this.label(conv)} and its threads? If it uses a cloud AI, they are all sent there. Everyone here is told.`,
              token: `Make a new token for ${name}? The bot is disconnected until it uses the new one.`,
              delete: `Delete the bot ${name}? It can't be undone. Its messages stay, without its name.`,
            }[action];
            return this.say(`${what}\nConfirm with: /bots yes`);
          }
          const token = (t: string) => [`Its token, shown only now (double-click selects it):`, t, this.deps.serverUrl ? `How to connect it, also for an AI to read:\n${new URL("/docs", this.deps.serverUrl).href}` : "How to connect it: the install page, then “Bot docs”."].join("\n");
          switch (action) {
            case "add": {
              const r = await this.deps.api.addBot(name);
              return this.say(`Created the bot ${name}. Try it with /dm @${name}, or bring it in with /invite @${name}.\n${token(r.token)}`, "info", undefined, true);
            }
            case "token":
              return this.say(`New token for ${name}.\n${token((await this.deps.api.newBotToken(name)).token)}`, "info", undefined, true);
            case "delete":
              await this.deps.api.deleteBot(name);
              return this.say(`Deleted the bot ${name}.`);
            case "all":
            case "mentions":
              if (here === null) needConv();
              await this.deps.api.setBotAccess(name, here!, action === "all");
              return this.say(`${name} ${action === "all" ? "reads every new message here" : "only gets messages with @" + name + " here"}.`);
            case "remove":
              await this.deps.api.removeBot(name, needConv().id);
              return;
            default:
              return this.say(usage("bots", this.isAdmin), "error");
          }
        }
        case "post": {
          const conv = needConv();
          const answer = this.answers.get(conv.id);
          if (!answer) return this.say(`Nothing to post here. Use a plugin's command first${this.plugins.size ? `, like /${[...this.plugins.keys()][0]}` : ""}: /post then shares its answer with everyone in ${this.label(conv)}`, "error");
          if (rest) return this.say("Nothing goes after /post: it shares the last answer as it is", "error");
          this.answers.delete(conv.id);
          try {
            await this.deps.api.postAnswer(answer, conv.id);
          } catch (err) {
            if ((err as ApiError).status !== 410) this.answers.set(conv.id, answer); // try again
            throw err;
          }
          return;
        }
        case "ssh": {
          const s = await this.deps.api.sshCode().catch((err: ApiError) => {
            throw err.status === 404 ? new Error("This server is too old for that: it needs /dev/x 1.0") : err;
          });
          return this.show(
            [
              "On the other machine (it has to be connected to Pangolin too):",
              `  ${s.command}`,
              `Then type this code, within ${s.minutes} minutes:`,
              `  ${s.code}`,
              ...(s.fingerprint ? ["The first time, ssh asks if you trust this server. Its fingerprint:", `  ${s.fingerprint}`] : []),
              "It works once, and that machine is signed out when you disconnect.",
            ].join("\n"),
            still,
            "Sign in over SSH",
            true,
          );
        }
        case "export": {
          if (!this.isAdmin) return this.say("Only admins can use /export", "error");
          const what = rest.toLowerCase();
          if (!this.canExport && what !== "undo") return this.say("/export is turned off on this server", "error");
          if (what && what !== "yes" && what !== "undo") return this.say("Usage: /export, then /export yes or /export undo", "error");
          const old = (err: ApiError) => {
            throw err.status === 404 || err.status === 401 ? new Error("This server is too old for that: it needs /dev/x 1.0") : err;
          };
          if (what === "undo") {
            await this.deps.api.stopExport().catch(old);
            return this.say("This server isn't moving. Everything works as before, and the code is dead.");
          }
          const { moving, to } = await this.deps.api.exportStatus().catch(old);
          if (to) return this.say(`Everything was moved to ${to}. To use this server again anyway: /export undo. What's written then stays here.`);
          if (!what)
            return this.say(
              moving
                ? "This server is read-only, because it's moving.\nA new code, if you lost it: /export yes\nStop it, and go on here: /export undo"
                : "This moves everything to a new /dev/x server: accounts, messages, files, settings, bots, plugins and connectors.\nFrom then on this server is read-only for everyone, and its email connector stops. Nothing is deleted, and /export undo turns it back on.\nStart the new server first. Then: /export yes",
            );
          const { code } = await this.deps.api.startExport();
          return this.show(
            [
              "This server is read-only now. On your computer:",
              "1. Start devx and add the new server: /servers add",
              "2. It asks for its setup code: that's in its log.",
              "3. Then type this server's address:",
              `  ${this.deps.serverUrl ?? "the one you use now"}`,
              "   and this code:",
              `  ${code}`,
              "Whoever has the code can read everything here, so don't share it. It's dead after the import.",
              "Lost it? /export yes makes a new one. Changed your mind? /export undo",
            ].join("\n"),
            still,
            "Move to a new server",
          );
        }
        case "changelog": {
          const markdown = await this.during("Loading…", () => this.deps.api.changelog());
          this.page = { title: "What changed in each version", markdown };
          return this.changed();
        }
        case "setting":
          return await this.manageSettings(args, sure, still);
        case "plugin":
          return await this.managePlugins(args, sure, still);
        case "connector":
          return await this.manageConnectors(args, sure, still);
        case "clearchannel": {
          if (args.some(isYes)) return this.say("-y doesn't work here: this deletes everything, so you're always asked. Leave out the -y.", "error");
          if (args.length > 1) return this.say("One channel at a time: /channels clear #name", "error");
          const name = normalizeChannel(args[0]!);
          const channel = this.convs.find((x) => x.type === "channel" && x.name === name) ?? (await this.deps.api.channels()).channels.find((x) => x.name === name);
          if (!channel) return this.say(`No channel #${name}. See /channels`, "error");
          const n = await this.deps.api.clearChannel(channel.id);
          if (!n.messages && !n.threads) return this.say(`#${name} is already empty.`);
          this.botsHere = null;
          this.clearing = { id: channel.id, name };
          return this.say(`Delete everything in #${name}, for everyone: ${amount(n)}?\nNothing stays in their place, and this can't be undone. The channel keeps its members, topic and settings.\nConfirm with: /channels yes`);
        }
        case "configure": {
          const [what, ...words] = args;
          const typed = words.join(" ");
          if (what === "users" || what === "bots") {
            if (!this.isAdmin) return this.say("Only admins can change that", "error");
            const name = typed ? normalizeUsername(typed) : "";
            if (what === "bots") {
              if (name && !this.bots.has(name)) return this.say(`No bot named ${name}. See /bots`, "error");
              const spec = botsPanel(this.panelHost, name || undefined);
              return spec.rows.length ? this.openPanel(spec) : this.say(`${name || "No bot"} is in no channel or group of yours. Bring it into one with /invite @${name || "helper"}`, "error");
            }
            const { users } = await this.deps.api.adminUsers();
            if (name && !users.some((u) => u.username === name)) return this.say(`No user named ${name}. See /users`, "error");
            return still() ? this.openPanel(usersPanel(this.panelHost, users), name || undefined) : undefined;
          }
          // "/channels configure bots all" is as with "set"
          if (/^(bots|replies)(\s|$)/i.test(typed)) return await this.command(`/${what}s set ${sure ? "-y " : ""}${typed}`);
          const named = what === "channel" ? normalizeChannel(typed) : typed.toLowerCase();
          const conv = typed ? this.convs.find((c) => c.type === what && !c.parentId && c.name?.toLowerCase() === named) : needConv();
          if (!conv) return this.say(`You aren't in a ${what} ${what === "channel" ? "#" : ""}${named}${what === "channel" ? `. Join it first: /join #${named}` : ""}`, "error");
          if (what === "thread" && !conv.parentId) return this.say("Open the thread first. /threads lists them", "error");
          return this.openPanel(chatPanel(this.panelHost, { conv, home: this.parent(conv) ?? conv }));
        }
        case "set": {
          const pending = this.botsHere;
          this.botsHere = null;
          if (args[0] === "yes" && clearing) {
            const n = await this.during(`Clearing #${clearing.name}…`, () => this.deps.api.clearChannel(clearing.id, true));
            return this.say(`#${clearing.name} is empty: ${amount(n)} deleted.`);
          }
          if (args[0] === "yes") {
            if (pending === null) return this.say("Nothing to confirm. See /channels help", "error");
            await this.deps.api.setBotMode(pending, "all");
            return;
          }
          const conv = needConv();
          if (!args.length) return this.openPanel(chatPanel(this.panelHost, { conv, home: this.parent(conv) ?? conv }));
          if (args[0]?.toLowerCase() === "replies") return await this.setReplies(conv, args.slice(1));
          if (conv.type === "dm" || conv.parentId) return this.say(`In a ${conv.type === "dm" ? "dm" : "thread"} a bot always gets every message. This is for channels and groups.`, "error");
          const cmds = `/${conv.type}s`;
          const modes: Record<BotMode, string> = { all: "bots get every message", mentions: "bots only get messages with their @name", auto: "every message while one person is here, then only those with their @name" };
          const mode = args[1]?.toLowerCase() as BotMode | undefined;
          if (args[0] === "bots" && !mode) {
            const set = conv.bots === "all" || conv.bots === "mentions" ? conv.bots : "auto";
            const now = conv.members.some((u) => this.bots.has(u)) ? `\nRight now: ${conv.botsRead ? "a bot gets every message" : "only messages with their @name"}.` : "";
            return this.say(`${this.label(conv)}, bots: ${set} (${modes[set]})${now}${this.isAdmin ? `\nChange it with ${cmds} set bots all, mentions or auto` : ""}`);
          }
          if (args[0]!.startsWith("#")) return this.say(`This is about the one that's open. Open it first: /join ${args[0]}`, "error");
          if (args[0]!.toLowerCase() !== "bots" || !Object.hasOwn(modes, mode!) || args.length > 2) return this.say(`Usage: ${cmds} set bots all, mentions or auto${this.replies ? `\nor: ${cmds} set replies direct, or command` : ""}`, "error");
          if (!this.isAdmin) return this.say("Only admins can change what bots read.", "error");
          if (mode === "all" && !sure) {
            this.botsHere = conv.id;
            return this.say(`Let bots read every new message in ${this.label(conv)} and its threads, also bots invited later? If one uses a cloud AI, they are all sent there. Everyone here is told.\nConfirm with: ${cmds} yes`);
          }
          await this.deps.api.setBotMode(conv.id, mode!);
          return;
        }
        case "leave":
        case "part":
          return this.sendOrSay({ type: "leave", conversationId: needConv().id });
        case "rename":
          if (!rest) return this.say("Usage: /rename <new name>", "error");
          return this.sendOrSay({ type: "rename", conversationId: needConv().id, name: rest });
        case "topic":
          return this.sendOrSay({ type: "topic", conversationId: needConv().id, topic: rest });
        case "mute":
        case "unmute": {
          const conv = needConv();
          const level: NotifyLevel = cmd === "unmute" || conv.notify === "mute" ? "all" : "mute";
          this.sendOrSay({ type: "notify", conversationId: conv.id, level });
          return this.say(level === "mute" ? `Muted ${this.label(conv)}` : `Notifications on for ${this.label(conv)}`);
        }
        case "notify": {
          const conv = needConv();
          const level = args[0] as NotifyLevel;
          if (!args.length) return this.openPanel(notifyPanel(this.panelHost), String(conv.id));
          if (!notifyLevels.includes(level)) return this.say(`Notifications for ${this.label(conv)}: ${conv.notify}. Change with /notify all|mentions|mute`);
          this.sendOrSay({ type: "notify", conversationId: conv.id, level });
          return this.say(`Notifications for ${this.label(conv)}: ${level}`);
        }
        case "who":
        case "members": {
          const conv = needConv();
          return this.show([`Members of ${this.label(conv)} (everyone: /users):`, ...this.roster(conv.members)].join("\n"), still);
        }
        case "people":
        case "online":
          return this.show(this.everyone(), still);
        case "gif":
        case "giphy": {
          const conv = needConv();
          const gif = rest && parseGiphy(rest);
          if (gif) return await this.sendGif(conv.id, gif.id, gif.name);
          if (!rest || /^https?:\/\//i.test(rest)) return this.say("Usage: /gif <words>, or /gif <GIPHY link>", "error");
          const { gifs } = await this.during("Asking GIPHY…", () => this.deps.api.searchGifs(rest));
          if (!gifs.length) return this.say(`GIPHY has nothing for “${rest}”`, "error");
          this.emit("gifs", { query: rest, gifs, conversationId: conv.id });
          return;
        }
        case "upload":
        case "up": {
          const conv = needConv();
          if (!this.deps.localFiles) return this.say("/upload isn't available in SSH mode (the files would be the server's). Use the devx client.", "error");
          if (!rest) return this.say("Usage: /upload <path>", "error");
          let file = rest.replace(/^(["'])(.*)\1$/, "$2");
          if (file === "~" || file.startsWith("~/") || file.startsWith("~\\")) file = path.join(os.homedir(), file.slice(1));
          file = path.resolve(file);
          let st: fs.Stats;
          try {
            st = fs.statSync(file);
          } catch {
            return this.say(`No such file: ${file}`, "error");
          }
          if (!st.isFile()) return this.say(`Not a file: ${file}`, "error");
          await this.during(`Uploading ${path.basename(file)} (${formatBytes(st.size)})…`, () => this.deps.api.upload(conv.id, path.basename(file), file));
          return;
        }
        case "paste": {
          const conv = needConv();
          if (!this.deps.clipboard || !this.deps.readClipboardImage) return this.say("/paste needs a local clipboard (not available over SSH)", "error");
          const png = await this.during("Reading the clipboard…", this.deps.readClipboardImage);
          if (!png) return this.say("No image on the clipboard", "error");
          const d = new Date();
          const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
          await this.during(`Uploading clipboard image (${formatBytes(png.length)})…`, () => this.deps.api.upload(conv.id, `paste-${stamp}.png`, png));
          return;
        }
        case "view":
        case "img": {
          needConv();
          const n = Math.max(1, Number(args[0] ?? 1) || 1);
          const target = this.picks("view")[n - 1];
          if (!target?.file) return this.say(this.pickable("view").length ? `There's no image ${n} here. Type /view and a space to see the numbers; PgUp loads older messages.` : "No PNG, JPEG or GIF images in this conversation (that are loaded)", "error");
          this.emit("view", target.file);
          return;
        }
        case "search":
        case "find":
        case "s": {
          if (!rest) return this.say("Usage: /search <words>   (/search here <words> for this conversation only)", "error");
          const here = args[0] === "here";
          const q = here ? rest.slice(4).trim() : rest;
          const { hits } = await this.deps.api.search(q, here ? c?.id : undefined);
          if (!hits.length) return this.say(`No results for “${q}”`, "search");
          this.hit = null;
          this.results = { query: q, hits, index: 0, open: true, from: this.current };
          this.resultsShown++;
          return this.changed();
        }
        default:
          // Where a connector is, its commands go before those of plugins.
          if (await this.runConnector(cmd, rest, connectorAsk)) return;
          return await this.plugin(cmd, rest, still);
      }
    } catch (err) {
      this.say((err as Error).message, "error");
    }
  }
}
