import assert from "node:assert/strict";
import { test } from "node:test";
import type { DetailRow } from "@devx/protocol";
import { describe } from "./email/describe.js";
import { bytes, span } from "./details.js";
import { call, start } from "./testkit.js";

const flat = (rows: DetailRow[]) => Object.fromEntries(rows.flatMap((r) => ("name" in r ? [[r.name.trim(), r.text ?? (r.at ? "a time" : "")]] : [])));

test("info: channels, groups, threads and people; nobody learns more than they may", async () => {
  const s = await start();
  const person = (name: string, admin = false) => {
    const id = s.store.createUser(name, { admin }).user.id;
    return { id, token: s.store.createDevice(id, `${name}'s laptop`).token };
  };
  const [bryan, mary, tom] = [person("bryan", true), person("mary"), person("tom")];
  const bot = s.store.createBot("helper");
  const at = async (kind: string, name: string | number, token: string) => {
    const r = await call(s.base, "GET", `/api/details/${kind}?name=${encodeURIComponent(name)}`, undefined, token);
    return r.status === 200 ? flat(r.body.rows) : r.status;
  };
  try {
    const it = s.store.createChannel("it", bryan.id, "servers");
    for (const id of [bryan.id, mary.id]) s.store.addMember(it, id);
    const secret = s.store.createGroup("layoffs", mary.id, [mary.id, tom.id]);
    s.store.addMember(it, bot.user.id);
    const thread = s.store.createThread(it, "fix NVR", mary.id, [mary.id]);
    const hidden = s.store.createThread(secret, "who", mary.id, [mary.id]);
    s.store.addMessage(it, mary.id, "one");
    s.store.addMessage(it, mary.id, "two");
    s.store.addMessage(it, bryan.id, "three");
    s.store.addMessage(secret, mary.id, "psst");
    s.store.createFile({ id: "a".repeat(22), userId: mary.id, name: "x.png", size: 2048, contentType: "image/png" });
    s.store.attachFile("a".repeat(22), it, mary.id, "x.png");

    const c = (await at("conversation", it, bryan.token)) as Record<string, string>;
    assert.deepEqual([c.topic, c.created, c.members, c.messages, c["most by"], c.files, c.threads, c["you wrote"]], ["servers", "by bryan", "2", "4", "mary 3, bryan 1", "1, 2 KB", "1 open, 0 archived, 0 messages in them", "1 message"]);
    assert.match(c.bots!, /^helper \(/);
    // A channel is public, so who isn't in it sees it too, and its threads
    assert.equal(((await at("conversation", it, tom.token)) as any).member, "no");
    assert.match(((await at("conversation", thread, tom.token)) as any).what, /a thread in #it/);
    assert.match(((await at("conversation", secret, tom.token)) as any).what, /private group/);
    for (const id of [secret, hidden, 999, "x"]) assert.equal(await at("conversation", id, bryan.token), 404, "an admin isn't told either");

    const seen = (await at("user", "mary", tom.token)) as Record<string, string>;
    assert.deepEqual([seen.what, seen.channels, seen.groups, seen.messages], ["a user", "#general, #it", "layoffs", "4"]);
    for (const k of ["devices", "last seen", "signs in with", "SSH keys"]) assert.equal(seen[k], undefined, k);
    const byAdmin = (await at("user", "mary", bryan.token)) as Record<string, string>;
    assert.deepEqual([byAdmin.groups, byAdmin["also in"], byAdmin.devices, byAdmin["mary's laptop"], byAdmin.messages], [undefined, "1 private group that you're not in", "1", undefined, "3"]);
    assert.doesNotMatch(JSON.stringify(byAdmin), /layoffs/);
    const self = (await at("user", "mary", mary.token)) as Record<string, string>;
    assert.ok(self["mary's laptop"]);
    const b = (await at("user", "helper", tom.token)) as Record<string, string>;
    assert.deepEqual([b.what, b["#it"]], ["a bot", "only messages with its @name"]);
    assert.equal(await at("user", "nobody", tom.token), 404);

    const server = (await at("server", "", tom.token)) as Record<string, string>;
    assert.deepEqual([server.version, server.people, server.admins, server.bots, server["biggest file"], server.disk, server.messages], ["test", "3", "bryan", "1", "1 MB", undefined, undefined]);
    const all = (await at("server", "", bryan.token)) as Record<string, string>;
    assert.ok(all.database && all.memory && all.system);
    assert.equal(all.messages, "5");
    for (const kind of ["plugin", "connector"]) assert.equal(await at(kind, "x", tom.token), 403);
    assert.equal(await at("plugin", "x", bryan.token), 404);
    assert.equal(await at("nothing", "x", bryan.token), 404);
    assert.equal(await at("server", "", bot.token), 403, "not for bots");
  } finally {
    await s.stop();
  }
});

test("info: a connector, its channel and its settings, without secrets", async () => {
  const s = await start();
  try {
    const id = s.store.createUser("bryan", { admin: true }).user.id;
    const admin = s.store.createDevice(id, "pc").token;
    const token = (await call(s.base, "POST", "/api/admin/connectors", { name: "mailer" }, admin)).body.token;
    await call(s.base, "PUT", "/api/connector", describe, token);
    const ch = s.store.createChannel("support", id);
    s.store.addMember(ch, id);
    await call(s.base, "PUT", `/api/admin/conversations/${ch}/connector`, { name: "mailer" }, admin);
    await call(s.base, "POST", `/api/admin/conversations/${ch}/connector`, { settings: { provider: "gmail", address: "support@acme.com", password: "hunter2" } }, admin);
    const rows = async (kind: string, name: string | number) => (await call(s.base, "GET", `/api/details/${kind}?name=${name}`, undefined, admin)).body.rows as DetailRow[];
    for (const r of [await rows("connector", "mailer"), await rows("conversation", ch)]) {
      const f = flat(r);
      assert.deepEqual([f.provider, f.password, f["came in"]], ["gmail", "set (hidden)", "0"]);
      assert.doesNotMatch(JSON.stringify(r), /hunter2/);
    }
    assert.ok((await rows("connector", "mailer")).some((r) => "heading" in r && r.heading === "IN #support"));
  } finally {
    await s.stop();
  }
});

test("sizes and times in words", () => {
  assert.deepEqual([0, 1023, 1536, 50 * 1024 ** 2, 150.4 * 1024 ** 2, 3 * 1024 ** 3].map(bytes), ["0 B", "1023 B", "1.5 KB", "50 MB", "150 MB", "3 GB"]);
  assert.deepEqual([5, 125, 4000].map((m) => span(m * 60_000)), ["5 min", "2 h 5 min", "2 days"]);
});
