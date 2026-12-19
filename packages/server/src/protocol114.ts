// For the tests only: the protocol exactly as /dev/x 1.14.0 has it (commit 5a22dc5), to check what those clients make of newer messages. Don't change it.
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
});
export type Message = z.infer<typeof MessageSchema>;

// ------------------------------------------------------- websocket: client → server

const body = z.string().min(1).max(MAX_BODY);
const ref = z.string().max(64).optional();
const cid = z.number().int();

export const ClientMessageSchema = z.discriminatedUnion("type", [
  /** Post a message. `ref` is echoed back in any error so the client can match it. */
  z.object({ type: z.literal("send"), conversationId: cid, body, ref }),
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
  z.object({ type: z.literal("rename"), conversationId: cid, name: z.string(), ref }),
  z.object({ type: z.literal("topic"), conversationId: cid, topic: z.string().max(MAX_TOPIC), ref }),
  z.object({ type: z.literal("notify"), conversationId: cid, level: z.enum(notifyLevels), ref }),
  /** "I'm typing in this conversation" (send at most every few seconds). */
  z.object({ type: z.literal("typing"), conversationId: cid }),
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
  z.object({ type: z.literal("ping") }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

// ------------------------------------------------------- websocket: server → client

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
    /** The server's version: the client it serves has the same one, so a different client can offer an update. */
    version: z.string().optional(),
  }),
  z.object({ type: z.literal("msg"), message: MessageSchema }),
  /** A conversation was created or changed. `open` = the client asked for it and should switch to it. */
  z.object({ type: z.literal("conversation"), conversation: ConversationSchema, open: z.boolean() }),
  /** You're no longer a member of this conversation. */
  z.object({ type: z.literal("removed"), conversationId: cid }),
  /** Reply to `catchup`: messages after the given id. If `more`, reload the conversation instead. */
  z.object({ type: z.literal("history"), conversationId: cid, messages: z.array(MessageSchema), more: z.boolean() }),
  z.object({ type: z.literal("presence"), username: z.string(), presence: z.enum(presenceStates), bot: z.boolean().optional() }),
  z.object({ type: z.literal("typing"), conversationId: cid, username: z.string() }),
  /** What a bot is thinking or writing right now: see the client message. Gone once it posts. */
  z.object({ type: z.literal("progress"), conversationId: cid, username: z.string(), text: z.string(), writing: z.boolean().optional() }),
  z.object({ type: z.literal("error"), message: z.string(), ref: z.string().optional() }),
  z.object({ type: z.literal("theme"), theme: z.string() }),
  /** Something about your account you should know, e.g. a new SSH key. */
  z.object({ type: z.literal("notice"), text: z.string() }),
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
}

/** A GIF found on GIPHY. */
export interface GifHit {
  id: string;
  title: string;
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
}

export interface ServerInfo {
  ok: true;
  protocol: number;
  version: string;
  sso: boolean;
  /** How `devx login` signs in without a flag (servers before 1.1 don't say: password). */
  login?: "sso" | "password";
  ssh: { port: number } | null;
  maxUploadBytes: number;
}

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
