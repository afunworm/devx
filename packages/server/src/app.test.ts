// End to end over real HTTP and WebSocket: accounts, chat, groups, channels, files, search, keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import ssh2 from "ssh2";
import type { LoginResponse } from "@devx/protocol";
import { call, connect, start } from "./testkit.js";

async function loginWithInvite(base: string, username: string, invite: string) {
  const first = await call(base, "POST", "/api/login", { username, secret: invite, deviceName: "test" });
  assert.equal(first.body.status, "set-password");
  const second = await call(base, "POST", "/api/login", { username, secret: invite, newPassword: "hunter22!", deviceName: "test" });
  assert.equal(second.body.status, "ok");
  return (second.body as Extract<LoginResponse, { status: "ok" }>).token;
}

/** Two (or three) signed-in, connected users. */
async function trio() {
  const s = await start();
  const tokens: Record<string, string> = {};
  for (const name of ["bryan", "mary", "tom"]) tokens[name] = await loginWithInvite(s.base, name, s.store.createUser(name, { admin: name === "bryan" }).invite);
  const a = connect(s.base, tokens.bryan!);
  const b = connect(s.base, tokens.mary!);
  const helloA = await a.next("hello");
  await b.next("hello");
  const general = helloA.conversations.find((c) => c.name === "general")!.id;
  return { ...s, tokens, a, b, general };
}

test("invite → password → chat → dm → logout", async () => {
  const { store, base, stop } = await start();
  try {
    const bryan = await loginWithInvite(base, "bryan", store.createUser("bryan", { admin: true }).invite);
    const maryInvite = store.createUser("mary").invite;
    const mary = await loginWithInvite(base, "Mary", maryInvite); // usernames are case-insensitive

    assert.equal((await call(base, "POST", "/api/login", { username: "mary", secret: maryInvite, deviceName: "x" })).status, 401);
    assert.equal((await call(base, "POST", "/api/login", { username: "mary", secret: "hunter22!", deviceName: "phone" })).body.status, "ok");

    const a = connect(base, bryan);
    const b = connect(base, mary);
    const helloA = await a.next("hello");
    await b.next("hello");
    assert.equal(helloA.user.username, "bryan");
    assert.deepEqual(helloA.users.map((u) => u.username), ["bryan", "mary"]);
    const general = helloA.conversations.find((c) => c.name === "general")!;

    a.send({ type: "send", conversationId: general.id, body: "is the camera NVR back up?" });
    const got = await b.next("msg");
    assert.equal(got.message.body, "is the camera NVR back up?");
    assert.equal(got.message.kind, "text");
    await a.next("msg");

    a.send({ type: "dm", username: "@mary" });
    const opened = await a.next("conversation");
    assert.ok(opened.open);
    assert.deepEqual(opened.conversation.members, ["bryan", "mary"]);
    assert.ok(!(await b.next("conversation")).open);

    a.send({ type: "dm", username: "nobody" });
    assert.match((await a.next("error")).message, /No user/);
    a.send({ type: "send", conversationId: 9999, body: "x" });
    assert.match((await a.next("error")).message, /Not a member/);

    const closed = new Promise<number>((r) => b.ws.on("close", (code) => r(code)));
    assert.equal((await call(base, "POST", "/api/logout", {}, mary)).status, 200);
    assert.equal(await closed, 4001);
    assert.equal((await call(base, "GET", "/api/me", undefined, mary)).status, 401);
    a.ws.close();
  } finally {
    await stop();
  }
});

test("rejects bad tokens and rate-limits logins", async () => {
  const { store, base, stop } = await start();
  try {
    store.createUser("bryan");
    const ws = new WebSocket(base.replace("http", "ws") + "/ws", { headers: { authorization: "Bearer nope" } });
    ws.on("error", () => {});
    assert.equal(await new Promise<number>((r) => ws.on("unexpected-response", (_q, res) => r(res.statusCode!))), 401);
    for (let i = 0; i < 5; i++) assert.equal((await call(base, "POST", "/api/login", { username: "bryan", secret: "bad", deviceName: "x" })).status, 401);
    assert.equal((await call(base, "POST", "/api/login", { username: "bryan", secret: "bad", deviceName: "x" })).status, 429);
  } finally {
    await stop();
  }
});

test("groups, channels, invite, leave, rename, topic, notify", async () => {
  const { a, b, stop, base, tokens } = await trio();
  try {
    // Private group: bryan + mary
    a.send({ type: "group", name: "website", usernames: ["@mary"] });
    const g = await a.next("conversation");
    assert.ok(g.open);
    assert.equal(g.conversation.type, "group");
    assert.deepEqual(g.conversation.members, ["bryan", "mary"]);
    assert.ok(!(await b.next("conversation")).open);
    assert.match((await b.next("msg")).message.body, /created the group with mary/);
    await a.next("msg");

    // A second group with the same people: separate conversation
    a.send({ type: "group", name: "inventory", usernames: ["mary"] });
    const g2 = await a.next("conversation");
    assert.notEqual(g2.conversation.id, g.conversation.id);
    a.drain();
    b.drain();

    // Tom can't see or post there
    const t = connect(base, tokens.tom!);
    const helloT = await t.next("hello");
    assert.ok(!helloT.conversations.some((c) => c.id === g.conversation.id));
    t.send({ type: "send", conversationId: g.conversation.id, body: "hi" });
    assert.match((await t.next("error")).message, /Not a member/);

    // Invite tom; everyone gets the new member list
    a.send({ type: "invite", conversationId: g.conversation.id, usernames: ["tom"] });
    const forTom = await t.next("conversation");
    assert.deepEqual(forTom.conversation.members, ["bryan", "mary", "tom"]);
    assert.match((await t.next("msg")).message.body, /bryan added tom/);

    // Rename + topic
    a.send({ type: "rename", conversationId: g.conversation.id, name: "website v2" });
    assert.equal((await t.next("conversation")).conversation.name, "website v2");
    a.send({ type: "topic", conversationId: g.conversation.id, topic: "launch friday" });
    let upd = await t.next("conversation");
    while (upd.conversation.topic !== "launch friday") upd = await t.next("conversation");

    // Tom leaves
    t.send({ type: "leave", conversationId: g.conversation.id });
    assert.equal((await t.next("removed")).conversationId, g.conversation.id);

    // Can't leave a dm or #general
    const general = helloT.conversations.find((c) => c.name === "general")!.id;
    t.send({ type: "leave", conversationId: general });
    assert.match((await t.next("error")).message, /general/);

    // Channels: join creates; second join just opens; others can find it
    a.drain();
    a.send({ type: "join", name: "#IT" });
    const it = await a.next("conversation");
    assert.equal(it.conversation.name, "it");
    t.send({ type: "join", name: "it" });
    const itT = await t.next("conversation");
    assert.ok(itT.open);
    assert.deepEqual(itT.conversation.members, ["bryan", "tom"]);
    const ch = await call(base, "GET", "/api/channels", undefined, tokens.mary);
    assert.deepEqual(
      ch.body.channels.map((c: any) => [c.name, c.joined]),
      [
        ["general", true],
        ["it", false],
      ],
    );
    a.send({ type: "join", name: "bad name!" });
    assert.match((await a.next("error")).message, /Channel names/);

    // Notify level is per user
    a.drain();
    a.send({ type: "notify", conversationId: general, level: "mentions" });
    let n = await a.next("conversation");
    while (n.conversation.id !== general) n = await a.next("conversation");
    assert.equal(n.conversation.notify, "mentions");
    t.ws.close();
  } finally {
    a.ws.close();
    b.ws.close();
    await stop();
  }
});

test("presence, typing and catch-up after reconnect", async () => {
  const { a, b, stop, base, tokens, general } = await trio();
  try {
    // tom comes online → others see it
    const t = connect(base, tokens.tom!);
    await t.next("hello");
    let p = await a.next("presence");
    while (p.username !== "tom") p = await a.next("presence");
    assert.equal(p.presence, "online");
    t.send({ type: "presence", status: "away" });
    p = await a.next("presence");
    assert.deepEqual([p.username, p.presence], ["tom", "away"]);
    t.ws.close();
    p = await a.next("presence");
    assert.deepEqual([p.username, p.presence], ["tom", "offline"]);

    // typing goes to the other members, not back to the typist
    a.send({ type: "typing", conversationId: general });
    const ty = await b.next("typing");
    assert.deepEqual([ty.username, ty.conversationId], ["bryan", general]);

    // mary drops; bryan sends 3 messages; mary reconnects and catches up
    b.ws.close();
    a.send({ type: "send", conversationId: general, body: "one" });
    const first = (await a.next("msg")).message.id;
    a.send({ type: "send", conversationId: general, body: "two" });
    a.send({ type: "send", conversationId: general, body: "three" });
    await a.next("msg");
    await a.next("msg");
    const b2 = connect(base, tokens.mary!);
    const hello = await b2.next("hello");
    assert.equal(hello.conversations.find((c) => c.id === general)!.unread, 3);
    b2.send({ type: "catchup", conversations: [{ conversationId: general, after: first }] });
    const h = await b2.next("history");
    assert.deepEqual(
      h.messages.map((m) => m.body),
      ["two", "three"],
    );
    assert.equal(h.more, false);
    b2.ws.close();
  } finally {
    a.ws.close();
    await stop();
  }
});

test("upload, download (with ranges), limits, retention", async () => {
  const { a, b, stop, base, tokens, general, store, dataDir } = await trio();
  try {
    const png = Buffer.from("89504e470d0a1a0a" + "00".repeat(100), "hex");
    const up = await fetch(`${base}/upload?conversation=${general}&name=${encodeURIComponent("../../screen shot.png")}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.bryan}`, "content-type": "application/octet-stream" },
      body: png,
    });
    assert.equal(up.status, 200);
    const { message } = (await up.json()) as any;
    assert.equal(message.kind, "file");
    assert.equal(message.file.name, "screen shot.png"); // folders stripped
    assert.match(message.file.url, /^\/f\/[A-Za-z0-9_-]{22}\/screen%20shot\.png$/);
    assert.equal((await b.next("msg")).message.file!.size, png.length);

    // No token needed to fetch: the link is the capability
    const got = await fetch(base + message.file.url);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.match(got.headers.get("content-disposition")!, /^inline/);
    assert.ok(Buffer.from(await got.arrayBuffer()).equals(png));
    const part = await fetch(base + message.file.url, { headers: { range: "bytes=0-7" } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 8);
    assert.equal((await fetch(base + message.file.url.replace(/.png$/, ".jpg"))).status, 404);
    assert.equal((await fetch(`${base}/f/AAAAAAAAAAAAAAAAAAAAAA/x.png`)).status, 404);

    // HTML is never served as HTML
    const html = await fetch(`${base}/upload?conversation=${general}&name=x.html`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.bryan}` },
      body: "<script>alert(1)</script>",
    });
    const hm = ((await html.json()) as any).message;
    const hres = await fetch(base + hm.file.url);
    assert.equal(hres.headers.get("content-type"), "application/octet-stream");
    assert.match(hres.headers.get("content-disposition")!, /^attachment/);

    // Too large
    const big = await fetch(`${base}/upload?conversation=${general}&name=big.bin`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.bryan}` },
      body: Buffer.alloc(1024 * 1024 + 1),
    });
    assert.equal(big.status, 413);
    // Not a member / no token
    assert.equal((await fetch(`${base}/upload?conversation=999&name=a.txt`, { method: "POST", headers: { authorization: `Bearer ${tokens.bryan}` }, body: "x" })).status, 404);
    assert.equal((await fetch(`${base}/upload?conversation=${general}&name=a.txt`, { method: "POST", body: "x" })).status, 401);

    // Retention: age the file, expire it, link 404s, message says expired
    const { expireFiles } = await import("./files.js");
    store.db.prepare("UPDATE files SET created_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(message.file.id);
    const expired = expireFiles(store, path.join(dataDir, "files"), 30);
    assert.deepEqual(expired, [message.id]);
    assert.equal((await fetch(base + message.file.url)).status, 404);
    assert.equal(store.getMessage(message.id)!.file!.expired, true);
  } finally {
    a.ws.close();
    b.ws.close();
    await stop();
  }
});

test("search, http send, ssh keys, server info", async () => {
  const { a, b, stop, base, tokens, general } = await trio();
  try {
    a.send({ type: "send", conversationId: general, body: "the NVR at cameras.internal is back" });
    await b.next("msg");
    const posted = await call(base, "POST", `/api/conversations/${general}/messages`, { body: "deploy done ✅" }, tokens.mary);
    assert.equal(posted.status, 200);
    await a.next("msg");

    const s = await call(base, "GET", `/api/search?q=${encodeURIComponent("camera")}`, undefined, tokens.mary);
    assert.equal(s.body.hits.length, 1);
    assert.match(s.body.hits[0].snippet, /\u0001cameras\u0002/);
    assert.equal((await call(base, "GET", `/api/search?q=${encodeURIComponent('" OR *')}`, undefined, tokens.mary)).status, 200);

    const key = ssh2.utils.generateKeyPairSync("ed25519", { comment: "mary@laptop" }).public;
    const added = await call(base, "POST", "/api/keys", { key }, tokens.mary);
    assert.equal(added.status, 200);
    assert.match(added.body.key.fingerprint, /^SHA256:/);
    assert.equal(added.body.key.name, "mary@laptop");
    assert.equal((await call(base, "POST", "/api/keys", { key }, tokens.bryan)).status, 409);
    assert.equal((await call(base, "POST", "/api/keys", { key: "not a key" }, tokens.mary)).status, 400);
    assert.equal((await call(base, "GET", "/api/keys", undefined, tokens.mary)).body.keys.length, 1);

    const info = await call(base, "GET", "/api/info");
    assert.equal(info.body.version, "test");
    assert.equal(info.body.sso, false);
    assert.equal((await call(base, "POST", "/api/sso/start", {})).status, 404);
    assert.equal((await fetch(`${base}/install/devx.tgz`)).status, 404);
    assert.match(await (await fetch(`${base}/install`)).text(), /npm i -g http:\/\/127\.0\.0\.1:\d+\/install\/devx\.tgz/);
  } finally {
    a.ws.close();
    b.ws.close();
    await stop();
  }
});

test("theme: saved per user, sent to their other sessions and on the next hello", async () => {
  const { store, base, stop } = await start();
  const bryan = store.createUser("bryan").user;
  const token = store.createDevice(bryan.id, "pc").token;
  const a = connect(base, token);
  const b = connect(base, token);
  try {
    assert.equal((await a.next("hello")).theme, null);
    await b.next("hello");
    a.send({ type: "theme", theme: "amber" });
    assert.equal((await b.next("theme")).theme, "amber");
    const c = connect(base, token);
    assert.equal((await c.next("hello")).theme, "amber");
    c.ws.close();
    a.send({ type: "theme", theme: "no spaces; allowed" });
    await a.next("error");
    assert.equal(store.getTheme(bryan.id), "amber");
  } finally {
    a.ws.close();
    b.ws.close();
    await stop();
  }
});

test("edit own messages; only admins delete, in their own conversations; files go too; catch-up has both", async () => {
  const { store, base, dataDir, tokens, a, b, general, stop } = await trio(); // bryan (a) is an admin
  try {
    b.send({ type: "send", conversationId: general, body: "the NVR is dwon" });
    const { message } = await a.next("msg");
    await b.next("msg");
    b.send({ type: "edit", messageId: message.id, body: "the NVR is down" });
    const edited = (await a.next("msg")).message;
    assert.equal(edited.body, "the NVR is down");
    assert.ok(edited.editedAt);
    await b.next("msg");
    assert.equal((await call(base, "GET", "/api/search?q=dwon", undefined, tokens.bryan)).body.hits.length, 0);

    a.send({ type: "edit", messageId: message.id, body: "not mine" }); // admins can't put words in someone's mouth
    assert.match((await a.next("error")).message, /your own/);
    b.send({ type: "delete", messageId: message.id });
    assert.match((await b.next("error")).message, /Only admins/);
    assert.equal(store.getMessage(message.id)!.body, "the NVR is down");

    a.send({ type: "delete", messageId: message.id });
    const gone = (await b.next("msg")).message;
    assert.deepEqual([gone.id, gone.kind, gone.body], [message.id, "system", "message from mary deleted by bryan"]);
    await a.next("msg");
    assert.equal((await call(base, "GET", "/api/search?q=NVR", undefined, tokens.mary)).body.hits.length, 0);
    b.send({ type: "edit", messageId: message.id, body: "back again" });
    await b.next("error");

    // A file: its link stops working and it's gone from disk.
    const up = await fetch(`${base}/upload?conversation=${general}&name=a.txt`, { method: "POST", headers: { authorization: `Bearer ${tokens.mary}` }, body: "secret" });
    const file = ((await up.json()) as any).message;
    assert.equal((await fetch(base + file.file.url)).status, 200);
    a.send({ type: "delete", messageId: file.id });
    await a.next("msg");
    await a.next("msg");
    assert.equal((await fetch(base + file.file.url)).status, 404);
    assert.equal(fs.existsSync(path.join(dataDir, "files", file.file.id)), false);

    // A dm the admin isn't in stays out of reach.
    const dm = store.getOrCreateDm(store.getUserByName("mary")!.id, store.getUserByName("tom")!.id).id;
    const secret = store.addMessage(dm, store.getUserByName("mary")!.id, "private");
    a.send({ type: "delete", messageId: secret.id });
    assert.match((await a.next("error")).message, /No such message/);

    // Someone who was offline gets the deletions on catch-up.
    const t = connect(base, tokens.tom!);
    assert.equal((await t.next("hello")).version, "test");
    t.send({ type: "catchup", conversations: [{ conversationId: general, after: file.id }] });
    assert.deepEqual([(await t.next("msg")).message.kind, (await t.next("msg")).message.kind], ["system", "system"]);
    t.ws.close();

    // Promoting and demoting work without reconnecting.
    store.setAdmin(store.getUserByName("bryan")!.id, false);
    const m2 = store.addMessage(general, store.getUserByName("mary")!.id, "still here");
    a.send({ type: "delete", messageId: m2.id });
    assert.match((await a.next("error")).message, /Only admins/);
  } finally {
    a.ws.close();
    b.ws.close();
    await stop();
  }
});

test("admins manage accounts: add, reset, sign out, promote, demote, delete; never the last admin", async () => {
  const { store, base, tokens, a, b, general, stop } = await trio(); // bryan (a) is the admin
  const admin = (method: string, p = "", body?: unknown, token = tokens.bryan) => call(base, method, `/api/admin/users${p}`, body, token);
  const closed = (ws: WebSocket) => new Promise<number>((r) => ws.once("close", (code) => r(code)));
  try {
    for (const [method, p] of [["GET", ""], ["POST", ""], ["POST", "/mary/promote"], ["POST", "/bryan/reset"], ["DELETE", "/tom"]] as const)
      assert.equal((await admin(method, p, method === "POST" ? { username: "x1" } : undefined, tokens.mary)).status, 403);
    assert.equal(store.listUsers().length, 3);
    assert.equal(store.getUserByName("mary")!.isAdmin, false);

    assert.equal((await admin("POST", "", { username: "Mary" })).status, 409);
    assert.equal((await admin("POST", "", { username: "no spaces" })).status, 400);
    const added = await admin("POST", "", { username: "@Joe" });
    assert.equal(added.body.username, "joe");
    await loginWithInvite(base, "joe", added.body.invite);
    const list = (await admin("GET")).body.users as any[];
    assert.deepEqual(list.map((u) => u.username), ["bryan", "joe", "mary", "tom"]);
    assert.equal(JSON.stringify(list).includes("hash"), false);
    assert.deepEqual(list.map((u) => u.presence), ["online", "offline", "online", "offline"]);

    // The last admin can't lock everyone out.
    assert.equal((await admin("POST", "/bryan/demote")).status, 409);
    assert.equal((await admin("DELETE", "/bryan")).status, 409);

    // Promoting reconnects them with the new rights.
    const wait = closed(b.ws);
    assert.equal((await admin("POST", "/mary/promote")).status, 200);
    assert.equal(await wait, 1012);
    const b2 = connect(base, tokens.mary!);
    assert.equal((await b2.next("hello")).user.isAdmin, true);
    assert.equal((await admin("POST", "/bryan/demote", undefined, tokens.mary)).status, 200);
    assert.equal((await admin("GET")).status, 403); // at once, with the same token
    store.setAdmin(store.getUserByName("bryan")!.id, true);

    // Sign out and reset end their sessions; reset also kills the password.
    const c = connect(base, tokens.tom!);
    await c.next("hello");
    const out = closed(c.ws);
    assert.equal((await admin("POST", "/tom/signout")).body.devices, 1);
    assert.equal(await out, 4001);
    assert.equal((await call(base, "GET", "/api/me", undefined, tokens.tom)).status, 401);
    const login = () => call(base, "POST", "/api/login", { username: "tom", secret: "hunter22!", deviceName: "t" });
    assert.equal((await login()).body.status, "ok");
    const tomId = store.getUserByName("tom")!.id;
    store.addSshKey(tomId, { name: "lost laptop", algo: "ssh-ed25519", publicKey: "x", fingerprint: "SHA256:tom" });
    store.addSshKey(store.getUserByName("mary")!.id, { name: "pc", algo: "ssh-ed25519", publicKey: "y", fingerprint: "SHA256:mary" });
    await admin("POST", "/tom/signout");
    assert.equal(store.listSshKeys(tomId).length, 1); // signing out keeps keys
    const reset = await admin("POST", "/tom/reset");
    assert.equal(store.listSshKeys(tomId).length, 0);
    assert.equal(store.listSshKeys(store.getUserByName("mary")!.id).length, 1);
    assert.equal((await login()).status, 401);
    await loginWithInvite(base, "tom", reset.body.invite);

    // Deleting: gone from members and the user list, messages stay.
    store.addMessage(general, store.getUserByName("tom")!.id, "bye");
    b2.drain();
    assert.equal((await admin("DELETE", "/tom")).status, 200);
    assert.equal((await b2.next("userRemoved")).username, "tom");
    assert.equal(store.history(general).messages.at(-1)!.username, "(deleted)");
    assert.equal((await b2.next("conversation")).conversation.members.includes("tom"), false);
    assert.equal((await admin("DELETE", "/tom")).status, 404);
    assert.equal((await admin("POST", "/mary/explode")).status, 404);
    b2.ws.close();
  } finally {
    a.ws.close();
    b.ws.close();
    await stop();
  }
});
