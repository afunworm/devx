import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Connector, type ConnectorOptions, type Channel } from "devx/connector";
import type { Message } from "@devx/protocol";
import { Api, buildItems, ChatModel } from "devx/web";
import { repoRoot } from "./config.js";
import { parseDescribe } from "./connectors.js";
import { call, connect, start } from "./testkit.js";

const DESCRIBE = {
  v: 1,
  about: "email",
  settings: [
    { name: "host", about: "mail server", required: true, example: "mail.acme.com" },
    { name: "password", about: "its password", required: true, secret: true },
  ],
  commands: [
    { name: "reply", where: "thread", sends: true, example: "Thanks!", hint: "answer the sender" },
    { name: "sendfile", where: "thread", sends: true, file: true, optional: true, example: "Here it is", hint: "with your file" },
    { name: "unread", where: "channel", hint: "what's new" },
    { name: "archive", where: "thread", hint: "the chat has this one" },
  ],
};

/** A server with an admin (al), someone else (mary, in #support too), and a connector in #support. */
async function setup(opts: Parameters<typeof start>[2] = {}) {
  const s = await start({}, undefined, opts);
  const al = s.store.createUser("al", { admin: true }).user.id;
  const mary = s.store.createUser("mary").user.id;
  const admin = s.store.createDevice(al, "pc").token;
  const marys = s.store.createDevice(mary, "pc").token;
  const channel = (name: string) => {
    const id = s.store.createChannel(name, al);
    s.store.addMember(id, mary);
    return id;
  };
  const support = channel("support");
  const { token } = (await call(s.base, "POST", "/api/admin/connectors", { name: "helpdesk" }, admin)).body;
  const api = (method: string, p: string, body?: unknown, as = token as string) => call(s.base, method, `/api/connector${p}`, body, as);
  const attach = (id: number, name = "helpdesk") => call(s.base, "PUT", `/api/admin/conversations/${id}/connector`, { name }, admin);
  const set = (id: number, settings: object) => call(s.base, "POST", `/api/admin/conversations/${id}/connector`, { settings }, admin);
  const run = (conversationId: number, command: string, text = "", as = marys) => call(s.base, "POST", "/api/connectors/run", { conversationId, command, text }, as);
  const bodies = (id: number) => s.store.history(id).messages.filter((m) => m.kind !== "system").map((m) => `${m.username}: ${m.body}`);
  const jane = (ref: string, text: string, more: object = {}) =>
    api("POST", "/messages", { channel: support, ref, from: { name: "Jane Doe", address: "jane@acme.com" }, text, thread: { ref: "t1", title: "Invoice 1042", to: { reply: "Jane" } }, ...more });
  return { ...s, al, mary, admin, marys, support, channel, token: token as string, api, attach, set, run, bodies, jane };
}
const until = async (what: string, ok: () => unknown, ms = 5_000) => {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error(`timeout waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("one connector, three channels: each with its own settings, and secrets that nobody sees again", async () => {
  const s = await setup();
  try {
    const [sales, hr] = [s.channel("sales"), s.channel("hr")];
    assert.match(s.token, /^con_[0-9a-f]{40}$/);
    const me = (await s.api("PUT", "", DESCRIBE)).body;
    assert.deepEqual([me.name, me.channels, me.leftOut], ["helpdesk", [], ["archive"]]);
    for (const id of [s.support, sales, hr]) assert.equal((await s.attach(id)).status, 200);
    assert.match((await s.attach(hr)).body.error, /already in #hr/);

    await s.set(s.support, { host: "a.example", password: "secret-a" });
    const saved = await s.set(sales, { host: "b.example", password: "secret-b" });
    await s.set(hr, { host: "c.example" });
    assert.deepEqual(saved.body.channel.settings.map((x: any) => [x.name, x.set, x.value]), [["host", true, "b.example"], ["password", true, undefined]]);
    const { channels } = (await s.api("GET", "")).body;
    assert.deepEqual(channels.map((c: any) => [c.name, c.ready, c.settings]), [
      ["support", true, { host: "a.example", password: "secret-a" }],
      ["sales", true, { host: "b.example", password: "secret-b" }],
      ["hr", false, { host: "c.example" }],
    ]);

    // Nowhere else: not for admins, not in the database as it is
    const list = await call(s.base, "GET", "/api/admin/connectors", undefined, s.admin);
    assert.ok(!JSON.stringify(list.body).includes("secret-"));
    assert.ok(!JSON.stringify(s.store.db.prepare("SELECT CAST(value AS TEXT) AS v FROM connector_settings").all()).includes("secret-"));
    assert.equal((await s.set(sales, { nope: "x" })).status, 404);
    assert.equal((await s.set(sales, { host: "x", nope: "x" })).status, 404);
    assert.equal((await s.api("GET", "")).body.channels[1].settings.host, "b.example"); // all or nothing
    await s.set(sales, { password: null });
    assert.equal((await s.api("GET", "")).body.channels[1].ready, false);

    // Only admins, and a value moved to another channel in the database can't be read there
    assert.equal((await call(s.base, "GET", "/api/admin/connectors", undefined, s.marys)).status, 403);
    assert.equal((await call(s.base, "POST", `/api/admin/conversations/${hr}/connector`, { settings: { host: "x" } }, s.marys)).status, 403);
    s.store.db.prepare("INSERT INTO connector_settings SELECT ?, name, value FROM connector_settings WHERE conversation_id = ? AND name = 'password'").run(hr, s.support);
    assert.equal((await s.api("GET", "")).body.channels[2].ready, false);
  } finally {
    await s.stop();
  }
});

test("a connector can do nothing else, and is nobody to talk to", async () => {
  const s = await setup();
  try {
    await s.attach(s.support);
    for (const [method, p] of [["GET", "/api/me"], ["GET", "/api/users"], ["GET", "/api/conversations"], ["GET", `/api/conversations/${s.support}/messages`], ["GET", "/api/search?q=x"], ["POST", "/upload?conversation=1&name=x"], ["GET", "/api/admin/connectors"]] as const)
      assert.equal((await call(s.base, method, p, undefined, s.token)).status, 403, p);
    await assert.rejects(new Promise((resolve, reject) => connect(s.base, s.token).ws.on("open", resolve).on("error", reject)), /403/);
    assert.equal((await call(s.base, "GET", "/api/connector", undefined, s.marys)).status, 403);
    assert.equal((await call(s.base, "POST", "/api/admin/users", { username: "helpdesk" }, s.admin)).status, 409); // the name is taken
    assert.deepEqual((await call(s.base, "GET", "/api/admin/bots", undefined, s.admin)).body.bots, []);
    const mary = connect(s.base, s.marys);
    const hello = await mary.next("hello");
    assert.deepEqual(hello.users.map((u) => u.username), ["al", "mary"]);
    mary.send({ type: "dm", username: "helpdesk" });
    assert.match((await mary.next("error")).message, /No user named helpdesk/);
    mary.ws.close();

    // Another connector's channel doesn't exist for it
    const other = (await call(s.base, "POST", "/api/admin/connectors", { name: "other" }, s.admin)).body.token;
    const r = await s.api("POST", "/messages", { channel: s.support, ref: "x", from: { name: "X" }, text: "x" }, other);
    assert.equal(r.status, 404);
    assert.match((await s.attach(s.support, "other")).body.error, /belongs to helpdesk/);
  } finally {
    await s.stop();
  }
});

test("messages from outside: a thread for each conversation, once, and one line in the channel", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    const mary = connect(s.base, s.marys);
    const hello = await mary.next("hello");
    const support = hello.conversations.find((c) => c.id === s.support)!;
    assert.equal(support.connector!.name, "helpdesk");
    assert.deepEqual(support.connector!.commands!.map((c) => c.name), ["reply", "sendfile", "unread"]);

    const first = (await s.jane("m1", "Where is my order, @mary?")).body;
    const again = (await s.jane("m1", "Where is my order, @mary?")).body;
    assert.deepEqual(again, { id: first.id, repeated: true, ref: "t1" });
    const line = (await mary.next("msg")).message;
    assert.equal(line.conversationId, s.support); // she isn't in the thread yet
    assert.equal(line.username, "Jane Doe ⇄");
    assert.match(line.body, /^↳ Invoice 1042: Where is my order, @\u2060mary\?$/); // mentions nobody
    assert.equal(line.threadId, first.thread);
    mary.send({ type: "thread", conversationId: s.support, name: "Invoice 1042" });
    const opened = (await mary.next("conversation")).conversation;
    assert.deepEqual(opened.connector, { name: "helpdesk", linked: true, passing: true, to: { reply: "Jane" } });

    // She follows it now, so the channel stays quiet
    await s.jane("m2", "Hello?");
    const next = (await mary.next("msg")).message;
    assert.deepEqual([next.conversationId, next.outside], [first.thread, { name: "Jane Doe", address: "jane@acme.com" }]);
    assert.equal(s.bodies(s.support).length, 1);

    // Changed and deleted there; nobody can look like someone here, or send escape sequences
    assert.equal((await s.api("POST", "/messages/change", { channel: s.support, ref: "m2", text: "Hello!" })).body.changed, true);
    await s.api("POST", "/messages/change", { channel: s.support, ref: "m2", text: null });
    assert.equal((await s.api("POST", "/messages/change", { channel: s.support, ref: "nope", text: "x" })).status, 404);
    await s.api("POST", "/messages", { channel: s.support, ref: "m3", from: { name: "mary → al\x1b[2J" }, text: "hi\x1b[31m", thread: { ref: "t1" }, how: "note" });
    assert.deepEqual(s.bodies(first.thread), ["Jane Doe ⇄: Where is my order, @\u2060mary?", "mary al ✎: hi"]);

    // Another conversation with the same title, and one in the channel itself
    await s.jane("m4", "Again", { thread: { ref: "t2", title: "Invoice 1042" } });
    assert.deepEqual(s.store.listThreads(s.support, s.mary).map((t) => t.name).sort(), ["Invoice 1042", "Invoice 1042 (2)"]);
    assert.equal((await s.jane("m5", "x", { thread: { ref: "t3" } })).status, 404); // a new one needs a title
    await s.jane("m6", "Disk is full", { thread: undefined });
    assert.equal(s.bodies(s.support).at(-1), "Jane Doe ⇄: Disk is full");
    for (const bad of [{ text: "" }, { text: "x".repeat(4001) }, { from: "Jane" }, { how: "up" }, { ref: "" }]) assert.equal((await s.jane("bad", "x", bad)).status, 400, JSON.stringify(bad).slice(0, 60));

    // A long title that's cut at a space still opens by its name, also one that was saved with the space (before 1.6.1)
    const long = (await s.jane("long", "The text", { thread: { ref: "t-long", title: "Your quarterly security report from the team is ready" } })).body.thread;
    const name = "Your quarterly security report from the team is";
    assert.equal(s.store.db.prepare("SELECT name FROM conversations WHERE id = ?").pluck().get(long), name);
    s.store.db.prepare("UPDATE conversations SET name = ? WHERE id = ?").run(`${name} `, long);
    s.store.createThread(s.support, name, s.mary, []);
    assert.equal(s.store.findThread(s.support, name), long);

    // A file, once
    const file = () => fetch(`${s.base}/api/connector/files?channel=${s.support}&thread=t1&ref=f1&name=photo.png&from=Jane`, { method: "POST", headers: { authorization: `Bearer ${s.token}` }, body: "abc" });
    assert.equal((await file()).status, 200);
    assert.equal(((await (await file()).json()) as any).repeated, true);
    const posted = s.store.history(first.thread).messages.at(-1)!;
    assert.deepEqual([posted.username, posted.file!.name, posted.file!.size], ["Jane ⇄", "photo.png", 3]);
    assert.equal(await (await fetch(s.base + posted.file!.url)).text(), "abc");
    assert.equal(fs.readdirSync(path.join(s.dataDir, "files")).length, 1);
    mary.ws.close();
  } finally {
    await s.stop();
  }
});

test("/reply goes out, what people write stays here; bots see nothing from outside", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    const { thread } = (await s.jane("m1", "Where is it?")).body;
    const mary = connect(s.base, s.marys);
    await mary.next("hello");
    mary.send({ type: "thread", conversationId: s.support, name: "Invoice 1042" });
    await mary.next("conversation");
    const bot = s.store.createBot("helper").user.id;
    s.store.addMember(s.support, bot);
    s.store.setBotMode(s.support, "all");
    s.store.addMember(thread, bot);
    await s.jane("m2", "Still waiting");

    // The connector isn't running: what's sent waits for it, anything else says so
    mary.send({ type: "send", conversationId: thread, body: "she's always like this" });
    await mary.next("msg");
    const sent = await s.run(thread, "reply", "It's on its way, @al");
    assert.match(sent.body.note, /isn't running right now/);
    assert.match((await s.run(s.support, "unread")).body.error, /Nothing was done/);
    assert.match((await s.run(s.support, "reply", "x")).body.error, /Open one first/);
    assert.match((await s.run(thread, "reply")).body.error, /Usage/);
    assert.match((await s.run(thread, "sendfile")).body.error, /Upload the file here first/);
    const bodies = s.store.history(thread, { bot }).messages.map((m) => m.body);
    assert.deepEqual(bodies, ["she's always like this", "It's on its way, @al"]);

    const { events } = (await s.api("GET", "/events")).body;
    const runs = events.filter((e: any) => e.type !== "channels");
    assert.equal(runs.length, 1);
    assert.deepEqual({ ...runs[0], id: 0 }, { id: 0, type: "run", channel: s.support, thread: { ref: "t1", title: "Invoice 1042", data: null }, command: "reply", text: "It's on its way, @al", user: { username: "mary", ssoVerified: false, sso: null } });
    assert.ok(!JSON.stringify(events).includes("always like this"));
    const find = () => s.store.history(thread).messages.find((m) => m.out)!;
    assert.deepEqual(find().out, { to: "Jane", state: "sending" });
    mary.send({ type: "edit", messageId: find().id, body: "Never!" });
    assert.match((await mary.next("error")).message, /can't be changed/);

    // Answered: sent, and its copy from outside isn't posted again
    assert.equal((await s.api("POST", `/events/${runs[0].id}`, { ref: "sent-1" })).status, 200);
    assert.deepEqual(find().out, { to: "Jane", state: "sent" });
    assert.equal((await s.jane("sent-1", "It's on its way", { how: "out" })).body.repeated, true);
    assert.equal((await s.api("POST", `/events/${runs[0].id}`, {})).status, 404); // only once

    // Archived here: the connector hears it. Jane writes again: it's open, and said in the channel
    mary.drain();
    mary.send({ type: "archive", conversationId: thread });
    await mary.next("conversation");
    const archived = (await s.api("GET", "/events")).body.events.at(-1);
    assert.deepEqual([archived.type, archived.archived, archived.user.username], ["archived", true, "mary"]);
    await s.jane("m3", "One more thing");
    assert.equal(s.store.isArchived(thread), false);
    assert.match(s.bodies(s.support).at(-1)!, /↳ Invoice 1042: One more thing/);
    mary.ws.close();
  } finally {
    await s.stop();
  }
});

test("it stopped halfway: nothing is lost, and what may have been sent is marked", async () => {
  const s = await setup({ connectorRunMs: 300 });
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    const { thread } = (await s.jane("m1", "Hi")).body;
    s.store.addMember(thread, s.mary);
    await s.run(thread, "reply", "one");
    const get = async (after?: number) => (await s.api("GET", `/events${after ? `?after=${after}` : ""}`)).body.events.filter((e: any) => e.type === "run");
    const [one] = await get();
    assert.equal((await get())[0].again, undefined); // it never said it had it, so it can't have started
    await get(one.id);
    assert.equal((await get())[0].again, true);
    assert.deepEqual((await get(one.id)).length, 0);

    // A command someone waits for: if it was never fetched, it doesn't happen later
    const late = await s.run(thread, "unread");
    assert.match(late.body.error, /Nothing was done/);
    assert.equal((await get(one.id)).length, 0);
    // It was fetched, but the answer takes too long: the person hears it when it comes
    const mary = connect(s.base, s.marys);
    await mary.next("hello");
    const slow = s.run(thread, "unread");
    let e: any;
    while (!e) [e] = await get(one.id);
    await get(e.id);
    assert.match((await slow).body.error, /may still do it/);
    await s.api("POST", `/events/${e.id}`, { text: "3 new" });
    assert.equal((await mary.next("notice")).text, "/unread: 3 new");
    mary.ws.close();

    // Taken out of the channel: what wasn't sent yet says so, and the threads stay
    const out = await call(s.base, "DELETE", `/api/admin/conversations/${s.support}/connector`, undefined, s.admin);
    assert.equal(out.status, 200);
    assert.deepEqual(s.store.history(thread).messages.find((m) => m.out)!.out, { to: "Jane", state: "failed", error: "helpdesk was disconnected" });
    assert.equal(s.store.getConversation(thread, s.mary)!.connector, undefined);
    assert.equal((await s.run(thread, "reply", "x")).status, 404);
    // Deleted: its messages keep their names
    assert.equal((await call(s.base, "DELETE", "/api/admin/connectors/helpdesk", undefined, s.admin)).status, 200);
    assert.equal(s.bodies(thread)[0], "Jane Doe ⇄: Hi");
    assert.equal((await s.api("GET", "")).status, 401);
  } finally {
    await s.stop();
  }
});

test("clearing a channel doesn't bring its old messages back; only one copy of a connector runs", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    await s.jane("m1", "Hi");
    await call(s.base, "POST", `/api/admin/conversations/${s.support}/clear`, {}, s.admin);
    assert.deepEqual((await s.jane("m1", "Hi")).body, { id: null, repeated: true, ref: null });
    assert.deepEqual(s.bodies(s.support), []);
    const { events } = (await s.api("GET", "/events")).body;
    const wait = () => s.api("GET", `/events?after=${events.at(-1).id}&wait=20`);
    const first = wait();
    await new Promise((r) => setTimeout(r, 100));
    const second = wait();
    assert.equal((await first).status, 409);
    await s.set(s.support, { host: "x" });
    assert.deepEqual((await second).body.events.map((e: any) => e.type), ["channels"]); // at once
  } finally {
    await s.stop();
  }
});

test("a private group's connector is only for admins who are in it", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    const group = s.store.createGroup("salaries", s.mary, []);
    assert.equal((await s.attach(group)).status, 404);
    s.store.addMember(group, s.al);
    await s.attach(group);
    await s.set(group, { host: "pay.example" });
    s.store.removeMember(group, s.al);
    const list = JSON.stringify((await call(s.base, "GET", "/api/admin/connectors", undefined, s.admin)).body);
    assert.ok(!list.includes("salaries") && !list.includes("pay.example"));
    assert.equal((await s.set(group, { host: "x" })).status, 404);
  } finally {
    await s.stop();
  }
});

test("a thread keeps data for its commands, and an answer goes where what it answers is", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    await s.set(s.support, { host: "h", password: "p" });
    const post = (ref: string, thread: object, more = {}) => s.api("POST", "/messages", { channel: s.support, ref, from: { name: "Jane" }, text: ref, thread, ...more });
    const first = await post("a", { ref: "t1", title: "Order", data: { last: "a" } });
    assert.equal(first.body.ref, "t1");
    const id = first.body.thread;
    s.store.addMember(id, s.mary);
    // Used before the next message came in: it answers the one that was there
    await s.run(id, "reply", "one");
    // Its thread isn't known, but what it answers is. A title is only for a new thread: people may have renamed this one
    s.store.db.prepare("UPDATE conversations SET name = 'Jane''s order' WHERE id = ?").run(id);
    const second = await post("b", { ref: "another", title: "Re: Order", data: { last: "b" } }, { answers: ["nope", "a"] });
    assert.deepEqual([second.body.thread, second.body.ref], [id, "t1"]);
    assert.equal(s.store.getConversation(id, s.mary)!.name, "Jane's order");
    await s.run(id, "reply", "two");
    const { events } = (await s.api("GET", "/events")).body;
    assert.deepEqual(events.filter((e: any) => e.type === "run").map((e: any) => [e.text, e.thread.data]), [["one", { last: "a" }], ["two", { last: "b" }]]);
    assert.equal((await post("c", { ref: "new", title: "New" }, { answers: ["nope"] })).body.ref, "new");
    for (const [thread, more] of [[{ ref: "x", title: "X", data: "text" }, {}], [{ ref: "x", title: "X", data: { a: "x".repeat(17_000) } }, {}], [{ ref: "x", title: "X" }, { answers: "a" }]] as const) assert.equal((await post("d", thread, more)).status, 400);
  } finally {
    await s.stop();
  }
});

test("what a connector says about itself is checked", () => {
  const d = (o: object) => () => parseDescribe({ ...DESCRIBE, ...o });
  assert.deepEqual(d({})().leftOut, ["archive"]);
  for (const bad of [{ v: 2 }, { about: 1 }, { settings: {} }, { settings: [{ name: "Host", about: "" }] }, { settings: [DESCRIBE.settings[0], DESCRIBE.settings[0]] }, { settings: [{ name: "a", about: "", choices: [] }] }, { settings: [{ name: "a", about: "", choices: ["two words"] }] }, { settings: [{ name: "a", about: "", when: { b: ["x"] } }] }, { settings: [{ name: "a", about: "", when: { a: ["x"] } }] }, { commands: [{ name: "a", hint: "", where: "thread" }] }, { commands: [{ name: "go", hint: "" }] }, { commands: [{ name: "go", hint: "", where: "channel", file: true }] }, { commands: [{ name: "go", hint: "", where: "thread", sends: "yes" }] }])
    assert.throws(d(bad), { status: 400 }, JSON.stringify(bad));
});

test("the library: opens each channel with its settings, answers, and says what's wrong", async () => {
  const s = await setup();
  const log: string[] = [];
  const open = new Map<string, Channel<{ n: number }>>();
  const closed: string[] = [];
  const done: string[] = [];
  const options: ConnectorOptions<{ n: number }> = {
    about: "mail",
    token: s.token,
    serverUrl: s.base,
    log: (t) => log.push(t),
    settings: [{ name: "host", about: "server", required: true }],
    commands: {
      reply: { where: "thread", sends: true, example: "hi", hint: "answer", run: ({ channel, thread, text }) => void (text === "fail" ? assert.fail("mailbox full") : !open.has(channel.name) ? assert.fail("not open yet") : done.push(`${channel.name} ${thread!.ref} ${text}`)) },
      replyfile: { where: "thread", sends: true, file: true, example: "hi", optional: true, hint: "with a file", run: async ({ file, text }) => void done.push(`${text} ${file!.name} ${await file!.content()}`) },
      compose: { where: "channel", sends: true, example: "jane@acme.com hi", hint: "new one", run: ({ text }) => ({ thread: { ref: "new", title: "To Jane", to: "Jane" }, sent: { text, ref: "new-1" } }) },
      assign: { where: "thread", example: "@mary", hint: "who", run: ({ thread, text, user }) => ({ thread: { ref: thread!.ref, assignee: text }, note: `${user.username} assigned this` }) },
    },
    open: async (channel) => {
      await new Promise((r) => setTimeout(r, 100)); // signing in takes a moment
      if (channel.settings.host === "wrong") throw new Error("password not accepted");
      open.set(channel.name, channel);
      return () => void closed.push(`${channel.name} ${channel.settings.host}`);
    },
    archived: ({ thread, archived }) => void done.push(`${thread.ref} archived ${archived}`),
  };
  let c = new Connector(options);
  try {
    const sales = s.channel("sales");
    await c.start();
    for (const id of [s.support, sales]) await s.attach(id);
    await s.set(s.support, { host: "a" });
    await s.set(sales, { host: "wrong" });
    await until("support to open", () => open.has("support"));
    const problem = async () => (await call(s.base, "GET", `/api/admin/conversations/${sales}/connector`, undefined, s.admin)).body.channel.problem;
    for (const end = Date.now() + 5000; (await problem()) !== "password not accepted"; ) assert.ok(Date.now() < end);
    await s.set(sales, { host: "b" });
    await until("sales to open", () => open.has("sales"));
    assert.equal(await problem(), null);

    const ch = open.get("support")!;
    assert.equal(ch.state, null);
    await ch.saveState({ n: 1 });
    await ch.message({ ref: "1", from: { name: "Jane" }, text: "long ".repeat(2000), thread: { ref: "t", title: "Order", to: "Jane" } });
    const thread = s.store.listThreads(s.support, s.mary)[0]!.id;
    const [text, file] = s.store.history(thread).messages as [Message, Message];
    assert.ok(text.body.length <= 4000 && text.body.endsWith("message.txt)"));
    assert.deepEqual([file.file!.name, file.file!.size], ["message.txt", 9999]);

    s.store.addMember(thread, s.mary);
    assert.deepEqual((await s.run(thread, "reply", "on its way")).body, {});
    await s.run(thread, "reply", "fail");
    const outs = () => s.store.history(thread).messages.flatMap((m) => (m.out ? [m.out] : []));
    await until("both to be finished", () => outs().every((o) => o.state !== "sending"));
    assert.deepEqual(outs(), [{ to: "Jane", state: "sent" }, { to: "Jane", state: "failed", error: "mailbox full" }]);
    await fetch(`${s.base}/upload?conversation=${thread}&name=offer.txt`, { method: "POST", headers: { authorization: `Bearer ${s.marys}` }, body: "10%" });
    await s.run(thread, "replyfile", "see");
    await until("the file", () => done.length === 2);
    assert.deepEqual(done.splice(0), ["support t on its way", "see offer.txt 10%"]);

    assert.equal((await s.run(thread, "assign", "@nobody")).body.error, "nobody isn't in #support");
    assert.deepEqual((await s.run(thread, "assign", "@al")).body, {});
    assert.equal(s.store.getConversation(thread, s.al)!.connector!.assignee, "al");
    assert.ok(s.store.history(thread).messages.some((m) => m.kind === "system" && m.body === "mary assigned this"));
    const { body } = await s.run(s.support, "compose", "Hello Jane");
    assert.deepEqual(s.store.history(body.open).messages.map((m) => [m.username, m.body, m.out]), [["mary", "Hello Jane", { to: "Jane", state: "sent" }]]);

    // Off while two things happen, one of them halfway
    await c.stop();
    assert.deepEqual(closed.sort(), ["sales b", "support a"]);
    open.clear();
    await s.run(thread, "reply", "halfway");
    await s.run(thread, "reply", "later");
    const { events } = (await s.api("GET", "/events")).body;
    const halfway = events.find((e: any) => e.text === "halfway");
    await s.api("GET", `/events?after=${halfway.id}`);
    c = new Connector(options);
    await c.start();
    await until("the rest", () => outs().every((o) => o.state !== "sending"));
    assert.deepEqual(outs().slice(-2).map((o) => [o.state, o.error?.slice(0, 21)]), [["failed", "The connector stopped"], ["sent", undefined]]);
    assert.deepEqual(done, ["support t later"]);
    assert.deepEqual(open.get("support")!.state, { n: 1 });

    const bad = new Connector({ ...options, token: "con_nope" });
    await assert.rejects(bad.start(), /refused the token/);
  } finally {
    await c.stop();
    await s.stop();
  }
});

test("the code in CONNECTORS.md works as it is", async () => {
  const s = await setup();
  const code = fs.readFileSync(path.join(repoRoot(), "CONNECTORS.md"), "utf8").split(/^```\r?\n/m).filter((_, i) => i % 2).find((b) => b.includes("new Connector("))!;
  // Next to the client, so that Node finds "devx".
  const file = path.join(repoRoot(), "packages", "server", "dist", `docs-connector-${process.pid}.mjs`);
  fs.writeFileSync(file, code);
  const [inbox, outbox] = ["in.txt", "out.txt"].map((f) => path.join(s.dataDir, f)) as [string, string];
  fs.writeFileSync(inbox, "Old: not this one\n");
  await s.attach(s.support);
  const child = spawn(process.execPath, [file], { env: { ...process.env, DEVX_URL: s.base, DEVX_TOKEN: s.token }, stdio: ["ignore", "ignore", "inherit"] });
  try {
    for (const end = Date.now() + 8000; (await s.set(s.support, { inbox, outbox })).status !== 200; ) assert.ok(Date.now() < end);
    await until("its state", () => s.store.db.prepare("SELECT state FROM connector_channels").pluck().get());
    fs.appendFileSync(inbox, "Jane: Where is it?\n");
    await until("the message", () => s.store.listThreads(s.support, s.mary).length);
    const { id } = s.store.listThreads(s.support, s.mary)[0]!;
    assert.deepEqual(s.bodies(id), ["Jane ⇄: Where is it?"]);
    s.store.addMember(id, s.mary);
    await s.run(id, "reply", "On its way");
    await until("the answer", () => fs.existsSync(outbox));
    assert.equal(fs.readFileSync(outbox, "utf8"), "mary to Jane: On its way\n");
  } finally {
    const gone = new Promise((r) => child.on("close", r));
    child.kill();
    await gone;
    fs.rmSync(file);
    await s.stop();
  }
});

test("the example: two contact forms, each in its own channel", async () => {
  const s = await setup();
  const { formConnector } = (await import(pathToFileURL(path.join(repoRoot(), "packages", "client", "examples", "form-connector.mjs")).href)) as { formConnector: (o: object) => Connector };
  const c = formConnector({ token: s.token, serverUrl: s.base, log: () => {} });
  try {
    const sales = s.channel("sales");
    await c.start();
    for (const [id, title] of [[s.support, "Help"], [sales, "Buy"]] as const) {
      await s.attach(id);
      await s.set(id, { port: "0", title });
    }
    const address = async (id: number) => {
      for (const end = Date.now() + 8000; ; ) {
        const r = await s.run(id, "address");
        if (r.status === 200) return r.body.text as string;
        assert.ok(Date.now() < end, r.body.error);
        await new Promise((f) => setTimeout(f, 50));
      }
    };
    const [help, buy] = [await address(s.support), await address(sales)];
    assert.notEqual(help, buy);
    assert.match(await (await fetch(buy)).text(), /<h1>Buy<\/h1>/);
    const sent = await fetch(help, { method: "POST", body: new URLSearchParams({ name: "Jane <b>", text: "It's broken" }), redirect: "manual" });
    const page = new URL(sent.headers.get("location")!, help);
    assert.deepEqual([s.store.listThreads(s.support, s.mary).length, s.store.listThreads(sales, s.mary).length], [1, 0]);
    const { id } = s.store.listThreads(s.support, s.mary)[0]!;
    s.store.addMember(id, s.mary);
    await s.run(id, "reply", "We're on it");
    await until("it to be sent", () => s.store.history(id).messages.at(-1)!.out?.state === "sent");
    assert.match(await (await fetch(page)).text(), /Answer: We&#39;re on it/);
    await s.run(id, "pin");
    assert.equal(s.store.getConversation(id, s.mary)!.connector!.pinned, true);
  } finally {
    await c.stop();
    await s.stop();
  }
});

/** A live chat: plain messages and typing, with Jane's thread "t1" open to mary and al. */
async function live(opts: Parameters<typeof setup>[0] = {}) {
  const s = await setup(opts);
  const description = { v: 1, about: "live chat", typing: true, commands: DESCRIBE.commands.map((c) => (c.name === "reply" ? { ...c, plain: true } : c)) };
  const me = (await s.api("PUT", "", description)).body;
  await s.attach(s.support);
  await s.jane("m1", "Hello?");
  const thread = s.store.listThreads(s.support, s.mary)[0]!.id;
  for (const u of [s.al, s.mary]) s.store.addMember(thread, u);
  const plain = (on: boolean, id = s.support, as = s.admin) => call(s.base, "POST", `/api/admin/conversations/${id}/connector`, { plain: on }, as);
  const write = (text: string, sure?: boolean, as = s.marys) => call(s.base, "POST", "/api/connectors/run", { conversationId: thread, command: "reply", text, plain: true, ...(sure ? { sure } : {}) }, as);
  let after = 0;
  /** What the connector gets, as if it had handled everything before. */
  const poll = async (wait = 0) => {
    const { events, typing } = (await s.api("GET", `/events?after=${after}&wait=${wait}`)).body as { events: any[]; typing?: any[] };
    after = events.at(-1)?.id ?? after;
    return { runs: events.filter((e) => e.type === "run"), typing };
  };
  await poll();
  return { ...s, me, description, thread, plain, write, poll };
}

test("plain messages: checked in the description, off until an admin turns them on, and said in the channel", async () => {
  const command = { name: "reply", where: "thread", sends: true, example: "Hi", hint: "answer", plain: true };
  const parse = (...commands: object[]) => () => parseDescribe({ v: 1, about: "x", commands });
  assert.equal(parse(command)().commands[0]!.plain, true);
  for (const wrong of [{ where: "channel" }, { sends: false }, { example: undefined }, { file: true }, { confirm: true }]) assert.throws(parse({ ...command, ...wrong }), /plain/);
  assert.throws(parse(command, { ...command, name: "answer" }), /Only one command/);

  const s = await live();
  try {
    assert.deepEqual(s.me.features, ["plain", "typing", "details", "opened", "keys", "addressed", "sync"]);
    const info = async () => (await call(s.base, "GET", "/api/admin/connectors", undefined, s.admin)).body.connectors.find((c: any) => c.name === "helpdesk").channels[0].plain;
    assert.deepEqual(await info(), { command: "reply", on: false });
    // Off: nothing leaves, also if a client thinks it does
    assert.equal((await s.write("hi", true)).status, 409);
    const mary = connect(s.base, s.marys);
    await mary.next("hello");
    mary.send({ type: "send", conversationId: s.thread, body: "just us" });
    const m = (await mary.next("msg")).message;
    assert.equal(m.team ?? m.out, undefined);
    assert.deepEqual((await s.poll()).runs, []);

    assert.equal((await s.plain(true, s.support, s.marys)).status, 403);
    assert.equal((await s.plain(true)).status, 200);
    await s.plain(true); // said once
    assert.deepEqual(await info(), { command: "reply", on: true });
    const said = () => s.store.history(s.support).messages.filter((x) => x.kind === "system").map((x) => x.body);
    assert.equal(said().filter((b) => /^Replies are direct in #support: what you type in a conversation goes to the person outside\. \/team text stays here\. Set by al\.$/.test(b)).length, 1);
    // It changed its mind about the command: off again, and said
    await s.api("PUT", "", { ...s.description, commands: DESCRIBE.commands });
    assert.equal(await info(), undefined);
    assert.match(said().at(-1)!, /^Replies need a command in #support: .* stays here\. This changed because helpdesk did\.$/);
    assert.equal((await s.write("hi", true)).status, 409);
    assert.equal((await s.plain(true)).status, 409); // it has no such command now
    await s.api("PUT", "", s.description);
    assert.deepEqual(await info(), { command: "reply", on: false });
    // A private group says it without a #
    const site = s.store.createGroup("site", s.al, [s.mary]);
    await s.attach(site);
    assert.equal((await s.plain(true, site)).status, 200);
    assert.match(s.store.history(site).messages.at(-1)!.body, /^Replies are direct in (◆ )?site: /);
    assert.equal((await s.plain(true, s.channel("other"))).status, 409); // no connector
    mary.ws.close();
  } finally {
    await s.stop();
  }
});

test("plain messages on: one run like /reply, once, also after a restart; asked once for each person", async () => {
  const s = await live();
  try {
    await s.plain(true);
    const home = (token: string) => call(s.base, "GET", "/api/conversations", undefined, token).then((r) => r.body.conversations.find((c: any) => c.id === s.support).connector.plain);
    const first = await s.write("On its way");
    assert.equal(first.status, 409);
    assert.match(first.body.error, /confirmed once/);
    assert.deepEqual((await s.poll()).runs, []);
    assert.deepEqual(await home(s.marys), { command: "reply", ok: false });
    assert.equal((await s.write("On its way", true)).status, 200);
    assert.deepEqual([await home(s.marys), await home(s.admin)], [{ command: "reply", ok: true }, { command: "reply", ok: false }]);
    const { runs } = await s.poll();
    assert.deepEqual(runs.map((r) => [r.command, r.text, r.user.username, r.thread.ref, r.plain]), [["reply", "On its way", "mary", "t1", undefined]]);
    const last = () => s.store.history(s.thread).messages.at(-1)!;
    assert.deepEqual(last().out, { to: "Jane", state: "sending" });

    // The connector had it, and restarts: it's marked, and there is still only one
    await s.poll();
    const restarted = (await s.api("GET", "/events?wait=0")).body.events;
    assert.deepEqual(restarted.map((e: any) => [e.id, e.again]), [[runs[0].id, true]]);
    await s.api("POST", `/events/${runs[0].id}`, { ref: "sent1" });
    assert.deepEqual(last().out, { to: "Jane", state: "sent" });
    assert.deepEqual((await s.api("GET", "/events?wait=0")).body.events, []);
    // The second time nobody asks
    assert.equal((await s.write("Anything else?")).status, 200);
    const second = (await s.poll()).runs;
    await s.api("POST", `/events/${second[0].id}`, { error: "she left" });
    assert.deepEqual(last().out, { to: "Jane", state: "failed", error: "she left" });
    // Only there: not in the channel, and no other command
    assert.equal((await call(s.base, "POST", "/api/connectors/run", { conversationId: s.support, command: "reply", text: "x", plain: true, sure: true }, s.marys)).status >= 400, true);
    assert.equal((await call(s.base, "POST", "/api/connectors/run", { conversationId: s.thread, command: "sendfile", text: "x", plain: true, sure: true }, s.marys)).status, 409);
    // Off and on again: everyone is asked again
    await s.plain(false);
    await s.plain(true);
    assert.deepEqual(await home(s.marys), { command: "reply", ok: false });
  } finally {
    await s.stop();
  }
});

test("plain messages on: /team, files, bots, scripts and older clients never send anything outside", async () => {
  const s = await live();
  try {
    await s.plain(true);
    await s.write("hi", true);
    await s.poll();
    const mary = connect(s.base, s.marys);
    await mary.next("hello");
    mary.send({ type: "send", conversationId: s.thread, body: "she's difficult", team: true });
    assert.equal((await mary.next("msg")).message.team, true);
    assert.ok(!mary.drain().some((m) => m.type === "notice"));

    // An older client: no `team`, no run. It stays here, marked, and they're told.
    mary.send({ type: "send", conversationId: s.thread, body: "on its way" });
    const old = (await mary.next("msg")).message;
    assert.deepEqual([old.team, old.out], [true, undefined]);
    assert.match((await mary.next("notice")).text, /stayed in the chat.*\/reply/);

    const up = await fetch(`${s.base}/upload?conversation=${s.thread}&name=a.txt`, { method: "POST", headers: { authorization: `Bearer ${s.marys}` }, body: "x" });
    assert.equal(((await up.json()) as any).message.team, true);
    assert.equal((await call(s.base, "POST", `/api/conversations/${s.thread}/messages`, { body: "from a script" }, s.marys)).body.message.team, true);

    const bot = s.store.createBot("helper").user.id;
    s.store.addMember(s.support, bot);
    s.store.addMember(s.thread, bot);
    const token = s.store.createDevice(bot, "bot").token;
    const b = connect(s.base, token);
    await b.next("hello");
    b.send({ type: "send", conversationId: s.thread, body: "beep" });
    assert.equal((await b.next("msg")).message.out, undefined);
    assert.equal((await s.write("beep", true, token)).status, 403);
    b.send({ type: "typingOut", conversationId: s.thread, on: true, command: "reply" });
    await b.next("error");
    const { runs, typing } = await s.poll();
    assert.deepEqual([runs, typing], [[], []]);

    // /team in an ordinary place says nothing special
    const other = s.channel("other");
    mary.drain();
    mary.send({ type: "send", conversationId: other, body: "x", team: true });
    assert.equal((await mary.next("msg")).message.team, undefined);
    mary.ws.close();
    b.ws.close();
  } finally {
    await s.stop();
  }
});

test("typing here: passed on at once, not too often, only if it would leave, and it runs out", async () => {
  const s = await live({ connectorTypingMs: 300 });
  try {
    const mary = connect(s.base, s.marys);
    await mary.next("hello");
    const type = (more: object) => mary.send({ type: "typingOut", conversationId: s.thread, on: true, ...more });
    const on = (value: boolean) => [{ channel: s.support, thread: { ref: "t1" }, user: { username: "mary" }, on: value }];
    const settle = () => new Promise((r) => setTimeout(r, 60));
    const began = Date.now();
    const waiting = s.poll(5);
    await settle();
    type({ command: "reply" });
    assert.deepEqual((await waiting).typing, on(true));
    assert.ok(Date.now() - began < 2500);
    type({ command: "reply" }); // within 3 seconds
    await settle();
    assert.deepEqual((await s.poll()).typing, []);
    assert.deepEqual((await s.poll(5)).typing, on(false)); // ran out
    // Not for what stays here
    for (const more of [{ command: "archive" }, { command: "team" }, { command: "reply", plain: true }, {}]) type(more);
    await settle();
    assert.deepEqual((await s.poll()).typing, []);
    // Plain on, but not confirmed yet; then it is
    await s.plain(true);
    type({ command: "reply", plain: true });
    await settle();
    assert.deepEqual((await s.poll()).typing, []);
    await s.write("hi", true);
    await s.poll();
    type({ command: "reply", plain: true });
    await settle();
    assert.equal(s.store.db.prepare("SELECT COUNT(*) FROM connector_events WHERE type LIKE '%typing%'").pluck().get(), 0);
    mary.send({ type: "typingOut", conversationId: s.thread, on: false });
    await settle();
    assert.deepEqual((await s.poll()).typing, on(false)); // only the latest
    // Who isn't in it can't
    const eve = connect(s.base, s.store.createDevice(s.store.createUser("eve").user.id, "pc").token);
    await eve.next("hello");
    eve.send({ type: "typingOut", conversationId: s.thread, on: true, command: "reply" });
    await settle();
    assert.deepEqual((await s.poll()).typing, []);
    eve.ws.close();
    mary.ws.close();
  } finally {
    await s.stop();
  }
});

test("typing outside: shown in its thread, never makes one, with a limit of its own; a connector without it notices nothing", async () => {
  const s = await live();
  try {
    const mary = connect(s.base, s.marys);
    await mary.next("hello");
    const typing = (more: object = {}) => s.api("POST", "/typing", { channel: s.support, thread: "t1", name: "Jane ⇄", on: true, ...more });
    assert.deepEqual((await typing()).body, { ok: true });
    assert.deepEqual(await mary.next("typing"), { type: "typing", conversationId: s.thread, username: "Jane ⇄", outside: true });
    await typing({ on: false });
    assert.deepEqual(await mary.next("typingEnd"), { type: "typingEnd", conversationId: s.thread, username: "Jane ⇄" });
    assert.equal((await typing({ thread: "nope" })).status, 200);
    assert.equal(s.store.listThreads(s.support, s.mary).length, 1);
    assert.equal((await typing({ on: "yes" })).status, 400);
    assert.equal((await typing({ channel: 999 })).status >= 400, true);
    let r = await typing();
    for (let i = 0; i < 620 && r.status === 200; i += 20) r = (await Promise.all(Array.from({ length: 20 }, () => typing({ thread: "nope" })))).at(-1)!;
    assert.equal(r.status, 429);
    assert.equal((await s.jane("m2", "still works")).status, 200);

    // Neither of both
    await s.api("PUT", "", DESCRIBE);
    mary.drain();
    mary.send({ type: "typingOut", conversationId: s.thread, on: true, command: "reply" });
    mary.send({ type: "ping" });
    await mary.next("pong");
    assert.deepEqual(Object.keys((await s.api("GET", "/events?wait=0")).body), ["events"]);
    assert.equal((await typing()).status, 400);
    mary.ws.close();
  } finally {
    await s.stop();
  }
});

test("the library: a plain message runs its command, and typing goes both ways", async () => {
  const s = await setup();
  const got: unknown[] = [];
  let channel: Channel | undefined;
  const c = new Connector({
    about: "live chat",
    token: s.token,
    serverUrl: s.base,
    log: () => {},
    typing: ({ channel: ch, thread, user, on }) => void got.push([ch.id, thread.ref, user.username, on]),
    commands: { reply: { where: "thread", sends: true, plain: true, example: "Hi", hint: "answer", run: ({ text, user }) => void got.push([user.username, text]) } },
    open: (ch) => void (channel = ch),
  });
  try {
    await c.start();
    assert.deepEqual(c.features, ["plain", "typing", "details", "opened", "keys", "addressed", "sync"]);
    await s.attach(s.support);
    await until("the channel", () => channel);
    await channel!.message({ ref: "m1", from: { name: "Jane" }, text: "Hello?", thread: { ref: "t1", title: "Jane", to: "Jane" } });
    const thread = s.store.listThreads(s.support, s.mary)[0]!.id;
    s.store.addMember(thread, s.mary);
    const mary = connect(s.base, s.marys);
    await mary.next("hello");
    await channel!.typing("t1", "Jane", true);
    assert.equal((await mary.next("typing")).username, "Jane ⇄");
    await channel!.typing("", "Jane", true); // wrong, and never throws
    mary.send({ type: "typingOut", conversationId: thread, on: true, command: "reply" });
    await until("typing", () => got.length);
    await call(s.base, "POST", `/api/admin/conversations/${s.support}/connector`, { plain: true }, s.admin);
    await call(s.base, "POST", "/api/connectors/run", { conversationId: thread, command: "reply", text: "Hi Jane", plain: true, sure: true }, s.marys);
    await until("both", () => got.length >= 3);
    assert.deepEqual(got.map((g) => JSON.stringify(g)).sort(), [[s.support, "t1", "mary", true], [s.support, "t1", "mary", false], ["mary", "Hi Jane"]].map((g) => JSON.stringify(g)).sort());
    mary.ws.close();
  } finally {
    await c.stop();
    await s.stop();
  }
});

test("what's above an email: kept with its message, not in the channel's line, and checked", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    const details = { title: "Re: Invoice\n1042", to: "support@acme.com", cc: "", at: "2026-12-18T09:30:00+01:00" };
    assert.equal((await s.jane("m1", "Where is it?", { details })).status, 200);
    const id = s.store.listThreads(s.support, s.mary)[0]!.id;
    assert.deepEqual(s.store.history(id).messages.at(-1)!.outside, { name: "Jane Doe", address: "jane@acme.com", details: { title: "Re: Invoice 1042", to: "support@acme.com", at: "2026-12-18T08:30:00.000Z" } });
    assert.equal(s.store.history(s.support).messages.at(-1)!.outside!.details, undefined);
    await s.jane("m2", "And?", { details: {} });
    assert.equal(s.store.history(id).messages.at(-1)!.outside!.details, undefined);
    for (const wrong of ["x", { title: 5 }, { at: "yesterday" }, { at: 5 }]) assert.equal((await s.jane("m3", "x", { details: wrong })).status, 400);
  } finally {
    await s.stop();
  }
});

test("archived here: what the connector says about it is shown, and why it didn't work", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    await s.jane("m1", "Hello?");
    const id = s.store.listThreads(s.support, s.mary)[0]!.id;
    s.store.addMember(id, s.mary);
    const mary = connect(s.base, s.marys);
    await mary.next("hello");
    let after = 0;
    const archive = async (answer: object) => {
      s.store.setArchived(id, false);
      mary.send({ type: "archive", conversationId: id });
      const { events } = (await s.api("GET", `/events?after=${after}&wait=5`)).body;
      const e = events.filter((x: any) => x.type === "archived").at(-1) ?? (await s.api("GET", `/events?after=${events.at(-1).id}&wait=5`)).body.events.at(-1);
      after = e.id;
      assert.equal((await s.api("POST", `/events/${e.id}`, answer)).status, 200);
    };
    await archive({ note: "mary archived this there too" });
    assert.equal(s.store.history(id).messages.at(-1)!.body, "mary archived this there too");
    assert.equal(s.store.isArchived(id), true);
    await archive({ error: "This mailbox has no archive folder" });
    assert.equal((await mary.next("notice")).text, "“Invoice 1042” is archived in the chat, but not outside. This mailbox has no archive folder");
    mary.ws.close();
  } finally {
    await s.stop();
  }
});

test("an email with files is one line in the channel, and all of it is in its thread", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    const file = (ref: string, name: string, more = "") =>
      fetch(`${s.base}/api/connector/files?channel=${s.support}&thread=t1&ref=${ref}&name=${name}&from=Jane%20Doe${more}`, { method: "POST", headers: { authorization: `Bearer ${s.token}` }, body: "x" });
    const { thread } = (await s.jane("m1", "Two bills, and a long story ".repeat(9), { files: 2 })).body;
    assert.equal((await file("m1%231", "a.pdf", "&of=m1")).status, 200);
    assert.equal((await file("m1%232", "b.pdf", "&of=m1")).status, 200);
    await s.jane("m1#3", "c.exe isn't here", { of: "m1" });
    // Also those that a later one took the place of
    const lines = () => s.store.db.prepare("SELECT body FROM messages WHERE conversation_id = ? AND thread_id IS NOT NULL ORDER BY id").pluck().all(s.support) as string[];
    assert.equal(lines().length, 1);
    assert.match(lines()[0]!, /…  📎 2$/);
    assert.ok(lines()[0]!.length < 180);
    assert.equal(s.bodies(thread).length, 4);
    // Without saying what it belongs to, or if that isn't known: a line of its own, as before
    await file("f9", "d.pdf");
    await file("f10", "e.pdf", "&of=nothing");
    assert.equal(lines().length, 3);
    assert.equal((await s.jane("m2", "x", { files: "two" })).status, 400);
    // Archived in between: it's open again, so people are told
    s.store.setArchived(thread, true);
    await file("m1%234", "late.pdf", "&of=m1");
    assert.equal(lines().length, 4);
    assert.equal(s.bodies(s.support).length, 1);
  } finally {
    await s.stop();
  }
});

test("guides: the one for this channel's settings, filled in, without secrets or anything that isn't a plain value", async () => {
  const s = await setup();
  try {
    const settings = [{ name: "provider", about: "where", required: true, choices: ["a", "b"] }, { name: "host", about: "server", when: { provider: ["a"] } }, { name: "password", about: "its password", secret: true }];
    const guides = [{ when: { provider: ["a"] }, text: "/connectors set {channel} host={host} {password} {other}\u001b[2J\r\nnext" }, { when: { provider: ["b"] }, text: "For b" }];
    const d = { v: 1, about: "email", settings, guides };
    assert.equal((await s.api("PUT", "", d)).status, 200);
    await s.attach(s.support);
    const guide = async () => (await call(s.base, "GET", `/api/admin/conversations/${s.support}/connector`, undefined, s.admin)).body.channel.guide;
    assert.equal(await guide(), "", "it depends on the provider");
    await s.set(s.support, { provider: "a", password: "hunter2" });
    assert.equal(await guide(), "/connectors set #support host=<host> <password> {other}[2J\nnext");
    await s.set(s.support, { host: "mail.acme.com:993" });
    assert.match(await guide(), /host=mail\.acme\.com:993 /);
    await s.set(s.support, { host: 'x"; Remove-Item *' });
    assert.match(await guide(), /host=<host> /);
    await s.set(s.support, { provider: "b" });
    assert.equal(await guide(), "For b");
    assert.throws(() => parseDescribe({ ...d, guides: [{ text: "" }] }), /guides\[0\]\.text/);
    assert.throws(() => parseDescribe({ ...d, guides: [{ text: "x", when: { nope: ["a"] } }] }), /no setting nope/);
    await s.api("PUT", "", DESCRIBE);
    assert.equal(await guide(), undefined);
  } finally {
    await s.stop();
  }
});

/** What a client shows of a conversation. */
const screen = (m: any, id: number): string[] => buildItems(m, id).flatMap((i) => (i.kind === "msg" ? [i.m.body] : []));

/** Someone's client, connected. */
async function client(s: Awaited<ReturnType<typeof setup>>, token: string) {
  const c = connect(s.base, token);
  const m = new ChatModel({ api: new Api(s.base, token), send: (x: object) => (c.send(x), true), notify: () => {}, localFiles: false, clipboard: false });
  m.handleServer(await c.next("hello"));
  c.ws.on("message", (d) => m.handleServer(JSON.parse(String(d))));
  return Object.assign(m, { ws: c.ws, notes: () => (m.notices.get(m.current!) ?? []).map((n) => n.text).join("\n") });
}

test("a channel's lines: where each conversation stands, for each person; archived ones are gone, also after a restart", async () => {
  const s = await setup();
  const clients: { ws: { close(): void } }[] = [];
  const on = async (token: string) => {
    const m = await client(s, token);
    clients.push(m);
    return m;
  };
  try {
    await s.api("PUT", "", { ...DESCRIBE, opened: true });
    await s.attach(s.support);
    const post = async (n: string, text = "hi", ref = n) => (await s.jane(`${n} ${text}`, text, { thread: { ref, title: n } })).body.thread as number;
    const [a, b] = [await post("a"), await post("b")];
    const [mary, al] = [await on(s.marys), await on(s.admin)];
    for (const m of [mary, al]) {
      m.open(s.support);
      await until("the lines", () => screen(m, s.support).some((x) => x.startsWith("●")));
      assert.deepEqual(screen(m, s.support).slice(1), ["● a: hi", "● b: hi"]);
    }
    const last = (m: any, n = 2) => screen(m, s.support).slice(1).filter((x) => /: /.test(x)).slice(-n);

    // Read: only for who read it, and the connector hears of it once
    await mary.submit("/open 2");
    await until("a to be open", () => mary.current === a);
    await until("a to be read", () => last(mary)[0] === "↳ a: hi");
    assert.equal(last(al)[0], "● a: hi");
    const events = async (after = 0) => (await s.api("GET", `/events?after=${after}&wait=0`)).body.events.filter((e: any) => e.type !== "channels");
    assert.deepEqual((await events()).map((e: any) => [e.type, e.thread.ref, e.user.username]), [["opened", "a", "mary"]]);

    // She only looked: going on takes it out of her list, and she hears when they write again
    assert.ok(mary.conversation(a));
    mary.open(s.support);
    assert.equal(mary.conversation(a), undefined);
    await until("the server to know", () => !s.store.isMember(a, s.mary));
    await post("a", "anyone?");
    await until("a new line", () => last(mary)[1] === "● a: anyone?");
    assert.deepEqual(last(mary), ["● b: hi", "● a: anyone?"]);

    // Back and forth faster than the server answers
    await mary.submit("/open");
    await until("a again", () => mary.current === a);
    mary.open(s.support);
    await mary.submit("/open");
    await until("a once more", () => mary.current === a && mary.conversation(a));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(mary.current, a);

    // Answered: everyone sees by whom, and it stays in her list
    const reply = s.run(a, "reply", "Yes");
    await until("the answer", () => /^↩ mary {2}a: |^↩ mary {1,2}a: /.test(last(al)[1]!));
    assert.equal((await reply).status, 200);
    const run = (await events()).find((e: any) => e.type === "run");
    await s.api("POST", `/events/${run.id}`, { error: "no" });
    await until("that it failed", () => !last(al)[1]!.startsWith("↩"));
    await s.run(a, "reply", "Yes!");
    const again = (await events()).filter((e: any) => e.type === "run").at(-1);
    await s.api("POST", `/events/${again.id}`, {});
    mary.open(s.support);
    assert.ok(mary.conversation(a));
    await until("both", () => last(mary)[1]!.startsWith("↩ mary") && last(al)[1]!.startsWith("↩ mary"));
    await post("a", "thanks");
    await until("unread again", () => last(al).some((x) => x.startsWith("● a")));

    // Assigned
    await s.api("POST", "/threads", { channel: s.support, ref: "b", assignee: "al" });
    await until("who", () => last(mary).some((x) => /^● → al +b: hi$/.test(x)));
    al.open(b);
    al.open(s.support);
    assert.ok(al.conversation(b), "it's al's, so it stays");

    // Archived: gone for both, and for whoever loads the channel now; found by /search, though mary isn't in it anymore
    await mary.submit("/open");
    await until("the newest", () => mary.current === a);
    await mary.submit("/archive");
    await until("it to be gone", () => last(al, 9).length === 1 && last(mary, 9).length === 1);
    assert.equal(mary.current, s.support);
    assert.equal(s.bodies(s.support).length, 1);
    assert.deepEqual(al.numbers("/open ")?.size, 1);
    await s.store.removeMember(a, s.mary);
    assert.equal(s.store.search(s.mary, "anyone")[0]!.conversation.name, "a");
    assert.equal(s.store.search(s.store.createUser("eve").user.id, "anyone").length, 0);
    // Written in again here: its line is back, for those who didn't have it anymore too
    const late = await on(s.marys);
    late.open(s.support);
    await until("one line", () => last(late, 9).length === 1);
    al.handleServer({ type: "conversation", conversation: s.store.getConversation(a, s.al) ?? (s.store.addMember(a, s.al), s.store.getConversation(a, s.al)!), open: true });
    await al.submit("/team one more thing");
    await until("its line", () => last(late, 9).length === 2 && last(mary, 9).length === 2);
  } finally {
    for (const c of clients) c.ws.close();
    await s.stop();
  }
});

test("/archive next: done with this one, and on to the next; the end is said in the channel", async () => {
  const s = await setup();
  await s.api("PUT", "", DESCRIBE);
  await s.attach(s.support);
  for (const n of ["one", "two", "three"]) await s.jane(n, "hi", { thread: { ref: n, title: n } });
  const m = await client(s, s.marys);
  try {
    m.open(s.support);
    await m.submit("/next");
    for (const [at, next] of [["three", "two"], ["two", "one"]] as const) {
      await until(at, () => m.conversation()?.name === at);
      await m.submit("/archive next");
      await until(next, () => m.conversation()?.name === next);
    }
    await m.submit("/threads archive next");
    await until("the channel", () => m.current === s.support);
    assert.match(m.notes(), /Archived. Nothing unread is left in #support/);
    assert.deepEqual(s.store.listThreads(s.support, s.mary).map((t) => t.archived), [true, true, true]);
    await until("no lines", () => screen(m, s.support).filter((x) => /: hi/.test(x)).length === 0);
    await m.submit("/archive later");
    assert.match(m.notes(), /Only threads/);
  } finally {
    m.ws.close();
    await s.stop();
  }
});

test("a setting's default is what a new channel starts with; channels that are there keep theirs", async () => {
  const s = await setup();
  try {
    const d = (x: object) => ({ v: 1, about: "x", settings: [{ name: "mode", about: "how", choices: ["a", "b"], ...x }] });
    await s.api("PUT", "", d({}));
    await s.attach(s.support);
    await s.api("PUT", "", d({ default: "b" }));
    const hr = s.channel("hr");
    await s.attach(hr);
    assert.deepEqual((await s.api("GET", "")).body.channels.map((c: any) => c.settings), [{}, { mode: "b" }]);
    assert.throws(() => parseDescribe(d({ default: "c" })), /one of its choices/);
    assert.throws(() => parseDescribe(d({ default: "a", secret: true })), /left out for a secret/);
  } finally {
    await s.stop();
  }
});

test("/next: through what's unread, with a real client; not what's archived, assigned to others or only sent", async () => {
  const s = await setup();
  let c: ReturnType<typeof connect> | undefined;
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    const post = async (n: string, more: object = {}, thread: object = {}) => (await s.jane(`m-${n}`, n, { thread: { ref: n, title: n, ...thread }, ...more })).body.thread as number;
    await post("first");
    await post("second");
    await post("toms", {}, { assignee: "al" });
    await post("sent", { how: "out" });
    s.store.setArchived(await post("done"), true);
    await post("important", {}, { pinned: true });
    await post("third");
    const live = (c = connect(s.base, s.marys)); // only now, so that it starts with all of this
    const m = new ChatModel({ api: new Api(s.base, s.marys), send: (x: object) => (live.send(x), true), notify: () => {}, localFiles: false, clipboard: false });
    const hello = await live.next("hello");
    m.handleServer(hello);
    live.ws.on("message", (d) => m.handleServer(JSON.parse(String(d))));
    m.open(s.support);
    const name = () => m.conversation()!.name;
    const seen: (string | null)[] = [];
    for (let i = 0; i < 4; i++) {
      const was = name();
      await m.submit("/next");
      await until(`the next one after ${seen.join()}`, () => name() !== was);
      seen.push(name());
    }
    assert.deepEqual(seen, ["important", "third", "second", "first"]);
    await m.submit("/next");
    assert.equal(name(), "first");
    assert.match((m.notices.get(m.current!) ?? []).map((n) => n.text).join(), /Nothing unread in #support, except 1 assigned to others/);
    await s.jane("m-again", "and?", { thread: { ref: "second" } });
    await until("it's unread", () => screen(m, s.support).includes("● second: and?"));
    await m.submit("/next");
    await until("the one that's unread again", () => name() === "second");
    // Back through those that were open: further each time, also to one that's archived by now, and not to one that's gone
    const notes = () => (m.notices.get(m.current!) ?? []).map((n) => n.text).join("\n");
    const back = async (to: string, line = "/previous") => {
      await m.submit(line);
      await until(`back to ${to}`, () => name() === to);
    };
    assert.ok(m.keyHints().some((k) => k.key === "F3" && k.label === "previous"));
    await back("first");
    await back("third", "/prev");
    await back("important");
    await m.submit("/previous");
    assert.match(notes(), /You haven't opened one before this in #support/);
    assert.equal(m.keyHints().some((k) => k.key === "F3"), false);
    m.open(s.support);
    await back("second"); // from the channel: the last one
    await back("first");
    await s.jane("m-more", "and this?", { thread: { ref: "third" } });
    await until("there's another", () => screen(m, s.support).includes("● third: and this?"));
    await m.submit("/archive next");
    await until("the next one", () => name() === "third");
    await until("it's archived", () => !m.conversation(s.store.findThread(s.support, "first")!));
    await back("first");
    assert.equal(m.conversation()!.archived, true); // looking doesn't reopen it
    await back("second");
    m.open(s.store.getChannelByName("general")!);
    await m.submit("/next");
    assert.match((m.notices.get(m.current!) ?? []).map((n) => n.text).join(), /is for channels where/);
  } finally {
    c?.ws.close();
    await s.stop();
  }
});

test("put away or read at the connector's side: archived, reopened and read here, once, and never what someone still wants", async () => {
  const s = await setup();
  try {
    await s.api("PUT", "", DESCRIBE);
    await s.attach(s.support);
    await s.jane("m1", "Hello?");
    await s.jane("m2", "Anyone?");
    await s.jane("m3", "Other", { thread: { ref: "t2", title: "Other" } });
    const [t1, t2] = ["t1", "t2"].map((ref) => s.store.db.prepare("SELECT conversation_id FROM connector_threads WHERE ref = ?").pluck().get(ref) as number);
    const posted = async () => (await s.api("GET", `/messages?channel=${s.support}`)).body.messages.map((m: any) => ({ ...m, at: typeof m.at }));
    const sync = async (messages: object[]) => (await s.api("POST", "/messages/sync", { channel: s.support, messages })).body.changed;
    const seen = (id: number) => (s.store.db.prepare("SELECT user_id FROM connector_seen WHERE conversation_id = ? ORDER BY user_id").pluck().all(id) as number[]);

    assert.deepEqual(await posted(), [
      { ref: "m3", thread: "t2", at: "string" },
      { ref: "m2", thread: "t1", at: "string" },
      { ref: "m1", thread: "t1", at: "string" },
    ]);

    // Read there: for everyone here, once
    assert.equal(await sync([{ ref: "m1", read: true }, { ref: "m2", read: true }, { ref: "nope", read: true }]), 1);
    assert.deepEqual(seen(t1), [s.al, s.mary]);
    assert.equal(await sync([{ ref: "m1", read: true }, { ref: "m2", read: true }]), 0);
    assert.equal(await sync([{ ref: "m2", read: false }]), 1);
    assert.deepEqual(seen(t1), []);
    // Done from here: only noted
    assert.equal(await sync([{ ref: "m3", read: true, here: true }]), 0);
    assert.deepEqual(seen(t2), []);
    assert.deepEqual((await posted())[0], { ref: "m3", thread: "t2", at: "string", read: true });

    // Put away: only when all of it is, as far as the connector said
    assert.equal(await sync([{ ref: "m1", gone: true }, { ref: "m2", gone: false }]), 0);
    assert.equal(s.store.isArchived(t1), false);
    assert.equal(await sync([{ ref: "m2", gone: true }]), 1);
    assert.equal(s.store.isArchived(t1), true);
    assert.equal(await sync([{ ref: "m2", gone: false }]), 1);
    assert.equal(s.store.isArchived(t1), false);
    // Pinned or someone's: it stays
    await s.api("POST", "/threads", { channel: s.support, ref: "t2", pinned: true });
    assert.equal(await sync([{ ref: "m3", gone: true }]), 0);
    assert.equal(s.store.isArchived(t2), false);

    for (const bad of [{ messages: "x" }, { messages: [{ ref: "m1", gone: "yes" }] }, { messages: [5] }, { messages: Array(501).fill({ ref: "m1" }) }])
      assert.equal((await s.api("POST", "/messages/sync", { channel: s.support, ...bad })).status, 400, JSON.stringify(bad).slice(0, 60));
    const other = s.channel("other");
    assert.ok((await s.api("GET", `/messages?channel=${other}`)).status >= 400);
  } finally {
    await s.stop();
  }
});
