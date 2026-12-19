import assert from "node:assert/strict";
import { test } from "node:test";
import { SignInFlow, type SignedIn } from "devx/embed";
import { recover } from "./cli.js";
import { call, start } from "./testkit.js";

const fresh = async () => {
  const logs: string[] = [];
  const s = await start({}, undefined, { log: (m) => void logs.push(m) });
  const code = /setup code: (\S+)/.exec(logs.join("\n"))?.[1] ?? "";
  return { ...s, logs, code };
};

test("a new server: the code from its log makes the first account, an admin, once", async () => {
  const { store, base, stop, code, logs } = await fresh();
  const account = { username: "Bryan", password: "correct horse", deviceName: "pc" };
  try {
    assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal((await call(base, "GET", "/api/info")).body.setup, true);
    const early = await call(base, "POST", "/api/login", { username: "bryan", secret: "x", deviceName: "pc" });
    assert.deepEqual([early.status, /setup code/.test(early.body.error)], [409, true], "older clients are told what to do");
    assert.equal((await call(base, "POST", "/api/setup", { code: "AAAA-AAAA-AAAA", account })).status, 401);
    assert.equal(store.hasPeople(), false);
    assert.deepEqual((await call(base, "POST", "/api/setup", { code: code.toLowerCase().replaceAll("-", " ") })).body, { status: "set-password" });
    assert.equal((await call(base, "POST", "/api/setup", { code, account: { ...account, username: "a b" } })).status, 400);

    // Two at once: only one gets it
    const both = await Promise.all(["bryan", "mallory"].map((username) => call(base, "POST", "/api/setup", { code, account: { ...account, username } })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const made = both.find((r) => r.status === 200)!.body;
    assert.equal(made.user.isAdmin, true);
    assert.equal((await call(base, "GET", "/api/admin/users", undefined, made.token)).body.users.length, 1);
    assert.equal((await call(base, "GET", "/api/info")).body.setup, undefined);
    assert.equal((await call(base, "POST", "/api/setup", { code, account })).status, 409);
    assert.equal((await call(base, "POST", "/api/login", { username: made.user.username, secret: account.password, deviceName: "pc" })).status, 200);
    assert.equal(logs.join("\n").split(code).length, 2, "the code is logged once");
  } finally {
    await stop();
  }
});

test("a new server: guessing the code is limited", async () => {
  const { base, stop, code } = await fresh();
  try {
    for (let i = 0; i < 20; i++) assert.equal((await call(base, "POST", "/api/setup", { code: "AAAA-AAAA-AAA" + (i % 10) })).status, 401);
    assert.equal((await call(base, "POST", "/api/setup", { code })).status, 429);
  } finally {
    await stop();
  }
});

test("a server with accounts has no setup", async () => {
  const s = await start();
  s.store.createUser("mary");
  try {
    assert.equal((await call(s.base, "GET", "/api/info")).body.setup, undefined);
    assert.equal((await call(s.base, "POST", "/api/setup", { code: "AAAA-AAAA-AAAA" })).status, 409);
  } finally {
    await s.stop();
  }
});

test("setting up a new server in the client", async () => {
  const { store, base, stop, code } = await fresh();
  try {
    const f = new SignInFlow({ suggested: base, deviceName: "pc" });
    const signedIn = new Promise<SignedIn>((r) => f.on("done", r));
    await f.submit("");
    assert.equal(f.step, "code");
    assert.match(f.lines(80, 24).join("\n"), /is new: nobody has an account[\s\S]*docker logs/);
    await f.submit("wrong");
    assert.deepEqual([f.step, /not the setup code/.test(f.error)], ["code", true]);
    await f.submit(code);
    assert.equal(f.step, "how");
    await f.submit(""); // nothing to import
    assert.equal(f.step, "username");
    await f.submit("no spaces allowed");
    assert.deepEqual([f.step, /2 to 32/.test(f.error)], ["username", true]);
    await f.submit("Bryan");
    assert.equal(f.step, "new");
    await f.submit("correct horse");
    await f.submit("correct house");
    assert.equal(f.step, "new");
    await f.submit("correct horse");
    await f.submit("correct horse");
    assert.equal(f.step, "setting");
    const ask = async (name: string, answer: string) => (assert.equal(f.prompt.label, name), f.submit(answer));
    assert.match(f.prompt.hint, new RegExp(base)); // where we connected
    await ask("public-url", "");
    await ask("upload-limit", "lots");
    assert.match(f.error, /whole number of MB/);
    await ask("upload-limit", "100");
    await ask("keep-files", "");
    assert.equal(f.prompt.hidden, true);
    await ask("giphy-key", "");
    await ask("sso-issuer", ""); // so nothing more about SSO
    const r = await signedIn;
    assert.equal((await call(base, "GET", "/api/info")).body.maxUploadBytes, 100 * 1024 * 1024);
    assert.equal(store.getSetting("public-url"), base);
    assert.deepEqual([r.user.username, r.user.isAdmin, r.serverUrl], ["bryan", true, base]);
    assert.equal(store.getUserByName("bryan")!.isAdmin, true);
  } finally {
    await stop();
  }
});

test("devx-admin recover: the way back in", async () => {
  const { store, base, stop } = await start();
  try {
    assert.match(recover(store, "mary").text, /setup code/);
    const mary = store.createUser("mary").user;
    store.createBot("helper");
    const { token } = store.createDevice(mary.id, "old laptop");
    assert.match(recover(store, undefined).text, /Who\?[\s\S]*Accounts: mary$/);
    assert.equal(recover(store, "helper").ok, false);
    const { ok, text } = recover(store, "Mary");
    assert.equal(ok, true);
    const invite = /code: +(\S+)/.exec(text)![1];
    assert.equal((await call(base, "GET", "/api/me", undefined, token)).status, 401);
    const r = await call(base, "POST", "/api/login", { username: "mary", secret: invite, newPassword: "correct horse", deviceName: "pc" });
    assert.equal(r.body.user.isAdmin, true);
  } finally {
    await stop();
  }
});
