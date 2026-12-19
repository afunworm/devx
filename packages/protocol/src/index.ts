// Shared wire protocol for /dev/x: every message is JSON with a `type` field.
// Types and zod schemas are defined once here and used by both server and client.
import { z } from "zod";

export const PROTOCOL_VERSION = 2;
/** Longest message body the server accepts, in characters. */
export const MAX_BODY = 4000;
/** Usernames: lowercase, start with a letter or digit, 2–32 characters. */
export const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{1,31}$/;
/** Channel names: lowercase, 1–32 characters, no spaces. */
export const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MAX_GROUP_NAME = 48;
export const MAX_TOPIC = 200;
export const MIN_PASSWORD = 8;

// ---------------------------------------------------------------- data shapes

export const conversationTypes = ["channel", "group", "dm"] as const;
export type ConversationType = (typeof conversationTypes)[number];

/** Per-conversation notifications: everything, only @mentions (and dms), or nothing. */
export const notifyLevels = ["all", "mentions", "mute"] as const;
export type NotifyLevel = (typeof notifyLevels)[number];

export const presenceStates = ["online", "away", "offline"] as const;
export type Presence = (typeof presenceStates)[number];

export const UserSchema = z.object({
  id: z.number().int(),
  username: z.string(),
  isAdmin: z.boolean(),
  /** A program, not a person (missing = a person). */
  bot: z.boolean().optional(),
});
export type User = z.infer<typeof UserSchema>;

// -------------------------------------------------------------------- keys

/** Function keys that can have a command (/keys). Terminals take F11 for themselves. */
export const keyNames = ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F12"] as const;
export type KeyName = (typeof keyNames)[number];
/** Those a connector can suggest: F1 is help for everyone, until they change it, and F2 and F3 stay free for people's own. */
export const connectorKeys = keyNames.filter((k) => !["F1", "F2", "F3"].includes(k));
/** What a key can do: a command, or "off". Never a message: that would be sent with one key. */
export const KEY_COMMAND = /^(off|\/(?!\/)\S[^\n]{0,198})$/;
const KeySetSchema = z.record(z.string(), z.string());
/** Someone's own keys: "all" for everywhere, or a conversation's id for only there. */
const KeyMapSchema = z.record(z.string(), KeySetSchema);
export type KeyMap = z.infer<typeof KeyMapSchema>;

/** A command of a connector, for its channel and the threads in it. */
export const ConnectorCommandSchema = z.object({
  name: z.string(),
  hint: z.string(),
  /** What it takes, as an example. None: nothing. */
  example: z.string().optional(),
  /** It also works without that. */
  optional: z.boolean().optional(),
  /** "thread": only in a thread that's a conversation with someone outside. "channel": in the channel and all its threads. */
  where: z.string(),
  /** Its text leaves the chat. */
  sends: z.boolean().optional(),
  /** Its text starts with the addresses of who gets it, so that's what to show, not who the thread is with. */
  addressed: z.boolean().optional(),
  /** Ask first. */
  confirm: z.boolean().optional(),
  /** It takes the last file its user uploaded in the thread. */
  file: z.boolean().optional(),
  /** Messages without a command can go out as this one, where replies are direct. */
  plain: z.boolean().optional(),
  /** The function key it suggests, like "F6". People's own keys come first. */
  key: z.string().optional(),
});
export type ConnectorCommand = z.infer<typeof ConnectorCommandSchema>;

/** Who a command with `addressed` goes to: "jane@acme.com, tom@acme.com Text". Empty: no address yet. */
export const typedAddresses = (text: string): string =>
  (/^\s*((?:[^\s,|]+\s*,\s*)*[^\s,|]+)/.exec(text)?.[1] ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => /^[^@]+@[^@]+$/.test(a))
    .join(", ");
export const NO_ADDRESS = "the addresses you type first";

export const ConversationSchema = z.object({
  id: z.number().int(),
  type: z.enum(conversationTypes),
  /** Channel or group name; null for a dm. */
  name: z.string().nullable(),
  topic: z.string().nullable(),
  /** Usernames of all members. */
  members: z.array(z.string()),
  /** Messages from others after the reader's last read message. */
  unread: z.number().int(),
  lastReadMessageId: z.number().int(),
  lastMessageId: z.number().int().nullable(),
  notify: z.enum(notifyLevels),
  /**
   * Set for a thread: the channel or group it's in. Its type is "group" (so clients from before threads show it as one), and its
   * members are those who follow it; anyone in the parent can join.
   */
  parentId: z.number().int().optional(),
  /** A finished thread. Writing in it reopens it. */
  archived: z.boolean().optional(),
  /** What bots read here, when someone chose it (/channels set bots). Not set: auto. */
  bots: z.string().optional(),
  /** A bot here gets every message right now. */
  botsRead: z.boolean().optional(),
  /** An admin cleared it (/channels clear): messages up to this id don't exist anymore. Forget those you still have. */
  clearedTo: z.number().int().optional(),
  /** This channel or group, or the one this thread is in, belongs to a connector (/connectors). */
  connector: z
    .object({
      name: z.string(),
      /** In the channel or group itself: its commands. */
      commands: z.array(ConnectorCommandSchema).optional(),
      /** There too: what's written in a thread from outside goes out as this command. ok: you confirmed that once. */
      plain: z.object({ command: z.string(), ok: z.boolean() }).optional(),
      /** There too: it wants to know who's typing something for outside (`typingOut`). */
      typing: z.boolean().optional(),
      /** There too: the server says where each conversation from outside stands (`lines`), and takes `close`. Not before 1.4. */
      lines: z.boolean().optional(),
      /** This thread is a conversation with someone outside. Without it: a thread of our own. */
      linked: z.boolean().optional(),
      /** I'm only in it because I looked at it: `close` takes it out of my list again. */
      passing: z.boolean().optional(),
      /** Who gets what's sent, by command ("" for the others): {"reply": "Jane"}. */
      to: z.record(z.string(), z.string()).optional(),
      assignee: z.string().optional(),
      pinned: z.boolean().optional(),
    })
    .optional(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

/** What bots read in a channel or group. auto: everything while only one person is in it, otherwise what mentions them. */
export const botModes = ["auto", "all", "mentions"] as const;
export type BotMode = (typeof botModes)[number];

export const FileInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().int(),
  contentType: z.string(),
  /** Download link. The unguessable id is the capability: no token needed. */
  url: z.string(),
  expired: z.boolean(),
});
export type FileInfo = z.infer<typeof FileInfoSchema>;

/** Where a conversation from outside stands, for its line in the channel. Archived ones have none: their line is hidden. */
export const LineSchema = z.object({
  threadId: z.number().int(),
  /** The message in the channel about it, the latest one. Earlier ones are hidden. */
  messageId: z.number().int().optional(),
  /** They wrote, I haven't opened it since, and nobody has answered. */
  unread: z.boolean().optional(),
  /** Who answered last, if nobody outside wrote after that. */
  answered: z.string().optional(),
  assignee: z.string().optional(),
  pinned: z.boolean().optional(),
});
export type Line = z.infer<typeof LineSchema>;

export const messageKinds = ["text", "system", "file"] as const;
export type MessageKind = (typeof messageKinds)[number];

export const MessageSchema = z.object({
  id: z.number().int(),
  conversationId: z.number().int(),
  /** Sender; "" for system messages. */
  username: z.string(),
  kind: z.enum(messageKinds),
  body: z.string(),
  file: FileInfoSchema.nullable(),
  /** ISO 8601, UTC, set by the server. */
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  /** It's this plugin's answer, posted by `username` as it was (/post). An @name in it mentions nobody, and it can't be edited. */
  plugin: z.string().optional(),
  /** Addresses in that answer, other than http(s), that an admin allowed the plugin to link to. Only these may be clickable. */
  links: z.array(z.string()).optional(),
  /**
   * From outside, through a connector. `username` then is this name with a mark that no username can have, and the text mentions
   * nobody. how: "out" is something sent to them from elsewhere, "note" a note kept elsewhere.
   */
  outside: z
    .object({
      name: z.string(),
      address: z.string().optional(),
      how: z.string().optional(),
      /** What an email says above its text. `at`: when it was written or came in there, which can be long before it got here. */
      details: z.object({ title: z.string().optional(), to: z.string().optional(), cc: z.string().optional(), at: z.string().optional() }).optional(),
    })
    .optional(),
  /** Sent to someone outside with a connector's command. state: sending, sent or failed. */
  out: z.object({ to: z.string(), state: z.string(), error: z.string().optional() }).optional(),
  /** In a conversation with someone outside: only the people here see it (/team). */
  team: z.boolean().optional(),
  /** It's about this thread (/open): a conversation from outside that began or goes on there. */
  threadId: z.number().int().optional(),
});
export type Message = z.infer<typeof MessageSchema>;

/** A command a plugin adds, like the built-in ones: "/name" and "/name action example". */
export const PluginThingSchema = z.object({
  name: z.string(),
  about: z.string(),
  /** "/name" alone does something. */
  list: z.boolean(),
  actions: z.array(z.object({ name: z.string(), hint: z.string(), example: z.string().optional(), optional: z.boolean().optional() })),
  /** The action when the first word isn't one: "/name 1995" is "/name find 1995". */
  default: z.string().optional(),
  /** Which plugin it's from. */
  plugin: z.string(),
});
export type PluginThing = z.infer<typeof PluginThingSchema>;

// ------------------------------------------------------- websocket: client → server

const body = z.string().min(1).max(MAX_BODY);
const ref = z.string().max(64).optional();
const cid = z.number().int();

export const ClientMessageSchema = z.discriminatedUnion("type", [
  /** Post a message. `ref` is echoed back in any error so the client can match it. */
  /** It always stays in the chat. `team`: say so next to it, in a conversation with someone outside. */
  z.object({ type: z.literal("send"), conversationId: cid, body, ref, team: z.boolean().optional() }),
  /** Change the text of my own message. */
  z.object({ type: z.literal("edit"), messageId: z.number().int(), body, ref }),
  /** Admins: delete a message (and its file) in a conversation I'm in. A note stays in its place. */
  z.object({ type: z.literal("delete"), messageId: z.number().int(), ref }),
  /** Mark everything up to `messageId` as read. */
  z.object({ type: z.literal("read"), conversationId: cid, messageId: z.number().int() }),
  /** Open (or create) the 1:1 conversation with `username`. */
  z.object({ type: z.literal("dm"), username: z.string(), ref }),
  /** Join a public channel, creating it if it doesn't exist. */
  z.object({ type: z.literal("join"), name: z.string(), ref }),
  /** Create a private group with these members (plus you). */
  z.object({ type: z.literal("group"), name: z.string(), usernames: z.array(z.string()).max(100), ref }),
  /** Open the thread with this name in a channel or group, starting it if there is none. */
  z.object({ type: z.literal("thread"), conversationId: cid, name: z.string(), ref }),
  z.object({ type: z.literal("archive"), conversationId: cid, ref }),
  z.object({ type: z.literal("invite"), conversationId: cid, usernames: z.array(z.string()).min(1).max(100), ref }),
  z.object({ type: z.literal("leave"), conversationId: cid, ref }),
  /** I went on from this conversation from outside. If I only looked at it, it leaves my list. */
  z.object({ type: z.literal("close"), conversationId: cid }),
  z.object({ type: z.literal("rename"), conversationId: cid, name: z.string(), ref }),
  z.object({ type: z.literal("topic"), conversationId: cid, topic: z.string().max(MAX_TOPIC), ref }),
  z.object({ type: z.literal("notify"), conversationId: cid, level: z.enum(notifyLevels), ref }),
  /** "I'm typing in this conversation" (send at most every few seconds). */
  z.object({ type: z.literal("typing"), conversationId: cid }),
  /** I'm typing something for someone outside, with this command or without one (`plain`), or no longer. Only where the connector has `typing`. */
  z.object({ type: z.literal("typingOut"), conversationId: cid, on: z.boolean(), command: z.string().max(24).optional(), plain: z.boolean().optional() }),
  /** Bots: what I'm thinking or writing right now. Shown live, replaced by the next one, never saved. "" takes it away. `writing`: it's the answer, no longer the thinking. */
  z.object({ type: z.literal("progress"), conversationId: cid, text: z.string().max(MAX_BODY), writing: z.boolean().optional() }),
  /** Away after a while without input; online again on the next key. */
  z.object({ type: z.literal("presence"), status: z.enum(["online", "away"]) }),
  /** After a reconnect: send me what I missed after these message ids. */
  z.object({
    type: z.literal("catchup"),
    conversations: z.array(z.object({ conversationId: cid, after: z.number().int() })).max(1000),
  }),
  /** Remember my color theme (the names are up to the client). */
  z.object({ type: z.literal("theme"), theme: z.string().regex(/^[a-z0-9-]{1,32}$/) }),
  /** Changes some of my keys, everywhere (no `conversationId`) or only in that conversation. null: not set anymore. */
  z.object({ type: z.literal("keys"), conversationId: cid.optional(), keys: z.record(z.enum(keyNames), z.string().regex(KEY_COMMAND).nullable().optional()) }),
  z.object({ type: z.literal("ping") }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

// ------------------------------------------------------- websocket: server → client

// ------------------------------------------------------------------ themes

/** The terminal's own colors, which look different in each one. The web app has its own idea of them. */
export const TERMINAL_COLORS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "gray", "redBright", "greenBright", "yellowBright", "blueBright", "magentaBright", "cyanBright", "whiteBright"] as const;
const ColorSchema = z.string().refine((c) => /^#[0-9a-f]{6}$/i.test(c) || (TERMINAL_COLORS as readonly string[]).includes(c), "expected a color like #ff8800");

/** A color theme: the built-in ones and those people make have the same format. New colors have to be optional. */
export const ThemeSchema = z.object({
  about: z.string().max(60),
  /** Only for the web app: in a terminal, the background stays its own. */
  background: ColorSchema.optional(),
  /** Message text and what you type. Without it: the terminal's own color. */
  text: ColorSchema.optional(),
  /** Times, hints, placeholders. Without it: the terminal's dim style. */
  dim: ColorSchema.optional(),
  border: ColorSchema,
  title: ColorSchema,
  accent: ColorSchema,
  link: ColorSchema,
  channel: ColorSchema,
  group: ColorSchema,
  unread: ColorSchema,
  /** @names in messages, and unread mentions of you in the sidebar. */
  mention: ColorSchema,
  ok: ColorSchema,
  warn: ColorSchema,
  error: ColorSchema,
  /** Background of @you and search matches (their text is black). */
  highlight: ColorSchema,
  match: ColorSchema,
  /** Usernames; each person always gets the same one. */
  users: z.array(ColorSchema).min(1).max(16),
});
export type Theme = z.infer<typeof ThemeSchema>;
export const THEME_NAME = /^[a-z0-9-]{1,24}$/;
/** One that somebody made on this server. */
const SavedThemeSchema = z.object({ name: z.string(), by: z.string(), theme: ThemeSchema });
export type SavedTheme = z.infer<typeof SavedThemeSchema>;

export const ServerMessageSchema = z.discriminatedUnion("type", [
  /** First message after connecting: who you are, your conversations, who's around. */
  z.object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    user: UserSchema,
    conversations: z.array(ConversationSchema),
    /** Every user's name and presence (for /dm, mentions, the switcher). A bot only gets the people in its conversations. */
    users: z.array(z.object({ username: z.string(), presence: z.enum(presenceStates), bot: z.boolean().optional() })),
    /** Your saved color theme; null or missing = the default. */
    theme: z.string().nullish(),
    /** Themes made on this server. */
    themes: z.array(SavedThemeSchema).optional(),
    /** Your keys. Missing: a server from before 1.7. */
    keys: KeyMapSchema.optional(),
    /** The server's version: the client it serves has the same one, so a different client can offer an update. */
    version: z.string().optional(),
    /** False: /export is turned off here (ALLOW_EXPORT), so don't show it. */
    export: z.boolean().optional(),
  }),
  z.object({ type: z.literal("msg"), message: MessageSchema }),
  /** A conversation was created or changed. `open` = the client asked for it and should switch to it. */
  z.object({ type: z.literal("conversation"), conversation: ConversationSchema, open: z.boolean() }),
  /** You're no longer a member of this conversation. */
  z.object({ type: z.literal("removed"), conversationId: cid }),
  /** Reply to `catchup`: messages after the given id. If `more`, reload the conversation instead. */
  z.object({ type: z.literal("history"), conversationId: cid, messages: z.array(MessageSchema), more: z.boolean() }),
  /** Where the conversations in a connector's channel stand now. `all`: these are all of them. gone: archived. Clients from before 1.4 ignore it. */
  z.object({ type: z.literal("lines"), conversationId: cid, lines: z.array(LineSchema), gone: z.array(z.number().int()).optional(), all: z.boolean().optional() }),
  z.object({ type: z.literal("presence"), username: z.string(), presence: z.enum(presenceStates), bot: z.boolean().optional() }),
  /** `outside`: someone outside, whose name then has the mark for that. */
  z.object({ type: z.literal("typing"), conversationId: cid, username: z.string(), outside: z.boolean().optional() }),
  /** Someone outside stopped typing. Clients from before 2.14 ignore it. */
  z.object({ type: z.literal("typingEnd"), conversationId: cid, username: z.string() }),
  /** What a bot is thinking or writing right now: see the client message. Gone once it posts. */
  z.object({ type: z.literal("progress"), conversationId: cid, username: z.string(), text: z.string(), writing: z.boolean().optional() }),
  z.object({ type: z.literal("error"), message: z.string(), ref: z.string().optional() }),
  z.object({ type: z.literal("theme"), theme: z.string() }),
  /** Your keys, when they changed. Clients from before 1.7 ignore it. */
  z.object({ type: z.literal("keys"), keys: KeyMapSchema }),
  /** The themes made on this server, when they changed. Clients from before 2.11 ignore it. */
  z.object({ type: z.literal("themes"), themes: z.array(SavedThemeSchema) }),
  /** Something about your account you should know, e.g. a new SSH key. */
  z.object({ type: z.literal("notice"), text: z.string() }),
  /** The plugin commands you have now, when they changed. Clients from before 1.15 ignore it. */
  z.object({ type: z.literal("commands"), things: z.array(PluginThingSchema) }),
  /** An account was deleted. */
  z.object({ type: z.literal("userRemoved"), username: z.string() }),
  z.object({ type: z.literal("pong") }),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

// ---------------------------------------------------------------------- http

export const LoginRequestSchema = z.object({
  username: z.string().min(1).max(64),
  /** The password, or the one-time invite code on first login. */
  secret: z.string().min(1).max(256),
  /** With an invite code: the password to set. */
  newPassword: z.string().min(MIN_PASSWORD).max(256).optional(),
  deviceName: z.string().min(1).max(100),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export type LoginResponse =
  | { status: "ok"; token: string; user: User; deviceId: number }
  /** The secret was a valid invite code: send it again with `newPassword`. */
  | { status: "set-password" };

/** The first account of a new server: its admin. Only a code: is it right? (Answer: set-password.) */
export const SetupRequestSchema = z.object({
  code: z.string().min(1).max(64),
  account: z.object({ username: z.string().min(1).max(64), password: z.string().min(MIN_PASSWORD).max(256), deviceName: z.string().min(1).max(100) }).optional(),
  /** How they reached the server: its public-url, until an admin sets another. */
  address: z.string().max(300).optional(),
});
export type SetupRequest = z.infer<typeof SetupRequestSchema>;

/** /export: is this server handing everything over, or has it (to: where)? */
export interface ExportStatus {
  moving: boolean;
  to: string | null;
}

/** What a new server gets first, with the code from /export. Then GET /api/export/db and /api/export/files/<id>. */
export interface ExportInfo {
  format: 1;
  /** Not there: it's from devchat, which computed plugins' secrets in another way. */
  app?: "devx";
  version: string;
  /** The database's user_version. */
  schema: number;
  people: number;
  conversations: number;
  messages: number;
  dbSize: number;
  dbSha256: string;
  /** What the secrets in the database are encrypted with (hex), and plugins' secrets computed from. */
  key: string | null;
  hostKey: { key: string; pub: string } | null;
  files: { id: string; name: string; size: number }[];
  /** Files that should be there but aren't. */
  missing: number;
}

const size = z.number().int().min(0);
/** The same, as the new server takes it. */
export const ExportInfoSchema: z.ZodType<ExportInfo> = z.object({
  format: z.literal(1),
  app: z.literal("devx").optional(),
  version: z.string().max(50),
  schema: size,
  people: size,
  conversations: size,
  messages: size,
  dbSize: size,
  dbSha256: z.string().regex(/^[0-9a-f]{64}$/),
  key: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  hostKey: z.object({ key: z.string().max(10_000), pub: z.string().max(2_000) }).nullable(),
  files: z.array(z.object({ id: z.string(), name: z.string().max(255), size })),
  missing: size,
});

/** POST /api/import: the files that aren't there yet. */
export interface ImportNeeds {
  files: string[];
}

/** POST /api/import/finish: it's all there. */
export interface ImportResult {
  people: number;
  conversations: number;
  messages: number;
  files: number;
  /** Files that were gone from the old server already. */
  missing: number;
  /** Secrets that couldn't be read there either: to be set again. */
  lost: string[];
}

/** /ssh: for signing in on another machine over SSH. */
export interface SshCode {
  /** Works once. */
  code: string;
  minutes: number;
  command: string;
  /** Of the server's host key: ssh asks about it the first time. */
  fingerprint: string | null;
}

/** OIDC device-code login, step 1: show the user a URL and code. */
export interface SsoStartResponse {
  handle: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  interval: number;
  expiresIn: number;
}
/** Step 2: poll until approved. */
export type SsoPollResponse = { status: "pending"; interval: number } | Extract<LoginResponse, { status: "ok" }>;

export const DeviceSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  current: z.boolean(),
});
export type Device = z.infer<typeof DeviceSchema>;

/** A user as admins see them (/users). */
export interface AdminUser {
  username: string;
  isAdmin: boolean;
  /** Has signed in with SSO. */
  sso: boolean;
  /** "invited": has an invite code and no password yet. */
  state: "active" | "invited";
  devices: number;
  keys: number;
  presence: Presence;
  /** Last time one of their signed-in devices connected. */
  lastSeenAt: string | null;
}

export const userActions = ["reset", "signout", "promote", "demote"] as const;
export type UserAction = (typeof userActions)[number];

/** A bot as admins see it (/bots). */
export interface BotInfo {
  username: string;
  presence: Presence;
  lastSeenAt: string | null;
  /** How many conversations it's in, and in how many it gets every message (dms aside). */
  conversations: number;
  readsAll: number;
}

export interface SshKey {
  id: number;
  name: string;
  /** `SHA256:…`, as `ssh-keygen -lf` shows it. */
  fingerprint: string;
  algo: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ChannelInfo {
  id: number;
  name: string;
  topic: string | null;
  members: number;
  /** Members connected right now (servers before 1.7 don't say). */
  online?: number;
  joined: boolean;
}

/** A thread as /threads lists it. */
export interface ThreadInfo {
  id: number;
  name: string;
  archived: boolean;
  /** People and bots following it. */
  members: string[];
  messages: number;
  lastMessageAt: string | null;
  joined: boolean;
  /** Someone outside wrote in it. Not from servers before 1.3. */
  incoming?: boolean;
  /** Someone outside wrote, I haven't opened it since, and nobody has answered. Not from servers before 1.4. */
  unread?: boolean;
  /** Only in a connector's channel. */
  assignee?: string;
  pinned?: boolean;
}

export interface ConnectorSetting {
  name: string;
  about: string;
  secret?: boolean;
  required?: boolean;
  example?: string;
  /** The only values it can have. */
  choices?: string[];
  /** It's only used while these others have one of these values: {"provider": ["gmail"]}. */
  when?: Record<string, string[]>;
  /** What it starts with in a new channel. */
  default?: string;
}

/** A connector as admins see it (/connectors). */
export interface ConnectorInfo {
  name: string;
  about: string;
  online: boolean;
  lastSeenAt: string | null;
  /** It connected at least once, so its settings and commands are known. */
  known: boolean;
  settings: ConnectorSetting[];
  commands: string[];
  /** Commands it wanted but can't have: they're the chat's own. */
  leftOut: string[];
  /** It comes with /dev/x, which runs it: no token. */
  builtin?: boolean;
  channels: ConnectorChannel[];
}
export interface ConnectorChannel {
  id: number;
  /** "#support" or "◆ website". Null: a private group you're not in. */
  label: string | null;
  connector: string;
  /** What it says is wrong, e.g. a password that doesn't work. */
  problem: string | null;
  /** Its command for messages without a command, and whether that's on here (/channels set replies direct). Missing: it has none. */
  plain?: { command: string; on: boolean };
  /** `value`: not for secrets. */
  /** How to set it up, as Markdown. Empty: it has guides, but first needs a setting that says which. Missing: it has none. */
  guide?: string;
  settings: (ConnectorSetting & { /** Not used, because of another setting's value. */ off?: boolean; set: boolean; value?: string })[];
}

/** What a connector's command did. Only who used it gets it. */
export interface ConnectorAnswer {
  text?: string;
  /** Something to know, like: it isn't running right now. */
  note?: string;
  /** The thread to open now. */
  open?: number;
}

/** A GIF found on GIPHY. */
export interface GifHit {
  id: string;
  title: string;
}

/** A plugin as admins see it (/plugins). */
export interface PluginInfo {
  name: string;
  url: string;
  enabled: boolean;
  /** Its command names. It keeps them while it's off or down. */
  commands: string[];
  /** When it was just checked: how long it took, or what's wrong. */
  ms?: number;
  problem?: string;
  /** Names it wants but can't have; owner null: they're the chat's own. */
  conflicts: { name: string; owner: string | null }[];
  /** Only for plugins installed from GitHub. `ref` null: the main branch. `previous`: the version before, for /plugins rollback. */
  /** Who may use its commands. `command` null: all those without a rule of their own. No rules: everyone. */
  access?: PluginAccess[];
  /** What its links may start with, besides http and https (/plugins allow-links). */
  links?: string[];
  source?: { repo: string; ref: string | null; sha: string; previous: string | null; hosts: string[]; identity: boolean; settings: (PluginSetting & { set: boolean; /** Not for secrets. */ value?: string })[] };
  /** How to set it up, as Markdown. */
  guide?: string;
}

export interface PluginAccess {
  command: string | null;
  everyone: boolean;
  admins: boolean;
  users: string[];
}

export interface PluginSetting {
  name: string;
  about: string;
  required: boolean;
  /** Only false if the plugin says so: then its value is shown. */
  secret?: boolean;
  choices?: string[];
}

/** What an admin approves before a plugin from GitHub is installed or changed. The server keeps it for 10 minutes. */
export interface PluginApproval {
  id: string;
  kind: "install" | "update" | "rollback";
  name: string;
  about: string;
  /** "someone/weather" */
  repo: string;
  ref: string | null;
  private: boolean;
  sha: string;
  date: string;
  message: string;
  files: number;
  bytes: number;
  hosts: string[];
  settings: PluginSetting[];
  /** It wants to know the SSO identity (issuer and subject) of who uses it. */
  identity: boolean;
  /** For updates and rollbacks: from which commit, and what it asks for that the version now in use doesn't. */
  from?: string;
  added?: { hosts: string[]; settings: string[]; identity: boolean };
  changes?: { url: string; total: number; commits: { sha: string; message: string }[]; files: string[]; fileCount: number; rewritten: boolean };
}

/** What a plugin answered to a command. Only who asked gets it. */
export interface PluginAnswer {
  /** For posting it (/post): only in the session that asked, for an hour. */
  answer: string;
  plugin: string;
  text: string;
  links: { label: string; url: string }[];
  /** Kinds of links that were left out, and that an admin could allow. */
  leftOut?: string[];
  /** The plugin doesn't want it shared: /post refuses it. */
  private?: boolean;
}

export interface SearchHit {
  message: Message;
  conversation: { id: number; type: ConversationType; name: string | null; members: string[]; parentId?: number };
  /** The body with matches wrapped in \u0001 … \u0002. */
  snippet: string;
}

export interface HistoryResponse {
  messages: Message[];
  /** True if older messages exist before the first one returned. */
  more: boolean;
  /** In a connector's channel: where all its open conversations stand. Not from servers before 1.4. */
  lines?: Line[];
}

/** Someone's list of other servers (/servers sync), without logins. */
export const SavedServersSchema = z
  .array(
    z.object({
      serverUrl: z.string().max(300).refine((u) => URL.canParse(u) && /^https?:$/.test(new URL(u).protocol) && new URL(u).origin === u, "not a server address"),
      name: z.string().min(1).max(16).optional(),
    }),
  )
  .max(50);
export type SavedServer = z.infer<typeof SavedServersSchema>[number];

/** What admins can set with /settings. */
const settingList = [
  { name: "public-url", about: "the address people use: file links over SSH, and what new installs connect to", example: "https://chat.example.com" },
  { name: "upload-limit", about: "the biggest file, in MB", example: "50" },
  { name: "keep-files", about: "delete uploaded files after this many days, or: forever", example: "90" },
  { name: "giphy-key", about: "to search with /gif (free: developers.giphy.com)", example: "", secret: true },
  { name: "sso-issuer", about: "your SSO provider's address. It must support the device code flow", example: "https://id.example.com" },
  { name: "sso-client-id", about: "the client you made for /dev/x there", example: "devx" },
  { name: "sso-client-secret", about: "its secret, unless it's a public client", example: "", secret: true },
  { name: "sso-username-claim", about: "which of the provider's fields is the username here", example: "preferred_username" },
  { name: "sso-new-accounts", about: "yes: whoever signs in with SSO gets an account. no: an admin creates it first", example: "yes" },
  { name: "login", about: "what signing in starts with: password or sso", example: "sso" },
] as const;
export type SettingName = (typeof settingList)[number]["name"];
export const serverSettings: readonly { name: SettingName; about: string; example: string; secret?: true }[] = settingList;
export interface ServerSetting {
  name: SettingName;
  /** An admin set it. False: it's the default. */
  set: boolean;
  /** Null: nothing, or a secret, which is never shown. */
  value: string | null;
  secret?: true;
}

export interface ServerInfo {
  ok: true;
  protocol: number;
  version: string;
  sso: boolean;
  /** What signing in starts with (servers before 1.1 don't say: password). */
  login?: "sso" | "password";
  /** Nobody has an account yet: POST /api/setup makes the first one. */
  setup?: true;
  ssh: { port: number } | null;
  maxUploadBytes: number;
}

/** What /channels info and the like show. `at`: a time, after the text. */
export type DetailRow = { heading: string } | { name: string; text?: string; at?: string };
export const detailKinds = ["conversation", "user", "plugin", "connector", "server"] as const;
export type DetailKind = (typeof detailKinds)[number];

export interface ErrorResponse {
  error: string;
}

// ------------------------------------------------------------------- helpers

export function parseClientMessage(raw: string): ClientMessage | null {
  try {
    const r = ClientMessageSchema.safeParse(JSON.parse(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

export function parseServerMessage(raw: string): ServerMessage | null {
  try {
    const r = ServerMessageSchema.safeParse(JSON.parse(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** How a conversation is shown: `#general`, `@mary`, `◆ website`, `↳ a thread`. */
export function conversationLabel(c: Pick<Conversation, "type" | "name" | "members" | "parentId">, me: string): string {
  if (c.type === "channel") return `#${c.name}`;
  if (c.parentId) return `↳ ${c.name}`;
  if (c.type === "group") return `◆ ${c.name}`;
  const other = c.members.find((m) => m !== me) ?? me;
  return `@${other}`;
}

/** Splits a message into plain text and @mentions of `name`. */
/** How replies work in a channel with a connector. The same words everywhere. No command: the connector has none for it anymore. */
export function repliesText(where: string, direct: boolean, command?: string): string {
  return direct
    ? `Replies are direct in ${where}: what you type in a conversation goes to the person outside. /team text stays here.`
    : `Replies need a command in ${where}: what you type in a conversation stays here.${command ? ` /${command} sends it.` : ""}`;
}

export function splitMentions(body: string, name: string): { text: string; mention: boolean }[] {
  const re = new RegExp(`(@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.\\w))`, "i");
  // split() with a capture group puts the matches at odd indexes.
  return body
    .split(re)
    .map((text, i) => ({ text, mention: i % 2 === 1 }))
    .filter((p) => p.text !== "");
}

export function mentions(body: string, name: string): boolean {
  return splitMentions(body, name).some((p) => p.mention);
}

export function normalizeUsername(name: string): string {
  return name.trim().replace(/^@/, "").toLowerCase();
}

export function normalizeChannel(name: string): string {
  return name.trim().replace(/^#/, "").toLowerCase();
}

/** `1.4 MB`, `512 B`. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

// Links other than http and https, which an admin can allow for a plugin. Checked by the server, and again where they're drawn.

/** Never, whoever asks: they run code, open local files or shares, show pages of the browser itself, or are known ways to attack Windows. */
const NEVER = new Set(
  ("data file blob filesystem about resource jar view-source content cid mhtml intent android-app smb cifs nfs afp " +
    "shell search search-ms ms-msdt ms-officecmd ms-appinstaller ms-its its mk hcp ms-cxh ms-cxh-full res wyciwyg").split(" "),
);
const NEVER_LIKE = /script|chrom|firefox|devtools|extension$|^(microsoft-)?edge|^brave|^opera|^vivaldi/;

/** "RustDesk://" → "rustdesk". Null: not a scheme, or never allowed. http and https need no permission, so they aren't in here either. */
export function linkScheme(typed: string): string | null {
  const s = typed.toLowerCase().replace(/:(\/\/)?$/, "");
  // Two letters at least: "c:" is a drive.
  return /^[a-z][a-z0-9+.-]{1,31}$/.test(s) && s !== "http" && s !== "https" && !NEVER.has(s) && !NEVER_LIKE.test(s) ? s : null;
}

/** The scheme of an address that may be drawn as a link, if its plugin has the permission. */
export const schemeOf = (url: string): string | null => (/^[\x21-\x7e]+$/.test(url) ? linkScheme(/^[^:]*/.exec(url)![0]) : null);
