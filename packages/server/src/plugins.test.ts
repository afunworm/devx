// Plugins, against a fake one over real HTTP, and the example plugin as its own process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { repoRoot } from "./config.js";
import { fakeIdp, ISSUER, oidc } from "./fakeidp.js";
import { fakePlugin, THINGS } from "./fakeplugin.js";
import { newKeyId, secretOf } from "./key.js";
import { cleanText, parseAnswer, parseDescribe, postedBody, type PluginLimits, pluginUrl, sign } from "./plugins.js";
import * as old from "./protocol114.js";
import { WebSocket } from "ws";
import { MAX_BODY, mentions } from "@devx/protocol";
import { call, connect, start } from "./testkit.js";

async function setup(over: Parameters<typeof start>[0] = {}, fetchImpl?: typeof fetch, pluginLimits?: PluginLimits) {
  const logs: string[] = [];
  const s = await start(over, fetchImpl, { log: (m) => logs.push(m), pluginLimits });
  const plugin = await fakePlugin();
  const add = (name: string, p: { url: string; secret: string }) => {
    const r = s.store.addPlugin(name, p.url, newKeyId());
    p.secret = secretOf(s.key, r.keyId);
    return r;
  };
  const record = add("dice", plugin);
  const mary = s.store.createUser("mary").user;
  const token = s.store.createDevice(mary.id, "pc").token;
  const run = (thing: string, action: string | null = null, text = "", as = token) => call(s.base, "POST", "/api/commands/run", { thing, action, text }, as);
  return { ...s, logs, plugin, add, record, mary, token, run, stop: async () => (await plugin.stop(), await s.stop()) };
}

test("a command reaches its plugin, signed, with nothing but the command and who asked", async () => {
  const s = await setup();
  try {
    const r = await s.run("dice", "roll", "two  words\n2");
    assert.match(r.body.answer, /^[\w-]{22}$/);
    assert.deepEqual(r, { status: 200, body: { answer: r.body.answer, plugin: "dice", text: "7", links: [] } });
    const [describe, run] = s.plugin.got;
    assert.equal(describe!.user, null);
    const { id, time, ...rest } = run!;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.notEqual(id, describe!.id);
    assert.ok(Math.abs(time - Date.now() / 1000) < 5);
    assert.deepEqual(rest, { v: 1, type: "run", user: { username: "mary", ssoVerified: false, sso: null }, thing: "dice", action: "roll", text: "two  words\n2" });
    // What the client says about who it is doesn't count
    await call(s.base, "POST", "/api/commands/run", { thing: "dice", action: null, text: "", user: { username: "boss", ssoVerified: true } }, s.token);
    assert.equal(s.plugin.got.at(-1)!.user.username, "mary");
    const seen = s.logs.join("\n");
    assert.match(seen, /plugin dice: \/dice roll by mary: ok/);
    assert.ok(!seen.includes("words") && !seen.includes(s.plugin.secret));
  } finally {
    await s.stop();
  }
});

test("unknown commands, bots and strangers", async () => {
  const s = await setup();
  try {
    assert.equal((await s.run("nope")).status, 404);
    const { token } = s.store.createBot("helper");
    assert.equal((await s.run("dice", "roll", "", token)).status, 403);
    assert.equal((await s.run("dice", "roll", "", "bad")).status, 401);
    assert.equal(s.plugin.got.filter((g) => g.type === "run").length, 0);
  } finally {
    await s.stop();
  }
});

test("a wrong secret: the plugin refuses, and the person is told without details", async () => {
  const s = await setup();
  try {
    await s.run("dice");
    s.plugin.secret = "dxp_other";
    const r = await s.run("dice");
    assert.equal(r.status, 502);
    assert.match(r.body.error, /doesn't accept requests from this server/);
    assert.ok(s.logs.some((l) => /refused the signature/.test(l)));
  } finally {
    await s.stop();
  }
});

test("a slow plugin: a time limit, no second try, and nobody else waits", async () => {
  const s = await setup({}, undefined, { runMs: 300 });
  try {
    await s.run("dice");
    s.plugin.got.length = 0;
    s.plugin.run = () => undefined; // never answers
    const slow = s.run("dice", "roll");
    const t0 = Date.now();
    const c = connect(s.base, s.token);
    await c.next("hello");
    c.send({ type: "send", conversationId: 1, body: "hi" });
    await c.next("msg");
    assert.ok(Date.now() - t0 < 280, "signing in and writing don't wait for a plugin");
    c.ws.close();
    const r = await slow;
    assert.equal(r.status, 504);
    assert.match(r.body.error, /took too long.*may still have done it/);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(s.plugin.got.length, 1);
    // An answer that starts and never ends counts too
    s.plugin.run = (_r, res) => void res.write('{"v":1,');
    assert.equal((await s.run("dice")).status, 504);
  } finally {
    await s.stop();
  }
});

test("broken answers: too long, not JSON, a redirect, an error page, a broken connection", async () => {
  const s = await setup();
  try {
    const bad: [(res: http.ServerResponse) => void, RegExp][] = [
      [(res) => void res.end(JSON.stringify({ v: 1, text: "x".repeat(70_000) })), /can't use/],
      [(res) => void res.end("<html>secret stack trace"), /can't use/],
      [(res) => void res.end(JSON.stringify({ v: 2, text: "x" })), /can't use/],
      [(res) => void res.writeHead(302, { location: s.plugin.url }).end(), /can't use/],
      [(res) => void res.writeHead(500).end("secret stack trace"), /can't use/],
      [(res) => void res.destroy(), /connection to dice broke/],
    ];
    for (const [answer, says] of bad) {
      s.plugin.run = (_r, res) => answer(res);
      const before = s.plugin.got.length;
      const r = await s.run("dice");
      assert.equal(r.status, 502);
      assert.match(r.body.error, says);
      assert.ok(!r.body.error.includes("secret"));
      assert.equal(s.plugin.got.filter((g) => g.type === "run").length - s.plugin.got.slice(0, before).filter((g) => g.type === "run").length, 1);
    }
    // Text that's only long is cut
    s.plugin.run = () => ({ v: 1, text: "y".repeat(5000) });
    const cut = (await s.run("dice")).body.text as string;
    assert.match(cut, /^y{4000}\n… \(cut/);
  } finally {
    await s.stop();
  }
});

test("an error meant for the person is shown; escape sequences and bad links aren't", async () => {
  const s = await setup();
  try {
    s.plugin.run = () => ({ v: 1, error: "No \x1b[31msuch\x1b[0m die" });
    assert.deepEqual(await s.run("dice"), { status: 422, body: { error: "No such die" } });
    s.plugin.run = () => ({
      v: 1,
      future: true,
      text: "a\x1b]8;;http://evil\x07b\x1b]8;;\x07\tc\r\nd\x9b2J\u202ee\x01",
      links: [{ label: "x\x1b[2J\ny", url: "https://ok.example/a(b)" }, { label: "no", url: "javascript:alert(1)" }, { label: "no", url: "file:///etc/passwd" }, "junk"],
    });
    const { answer: _id, ...shown } = (await s.run("dice")).body;
    assert.deepEqual(shown, { plugin: "dice", text: "ab  c\nde", links: [{ label: "x y", url: "https://ok.example/a%28b%29" }] });
  } finally {
    await s.stop();
  }
});

test("names: first come, first served; kept through failures; given up only by a valid answer", async () => {
  const s = await setup({}, undefined, { refreshMs: 100, backoffMs: 100 });
  const other = await fakePlugin();
  const names = (n: string) => s.store.listPlugins().find((p) => p.name === n)!.things;
  const soon = () => new Promise((r) => setTimeout(r, 150)); // asked again at most every 100 ms here
  try {
    await s.run("dice");
    other.things = [...THINGS, { name: "coins", about: "coins", actions: [] }];
    s.add("casino", other);
    // dice is down when casino comes up
    s.plugin.describe = (res) => void res.writeHead(500).end();
    await soon();
    assert.equal((await s.run("coins")).status, 200);
    assert.deepEqual([names("dice"), names("casino")], [["dice"], ["coins"]]);
    assert.ok(s.logs.some((l) => /plugin casino: \/dice belongs to dice/.test(l)));
    // A mistake in the answer: same
    s.plugin.describe = null;
    s.plugin.things = [{ name: "Dice", about: "oops" }];
    await soon();
    await s.run("nope");
    assert.deepEqual(names("dice"), ["dice"]);
    // It renamed its command
    s.plugin.things = [{ name: "cubes", about: "dice" }];
    await soon();
    assert.equal((await s.run("cubes")).status, 200);
    assert.deepEqual(names("dice"), ["cubes"]);
    // Nothing listens there anymore
    await s.plugin.stop();
    const r = await s.run("cubes");
    assert.equal(r.status, 502);
    assert.match(r.body.error, /dice isn't answering right now/);
  } finally {
    await other.stop();
    await s.stop().catch(() => {});
  }
});

test("commands: an empty list at once, then what changed over the WebSocket; kept while the plugin is down", async () => {
  const s = await setup({}, undefined, { refreshMs: 20, backoffMs: 20, staleMs: 20, describeMs: 400 });
  const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
  const get = async (q = "") => (await call(s.base, "GET", `/api/commands${q}`, undefined, s.token)).body.things.map((t: { name: string }) => t.name) as string[];
  const c = connect(s.base, s.token);
  try {
    await c.next("hello");
    const things = s.plugin.things as object[];
    s.plugin.describe = (res) => void setTimeout(() => res.end(JSON.stringify({ v: 1, things: s.plugin.things })), 150); // slow
    const t0 = Date.now();
    assert.deepEqual(await get(), []);
    assert.ok(Date.now() - t0 < 120, "it doesn't wait for a plugin");
    const pushed = await c.next("commands");
    assert.deepEqual(pushed.things, [{ ...THINGS[0], plugin: "dice" }]);
    s.plugin.describe = null;
    // A new command: no release, no restart
    s.plugin.things = [...things, { name: "cards", about: "cards", list: true }];
    await wait();
    assert.deepEqual(await get(), ["dice"]);
    assert.deepEqual((await c.next("commands")).things.map((t) => t.name), ["cards", "dice"]);
    // Nothing new: nothing sent
    await wait();
    await get();
    await wait();
    assert.ok(!c.drain().some((m) => m.type === "commands"));
    // Down, or talking nonsense: what it had stays
    for (const broken of [(res: http.ServerResponse) => void res.destroy(), (res: http.ServerResponse) => void res.end("{}")]) {
      s.plugin.describe = broken;
      await wait();
      assert.deepEqual(await get("?fresh=1"), ["cards", "dice"]);
    }
    assert.equal((await call(s.base, "GET", "/api/commands", undefined, s.store.createBot("helper").token)).status, 403);
    assert.equal((await s.run("dice", "help")).status, 422);
  } finally {
    c.ws.close();
    await s.stop();
  }
});

test("commands differ by person and by how the session began", async () => {
  const s = await setup();
  try {
    s.plugin.describe = (res) => {
      const { user } = s.plugin.got.at(-1)!;
      res.end(JSON.stringify({ v: 1, things: user && !user.ssoVerified ? [] : THINGS }));
    };
    s.store.setSso(s.mary.id, ISSUER, "sub-mary");
    const sso = s.store.createDevice(s.mary.id, "sso", { ssoVerified: true }).token;
    const c = connect(s.base, s.token);
    await c.next("hello");
    const names = async (token: string) => (await call(s.base, "GET", "/api/commands?fresh=1", undefined, token)).body.things.map((t: { name: string }) => t.name);
    assert.deepEqual(await names(sso), ["dice"]);
    assert.deepEqual(await names(s.token), []);
    assert.ok(!c.drain().some((m) => m.type === "commands"), "the other session isn't told");
    c.ws.close();
  } finally {
    await s.stop();
  }
});

test("the chat's own commands always win, and admins are told", async () => {
  const s = await setup();
  try {
    s.store.setAdmin(s.mary.id, true);
    const c = connect(s.base, s.token);
    await c.next("hello");
    s.plugin.things = [...THINGS, { name: "theme", about: "mine" }, { name: "channel", about: "mine" }];
    const { things } = (await call(s.base, "GET", "/api/commands?fresh=1", undefined, s.token)).body;
    assert.deepEqual(things.map((t: { name: string }) => t.name), ["dice"]);
    assert.match((await c.next("notice")).text, /plugin dice can't have \/theme \(it's the chat's own\), \/channel/);
    assert.equal((await s.run("theme")).status, 404);
    c.ws.close();
  } finally {
    await s.stop();
  }
});

test("/plugins: only admins; add, check, move, turn off, re-key and delete, and everyone's commands follow", async () => {
  const s = await setup({}, undefined, { refreshMs: 0, backoffMs: 0 });
  const other = await fakePlugin();
  other.things = [{ name: "coins", about: "coins" }, ...THINGS];
  const boss = s.store.createUser("boss", { admin: true }).user;
  const token = s.store.createDevice(boss.id, "pc").token;
  const api = (method: string, p = "", body?: unknown, as = token) => call(s.base, method, `/api/admin/plugins${p}`, body, as);
  const c = connect(s.base, s.token);
  try {
    await c.next("hello");
    for (const [m, p] of [["GET", ""], ["POST", ""], ["POST", "/dice/secret"], ["DELETE", "/dice"]] as const) assert.equal((await api(m, p, m === "POST" ? {} : undefined, s.token)).status, 403);
    assert.equal((await api("GET", "", undefined, s.store.createBot("helper").token)).status, 403);
    assert.equal((await api("POST", "", { name: "dice", url: other.url })).status, 409);
    assert.equal((await api("POST", "", { name: "Bad name", url: other.url })).status, 400);
    assert.equal((await api("POST", "", { name: "casino", url: "casino:80" })).status, 400);
    const added = (await api("POST", "", { name: "casino", url: other.url })).body;
    assert.match(added.secret, /^dxp_/);

    // It doesn't have the secret yet
    await api("POST", "/dice/check");
    const before = (await api("GET")).body.plugins;
    assert.deepEqual(before.map((p: any) => [p.name, p.commands, p.ms !== undefined]), [["casino", [], false], ["dice", ["dice"], true]]);
    assert.match(before[0].problem, /refused the signature/);
    assert.ok(!JSON.stringify(before).includes("dxp_"), "the secret is never shown again");
    other.secret = added.secret;
    c.drain();
    const { plugin } = (await api("POST", "/casino/check")).body;
    assert.deepEqual([plugin.commands, plugin.conflicts], [["coins"], [{ name: "dice", owner: "dice" }]]);
    const wait = async (...names: string[]) => {
      for (;;) if (JSON.stringify((await c.next("commands")).things.map((t) => t.name)) === JSON.stringify(names)) return;
    };
    await wait("coins", "dice"); // without asking for it

    await api("POST", "/dice/off");
    await wait("coins");
    assert.equal((await s.run("dice")).status, 404);
    const off = (await api("GET")).body.plugins;
    assert.deepEqual([off[1].enabled, off[1].commands, off[0].conflicts.length], [false, ["dice"], 1], "it keeps its names");
    await api("POST", "/dice/on");
    assert.equal((await s.run("dice")).status, 200);

    const fresh = (await api("POST", "/dice/secret")).body.secret;
    assert.notEqual(fresh, s.plugin.secret);
    assert.equal((await s.run("dice")).status, 502);
    s.plugin.secret = fresh;
    assert.equal((await s.run("dice")).status, 200);

    assert.equal((await api("POST", "/dice/address", { url: "http://127.0.0.1:1/" })).body.plugin.problem, "can't reach it (ECONNREFUSED)");
    assert.equal((await api("DELETE", "/dice")).status, 200);
    assert.equal((await api("DELETE", "/dice")).status, 404);
    assert.deepEqual((await api("POST", "/casino/check")).body.plugin.commands, ["coins", "dice"]); // free now
    assert.ok(!s.logs.join("\n").includes("dxp_"));
  } finally {
    c.ws.close();
    await other.stop();
    await s.stop();
  }
});

test("/plugins connect and secret: it's asked until it answers, and the admin is told; or why it never did", async () => {
  const s = await setup({}, undefined, { refreshMs: 0, backoffMs: 0, watchEveryMs: 20, watchMs: 1_000 });
  const boss = s.store.createUser("boss", { admin: true }).user;
  const token = s.store.createDevice(boss.id, "pc").token;
  const api = (method: string, p = "", body?: unknown) => call(s.base, method, `/api/admin/plugins${p}`, body, token);
  const other = await fakePlugin();
  other.things = [{ name: "coins", about: "coins" }, { name: "cards", about: "cards" }];
  const [admin, mary] = [connect(s.base, token), connect(s.base, s.token)];
  try {
    await Promise.all([admin.next("hello"), mary.next("hello")]);
    const added = (await api("POST", "", { name: "casino", url: other.url })).body;
    assert.equal(added.watching, true);
    for (let i = 0; i < 100 && other.signatures.length < 2; i++) await new Promise((r) => setTimeout(r, 10)); // it's refused until it has its secret
    assert.ok(other.signatures.length >= 2 && !other.signatures.includes(true));
    assert.equal((await api("POST", "/casino/rename", { name: "Games" })).body.name, "games"); // meanwhile
    other.secret = added.secret;
    assert.equal((await admin.next("notice")).text, "games is connected: /cards, /coins");
    while ((await mary.next("commands")).things.map((t) => t.name).join() !== "cards,coins,dice"); // without asking for it
    await new Promise((r) => setTimeout(r, 80)); // what else it was asked because it's new
    const asked = other.got.filter((g) => !g.user).length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(other.got.filter((g) => !g.user).length, asked, "it stops asking");

    // A new secret it never gets
    const again = (await api("POST", "/games/secret")).body;
    assert.equal(again.watching, true);
    assert.equal((await admin.next("notice")).text, "games didn't answer: it refused the signature (HTTP 401): check its secret and its clock. When that's fixed: /plugins refresh games");
    // Gone altogether
    await api("POST", "/games/secret");
    await other.stop();
    assert.match((await admin.next("notice")).text, /^games didn't answer: can't reach it \(ECONNREFUSED\)/);
    // Refreshed by hand, turned off or deleted: nothing more is said
    const s2 = (await api("POST", "/dice/secret")).body.secret;
    s.plugin.secret = s2;
    s.plugin.things = [...THINGS, { name: "cubes", about: "c" }];
    const r = (await api("POST", "/dice/check")).body;
    assert.deepEqual([r.plugin.commands, r.added, r.removed], [["cubes", "dice"], ["cubes"], []]);
    s.plugin.things = THINGS;
    assert.deepEqual((await api("POST", "/dice/check")).body.removed, ["cubes"]);
    await api("POST", "/games/secret");
    await api("DELETE", "/games");
    await api("POST", "/dice/off");
    assert.equal((await api("POST", "/dice/secret")).body.watching, false);
    await new Promise((r) => setTimeout(r, 1_200));
    assert.deepEqual(admin.drain().filter((m) => m.type === "notice"), []);
    assert.ok(!mary.drain().some((m) => m.type === "notice"), "only who connected it");
    assert.ok(!s.logs.join("\n").includes("dxp_"));
  } finally {
    admin.ws.close();
    mary.ws.close();
    await other.stop().catch(() => {});
    await s.stop();
  }
});

test("/plugins rename: its commands, secret and posted answers stay", async () => {
  const s = await setup({}, undefined, { refreshMs: 0, backoffMs: 0 });
  const token = s.store.createDevice(s.store.createUser("boss", { admin: true }).user.id, "pc").token;
  const rename = (from: string, name: unknown, as = token) => call(s.base, "POST", `/api/admin/plugins/${from}/rename`, { name }, as);
  try {
    await s.run("dice");
    s.store.addPlugin("casino", "http://x/", newKeyId());
    assert.equal((await rename("dice", "games", s.token)).status, 403);
    assert.equal((await rename("dice", "casino")).status, 409);
    assert.equal((await rename("dice", "no good")).status, 400);
    assert.equal((await rename("nope", "games")).status, 404);
    assert.deepEqual((await rename("dice", "games")).body, { name: "games" });
    const r = await s.run("dice", "roll", "1");
    assert.deepEqual([r.status, r.body.plugin], [200, "games"]);
    assert.equal((await rename("dice", "x2")).status, 404);
    assert.equal((await call(s.base, "GET", "/api/commands?fresh=1", undefined, s.token)).body.things[0].plugin, "games");
  } finally {
    await s.stop();
  }
});

test("links other than http(s): only what an admin allowed this plugin, and never some", async () => {
  const s = await setup();
  try {
    const general = s.store.getChannelByName("general")!;
    const admin = s.store.createDevice(s.store.createUser("root", { admin: true }).user.id, "pc").token;
    const allow = (schemes: unknown, as = admin, name = "dice") => call(s.base, "POST", `/api/admin/plugins/${name}/links`, { schemes }, as);
    const urls = [
      "https://ok.example/", "RustDesk://123456789?password=a b", "vnc://pc-1", "sip:tom@host/@mary", "java\nscript:alert(1)", " JAVASCRIPT:alert(1)", "data:text/html,x", "file:///c:/x.exe",
      "vbscript:x", "c:/windows", "search-ms:query=x", "view-source:https://x.example", "blob:https://x.example/1", "ssh://a:secret@host", "rustdesk://x/\u202e\"><b>\u001b]8;;x\u0007'",
    ];
    s.plugin.run = () => ({ v: 1, text: "connect", links: urls.map((url) => ({ label: "", url })) });
    const run = async () => (await s.run("dice", "roll", "2d6")).body;
    const shown = (b: { links: { url: string }[] }) => b.links.map((l) => l.url);

    const before = await run();
    assert.deepEqual(shown(before), ["https://ok.example/"]);
    assert.deepEqual(before.leftOut, ["rustdesk", "vnc", "sip"], "but nothing about those that are never allowed");

    assert.equal((await allow(["rustdesk"], s.token)).status, 403, "only admins");
    for (const bad of ["javascript", "JavaScript:", "data", "file://", "vbscript", "blob", "about", "view-source", "shell", "search-ms", "ms-msdt", "smb", "chrome", "chrome-extension", "microsoft-edge"]) assert.equal((await allow(["rustdesk", bad])).status, 403, bad);
    for (const bad of ["https", "c", "rust desk", "rustdesk://1", "", "é"]) assert.equal((await allow([bad])).status, 400, bad);
    assert.equal((await allow("rustdesk")).status, 400);
    assert.equal((await allow(["rustdesk"], admin, "nope")).status, 404);
    assert.deepEqual(shown(await run()), ["https://ok.example/"], "nothing changed so far");

    assert.deepEqual((await allow(["RustDesk://", "sip", "rustdesk"])).body.plugin.links, ["rustdesk", "sip"]);
    const now = await run();
    assert.deepEqual(shown(now), ["https://ok.example/", "rustdesk://123456789?password=a%20b", "sip:tom@host/@mary", "rustdesk://x/%E2%80%AE%22%3E%3Cb%3E%1B]8;;x%07%27"]);
    assert.deepEqual(now.leftOut, ["vnc"]);
    assert.ok(shown(now).every((u) => /^[\x21-\x7e]+$/.test(u)));

    // Posted: marked in the message, in full in its text, and an @name in it mentions nobody
    const post = async (answer: string) => (await call(s.base, "POST", "/api/commands/post", { answer, conversationId: general }, s.token)).body.message;
    const m = await post(now.answer);
    assert.deepEqual(m.links, ["rustdesk://123456789?password=a%20b", "sip:tom%40host/%40mary", "rustdesk://x/%E2%80%AE%22%3E%3Cb%3E%1B]8;;x%07%27"]);
    for (const l of m.links) assert.ok(m.body.split("\n").includes(l), l);
    assert.ok(!mentions(m.body, "mary"));

    // Taken back: gone from answers, from what's posted from now on, and not a link anymore where it was
    const kept = await run();
    assert.deepEqual((await allow(["sip"])).body.plugin.links, ["sip"]);
    assert.deepEqual(shown(await run()), ["https://ok.example/", "sip:tom@host/@mary"]);
    assert.ok(!(await post(kept.answer)).body.includes("rustdesk://"));
    assert.deepEqual(s.store.getMessage(m.id)!.links, ["sip:tom%40host/%40mary"]);
    await call(s.base, "DELETE", "/api/admin/plugins/dice", undefined, admin);
    assert.equal(s.store.getMessage(m.id)!.links, undefined);
  } finally {
    await s.stop();
  }
});

test("/post: the server's copy, once, only by the session that got it, in a conversation they're in", async () => {
  const s = await setup();
  const c = connect(s.base, s.token);
  try {
    await c.next("hello");
    const general = s.store.getChannelByName("general")!;
    const post = (answer: unknown, conversationId: unknown = general, as = s.token) => call(s.base, "POST", "/api/commands/post", { answer, conversationId, text: "changed", body: "changed" }, as);
    s.plugin.run = () => ({ v: 1, text: "4 + 3 = 7", links: [{ label: "Rules", url: "https://example.com/dice" }] });
    const { answer } = (await s.run("dice", "roll", "2d6")).body;
    // Private until then
    assert.equal(s.store.history(general).messages.length, 0);
    assert.deepEqual(s.store.search(s.mary.id, "Rules"), []);
    const phone = s.store.createDevice(s.mary.id, "phone").token;
    assert.equal((await post(answer, general, phone)).status, 410, "another device of the same person");
    assert.equal((await post(answer, s.store.createChannel("it", s.store.createUser("tom").user.id))).status, 404);
    assert.equal((await post("nope")).status, 410);
    const { message } = (await post(answer)).body;
    assert.deepEqual([message.username, message.kind, message.plugin, message.body], ["mary", "text", "dice", "/dice roll 2d6 (dice plugin)\n4 + 3 = 7\nRules: https://example.com/dice"]);
    assert.equal((await c.next("msg")).message.plugin, "dice");
    assert.equal((await post(answer)).status, 410, "once");
    assert.equal(s.store.search(s.mary.id, "Rules").length, 1);
    // Nobody changes it, admins can delete it
    c.send({ type: "edit", messageId: message.id, body: "100" });
    assert.match((await c.next("error")).message, /can't be edited/);
    s.store.setAdmin(s.mary.id, true);
    c.send({ type: "delete", messageId: message.id });
    const gone = (await c.next("msg")).message;
    assert.deepEqual([gone.kind, gone.plugin], ["system", undefined]);
  } finally {
    c.ws.close();
    await s.stop();
  }
});

test("/post: an answer marked private is refused, with the reason; it isn't kept", async () => {
  const s = await setup();
  try {
    const general = s.store.getChannelByName("general")!;
    const post = (answer: unknown, as = s.token) => call(s.base, "POST", "/api/commands/post", { answer, conversationId: general }, as);
    s.plugin.run = () => ({ v: 1, text: "Mary Smith, 555-0100", private: true });
    const r = (await s.run("dice", "roll", "1")).body;
    assert.deepEqual([r.text, r.private], ["Mary Smith, 555-0100", true]);
    for (let i = 0; i < 2; i++) assert.deepEqual(await post(r.answer), { status: 403, body: { error: "dice marked this answer as private, so it can't be posted" } });
    assert.equal((await post(r.answer, s.store.createDevice(s.mary.id, "phone").token)).status, 410);
    assert.equal(s.store.history(general).messages.length, 0);
    s.plugin.run = () => ({ v: 1, text: "7", private: false });
    const open = (await s.run("dice")).body;
    assert.ok(!("private" in open));
    assert.equal((await post(open.answer)).status, 200);
    s.plugin.run = () => ({ v: 1, text: "secret", private: "yes" }); // not sure what it means: nobody sees it
    assert.equal((await s.run("dice")).status, 502);
  } finally {
    await s.stop();
  }
});

test("someone without the command in their list: one or several, and the default action, so the plugin can say why not", async () => {
  const s = await setup({}, undefined, { refreshMs: 20, backoffMs: 20, staleMs: 20 });
  const last = () => { const { thing, action, text } = s.plugin.got.filter((g) => g.type === "run").at(-1)!; return [thing, action, text]; };
  try {
    // Down since the chat server started: that's what it says, not that "1995" is wrong
    s.store.setPluginThings(s.record.id, ["devices"]);
    s.plugin.describe = (res) => void res.writeHead(500).end();
    assert.match((await s.run("device", "1995")).body.error, /dice isn't answering right now/);
    s.plugin.describe = null;
    const things = [{ name: "devices", about: "d", default: "find", actions: [{ name: "find", example: "1995", hint: "f" }, { name: "info", example: "1995", hint: "i" }] }];
    s.plugin.describe = (res) => void res.end(JSON.stringify({ v: 1, things: s.plugin.got.at(-1)!.user ? [] : things }));
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual((await call(s.base, "GET", "/api/commands?fresh=1", undefined, s.token)).body.things, []);
    s.plugin.run = () => ({ v: 1, error: "Sign in to the chat with SSO to use this." });
    assert.deepEqual(await s.run("device", "1995", "Pro x"), { status: 422, body: { error: "Sign in to the chat with SSO to use this." } });
    assert.deepEqual(last(), ["devices", "find", "1995 Pro x"]);
    await s.run("devices", "Info", "7");
    assert.deepEqual(last(), ["devices", "info", "7"]);
    await s.run("devices");
    assert.deepEqual(last(), ["devices", null, ""]);
    // With the command in their list, the client has already worked it out
    s.plugin.describe = (res) => void res.end(JSON.stringify({ v: 1, things }));
    await new Promise((r) => setTimeout(r, 40));
    let listed: { default?: string }[] = [];
    for (let i = 0; i < 50 && !listed.length; i++) {
      listed = (await call(s.base, "GET", "/api/commands", undefined, s.token)).body.things;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(listed[0]?.default, "find");
    assert.equal((await s.run("devices", "1995")).body.error, "/devices can't “1995”");
  } finally {
    await s.stop();
  }
});

test("/post: an @name in the answer mentions nobody, in 1.14 clients too, and no bot reads it", async () => {
  const s = await setup();
  const c = connect(s.base, s.token);
  try {
    await c.next("hello");
    const tom = s.store.createUser("tom").user;
    const bot = s.store.createBot("helper");
    const it = s.store.createChannel("it", s.mary.id);
    for (const u of [tom, bot.user]) s.store.addMember(it, u.id);
    s.store.takeBotChanges();
    const thread = s.store.createThread(it, "t", s.mary.id, []);
    const b = connect(s.base, bot.token);
    await b.next("hello");
    s.plugin.run = () => ({ v: 1, text: "@helper @Tom, a@tom.example, https://x.example/@tom", links: [{ label: "@helper", url: "https://x.example/@helper" }] });
    for (const id of [it, thread]) {
      const { answer } = (await s.run("dice", "roll", "@tom")).body;
      const { message } = (await call(s.base, "POST", "/api/commands/post", { answer, conversationId: id }, s.token)).body;
      for (const n of ["tom", "helper", "mary"]) assert.ok(!mentions(message.body, n) && !old.mentions(message.body, n), n);
      assert.ok(message.body.includes("a@tom.example") && message.body.includes("https://x.example/%40tom"));
      assert.equal(s.store.botSees(message.id, bot.user.id), false);
    }
    assert.deepEqual(s.store.listThreads(it, s.mary.id)[0]!.members, ["mary"], "nobody was brought into the thread");
    // A body that does mention it, with the mark of a plugin: the rule itself
    const m = s.store.addMessage(it, s.mary.id, "@helper hi", "text", "dice");
    assert.equal(s.store.botSees(m.id, bot.user.id), false);
    c.send({ type: "send", conversationId: it, body: "@helper really" });
    assert.equal((await b.next("msg")).message.body, "@helper really", "the first message it gets");
    b.ws.close();
  } finally {
    c.ws.close();
    await s.stop();
  }
});

test("/post: fits a message: the command is cut, then links are left out, then the text gives way", () => {
  const link = (n: number) => ({ label: "L", url: `https://x.example/${"a".repeat(n)}` });
  const all = postedBody({ plugin: "dice", text: "@mary " + "x".repeat(3994), links: [link(700), link(700), link(700)] }, `/dice roll ${"y".repeat(4000)}`, ["mary"]);
  assert.ok(all.length <= MAX_BODY && all.length > MAX_BODY - 10, String(all.length));
  const lines = all.split("\n");
  assert.equal(lines[0]!.length, 200 + " (dice plugin)".length);
  assert.equal(lines[2], "… (cut: too long for a message)");
  assert.deepEqual([lines.length, lines.at(-1)], [6, "(1 link left out: too long)"]);
  assert.ok(!mentions(all, "mary"));
  // A cut can make a name whole: "@mary.smith" is nobody, "@mary" is
  for (let n = 3900; n < 4000; n++) assert.ok(!mentions(postedBody({ plugin: "dice", text: "x".repeat(n) + " @mary.smith and more text", links: [] }, "/dice", ["mary"]), "mary"));
  assert.equal(postedBody({ plugin: "dice", text: "7", links: [] }, "/dice roll\n 2d6", []), "/dice roll 2d6 (dice plugin)\n7");
});

test("an older client (1.14): everything still arrives, and what it doesn't know is ignored", async () => {
  const s = await setup();
  const ws = new WebSocket(s.base.replace("http", "ws") + "/ws", { headers: { authorization: `Bearer ${s.token}` } });
  const raw: string[] = [];
  ws.on("message", (d) => raw.push(d.toString()));
  const until = async (type: string) => {
    for (let i = 0; i < 200 && !raw.some((r) => JSON.parse(r).type === type); i++) await new Promise((r) => setTimeout(r, 10));
    const r = raw.find((x) => JSON.parse(x).type === type);
    assert.ok(r, type);
    return r;
  };
  try {
    assert.equal(old.parseServerMessage(await until("hello"))!.type, "hello");
    await call(s.base, "GET", "/api/commands?fresh=1", undefined, s.token);
    assert.equal(old.parseServerMessage(await until("commands")), null); // its connection drops what it can't parse
    const { answer } = (await s.run("dice", "roll", "2d6")).body;
    await call(s.base, "POST", "/api/commands/post", { answer, conversationId: 1 }, s.token);
    const m = old.parseServerMessage(await until("msg"));
    assert.ok(m?.type === "msg" && m.message.body === "/dice roll 2d6 (dice plugin)\n7" && !("plugin" in m.message));
    raw.length = 0;
    ws.send(JSON.stringify(old.parseClientMessage('{"type":"send","conversationId":1,"body":"hi"}')));
    assert.ok(old.parseServerMessage(await until("msg")));
  } finally {
    ws.close();
    await s.stop();
  }
});

test("who is asking: issuer and subject from the token; ssoVerified only for sessions that began with SSO", async () => {
  const idp = fakeIdp();
  idp.state.approved = true;
  const s = await setup({ oidc }, idp.fetchImpl);
  const asked = async (token: string) => {
    assert.equal((await s.run("dice", null, "", token)).status, 200);
    return s.plugin.got.at(-1)!.user;
  };
  const ssoSignIn = async () => {
    const st = await call(s.base, "POST", "/api/sso/start", { deviceName: "pc" });
    return (await call(s.base, "POST", "/api/sso/poll", { handle: st.body.handle })).body.token as string;
  };
  const sso = { issuer: ISSUER, subject: "sub-mary" };
  const key = (n: number) => `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, n)]).toString("base64")}`;
  const keyVerified = (fingerprint: string) => s.store.findSshKey(fingerprint)!.ssoVerified;
  try {
    // Linked before the issuer was stored: not known until the next SSO sign-in
    s.store.db.prepare("UPDATE users SET sso_subject = 'sub-mary' WHERE id = ?").run(s.mary.id);
    assert.deepEqual(await asked(s.token), { username: "mary", ssoVerified: false, sso: null });
    const good = await ssoSignIn();
    assert.deepEqual(await asked(good), { username: "mary", ssoVerified: true, sso });
    assert.deepEqual(await asked(s.token), { username: "mary", ssoVerified: false, sso }, "the older session stays unverified");
    assert.ok(keyVerified((await call(s.base, "POST", "/api/keys", { key: key(1) }, good)).body.key.fingerprint));

    // An admin resets the account, signs in to it with a password and adds a key
    const invite = s.store.resetUser(s.mary.id);
    const admin = (await call(s.base, "POST", "/api/login", { username: "mary", secret: invite, newPassword: "password1", deviceName: "x" })).body.token as string;
    assert.deepEqual(await asked(admin), { username: "mary", ssoVerified: false, sso });
    assert.ok(!keyVerified((await call(s.base, "POST", "/api/keys", { key: key(2) }, admin)).body.key.fingerprint));

    // Another identity on the account: what was verified before no longer is
    const again = await ssoSignIn();
    assert.equal((await asked(again)).ssoVerified, true);
    s.store.setSso(s.mary.id, "https://new.example", "sub-mary");
    assert.deepEqual(await asked(again), { username: "mary", ssoVerified: false, sso: { issuer: "https://new.example", subject: "sub-mary" } });
  } finally {
    await s.stop();
  }
});

test("the example in PLUGINS.md is right, and secrets need the key", async () => {
  const doc = fs.readFileSync(path.join(repoRoot(), "PLUGINS.md"), "utf8");
  const [, secret, body, signature] = /secret {5}(\S+)\r?\nbody {7}(.+?)\r?\nsignature {2}(\S+)/.exec(doc)!;
  assert.equal(sign(secret!, body!), signature);
  assert.ok(doc.includes(`(${Buffer.byteLength(body!)} bytes`));
  assert.deepEqual(Object.keys(JSON.parse(body!).user), ["username", "ssoVerified", "sso"]);

  const s = await start();
  try {
    const id = newKeyId();
    const first = secretOf(s.key, id);
    assert.match(first, /^dxp_[0-9a-f]{64}$/);
    assert.equal(secretOf(s.key, id), first);
    assert.notEqual(secretOf(s.key, newKeyId()), first);
    assert.notEqual(secretOf(Buffer.alloc(32), id), first);
  } finally {
    await s.stop();
  }
});

test("the code in PLUGINS.md works as it is: the plugin, and the script that tries it", async () => {
  const s = await start();
  const blocks = fs.readFileSync(path.join(repoRoot(), "PLUGINS.md"), "utf8").split(/^```\r?\n/m).filter((_, i) => i % 2);
  const [plugin, tryIt] = ["createServer", "process.argv"].map((x) => blocks.find((b) => b.includes(x))!);
  fs.writeFileSync(path.join(s.dataDir, "plugin.mjs"), plugin!.replace('console.log("plugin ready")', "console.log(server.address().port)").replace("http.createServer(", "const server = http.createServer("));
  fs.writeFileSync(path.join(s.dataDir, "try.mjs"), tryIt!);
  const node = (file: string, secret: string, ...args: string[]) => spawn(process.execPath, [path.join(s.dataDir, file), ...args], { env: { ...process.env, PORT: "0", DEVX_PLUGIN_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"] });
  const record = s.store.addPlugin("dice", "http://127.0.0.1:1/", newKeyId());
  const secret = secretOf(s.key, record.keyId);
  const child = node("plugin.mjs", secret);
  try {
    const port = await new Promise<string>((r) => child.stdout.once("data", (d: Buffer) => r(String(d).trim())));
    const url = `http://127.0.0.1:${port}/`;
    const out = (key: string, ...args: string[]) =>
      new Promise<string>((r) => {
        let all = "";
        const c = node("try.mjs", key, url, ...args);
        c.stdout.on("data", (d: Buffer) => (all += d));
        c.on("close", () => r(all.trim()));
      });
    const [described, rolled, wrong] = await Promise.all([out(secret), out(secret, "dice", "roll", "2d6"), out("dxp_wrong")]);
    assert.match(described!, /^200 .*"name":"dice"/);
    assert.match(rolled!, /^200 \{"v":1,"text":"\d \+ \d = \d+"\}$/);
    assert.match(wrong!, /^401 /);
    // And with the chat
    s.store.updatePlugin(record.id, { url });
    const token = s.store.createDevice(s.store.createUser("mary").user.id, "pc").token;
    const { things } = (await call(s.base, "GET", "/api/commands?fresh=1", undefined, token)).body;
    assert.deepEqual(things.map((t: { name: string }) => t.name), ["dice"]);
    assert.match((await call(s.base, "POST", "/api/commands/run", { thing: "dice", action: "roll", text: "1d1" }, token)).body.text, /^1 = 1$/);
  } finally {
    const gone = new Promise((r) => child.on("close", r));
    child.kill();
    await gone;
    await s.stop();
  }
});

test("what plugins say is checked", () => {
  const d = (things: unknown) => () => parseDescribe({ v: 1, things });
  assert.deepEqual(parseDescribe({ v: 1, extra: 1, things: [{ name: "dice", about: "a\x1b[1mb", new: true }] }), [{ name: "dice", about: "ab", list: false, actions: [] }]);
  for (const bad of [null, [{ name: "x", about: "" }], [{ name: "di-ce", about: "" }], [{ name: "dice" }], [THINGS[0], THINGS[0]], [{ name: "dice", about: "", actions: [{ name: "help", hint: "" }] }], [{ name: "dice", about: "", list: "yes" }], [{ ...THINGS[0], default: "fly" }], [{ ...THINGS[0], default: null }], [{ name: "dice", about: "", default: "roll" }], [{ name: "dice", about: "", default: "stats", actions: [{ name: "stats", hint: "" }] }], Array.from({ length: 21 }, (_, i) => ({ name: `d${i}x`, about: "" }))])
    assert.throws(d(bad), { kind: "invalid" });
  for (const bad of [null, [], { text: "x" }, { v: 1 }, { v: 1, text: " \x1b[0m" }, { v: 1, text: "x", links: {} }, { v: 1, error: 5 }]) assert.throws(() => parseAnswer(bad), { kind: "invalid" });
  assert.equal(parseDescribe({ v: 1, things: [{ ...THINGS[0], default: "roll" }] })[0]!.default, "roll");
  assert.equal(cleanText("a\x1b"), "a");
  assert.equal((parseAnswer({ v: 1, text: "x\n".repeat(500) + "x" }) as { text: string }).text.split("\n").length, 101);
  for (const bad of ["dice:8080", "ftp://x", "http://a:b@x"]) assert.throws(() => pluginUrl(bad));
});

test("the example plugin: rolls dice, says who asked, and refuses forged and repeated requests", async () => {
  const s = await start();
  const r = s.store.addPlugin("dice", "http://127.0.0.1:1/", newKeyId());
  const secret = secretOf(s.key, r.keyId);
  const child = spawn(process.execPath, [path.join(repoRoot(), "packages", "client", "examples", "dice-plugin.mjs")], { env: { ...process.env, PORT: "0", DEVX_PLUGIN_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"] });
  const lines: string[] = [];
  try {
    const url = await new Promise<string>((resolve, reject) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        lines.push(l);
        const m = /port (\d+)/.exec(l);
        if (m) resolve(`http://127.0.0.1:${m[1]}/`);
      });
      child.on("exit", () => reject(new Error("the example stopped")));
    });
    s.store.db.prepare("UPDATE plugins SET url = ?").run(url);
    const mary = s.store.createUser("mary").user;
    s.store.setSso(mary.id, ISSUER, "sub-mary");
    const token = s.store.createDevice(mary.id, "pc", { ssoVerified: true }).token;
    const run = (action: string | null, text: string) => call(s.base, "POST", "/api/commands/run", { thing: "dice", action, text }, token);
    assert.match((await run("roll", "2d6")).body.text, /^\d \+ \d = \d+$/);
    assert.match((await run("roll", "d7x")).body.error, /I don't know the die “d7x”/);
    assert.equal((await run(null, "")).body.links.length, 1);
    console.log(`what the example plugin printed:\n  ${lines.join("\n  ")}`);
    assert.ok(lines.includes(`run from mary, ssoVerified: true, issuer: "${ISSUER}", subject: "sub-mary"`));

    const send = (body: string, signature: string) => fetch(url, { method: "POST", body, headers: { "devx-signature": signature } }).then((x) => x.status);
    const request = (time: number) => JSON.stringify({ v: 1, type: "describe", id: "once", time, user: null });
    const now = Math.floor(Date.now() / 1000);
    assert.equal(await send(request(now), sign("dxp_wrong", request(now))), 401);
    assert.equal(await send(request(now - 400), sign(secret, request(now - 400))), 401);
    assert.equal(await send(request(now), sign(secret, request(now))), 200);
    assert.equal(await send(request(now), sign(secret, request(now))), 401);
  } finally {
    child.removeAllListeners("exit");
    child.kill();
    await s.stop();
  }
});
