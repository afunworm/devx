// What's in the settings panels: yours, a conversation's, the server's, a plugin's and a connector's.
import { botModes, notifyLevels, serverSettings, type BotMode, type ClientMessage, type ConnectorChannel, type Conversation, type NotifyLevel, type PluginInfo, type ServerSetting } from "@devx/protocol";
import type { Api } from "./api.js";
import type { Field, PanelRow, PanelSpec } from "./panel.js";

/** What these need of the chat. */
export interface PanelHost {
  api: Api;
  isAdmin: boolean;
  theme: string;
  themeNames(): string[];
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

// --------------------------------------------------------------------- all

/** /settings */
export async function rootPanel(h: PanelHost): Promise<PanelSpec> {
  const at = h.here();
  const rows: PanelRow[] = [{ heading: "You" }, { field: { name: "theme", about: "the colors, only for you. More of them, and your own: /themes", value: h.theme, choices: h.themeNames() } }];
  if (at) rows.push({ heading: h.label(at.conv) }, ...chatFields(h, at).map((field) => ({ field })));
  if (h.isAdmin) {
    const back = async () => h.open(await rootPanel(h));
    const [{ plugins }, { connectors }] = await Promise.all([h.api.adminPlugins(true).catch(() => ({ plugins: [] })), h.api.connectors().catch(() => ({ connectors: [] }))]);
    rows.push({ heading: "For everyone" }, { link: { name: "server", about: "address, uploads, GIFs, SSO", open: async () => h.open({ ...(await serverPanel(h)), back }) } });
    for (const ch of connectors.flatMap((c) => c.channels)) if (ch.label !== null && ch.settings.length) rows.push({ link: { name: `${ch.connector} in ${ch.label}`, about: connectorState(ch), open: () => h.open({ ...connectorPanel(h, ch), back }) } });
    for (const p of plugins) if (p.source?.settings.length || p.guide) rows.push({ link: { name: `plugin ${p.name}`, about: pluginState(p), open: () => h.open({ ...pluginPanel(h, p), back }) } });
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
  return !p.enabled ? "off" : need.length ? `missing: ${need.join(", ")}` : p.problem ? `✗ ${p.problem}` : p.source ? "ready" : "its settings are where it runs";
};

export function pluginPanel(h: PanelHost, p: PluginInfo): PanelSpec {
  return {
    title: `Plugin ${p.name}`,
    state: pluginState(p),
    // What doesn't say that it isn't a secret is one
    rows: (p.source?.settings ?? []).map(({ set, value, secret, ...s }) => ({ field: { ...s, ...(secret === false ? { value: value ?? "" } : { value: "", secret: true, set }) } })),
    ...(p.guide ? { guide: () => h.pluginGuide(p) } : {}),
    save: (changes, done) => oneByOne(changes, done, (name, value) => h.api.setPlugin(p.name, name, value)),
    refresh: async () => {
      const now = (await h.api.adminPlugins(true)).plugins.find((x) => x.name === p.name);
      return now ? pluginPanel(h, now) : null;
    },
  };
}
