// Plugins: web services that add slash commands. The server calls them over HTTP (PLUGINS.md is the contract) and treats
// what they answer as untrusted.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { MAX_BODY, mentions, schemeOf, splitMentions, type PluginAnswer, type PluginInfo, type PluginThing } from "@devx/protocol";
import { BUILT_IN } from "devx/commands";
import { isKept, secretOf } from "./key.js";
import type { Installed } from "./installed.js";
import type { PluginRecord, Store } from "./store.js";

const VERSION = 1;
const DESCRIBE_MS = 3_000;
const RUN_MS = 10_000;
export const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_LINES = 100;
const MAX_LINKS = 10;
const MAX_THINGS = 20;
const MAX_AT_ONCE = 20;
/** Plugins are asked again for a command nobody has, at most this often. */
const REFRESH_MS = 3_000;
/** After a failure, a plugin isn't asked for its commands again for this long. (A run is always tried.) */
const BACKOFF_MS = 10_000;
/** Commands older than this are asked for again when someone uses the chat. */
const STALE_MS = 60_000;
/** Names of plugins' commands and actions. */
export const THING_RE = /^[a-z][a-z0-9]{1,23}$/;
export const PLUGIN_NAME_RE = /^[a-z][a-z0-9-]{1,23}$/;
const RESERVED_ACTIONS = new Set(["list", "help", "yes"]);

/** Who is asking, as plugins get it. */
export interface PluginUser {
  username: string;
  ssoVerified: boolean;
  sso: { issuer: string; subject: string } | null;
}

/** A command as its plugin describes it. */
type Described = Omit<PluginThing, "plugin">;
type PluginAction = PluginThing["actions"][number];

type Conflict = PluginInfo["conflicts"][number];

/**
 * What went wrong. unreachable: it never got the request. refused: it turned down our signature. timeout, lost, invalid: it
 * got the request, and may have done what was asked. Only for those from GitHub: setup (a setting is missing), unavailable (the
 * runner), full, memory, crashed (why it isn't running anymore). `message` is for the log and admins, never for the person
 * who asked.
 */
export class PluginError extends Error {
  constructor(
    readonly kind: "unreachable" | "refused" | "timeout" | "lost" | "invalid" | "busy" | "setup" | "unavailable" | "full" | "memory" | "crashed",
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- secrets

export const sign = (secret: string, body: string | Buffer): string => "v1=" + createHmac("sha256", secret).update(body).digest("hex");

/** Checks a plugin's address; returns it, or throws with what's wrong. */
export function pluginUrl(typed: string): string {
  const url = URL.canParse(typed) ? new URL(typed) : null;
  if (!url || !/^https?:$/.test(url.protocol)) throw new Error("The address must start with http:// or https://");
  if (url.username || url.password) throw new Error("No user name or password in the address: requests are signed instead");
  url.hash = "";
  return url.href;
}

// ------------------------------------------------------- what plugins answer

/** Cuts without leaving half a character. */
const cut = (s: string, max: number): string => (s.length <= max ? s : s.slice(0, max).replace(/[\ud800-\udbff]$/, ""));

/** Removes what could control a terminal or disguise text: escape sequences, control characters, changes of direction. */
export function cleanText(s: string): string {
  return stripVTControlCharacters(s.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, "  "))
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .trimEnd();
}
export const cleanLine = (s: string, max: number): string => cut(cleanText(s).replace(/\s+/g, " ").trim(), max).trimEnd(); // cut at a space: names are looked up without one

/** With a note when something is left out. */
function cleanAnswer(s: string): string {
  const all = cleanText(s);
  const text = cut(all.split("\n").slice(0, MAX_LINES).join("\n"), MAX_BODY);
  return text === all ? text : `${text}\n… (cut: the answer was too long)`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function versioned(body: unknown): Record<string, unknown> {
  if (!isObject(body)) throw new PluginError("invalid", "the answer isn't a JSON object");
  if (body.v !== VERSION) throw new PluginError("invalid", `"v" must be ${VERSION}`);
  return body;
}

const MAX_GUIDE = 12_000;
/** How to set it up, as Markdown. Null: there's nothing in it, or too much. */
export const guideText = (v: string): string | null => (v.trim() && v.length <= MAX_GUIDE ? v.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "") : null);

/** The commands in an answer to `describe`. One mistake makes it invalid: a name that's merely misspelled must not count as given up. */
export function parseDescribe(body: unknown): Described[] {
  const bad = (what: string): never => {
    throw new PluginError("invalid", what);
  };
  const list = (v: unknown, at: string): Record<string, unknown>[] => {
    if (!Array.isArray(v) || !v.every(isObject)) return bad(`${at} must be a list of objects`);
    if (v.length > MAX_THINGS) return bad(`${at}: at most ${MAX_THINGS}`);
    const names = v.map((x) => x.name);
    for (const [i, n] of names.entries()) {
      if (typeof n !== "string" || !THING_RE.test(n)) bad(`${at}[${i}].name must be 2–24 characters, a-z and 0-9, a letter first`);
      if (names.indexOf(n) !== i) bad(`${at}: ${n} is there twice`);
    }
    return v;
  };
  const text = (v: unknown, at: string, max: number): string => (typeof v === "string" ? cleanLine(v, max) : bad(`${at} must be text`));
  const flag = (v: unknown, at: string): boolean => (v === undefined || typeof v === "boolean" ? v === true : bad(`${at} must be true or false`));
  return list(versioned(body).things, "things").map((t, i): Described => {
    const at = `things[${i}]`;
    const fallback = t.default === undefined ? undefined : (t.actions as Record<string, unknown>[] | undefined)?.find?.((a) => a?.name === t.default);
    if (t.default !== undefined && typeof fallback?.example !== "string") bad(`${at}.default must be one of its actions, with an example`);
    return {
      name: t.name as string,
      ...(fallback ? { default: fallback.name as string } : {}),
      about: text(t.about, `${at}.about`, 80),
      list: flag(t.list, `${at}.list`),
      actions: list(t.actions ?? [], `${at}.actions`).map((a, j): PluginAction => {
        const here = `${at}.actions[${j}]`;
        if (RESERVED_ACTIONS.has(a.name as string)) bad(`${here}.name can't be ${a.name}`);
        return {
          name: a.name as string,
          hint: text(a.hint, `${here}.hint`, 80),
          ...(a.example === undefined ? {} : { example: text(a.example, `${here}.example`, 40) }),
          ...(flag(a.optional, `${here}.optional`) ? { optional: true } : {}),
        };
      }),
    };
  });
}

/** A link, safe to show and to find again in text. `schemes`: allowed besides http(s). Null: leave it out; `scheme`: an admin could allow it. */
function cleanUrl(v: unknown, schemes: readonly string[]): string | { scheme: string } | null {
  if (typeof v !== "string" || v.length > 2000 || !URL.canParse(v)) return null;
  const url = new URL(v);
  // Judged by what it parses to: "java\nscript:" is javascript.
  if (!/^https?:$/.test(url.protocol)) {
    const href = url.href.replace(/[^\x21-\x7e]|["'`<>(){}\\^|]/g, (c) => encodeURIComponent(c).replace(/^['()]$/, (x) => `%${x.charCodeAt(0).toString(16)}`));
    const scheme = schemeOf(href);
    if (!scheme || url.password || href.length > 2000) return null;
    return schemes.includes(scheme) ? href : { scheme };
  }
  if (url.username || url.password) return null;
  return url.href.replace(/['()[\]`]/g, (c) => (url.hostname.startsWith("[") && /[[\]]/.test(c) ? c : `%${c.charCodeAt(0).toString(16)}`));
}

/** An answer that can be posted. */
export interface Answer {
  plugin: string;
  text: string;
  links: PluginAnswer["links"];
  private?: boolean;
  leftOut?: string[];
}

/** `schemes`: what its links may start with, besides http and https. */
export function parseAnswer(body: unknown, schemes: readonly string[] = []): { error: string } | Omit<Answer, "plugin"> {
  const { text, links, error, private: secret } = versioned(body);
  if (error !== undefined) {
    const said = typeof error === "string" ? cleanAnswer(error) : "";
    if (!said.trim()) throw new PluginError("invalid", `"error" must be text`);
    return { error: said };
  }
  const clean = typeof text === "string" ? cleanAnswer(text) : "";
  if (!clean.trim()) throw new PluginError("invalid", `"text" must be text`);
  if (links !== undefined && !Array.isArray(links)) throw new PluginError("invalid", `"links" must be a list`);
  if (secret !== undefined && typeof secret !== "boolean") throw new PluginError("invalid", `"private" must be true or false`);
  const leftOut = new Set<string>();
  const answer = {
    text: clean,
    links: ((links as unknown[] | undefined) ?? [])
      .flatMap((l) => {
        const url = isObject(l) ? cleanUrl(l.url, schemes) : null;
        if (url && typeof url !== "string") leftOut.add(url.scheme);
        return typeof url === "string" ? [{ label: cleanLine(String((l as { label?: unknown }).label ?? ""), 80), url }] : [];
      })
      .slice(0, MAX_LINKS),
    ...(secret ? { private: true } : {}),
  };
  return leftOut.size ? { ...answer, leftOut: [...leftOut].slice(0, MAX_LINKS) } : answer;
}

/** The links of an answer that may be posted now. An @name in an address must not mention anyone either. */
export const postedLinks = (links: Answer["links"], schemes: readonly string[], names: string[]): Answer["links"] =>
  links
    .filter((l) => /^https?:/.test(l.url) || schemes.includes(schemeOf(l.url) ?? ""))
    .map((l) => (names.some((n) => mentions(l.url, n)) ? { ...l, url: l.url.replaceAll("@", "%40") } : l));

const MAX_POSTED_COMMAND = 200;
const MAX_POSTED_LINKS = 1500;

/** Makes every @name in a text mention nobody, also in clients that don't know about plugins: they only look at the text. */
export function withoutMentions(text: string, names: string[]): string {
  // In an address, an invisible character would break the link.
  let out = text.replace(/https?:\/\/\S+/g, (url) => (names.some((n) => mentions(url, n)) ? url.replaceAll("@", "%40") : url));
  for (const name of names) out = splitMentions(out, name).map((p) => (p.mention ? `@\u2060${p.text.slice(1)}` : p.text)).join("");
  return out;
}

/** The message for an answer someone posts: the command, the text and the links. The text gives way when it's too long. */
export function postedBody(a: Answer, command: string, names: string[]): string {
  const line = command.replace(/\s+/g, " ").trim();
  const head = `${line.length > MAX_POSTED_COMMAND ? `${cut(line, MAX_POSTED_COMMAND - 1)}…` : line} (${a.plugin} plugin)`;
  const links: string[] = [];
  for (const l of a.links) {
    const row = l.label ? `${l.label}: ${l.url}` : l.url;
    if ([...links, row].join("\n").length > MAX_POSTED_LINKS) break;
    links.push(row);
  }
  const missing = a.links.length - links.length;
  const tail = [...links, ...(missing ? [`(${missing} link${missing === 1 ? "" : "s"} left out: too long)`] : [])];
  const build = (text: string, note: string[]) => withoutMentions([head, text, ...note, ...tail].join("\n"), names);
  let body = build(a.text, []);
  for (let room = a.text.length; body.length > MAX_BODY; ) {
    room -= body.length - MAX_BODY;
    body = build(cut(a.text, Math.max(0, room)), ["… (cut: too long for a message)"]);
  }
  return body;
}

// ------------------------------------------------------------------- calls

const NOT_REACHED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

/**
 * One POST. node:http rather than fetch: it never tries again by itself (a run may change something), doesn't follow
 * redirects, and stops reading an answer that's too long.
 */
function post(url: string, body: string, signature: string, timeoutMs: number, legacy = false): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body, "utf8");
    const fail = (err: PluginError) => {
      clearTimeout(timer);
      reject(err);
      req.destroy();
    };
    const req = (url.startsWith("https:") ? https : http).request(
      url,
      { method: "POST", agent: false, headers: { "content-type": "application/json; charset=utf-8", "content-length": data.length, "devx-signature": signature, ...(legacy ? { "devchat-signature": signature } : {}), "user-agent": "devx" } },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status === 401 || status === 403) return fail(new PluginError("refused", `it refused the signature (HTTP ${status}): check its secret and its clock`));
        if (status !== 200) return fail(new PluginError("invalid", `HTTP ${status}`));
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_ANSWER_BYTES) return fail(new PluginError("invalid", `its answer is over ${MAX_ANSWER_BYTES / 1024} KB`));
          chunks.push(c);
        });
        res.on("error", (err) => fail(new PluginError("lost", `the connection broke: ${err.message}`)));
        res.on("end", () => {
          clearTimeout(timer);
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new PluginError("invalid", "the answer isn't JSON"));
          }
        });
      },
    );
    const timer = setTimeout(() => fail(new PluginError("timeout", `no answer within ${timeoutMs / 1000} seconds`)), timeoutMs);
    req.on("error", (err: NodeJS.ErrnoException) => fail(NOT_REACHED.has(err.code ?? "") ? new PluginError("unreachable", `can't reach it (${err.code})`) : new PluginError("lost", `the connection broke: ${err.message}`)));
    req.end(data);
  });
}

/** For tests; the defaults are above. */
export interface PluginLimits {
  describeMs?: number;
  runMs?: number;
  refreshMs?: number;
  backoffMs?: number;
  staleMs?: number;
  /** After it was connected or got a new secret: how long and how often it's asked whether it's there. */
  watchMs?: number;
  watchEveryMs?: number;
}

/** One person's commands from one plugin, as it last told. */
interface Known {
  things: Described[];
  at: number;
}

export class PluginHost {
  private running = new Map<number, number>();
  private refreshing: Promise<void> | null = null;
  private refreshed = 0;
  /** When each plugin was last asked for all its commands, and when it last failed to answer. */
  private asked = new Map<number, number>();
  /** Every command of each plugin, for anyone: its last answer to us. */
  private readonly all = new Map<number, Described[]>();
  private failed = new Map<number, number>();
  private conflicts = new Map<number, string>();
  /** By plugin, and by who asks: the same person can have other commands in a session that began with SSO. */
  private known = new Map<string, Known>();
  private asking = new Map<string, Promise<boolean>>();

  constructor(
    private readonly store: Store,
    private readonly masterKey: Buffer,
    private readonly log: (msg: string) => void,
    private readonly limits: PluginLimits = {},
    /** New conflicts over a name. */
    private readonly onConflicts: (plugin: PluginRecord, conflicts: Conflict[]) => void = () => {},
    /** Runs those installed from GitHub. */
    private readonly installed: Installed | null = null,
  ) {}

  /** Who is asking, as far as this plugin may know. One from GitHub gets the username only, unless an admin approved more. */
  private seen(plugin: PluginRecord, user: PluginUser): PluginUser {
    return plugin.sha === null || this.store.repoPlugin(plugin.id)?.manifest.identity ? user : { username: user.username, ssoVerified: false, sso: null };
  }

  private call(plugin: PluginRecord, request: { type: "describe" | "run"; user: PluginUser | null; [field: string]: unknown }, timeoutMs: number): Promise<unknown> {
    const { type, user, ...rest } = request;
    const body = JSON.stringify({ v: VERSION, type, id: randomUUID(), time: Math.floor(Date.now() / 1000), user: user && this.seen(plugin, user), ...rest });
    const signature = sign(secretOf(this.masterKey, plugin.keyId), body);
    if (plugin.sha === null) return post(plugin.url, body, signature, timeoutMs, isKept(plugin.keyId));
    return this.installed ? this.installed.call(plugin, body, signature, timeoutMs) : Promise.reject(new PluginError("unavailable", "this server isn't set up for plugins from GitHub"));
  }

  /** What plugins that run elsewhere say about setting them up. Asked for again after a restart. */
  private readonly guides = new Map<number, string>();

  async describe(plugin: PluginRecord, user: PluginUser | null): Promise<Described[]> {
    try {
      const answer = await this.call(plugin, { type: "describe", user }, this.limits.describeMs ?? DESCRIBE_MS);
      const things = parseDescribe(answer);
      const { guide } = answer as { guide?: unknown };
      const text = typeof guide === "string" ? guideText(guide) : null;
      if (text) this.guides.set(plugin.id, text);
      else this.guides.delete(plugin.id);
      this.failed.delete(plugin.id);
      return things;
    } catch (err) {
      this.failed.set(plugin.id, Date.now());
      throw err;
    }
  }

  private resting(plugin: PluginRecord): boolean {
    return Date.now() - (this.failed.get(plugin.id) ?? 0) < (this.limits.backoffMs ?? BACKOFF_MS);
  }

  /** Asks a plugin for all its commands, and makes the names its own. Without a valid answer it keeps those it had. */
  async refresh(plugin: PluginRecord): Promise<{ things: Described[]; conflicts: Conflict[] }> {
    const things = await this.describe(plugin, null);
    this.asked.set(plugin.id, Date.now());
    this.all.set(plugin.id, things);
    const names = things.map((t) => t.name);
    const taken = this.store.setPluginThings(plugin.id, names.filter((n) => !BUILT_IN.has(n)));
    const conflicts = names.flatMap((name): Conflict[] => (BUILT_IN.has(name) ? [{ name, owner: null }] : taken.includes(name) ? [{ name, owner: this.store.pluginFor(name)?.name ?? null }] : []));
    const said = JSON.stringify(conflicts);
    if (conflicts.length && said !== this.conflicts.get(plugin.id)) {
      this.log(`plugin ${plugin.name}: ${conflicts.map((c) => `/${c.name} belongs to ${c.owner ?? "the chat"}`).join(", ")}`);
      this.onConflicts(plugin, conflicts);
    }
    this.conflicts.set(plugin.id, said);
    return { things, conflicts };
  }

  /** For admins: every plugin, or one. Unless `quick`, each one that's on is asked now. */
  async info(only?: string, quick = false): Promise<PluginInfo[]> {
    const checked = await Promise.all(
      this.store
        .listPlugins()
        .filter((p) => !only || p.name === only)
        .map(async (p) => {
          const repo = p.sha === null ? null : this.store.repoPlugin(p.id);
          const source = repo && this.installed ? { source: this.installed.source(repo) } : {};
          const guide = () => {
            const text = repo?.manifest.guide ?? this.guides.get(p.id);
            return text ? { guide: text } : {};
          };
          if (quick || !p.enabled) return { name: p.name, conflicts: [], ...source, ...guide() };
          const t0 = Date.now();
          try {
            const { conflicts } = await this.refresh(p);
            const ms = Date.now() - t0;
            const offline = repo?.manifest.hosts.length && !(await this.installed!.health()).gateway;
            return { name: p.name, ms, conflicts, ...source, ...guide(), ...(offline ? { problem: "it answers, but can't reach the web: plugin_gateway isn't running" } : {}) };
          } catch (err) {
            if (!(err instanceof PluginError)) throw err;
            return { name: p.name, problem: err.message, conflicts: [], ...source, ...guide() };
          }
        }),
    );
    const now = new Map(this.store.listPlugins().map((p) => [p.name, p])); // the checks may have changed who has which name
    return checked.flatMap((c) => {
      const p = now.get(c.name);
      return p ? [{ url: p.url, enabled: p.enabled, commands: p.things, access: this.store.pluginAccess(p.id), links: p.links, ...c }] : [];
    });
  }

  private key(plugin: PluginRecord, user: PluginUser): string {
    return JSON.stringify([plugin.id, plugin.keyId, plugin.url, plugin.sha, this.seen(plugin, user)]);
  }

  /** The commands this person has, as far as known now. Never waits. */
  commands(user: PluginUser): PluginThing[] {
    return this.store
      .listPlugins()
      .filter((p) => p.enabled)
      .flatMap((p) => (this.known.get(this.key(p, user))?.things ?? []).filter((t) => p.things.includes(t.name) && !BUILT_IN.has(t.name) && this.store.mayUse(p.id, t.name, user.username)).map((t) => ({ ...t, plugin: p.name })))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  /** Asks the plugins for this person's commands, where they're older than `maxAge`. True if anything changed. */
  async update(user: PluginUser, maxAge = this.limits.staleMs ?? STALE_MS): Promise<boolean> {
    const before = JSON.stringify(this.commands(user));
    await Promise.all(
      this.store
        .listPlugins()
        .filter((p) => p.enabled && !this.resting(p))
        .map((p) => {
          const key = this.key(p, user);
          if (Date.now() - (this.known.get(key)?.at ?? 0) < maxAge) return;
          const now = this.asking.get(key) ?? this.ask(p, user, key, maxAge).finally(() => this.asking.delete(key));
          this.asking.set(key, now);
          return now;
        }),
    );
    return JSON.stringify(this.commands(user)) !== before;
  }

  private async ask(plugin: PluginRecord, user: PluginUser, key: string, maxAge: number): Promise<boolean> {
    try {
      const things = await this.describe(plugin, user);
      // A name that isn't its own (yet), or it's been a while: ask for all of them, which also settles whose they are.
      const own = this.store.listPlugins().find((p) => p.id === plugin.id)?.things ?? [];
      const age = Date.now() - (this.asked.get(plugin.id) ?? 0);
      if (age >= Math.max(maxAge, this.limits.refreshMs ?? REFRESH_MS) || (age >= (this.limits.refreshMs ?? REFRESH_MS) && things.some((t) => !own.includes(t.name)))) await this.refresh(plugin);
      this.known.delete(key); // to the end: the oldest go first
      this.known.set(key, { things, at: Date.now() });
      while (this.known.size > 2000) this.known.delete(this.known.keys().next().value!);
      return true;
    } catch (err) {
      // It keeps the commands it had.
      if (!(err instanceof PluginError)) throw err;
      this.log(`plugin ${plugin.name}: ${err.message}`);
      return false;
    }
  }

  /** Looks for new commands in every plugin. */
  private refreshAll(): Promise<void> {
    if (!this.refreshing && Date.now() - this.refreshed < (this.limits.refreshMs ?? REFRESH_MS)) return Promise.resolve();
    return (this.refreshing ??= Promise.all(
      this.store
        .listPlugins()
        .filter((p) => p.enabled && !this.resting(p))
        .map((p) => this.refresh(p).catch((err: Error) => this.log(`plugin ${p.name}: ${err.message}`))),
    ).then(() => {
      this.refreshing = null;
      this.refreshed = Date.now();
    }));
  }

  /** The plugin that has this command, and its exact name: one or several, so "device" finds "devices". Null if none does. */
  async find(typed: string): Promise<{ plugin: PluginRecord; thing: string } | null> {
    if (!THING_RE.test(typed) || BUILT_IN.has(typed)) return null;
    const look = () => {
      for (const thing of [typed, `${typed}s`]) {
        const plugin = BUILT_IN.has(thing) ? null : this.store.pluginFor(thing);
        if (plugin) return { plugin, thing };
      }
      return null;
    };
    let found = look();
    if (!found) {
      await this.refreshAll();
      found = look();
    }
    return found?.plugin.enabled ? found : null;
  }

  /**
   * What someone typed without having the command in their list: the plugin decides, for example that they need SSO. Null: we don't
   * know this command's actions, because its plugin hasn't answered since we started.
   */
  unlisted(plugin: PluginRecord, thing: string, action: string, text: string): { action: string; text: string } | null {
    const t = this.all.get(plugin.id)?.find((x) => x.name === thing);
    if (!t) return null;
    const name = action.toLowerCase();
    return t.default && !t.actions.some((a) => a.name === name) ? { action: t.default, text: `${action} ${text}`.trim() } : { action: name, text };
  }

  /** Runs a command, once. Throws a PluginError when there's no usable answer. */
  async run(plugin: PluginRecord, user: PluginUser, command: { thing: string; action: string | null; text: string }): Promise<{ error: string } | Answer> {
    const what = `plugin ${plugin.name}: /${command.thing}${command.action ? ` ${command.action}` : ""} by ${user.username}`; // never the text or the answer
    const now = this.running.get(plugin.id) ?? 0;
    if (now >= MAX_AT_ONCE) throw new PluginError("busy", "too many commands at once");
    this.running.set(plugin.id, now + 1);
    const t0 = Date.now();
    try {
      const answer = parseAnswer(await this.call(plugin, { type: "run", user, ...command }, this.limits.runMs ?? RUN_MS), plugin.links);
      this.log(`${what}: ${"error" in answer ? "answered with an error" : "ok"} (${Date.now() - t0} ms)`);
      return "error" in answer ? answer : { plugin: plugin.name, ...answer };
    } catch (err) {
      this.log(`${what}: ${(err as Error).message} (${Date.now() - t0} ms)`);
      throw err;
    } finally {
      this.running.set(plugin.id, this.running.get(plugin.id)! - 1);
    }
  }
}
