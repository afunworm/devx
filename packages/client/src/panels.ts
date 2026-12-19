// What's in the settings panels: yours, a conversation's, the server's, a plugin's and a connector's.
import { botModes, KEY_COMMAND, keyNames, notifyLevels, serverSettings, type BotMode, type ClientMessage, type ConnectorChannel, type Conversation, type KeyMap, type KeyName, type NotifyLevel, type PluginAccess, type PluginInfo, type SavedTheme, type ServerSetting, type Theme } from "@devx/protocol";
import type { Api } from "./api.js";
import { leavesTooEarly } from "./keys.js";
import type { Field, PanelRow, PanelSpec } from "./panel.js";
import { changeTheme, COLORS } from "./themes.js";

/** What these need of the chat. */
export interface PanelHost {
  api: Api;
  isAdmin: boolean;
  theme: string;
  me: string;
  themeNames(): string[];
  themeNamed(name: string): Theme | undefined;
  /** The ones made here, with who made them. */
  madeThemes(): SavedTheme[];
  saveTheme(name: string, theme: Theme): Promise<void>;
  /** My keys. Null: the server is too old for them. */
  keys(): KeyMap | null;
  /** What a key does here without one of mine, and who says so. */
  suggestedKeys(): Partial<Record<KeyName, { command: string; by: string; everywhere?: boolean }>>;
  changeKeys(conversationId: number | null, keys: Partial<Record<KeyName, string | null>>): void;
  /** My channels, groups and dms. */
  conversations(): Conversation[];
  /** Null: this client belongs to one server. */
  servers(): { list(): { name: string; host: string }[]; rename(name: string, to: string): string } | null;
  useTheme(name: string): void;
  label(c: Conversation): string;
  /** The open conversation, and the channel or group it's in or is. */
  here(): { conv: Conversation; home: Conversation } | null;
  replies(): { command: string; direct: boolean } | null;
  /** Throws if there's no connection. */
  send(msg: ClientMessage): void;
  open(spec: PanelSpec): void;
  guide(ch: ConnectorChannel, label: string): void;
  pluginGuide(p: PluginInfo): void;
}

const only = "only admins can change this";
const missing = (list: { name: string; required?: boolean; set: boolean; off?: boolean }[]) => list.filter((s) => s.required && !s.set && !s.off).map((s) => s.name);

/** Saves them one after the other, so that it's known which ones worked. */
const oneByOne = async (changes: Record<string, string | null>, done: (name: string) => void, save: (name: string, value: string | null) => unknown, order = Object.keys(changes)) => {
  const notes: string[] = [];
  for (const name of order.filter((n) => n in changes)) {
    const said = await save(name, changes[name]!);
    if (Array.isArray(said)) notes.push(...(said as string[]));
    done(name);
  }
  return [...new Set(notes)];
};

// ------------------------------------------------------------ a conversation

function chatFields(h: PanelHost, at: NonNullable<ReturnType<PanelHost["here"]>>): Field[] {
  const { conv, home } = at;
  const locked = h.isAdmin ? {} : { locked: only };
  const replies = h.replies();
  return [
    { name: "notifications", about: `when ${h.label(conv)} notifies you: every message, only those that mention you, or none`, value: conv.notify, choices: notifyLevels },
    ...(home.type === "dm"
      ? []
      : [
          { name: "topic", about: `shown next to ${h.label(home)}, for everyone there`, value: home.topic ?? "", example: "what it's for" },
          { name: "bots", about: `what bots read there. all: every message. mentions: only those with their @name. auto: every message while only one person is there${home.botsRead ? ". Right now a bot gets every message" : ""}`, value: (botModes as readonly string[]).includes(home.bots ?? "") ? home.bots! : "auto", choices: botModes, ...locked },
          ...(replies ? [{ name: "replies", about: `direct: what you write in a conversation from outside goes out as it is. command: only /${replies.command} sends`, value: replies.direct ? "direct" : "command", choices: ["command", "direct"], ...locked }] : []),
        ]),
  ];
}
const chatCheck = (h: PanelHost, home: Conversation) => (c: Record<string, string | null>) =>
  c.bots === "all" ? `Bots then get every new message in ${h.label(home)} and its threads, also bots invited later. If one uses a cloud AI, they are all sent there. Everyone there is told.` : null;

const saveChat = (h: PanelHost, { conv, home }: NonNullable<ReturnType<PanelHost["here"]>>) => async (name: string, value: string | null) => {
  if (name === "notifications") h.send({ type: "notify", conversationId: conv.id, level: (value ?? "all") as NotifyLevel });
  else if (name === "topic") h.send({ type: "topic", conversationId: home.id, topic: value ?? "" });
  else if (name === "bots") await h.api.setBotMode(home.id, (value ?? "auto") as BotMode);
  else if (name === "replies") await h.api.setPlain(home.id, value === "direct");
};

export function chatPanel(h: PanelHost, at: NonNullable<ReturnType<PanelHost["here"]>>): PanelSpec {
  return {
    title: `Settings of ${h.label(at.home)}`,
    rows: chatFields(h, at).map((field) => ({ field })),
    check: chatCheck(h, at.home),
    save: (changes, done) => oneByOne(changes, done, saveChat(h, at)),
  };
}

/** /notify: all of them in one place. */
export function notifyPanel(h: PanelHost): PanelSpec {
  return {
    title: "Notifications",
    rows: h.conversations().map((c) => ({ field: { name: String(c.id), label: h.label(c), about: `when ${h.label(c)} notifies you: every message, only those that mention you, or none`, value: c.notify, choices: notifyLevels } })),
    save: (changes, done) => oneByOne(changes, done, (id, level) => h.send({ type: "notify", conversationId: Number(id), level: (level ?? "all") as NotifyLevel })),
  };
}

// -------------------------------------------------------------------- keys

/** "markread" is enough. */
function keyCommand(typed: string): string {
  const c = /^off$/i.test(typed) ? "off" : typed.split(/\s*&&\s*/).map((x) => (x.startsWith("/") ? x : `/${x}`)).join(" && ");
  const early = leavesTooEarly(c);
  if (early) throw new Error(`${early} goes to another conversation, so it has to be the last one`);
  if (!KEY_COMMAND.test(c)) throw new Error(`“${typed.slice(0, 40)}” isn't a command. A key takes one like /next, or: off`);
  return c;
}

/** Without this row it would look forgotten. */
const F11: PanelRow = { field: { name: "all F11", label: "F11", about: "full screen, in your terminal and your browser", value: "", fallback: "full screen", locked: "they keep this key for themselves, so it can't have a command" } };
/** What else these do, for who has several servers. */
const SERVER_KEYS: Partial<Record<KeyName, string>> = { F10: "goes to the next server", F12: "shows all servers in the sidebar, or one" };

/** /keys configure */
export function keysPanel(h: PanelHost): PanelSpec {
  const mine = h.keys() ?? {};
  const at = h.here();
  const home = at?.home;
  const suggested = h.suggestedKeys();
  const fields = (scope: string, about: (key: KeyName) => string, fallback: (key: KeyName) => string | undefined): PanelRow[] =>
    keyNames.map((key) => {
      const usual = fallback(key);
      return { field: { name: `${scope} ${key}`, label: key, command: true, about: about(key), value: mine[scope]?.[key] ?? "", example: "/markread, or: off", ...(usual ? { fallback: usual } : {}) } };
    });
  return {
    title: "Keys",
    rows: [
      { heading: "Everywhere" },
      ...fields(
        "all",
        (key) => `the command that ${key} runs in every conversation. ${SERVER_KEYS[key] ? `With several servers it ${SERVER_KEYS[key]}, unless you put something else here` : "Several, one after the other: /markread && /archive next. One that needs more text, or goes to someone outside, is only typed for you"}`,
        (key) => (suggested[key]?.everywhere ? suggested[key].command : undefined),
      ).flatMap((row, i) => (keyNames[i] === "F12" ? [F11, row] : [row])),
      ...(home
        ? [
            { heading: `Only in ${h.label(home)}` },
            ...fields(
              String(home.id),
              (key) => {
                const s = !mine.all?.[key] && suggested[key];
                return `what ${key} does in ${h.label(home)}${home.type === "dm" ? "" : " and its threads"}, instead of what it does everywhere${s ? `. ${s.command} is from ${s.by}` : ""}`;
              },
              (key) => mine.all?.[key] ?? suggested[key]?.command,
            ),
          ]
        : []),
    ],
    save: async (changes, done) => {
      const all = Object.entries(changes).map(([name, v]) => ({ name, scope: name.split(" ")[0]!, key: name.split(" ")[1] as KeyName, command: v === null ? null : keyCommand(v) }));
      for (const scope of new Set(all.map((x) => x.scope))) {
        const some = all.filter((x) => x.scope === scope);
        h.changeKeys(scope === "all" ? null : Number(scope), Object.fromEntries(some.map((x) => [x.key, x.command])));
        for (const x of some) done(x.name);
      }
    },
    refresh: async () => keysPanel(h),
  };
}

// ------------------------------------------------------------------ themes

/** /themes set sunset */
export function themePanel(h: PanelHost, name: string): PanelSpec | null {
  const t = h.themeNamed(name);
  if (!t) return null;
  const made = h.madeThemes().find((x) => x.name === name);
  const locked = !made ? `${name} comes with /dev/x. Make your own from it: /themes create mine ${name}` : made.by !== h.me && !h.isAdmin ? `${name} is ${made.by || "someone else"}'s. Make your own from it: /themes create mine ${name}` : "";
  const lock = locked ? { locked } : {};
  const optional: Record<string, string> = { background: "only in the web app", text: "the terminal's own color if it isn't set", dim: "times and hints; the terminal's dim style if it isn't set" };
  return {
    title: `Theme ${name}`,
    rows: [
      { field: { name: "about", about: "a few words about it, shown in /themes", value: t.about, ...lock } },
      { heading: "Colors" },
      ...COLORS.map((c) => ({ field: { name: c, about: `a color like #ff8800${optional[c] ? `: ${optional[c]}` : ""}`, value: t[c] ?? "", example: "#ff8800", ...(optional[c] ? {} : { required: true }), ...lock } })),
      { field: { name: "users", about: "for people's names, 1 to 16 colors with a comma between them", value: t.users.join(","), example: "#ff8800,#00aaff", required: true, ...lock } },
    ],
    save: async (changes) => {
      const kept = Object.fromEntries(Object.entries(t).filter(([k]) => changes[k] !== null)) as Theme;
      const now = changeTheme(kept, Object.entries(changes).flatMap(([k, v]) => (v === null ? [] : [`${k}=${k === "users" ? v.replace(/\s+/g, "") : v}`])));
      if (typeof now === "string") throw new Error(now);
      await h.saveTheme(name, now);
    },
    refresh: async () => themePanel(h, name),
  };
}

// ----------------------------------------------------------------- servers

/** /servers configure */
export function serversPanel(h: PanelHost): PanelSpec {
  return {
    title: "Your servers",
    rows: (h.servers()?.list() ?? []).map((s) => ({ field: { name: s.host, about: `what you call ${s.host}, only on this device`, value: s.name === s.host ? "" : s.name, fallback: s.host, example: "work" } })),
    save: (changes, done) =>
      oneByOne(changes, done, (host, to) => {
        const book = h.servers()!;
        book.rename(book.list().find((s) => s.host === host)!.name, to ?? host);
      }),
  };
}

// --------------------------------------------------------------------- all

/** /settings */
export async function rootPanel(h: PanelHost): Promise<PanelSpec> {
  const at = h.here();
  const rows: PanelRow[] = [{ heading: "You" }, { field: { name: "theme", about: "the colors, only for you. More of them, and your own: /themes", value: h.theme, choices: h.themeNames() } }];
  const back = async () => h.open(await rootPanel(h));
  const link = (name: string, about: string, spec: () => PanelSpec) => rows.push({ link: { name, about, open: () => h.open({ ...spec(), back }) } });
  if (h.keys()) link("keys", "a command on F1 to F12", () => keysPanel(h));
  link("notifications", "of every conversation", () => notifyPanel(h));
  if (h.madeThemes().some((t) => t.name === h.theme)) link("colors", `of the theme ${h.theme}`, () => themePanel(h, h.theme)!);
  if (h.servers()) link("servers", "what you call them", () => serversPanel(h));
  if (at) rows.push({ heading: h.label(at.conv) }, ...chatFields(h, at).map((field) => ({ field })));
  if (h.isAdmin) {
    const [{ plugins }, { connectors }] = await Promise.all([h.api.adminPlugins(true).catch(() => ({ plugins: [] })), h.api.connectors().catch(() => ({ connectors: [] }))]);
    rows.push({ heading: "For everyone" }, { link: { name: "server", about: "address, uploads, GIFs, SSO", open: async () => h.open({ ...(await serverPanel(h)), back }) } });
    for (const ch of connectors.flatMap((c) => c.channels)) if (ch.label !== null && ch.settings.length) rows.push({ link: { name: `${ch.connector} in ${ch.label}`, about: connectorState(ch), open: () => h.open({ ...connectorPanel(h, ch), back }) } });
    for (const p of plugins) rows.push({ link: { name: `plugin ${p.name}`, about: pluginState(p), open: () => h.open({ ...pluginPanel(h, p), back }) } });
  }
  return {
    title: "Settings",
    rows,
    ...(at ? { check: chatCheck(h, at.home) } : {}),
    save: (changes, done) => oneByOne(changes, done, (name, value) => (name === "theme" ? value && h.useTheme(value) : saveChat(h, at!)(name, value))),
  };
}

// ------------------------------------------------------------------ server

const CHOICES: Partial<Record<ServerSetting["name"], string[]>> = { login: ["password", "sso"], "sso-new-accounts": ["yes", "no"] };

export async function serverPanel(h: PanelHost): Promise<PanelSpec> {
  const { settings } = await h.api.settings();
  const field = (d: (typeof serverSettings)[number]): Field | null => {
    const s = settings.find((x) => x.name === d.name);
    if (!s) return null; // an older server
    const choices = CHOICES[d.name];
    return { name: d.name, about: d.about, value: s.set && !s.secret ? (s.value ?? "") : "", ...(!s.set && s.value !== null ? { fallback: s.value } : {}), ...(s.secret ? { secret: true, set: s.set } : {}), ...(choices ? { choices } : {}), ...(d.example ? { example: d.example } : {}) };
  };
  return {
    title: "Settings of this server",
    rows: serverSettings.flatMap((d) => field(d) ?? []).map((f) => ({ field: f })),
    check: (c) => {
      const days = parseInt(c["keep-files"] ?? "", 10);
      return days > 0 ? `This deletes every uploaded file, in all conversations, once it's older than ${days} day${days === 1 ? "" : "s"}. That includes those already here, and can't be undone.` : null;
    },
    save: (changes, done) => oneByOne(changes, done, async (name, value) => (await h.api.setSetting(name as ServerSetting["name"], value)).notes, serverSettings.map((s) => s.name)),
    refresh: () => serverPanel(h),
  };
}

// ------------------------------------------------------ plugins, connectors

export const connectorState = (ch: ConnectorChannel): string => {
  const need = missing(ch.settings);
  return need.length ? `missing: ${need.join(", ")}` : ch.problem ? `✗ ${ch.problem}` : "ready, no problem reported";
};

export function connectorPanel(h: PanelHost, ch: ConnectorChannel): PanelSpec {
  return {
    title: `${ch.connector} in ${ch.label ?? "this group"}`,
    state: connectorState(ch),
    rows: ch.settings.map(({ off: _, set, value, default: fallback, ...s }) => ({ field: { ...s, value: value ?? "", ...(s.secret ? { set } : {}) } })),
    guide: () => h.guide(ch, ch.label ?? "this group"),
    save: async (changes) => void (await h.api.setConnector(ch.id, changes)), // all of them or none
    refresh: async () => connectorPanel(h, (await h.api.connectorAt(ch.id)).channel),
  };
}

const pluginState = (p: PluginInfo): string => {
  const need = missing(p.source?.settings ?? []);
  return !p.enabled ? "off" : need.length ? `missing: ${need.join(", ")}` : p.problem ? `✗ ${p.problem}` : p.source ? "ready" : "ready, it runs on its own";
};

const accessText = (a: PluginAccess | undefined): string => (!a || a.everyone ? "everyone" : [...(a.admins ? ["admins"] : []), ...a.users.map((u) => `@${u}`)].join(", "));

/** Beyond what it wants to know itself. The names can't be a setting's: those have capitals. */
function pluginRows(p: PluginInfo): PanelRow[] {
  const all = accessText(p.access?.find((a) => a.command === null));
  const who = "who can use";
  return [
    { heading: "Plugin" },
    { field: { name: "on", about: "off: its commands stop, and it keeps their names", value: p.enabled ? "yes" : "no", choices: ["yes", "no"] } },
    ...(p.source ? [] : [{ field: { name: "address", about: "where it runs", value: p.url, required: true, example: "http://dice:8080" } }]),
    { field: { name: "links", about: "other links it may send than http and https. They open a program on people's devices, so only what you know", value: (p.links ?? []).join(", "), fallback: "none", example: "rustdesk, vnc" } },
    { heading: "Who can use it" },
    { field: { name: "access", label: "all of it", about: `${who} the commands without a rule of their own: everyone, or admins and @names`, value: all === "everyone" ? "" : all, fallback: "everyone", example: "admins, @mary" } },
    ...p.commands.map((c) => {
      const own = p.access?.find((a) => a.command === c);
      return { field: { name: `/${c}`, about: `${who} /${c}: everyone, or admins and @names`, value: own ? accessText(own) : "", fallback: all, example: "admins, @mary" } };
    }),
  ];
}

async function savePlugin(h: PanelHost, p: PluginInfo, name: string, value: string | null): Promise<unknown> {
  const words = (value ?? "").split(/[\s,]+/).filter(Boolean);
  if (name === "on") return h.api.adminPlugin(p.name, value === "no" ? "off" : "on");
  if (name === "address") {
    if (!value) throw new Error("It needs an address, like http://dice:8080");
    return h.api.adminPlugin(p.name, "address", value);
  }
  if (name === "links") return h.api.pluginLinks(p.name, words[0]?.toLowerCase() === "none" ? [] : words);
  if (name === "access") return h.api.pluginAccess(p.name, words.length ? words : ["everyone"]);
  // Without a rule of its own, it's as for the whole plugin
  if (name.startsWith("/")) return h.api.pluginAccess(name, words.length ? words : accessText(p.access?.find((a) => a.command === null)).split(", "));
  return h.api.setPlugin(p.name, name, value);
}

export function pluginPanel(h: PanelHost, p: PluginInfo): PanelSpec {
  return {
    title: `Plugin ${p.name}`,
    state: pluginState(p),
    // What doesn't say that it isn't a secret is one
    rows: (p.source?.settings ?? []).map(({ set, value, secret, ...s }) => ({ field: { ...s, ...(secret === false ? { value: value ?? "" } : { value: "", secret: true, set }) } } as PanelRow)).concat(pluginRows(p)),
    ...(p.guide ? { guide: () => h.pluginGuide(p) } : {}),
    save: (changes, done) => oneByOne(changes, done, (name, value) => savePlugin(h, p, name, value).then(() => {})),
    refresh: async () => {
      const now = (await h.api.adminPlugins(true)).plugins.find((x) => x.name === p.name);
      return now ? pluginPanel(h, now) : null;
    },
  };
}
