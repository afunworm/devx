import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createApp } from "./app.js";
import { sha256 } from "./auth.js";
import { loadConfig } from "./config.js";
import { call, connect, start } from "./testkit.js";

test("/export: read-only, also after a restart, and everything comes out with the code, only", async () => {
  const s = await start();
  const { base, store, dataDir } = s;
  const bryan = store.createUser("bryan", { admin: true }).user;
  const mary = store.createUser("mary").user;
  const a = store.createDevice(bryan.id, "pc").token;
  const b = store.createDevice(mary.id, "pc").token;
  const withCode = (p: string, code: string, init: RequestInit = {}) => fetch(base + p, { ...init, headers: { "x-export-code": code, "content-type": "application/json" } });
  try {
    const general = store.getChannelByName("general")!;
    store.addMessage(general, mary.id, "hello");
    const up = await fetch(`${base}/upload?conversation=${general}&name=a.txt`, { method: "POST", headers: { authorization: `Bearer ${a}` }, body: "content" });
    assert.equal(up.status, 200);
    await call(base, "POST", "/api/admin/settings", { name: "giphy-key", value: "secret-key" }, a);

    assert.equal((await call(base, "POST", "/api/export", {}, b)).status, 403);
    assert.equal((await call(base, "POST", "/api/export", {})).status, 401);
    assert.equal((await withCode("/api/export", "AAAA-AAAA-AAAA-AAAA-AAAA")).status, 401);
    assert.deepEqual((await call(base, "GET", "/api/export", undefined, a)).body, { moving: false, to: null });

    const c = connect(base, b);
    await c.next("hello");
    const first = (await call(base, "POST", "/api/export", {}, a)).body.code as string;
    assert.match((await c.next("notice")).text, /bryan is moving this server/);
    c.send({ type: "send", conversationId: general, body: "too late" });
    assert.match((await c.next("error")).message, /read-only/);
    assert.equal((await fetch(`${base}/upload?conversation=${general}&name=b.txt`, { method: "POST", headers: { authorization: `Bearer ${a}` }, body: "x" })).status, 409);
    assert.equal((await call(base, "POST", "/api/admin/users", { username: "tom" }, a)).status, 409);
    assert.equal((await call(base, "GET", `/api/conversations/${general}/messages`, undefined, b)).status, 200, "reading works");

    const { code } = (await call(base, "POST", "/api/export", {}, a)).body;
    assert.equal((await withCode("/api/export", first)).status, 401, "a new code ends the old one");
    const res = await withCode("/api/export", code.toLowerCase());
    const info = (await res.json()) as any;
    assert.deepEqual([info.format, info.people, info.files.length, info.files[0].name, info.files[0].size, info.missing], [1, 2, 1, "a.txt", 7, 0]);
    assert.equal(info.key, s.key.toString("hex"));
    const db = Buffer.from(await (await withCode("/api/export/db", code)).arrayBuffer());
    assert.deepEqual([db.length, sha256(db)], [info.dbSize, info.dbSha256]);
    const copy = new Database(db);
    assert.equal(copy.prepare("SELECT COUNT(*) FROM messages").pluck().get(), info.messages);
    assert.equal(copy.prepare("SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH 'hello'").pluck().get(), 1);
    copy.close();
    assert.equal(await (await withCode(`/api/export/files/${info.files[0].id}`, code)).text(), "content");
    assert.equal((await withCode(`/api/export/files/${"A".repeat(22)}`, code)).status, 404);

    // A restart: still read-only
    const again = createApp(store, { dataDir, key: s.key, maxUploadBytes: 1, fileRetentionDays: 0, sshPort: 0, allowExport: true, oidc: null, defaultLogin: "password", giphyApiKey: null, pluginRunner: null, publicUrl: null, clientTarball: "", webDir: "", version: "test" }, { log: () => {} });
    assert.equal(again.readOnly(), true);

    assert.equal((await withCode("/api/export/done", code, { method: "POST", body: JSON.stringify({ to: "http://x.internal" }) })).status, 200);
    assert.equal((await withCode("/api/export", code)).status, 401, "used");
    assert.equal(fs.existsSync(path.join(dataDir, "export.sqlite")), false);
    c.send({ type: "send", conversationId: general, body: "still?" });
    assert.match((await c.next("error")).message, /moved to http:\/\/x\.internal/);

    assert.deepEqual((await call(base, "DELETE", "/api/export", undefined, a)).body, { moving: false, to: null });
    c.send({ type: "send", conversationId: general, body: "back" });
    assert.equal((await c.next("msg")).message.body, "back");
    c.ws.close();
  } finally {
    await s.stop();
  }
});

test("ALLOW_EXPORT=no: admins are told to hide /export, nothing gets out, and one that had started can still be stopped", async () => {
  const s = await start({ allowExport: false });
  const a = s.store.createDevice(s.store.createUser("bryan", { admin: true }).user.id, "pc").token;
  const b = s.store.createDevice(s.store.createUser("mary").user.id, "pc").token;
  try {
    assert.equal((await connect(s.base, a).next("hello")).export, false);
    assert.equal((await connect(s.base, b).next("hello")).export, undefined);
    const no = await call(s.base, "POST", "/api/export", {}, a);
    assert.equal(no.status, 403);
    assert.match(no.body.error, /turned off/);
    assert.equal((await fetch(s.base + "/api/export/db", { headers: { "x-export-code": "AAAA-AAAA-AAAA-AAAA-AAAA" } })).status, 403);
    assert.deepEqual((await call(s.base, "GET", "/api/export", undefined, a)).body, { moving: false, to: null });
    assert.equal((await call(s.base, "DELETE", "/api/export", undefined, a)).status, 200);
  } finally {
    await s.stop();
  }
  const env = { ENCRYPTION_KEY: "for the tests only, 32 characters or more" };
  assert.deepEqual(["", "yes", "no", "Off", "false"].map((v) => loadConfig({ ...env, ALLOW_EXPORT: v }).allowExport), [true, true, false, false, false]);
  assert.throws(() => loadConfig({ ...env, ALLOW_EXPORT: "nope" }), /Invalid ALLOW_EXPORT/);
});
