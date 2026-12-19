// Plugins installed from GitHub: their manifest, settings and approval, and the runner they run in (sandbox/runner.ts).
// Their code and settings are ours: GitHub is only asked for an install or an update.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { PluginApproval, PluginSetting } from "@devx/protocol";
import { decrypt, encrypt, isKept, keyFor, newKeyId, secretOf } from "./key.js";
import { cleanLine, guideText, MAX_ANSWER_BYTES, PLUGIN_NAME_RE, PluginError } from "./plugins.js";
import { type Files, Github, GithubError, parseRepo } from "./github.js";
import { makeGrant } from "./sandbox/grant.js";
import type { Load, Trouble } from "./sandbox/runner.js";
import type { PluginRecord, RepoPlugin, Store } from "./store.js";

export const MANIFEST = "devx-plugin.json";
/** For starting a plugin, on top of the time it has to answer. */
const START_MS = 11_000;
const APPROVAL_MS = 10 * 60_000;

export interface Manifest {
  name: string;
  about: string;
  main: string;
  hosts: string[];
  settings: PluginSetting[];
  identity: boolean;
  /** How to set it up. While it's read: the file that has it. */
  guide?: string;
}

/** Reads and checks a manifest. Throws with what's wrong: one mistake is enough, since an admin decides by what it says. */
export function parseManifest(text: string, files: ReadonlySet<string>): Manifest {
  const bad = (what: string): never => {
    throw new GithubError(`${MANIFEST}: ${what}`);
  };
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(text);
  } catch {
    return bad("it isn't JSON");
  }
  if (typeof m !== "object" || m === null || Array.isArray(m)) return bad("it isn't a JSON object");
  if (m.v !== 1) bad(`"v" must be 1`);
  const line = (v: unknown, at: string): string => (typeof v === "string" && cleanLine(v, 80) ? cleanLine(v, 80) : bad(`"${at}" must be text`));
  const list = (v: unknown, at: string): unknown[] => (v === undefined ? [] : Array.isArray(v) && v.length <= 10 ? v : bad(`"${at}" must be a list of at most 10`));
  const flag = (v: unknown, at: string, unset: boolean): boolean => (v === undefined ? unset : typeof v === "boolean" ? v : bad(`"${at}" must be true or false`));
  if (typeof m.name !== "string" || !PLUGIN_NAME_RE.test(m.name)) bad(`"name" must be 2–24 characters: a-z, 0-9 and -, a letter first`);
  if (typeof m.main !== "string" || !/\.(js|mjs|ts)$/.test(m.main) || !files.has(m.main)) bad(`"main" must be a .js, .mjs or .ts file in the repository`);
  const hosts = list(m.hosts, "hosts").map((h) => {
    const name = typeof h === "string" && h.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/.test(h);
    if (!name || /\.(internal|local|localhost|localdomain|lan|home|arpa|corp|intranet|private)$/.test(h)) return bad(`"hosts" must be public names in lowercase, like "api.example.com": no addresses, ports or *`);
    return h;
  });
  const settings = list(m.settings, "settings").map((s, i) => {
    const { name, about, required, secret, choices } = (s ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || !/^[A-Z][A-Z0-9_]{1,39}$/.test(name)) return bad(`settings[${i}].name must be like API_KEY: A-Z, 0-9 and _`);
    if (/^(PORT|PATH|HOME|SHELL|USER|TMPDIR|NO_COLOR|(DEVX|DENO|NODE|NPM|LD|SSL|V8)_.*|.*_PROXY)$/.test(name)) return bad(`settings[${i}].name can't be ${name}`);
    const some = choices === undefined ? null : Array.isArray(choices) && choices.length && choices.length <= 20 && choices.every((c) => typeof c === "string" && /^[\w.-]{1,40}$/.test(c)) ? (choices as string[]) : bad(`settings[${i}].choices must be a list of words, at most 20`);
    if (some && secret !== false) bad(`settings[${i}].choices needs "secret": false`);
    return { name, about: line(about, `settings[${i}].about`), required: flag(required, `settings[${i}].required`, true), ...(flag(secret, `settings[${i}].secret`, true) ? {} : { secret: false }), ...(some ? { choices: some } : {}) };
  });
  for (const [what, names] of [["hosts", hosts], ["settings", settings.map((s) => s.name)]] as const) if (new Set(names).size !== names.length) bad(`the same one is in "${what}" twice`);
  if (m.guide !== undefined && (typeof m.guide !== "string" || !m.guide.endsWith(".md") || !files.has(m.guide))) bad(`"guide" must be an .md file in the repository`);
  return { ...(m.guide ? { guide: m.guide as string } : {}), name: m.name as string, about: line(m.about, "about"), main: m.main as string, hosts, settings, identity: flag(m.identity, "identity", false) };
}

// --------------------------------------------------------------- settings

// ---------------------------------------------------------------- runner

export interface RunnerConfig {
  /** Its Unix socket. */
  socket: string;
  /** The file from which the gateway reads the key that grants are signed with. */
  gatewayKey: string;
}

interface Pending {
  adminId: number;
  at: number;
  approval: PluginApproval;
  token: string | null;
  manifest: Manifest;
  /** Null: a rollback, whose files we have. */
  files: Files | null;
  repoId: number;
  pluginId: number | null;
}

export class Installed {
  private readonly github: Github;
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly store: Store,
    private readonly key: Buffer,
    private readonly runner: RunnerConfig | null,
    fetchImpl?: typeof fetch,
  ) {
    this.github = new Github(fetchImpl);
  }

  /** One request to the runner. `trouble`: it couldn't run the plugin. */
  private ask(method: string, path: string, body: string | null, headers: http.OutgoingHttpHeaders, timeoutMs: number): Promise<{ status: number; trouble?: Trouble; body: string }> {
    const { runner } = this;
    if (!runner) return Promise.reject(new PluginError("unavailable", "this server isn't set up for plugins from GitHub"));
    return new Promise((resolve, reject) => {
      const fail = (err: PluginError) => {
        clearTimeout(timer);
        req.destroy();
        reject(err);
      };
      const req = http.request({ socketPath: runner.socket, method, path, agent: false, headers: { ...headers, "content-length": body ? Buffer.byteLength(body) : 0 } }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          if ((size += c.length) > MAX_ANSWER_BYTES) return fail(new PluginError("invalid", `its answer is over ${MAX_ANSWER_BYTES / 1024} KB`));
          chunks.push(c);
        });
        res.on("error", (err) => fail(new PluginError("lost", `the connection broke: ${err.message}`)));
        res.on("end", () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, trouble: res.headers["x-runner"] as Trouble | undefined, body: Buffer.concat(chunks).toString("utf8") });
        });
      });
      const timer = setTimeout(() => fail(new PluginError("timeout", "the plugin runner doesn't answer")), timeoutMs);
      req.on("error", (err: NodeJS.ErrnoException) =>
        fail(
          ["ENOENT", "ECONNREFUSED", "EACCES"].includes(err.code ?? "")
            ? new PluginError("unavailable", "the plugin runner isn't running. Put COMPOSE_PROFILES=plugins in the server's environment (.env) and deploy again")
            : new PluginError("lost", `the connection broke: ${err.message}`),
        ),
      );
      req.end(body ?? undefined);
    });
  }

  /** Why plugins can't run right now; null: they can. `gateway`: they can reach the web. */
  async health(): Promise<{ problem: string | null; gateway: boolean }> {
    try {
      const r = JSON.parse((await this.ask("GET", "/health", null, {}, 3_000)).body) as { problem: string | null; gateway: boolean };
      return { problem: r.problem ? `The plugin runner refuses to run plugins: ${r.problem}` : null, gateway: r.gateway };
    } catch (err) {
      const why = err instanceof PluginError ? err.message : "the plugin runner's answer makes no sense";
      return { problem: why[0]!.toUpperCase() + why.slice(1), gateway: false };
    }
  }

  private settings(p: RepoPlugin): { env: Record<string, string>; missing: string[]; shown: Record<string, string> } {
    const env: Record<string, string> = {};
    const shown: Record<string, string> = {};
    const missing: string[] = [];
    for (const s of p.manifest.settings) {
      const data = this.store.pluginSetting(p.id, s.name);
      // Only what was saved as not a secret may be shown: an update can't turn a key that's here into one of those
      const open = data && decrypt(this.key, `${p.id} ${s.name} shown`, data);
      const value = open || (data && decrypt(this.key, `${p.id} ${s.name}`, data));
      if (open && s.secret === false) shown[s.name] = open;
      if (value) env[s.name] = value;
      else if (s.required || data) missing.push(s.name);
    }
    return { env, missing, shown };
  }

  /** A signed request to a plugin, like `post` for those with an address. Starts the plugin if it isn't running. */
  async call(plugin: PluginRecord, body: string, signature: string, timeoutMs: number): Promise<unknown> {
    const p = this.store.repoPlugin(plugin.id);
    if (!p) throw new PluginError("unreachable", "it was deleted");
    const { env, missing } = this.settings(p);
    if (missing.length) throw new PluginError("setup", `it needs ${missing.join(" and ")}: /plugins set ${plugin.name} ${missing[0]}`);
    env.DEVX_PLUGIN_SECRET = secretOf(this.key, plugin.keyId);
    if (isKept(plugin.keyId)) env.DEVCHAT_PLUGIN_SECRET = env.DEVX_PLUGIN_SECRET;
    // Whatever makes it another program or gives it other rights: the runner then asks for it again.
    const rev = createHash("sha256").update(JSON.stringify([plugin.name, p.sha, p.manifest, env])).digest("hex").slice(0, 32);
    const call = () => this.ask("POST", `/plugins/${p.id}/call?rev=${rev}&ms=${timeoutMs}`, body, { "devx-signature": signature, ...(isKept(plugin.keyId) ? { "devchat-signature": signature } : {}) }, timeoutMs + START_MS);
    let r = await call();
    if (r.trouble === "load") {
      // The plugin hasn't got the request, so this isn't a second try of a run.
      const key = keyFor(this.key, "gateway").toString("hex");
      try {
        fs.writeFileSync(this.runner!.gatewayKey, key, { mode: 0o600 });
      } catch (err) {
        throw new PluginError("unavailable", `can't write the gateway's key: ${(err as Error).message}`);
      }
      const { hosts, main } = p.manifest;
      const load: Load = { rev, name: plugin.name, main, files: JSON.parse(this.store.pluginFiles(p.id)), env, hosts, grant: makeGrant(key, { name: plugin.name, hosts }) };
      const loaded = await this.ask("PUT", `/plugins/${p.id}`, JSON.stringify(load), {}, 10_000);
      if (loaded.status !== 204) throw new PluginError("unavailable", loaded.body.slice(0, 300));
      r = await call();
    }
    if (r.trouble) throw new PluginError(r.trouble === "refused" ? "unavailable" : r.trouble === "load" ? "unreachable" : r.trouble, cleanLine(r.body, 400));
    if (r.status === 401 || r.status === 403) throw new PluginError("refused", `it refused the signature (HTTP ${r.status})`);
    if (r.status !== 200) throw new PluginError("invalid", `HTTP ${r.status}`);
    try {
      return JSON.parse(r.body);
    } catch {
      throw new PluginError("invalid", "the answer isn't JSON");
    }
  }

  /** The runner forgets it. If it can't be told, it isn't running the plugin either. */
  async stop(pluginId: number): Promise<void> {
    await this.ask("DELETE", `/plugins/${pluginId}`, null, {}, 5_000).catch(() => {});
  }

  // -------------------------------------------------------------- approval

  private manifestIn(files: Files): Manifest {
    const text = files[MANIFEST] ?? files["devchat-plugin.json"]; // its name before /dev/x
    if (!text) throw new GithubError(`That repository isn't a plugin for this chat: it has no ${MANIFEST}`);
    const m = parseManifest(text.toString("utf8"), new Set(Object.keys(files)));
    return m.guide ? { ...m, guide: guideText(files[m.guide]!.toString("utf8")) ?? undefined } : m;
  }

  private propose(p: Omit<Pending, "at" | "approval">, approval: Omit<PluginApproval, "id" | "about" | "hosts" | "settings" | "identity">): PluginApproval {
    const { about, hosts, settings, identity } = p.manifest;
    const full: PluginApproval = { id: randomBytes(16).toString("base64url"), ...approval, about, hosts, settings, identity };
    for (const [id, x] of this.pending) if (x.adminId === p.adminId || Date.now() - x.at > APPROVAL_MS) this.pending.delete(id); // one at a time
    this.pending.set(full.id, { ...p, at: Date.now(), approval: full });
    return full;
  }

  /** Everything an admin needs to decide. Nothing is installed yet. */
  async install(adminId: number, typed: string, token: string | null): Promise<PluginApproval> {
    const at = parseRepo(typed);
    if (!at) throw new GithubError("Expected a repository's address, like https://github.com/someone/weather");
    const { problem } = await this.health();
    if (problem) throw new GithubError(problem);
    const { id: repoId, private: isPrivate, commit } = await this.github.look(at.repo, at.ref, token);
    const files = await this.github.files(at.repo, commit.sha, token);
    const manifest = this.manifestIn(files);
    this.free(manifest.name);
    return this.propose({ adminId, token, manifest, files, repoId, pluginId: null }, { kind: "install", name: manifest.name, ...at, private: isPrivate, ...describe(commit), ...size(files) });
  }
  private free(name: string): void {
    if (this.store.getPlugin(name)) throw new GithubError(`There's already a plugin named ${name}. Rename that one first: /plugins rename ${name} other`);
  }

  /** Null: there's nothing new. */
  async update(adminId: number, plugin: PluginRecord): Promise<PluginApproval | null> {
    const p = this.store.repoPlugin(plugin.id)!;
    const token = p.token && decrypt(this.key, `${p.id} token`, p.token);
    if (p.token && !token) throw new GithubError(`Its GitHub token can't be read anymore. Give it a new one: /plugins github-token ${plugin.name}`);
    const { id: repoId, private: isPrivate, commit } = await this.github.look(p.repo, p.ref, token);
    if (repoId !== p.repoId) throw new GithubError(`github.com/${p.repo} is another repository now, perhaps someone else's. To use it: delete this plugin and install it again`);
    if (commit.sha === p.sha) return null;
    const files = await this.github.files(p.repo, commit.sha, token);
    const manifest = this.manifestIn(files);
    const c = await this.github.changes(p.repo, p.sha, commit.sha, token);
    const changes = {
      url: `https://github.com/${p.repo}/compare/${p.sha}...${commit.sha}`,
      total: c?.total ?? 0,
      commits: (c?.commits ?? []).slice(0, 10).map((x) => ({ sha: x.sha.slice(0, 7), message: cleanLine(x.message, 100) })),
      files: (c?.files ?? []).slice(0, 20).map((f) => cleanLine(f, 120)),
      fileCount: c?.fileCount ?? 0,
      rewritten: c?.rewritten ?? true,
    };
    return this.propose(
      { adminId, token: null, manifest, files, repoId, pluginId: plugin.id },
      { kind: "update", name: plugin.name, repo: p.repo, ref: p.ref, private: isPrivate, ...describe(commit), ...size(files), from: p.sha, added: added(p.manifest, manifest), changes },
    );
  }

  rollback(adminId: number, plugin: PluginRecord): PluginApproval {
    const p = this.store.repoPlugin(plugin.id)!;
    const before = this.store.repoPlugin(plugin.id, "previous");
    if (!before) throw new GithubError(`There's no earlier version of ${plugin.name} here`);
    const files = Object.entries(JSON.parse(this.store.pluginFiles(plugin.id, "previous")) as Record<string, string>).map(([k, v]) => [k, Buffer.from(v, "base64")]);
    return this.propose(
      { adminId, token: null, manifest: before.manifest, files: null, repoId: p.repoId, pluginId: plugin.id },
      { kind: "rollback", name: plugin.name, repo: p.repo, ref: p.ref, private: false, ...describe(before), ...size(Object.fromEntries(files)), from: p.sha, added: added(p.manifest, before.manifest) },
    );
  }

  /** Does exactly what was shown, for the admin it was shown to. */
  approve(adminId: number, id: string, by: string): { plugin: PluginRecord; approval: PluginApproval } {
    const x = this.pending.get(id);
    if (!x || x.adminId !== adminId || Date.now() - x.at > APPROVAL_MS) throw new GithubError("That's no longer waiting for your approval. Ask for it again");
    const { approval: a, manifest } = x;
    const version = () => ({ sha: a.sha, date: a.date, message: a.message, manifest, by, files: JSON.stringify(Object.fromEntries(Object.entries(x.files!).map(([p, b]) => [p, b.toString("base64")]))) });
    if (a.kind === "install") {
      this.free(a.name);
      this.pending.delete(id);
      const plugin = this.store.addRepoPlugin({ name: a.name, keyId: newKeyId(), repo: a.repo, repoId: x.repoId, ref: a.ref, ...version() });
      if (x.token) this.setToken(plugin.id, x.token);
      return { plugin, approval: a };
    }
    this.pending.delete(id);
    const now = this.store.repoPlugin(x.pluginId!);
    if (!now || now.sha !== a.from) throw new GithubError("The plugin changed in the meantime. Ask for it again");
    if (a.kind === "update") this.store.updateRepoPlugin(now.id, version());
    else this.store.swapRepoPlugin(now.id);
    // Settings that neither version here uses are forgotten.
    const used = new Set((["current", "previous"] as const).flatMap((r) => this.store.repoPlugin(now.id, r)?.manifest.settings.map((s) => s.name) ?? []));
    for (const name of this.store.pluginSettingNames(now.id)) if (!used.has(name)) this.store.setPluginSetting(now.id, name, null);
    return { plugin: this.store.getPlugin(now.name)!, approval: a };
  }

  setToken(pluginId: number, token: string): void {
    this.store.setRepoToken(pluginId, encrypt(this.key, `${pluginId} token`, token));
  }
  setSetting(pluginId: number, name: string, value: string | null): void {
    const shown = this.store.repoPlugin(pluginId)?.manifest.settings.find((s) => s.name === name)?.secret === false;
    this.store.setPluginSetting(pluginId, name, value === null ? null : encrypt(this.key, `${pluginId} ${name}${shown ? " shown" : ""}`, value));
  }

  /** For admins. Says whether a secret has a value, never which. */
  source(p: RepoPlugin) {
    const { hosts, identity, settings } = p.manifest;
    const { env, shown } = this.settings(p);
    return { repo: p.repo, ref: p.ref, sha: p.sha, previous: this.store.repoPlugin(p.id, "previous")?.sha ?? null, hosts, identity, settings: settings.map((s) => ({ ...s, set: s.name in env, ...(s.name in shown ? { value: shown[s.name]! } : {}) })) };
  }
}

const describe = (c: { sha: string; date: string; message: string }) => ({ sha: c.sha, date: cleanLine(c.date, 30), message: cleanLine(c.message, 100) });
const size = (files: Files) => ({ files: Object.keys(files).length, bytes: Object.values(files).reduce((n, f) => n + f.length, 0) });
/** What version b asks for that a doesn't. */
const added = (a: Manifest, b: Manifest) => ({
  hosts: b.hosts.filter((h) => !a.hosts.includes(h)),
  settings: b.settings.map((s) => s.name).filter((n) => !a.settings.some((s) => s.name === n)),
  identity: b.identity && !a.identity,
});
