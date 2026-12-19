// What /channels info, /users info and the like show. Everyone gets only what they could find out anyway; the rest is for admins.
import fs from "node:fs";
import os from "node:os";
import type { DetailRow, Presence, User } from "@devx/protocol";
import type { Connectors } from "./connectors.js";
import type { PluginHost, PluginUser } from "./plugins.js";
import type { Store } from "./store.js";

export interface DetailsHost {
  store: Store;
  connectors: Connectors;
  plugins: PluginHost;
  presenceOf(userId: number): Presence;
  /** What only the server's own code knows: how it's set up. */
  server(admin: boolean): DetailRow[];
  dataDir: string;
}

const DAY = 86_400_000;
export const bytes = (n: number): string => {
  const [size, unit] = n < 1024 ? [n, "B"] : n < 1024 ** 2 ? [n / 1024, "KB"] : n < 1024 ** 3 ? [n / 1024 ** 2, "MB"] : [n / 1024 ** 3, "GB"];
  return `${size < 100 && unit !== "B" ? Number(size.toFixed(1)) : Math.round(size)} ${unit}`;
};
export const span = (ms: number): string => {
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} days`;
};
const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
/** Nothing at all if there's neither a text nor a time. */
const row = (name: string, text?: string | number | null, at?: string | null): DetailRow[] => {
  const has = text !== undefined && text !== null && text !== "";
  return has || at ? [{ name, ...(has ? { text: String(text) } : {}), ...(at ? { at } : {}) }] : [];
};
const list = (names: string[], max = 60) => (names.length > max ? `${names.slice(0, max).join(", ")} and ${names.length - max} more` : names.join(", "));
const label = (c: { type: string; name: string | null }) => (c.type === "channel" ? `#${c.name}` : (c.name ?? "dm"));

/** Conversations someone may know about: public channels, where they're a member, and the threads of both. Takes their id twice. */
const VISIBLE = `(c.type = 'channel' OR EXISTS (SELECT 1 FROM members v WHERE v.conversation_id = c.id AND v.user_id = ?)
  OR c.parent_id IN (SELECT p.id FROM conversations p WHERE p.type = 'channel' OR EXISTS (SELECT 1 FROM members v WHERE v.conversation_id = p.id AND v.user_id = ?)))`;
const INCOMING = "m.outside IS NOT NULL AND json_extract(m.outside, '$.how') IS NULL";

interface Conv {
  id: number;
  type: "channel" | "group" | "dm";
  name: string | null;
  topic: string | null;
  created_at: string;
  creator: string | null;
  parent_id: number | null;
  parent: string | null;
  parentType: string | null;
  archived_at: string | null;
}

export class Details {
  constructor(private readonly h: DetailsHost) {}

  private get db() {
    return this.h.store.db;
  }
  private n(sql: string, ...args: unknown[]): number {
    return Number(this.db.prepare(sql).pluck().get(...args) ?? 0);
  }

  /** Null: there's none, or they mayn't know. */
  conversation(id: number, me: User): DetailRow[] | null {
    const { store, connectors } = this.h;
    const c = this.db
      .prepare(
        `SELECT c.id, c.type, c.name, c.topic, c.created_at, u.username AS creator, c.parent_id, p.name AS parent, p.type AS parentType, c.archived_at FROM conversations c
         LEFT JOIN users u ON u.id = c.created_by LEFT JOIN conversations p ON p.id = c.parent_id WHERE c.id = ? AND ${VISIBLE}`,
      )
      .get(id, me.id, me.id) as Conv | undefined;
    if (!c) return null;
    const people = (
      this.db.prepare("SELECT u.id, u.username, u.is_bot AS bot, u.is_connector AS connector FROM members m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = ? ORDER BY u.username").all(id) as { id: number; username: string; bot: number; connector: number }[]
    ).map((u) => ({ ...u, here: this.h.presenceOf(u.id) }));
    const humans = people.filter((u) => !u.bot);
    const bots = people.filter((u) => u.bot && !u.connector);
    const names = (state: Presence) => list(humans.filter((u) => u.here === state).map((u) => u.username));
    const always = c.type === "dm" || !!c.parent_id;
    const rows: DetailRow[] = [
      ...row("what", c.parent_id ? `a thread in ${label({ type: c.parentType!, name: c.parent })}` : { channel: "a public channel: everyone can join", group: "a private group: by invitation", dm: "a private conversation of two" }[c.type]),
      ...row("topic", c.topic),
      ...row("created", c.creator && `by ${c.creator}`, c.created_at),
      ...row("archived", null, c.archived_at),
      ...row("id", c.id),
      { heading: "PEOPLE" },
      ...row(c.parent_id ? "followers" : "members", humans.length),
      ...row("online", names("online")),
      ...row("away", names("away")),
      ...row("offline", names("offline")),
      ...row("bots", list(bots.map((u) => `${u.username} (${always || store.readsAll(id, u.id) ? "reads every message" : "only with its @name"})`))),
      ...(always ? [] : row("bots read", { all: "every message", mentions: "only messages with their @name", auto: "every message while one person is here, then only those with their @name" }[store.botMode(id)])),
      { heading: "MESSAGES" },
      ...this.messages("m.conversation_id = ?", [id]),
    ];
    const writers = this.db
      .prepare("SELECT u.username, COUNT(*) AS n FROM messages m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = ? AND m.kind <> 'system' AND u.is_connector = 0 GROUP BY u.id ORDER BY n DESC, u.username LIMIT 6")
      .all(id) as { username: string; n: number }[];
    rows.push(...row("most by", writers.map((w) => `${w.username} ${w.n}`).join(", ")));
    if (!always) {
      const threads = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(archived_at IS NULL), 0) AS open FROM conversations WHERE parent_id = ?").get(id) as { n: number; open: number };
      const inside = this.n("SELECT COUNT(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.parent_id = ? AND m.kind <> 'system'", id);
      if (threads.n) rows.push(...row("threads", `${threads.open} open, ${threads.n - threads.open} archived, ${many(inside, "message")} in them`));
    }
    const via = this.db.prepare("SELECT u.username FROM connector_channels cc JOIN users u ON u.id = cc.connector_id WHERE cc.conversation_id = ?").pluck().get(c.parent_id ?? id) as string | undefined;
    if (via) {
      rows.push({ heading: "FROM OUTSIDE" }, ...row("connector", via));
      const t = this.db.prepare("SELECT t.recipients, t.pinned, u.username AS assignee FROM connector_threads t LEFT JOIN users u ON u.id = t.assignee_id WHERE t.conversation_id = ?").get(id) as
        | { recipients: string | null; pinned: number; assignee: string | null }
        | undefined;
      if (t) {
        const from = this.db.prepare(`SELECT DISTINCT json_extract(m.outside, '$.name') FROM messages m WHERE m.conversation_id = ? AND ${INCOMING} LIMIT 10`).pluck().all(id) as string[];
        rows.push(...row("from", from.join(", ")), ...row("replies go to", t.recipients), ...row("assigned to", t.assignee ?? "nobody"), ...row("pinned", t.pinned ? "yes" : "no"));
      } else if (!c.parent_id) {
        const lines = store.lines(id, me.id);
        rows.push(...row("conversations", `${lines.length} open: ${lines.filter((l) => l.unread).length} you haven't read, ${lines.filter((l) => l.answered).length} answered, ${lines.filter((l) => l.assignee).length} assigned`));
        if (me.isAdmin) rows.push(...this.channelOf(connectors.info(id, me)));
      }
      if (c.parent_id) rows.push(...this.outside("m.conversation_id = ?", id));
      else rows.push(...this.outside("m.conversation_id IN (SELECT conversation_id FROM connector_threads WHERE channel_id = ?)", id));
    }
    const mine = this.db.prepare("SELECT joined_at, notify FROM members WHERE conversation_id = ? AND user_id = ?").get(id, me.id) as { joined_at: string; notify: string } | undefined;
    rows.push({ heading: "YOU" });
    if (!mine) return [...rows, ...row(c.parent_id ? "following" : "member", "no")];
    return [
      ...rows,
      ...row(c.parent_id ? "following since" : "member since", null, mine.joined_at),
      ...row("notifies you", { all: "about every message", mentions: "only when you're mentioned", mute: "never" }[mine.notify]),
      ...row("unread", store.getConversation(id, me.id)?.unread ?? 0),
      ...row("you wrote", many(this.n("SELECT COUNT(*) FROM messages WHERE conversation_id = ? AND user_id = ? AND kind <> 'system'", id, me.id), "message")),
    ];
  }

  /** How many, when, and their files. `m` is a message. */
  private messages(where: string, args: unknown[]): DetailRow[] {
    const since = (days: number) => new Date(Date.now() - days * DAY).toISOString();
    const t = this.db
      .prepare(
        `SELECT COUNT(*) AS n, MIN(m.created_at) AS first, MAX(m.created_at) AS last, SUM(m.created_at > ?) AS day, SUM(m.created_at > ?) AS week, SUM(m.created_at > ?) AS month FROM messages m WHERE ${where} AND m.kind <> 'system'`,
      )
      .get(since(1), since(7), since(30), ...args) as { n: number; first: string | null; last: string | null; day: number; week: number; month: number };
    const f = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(f.size * (f.expired = 0)), 0) AS size, COALESCE(SUM(f.expired), 0) AS gone FROM files f JOIN messages m ON m.id = f.message_id WHERE ${where}`).get(...args) as {
      n: number;
      size: number;
      gone: number;
    };
    return [
      ...row("messages", t.n),
      ...row("lately", t.n ? `${t.day} in 24 hours, ${t.week} in 7 days, ${t.month} in 30 days` : null),
      ...row("first", null, t.first),
      ...row("last", null, t.last),
      ...row("files", f.n ? `${f.n}, ${bytes(f.size)}${f.gone ? ` (${f.gone} deleted by now)` : ""}` : null),
    ];
  }

  private outside(where: string, id: number): DetailRow[] {
    const t = this.db
      .prepare(
        `SELECT SUM(${INCOMING}) AS came, MAX(CASE WHEN ${INCOMING} THEN m.created_at END) AS last, SUM(m.out IS NOT NULL AND json_extract(m.out, '$.state') <> 'failed') AS sent,
                SUM(m.out IS NOT NULL AND json_extract(m.out, '$.state') = 'failed') AS failed FROM messages m WHERE ${where} AND m.kind <> 'system'`,
      )
      .get(id) as { came: number | null; last: string | null; sent: number | null; failed: number | null };
    return [...row("came in", t.came ? `${t.came}, the last one` : 0, t.last), ...row("sent from here", `${t.sent ?? 0}${t.failed ? `, ${t.failed} failed` : ""}`)];
  }

  user(name: string, me: User): DetailRow[] | null {
    const { store } = this.h;
    const u = this.db
      .prepare(
        "SELECT id, is_admin, is_bot, is_connector, created_at, theme, password_hash IS NOT NULL AS password, invite_hash IS NOT NULL AS invite, invite_expires, sso_subject IS NOT NULL AS sso FROM users WHERE username = ?",
      )
      .get(name) as { id: number; is_admin: number; is_bot: number; is_connector: number; created_at: string; theme: string | null; password: number; invite: number; invite_expires: string | null; sso: number } | undefined;
    if (!u) return null;
    const self = u.id === me.id;
    const close = self || me.isAdmin; // the rest isn't for others
    const bot = !!u.is_bot;
    const invited = !!u.invite && !u.password && !u.sso;
    const seen = this.db.prepare("SELECT MAX(last_used_at) FROM devices WHERE user_id = ?").pluck().get(u.id) as string | null;
    const rows: DetailRow[] = [
      ...row("what", u.is_connector ? "a connector" : bot ? "a bot" : `${u.is_admin ? "an admin" : "a user"}${self ? ", and it's you" : ""}`),
      ...row("now", this.h.presenceOf(u.id)),
      ...(close ? row("last seen", seen ? null : "never", seen) : []),
      ...row(bot ? "created" : "account since", null, u.created_at),
    ];
    const all = this.db.prepare(`SELECT c.id, c.type, c.name, c.parent_id FROM members m JOIN conversations c ON c.id = m.conversation_id WHERE m.user_id = ? AND ${VISIBLE} ORDER BY c.type, c.name`).all(u.id, me.id, me.id) as {
      id: number;
      type: string;
      name: string | null;
      parent_id: number | null;
    }[];
    const main = all.filter((c) => c.type !== "dm" && !c.parent_id);
    const threads = all.length - main.length - all.filter((c) => c.type === "dm").length;
    rows.push({ heading: bot ? "READS" : self ? "WHERE YOU ARE" : "WHERE THEY ARE" });
    if (bot) {
      for (const c of main) rows.push(...row(label(c), store.readsAll(c.id, u.id) ? "every message" : "only messages with its @name"));
      if (!main.length) rows.push(...row("channels", "none yet: /invite it into one"));
      rows.push(...row("threads", threads ? `${threads}, every message` : null));
    } else {
      rows.push(...row("channels", list(main.filter((c) => c.type === "channel").map(label)) || "none"), ...row("groups", list(main.filter((c) => c.type === "group").map(label))), ...row("threads", threads || null));
    }
    if (me.isAdmin && !self) {
      const total = this.n("SELECT COUNT(*) FROM members m JOIN conversations c ON c.id = m.conversation_id WHERE m.user_id = ? AND c.type <> 'dm' AND c.parent_id IS NULL", u.id);
      if (total > main.length) rows.push(...row("also in", `${many(total - main.length, "private group")} that you're not in`));
    }
    rows.push({ heading: "MESSAGES" }, ...this.messages(`m.user_id = ? AND m.conversation_id IN (SELECT c.id FROM conversations c WHERE ${VISIBLE})`, [u.id, me.id, me.id]));
    if (!self) rows.push(...row("counted", "only where you can read them"));
    const dm = self ? undefined : all.find((c) => c.type === "dm");
    if (dm) rows.push(...row("your dm", many(this.n("SELECT COUNT(*) FROM messages WHERE conversation_id = ? AND kind <> 'system'", dm.id), "message")));
    if (!close || bot) return rows;
    const devices = store.listDevices(u.id).sort((a, b) => ((a.lastUsedAt ?? "") < (b.lastUsedAt ?? "") ? 1 : -1));
    const keys = store.listSshKeys(u.id);
    rows.push(
      { heading: "ACCOUNT" },
      ...row("signs in with", [u.password && "a password", u.sso && "SSO"].filter(Boolean).join(" or ") || (invited ? "nothing yet: an invite code is waiting" : "nothing")),
      ...(invited ? row("invite until", null, u.invite_expires) : []),
      ...row("devices", devices.length),
      // What others call their devices is theirs
      ...(self ? devices.flatMap((d) => row(`  ${d.name}`, d.lastUsedAt ? "last used" : "never used", d.lastUsedAt)) : []),
      ...row("SSH keys", keys.length),
      ...(self ? keys.flatMap((k) => row(`  ${k.name}`, `${k.algo} ${k.fingerprint}, ${k.lastUsedAt ? "last used" : "never used"}`, k.lastUsedAt)) : []),
      ...(self ? row("theme kept here", u.theme) : []),
      ...(self ? row("servers synced", store.getServers(u.id)?.length) : []),
    );
    return rows;
  }

  async plugin(name: string, user: PluginUser): Promise<DetailRow[] | null> {
    const { plugins, store } = this.h;
    const [p] = await plugins.info(name);
    const id = store.getPlugin(name)?.id;
    if (!p || id === undefined) return null;
    const s = p.source;
    const known = new Map(plugins.commands(user).filter((c) => c.plugin === name).map((c) => [c.name, c]));
    const who = (a: { everyone: boolean; admins: boolean; users: string[] }) => (a.everyone ? "everyone" : [...(a.admins ? ["admins"] : []), ...a.users.map((x) => `@${x}`)].join(", ") || "nobody");
    const rule = (command: string | null) => p.access?.find((a) => a.command === command);
    const every = rule(null);
    const rows: DetailRow[] = [
      ...row("state", !p.enabled ? "off" : p.problem ? `✗ ${p.problem}` : `answers in ${p.ms} ms`),
      ...row("runs", s ? "here, in the plugin runner" : `at ${p.url}`),
      ...row("added", null, this.db.prepare("SELECT created_at FROM plugins WHERE id = ?").pluck().get(id) as string),
      ...row("may link to", ["http", "https", ...(p.links ?? [])].join(", ")),
      ...row("guide", p.guide ? `/plugins setup ${name}` : null),
      { heading: "COMMANDS" },
      ...row("who can use", every ? who(every) : "everyone"),
    ];
    for (const c of p.commands) {
      const k = known.get(c);
      const own = rule(c);
      rows.push(...row(`/${c}`, [k?.about ?? "not for you, or not known right now", k?.actions.length ? `can ${k.actions.map((a) => a.name).join(", ")}` : "", own ? `for ${who(own)}` : ""].filter(Boolean).join("; ")));
    }
    for (const c of p.conflicts) rows.push(...row(`/${c.name}`, `it can't have it: ${c.owner ? `the plugin ${c.owner} has it` : "it's the chat's own"}`));
    if (!s) return rows;
    const versions = this.db.prepare("SELECT role, sha, date, message, installed_by AS by, installed_at AS at FROM plugin_versions WHERE plugin_id = ? ORDER BY role").all(id) as { role: string; sha: string; date: string; message: string; by: string; at: string }[];
    rows.push(
      { heading: "FROM GITHUB" },
      ...row("repository", `https://github.com/${s.repo}`),
      ...row("branch", s.ref ?? "the main one"),
      ...row("web access", s.hosts.join(", ") || "none"),
      ...row("SSO identity", s.identity ? "it's told who people are there" : "it isn't told"),
      ...versions.flatMap((v) => [...row(v.role === "current" ? "version" : "the one before", `${v.sha.slice(0, 7)} “${v.message}”`, v.date), ...row("  installed", `by ${v.by}`, v.at)]),
    );
    if (s.settings.length) rows.push({ heading: "SETTINGS" }, ...s.settings.flatMap((x) => row(x.name, `${x.set ? (x.value ?? "set (hidden)") : x.required ? "missing" : "not set"}; ${x.about}`)));
    return rows;
  }

  private channelOf(ch: ReturnType<Connectors["info"]>): DetailRow[] {
    const need = ch.settings.filter((s) => s.required && !s.set && !s.off).map((s) => s.name);
    return [
      ...row("state", need.length ? `missing: ${need.join(", ")}` : ch.problem ? `✗ ${ch.problem}` : "ready, no problem reported"),
      ...(ch.plain ? row("replies", ch.plain.on ? "direct: what's typed goes out as it is" : `with /${ch.plain.command}`) : []),
      ...ch.settings.filter((s) => s.set && !s.off).flatMap((s) => row(s.name, s.secret ? "set (hidden)" : s.value)),
    ];
  }

  connector(name: string, me: User): DetailRow[] | null {
    const c = this.h.connectors.list(me).find((x) => x.name === name);
    if (!c) return null;
    const u = this.db.prepare("SELECT id, created_at FROM users WHERE username = ?").get(name) as { id: number; created_at: string } | undefined; // not for a built-in one without a channel
    const rows: DetailRow[] = [
      ...row("about", c.about),
      ...row("program", c.builtin ? "comes with /dev/x, which runs it" : "someone's own, with a token"),
      ...row("state", c.online ? "connected" : !c.known ? "never connected yet" : c.channels.length ? "not running, last seen" : "not running: it has no channel", c.online || !c.channels.length ? null : c.lastSeenAt),
      ...row("created", null, u?.created_at),
      ...row("commands", c.commands.map((x) => `/${x}`).join(" ")),
      ...row("can't have", c.leftOut.map((x) => `/${x}`).join(" ")),
      ...(u ? row("waiting for it", many(this.n("SELECT COUNT(*) FROM connector_events WHERE connector_id = ?", u.id), "event")) : []),
    ];
    for (const ch of c.channels) {
      rows.push({ heading: `IN ${ch.label ?? "A PRIVATE GROUP"}` });
      if (ch.label === null) {
        rows.push(...row("state", "you're not in it"));
        continue;
      }
      const t = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(c.archived_at IS NULL), 0) AS open FROM connector_threads t JOIN conversations c ON c.id = t.conversation_id WHERE t.channel_id = ?").get(ch.id) as { n: number; open: number };
      rows.push(...this.channelOf(ch), ...row("conversations", `${t.open} open, ${t.n - t.open} archived`), ...this.outside("m.conversation_id IN (SELECT conversation_id FROM connector_threads WHERE channel_id = ?)", ch.id));
    }
    if (!c.channels.length && c.settings.length) rows.push({ heading: "SETTINGS" }, ...c.settings.flatMap((s) => row(s.name, `${s.about}${s.required ? " (required)" : ""}${s.choices ? `: ${s.choices.join(", ")}` : ""}`)));
    return rows;
  }

  server(me: User): DetailRow[] {
    const { store } = this.h;
    const people = this.db.prepare("SELECT id, username, is_admin AS admin FROM users WHERE is_bot = 0 ORDER BY username").all() as { id: number; username: string; admin: number }[];
    const online = people.filter((u) => this.h.presenceOf(u.id) !== "offline");
    const mine = (type: string) => this.n("SELECT COUNT(*) FROM conversations c JOIN members m ON m.conversation_id = c.id WHERE c.type = ? AND c.parent_id IS NULL AND m.user_id = ?", type, me.id);
    const rows: DetailRow[] = [
      ...this.h.server(me.isAdmin),
      { heading: "PEOPLE AND CHANNELS" },
      ...row("people", people.length),
      ...row("here now", `${online.length}: ${list(online.map((u) => u.username))}`),
      ...row("admins", list(people.filter((u) => u.admin).map((u) => u.username))),
      ...row("bots", this.n("SELECT COUNT(*) FROM users WHERE is_bot = 1 AND is_connector = 0")),
      ...row("channels", `${this.n("SELECT COUNT(*) FROM conversations WHERE type = 'channel'")}, you're in ${mine("channel")}`),
      ...row("your groups", mine("group")),
    ];
    if (!me.isAdmin) return rows;
    const threads = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(archived_at IS NULL), 0) AS open FROM conversations WHERE parent_id IS NOT NULL").get() as { n: number; open: number };
    return [
      ...rows,
      ...row("all groups", this.n("SELECT COUNT(*) FROM conversations WHERE type = 'group' AND parent_id IS NULL")),
      ...row("threads", `${threads.open} open, ${threads.n - threads.open} archived`),
      ...row("devices", this.n("SELECT COUNT(*) FROM devices d JOIN users u ON u.id = d.user_id WHERE u.is_bot = 0")),
      ...row("plugins", list(store.listPlugins().map((p) => `${p.name}${p.enabled ? "" : " (off)"}`))),
      ...row("connectors", list(this.db.prepare("SELECT u.username FROM connectors c JOIN users u ON u.id = c.user_id ORDER BY u.username").pluck().all() as string[])),
      ...row("own themes", list(store.listThemes().map((t) => t.name))),
      { heading: "MESSAGES, IN ALL CONVERSATIONS" },
      ...this.messages("1 = 1", []),
      { heading: "MACHINE" },
      ...row("system", `${os.type()} ${os.release()} ${os.arch()}, Node.js ${process.versions.node}`),
      ...row("memory", `the server uses ${bytes(process.memoryUsage().rss)}; ${bytes(os.freemem())} of ${bytes(os.totalmem())} free`),
      ...row("database", bytes(this.n("SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()"))),
      ...row("disk", this.disk()),
      ...row("time zone", Intl.DateTimeFormat().resolvedOptions().timeZone),
    ];
  }

  private disk(): string | null {
    try {
      const d = fs.statfsSync(this.h.dataDir);
      return `${bytes(d.bavail * d.bsize)} of ${bytes(d.blocks * d.bsize)} free`;
    } catch {
      return null;
    }
  }
}
