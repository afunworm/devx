// SQLite storage: users, devices, conversations, members, messages, files, ssh keys, search.
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { KeyMap } from "@devx/protocol";
import { type Line, type SavedServer, type BotMode, mentions, type BotInfo, type ChannelInfo, type ConnectorCommand, type Conversation, type Device, type FileInfo, type Message, type MessageKind, type NotifyLevel, type SavedTheme, type SearchHit, type SshKey, type Theme, type ThreadInfo, type User, schemeOf } from "@devx/protocol";
import { newBotToken, newInviteCode, newToken, normalizeInvite, sha256 } from "./auth.js";
import type { Manifest } from "./installed.js";
import type { PluginAccess } from "@devx/protocol";

/** Invite codes expire after a week; `/users reset` makes a new one. */
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Each entry upgrades the schema by one version (PRAGMA user_version). Append only.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id             INTEGER PRIMARY KEY,
    username       TEXT NOT NULL UNIQUE,
    password_hash  TEXT,
    invite_hash    TEXT,
    invite_expires TEXT,
    is_admin       INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL
  );
  CREATE TABLE devices (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    created_at   TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE TABLE conversations (
    id         INTEGER PRIMARY KEY,
    type       TEXT NOT NULL CHECK (type IN ('channel', 'group', 'dm')),
    name       TEXT,
    topic      TEXT,
    dm_key     TEXT UNIQUE,            -- "<lowId>:<highId>" for dms: exactly one per pair
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX conversations_channel_name ON conversations(name) WHERE type = 'channel';
  CREATE TABLE members (
    conversation_id      INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_message_id INTEGER NOT NULL DEFAULT 0,
    muted                INTEGER NOT NULL DEFAULT 0,
    joined_at            TEXT NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
  );
  CREATE INDEX members_user ON members(user_id);
  CREATE TABLE messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
    body            TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    edited_at       TEXT
  );
  CREATE INDEX messages_conversation ON messages(conversation_id, id);
  CREATE TABLE files (
    id              TEXT PRIMARY KEY,  -- random, unguessable: the link is the capability
    message_id      INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
    name            TEXT NOT NULL,
    size            INTEGER NOT NULL,
    content_type    TEXT NOT NULL,
    created_at      TEXT NOT NULL
  );
  `,
  // v2: notify levels, message kinds, expired files, ssh keys, sso, ephemeral (ssh session) devices, full-text search
  `
  ALTER TABLE members ADD COLUMN notify TEXT NOT NULL DEFAULT 'all';
  UPDATE members SET notify = 'mute' WHERE muted = 1;
  ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';
  ALTER TABLE files ADD COLUMN expired INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX files_message ON files(message_id);
  ALTER TABLE users ADD COLUMN sso_subject TEXT;
  CREATE UNIQUE INDEX users_sso_subject ON users(sso_subject) WHERE sso_subject IS NOT NULL;
  ALTER TABLE devices ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE ssh_keys (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    algo         TEXT NOT NULL,
    public_key   TEXT NOT NULL,        -- base64 key blob, as in authorized_keys
    fingerprint  TEXT NOT NULL UNIQUE, -- SHA256:… of the blob
    created_at   TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE VIRTUAL TABLE messages_fts USING fts5(body, content='messages', content_rowid='id', tokenize='unicode61');
  CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
  END;
  CREATE TRIGGER messages_fts_au AFTER UPDATE OF body ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
    INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
  END;
  INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
  `,
  // v3: each user's color theme
  `ALTER TABLE users ADD COLUMN theme TEXT;`,
  // v4: bots. reads_all_from: a bot gets every message after this id; NULL = only those that mention it
  `
  ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE members ADD COLUMN reads_all_from INTEGER;
  `,
  // v5: threads: groups inside a channel or group
  `
  ALTER TABLE conversations ADD COLUMN parent_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE;
  ALTER TABLE conversations ADD COLUMN archived_at TEXT;
  CREATE INDEX conversations_parent ON conversations(parent_id) WHERE parent_id IS NOT NULL;
  `,
  // v6: what bots read in a channel or group. bot_mode: 'all', 'mentions' or NULL (auto: all of it while one person is in it);
  // reads_all_set: an admin allowed this one bot. reads_all_from follows from them (syncBots).
  `
  ALTER TABLE conversations ADD COLUMN bot_mode TEXT;
  ALTER TABLE members ADD COLUMN reads_all_set INTEGER NOT NULL DEFAULT 0;
  UPDATE members SET reads_all_set = 1 WHERE reads_all_from IS NOT NULL;
  UPDATE members SET reads_all_from = (SELECT COALESCE(MAX(id), 0) FROM messages x WHERE x.conversation_id = members.conversation_id)
    WHERE reads_all_from IS NULL AND user_id IN (SELECT id FROM users WHERE is_bot = 1)
      AND conversation_id IN (SELECT id FROM conversations WHERE type <> 'dm' AND parent_id IS NULL)
      AND (SELECT COUNT(*) FROM members h JOIN users u ON u.id = h.user_id WHERE h.conversation_id = members.conversation_id AND u.is_bot = 0) = 1;
  `,
  // v7: plugins. plugin_things: which plugin a command name belongs to. key_id: what its secret is computed from (plugins.ts).
  // sso_issuer: set at each SSO sign-in (NULL: none since this version). sso_verified: the session began with SSO, or with a key
  // added in such a session; what's from before this version counts as not.
  `
  ALTER TABLE users ADD COLUMN sso_issuer TEXT;
  ALTER TABLE devices ADD COLUMN sso_verified INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ssh_keys ADD COLUMN sso_verified INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE plugins (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE,
    url        TEXT NOT NULL,
    key_id     TEXT NOT NULL,
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE plugin_things (
    name      TEXT PRIMARY KEY,
    plugin_id INTEGER NOT NULL REFERENCES plugins(id) ON DELETE CASCADE
  );
  `,
  // v8: a plugin's answer that someone posted: that plugin's name
  `ALTER TABLE messages ADD COLUMN plugin TEXT;`,
  // v9: plugins installed from GitHub. ref NULL: the main branch. token and value are encrypted (installed.ts).
  `
  CREATE TABLE plugin_repos (
    plugin_id INTEGER PRIMARY KEY REFERENCES plugins(id) ON DELETE CASCADE,
    repo      TEXT NOT NULL,
    repo_id   INTEGER NOT NULL,
    ref       TEXT,
    token     BLOB
  );
  CREATE TABLE plugin_versions (
    plugin_id    INTEGER NOT NULL REFERENCES plugin_repos(plugin_id) ON DELETE CASCADE,
    role         TEXT NOT NULL CHECK (role IN ('current', 'previous')),
    sha          TEXT NOT NULL,
    date         TEXT NOT NULL,
    message      TEXT NOT NULL,
    manifest     TEXT NOT NULL,
    files        TEXT NOT NULL,
    installed_by TEXT NOT NULL,
    installed_at TEXT NOT NULL,
    PRIMARY KEY (plugin_id, role)
  );
  CREATE TABLE plugin_settings (
    plugin_id INTEGER NOT NULL REFERENCES plugin_repos(plugin_id) ON DELETE CASCADE,
    name      TEXT NOT NULL,
    value     BLOB NOT NULL,
    PRIMARY KEY (plugin_id, name)
  );
  `,
  // v10: who may use plugins' commands. command '': all of a plugin's that have no rule of their own. No rule: everyone. The people
  // are in a table of their own, so that a rule whose last person is deleted means nobody, and not everyone.
  `
  CREATE TABLE plugin_access (
    plugin_id INTEGER NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
    command   TEXT NOT NULL,
    everyone  INTEGER NOT NULL,
    admins    INTEGER NOT NULL,
    PRIMARY KEY (plugin_id, command)
  );
  CREATE TABLE plugin_access_users (
    plugin_id INTEGER NOT NULL,
    command   TEXT NOT NULL,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (plugin_id, command, user_id),
    FOREIGN KEY (plugin_id, command) REFERENCES plugin_access(plugin_id, command) ON DELETE CASCADE
  );
  `,
  // v11: what else than http(s) a plugin may link to (schemes, with spaces between). In a posted answer: which of its addresses
  // are such links (JSON), and whose, to take them back.
  `
  ALTER TABLE plugins ADD COLUMN links TEXT NOT NULL DEFAULT '';
  ALTER TABLE messages ADD COLUMN links TEXT;
  ALTER TABLE messages ADD COLUMN links_from INTEGER;
  CREATE INDEX messages_links ON messages(links_from) WHERE links_from IS NOT NULL;
  `,
  // v12: up to which message a channel was cleared, so clients forget those too
  `ALTER TABLE conversations ADD COLUMN cleared_to INTEGER;`,
  // v13: /settings (secrets are encrypted)
  `CREATE TABLE settings (name TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;`,
  // v14: /servers sync (JSON; null: not kept here)
  `ALTER TABLE users ADD COLUMN servers TEXT;`,
  // v15: connectors (connectors.ts). Each is a user row, like a bot, so its name is taken. In messages: outside and out are JSON,
  // thread_id is the thread that a line in the channel is about. connector_refs: what came in already; they outlive their messages,
  // so nothing cleared comes back. connector_events: what a connector still has to get (acked = 0) or to finish.
  `
  ALTER TABLE users ADD COLUMN is_connector INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN outside TEXT;
  ALTER TABLE messages ADD COLUMN out TEXT;
  ALTER TABLE messages ADD COLUMN thread_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL;
  CREATE INDEX messages_thread ON messages(thread_id) WHERE thread_id IS NOT NULL;
  CREATE TABLE connectors (
    user_id  INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    describe TEXT
  );
  CREATE TABLE connector_channels (
    conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    connector_id    INTEGER NOT NULL REFERENCES connectors(user_id) ON DELETE CASCADE,
    state           TEXT,
    problem         TEXT
  );
  CREATE INDEX connector_channels_connector ON connector_channels(connector_id);
  CREATE TABLE connector_settings (
    conversation_id INTEGER NOT NULL REFERENCES connector_channels(conversation_id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    value           BLOB NOT NULL,
    PRIMARY KEY (conversation_id, name)
  );
  CREATE TABLE connector_threads (
    conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    channel_id      INTEGER NOT NULL REFERENCES connector_channels(conversation_id) ON DELETE CASCADE,
    ref             TEXT NOT NULL,
    recipients      TEXT,
    assignee_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    pinned          INTEGER NOT NULL DEFAULT 0,
    UNIQUE (channel_id, ref)
  );
  CREATE INDEX connector_threads_assignee ON connector_threads(assignee_id) WHERE assignee_id IS NOT NULL;
  CREATE TABLE connector_refs (
    channel_id INTEGER NOT NULL REFERENCES connector_channels(conversation_id) ON DELETE CASCADE,
    ref        TEXT NOT NULL,
    message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    PRIMARY KEY (channel_id, ref)
  );
  CREATE INDEX connector_refs_message ON connector_refs(message_id) WHERE message_id IS NOT NULL;
  CREATE TABLE connector_events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    connector_id    INTEGER NOT NULL REFERENCES connectors(user_id) ON DELETE CASCADE,
    channel_id      INTEGER REFERENCES connector_channels(conversation_id) ON DELETE CASCADE,
    conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE,
    message_id      INTEGER REFERENCES messages(id) ON DELETE CASCADE,
    user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
    type            TEXT NOT NULL,
    body            TEXT NOT NULL,
    acked           INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX connector_events_connector ON connector_events(connector_id, id);
  CREATE INDEX connector_events_message ON connector_events(message_id) WHERE message_id IS NOT NULL;
  `,
  // v16: themes that people made. `theme`: JSON, see ThemeSchema
  `CREATE TABLE themes (name TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, theme TEXT NOT NULL);`,
  // v17: connectors that come with /dev/x; what a connector keeps with a thread (JSON)
  `
  ALTER TABLE connectors ADD COLUMN builtin INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE connector_threads ADD COLUMN data TEXT;
  `,
  // v18: messages without a command that go outside. plain: the command they go out as, NULL = off. connector_plain_ok: who
  // confirmed that once. team: a message that's only for the people here, in a conversation with someone outside
  `
  ALTER TABLE connector_channels ADD COLUMN plain TEXT;
  ALTER TABLE messages ADD COLUMN team INTEGER;
  CREATE TABLE connector_plain_ok (
    conversation_id INTEGER NOT NULL REFERENCES connector_channels(conversation_id) ON DELETE CASCADE,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (conversation_id, user_id)
  ) WITHOUT ROWID;
  `,
  // v19: where conversations from outside stand. connector_seen: up to which of their messages each person has read, kept when they
  // leave the thread. passing: they're only in the thread because they looked at it, so going on takes them out again.
  `
  CREATE TABLE connector_seen (
    conversation_id INTEGER NOT NULL REFERENCES connector_threads(conversation_id) ON DELETE CASCADE,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_id      INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
  ) WITHOUT ROWID;
  INSERT INTO connector_seen (conversation_id, user_id, message_id)
    SELECT m.conversation_id, m.user_id, m.last_read_message_id FROM members m JOIN connector_threads t ON t.conversation_id = m.conversation_id JOIN users u ON u.id = m.user_id WHERE u.is_bot = 0;
  ALTER TABLE members ADD COLUMN passing INTEGER NOT NULL DEFAULT 0;
  UPDATE members SET passing = 1 WHERE EXISTS (SELECT 1 FROM connector_threads t WHERE t.conversation_id = members.conversation_id AND t.assignee_id IS NOT members.user_id)
    AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.conversation_id = members.conversation_id AND x.user_id = members.user_id);
  `,
  // v20: each user's own function keys. JSON, see KeyMap
  `ALTER TABLE users ADD COLUMN keys TEXT;`,
  // v21: how what came in stands outside, as its connector said last (POST /messages/sync). NULL: it never said.
  `ALTER TABLE connector_refs ADD COLUMN gone INTEGER; ALTER TABLE connector_refs ADD COLUMN read INTEGER;`,
];

/** A database with a higher one is from a newer server. */
export const schemaVersion = MIGRATIONS.length;

const now = () => new Date().toISOString();

export class StoreError extends Error {}

export interface BotChange {
  conversationId: number;
  botId: number;
  all: boolean;
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string | null;
  invite_hash: string | null;
  invite_expires: string | null;
  is_admin: number;
  created_at: string;
  sso_subject: string | null;
  sso_issuer: string | null;
  is_bot: number;
  is_connector: number;
}

/** What a message has when a connector is involved. */
export interface MessageExtra {
  outside?: NonNullable<Message["outside"]>;
  out?: NonNullable<Message["out"]>;
  threadId?: number;
  team?: boolean;
}

/** After the name of someone outside. Usernames can't have these, so nobody can pose as someone here. */
export const outsideName = (o: NonNullable<Message["outside"]>): string => `${o.name} ${o.how === "out" ? "→" : o.how === "note" ? "✎" : "⇄"}`;

export interface UserRecord extends User {
  /** Not someone to talk to, only a name and a token. */
  connector?: boolean;
  passwordHash: string | null;
  hasInvite: boolean;
  createdAt: string;
  ssoSubject: string | null;
  /** Null until they sign in with SSO again, for accounts linked before it was stored. */
  ssoIssuer: string | null;
}

export interface AuthedDevice {
  user: User;
  /** It's a connector: it may use nothing but /api/connector. */
  connector: boolean;
  deviceId: number;
  /** The session began with an SSO sign-in, or with an SSH key that was added in such a session. */
  ssoVerified: boolean;
}

export interface PluginRecord {
  id: number;
  name: string;
  url: string;
  /** Its secret is computed from this (see plugins.ts). */
  keyId: string;
  enabled: boolean;
  /** The commit, for one installed from GitHub. Null: it runs at its address. */
  sha: string | null;
  /** What its links may start with, besides http and https. */
  links: string[];
}

/** A plugin installed from GitHub, in one of its versions. */
export interface RepoPlugin {
  id: number;
  name: string;
  repo: string;
  repoId: number;
  ref: string | null;
  token: Buffer | null;
  sha: string;
  date: string;
  message: string;
  manifest: Manifest;
}
interface NewVersion {
  sha: string;
  date: string;
  message: string;
  manifest: Manifest;
  /** JSON: path → base64. */
  files: string;
  by: string;
}

const PLUGIN_SELECT =
  "SELECT p.id, p.name, p.url, p.key_id AS keyId, p.enabled, p.links, (SELECT v.sha FROM plugin_versions v WHERE v.plugin_id = p.id AND v.role = 'current') AS sha FROM plugins p";
const toPlugin = (r: Omit<PluginRecord, "enabled" | "links"> & { enabled: number; links: string }): PluginRecord => ({ ...r, enabled: r.enabled === 1, links: r.links.split(" ").filter(Boolean) });

export interface FileRecord {
  id: string;
  messageId: number | null;
  conversationId: number | null;
  name: string;
  size: number;
  contentType: string;
  createdAt: string;
  expired: boolean;
}

interface ConversationRow {
  id: number;
  type: Conversation["type"];
  name: string | null;
  topic: string | null;
  last_read_message_id: number;
  notify: NotifyLevel;
  unread: number;
  last_message_id: number | null;
  members: string;
  parent_id: number | null;
  archived_at: string | null;
  bot_mode: string | null;
  bots_read: number;
  cleared_to: number | null;
  connector: string | null;
  connector_commands: string | null;
  connector_ref: string | null;
  connector_typing: number | null;
  plain: string | null;
  passing: number;
  plain_ok: number;
  recipients: string | null;
  assignee: string | null;
  pinned: number | null;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  username: string | null;
  kind: MessageKind;
  body: string;
  created_at: string;
  edited_at: string | null;
  plugin: string | null;
  links: string | null;
  outside: string | null;
  out: string | null;
  thread_id: number | null;
  team: number | null;
  file_id: string | null;
  file_name: string | null;
  file_size: number | null;
  file_type: string | null;
  file_expired: number | null;
}

const toUser = (r: UserRow): UserRecord => ({
  id: r.id,
  username: r.username,
  isAdmin: r.is_admin === 1,
  ...(r.is_bot ? { bot: true } : {}),
  ...(r.is_connector ? { connector: true } : {}),
  passwordHash: r.password_hash,
  hasInvite: r.invite_hash !== null,
  createdAt: r.created_at,
  ssoSubject: r.sso_subject,
  ssoIssuer: r.sso_issuer,
});

/** The relative download path of a file; clients resolve it against their server URL. */
export const fileUrl = (id: string, name: string) => `/f/${id}/${encodeURIComponent(name)}`;

const MESSAGE_SELECT = `
  SELECT m.id, m.conversation_id, u.username, m.kind, m.body, m.created_at, m.edited_at, m.plugin, m.links, m.outside, m.out, m.thread_id, m.team,
         f.id AS file_id, f.name AS file_name, f.size AS file_size, f.content_type AS file_type, f.expired AS file_expired
  FROM messages m
  LEFT JOIN users u ON u.id = m.user_id
  LEFT JOIN files f ON f.message_id = m.id`;

/**
 * What a bot may see of messages `m`, the one rule for live messages, history, catch-up and search. Its own messages, and from
 * people here (never other bots, so two bots can't answer each other forever, nor what connectors bring in) since it joined: all of them in a dm, in a thread
 * (it's only in those it was brought into) or from reads_all_from on (see syncBots), otherwise only those that mention it (a
 * plugin's answer never does). Takes the bot's id.
 */
const BOT_SEES = `EXISTS (
  SELECT 1 FROM members bm JOIN users b ON b.id = bm.user_id JOIN conversations bc ON bc.id = bm.conversation_id
  WHERE bm.user_id = ? AND bm.conversation_id = m.conversation_id AND (m.user_id = b.id OR (
    m.kind <> 'system' AND m.created_at >= bm.joined_at
    AND EXISTS (SELECT 1 FROM users a WHERE a.id = m.user_id AND a.is_bot = 0)
    AND (bc.type = 'dm' OR bc.parent_id IS NOT NULL OR m.id > bm.reads_all_from OR (m.plugin IS NULL AND mentions(m.body, b.username))))))`;

/** Messages `i` that someone outside wrote to us. */
export const INCOMING = "i.kind <> 'system' AND i.outside IS NOT NULL AND json_extract(i.outside, '$.how') IS NULL";

/** A channel's line about a conversation from outside that's archived, or that has a later line. */
const hiddenLine = (m: string) => `(${m}.thread_id IS NOT NULL AND ${m}.kind <> 'system' AND EXISTS (
  SELECT 1 FROM connector_threads lt JOIN conversations lc ON lc.id = lt.conversation_id WHERE lt.conversation_id = ${m}.thread_id AND lt.channel_id = ${m}.conversation_id
    AND (lc.archived_at IS NOT NULL OR EXISTS (SELECT 1 FROM messages l2 WHERE l2.thread_id = ${m}.thread_id AND l2.conversation_id = ${m}.conversation_id AND l2.id > ${m}.id AND l2.kind <> 'system'))))`;

function toMessage(r: MessageRow): Message {
  const file: FileInfo | null = r.file_id
    ? { id: r.file_id, name: r.file_name!, size: r.file_size!, contentType: r.file_type!, url: fileUrl(r.file_id, r.file_name!), expired: r.file_expired === 1 }
    : null;
  const outside = r.outside ? (JSON.parse(r.outside) as NonNullable<Message["outside"]>) : null;
  return {
    id: r.id,
    conversationId: r.conversation_id,
    username: r.kind === "system" ? "" : outside ? outsideName(outside) : (r.username ?? "(deleted)"),
    kind: r.kind,
    body: r.body,
    file,
    createdAt: r.created_at,
    editedAt: r.edited_at,
    ...(r.plugin && r.kind === "text" ? { plugin: r.plugin } : {}),
    ...(r.links && r.kind === "text" ? { links: JSON.parse(r.links) as string[] } : {}),
    ...(outside && r.kind !== "system" ? { outside } : {}),
    ...(r.out && r.kind !== "system" ? { out: JSON.parse(r.out) as NonNullable<Message["out"]> } : {}),
    ...(r.team && r.kind !== "system" ? { team: true } : {}),
    ...(r.thread_id && r.kind !== "system" ? { threadId: r.thread_id } : {}),
  };
}

function toConversation(r: ConversationRow): Conversation {
  return {
    id: r.id,
    type: r.type,
    name: r.name,
    topic: r.topic,
    members: (JSON.parse(r.members) as string[]).sort(),
    unread: r.unread,
    lastReadMessageId: r.last_read_message_id,
    lastMessageId: r.last_message_id,
    notify: r.notify,
    ...(r.parent_id ? { parentId: r.parent_id } : {}),
    ...(r.archived_at ? { archived: true } : {}),
    ...(r.bot_mode ? { bots: r.bot_mode } : {}),
    ...(r.bots_read ? { botsRead: true } : {}),
    ...(r.cleared_to ? { clearedTo: r.cleared_to } : {}),
    ...(r.connector
      ? {
          connector: {
            name: r.connector,
            ...(r.parent_id ? {} : { commands: r.connector_commands ? (JSON.parse(r.connector_commands) as ConnectorCommand[]) : [], ...(r.plain ? { plain: { command: r.plain, ok: r.plain_ok === 1 } } : {}), ...(r.connector_typing ? { typing: true } : {}), lines: true }),
            ...(r.connector_ref !== null ? { linked: true, ...(r.passing ? { passing: true } : {}) } : {}),
            ...(r.recipients ? { to: JSON.parse(r.recipients) as Record<string, string> } : {}),
            ...(r.assignee ? { assignee: r.assignee } : {}),
            ...(r.pinned ? { pinned: true } : {}),
          },
        }
      : {}),
  };
}

/**
 * Turns what someone typed into an FTS5 query: every word must appear, the last one as a prefix.
 * Quotes each term so FTS5 operators in the input are treated as text.
 */
export function ftsQuery(input: string): string | null {
  const terms = input.match(/[\p{L}\p{N}_]+/gu);
  if (!terms?.length) return null;
  return terms.map((t, i) => `"${t}"${i === terms.length - 1 ? "*" : ""}`).join(" ");
}

export class Store {
  readonly db: Database.Database;

  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.db.function("mentions", { deterministic: true }, (body, name) => (mentions(String(body), String(name)) ? 1 : 0));
    this.migrate();
    this.ensureChannel("general", "Everyone, everything");
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const version = this.db.pragma("user_version", { simple: true }) as number;
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.db.transaction(() => {
        this.db.exec(MIGRATIONS[v]!);
        this.db.pragma(`user_version = ${v + 1}`);
      })();
    }
  }

  // ------------------------------------------------------------------ users

  /** Creates a user with a one-time invite code (returned in clear, stored hashed). Joins #general. */
  createUser(username: string, opts: { admin?: boolean } = {}): { user: UserRecord; invite: string } {
    const invite = newInviteCode();
    return this.db.transaction(() => {
      const info = this.db
        .prepare("INSERT INTO users (username, invite_hash, invite_expires, is_admin, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(username, sha256(normalizeInvite(invite)), new Date(Date.now() + INVITE_TTL_MS).toISOString(), opts.admin ? 1 : 0, now());
      const userId = Number(info.lastInsertRowid);
      this.addMember(this.ensureChannel("general"), userId);
      return { user: this.getUserById(userId)!, invite };
    })();
  }

  // ------------------------------------------------------------------- bots

  /** Creates a bot: no password or invite code, and in no conversation until someone invites it. The token is returned once. */
  createBot(username: string): { user: UserRecord; token: string } {
    return this.db.transaction(() => {
      const info = this.db.prepare("INSERT INTO users (username, is_bot, created_at) VALUES (?, 1, ?)").run(username, now());
      const user = this.getUserById(Number(info.lastInsertRowid))!;
      return { user, token: this.newBotToken(user.id) };
    })();
  }

  /** Replaces a bot's token. */
  newBotToken(userId: number): string {
    return this.db.transaction(() => {
      this.revokeAllDevices(userId);
      return this.createDevice(userId, "bot", { token: newBotToken() }).token;
    })();
  }

  listBots(): (Omit<BotInfo, "presence"> & { id: number })[] {
    return this.db
      .prepare(
        `SELECT u.id, u.username, (SELECT MAX(last_used_at) FROM devices d WHERE d.user_id = u.id) AS lastSeenAt,
                (SELECT COUNT(*) FROM members m JOIN conversations c ON c.id = m.conversation_id WHERE m.user_id = u.id AND c.parent_id IS NULL) AS conversations,
                (SELECT COUNT(*) FROM members m WHERE m.user_id = u.id AND m.reads_all_from IS NOT NULL) AS readsAll
         FROM users u WHERE u.is_bot = 1 AND u.is_connector = 0 ORDER BY u.username`,
      )
      .all() as (Omit<BotInfo, "presence"> & { id: number })[];
  }

  isBot(userId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM users WHERE id = ? AND is_bot = 1").get(userId);
  }

  /** Lets one bot get every message in a conversation from now on, or no longer. Returns false if nothing changed for it. */
  setReadsAll(conversationId: number, botId: number, all: boolean): boolean {
    this.db.prepare("UPDATE members SET reads_all_set = ? WHERE conversation_id = ? AND user_id = ?").run(all ? 1 : 0, conversationId, botId);
    return this.syncBots(conversationId).length > 0;
  }

  readsAll(conversationId: number, botId: number): boolean {
    return this.botsReadingAll(conversationId).includes(botId);
  }

  /** What every bot in a channel or group reads, also those that come later. Replaces what was set per bot. Returns false if it was like that. */
  setBotMode(conversationId: number, mode: BotMode): boolean {
    const value = mode === "auto" ? null : mode;
    const changed = this.db.prepare("UPDATE conversations SET bot_mode = ? WHERE id = ? AND bot_mode IS NOT ?").run(value, conversationId, value).changes;
    const cleared = this.db.prepare("UPDATE members SET reads_all_set = 0 WHERE conversation_id = ? AND reads_all_set = 1").run(conversationId).changes;
    this.syncBots(conversationId);
    return changed + cleared > 0;
  }

  botMode(conversationId: number): BotMode {
    const r = this.db.prepare("SELECT bot_mode FROM conversations WHERE id = ?").get(conversationId) as { bot_mode: "all" | "mentions" | null } | undefined;
    return r?.bot_mode ?? "auto";
  }

  private botChanges: BotChange[] = [];

  /** Bots that started or stopped getting every message because someone came or left, since the last call. */
  takeBotChanges(): BotChange[] {
    return this.botChanges.splice(0);
  }

  /**
   * Brings reads_all_from in line with the settings and who's in the conversation. Starting always means "from now on": a bot never
   * gets what people wrote before that, like those who have left since.
   */
  private syncBots(conversationId: number): BotChange[] {
    const rows = this.db
      .prepare(
        `SELECT m.user_id AS botId, m.reads_all_from IS NOT NULL AS reads,
                m.reads_all_set = 1 OR c.bot_mode IS 'all' OR (c.bot_mode IS NULL
                  AND (SELECT COUNT(*) FROM members h JOIN users p ON p.id = h.user_id WHERE h.conversation_id = c.id AND p.is_bot = 0) = 1) AS wanted
         FROM members m JOIN users u ON u.id = m.user_id JOIN conversations c ON c.id = m.conversation_id
         WHERE m.conversation_id = ? AND u.is_bot = 1 AND c.type <> 'dm' AND c.parent_id IS NULL`,
      )
      .all(conversationId) as { botId: number; reads: number; wanted: number }[];
    const changes = rows.filter((r) => r.reads !== r.wanted).map((r) => ({ conversationId, botId: r.botId, all: r.wanted === 1 }));
    for (const c of changes)
      this.db
        .prepare("UPDATE members SET reads_all_from = CASE WHEN ? THEN (SELECT COALESCE(MAX(id), 0) FROM messages WHERE conversation_id = ?) END WHERE conversation_id = ? AND user_id = ?")
        .run(c.all ? 1 : 0, conversationId, conversationId, c.botId);
    return changes;
  }

  botSees(messageId: number, botId: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM messages m WHERE m.id = ? AND ${BOT_SEES}`).get(messageId, botId);
  }

  /** The people and bots a user shares a conversation with. */
  usernamesAround(userId: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT u.username FROM members mine JOIN members m ON m.conversation_id = mine.conversation_id
         JOIN users u ON u.id = m.user_id WHERE mine.user_id = ? ORDER BY u.username`,
      )
      .all(userId) as { username: string }[];
    return rows.map((r) => r.username);
  }

  private refuseBots(userId: number, what: string): void {
    if (this.isBot(userId)) throw new StoreError(`Bots can't ${what}`);
  }

  /** Replaces the password with a new invite code, signs out every device and removes their SSH keys (lost laptop). */
  resetUser(userId: number): string {
    this.refuseBots(userId, "have a password (they have a token)");
    const invite = newInviteCode();
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE users SET password_hash = NULL, invite_hash = ?, invite_expires = ? WHERE id = ?")
        .run(sha256(normalizeInvite(invite)), new Date(Date.now() + INVITE_TTL_MS).toISOString(), userId);
      this.db.prepare("DELETE FROM devices WHERE user_id = ?").run(userId);
      this.db.prepare("DELETE FROM ssh_keys WHERE user_id = ?").run(userId);
    })();
    return invite;
  }

  deleteUser(userId: number): void {
    const ids = this.db.prepare("SELECT conversation_id AS id FROM members WHERE user_id = ?").all(userId) as { id: number }[];
    this.db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    for (const { id } of ids) this.botChanges.push(...this.syncBots(id));
  }

  getUserByName(username: string): UserRecord | null {
    const r = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined;
    return r ? toUser(r) : null;
  }

  getUserById(id: number): UserRecord | null {
    const r = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    return r ? toUser(r) : null;
  }

  getUserBySsoSubject(sub: string): UserRecord | null {
    const r = this.db.prepare("SELECT * FROM users WHERE sso_subject = ?").get(sub) as UserRow | undefined;
    return r ? toUser(r) : null;
  }

  /** A setting of the server. A Buffer: an encrypted one. */
  getSetting(name: string): string | Buffer | null {
    return (this.db.prepare("SELECT value FROM settings WHERE name = ?").get(name) as { value: string | Buffer } | undefined)?.value ?? null;
  }
  setSetting(name: string, value: string | Buffer | null): void {
    if (value === null) this.db.prepare("DELETE FROM settings WHERE name = ?").run(name);
    else this.db.prepare("INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(name, value);
  }

  /** Someone has an account. False: the server is new. */
  hasPeople(): boolean {
    return this.db.prepare("SELECT 1 FROM users WHERE is_bot = 0 LIMIT 1").get() !== undefined;
  }

  setAdmin(userId: number, admin: boolean): void {
    if (admin) this.refuseBots(userId, "be admins");
    this.db.prepare("UPDATE users SET is_admin = ? WHERE id = ?").run(admin ? 1 : 0, userId);
  }

  /** Their list of servers. Null: they don't keep it here. */
  getServers(userId: number): SavedServer[] | null {
    const row = this.db.prepare("SELECT servers FROM users WHERE id = ?").get(userId) as { servers: string | null } | undefined;
    return row?.servers ? (JSON.parse(row.servers) as SavedServer[]) : null;
  }
  setServers(userId: number, servers: SavedServer[] | null): void {
    this.db.prepare("UPDATE users SET servers = ? WHERE id = ?").run(servers && JSON.stringify(servers), userId);
  }

  getTheme(userId: number): string | null {
    return (this.db.prepare("SELECT theme FROM users WHERE id = ?").get(userId) as { theme: string | null } | undefined)?.theme ?? null;
  }

  getKeys(userId: number): KeyMap {
    const keys = this.db.prepare("SELECT keys FROM users WHERE id = ?").pluck().get(userId) as string | null | undefined;
    return keys ? (JSON.parse(keys) as KeyMap) : {};
  }
  /** `scope`: "all", or a conversation's id. null: not set anymore. */
  changeKeys(userId: number, scope: string, changes: Record<string, string | null | undefined>): KeyMap {
    const keys = this.getKeys(userId);
    const now = { ...keys[scope] };
    for (const [key, command] of Object.entries(changes)) {
      if (command) now[key] = command;
      else if (command === null) delete now[key]; // undefined: not one of the changes
    }
    if (Object.keys(now).length) keys[scope] = now;
    else delete keys[scope];
    // What's gone, or left, takes its keys along
    for (const id of Object.keys(keys)) if (id !== "all" && !this.isMember(Number(id), userId)) delete keys[id];
    this.db.prepare("UPDATE users SET keys = ? WHERE id = ?").run(JSON.stringify(keys), userId);
    return keys;
  }

  listThemes(): SavedTheme[] {
    const rows = this.db.prepare("SELECT t.name, u.username AS by, t.theme FROM themes t LEFT JOIN users u ON u.id = t.user_id ORDER BY t.name").all() as { name: string; by: string | null; theme: string }[];
    return rows.map((r) => ({ name: r.name, by: r.by ?? "", theme: JSON.parse(r.theme) as Theme }));
  }
  /** Who made it stays who made it. */
  saveTheme(name: string, theme: Theme, userId: number): void {
    this.db.prepare("INSERT INTO themes (name, user_id, theme) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET theme = excluded.theme").run(name, userId, JSON.stringify(theme));
  }
  deleteTheme(name: string): void {
    this.db.prepare("DELETE FROM themes WHERE name = ?").run(name);
  }

  setTheme(userId: number, theme: string): void {
    this.db.prepare("UPDATE users SET theme = ? WHERE id = ?").run(theme, userId);
  }

  /** Records who just signed in to this account with SSO: both values from the verified token. */
  setSso(userId: number, issuer: string, subject: string): void {
    this.refuseBots(userId, "sign in with SSO");
    this.db.transaction(() => {
      const before = this.getUserById(userId);
      if (before && (before.ssoIssuer !== issuer || before.ssoSubject !== subject)) {
        // What was verified before was another identity.
        this.db.prepare("UPDATE devices SET sso_verified = 0 WHERE user_id = ?").run(userId);
        this.db.prepare("UPDATE ssh_keys SET sso_verified = 0 WHERE user_id = ?").run(userId);
      }
      this.db.prepare("UPDATE users SET sso_issuer = ?, sso_subject = ? WHERE id = ?").run(issuer, subject, userId);
    })();
  }

  listUsers(): (UserRecord & { devices: number; keys: number; lastSeenAt: string | null })[] {
    const rows = this.db
      .prepare(
        `SELECT u.*, (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.ephemeral = 0) AS devices,
                (SELECT COUNT(*) FROM ssh_keys k WHERE k.user_id = u.id) AS keys,
                (SELECT MAX(last_used_at) FROM devices d WHERE d.user_id = u.id) AS last_seen
         FROM users u ORDER BY username`,
      )
      .all() as (UserRow & { devices: number; keys: number; last_seen: string | null })[];
    return rows.map((r) => ({ ...toUser(r), devices: r.devices, keys: r.keys, lastSeenAt: r.last_seen }));
  }

  /** Everyone, bots included, but not connectors. */
  accounts(): { username: string; bot: boolean }[] {
    return (this.db.prepare("SELECT username, is_bot FROM users WHERE is_connector = 0 ORDER BY username").all() as { username: string; is_bot: number }[]).map((r) => ({ username: r.username, bot: r.is_bot === 1 }));
  }

  /** True if `code` is this user's unexpired invite code. */
  checkInvite(userId: number, code: string): boolean {
    const r = this.db.prepare("SELECT invite_hash, invite_expires FROM users WHERE id = ?").get(userId) as
      | Pick<UserRow, "invite_hash" | "invite_expires">
      | undefined;
    if (!r?.invite_hash || !r.invite_expires) return false;
    if (new Date(r.invite_expires).getTime() < Date.now()) return false;
    return r.invite_hash === sha256(normalizeInvite(code));
  }

  /** Sets the password and uses up the invite code. */
  setPassword(userId: number, passwordHash: string): void {
    this.db.prepare("UPDATE users SET password_hash = ?, invite_hash = NULL, invite_expires = NULL WHERE id = ?").run(passwordHash, userId);
  }

  // ---------------------------------------------------------------- devices

  /** Issues a device token. The token is returned once; only its hash is kept. Ephemeral = an SSH session. */
  createDevice(userId: number, name: string, opts: { ephemeral?: boolean; token?: string; ssoVerified?: boolean } = {}): { token: string; deviceId: number } {
    const token = opts.token ?? newToken();
    const info = this.db
      .prepare("INSERT INTO devices (user_id, name, token_hash, created_at, last_used_at, ephemeral, sso_verified) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(userId, name, sha256(token), now(), now(), opts.ephemeral ? 1 : 0, opts.ssoVerified ? 1 : 0);
    return { token, deviceId: Number(info.lastInsertRowid) };
  }

  /** Removes SSH session tokens left over from a crash or restart. */
  deleteEphemeralDevices(): number {
    return this.db.prepare("DELETE FROM devices WHERE ephemeral = 1").run().changes;
  }

  /** Null: it was signed out. */
  deviceKind(deviceId: number): "normal" | "ssh" | null {
    const row = this.db.prepare("SELECT ephemeral FROM devices WHERE id = ?").get(deviceId) as { ephemeral: number } | undefined;
    return row ? (row.ephemeral ? "ssh" : "normal") : null;
  }

  deleteDevice(deviceId: number): void {
    this.db.prepare("DELETE FROM devices WHERE id = ?").run(deviceId);
  }

  /** Resolves a bearer token to its user and device, and records the use. */
  authenticate(token: string): AuthedDevice | null {
    const r = this.db
      .prepare(`SELECT d.id AS device_id, d.last_used_at, d.sso_verified, u.* FROM devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ?`)
      .get(sha256(token)) as (UserRow & { device_id: number; last_used_at: string | null; sso_verified: number }) | undefined;
    if (!r) return null;
    // Write at most once a minute per device.
    if (!r.last_used_at || Date.now() - new Date(r.last_used_at).getTime() > 60_000) {
      this.db.prepare("UPDATE devices SET last_used_at = ? WHERE id = ?").run(now(), r.device_id);
    }
    const u = toUser(r);
    return { user: { id: u.id, username: u.username, isAdmin: u.isAdmin, ...(u.bot ? { bot: true } : {}) }, connector: u.connector ?? false, deviceId: r.device_id, ssoVerified: r.sso_verified === 1 };
  }

  deviceExists(deviceId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM devices WHERE id = ?").get(deviceId);
  }

  listDevices(userId: number, currentDeviceId?: number): Device[] {
    const rows = this.db
      .prepare("SELECT id, name, created_at, last_used_at FROM devices WHERE user_id = ? AND ephemeral = 0 ORDER BY id")
      .all(userId) as { id: number; name: string; created_at: string; last_used_at: string | null }[];
    return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at, current: r.id === currentDeviceId }));
  }

  /** Deletes a device (signs it out). Returns false if it isn't this user's. */
  revokeDevice(userId: number, deviceId: number): boolean {
    return this.db.prepare("DELETE FROM devices WHERE id = ? AND user_id = ?").run(deviceId, userId).changes > 0;
  }

  /** Signs out every device of a user; returns the device ids. */
  revokeAllDevices(userId: number): number[] {
    const ids = (this.db.prepare("SELECT id FROM devices WHERE user_id = ?").all(userId) as { id: number }[]).map((r) => r.id);
    this.db.prepare("DELETE FROM devices WHERE user_id = ?").run(userId);
    return ids;
  }

  // ----------------------------------------------------------------- ssh keys

  /** `ssoVerified`: it's added in a session that is (a session started with the key then is too). */
  addSshKey(userId: number, k: { name: string; algo: string; publicKey: string; fingerprint: string }, ssoVerified = false): SshKey {
    this.refuseBots(userId, "have SSH keys");
    const existing = this.db.prepare("SELECT user_id FROM ssh_keys WHERE fingerprint = ?").get(k.fingerprint) as { user_id: number } | undefined;
    if (existing) throw new StoreError(existing.user_id === userId ? "That key is already added" : "That key belongs to another user");
    const info = this.db
      .prepare("INSERT INTO ssh_keys (user_id, name, algo, public_key, fingerprint, created_at, sso_verified) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(userId, k.name, k.algo, k.publicKey, k.fingerprint, now(), ssoVerified ? 1 : 0);
    return this.listSshKeys(userId).find((x) => x.id === Number(info.lastInsertRowid))!;
  }

  listSshKeys(userId: number): SshKey[] {
    const rows = this.db
      .prepare("SELECT id, name, algo, fingerprint, created_at, last_used_at FROM ssh_keys WHERE user_id = ? ORDER BY id")
      .all(userId) as { id: number; name: string; algo: string; fingerprint: string; created_at: string; last_used_at: string | null }[];
    return rows.map((r) => ({ id: r.id, name: r.name, algo: r.algo, fingerprint: r.fingerprint, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  deleteSshKey(userId: number, keyId: number): boolean {
    return this.db.prepare("DELETE FROM ssh_keys WHERE id = ? AND user_id = ?").run(keyId, userId).changes > 0;
  }

  /** The key (and its owner) with this fingerprint. */
  findSshKey(fingerprint: string): { keyId: number; algo: string; publicKey: string; user: UserRecord; ssoVerified: boolean } | null {
    const r = this.db.prepare("SELECT id, user_id, algo, public_key, sso_verified FROM ssh_keys WHERE fingerprint = ?").get(fingerprint) as
      | { id: number; user_id: number; algo: string; public_key: string; sso_verified: number }
      | undefined;
    if (!r) return null;
    const user = this.getUserById(r.user_id);
    return user ? { keyId: r.id, algo: r.algo, publicKey: r.public_key, user, ssoVerified: r.sso_verified === 1 } : null;
  }

  touchSshKey(keyId: number): void {
    this.db.prepare("UPDATE ssh_keys SET last_used_at = ? WHERE id = ?").run(now(), keyId);
  }

  // ---------------------------------------------------------------- plugins

  addPlugin(name: string, url: string, keyId: string): PluginRecord {
    if (this.getPlugin(name)) throw new StoreError(`There's already a plugin named ${name}`);
    this.db.prepare("INSERT INTO plugins (name, url, key_id, created_at) VALUES (?, ?, ?, ?)").run(name, url, keyId, now());
    return this.getPlugin(name)!;
  }

  getPlugin(name: string): PluginRecord | null {
    const r = this.db.prepare(`${PLUGIN_SELECT} WHERE p.name = ?`).get(name) as Parameters<typeof toPlugin>[0] | undefined;
    return r ? toPlugin(r) : null;
  }

  listPlugins(): (PluginRecord & { things: string[] })[] {
    const things = this.db.prepare("SELECT name FROM plugin_things WHERE plugin_id = ? ORDER BY name").pluck();
    return (this.db.prepare(`${PLUGIN_SELECT} ORDER BY p.name`).all() as Parameters<typeof toPlugin>[0][]).map((r) => ({ ...toPlugin(r), things: things.all(r.id) as string[] }));
  }

  updatePlugin(id: number, change: { name?: string; url?: string; keyId?: string; enabled?: boolean }): void {
    this.db
      .prepare("UPDATE plugins SET name = COALESCE(?, name), url = COALESCE(?, url), key_id = COALESCE(?, key_id), enabled = COALESCE(?, enabled) WHERE id = ?")
      .run(change.name ?? null, change.url ?? null, change.keyId ?? null, change.enabled === undefined ? null : change.enabled ? 1 : 0, id);
  }

  /** May this person use this command of a plugin? */
  mayUse(pluginId: number, command: string, username: string): boolean {
    const rule = this.db.prepare("SELECT command, everyone, admins FROM plugin_access WHERE plugin_id = ? AND command IN (?, '') ORDER BY command = '' LIMIT 1").get(pluginId, command) as { command: string; everyone: number; admins: number } | undefined;
    if (!rule || rule.everyone) return true;
    const user = this.getUserByName(username);
    if (!user) return false;
    return (rule.admins === 1 && user.isAdmin) || !!this.db.prepare("SELECT 1 FROM plugin_access_users WHERE plugin_id = ? AND command = ? AND user_id = ?").get(pluginId, rule.command, user.id);
  }

  /** command '': for the whole plugin. */
  setPluginAccess(pluginId: number, command: string, rule: { everyone: boolean; admins: boolean; userIds: number[] }): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM plugin_access WHERE plugin_id = ? AND command = ?").run(pluginId, command);
      // "Everyone" needs no rule, unless it's the exception to the plugin's own.
      if (rule.everyone && (!command || !this.db.prepare("SELECT 1 FROM plugin_access WHERE plugin_id = ? AND command = ''").get(pluginId))) return;
      this.db.prepare("INSERT INTO plugin_access (plugin_id, command, everyone, admins) VALUES (?, ?, ?, ?)").run(pluginId, command, rule.everyone ? 1 : 0, rule.admins ? 1 : 0);
      for (const id of rule.userIds) this.db.prepare("INSERT OR IGNORE INTO plugin_access_users (plugin_id, command, user_id) VALUES (?, ?, ?)").run(pluginId, command, id);
    })();
  }

  pluginAccess(pluginId: number): PluginAccess[] {
    const users = this.db.prepare("SELECT u.username FROM plugin_access_users a JOIN users u ON u.id = a.user_id WHERE a.plugin_id = ? AND a.command = ? ORDER BY u.username").pluck();
    return (this.db.prepare("SELECT command, everyone, admins FROM plugin_access WHERE plugin_id = ? ORDER BY command").all(pluginId) as { command: string; everyone: number; admins: number }[]).map((r) => ({
      command: r.command || null,
      everyone: r.everyone === 1,
      admins: r.admins === 1,
      users: users.all(pluginId, r.command) as string[],
    }));
  }

  addRepoPlugin(p: { name: string; keyId: string; repo: string; repoId: number; ref: string | null } & NewVersion): PluginRecord {
    return this.db.transaction(() => {
      const { id } = this.addPlugin(p.name, `https://github.com/${p.repo}`, p.keyId);
      this.db.prepare("INSERT INTO plugin_repos (plugin_id, repo, repo_id, ref) VALUES (?, ?, ?, ?)").run(id, p.repo, p.repoId, p.ref);
      this.addVersion(id, p);
      return this.getPlugin(p.name)!;
    })();
  }

  private addVersion(id: number, v: NewVersion): void {
    this.db
      .prepare("INSERT INTO plugin_versions (plugin_id, role, sha, date, message, manifest, files, installed_by, installed_at) VALUES (?, 'current', ?, ?, ?, ?, ?, ?, ?)")
      .run(id, v.sha, v.date, v.message, JSON.stringify(v.manifest), v.files, v.by, now());
  }

  /** The new version. The one so far stays as the previous one. */
  updateRepoPlugin(id: number, v: NewVersion): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM plugin_versions WHERE plugin_id = ? AND role = 'previous'").run(id);
      this.db.prepare("UPDATE plugin_versions SET role = 'previous' WHERE plugin_id = ?").run(id);
      this.addVersion(id, v);
    })();
  }

  /** Back to the previous version. The current one then is the previous one. */
  swapRepoPlugin(id: number): void {
    this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM plugin_versions WHERE plugin_id = ? AND role = 'current'").get(id) as Record<string, unknown>;
      this.db.prepare("DELETE FROM plugin_versions WHERE plugin_id = ? AND role = 'current'").run(id);
      this.db.prepare("UPDATE plugin_versions SET role = 'current' WHERE plugin_id = ?").run(id);
      this.db
        .prepare("INSERT INTO plugin_versions (plugin_id, role, sha, date, message, manifest, files, installed_by, installed_at) VALUES (@plugin_id, 'previous', @sha, @date, @message, @manifest, @files, @installed_by, @installed_at)")
        .run(row);
    })();
  }

  repoPlugin(id: number, role: "current" | "previous" = "current"): RepoPlugin | null {
    const r = this.db
      .prepare("SELECT p.id, p.name, r.repo, r.repo_id AS repoId, r.ref, r.token, v.sha, v.date, v.message, v.manifest FROM plugins p JOIN plugin_repos r ON r.plugin_id = p.id JOIN plugin_versions v ON v.plugin_id = p.id AND v.role = ? WHERE p.id = ?")
      .get(role, id) as (Omit<RepoPlugin, "manifest"> & { manifest: string }) | undefined;
    return r ? { ...r, manifest: JSON.parse(r.manifest) as Manifest } : null;
  }

  pluginFiles(id: number, role: "current" | "previous" = "current"): string {
    return this.db.prepare("SELECT files FROM plugin_versions WHERE plugin_id = ? AND role = ?").pluck().get(id, role) as string;
  }

  setRepoToken(id: number, token: Buffer): void {
    this.db.prepare("UPDATE plugin_repos SET token = ? WHERE plugin_id = ?").run(token, id);
  }

  pluginSetting(id: number, name: string): Buffer | null {
    return (this.db.prepare("SELECT value FROM plugin_settings WHERE plugin_id = ? AND name = ?").pluck().get(id, name) as Buffer | undefined) ?? null;
  }

  pluginSettingNames(id: number): string[] {
    return this.db.prepare("SELECT name FROM plugin_settings WHERE plugin_id = ?").pluck().all(id) as string[];
  }

  setPluginSetting(id: number, name: string, value: Buffer | null): void {
    if (value) this.db.prepare("INSERT OR REPLACE INTO plugin_settings (plugin_id, name, value) VALUES (?, ?, ?)").run(id, name, value);
    else this.db.prepare("DELETE FROM plugin_settings WHERE plugin_id = ? AND name = ?").run(id, name);
  }

  deletePlugin(id: number): void {
    this.setPluginLinks(id, []);
    this.db.prepare("DELETE FROM plugins WHERE id = ?").run(id);
  }

  /** What its links may start with from now on. Links already posted that it may not have anymore become plain text. */
  setPluginLinks(id: number, schemes: string[]): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE plugins SET links = ? WHERE id = ?").run(schemes.join(" "), id);
      for (const m of this.db.prepare("SELECT id, links FROM messages WHERE links_from = ?").all(id) as { id: number; links: string }[]) {
        const left = (JSON.parse(m.links) as string[]).filter((url) => schemes.includes(schemeOf(url) ?? ""));
        this.db.prepare("UPDATE messages SET links = ?, links_from = ? WHERE id = ?").run(left.length ? JSON.stringify(left) : null, left.length ? id : null, m.id);
      }
    })();
  }

  /** The plugin a command name belongs to, also when it's off. */
  pluginFor(thing: string): PluginRecord | null {
    const r = this.db.prepare(`${PLUGIN_SELECT} JOIN plugin_things t ON t.plugin_id = p.id WHERE t.name = ?`).get(thing) as Parameters<typeof toPlugin>[0] | undefined;
    return r ? toPlugin(r) : null;
  }

  /** Makes these the plugin's command names, from a valid answer of it. First come, first served: returns those another plugin has. */
  setPluginThings(pluginId: number, names: string[]): string[] {
    return this.db.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM plugins WHERE id = ?").get(pluginId)) return []; // deleted while it was answering
      for (const { name } of this.db.prepare("SELECT name FROM plugin_things WHERE plugin_id = ?").all(pluginId) as { name: string }[])
        if (!names.includes(name)) this.db.prepare("DELETE FROM plugin_things WHERE name = ?").run(name);
      for (const name of names) this.db.prepare("INSERT OR IGNORE INTO plugin_things (name, plugin_id) VALUES (?, ?)").run(name, pluginId);
      return names.filter((name) => this.pluginFor(name)!.id !== pluginId);
    })();
  }

  // ---------------------------------------------------------- conversations

  ensureChannel(name: string, topic: string | null = null): number {
    const existing = this.db.prepare("SELECT id FROM conversations WHERE type = 'channel' AND name = ?").get(name) as { id: number } | undefined;
    if (existing) return existing.id;
    const info = this.db.prepare("INSERT INTO conversations (type, name, topic, created_at) VALUES ('channel', ?, ?, ?)").run(name, topic, now());
    const id = Number(info.lastInsertRowid);
    // #general holds everyone (bots are invited, like anywhere else)
    if (name === "general") for (const u of this.db.prepare("SELECT id FROM users WHERE is_bot = 0").all() as { id: number }[]) this.addMember(id, u.id);
    return id;
  }

  getChannelByName(name: string): number | null {
    const r = this.db.prepare("SELECT id FROM conversations WHERE type = 'channel' AND name = ?").get(name) as { id: number } | undefined;
    return r?.id ?? null;
  }

  /** Every channel, with whether this user joined it. */
  listChannels(userId: number): ChannelInfo[] {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.name, c.topic, (SELECT COUNT(*) FROM members m WHERE m.conversation_id = c.id) AS members,
                EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.user_id = ?) AS joined
         FROM conversations c WHERE c.type = 'channel' ORDER BY c.name`,
      )
      .all(userId) as { id: number; name: string; topic: string | null; members: number; joined: number }[];
    return rows.map((r) => ({ ...r, joined: r.joined === 1 }));
  }

  createChannel(name: string, createdBy: number, topic: string | null = null): number {
    const info = this.db
      .prepare("INSERT INTO conversations (type, name, topic, created_by, created_at) VALUES ('channel', ?, ?, ?, ?)")
      .run(name, topic, createdBy, now());
    const id = Number(info.lastInsertRowid);
    this.addMember(id, createdBy);
    return id;
  }

  createGroup(name: string, createdBy: number, memberIds: number[]): number {
    return this.db.transaction(() => {
      const info = this.db.prepare("INSERT INTO conversations (type, name, created_by, created_at) VALUES ('group', ?, ?, ?)").run(name, createdBy, now());
      const id = Number(info.lastInsertRowid);
      for (const uid of new Set([createdBy, ...memberIds])) this.addMember(id, uid);
      return id;
    })();
  }

  conversationType(conversationId: number): Conversation["type"] | null {
    const r = this.db.prepare("SELECT type FROM conversations WHERE id = ?").get(conversationId) as { type: Conversation["type"] } | undefined;
    return r?.type ?? null;
  }

  // ---------------------------------------------------------------- threads

  createThread(parentId: number, name: string, createdBy: number, memberIds: number[]): number {
    return this.db.transaction(() => {
      const info = this.db.prepare("INSERT INTO conversations (type, name, parent_id, created_by, created_at) VALUES ('group', ?, ?, ?, ?)").run(name, parentId, createdBy, now());
      const id = Number(info.lastInsertRowid);
      for (const uid of new Set([createdBy, ...memberIds])) this.addMember(id, uid);
      return id;
    })();
  }

  /** The channel or group a thread is in; null if this isn't a thread. */
  parentOf(conversationId: number): number | null {
    return (this.db.prepare("SELECT parent_id FROM conversations WHERE id = ?").get(conversationId) as { parent_id: number | null } | undefined)?.parent_id ?? null;
  }

  /** The thread with this name (any case): an open one first, then the newest. */
  findThread(parentId: number, name: string): number | null {
    // From outside first: before 1.6.1 a long subject could end in a space, and opening it started an empty thread without the space.
    const rows = this.db
      .prepare("SELECT c.id, c.name FROM conversations c LEFT JOIN connector_threads t ON t.conversation_id = c.id WHERE c.parent_id = ? ORDER BY t.conversation_id IS NULL, c.archived_at IS NOT NULL, c.id DESC")
      .all(parentId) as { id: number; name: string }[];
    const wanted = name.trim().toLowerCase();
    return rows.find((r) => r.name.trim().toLowerCase() === wanted)?.id ?? null; // SQLite's lower() only knows a-z
  }

  isArchived(conversationId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM conversations WHERE id = ? AND archived_at IS NOT NULL").get(conversationId);
  }

  setArchived(conversationId: number, archived: boolean): void {
    this.db.prepare("UPDATE conversations SET archived_at = ? WHERE id = ?").run(archived ? now() : null, conversationId);
  }

  /** The threads of a channel or group: open ones first, then by latest message. */
  listThreads(parentId: number, userId: number): ThreadInfo[] {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.name, c.archived_at IS NOT NULL AS archived, COUNT(x.id) AS messages, MAX(x.created_at) AS lastMessageAt,
                EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.user_id = ?) AS joined,
                (SELECT json_group_array(u.username) FROM members m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = c.id) AS members, ct.pinned, au.username AS assignee,
                ct.conversation_id IS NOT NULL AND EXISTS (SELECT 1 FROM messages i WHERE i.conversation_id = c.id AND i.kind <> 'system' AND i.outside IS NOT NULL AND json_extract(i.outside, '$.how') IS NULL) AS incoming
         FROM conversations c LEFT JOIN messages x ON x.conversation_id = c.id AND x.kind <> 'system'
         LEFT JOIN connector_threads ct ON ct.conversation_id = c.id LEFT JOIN users au ON au.id = ct.assignee_id
         WHERE c.parent_id = ? GROUP BY c.id ORDER BY archived, COALESCE(ct.pinned, 0) DESC, COALESCE(lastMessageAt, c.created_at) DESC`,
      )
      .all(userId, parentId) as (Omit<ThreadInfo, "archived" | "joined" | "members" | "pinned" | "assignee" | "incoming"> & { incoming: number; archived: number; joined: number; members: string; pinned: number | null; assignee: string | null })[];
    const unread = new Set(this.lines(parentId, userId).filter((l) => l.unread).map((l) => l.threadId));
    return rows.map(({ pinned, assignee, incoming, ...r }) => ({
      ...r,
      archived: r.archived === 1,
      joined: r.joined === 1,
      members: (JSON.parse(r.members) as string[]).sort(),
      incoming: incoming === 1,
      unread: unread.has(r.id),
      ...(pinned ? { pinned: true } : {}),
      ...(assignee ? { assignee } : {}),
    }));
  }

  /** Where the open conversations from outside in this channel stand for someone, or only this one. */
  lines(channelId: number, userId: number, threadId?: number): Line[] {
    const rows = this.db
      .prepare(
        `SELECT t.conversation_id AS threadId, t.pinned, u.username AS assignee, s.message_id AS seen, o.id AS outId, o.outside, ou.username AS outBy,
                (SELECT MAX(l.id) FROM messages l WHERE l.thread_id = t.conversation_id AND l.conversation_id = t.channel_id AND l.kind <> 'system') AS messageId,
                (SELECT MAX(i.id) FROM messages i WHERE i.conversation_id = t.conversation_id AND ${INCOMING}) AS inId
         FROM connector_threads t JOIN conversations c ON c.id = t.conversation_id LEFT JOIN users u ON u.id = t.assignee_id
         LEFT JOIN connector_seen s ON s.conversation_id = t.conversation_id AND s.user_id = ?
         LEFT JOIN messages o ON o.id = (SELECT MAX(x.id) FROM messages x WHERE x.conversation_id = t.conversation_id AND x.kind <> 'system' AND (json_extract(x.outside, '$.how') = 'out' OR json_extract(x.out, '$.state') <> 'failed'))
         LEFT JOIN users ou ON ou.id = o.user_id
         WHERE t.channel_id = ? AND c.archived_at IS NULL ${threadId === undefined ? "" : "AND t.conversation_id = ?"}`,
      )
      .all(userId, channelId, ...(threadId === undefined ? [] : [threadId])) as { threadId: number; pinned: number; assignee: string | null; seen: number | null; outId: number | null; outside: string | null; outBy: string | null; messageId: number | null; inId: number | null }[];
    return rows.map((r) => {
      const answered = (r.outId ?? 0) > (r.inId ?? 0) ? (r.outside ? (JSON.parse(r.outside) as { name: string }).name : (r.outBy ?? "(deleted)")) : null;
      return {
        threadId: r.threadId,
        ...(r.messageId ? { messageId: r.messageId } : {}),
        ...(!answered && r.inId !== null && r.inId > (r.seen ?? 0) ? { unread: true } : {}),
        ...(answered ? { answered } : {}),
        ...(r.assignee ? { assignee: r.assignee } : {}),
        ...(r.pinned ? { pinned: true } : {}),
      };
    });
  }

  private outsideThread(id: number): Pick<Conversation, "id" | "type" | "name" | "members" | "parentId"> {
    const r = this.db.prepare("SELECT name, parent_id FROM conversations WHERE id = ?").get(id) as { name: string; parent_id: number };
    return { id, type: "group", name: r.name, members: this.memberIds(id).map((u) => this.getUserById(u)!.username), parentId: r.parent_id };
  }

  /** Is it a conversation from outside? */
  isOutsideThread(conversationId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM connector_threads WHERE conversation_id = ?").get(conversationId);
  }

  /** They've read what's in it up to now. True: there was something of theirs outside that they hadn't. */
  seeThread(conversationId: number, userId: number): boolean {
    const last = this.db.prepare(`SELECT MAX(i.id) FROM messages i WHERE i.conversation_id = ? AND ${INCOMING}`).pluck().get(conversationId) as number | null;
    if (last === null) return false;
    return this.db.prepare("INSERT INTO connector_seen (conversation_id, user_id, message_id) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET message_id = excluded.message_id WHERE message_id < excluded.message_id").run(conversationId, userId, last).changes > 0;
  }
  unseeThread(conversationId: number, userId: number): void {
    this.db.prepare("DELETE FROM connector_seen WHERE conversation_id = ? AND user_id = ?").run(conversationId, userId);
  }
  /** It was read outside, by whoever takes care of it there: that counts for everyone here. */
  seeThreadForAll(conversationId: number, channelId: number): void {
    const last = this.db.prepare(`SELECT MAX(i.id) FROM messages i WHERE i.conversation_id = ? AND ${INCOMING}`).pluck().get(conversationId) as number | null;
    if (last === null) return;
    for (const id of this.memberIds(channelId)) if (!this.isBot(id)) this.seeThread(conversationId, id);
    for (const id of this.memberIds(conversationId)) if (!this.isBot(id)) this.markRead(conversationId, id, last);
  }
  unseeThreadForAll(conversationId: number): void {
    this.db.prepare("DELETE FROM connector_seen WHERE conversation_id = ?").run(conversationId);
  }
  /** Someone who read it isn't in it, so nothing new in it would reach them. */
  readerLeft(conversationId: number, channelId: number): boolean {
    const sql = `SELECT 1 FROM connector_seen s JOIN members c ON c.conversation_id = ? AND c.user_id = s.user_id
      WHERE s.conversation_id = ? AND NOT EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = s.conversation_id AND m.user_id = s.user_id)`;
    return !!this.db.prepare(sql).get(channelId, conversationId);
  }

  /** Whether they're only in it because they looked at it. */
  isPassing(conversationId: number, userId: number): boolean {
    return this.db.prepare("SELECT passing FROM members WHERE conversation_id = ? AND user_id = ?").pluck().get(conversationId, userId) === 1;
  }
  setPassing(conversationId: number, userId: number, passing: boolean): void {
    this.db.prepare("UPDATE members SET passing = ? WHERE conversation_id = ? AND user_id = ?").run(passing ? 1 : 0, conversationId, userId);
  }

  /** The threads of a channel or group that this user follows, archived ones included. */
  threadsOf(parentId: number, userId: number): number[] {
    const rows = this.db.prepare("SELECT c.id FROM conversations c JOIN members m ON m.conversation_id = c.id WHERE c.parent_id = ? AND m.user_id = ?").all(parentId, userId);
    return (rows as { id: number }[]).map((r) => r.id);
  }

  /** Bots that get every message in a channel or group. */
  botsReadingAll(conversationId: number): number[] {
    return (this.db.prepare("SELECT user_id FROM members WHERE conversation_id = ? AND reads_all_from IS NOT NULL").all(conversationId) as { user_id: number }[]).map((r) => r.user_id);
  }

  /** Adds a member; returns false if they already were one. */
  addMember(conversationId: number, userId: number): boolean {
    // New members start "caught up": history is there to read, but doesn't count as unread.
    const last = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE conversation_id = ?").get(conversationId) as { m: number };
    const added =
      this.db
        .prepare("INSERT OR IGNORE INTO members (conversation_id, user_id, last_read_message_id, joined_at) VALUES (?, ?, ?, ?)")
        .run(conversationId, userId, last.m, now()).changes > 0;
    // Whoever adds a bot says what it reads; the others here hear about theirs.
    if (added) this.botChanges.push(...this.syncBots(conversationId).filter((c) => c.botId !== userId));
    return added;
  }

  removeMember(conversationId: number, userId: number): boolean {
    const removed = this.db.prepare("DELETE FROM members WHERE conversation_id = ? AND user_id = ?").run(conversationId, userId).changes > 0;
    if (removed) this.botChanges.push(...this.syncBots(conversationId));
    return removed;
  }

  isMember(conversationId: number, userId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM members WHERE conversation_id = ? AND user_id = ?").get(conversationId, userId);
  }

  memberIds(conversationId: number): number[] {
    return (this.db.prepare("SELECT user_id FROM members WHERE conversation_id = ?").all(conversationId) as { user_id: number }[]).map((r) => r.user_id);
  }

  rename(conversationId: number, name: string): void {
    this.db.prepare("UPDATE conversations SET name = ? WHERE id = ?").run(name, conversationId);
  }

  setTopic(conversationId: number, topic: string | null): void {
    this.db.prepare("UPDATE conversations SET topic = ? WHERE id = ?").run(topic, conversationId);
  }

  setNotify(conversationId: number, userId: number, level: NotifyLevel): void {
    this.db.prepare("UPDATE members SET notify = ? WHERE conversation_id = ? AND user_id = ?").run(level, conversationId, userId);
  }

  /** The dm between two users, created on first use. */
  getOrCreateDm(a: number, b: number): { id: number; created: boolean } {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    return this.db.transaction(() => {
      const existing = this.db.prepare("SELECT id FROM conversations WHERE dm_key = ?").get(key) as { id: number } | undefined;
      if (existing) return { id: existing.id, created: false };
      const info = this.db.prepare("INSERT INTO conversations (type, dm_key, created_by, created_at) VALUES ('dm', ?, ?, ?)").run(key, a, now());
      const id = Number(info.lastInsertRowid);
      this.addMember(id, a);
      if (b !== a) this.addMember(id, b);
      return { id, created: true };
    })();
  }

  private conversationQuery(where: string): string {
    return `
      SELECT c.id, c.type, c.name, c.topic, c.parent_id, c.archived_at, c.bot_mode, c.cleared_to, m.last_read_message_id,
        EXISTS (SELECT 1 FROM members b WHERE b.conversation_id = c.id AND b.reads_all_from IS NOT NULL) AS bots_read, m.notify,
        (SELECT COUNT(*) FROM messages x WHERE x.conversation_id = c.id AND x.id > m.last_read_message_id
           AND x.kind <> 'system' AND (x.user_id IS NULL OR x.user_id <> m.user_id) AND NOT ${hiddenLine("x")}) AS unread,
        (SELECT MAX(id) FROM messages x WHERE x.conversation_id = c.id) AS last_message_id,
        (SELECT json_group_array(u.username) FROM members mm JOIN users u ON u.id = mm.user_id
           WHERE mm.conversation_id = c.id) AS members,
        cu.username AS connector, json_extract(cn.describe, '$.commands') AS connector_commands, json_extract(cn.describe, '$.typing') AS connector_typing,
        cc.plain, EXISTS (SELECT 1 FROM connector_plain_ok k WHERE k.conversation_id = cc.conversation_id AND k.user_id = m.user_id) AS plain_ok,
        m.passing, ct.ref AS connector_ref, ct.recipients, ct.pinned, au.username AS assignee
      FROM conversations c JOIN members m ON m.conversation_id = c.id AND m.user_id = ?
      LEFT JOIN connector_channels cc ON cc.conversation_id = COALESCE(c.parent_id, c.id)
      LEFT JOIN connectors cn ON cn.user_id = cc.connector_id LEFT JOIN users cu ON cu.id = cc.connector_id
      LEFT JOIN connector_threads ct ON ct.conversation_id = c.id LEFT JOIN users au ON au.id = ct.assignee_id
      ${where}
      ORDER BY CASE c.type WHEN 'channel' THEN 0 WHEN 'group' THEN 1 ELSE 2 END, c.name, c.id`;
  }

  /** Conversations the user is a member of, with their unread counts. Without archived threads. */
  listConversations(userId: number): Conversation[] {
    return (this.db.prepare(this.conversationQuery("WHERE c.archived_at IS NULL")).all(userId) as ConversationRow[]).map(toConversation);
  }

  getConversation(conversationId: number, userId: number): Conversation | null {
    const r = this.db.prepare(this.conversationQuery("WHERE c.id = ?")).get(userId, conversationId) as ConversationRow | undefined;
    return r ? toConversation(r) : null;
  }

  /** Marks messages up to `messageId` as read (never moves backwards). */
  markRead(conversationId: number, userId: number, messageId: number): void {
    this.db
      .prepare("UPDATE members SET last_read_message_id = MAX(last_read_message_id, ?) WHERE conversation_id = ? AND user_id = ?")
      .run(messageId, conversationId, userId);
  }

  // ---------------------------------------------------------------- messages

  getMessage(id: number): Message | null {
    const r = this.db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(id) as MessageRow | undefined;
    return r ? toMessage(r) : null;
  }

  addMessage(conversationId: number, userId: number | null, body: string, kind: MessageKind = "text", plugin: string | null = null, links?: { from: number; urls: string[] }, extra: MessageExtra = {}): Message {
    const info = this.db
      .prepare("INSERT INTO messages (conversation_id, user_id, body, created_at, kind, plugin, links, links_from, outside, out, thread_id, team) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(conversationId, userId, body, now(), kind, plugin, links?.urls.length ? JSON.stringify(links.urls) : null, links?.urls.length ? links.from : null, extra.outside ? JSON.stringify(extra.outside) : null, extra.out ? JSON.stringify(extra.out) : null, extra.threadId ?? null, extra.team ? 1 : null);
    const id = Number(info.lastInsertRowid);
    if (userId !== null && kind !== "system") {
      this.markRead(conversationId, userId, id); // your own message is read
      this.setPassing(conversationId, userId, false); // and you're part of it now
    }
    return this.getMessage(id)!;
  }

  addSystemMessage(conversationId: number, body: string): Message {
    return this.addMessage(conversationId, null, body, "system");
  }

  /** What became of something sent outside. Counts as an edit, so that clients which were away hear about it. */
  setOut(id: number, out: NonNullable<Message["out"]>): void {
    this.db.prepare("UPDATE messages SET out = ?, edited_at = ? WHERE id = ?").run(JSON.stringify(out), now(), id);
  }

  editMessage(id: number, body: string): void {
    this.db.prepare("UPDATE messages SET body = ?, edited_at = ? WHERE id = ?").run(body, now(), id);
  }

  /** How much clearChannel would delete, its threads included. */
  channelSize(id: number): { messages: number; files: number; threads: number } {
    const inside = "conversation_id IN (SELECT id FROM conversations WHERE id = @id OR parent_id = @id)";
    const count = (sql: string) => this.db.prepare(`SELECT COUNT(*) FROM ${sql}`).pluck().get({ id }) as number;
    return { messages: count(`messages WHERE ${inside}`), files: count(`files f JOIN messages m ON m.id = f.message_id WHERE ${inside}`), threads: count("conversations WHERE parent_id = @id") };
  }

  /** Deletes every message of a channel, and its threads. It keeps its members and settings. Returns the files to delete from disk, and who was in those threads. */
  clearChannel(id: number): { files: string[]; threads: { id: number; members: number[] }[] } {
    return this.db.transaction(() => {
      const inside = "SELECT id FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE id = @id OR parent_id = @id)";
      const threads = (this.db.prepare("SELECT id FROM conversations WHERE parent_id = ?").pluck().all(id) as number[]).map((t) => ({ id: t, members: this.memberIds(t) }));
      const files = this.db.prepare(`SELECT id FROM files WHERE message_id IN (${inside})`).pluck().all({ id }) as string[];
      this.db.prepare(`DELETE FROM files WHERE message_id IN (${inside})`).run({ id });
      // Ids are never used again (AUTOINCREMENT), so what comes after this is new.
      this.db.prepare("UPDATE conversations SET cleared_to = COALESCE((SELECT MAX(id) FROM messages WHERE conversation_id = @id), cleared_to) WHERE id = @id").run({ id });
      this.db.prepare(`DELETE FROM messages WHERE id IN (${inside})`).run({ id });
      this.db.prepare("DELETE FROM conversations WHERE parent_id = ?").run(id);
      return { files, threads };
    })();
  }

  /** Replaces a message with a system note. Returns the ids of its files, whose records are gone: delete them from disk. */
  deleteMessage(id: number, note: string): string[] {
    return this.db.transaction(() => {
      const files = (this.db.prepare("SELECT id FROM files WHERE message_id = ?").all(id) as { id: string }[]).map((f) => f.id);
      this.db.prepare("DELETE FROM files WHERE message_id = ?").run(id);
      this.db.prepare("UPDATE messages SET body = ?, kind = 'system', edited_at = ? WHERE id = ?").run(note, now(), id);
      return files;
    })();
  }

  /** Messages up to `upTo` that were edited or deleted since `since`, for clients that were away. `bot`: only what this bot may see. */
  changedSince(conversationId: number, upTo: number, since: string, bot?: number): Message[] {
    const rows = this.db
      .prepare(`${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.id <= ? AND m.edited_at > ? ${bot ? `AND ${BOT_SEES}` : ""} ORDER BY m.id DESC LIMIT 500`)
      .all(conversationId, upTo, since, ...(bot ? [bot] : [])) as MessageRow[];
    return rows.map(toMessage);
  }

  /** Up to `limit` messages before `before` (newest last). `bot`: only what this bot may see. */
  history(conversationId: number, opts: { before?: number; limit?: number; bot?: number } = {}): { messages: Message[]; more: boolean } {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const rows = this.db
      .prepare(`${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.id < ? AND NOT ${hiddenLine("m")} ${opts.bot ? `AND ${BOT_SEES}` : ""} ORDER BY m.id DESC LIMIT ?`)
      .all(conversationId, opts.before ?? Number.MAX_SAFE_INTEGER, ...(opts.bot ? [opts.bot] : []), limit + 1) as MessageRow[];
    return { more: rows.length > limit, messages: rows.slice(0, limit).reverse().map(toMessage) };
  }

  /** Messages after `after` (oldest first), for catching up after a reconnect. `bot`: only what this bot may see. */
  messagesAfter(conversationId: number, after: number, limit = 200, bot?: number): { messages: Message[]; more: boolean } {
    const rows = this.db
      .prepare(`${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.id > ? ${bot ? `AND ${BOT_SEES}` : ""} ORDER BY m.id ASC LIMIT ?`)
      .all(conversationId, after, ...(bot ? [bot] : []), limit + 1) as MessageRow[];
    return { more: rows.length > limit, messages: rows.slice(0, limit).map(toMessage) };
  }

  /** Full-text search in the user's conversations, newest first. For a bot: only what it may see. */
  search(userId: number, input: string, opts: { conversationId?: number; limit?: number } = {}): SearchHit[] {
    const q = ftsQuery(input);
    if (!q) return [];
    const bot = this.isBot(userId);
    const rows = this.db
      .prepare(
        `SELECT m.id, snippet(messages_fts, 0, char(1), char(2), '…', 16) AS snippet
         FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
         WHERE (EXISTS (SELECT 1 FROM members mb WHERE mb.conversation_id = m.conversation_id AND mb.user_id = ?)
             OR EXISTS (SELECT 1 FROM connector_threads t JOIN members mb ON mb.conversation_id = t.channel_id AND mb.user_id = ? WHERE t.conversation_id = m.conversation_id))
           AND messages_fts MATCH ? AND m.kind <> 'system' AND NOT ${hiddenLine("m")} ${opts.conversationId ? "AND m.conversation_id = ?" : ""} ${bot ? `AND ${BOT_SEES}` : ""}
         ORDER BY m.id DESC LIMIT ?`,
      )
      .all(...[userId, userId, q, ...(opts.conversationId ? [opts.conversationId] : []), ...(bot ? [userId] : []), Math.min(opts.limit ?? 30, 100)]) as {
      id: number;
      snippet: string;
    }[];
    return rows.map((r) => {
      const message = this.getMessage(r.id)!;
      // Conversations from outside are for everyone in their channel, also for those who aren't in the thread now.
      const c = this.getConversation(message.conversationId, userId) ?? this.outsideThread(message.conversationId);
      return { message, snippet: r.snippet, conversation: { id: c.id, type: c.type, name: c.name, members: c.members, ...(c.parentId ? { parentId: c.parentId } : {}) } };
    });
  }

  // ------------------------------------------------------------------- files

  createFile(f: { id: string; userId: number; name: string; size: number; contentType: string }): void {
    this.db
      .prepare("INSERT INTO files (id, user_id, name, size, content_type, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(f.id, f.userId, f.name, f.size, f.contentType, now());
  }

  /** Posts the file as a message in the conversation. */
  attachFile(fileId: string, conversationId: number, userId: number, body: string, extra?: MessageExtra): Message {
    return this.db.transaction(() => {
      const msg = this.addMessage(conversationId, userId, body, "file", null, undefined, extra);
      this.db.prepare("UPDATE files SET message_id = ? WHERE id = ?").run(msg.id, fileId);
      return this.getMessage(msg.id)!;
    })();
  }

  getFile(id: string): FileRecord | null {
    const r = this.db
      .prepare(
        `SELECT f.id, f.message_id, m.conversation_id, f.name, f.size, f.content_type, f.created_at, f.expired
         FROM files f LEFT JOIN messages m ON m.id = f.message_id WHERE f.id = ?`,
      )
      .get(id) as
      | { id: string; message_id: number | null; conversation_id: number | null; name: string; size: number; content_type: string; created_at: string; expired: number }
      | undefined;
    return r
      ? { id: r.id, messageId: r.message_id, conversationId: r.conversation_id, name: r.name, size: r.size, contentType: r.content_type, createdAt: r.created_at, expired: r.expired === 1 }
      : null;
  }

  /** Files older than the cutoff that still exist (for retention cleanup). */
  filesOlderThan(cutoffIso: string): FileRecord[] {
    const ids = this.db.prepare("SELECT id FROM files WHERE expired = 0 AND created_at < ?").all(cutoffIso) as { id: string }[];
    return ids.map((r) => this.getFile(r.id)!);
  }

  markFileExpired(id: string): void {
    this.db.prepare("UPDATE files SET expired = 1 WHERE id = ?").run(id);
  }

  deleteFileRecord(id: string): void {
    this.db.prepare("DELETE FROM files WHERE id = ?").run(id);
  }
}
