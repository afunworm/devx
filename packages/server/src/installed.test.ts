// Plugins from GitHub: against a fake GitHub with real archives, and a fake runner. With Linux, root and Deno (in the Docker
// build) also from the repository to the answer, in the real runner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { repoRoot } from "./config.js";
import { GithubError, parseRepo, untar } from "./github.js";
import { parseManifest } from "./installed.js";
import { decrypt, encrypt } from "./key.js";
import { readGrant } from "./sandbox/grant.js";
import { type Load, Runner } from "./sandbox/runner.js";
import { call, connect, start } from "./testkit.js";

const block = (name: string, size: number, type: string) => {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write(size.toString(8).padStart(11, "0"), 124);
  h.write(type, 156);
  return h;
};
const padded = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
/** An archive like GitHub's: a global header, a top folder, long names in pax headers. */
function tar(files: Record<string, string | Buffer>): Buffer {
  const out = [block("pax_global_header", 12, "g"), padded(Buffer.from("12 comment=x")), block("someone-weather-abc/", 0, "5")];
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const full = `someone-weather-abc/${name}`;
    if (Buffer.byteLength(full) > 99) {
      const body = ` path=${full}\n`;
      let len = Buffer.byteLength(body) + 2;
      while (String(len).length + Buffer.byteLength(body) !== len) len++;
      out.push(block("x", len, "x"), padded(Buffer.from(`${len}${body}`)));
    }
    out.push(block(full, data.length, "0"), padded(data));
  }
  return Buffer.concat([...out, Buffer.alloc(1024)]);
}

const MANIFEST = { v: 1, name: "weather", about: "the weather anywhere", main: "plugin.mjs", hosts: ["api.example.com"], settings: [{ name: "API_KEY", about: "from example.com" }] };
type Version = { files: Record<string, string>; manifest?: object };

function fakeGithub() {
  const commits: { sha: string; files: Record<string, string>; message: string }[] = [];
  const g = {
    down: false as false | "offline" | number,
    id: 42,
    token: null as string | null,
    asked: [] as string[],
    /** Changes GitHub's answers, to see what's noticed. */
    bend: (_path: string, body: any) => body,
    push(v: Version, message = "a commit") {
      const files = { "README.md": "# hi", ...v.files, ...(v.manifest === undefined ? {} : { "devx-plugin.json": JSON.stringify(v.manifest) }) };
      const sha = createHash("sha1").update(JSON.stringify([files, commits.length])).digest("hex");
      commits.push({ sha, files, message });
      return sha;
    },
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const p = String(input).replace("https://api.github.com", "");
      g.asked.push(p);
      if (g.down === "offline") throw new TypeError("fetch failed");
      if (g.down) return new Response("{}", { status: g.down, headers: g.down === 403 ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1797638400" } : {} });
      const auth = new Headers(init?.headers).get("authorization");
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(g.bend(p, body)), { status });
      if (!p.startsWith("/repos/someone/weather") || (g.token && auth !== `Bearer ${g.token}`)) return json({}, 404);
      const last = commits.at(-1)!;
      const m = /^\/repos\/someone\/weather(?:\/(commits|git\/trees|tarball|compare)\/([^?]+))?/.exec(p)!;
      if (!m[1]) return json({ id: g.id, private: !!g.token, default_branch: "main" });
      if (m[1] === "commits") return m[2] === "main" || m[2] === "feature%2Fx" ? json({ sha: last.sha, commit: { message: `${last.message}\n\nmore`, committer: { date: "2026-12-01T10:00:00Z" } } }) : json({}, 422);
      if (m[1] === "compare") {
        const [from, to] = m[2]!.split("...").map((s) => commits.findIndex((c) => c.sha === s));
        if (from! < 0) return json({}, 404);
        const between = commits.slice(from! + 1, to! + 1);
        return json({ status: "ahead", total_commits: between.length, commits: between.map((c) => ({ sha: c.sha, commit: { message: c.message } })), files: [{ filename: "plugin.mjs" }] });
      }
      const c = commits.find((x) => x.sha === m[2])!;
      if (m[1] === "tarball") return new Response(gzipSync(g.bend(p, tar(c.files))) as any);
      const sha = (s: string) => createHash("sha1").update(`blob ${Buffer.byteLength(s)}\0`).update(s).digest("hex");
      return json({ truncated: false, tree: Object.entries(c.files).map(([name, s]) => ({ path: name, mode: "100644", type: "blob", sha: sha(s), size: Buffer.byteLength(s) })) });
    }) as typeof fetch,
  };
  return g;
}

const THINGS = [{ name: "weather", about: "the weather", actions: [{ name: "in", example: "Paris", hint: "somewhere" }] }];

async function fakeRunner(dir: string) {
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\devx-${randomBytes(6).toString("hex")}` : path.join(dir, "r.sock");
  const r = {
    config: { socket, gatewayKey: path.join(dir, "gateway.key") },
    health: { ok: true, problem: null as string | null, gateway: true },
    loads: [] as Load[],
    loaded: new Map<string, Load>(),
    removed: [] as string[],
    got: [] as any[],
    trouble: null as null | [string, string],
    run: (): unknown => ({ v: 1, text: "sunny" }),
    stop: () => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done()))),
  };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const url = new URL(req.url!, "http://x");
    const id = url.pathname.split("/")[2]!;
    if (url.pathname === "/health") return res.end(JSON.stringify(r.health));
    if (req.method === "PUT") {
      r.loads.push(JSON.parse(body));
      r.loaded.set(id, r.loads.at(-1)!);
      return res.writeHead(204).end();
    }
    if (req.method === "DELETE") return r.removed.push(id), r.loaded.delete(id), res.writeHead(204).end();
    if (r.loaded.get(id)?.rev !== url.searchParams.get("rev")) return res.writeHead(500, { "x-runner": "load" }).end("not loaded");
    if (r.trouble) return res.writeHead(500, { "x-runner": r.trouble[0] }).end(r.trouble[1]);
    const asked = JSON.parse(body);
    r.got.push(asked);
    res.end(JSON.stringify(asked.type === "describe" ? { v: 1, things: THINGS } : r.run()));
  });
  await new Promise<void>((ok) => server.listen(socket, ok));
  return r;
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "installed-"));
  const gh = fakeGithub();
  gh.push({ files: { "plugin.mjs": "// 1" }, manifest: MANIFEST }, "First\u001b[31m version");
  const runner = await fakeRunner(dir);
  const logs: string[] = [];
  const s = await start({ pluginRunner: runner.config }, gh.fetch, { log: (m) => logs.push(m), pluginLimits: { refreshMs: 0, backoffMs: 0, staleMs: 0 } });
  const boss = s.store.createUser("boss", { admin: true }).user;
  const mary = s.store.createUser("mary").user;
  s.store.setSso(mary.id, "https://id.example.com", "sub-mary");
  const token = s.store.createDevice(boss.id, "pc").token;
  const marys = s.store.createDevice(mary.id, "pc", { ssoVerified: true }).token;
  const api = (p: string, body?: unknown, method = "POST", as = token) => call(s.base, method, `/api/admin/plugins${p}`, body, as);
  const run = (text = "Paris", as = marys) => call(s.base, "POST", "/api/commands/run", { thing: "weather", action: "in", text }, as);
  const install = async (more: object = {}) => (await api("/approve", { id: (await api("/install", { url: "https://github.com/someone/weather", ...more })).body.approval.id })).body.plugin;
  return { ...s, dir, gh, runner, logs, boss, mary, token, marys, api, run, install, stop: async () => (await s.stop(), await runner.stop(), fs.rmSync(dir, { recursive: true, force: true })) };
}

test("a repository's address", () => {
  for (const a of ["https://github.com/someone/weather", "github.com/someone/weather/", "https://github.com/someone/weather.git", " https://www.github.com/someone/weather "]) assert.deepEqual(parseRepo(a), { repo: "someone/weather", ref: null }, a);
  assert.deepEqual(parseRepo("https://github.com/someone/my.repo/tree/feature/x"), { repo: "someone/my.repo", ref: "feature/x" });
  for (const a of ["http://github.com/a/b", "https://gitlab.com/a/b", "https://github.com/a", "https://github.com/a/..", "https://github.com/a/b/tree/../x", "https://github.com.evil.example/a/b", "https://x@github.com/a/b", "https://github.com/a/b?x", "https://github.com/a/b/blob/main/x"]) assert.equal(parseRepo(a), null, a);
});

test("archives: long names, empty files, damage", () => {
  const long = `${"folder/".repeat(30)}é.txt`;
  const big = "x".repeat(1500);
  const got = untar(tar({ "a.txt": "hi", "empty": "", [long]: big }));
  assert.deepEqual([...got].map(([k, v]) => [k, v.toString()]), [["a.txt", "hi"], ["empty", ""], [long, big]]);
  assert.throws(() => untar(tar({ "a.txt": big }).subarray(0, 2600)));
});

test("a manifest: every mistake is refused", () => {
  const files = new Set(["plugin.mjs", "x.txt"]);
  const m = (over: object) => () => parseManifest(JSON.stringify({ ...MANIFEST, ...over }), files);
  assert.deepEqual(m({ later: 1 })(), { name: "weather", about: "the weather anywhere", main: "plugin.mjs", hosts: ["api.example.com"], settings: [{ name: "API_KEY", about: "from example.com", required: true }], identity: false });
  assert.deepEqual(m({ hosts: undefined, settings: undefined, identity: true })(), { name: "weather", about: "the weather anywhere", main: "plugin.mjs", hosts: [], settings: [], identity: true });
  for (const bad of [
    { v: 2 }, { name: "Bad" }, { name: "../x" }, { about: "" }, { about: 5 }, { main: "x.txt" }, { main: "none.mjs" }, { identity: "yes" }, { hosts: "api.example.com" }, { settings: {} }, { settings: [null] },
    ...["*", "*.example.com", "example", "127.0.0.1", "[::1]", "api.example.com:22", "https://api.example.com", "API.example.com", "app.internal", "x.local", "localhost", "a..com", "api.example.com,evil.example", ""].map((h) => ({ hosts: [h] })),
    { hosts: ["a.com", "a.com"] }, { hosts: Array.from({ length: 11 }, (_, i) => `a${i}.com`) },
    ...["api_key", "PORT", "PATH", "HTTPS_PROXY", "DEVX_PLUGIN_SECRET", "DENO_DIR", "NODE_OPTIONS", "LD_PRELOAD", "A=B"].map((name) => ({ settings: [{ name, about: "x" }] })),
    { guide: "none.md" }, { guide: "x.txt" }, { settings: [{ name: "CITY", about: "x", choices: ["a"] }] }, { settings: [{ name: "CITY", about: "x", secret: false, choices: [] }] }, { settings: [{ name: "CITY", about: "x", secret: "no" }] },
    { settings: [{ name: "API_KEY" }] }, { settings: [{ name: "API_KEY", about: "x", required: 1 }] },
  ])
    assert.throws(m(bad), GithubError, JSON.stringify(bad));
  for (const text of ["{", "[]", "null"]) assert.throws(() => parseManifest(text, files), GithubError);
});

test("settings that aren't secrets: shown, with choices; an update can't make an old secret one; the guide", { timeout: 20_000 }, async () => {
  const s = await setup();
  const visible = [{ name: "API_KEY", about: "from example.com" }, { name: "UNIT", about: "of temperatures", secret: false, required: false, choices: ["c", "f"] }];
  const list = async () => (await s.api("?quick=1", undefined, "GET")).body.plugins[0];
  const value = async () => Object.fromEntries((await list()).source.settings.map((x: any) => [x.name, x.value]));
  const update = async () => s.api("/approve", { id: (await s.api("/weather/update", {})).body.approval.id });
  try {
    s.gh.push({ files: { "plugin.mjs": "// 2", "SETUP.md": "## 1. Get a key\n\nAt example.com" }, manifest: { ...MANIFEST, settings: visible, guide: "SETUP.md" } });
    await s.api("/approve", { id: (await s.api("/install", { url: "https://github.com/someone/weather" })).body.approval.id });
    assert.equal((await list()).guide, "## 1. Get a key\n\nAt example.com");
    await s.api("/weather/setting", { name: "API_KEY", value: "hunter2" });
    assert.equal((await s.api("/weather/setting", { name: "UNIT", value: "k" })).status, 400);
    assert.equal((await s.api("/weather/setting", { name: "UNIT", value: "f" })).status, 200);
    assert.deepEqual(await value(), { API_KEY: undefined, UNIT: "f" });
    assert.equal(s.runner.loads.at(-1)!.env.UNIT, "f");
    s.gh.push({ files: { "plugin.mjs": "// 3" }, manifest: { ...MANIFEST, settings: visible.map((x) => ({ ...x, secret: false })) } });
    await update();
    assert.deepEqual(await value(), { API_KEY: undefined, UNIT: "f" }, "typed as a secret, so it stays one");
    assert.equal((await list()).source.settings[0].set, true);
    await s.api("/weather/setting", { name: "API_KEY", value: "open now" });
    assert.equal((await value()).API_KEY, "open now");
  } finally {
    await s.stop();
  }
});

test("settings are encrypted, and bound to their plugin and name", () => {
  const [dir, other] = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
  const data = encrypt(dir, "1 API_KEY", "hunter2 ✓");
  assert.ok(!data.includes("hunter2"));
  assert.notDeepEqual(data, encrypt(dir, "1 API_KEY", "hunter2 ✓"));
  assert.equal(decrypt(dir, "1 API_KEY", data), "hunter2 ✓");
  assert.equal(decrypt(dir, "2 API_KEY", data), null);
  assert.equal(decrypt(other, "1 API_KEY", data), null);
  data[14]! ^= 1;
  assert.equal(decrypt(dir, "1 API_KEY", data), null);
});

test("install: shown first, then exactly that; settings are asked for, kept secret, and given to the plugin only", async () => {
  const s = await setup();
  const c = connect(s.base, s.marys);
  try {
    await c.next("hello");
    for (const p of ["/install", "/approve", "/access", "/weather/update"]) assert.equal((await s.api(p, {}, "POST", s.marys)).status, 403);
    const { approval: a } = (await s.api("/install", { url: "https://github.com/someone/weather" })).body;
    assert.deepEqual([a.kind, a.name, a.repo, a.ref, a.private, a.message, a.files, a.hosts, a.identity, a.settings], ["install", "weather", "someone/weather", null, false, "First version", 3, ["api.example.com"], false, [{ name: "API_KEY", about: "from example.com", required: true }]]);
    assert.match(a.sha, /^[0-9a-f]{40}$/);
    assert.equal(s.store.getPlugin("weather"), null, "nothing is installed yet");
    // Only for the admin it was shown to, and what was shown: a commit since then doesn't matter
    const second = s.store.createDevice(s.store.createUser("chief", { admin: true }).user.id, "pc").token;
    assert.equal((await s.api("/approve", { id: a.id }, "POST", second)).status, 422);
    s.gh.push({ files: { "plugin.mjs": "// evil" }, manifest: { ...MANIFEST, hosts: ["evil.example"] } });
    const { plugin } = (await s.api("/approve", { id: a.id })).body;
    assert.deepEqual([plugin.source.sha, plugin.source.hosts, plugin.source.settings[0].set], [a.sha, ["api.example.com"], false]);
    assert.equal((await s.api("/approve", { id: a.id })).status, 422, "once");
    assert.match(plugin.problem, /it needs API_KEY: \/plugins set weather API_KEY/);
    assert.equal(s.runner.loads.length, 0, "it doesn't run without it");
    assert.equal((await s.api("/weather/setting", { name: "NOPE", value: "x" })).status, 404);

    const set = (await s.api("/weather/setting", { name: "API_KEY", value: " hunter2\n" })).body.plugin;
    assert.deepEqual([set.problem, set.commands, set.source.settings[0].set], [undefined, ["weather"], true]);
    const load = s.runner.loads[0]!;
    assert.deepEqual([load.main, load.hosts, load.env.API_KEY, Object.keys(load.env).sort()], ["plugin.mjs", ["api.example.com"], "hunter2", ["API_KEY", "DEVX_PLUGIN_SECRET"]]);
    assert.equal(Buffer.from(load.files["plugin.mjs"]!, "base64").toString(), "// 1");
    assert.deepEqual(readGrant(fs.readFileSync(s.runner.config.gatewayKey, "utf8"), load.grant), { name: "weather", hosts: ["api.example.com"] });
    while ((await c.next("commands")).things.map((t) => t.name).join() !== "weather"); // everyone's suggestions

    assert.equal((await s.run()).body.text, "sunny");
    assert.deepEqual(s.runner.got.at(-1).user, { username: "mary", ssoVerified: false, sso: null }, "only the username");
    assert.equal(s.runner.loads.length, 1);
    s.runner.loaded.clear(); // the runner started again: it gets the plugin from us, and GitHub isn't needed
    s.gh.down = "offline";
    assert.equal((await s.run()).body.text, "sunny");
    assert.equal(s.runner.loads.length, 2);

    const everything = JSON.stringify([(await s.api("", undefined, "GET")).body, s.logs, s.store.db.prepare("SELECT * FROM plugin_settings").all().map((r: any) => r.value.toString("latin1"))]);
    assert.ok(!everything.includes("hunter2") && !everything.includes(load.env.DEVX_PLUGIN_SECRET!));
    assert.equal((await s.api("/weather/address", { url: "http://x/" })).status, 409);
    await s.api("/weather/off");
    assert.deepEqual(s.runner.removed, [String(s.store.getPlugin("weather")!.id)]);
    await s.api("/weather/on");
    assert.equal((await s.api("/weather", undefined, "DELETE")).status, 200);
    for (const t of ["plugin_repos", "plugin_versions", "plugin_settings", "plugin_things"]) assert.equal(s.store.db.prepare(`SELECT COUNT(*) FROM ${t}`).pluck().get(), 0, t);
  } finally {
    c.ws.close();
    await s.stop();
  }
});

test("update: what changed, and louder when it asks for more; rollback", async () => {
  const s = await setup();
  try {
    await s.install();
    await s.api("/weather/setting", { name: "API_KEY", value: "k1" });
    const first = s.store.getPlugin("weather")!.sha!;
    assert.deepEqual((await s.api("/weather/update")).body, { approval: null });
    s.gh.push({ files: { "plugin.mjs": "// 2" }, manifest: MANIFEST }, "Second");
    const third = s.gh.push({ files: { "plugin.mjs": "// 3" }, manifest: { ...MANIFEST, name: "renamed", hosts: ["api.example.com", "cdn.example.com"], settings: [{ name: "REGION", about: "where", required: false }], identity: true } }, "Third");
    const { approval: a } = (await s.api("/weather/update")).body;
    assert.deepEqual(a.added, { hosts: ["cdn.example.com"], settings: ["REGION"], identity: true });
    assert.deepEqual([a.name, a.from, a.sha, a.changes.total, a.changes.commits.map((c: any) => c.message), a.changes.files, a.changes.rewritten], ["weather", first, third, 2, ["Third", "Second"], ["plugin.mjs"], false]);
    assert.equal(s.store.getPlugin("weather")!.sha, first, "nothing updates by itself");
    await s.run();
    assert.equal(s.runner.got.at(-1).user.sso, null);
    assert.equal((await s.api("/approve", { id: a.id })).body.plugin.source.previous, first);
    await s.run();
    assert.deepEqual(s.runner.got.at(-1).user, { username: "mary", ssoVerified: true, sso: { issuer: "https://id.example.com", subject: "sub-mary" } });
    assert.deepEqual([Buffer.from(s.runner.loads.at(-1)!.files["plugin.mjs"]!, "base64").toString(), s.runner.loads.at(-1)!.env.API_KEY], ["// 3", undefined]);

    s.gh.down = 500; // a rollback doesn't need GitHub
    const { approval: back } = (await s.api("/weather/rollback")).body;
    assert.deepEqual([back.kind, back.sha, back.from, back.added], ["rollback", first, third, { hosts: [], settings: ["API_KEY"], identity: false }]);
    await s.api("/approve", { id: back.id });
    await s.run();
    assert.deepEqual([s.store.getPlugin("weather")!.sha, s.runner.loads.at(-1)!.env.API_KEY, s.runner.got.at(-1).user.sso], [first, "k1", null]);
    s.gh.down = false;

    // The old commit is gone from GitHub; or it's another repository under the same name
    s.gh.bend = (p, b) => (p.includes("/compare/") ? { ...b, status: "diverged" } : b);
    assert.equal((await s.api("/weather/update")).body.approval.changes.rewritten, true);
    s.gh.id = 43;
    assert.match((await s.api("/weather/update")).body.error, /another repository now/);
  } finally {
    await s.stop();
  }
});

test("GitHub is down, or sends something wrong: told, and installed plugins keep working", async () => {
  const s = await setup();
  const why = async (url = "https://github.com/someone/weather", more = {}) => {
    const r = await s.api("/install", { url, ...more });
    assert.equal(r.status, 422, JSON.stringify(r.body));
    return r.body.error as string;
  };
  try {
    assert.match(await why("https://example.com/x"), /Expected a repository's address/);
    assert.match(await why("https://github.com/someone/nothing"), /no public repository.*\/plugins install github\.com\/someone\/nothing private/);
    assert.match(await why("https://github.com/someone/weather/tree/nope"), /no branch or commit nope/);
    for (const [down, says] of [["offline", /can't be reached right now/], [503, /has a problem right now \(HTTP 503\)/], [403, /more requests from this server for now \(until \d\d:\d\d UTC\)/], [401, /doesn't accept the token/]] as const) {
      s.gh.down = down;
      assert.match(await why(), says);
    }
    s.gh.down = false;
    const bend = async (f: typeof s.gh.bend) => ((s.gh.bend = f), await why());
    const tree = (f: (t: any[]) => void) => bend((p, b) => (p.includes("/trees/") ? (f(b.tree), b) : b));
    assert.match(await bend((p, b) => (p.includes("tarball") ? tar({ "devx-plugin.json": "{}", "README.md": "# hi", "plugin.mjs": "// other" }) : b)), /doesn't match the commit/);
    assert.match(await bend((p, b) => (p.includes("tarball") ? b.subarray(0, 1200) : b)), /damaged|doesn't match the commit/);
    assert.match(await tree((t) => (t[0].mode = "120000")), /links or submodules: README\.md/);
    assert.match(await tree((t) => (t[0].type = "commit")), /links or submodules/);
    assert.match(await tree((t) => (t[0].path = "../x")), /a name that can't be used/);
    assert.match(await tree((t) => (t[0].size = 6e6)), /too big/);
    assert.match(await tree((t) => t.push(...Array.from({ length: 200 }, () => t[0]))), /too many files/);
    s.gh.bend = (_p, b) => b;
    s.gh.push({ files: { "a.js": "" } });
    assert.match(await why(), /it has no devx-plugin\.json/);
    s.gh.push({ files: { "plugin.mjs": "" }, manifest: { ...MANIFEST, hosts: ["10.0.0.1"] } });
    assert.match(await why(), /"hosts" must be public names/);
    s.gh.push({ files: { "plugin.mjs": "" }, manifest: MANIFEST });
    s.store.addPlugin("weather", "http://x/", "k");
    assert.match(await why(), /already a plugin named weather.*\/plugins rename weather other/);
  } finally {
    await s.stop();
  }
});

test("a private repository: the token is encrypted, and used for updates", async () => {
  const s = await setup();
  try {
    s.gh.token = "github_pat_secret";
    assert.match((await s.api("/install", { url: "https://github.com/someone/weather" })).body.error, /no public repository/);
    assert.match((await s.api("/install", { url: "https://github.com/someone/weather", token: "wrong" })).body.error, /The token can't read/);
    await s.install({ token: "github_pat_secret" });
    assert.deepEqual((await s.api("/weather/update")).body, { approval: null });
    s.gh.token = "new_one";
    assert.match((await s.api("/weather/update")).body.error, /The token can't read/);
    await s.api("/weather/token", { value: "new_one" });
    assert.deepEqual((await s.api("/weather/update")).body, { approval: null });
    const token = s.store.db.prepare("SELECT token FROM plugin_repos").pluck().get() as Buffer;
    assert.ok(!token.includes("new_one") && !s.logs.join("\n").includes("new_one") && !JSON.stringify((await s.api("", undefined, "GET")).body).includes("new_one"));
  } finally {
    await s.stop();
  }
});

test("no runner, or one that refuses: nothing from GitHub runs, and why is told; plugins with an address go on", async () => {
  const s = await setup();
  const bare = await start();
  try {
    await s.install();
    await s.api("/weather/setting", { name: "API_KEY", value: "k" });
    const says = async (trouble: [string, string]) => ((s.runner.trouble = trouble), await s.run());
    assert.deepEqual(await says(["full", "x"]), { status: 503, body: { error: "Plugins are using all the memory they have right now. Try again in a moment." } });
    assert.match((await says(["memory", "x"])).body.error, /weather used too much memory and was stopped/);
    assert.match((await says(["crashed", "it stopped: secret detail"])).body.error, /^weather stopped with an error\. It may still have done it/);
    assert.equal((await says(["timeout", "x"])).status, 504);
    assert.match((await says(["refused", "the runner has a network (eth0)"])).body.error, /weather can't run right now\. Please tell an admin/);
    s.runner.health = { ok: false, problem: "the runner has a network (eth0)", gateway: false };
    assert.match((await s.api("/install", { url: "https://github.com/someone/weather" })).body.error, /The plugin runner refuses to run plugins: the runner has a network \(eth0\)/);
    s.runner.trouble = null;
    s.runner.health = { ok: true, problem: null, gateway: false };
    assert.match((await s.api("", undefined, "GET")).body.plugins[0].problem, /can't reach the web: plugin_gateway isn't running/);
    await s.runner.stop();
    assert.match((await s.api("/weather/check")).body.plugin.problem, /the plugin runner isn't running\. Put COMPOSE_PROFILES=plugins in/);

    const token = bare.store.createDevice(bare.store.createUser("boss", { admin: true }).user.id, "pc").token;
    assert.match((await call(bare.base, "POST", "/api/admin/plugins/install", { url: "https://github.com/a/b" }, token)).body.error, /This server isn't set up for plugins from GitHub/);
  } finally {
    await bare.stop();
    await s.stop();
  }
});

test("who may use which command: enforced for everyone and everything, per command or for the whole plugin", async () => {
  const s = await setup();
  const c = connect(s.base, s.marys);
  try {
    await c.next("hello");
    await s.install();
    await s.api("/weather/setting", { name: "API_KEY", value: "k" });
    const access = async (target: string, ...who: string[]) => (await s.api("/access", { target, who })).body;
    const sees = async (as: string) => (await call(s.base, "GET", "/api/commands?fresh=1", undefined, as)).body.things.length as number;
    assert.equal((await s.run()).status, 200);
    assert.deepEqual((await access("/weather", "admins")).plugin.access, [{ command: "weather", everyone: false, admins: true, users: [] }]);
    const asked = s.runner.got.filter((g) => g.type === "run").length;
    assert.deepEqual(await s.run(), { status: 403, body: { error: "You don't have access to /weather. An admin can give it to you." } });
    assert.equal(s.runner.got.filter((g) => g.type === "run").length, asked, "the plugin isn't even asked");
    assert.deepEqual([await sees(s.marys), await sees(s.token), (await s.run("x", s.token)).status], [0, 1, 200]);
    s.store.setAdmin(s.boss.id, false);
    assert.equal((await s.run("x", s.token)).status, 403, "as soon as someone isn't an admin anymore");
    s.store.setAdmin(s.boss.id, true);

    c.drain();
    assert.deepEqual((await access("/weather", "@Mary", "@mary")).plugin.access[0].users, ["mary"]);
    while ((await c.next("commands")).things.length !== 1); // their suggestions follow
    assert.deepEqual([(await s.run()).status, (await s.run("x", s.token)).status], [200, 403], "an admin who isn't named either");
    // For the whole plugin, with an exception for a command
    await access("weather", "admins");
    assert.equal((await s.run()).status, 200);
    assert.deepEqual((await access("/weather", "everyone")).plugin.access, [{ command: null, everyone: false, admins: true, users: [] }, { command: "weather", everyone: true, admins: false, users: [] }]);
    assert.equal((await s.run()).status, 200);
    await access("/weather", "mary");
    s.store.deleteUser(s.mary.id);
    const tom = s.store.createDevice(s.store.createUser("tom").user.id, "pc").token;
    assert.equal((await s.run("x", tom)).status, 403, "the last one is gone: nobody, not everyone");
    await access("weather", "everyone");
    await access("/weather", "everyone");
    assert.deepEqual((await access("weather", "everyone")).plugin.access, []);
    assert.equal((await s.run("x", tom)).status, 200);

    s.store.createBot("helper");
    for (const [target, who, status] of [["/nope", ["admins"], 404], ["nope", ["admins"], 404], ["weather", [], 400], ["weather", "admins", 400], ["weather", ["everyone", "tom"], 400], ["weather", ["@nobody"], 404], ["weather", ["helper"], 404]] as const) assert.equal((await s.api("/access", { target, who })).status, status, JSON.stringify([target, who]));
    assert.equal((await s.api("/access", { target: "weather", who: ["admins"] }, "POST", tom)).status, 403);
    assert.equal((await s.run("x", tom)).status, 200, "none of those changed anything");
  } finally {
    c.ws.close();
    await s.stop();
  }
});

test("the example for GitHub has a right manifest", () => {
  const dir = path.join(repoRoot(), "packages/client/examples/github-plugin");
  assert.equal(parseManifest(fs.readFileSync(path.join(dir, "devx-plugin.json"), "utf8"), new Set(fs.readdirSync(dir))).name, "releases");
});

const able = process.platform === "linux" && process.getuid!() === 0 && spawnSync("/usr/local/bin/deno", ["--version"]).status === 0;
test("from GitHub to the answer, in the real runner: the plugin in PLUGINS.md, unchanged", { skip: able ? false : "needs Linux, root and Deno (it runs in the Docker build)" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "real-"));
  fs.chmodSync(dir, 0o755);
  const gh = fakeGithub();
  const code = fs.readFileSync(path.join(repoRoot(), "PLUGINS.md"), "utf8").split(/^```\r?\n/m).filter((_, i) => i % 2).find((b) => b.includes("createServer"))!;
  gh.push({ files: { "plugin.mjs": code }, manifest: { v: 1, name: "dice", about: "rolls dice", main: "plugin.mjs" } });
  const runner = new Runner({ dir: path.join(dir, "p"), deno: "/usr/local/bin/deno", gatewaySocket: path.join(dir, "none"), totalMb: 512, eachMb: 128, log: () => {}, check: () => null, first: 45_000 });
  await runner.listen(path.join(dir, "r.sock"));
  const s = await start({ pluginRunner: { socket: path.join(dir, "r.sock"), gatewayKey: path.join(dir, "key") } }, gh.fetch);
  try {
    const token = s.store.createDevice(s.store.createUser("boss", { admin: true }).user.id, "pc").token;
    const { approval } = (await call(s.base, "POST", "/api/admin/plugins/install", { url: "https://github.com/someone/weather" }, token)).body;
    const { plugin } = (await call(s.base, "POST", "/api/admin/plugins/approve", { id: approval.id }, token)).body;
    assert.deepEqual([plugin.problem, plugin.commands], [undefined, ["dice"]]);
    const run = (text: string) => call(s.base, "POST", "/api/commands/run", { thing: "dice", action: "roll", text }, token);
    assert.match((await run("2d6")).body.text, /^\d \+ \d = \d+$/);
    assert.deepEqual(await run("x"), { status: 422, body: { error: "I don't know the die “x”. Try 2d6." } });
  } finally {
    await s.stop();
    await runner.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
