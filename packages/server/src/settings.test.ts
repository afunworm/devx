import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CLIENT, fakeIdp, ISSUER } from "./fakeidp.js";
import { call, start } from "./testkit.js";

test("/settings: admins only, at once, checked, and secrets stay secret", async () => {
  const idp = fakeIdp();
  const asked: string[] = [];
  const logs: string[] = [];
  const s = await start({}, (async (u: string, init: RequestInit) => (asked.push(String(u)), idp.fetchImpl(u, init))) as typeof fetch, { log: (m) => void logs.push(m) });
  const token = (name: string, admin = false) => s.store.createDevice(s.store.createUser(name, { admin }).user.id, "pc").token;
  const admin = token("bryan", true);
  const set = (name: string, value: unknown, by = admin) => call(s.base, "POST", "/api/admin/settings", { name, value }, by);
  const list = async () => new Map(((await call(s.base, "GET", "/api/admin/settings", undefined, admin)).body.settings as { name: string; value: string | null; set: boolean }[]).map((x) => [x.name, x]));
  const info = async () => (await call(s.base, "GET", "/api/info")).body;
  try {
    const mary = token("mary");
    assert.equal((await call(s.base, "GET", "/api/admin/settings", undefined, mary)).status, 403);
    assert.equal((await set("login", "sso", mary)).status, 403);
    const bot = s.store.createBot("helper").token;
    assert.equal((await set("login", "sso", bot)).status, 403);

    assert.deepEqual((await list()).get("upload-limit"), { name: "upload-limit", set: false, value: "1 MB" });
    assert.equal((await set("upload-limit", "2 MB")).body.setting.value, "2 MB");
    assert.equal((await info()).maxUploadBytes, 2 * 1024 * 1024);
    const big = (n: number) => fetch(`${s.base}/api/upload?conversation=${s.store.getChannelByName("general")}&name=a.bin`, { method: "POST", headers: { authorization: `Bearer ${admin}` }, body: Buffer.alloc(n) }).then((r) => r.status);
    assert.equal(await big(1.5 * 1024 * 1024), 200);
    assert.equal((await set("upload-limit", null)).body.setting.set, false);
    assert.equal(await big(1.5 * 1024 * 1024), 413);

    for (const [n, v] of [["upload-limit", "0"], ["upload-limit", "1.5"], ["keep-files", "-1"], ["login", "magic"], ["public-url", "javascript:alert(1)"], ["public-url", "https://a:b@c"], ["sso-new-accounts", "maybe"], ["giphy-key", "a\nb"], ["giphy-key", " "], ["nope", "x"], ["env-imported", "x"], ["login", 1]] as const)
      assert.equal((await set(n, v)).status, 400, `${n} ${v}`);
    assert.equal((await set("keep-files", "90 days")).body.setting.value, "90 days");
    assert.equal((await set("keep-files", "forever")).body.setting.value, "forever");

    // SSO, step by step
    assert.match((await set("sso-issuer", ISSUER + "/")).body.notes.join(), /off until/);
    assert.equal((await info()).sso, false);
    assert.match((await set("sso-client-id", CLIENT)).body.notes.join(), /SSO is on, and the provider answers/);
    assert.equal((await info()).sso, true);
    const secret = await set("sso-client-secret", "hunter2-secret");
    assert.deepEqual(secret.body.setting, { name: "sso-client-secret", secret: true, set: true, value: null });
    assert.ok(Buffer.isBuffer(s.store.getSetting("sso-client-secret")));
    await set("login", "sso");
    assert.equal((await info()).login, "sso");
    await set("sso-new-accounts", "yes");
    idp.state.approved = true;
    idp.state.claims = { sub: "sub-new", preferred_username: "newbie" };
    const st = await call(s.base, "POST", "/api/sso/start", { deviceName: "x" });
    await set("upload-limit", "5"); // doesn't disturb who is signing in
    assert.equal((await call(s.base, "POST", "/api/sso/poll", { handle: st.body.handle })).body.user.username, "newbie");

    // Another provider doesn't get the secret
    const moved = await set("sso-issuer", "https://evil.example.com");
    assert.match(moved.body.notes.join(), /forgotten[\s\S]*doesn't work yet/);
    assert.equal((await list()).get("sso-client-secret")!.set, false);

    await set("giphy-key", "hunter2-giphy");
    const all = JSON.stringify([...(await list()).values(), logs]);
    assert.doesNotMatch(all, /hunter2/);
    assert.match(logs.join("\n"), /admin: bryan set giphy-key/);
  } finally {
    await s.stop();
  }
});

