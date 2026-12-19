import path from "node:path";
import fs from "node:fs";
// SSH-native mode: a real SSH client logs in with a key and chats through the TUI.
import { test } from "node:test";
import assert from "node:assert/strict";
import ssh2 from "ssh2";
import { call, connect, start } from "./testkit.js";
import { fakeIdp, ISSUER, oidc } from "./fakeidp.js";
import { fakePlugin } from "./fakeplugin.js";
import { newKeyId, secretOf } from "./key.js";
import { parsePublicKey } from "./sshkeys.js";
import { startSsh } from "./ssh.js";

const strip = (s: string) => s.replace(/\x1b\[[0-9;?<>=]*[A-Za-z~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");

test("ssh: key login opens the chat; typing a message posts it", async () => {
  const s = await start();
  const keys = ssh2.utils.generateKeyPairSync("ed25519", { comment: "bryan@test" });
  const bryan = s.store.createUser("bryan").user;
  const mary = s.store.createUser("mary").user;
  s.store.addSshKey(bryan.id, { ...parsePublicKey(keys.public), name: "test" });
  const maryTok = s.store.createDevice(mary.id, "test").token;
  const ssh = await startSsh({ store: s.store, port: 0, host: "127.0.0.1", key: s.key, serverUrl: s.base, linkBase: "http://chat.internal:8080", log: () => {} });
  try {
    const m = connect(s.base, maryTok);
    await m.next("hello");

    const client = new ssh2.Client();
    let screen = "";
    const ended = new Promise<void>((resolve, reject) => {
      client
        .on("ready", () => {
          client.shell({ term: "xterm-256color", cols: 100, rows: 30 }, (err, stream) => {
            if (err) return reject(err);
            stream.on("data", (d: Buffer) => (screen += d.toString()));
            stream.on("close", () => (client.end(), resolve()));
            const until = async (re: RegExp, ms = 8000) => {
              const t0 = Date.now();
              while (!re.test(strip(screen))) {
                if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${re}; screen:\n${strip(screen).slice(-2000)}`);
                await new Promise((r) => setTimeout(r, 50));
              }
            };
            (async () => {
              await until(/Conversations/);
              await until(/bryan@chat\.internal:8080/);
              for (const ch of "hello from ssh") stream.write(ch);
              stream.write("\r");
              const got = await m.next("msg", 5000);
              assert.equal(got.message.body, "hello from ssh");
              assert.equal(got.message.username, "bryan");
              // A message from mary shows up on the SSH screen
              m.send({ type: "send", conversationId: got.message.conversationId, body: "welcome, ssh user" });
              await until(/welcome, ssh user/);
              stream.write("\x03"); // Ctrl+C quits
              await until(/bye/);
            })().catch(reject);
          });
        })
        .on("error", reject)
        .connect({ host: "127.0.0.1", port: ssh.port, username: "anything", privateKey: keys.private });
    });
    await ended.finally(() => client.end());
    // The session's token is gone again
    assert.equal(s.store.listDevices(bryan.id).length, 0);
    assert.equal((s.store.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE user_id = ?").get(bryan.id) as { n: number }).n, 0);
    m.ws.close();
  } finally {
    ssh.close();
    await s.stop();
  }
});

/** Connects and opens a shell; `until` waits for text on the screen. */
async function shell(port: number, config: Partial<ssh2.ConnectConfig>) {
  const client = new ssh2.Client();
  let screen = "";
  const stream = await new Promise<ssh2.ClientChannel>((resolve, reject) => {
    client
      .on("ready", () => client.shell({ term: "xterm-256color", cols: 90, rows: 30 }, (err, st) => (err ? reject(err) : resolve(st))))
      .on("error", reject)
      .on("close", () => reject(new Error("closed")))
      .connect({ host: "127.0.0.1", port, username: "tom", tryKeyboard: true, ...config });
  });
  stream.on("data", (d: Buffer) => (screen += d.toString()));
  const closed = new Promise<void>((r) => stream.on("close", () => r()));
  const until = async (re: RegExp, ms = 8000) => {
    const t0 = Date.now();
    while (!re.test(strip(screen))) {
      if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${re}; screen:\n${strip(screen).slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 30));
    }
    screen = "";
  };
  return { client, stream, until, closed, quit: async () => (stream.write("\x03"), await closed, client.end()) };
}

async function sshServer(fetchImpl?: typeof fetch, over: Parameters<typeof start>[0] = {}) {
  const s = await start(over, fetchImpl);
  const added: string[] = [];
  const ssh = await startSsh({ store: s.store, port: 0, host: "127.0.0.1", key: s.key, serverUrl: s.base, linkBase: "http://devx.internal", log: () => {}, headersFor: s.app.headersFor, keyAdded: (id, k) => (added.push(k.fingerprint), s.app.keyAdded(id, k)) });
  return { ...s, ssh, added, stop: async () => (ssh.close(), await s.stop()) };
}

test("ssh first sign-in: an unknown key signs in with an invite code, is linked on request, then goes straight in", async () => {
  const s = await sshServer();
  const key = ssh2.utils.generateKeyPairSync("ed25519");
  const { user, invite } = s.store.createUser("tom");
  const devices = () => (s.store.db.prepare("SELECT COUNT(*) AS n FROM devices").get() as { n: number }).n;
  try {
    const a = await shell(s.ssh.port, { privateKey: key.private });
    await a.until(/isn't linked[\s\S]*Code: /);
    a.stream.write("\r"); // none
    await a.until(/Username \[tom\]: /);
    a.stream.write("\r"); // the name given to ssh
    await a.until(/invite code: /);
    a.stream.write("wrong\r");
    await a.until(/Username/);
    a.stream.write(`\r${invite}\r`);
    await a.until(/New password/);
    a.stream.write("hunter22!\rhunter22!\r");
    await a.until(/Signed in as tom[\s\S]*yes, link it/);
    a.stream.write("\r"); // just this once
    await a.until(/Conversations/);
    await a.quit();
    assert.equal(s.store.listSshKeys(user.id).length, 0);
    assert.equal(devices(), 0);

    const pc = connect(s.base, s.store.createDevice(user.id, "pc").token);
    await pc.next("hello");
    const b = await shell(s.ssh.port, { privateKey: key.private });
    await b.until(/Code: /);
    b.stream.write("\r\rhunter22!\r");
    await b.until(/yes, link it/);
    b.stream.write("y");
    await b.until(/Conversations/);
    assert.match((await pc.next("notice")).text, /SSH key added/); // they hear about it elsewhere
    assert.equal(s.added.length, 1);
    assert.equal(s.store.findSshKey(s.added[0]!)!.ssoVerified, false); // added after signing in with a password
    await b.quit();
    pc.ws.close();

    const c = await shell(s.ssh.port, { privateKey: key.private });
    await c.until(/Conversations/); // no questions
    await c.quit();
  } finally {
    await s.stop();
  }
});

test("ssh first sign-in: nobody gets in or links a key without proof", async () => {
  const s = await sshServer();
  const mine = ssh2.utils.generateKeyPairSync("ed25519");
  const victim = ssh2.utils.generateKeyPairSync("ed25519");
  const { user } = s.store.createUser("tom");
  const { user: mary } = s.store.createUser("mary");
  try {
    // Claims the victim's public key but can only sign with its own: no key is offered for linking.
    const forged = ssh2.utils.parseKey(mine.private) as ssh2.ParsedKey;
    const real = (ssh2.utils.parseKey(victim.public) as ssh2.ParsedKey).getPublicSSH();
    forged.getPublicSSH = () => real;
    const a = await shell(s.ssh.port, { privateKey: forged as unknown as string });
    await a.until(/Sign in\. \(With an SSH key/);
    await a.quit();
    // The same against a key that is on an account: not let in as them.
    s.store.addSshKey(mary.id, { ...parsePublicKey(victim.public), name: "pc" });
    const b = await shell(s.ssh.port, { privateKey: forged as unknown as string });
    await b.until(/Sign in\. \(With an SSH key/);
    await b.quit();
    // Three wrong passwords, or just leaving: out, and nothing was created.
    const c = await shell(s.ssh.port, { privateKey: mine.private });
    await c.until(/Code: /);
    c.stream.write("\r");
    for (let i = 0; i < 3; i++) {
      await c.until(/Username/);
      c.stream.write("\rnope nope\r");
    }
    await c.closed;
    c.client.end();
    assert.equal(s.store.listSshKeys(user.id).length, 0);
    assert.equal((s.store.db.prepare("SELECT COUNT(*) AS n FROM devices").get() as { n: number }).n, 0);
    // No key at all: that's fine too, and it says how to make one.
    const d = await shell(s.ssh.port, {});
    await d.until(/ssh-keygen -t ed25519[\s\S]*Code: /);
    d.stream.write("\r");
    await d.until(/Username/);
    await d.quit();
  } finally {
    await s.stop();
  }
});

test("ssh first sign-in: SSO with a QR code; hanging up halfway leaves nothing behind", async () => {
  const idp = fakeIdp();
  const s = await sshServer(idp.fetchImpl, { oidc });
  const key = ssh2.utils.generateKeyPairSync("ed25519");
  const { user } = s.store.createUser("mary");
  const plugin = await fakePlugin();
  plugin.secret = secretOf(s.key, s.store.addPlugin("dice", plugin.url, newKeyId()).keyId);
  plugin.run = () => ({ v: 1, text: "\x1b[2J4 + 3 = 7" });
  try {
    const gone = await shell(s.ssh.port, { privateKey: key.private });
    await gone.until(/Enter for SSO with a QR code[\s\S]*Code: /);
    gone.stream.write("\r");
    await gone.until(/Waiting for you to approve/);
    gone.client.destroy();
    const a = await shell(s.ssh.port, { privateKey: key.private });
    await a.until(/Code: /);
    a.stream.write("\r");
    await a.until(/█[\s\S]*WXYZ-1234[\s\S]*Waiting for you to approve/);
    idp.state.approved = true;
    await a.until(/Signed in as mary[\s\S]*yes, link it/);
    a.stream.write("y");
    await a.until(/Conversations/);
    assert.equal(s.store.listSshKeys(user.id).length, 1);
    // A plugin's command, in this session and in the next one, which only used the key
    const roll = async (sh: typeof a) => {
      await new Promise((r) => setTimeout(r, 300)); // drawn is not yet listening, on a busy computer
      for (const ch of "/dice roll 2d6") sh.stream.write(ch);
      sh.stream.write("\r");
      await sh.until(/From dice, only you see this[\s\S]*4 \+ 3 = 7/);
      const { text, user: who } = plugin.got.at(-1)!;
      assert.deepEqual([text, who], ["2d6", { username: "mary", ssoVerified: true, sso: { issuer: ISSUER, subject: "sub-mary" } }]);
    };
    await roll(a);
    await a.quit();
    const b = await shell(s.ssh.port, { privateKey: key.private });
    await b.until(/Conversations/);
    await roll(b);
    await b.quit();
    assert.equal((s.store.db.prepare("SELECT COUNT(*) AS n FROM devices").get() as { n: number }).n, 0);
  } finally {
    await plugin.stop();
    await s.stop();
  }
});

test("login limits count the SSH user's address, and nobody else can claim one", async () => {
  const s = await start();
  s.store.createUser("boss"); // without anyone, it would be a new server
  const login = (headers: Record<string, string>, username: string) =>
    fetch(s.base + "/api/login", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ username, secret: "bad", deviceName: "x" }) }).then((r) => r.status);
  try {
    for (let i = 0; i < 20; i++) await login(s.app.headersFor("10.0.0.1"), `u${i}`);
    assert.equal(await login(s.app.headersFor("10.0.0.1"), "new"), 429);
    assert.equal(await login(s.app.headersFor("10.0.0.2"), "new"), 401);
    for (let i = 0; i < 20; i++) await login({ "x-devx-ip": `10.1.0.${i}`, "x-devx-secret": "guess" }, `v${i}`);
    assert.equal(await login({ "x-devx-ip": "10.1.1.1", "x-devx-secret": "guess" }, "new"), 429);
  } finally {
    await s.stop();
  }
});

test("/ssh: a code signs in once, over SSH only, without linking anything", async () => {
  const idp = fakeIdp();
  const s = await sshServer(idp.fetchImpl, { oidc, sshPort: 1122, publicUrl: "http://devx.internal" });
  const key = ssh2.utils.generateKeyPairSync("ed25519");
  const { user } = s.store.createUser("mary");
  const device = s.store.createDevice(user.id, "phone", { ssoVerified: true });
  const make = (token = device.token) => call(s.base, "POST", "/api/ssh-code", {}, token);
  const devices = () => (s.store.db.prepare("SELECT COUNT(*) AS n FROM devices").get() as { n: number }).n;
  const use = (code: string, headers: Record<string, string> = s.app.headersFor("10.9.9.9")) => fetch(s.base + "/api/ssh-code/use", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ code }) }).then((r) => r.status);
  try {
    const phone = connect(s.base, device.token);
    await phone.next("hello");
    const { body } = await make();
    assert.match(body.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(body.command, "ssh -p 1122 devx.internal");
    assert.equal(body.fingerprint, parsePublicKey(String(s.store.getSetting("ssh-host-pub"))).fingerprint);
    assert.equal(await use(body.code, {}), 403, "not over the web");

    const a = await shell(s.ssh.port, { privateKey: key.private });
    await a.until(/send \/ssh in the chat[\s\S]*Code: /);
    a.stream.write("nope\r");
    await a.until(/8 letters and digits[\s\S]*Code: /);
    a.stream.write("AAAA-AAAA\r");
    await a.until(/wrong, used or too old[\s\S]*Code: /);
    a.stream.write(body.code.toLowerCase().replace("-", "") + "\r");
    await a.until(/Conversations/); // straight in: no question about the key
    assert.match((await phone.next("notice")).text, /used to sign in over SSH, from 127\.0\.0\.1/);
    assert.equal(s.store.listSshKeys(user.id).length, 0);
    const session = s.store.db.prepare("SELECT sso_verified AS v FROM devices WHERE ephemeral = 1").all();
    assert.deepEqual(session, [{ v: 1 }], "as trusted as the device that asked");
    for (const ch of "/ssh") a.stream.write(ch);
    a.stream.write("\r");
    await a.until(/You're in an SSH session/);
    await a.quit();
    assert.equal(devices(), 1, "only the phone");
    assert.equal(await use(body.code), 401, "once");

    const [first, second] = [(await make()).body.code, (await make()).body.code];
    assert.equal(await use(first), 401, "a new one replaces it");
    s.store.deleteDevice(device.deviceId);
    assert.equal(await use(second), 401, "gone with the device that asked");
    assert.equal((await make(s.store.createBot("helper").token)).status, 403);

    const late = s.store.createDevice(user.id, "pc").token;
    const { code } = (await make(late)).body;
    const now = Date.now;
    Date.now = () => now() + 10 * 60_000 + 1;
    try {
      assert.equal(await use(code), 401, "too old");
    } finally {
      Date.now = now;
    }
    const good = (await make(late)).body.code;
    for (let i = 0; i < 20; i++) await use("AAAA-AAA" + (i % 8), s.app.headersFor("10.8.8.8"));
    assert.equal(await use(good, s.app.headersFor("10.8.8.8")), 429);
    phone.ws.close();
  } finally {
    await s.stop();
  }
});

test("/ssh where SSH is off", async () => {
  const s = await start();
  const { user } = s.store.createUser("mary");
  try {
    assert.equal((await call(s.base, "POST", "/api/ssh-code", {}, s.store.createDevice(user.id, "pc").token)).status, 409);
  } finally {
    await s.stop();
  }
});
