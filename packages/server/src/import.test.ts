import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SignInFlow, type SignedIn } from "devx/embed";
import { type App, createApp } from "./app.js";
import { hashPassword } from "./auth.js";
import { dbPath } from "./config.js";
import { applyImport, Import, ImportError } from "./import.js";
import { checkKey, devchatSecret, encrypt, isKept, keepSecret, keyFor, keyFrom, newKeyId, secretOf } from "./key.js";
import { Store } from "./store.js";
import { call, start } from "./testkit.js";

const OURS = keyFrom("the key of the new server, 32 characters or more");

/** A new server whose restart is a real one: closed, and opened again from its data folder, on the same port. */
async function fresh() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "devx-import-"));
  const logs: string[] = [];
  let store: Store;
  let app: App;
  let port = 0;
  let restarted = 0;
  const run = async () => {
    applyImport(dataDir);
    store = new Store(dbPath({ dataDir }));
    assert.ok(checkKey(store, OURS));
    const cfg = { dataDir, key: OURS, maxUploadBytes: 1024 * 1024, fileRetentionDays: 0, sshPort: 0, allowExport: true, oidc: null, defaultLogin: "password" as const, giphyApiKey: null, pluginRunner: null, publicUrl: null, clientTarball: "", webDir: "", version: "test" };
    app = createApp(store, cfg, { log: (m) => void logs.push(m), restart: () => void (restarted++, stop().then(run)) });
    do await new Promise<void>((r) => app.server.listen(port, "127.0.0.1", r));
    while (!port && (app.server.address() as AddressInfo).port <= 10080 && (await new Promise((r) => app.server.close(r)), true));
    port = (app.server.address() as AddressInfo).port;
  };
  const stop = async () => {
    await app.close();
    store.close();
  };
  await run();
  return {
    dataDir,
    base: `http://127.0.0.1:${port}`,
    code: /setup code: (\S+)/.exec(logs.join("\n"))![1]!,
    store: () => store,
    app: () => app,
    restarted: () => restarted,
    stop: async () => (await stop(), fs.rmSync(dataDir, { recursive: true, force: true })),
  };
}

test("a new server takes over another one: in the sign-in screen, with two addresses and two codes", async () => {
  const old = await start();
  const s = await fresh();
  try {
    const bryan = old.store.createUser("bryan", { admin: true }).user;
    old.store.setPassword(bryan.id, await hashPassword("correct horse"));
    const token = old.store.createDevice(bryan.id, "pc").token;
    const general = old.store.getChannelByName("general")!;
    old.store.addMessage(general, bryan.id, "an old message");
    const content = Buffer.alloc(300_000, "x");
    const files: string[] = [];
    for (const name of ["a.txt", "Über uns, 100%.pdf", "c.png"]) {
      const r = await fetch(`${old.base}/upload?conversation=${general}&name=${encodeURIComponent(name)}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: content });
      files.push(((await r.json()) as any).message.file.url);
    }
    old.app.settings.set("giphy-key", "my-giphy-key");
    const plugin = old.store.addPlugin("dice", "http://127.0.0.1:1/", newKeyId());
    const { code } = (await call(old.base, "POST", "/api/export", {}, token)).body;

    const f = new SignInFlow({ suggested: s.base, deviceName: "pc", waitMs: 20 });
    const steps = new Set<string>();
    f.on("change", () => steps.add(f.lines(80, 24).join("\n")));
    await f.submit("");
    await f.submit(s.code);
    await f.submit(s.base);
    assert.match(f.error, /this new one/);
    await f.submit(old.base);
    assert.equal(f.step, "export");
    await f.submit("AAAA-AAAA-AAAA-AAAA-AAAA");
    assert.match(f.error, /not the code from \/export/);
    await f.submit(code);
    assert.deepEqual([f.step, f.error, s.restarted()], ["username", "", 1]);
    assert.match(f.lines(80, 24).join("\n"), /1 people, 1 conversations, 4 messages, 3 files/);
    assert.ok([...steps].some((x) => /Copying files: 3 of 3/.test(x)));

    const signedIn = new Promise<SignedIn>((r) => f.on("done", r));
    await f.submit("bryan");
    await f.submit("correct horse");
    assert.equal((await signedIn).user.isAdmin, true);

    assert.equal((await call(s.base, "GET", "/api/me", undefined, token)).status, 200, "tokens still work, so bots and connectors only need the new address");
    assert.equal(s.app().settings.list().find((x) => x.name === "giphy-key")!.set, true);
    assert.equal(s.store().getSetting("public-url"), s.base);
    assert.equal(secretOf(OURS, s.store().getPlugin("dice")!.keyId), secretOf(old.key, plugin.keyId), "the plugin keeps its secret");
    for (const url of files) assert.equal((await (await fetch(s.base + url)).arrayBuffer()).byteLength, content.length);
    assert.equal(s.app().readOnly(), false);
    assert.deepEqual(fs.readdirSync(s.dataDir).filter((x) => x === "import"), []);
    assert.match((await call(old.base, "POST", "/api/admin/users", { username: "tom" }, token)).body.error, /has moved to/);
    assert.equal((await call(s.base, "POST", "/api/import", {})).status, 409, "only a new server does this");
  } finally {
    await s.stop();
    await old.stop();
  }
});

test("import: nothing is taken over that isn't complete, and only with the setup code", async () => {
  const old = await start();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "devx-import-"));
  const s = await fresh();
  try {
    assert.equal((await call(s.base, "POST", "/api/import", {})).status, 401);
    const token = old.store.createDevice(old.store.createUser("bryan", { admin: true }).user.id, "pc").token;
    const { code } = (await call(old.base, "POST", "/api/export", {}, token)).body;
    const info = (await (await fetch(old.base + "/api/export", { headers: { "x-export-code": code } })).json()) as any;
    const importing = new Import(dir, OURS);
    const why = (status: number) => (err: unknown) => err instanceof ImportError && err.status === status;
    assert.throws(() => importing.finish(null), why(409));
    const file = { id: "A".repeat(22), name: "a.txt", size: 3 };
    for (const bad of [{ ...info, format: 2 }, { ...info, files: [{ ...file, id: "../x" }] }, { ...info, files: [{ ...file, name: "../../x" }] }, { ...info, files: [{ ...file, name: ".." }] }]) assert.throws(() => importing.begin(bad), why(400));
    assert.throws(() => importing.begin({ ...info, schema: 999 }), why(409));
    assert.deepEqual(importing.begin({ ...info, files: [file] }), { files: [file.id] });
    assert.throws(() => importing.finish(null), /still missing, like a\.txt/);
    importing.begin(info);
    assert.throws(() => importing.finish(null), /database is still missing/);
    assert.equal(applyImport(dir), false);
  } finally {
    await s.stop();
    await old.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ENCRYPTION_KEY: needed, long enough, noticed when it's another one", () => {
  assert.throws(() => keyFrom(undefined), /isn't set/);
  assert.throws(() => keyFrom("short"), /too short/);
  const other = keyFrom("x".repeat(32));
  const store = new Store(":memory:");
  assert.deepEqual([checkKey(store, OURS), checkKey(store, OURS), checkKey(store, other), checkKey(store, other, true), checkKey(store, OURS)], [true, true, false, true, false]);
  store.close();
});

test("a plugin's secret from devchat stays the same, and is encrypted", () => {
  const old = Buffer.alloc(32, 7);
  const secret = devchatSecret(old, "abc");
  assert.equal(secret, "dcp_" + createHmac("sha256", old).update("abc").digest("hex"));
  const kept = keepSecret(OURS, secret);
  assert.deepEqual([isKept(kept), isKept(newKeyId()), secretOf(OURS, kept), kept.includes(secret)], [true, false, secret, false]);
  assert.notDeepEqual(keyFor(old, "settings"), keyFor(old, "settings", "devchat"));
  assert.ok(encrypt(old, "a", "b"));
});
