import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
// Bots: what they may see and do, and the library (devx/bot) against a real server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "devx/web";
import { Bot, splitText, type BotMessage } from "devx/bot";
import { call, connect, start } from "./testkit.js";
import { Store, StoreError } from "./store.js";

async function setup() {
  const s = await start();
  const user = (name: string, admin = false) => {
    const { user } = s.store.createUser(name, { admin });
    return { id: user.id, token: s.store.createDevice(user.id, "t").token };
  };
  const bryan = user("bryan", true);
  const mary = user("mary");
  const made = await call(s.base, "POST", "/api/admin/bots", { username: "@Helper" }, bryan.token);
  assert.equal(made.status, 200);
  const helper = { id: s.store.getUserByName("helper")!.id, token: made.body.token as string };
  const a = connect(s.base, bryan.token);
  await a.next("hello");
  return { ...s, bryan, mary, helper, a, general: s.store.getChannelByName("general")! };
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), "timed out");
};

test("a bot only gets what mentions it, everywhere: live, history, catch-up, search", async () => {
  const { store, base, bryan, mary, helper, a, general, stop } = await setup();
  try {
    assert.deepEqual(store.listConversations(helper.id), []); // not even #general
    store.addMessage(general, mary.id, "@helper before it joined");
    const b = connect(base, helper.token);
    const hello = await b.next("hello");
    assert.equal(hello.user.bot, true);
    assert.deepEqual(hello.users, []);
    await new Promise((r) => setTimeout(r, 5));

    a.send({ type: "invite", conversationId: general, usernames: ["helper"] });
    assert.equal((await b.next("conversation")).conversation.id, general);
    assert.match((await a.next("msg")).message.body, /helper \(a bot: it gets the messages that mention @helper\)/);
    const say = (body: string) => a.send({ type: "send", conversationId: general, body });
    say("secret plans");
    say("@helperx and helper, not it");
    say("hey @Helper, plans?");
    assert.equal((await b.next("msg")).message.body, "hey @Helper, plans?");

    const bodies = async (who = helper.token) => (await call(base, "GET", `/api/conversations/${general}/messages`, undefined, who)).body.messages.map((m: any) => m.body);
    const search = async (q: string) => (await call(base, "GET", `/api/search?q=${q}`, undefined, helper.token)).body.hits.length;
    assert.deepEqual(await bodies(), ["hey @Helper, plans?"]);
    assert.equal((await bodies(bryan.token)).length, 5);
    assert.equal(await search("secret"), 0);
    assert.equal(await search("plans"), 1);
    b.send({ type: "catchup", conversations: [{ conversationId: general, after: 0 }] });
    assert.deepEqual((await b.next("history")).messages.map((m) => m.body), ["hey @Helper, plans?"]);

    // An edit that adds the mention reaches it; other edits don't, also on catch-up.
    const plain = store.addMessage(general, bryan.id, "typo");
    a.send({ type: "edit", messageId: plain.id, body: "still private" });
    a.send({ type: "edit", messageId: plain.id, body: "@helper fixed" });
    assert.equal((await b.next("msg")).message.body, "@helper fixed");
    const other = store.addMessage(general, bryan.id, "x");
    store.editMessage(other.id, "edited, private");
    b.send({ type: "catchup", conversations: [{ conversationId: general, after: other.id }] });
    assert.equal((await b.next("msg")).message.id, plain.id);

    // Everything, only from when an admin allows it.
    const access = (all: boolean, token = bryan.token) => call(base, "POST", "/api/admin/bots/helper/access", { conversationId: general, all }, token);
    assert.equal((await access(true, mary.token)).status, 403);
    assert.equal((await access(true)).status, 200);
    say("now you see me");
    assert.equal((await b.next("msg")).message.body, "now you see me");
    assert.deepEqual((await bodies()).includes("secret plans"), false);
    assert.equal(store.history(general).messages.some((m) => m.kind === "system" && /read every message/.test(m.body)), true);
    assert.equal((await access(false)).status, 200);
    say("private again");
    b.send({ type: "ping" });
    await b.next("pong");
    assert.equal(b.drain().some((m) => m.type === "msg"), false);

    // A dm: everything. Presence and typing of people stay out of it.
    a.send({ type: "dm", username: "helper" });
    const dm = (await b.next("conversation")).conversation.id;
    a.send({ type: "typing", conversationId: dm });
    a.send({ type: "send", conversationId: dm, body: "no mention needed" });
    assert.equal((await b.next("msg")).message.body, "no mention needed");
    assert.equal(b.drain().length, 0);

    // Any member can take it out.
    const path = `/api/conversations/${general}/bots/`;
    assert.equal((await call(base, "DELETE", `${path}bryan`, undefined, mary.token)).status, 404); // not for people
    assert.equal((await call(base, "DELETE", `${path}helper`, undefined, mary.token)).status, 200);
    assert.equal((await b.next("removed")).conversationId, general);
    assert.equal((await call(base, "GET", `/api/conversations/${general}/messages`, undefined, helper.token)).status, 404);
    b.ws.close();
  } finally {
    a.ws.close();
    await stop();
  }
});

test("bots never hear each other, can't do what people do, and can't flood", async () => {
  const { store, base, bryan, helper, a, general, stop } = await setup();
  try {
    const { user: other, token: otherToken } = store.createBot("other");
    for (const id of [helper.id, other.id]) {
      store.addMember(general, id);
      store.setReadsAll(general, id, true);
    }
    const b = connect(base, helper.token);
    const c = connect(base, otherToken);
    assert.deepEqual((await b.next("hello")).users.map((u) => u.username), ["bryan", "helper", "mary", "other"]);
    await c.next("hello");
    b.send({ type: "send", conversationId: general, body: "@other hello" });
    await a.next("msg");
    await b.next("msg"); // its own
    c.send({ type: "ping" });
    await c.next("pong");
    assert.equal(c.drain().length, 0);
    assert.equal(store.history(general, { bot: other.id }).messages.length, 0);

    for (const m of [{ type: "dm", username: "bryan" }, { type: "join", name: "new" }, { type: "group", name: "g", usernames: [] }, { type: "invite", conversationId: general, usernames: ["mary"] }, { type: "topic", conversationId: general, topic: "x" }, { type: "delete", messageId: 1 }]) {
      b.send(m);
      assert.match((await b.next("error")).message, /Bots can't/);
    }
    for (const [method, p] of [["GET", "/api/keys"], ["GET", "/api/devices"], ["GET", "/api/admin/users"], ["GET", "/api/admin/bots"], ["GET", "/api/gifs?q=x"]] as const)
      assert.equal((await call(base, method, p, undefined, helper.token)).status, 403, p);
    store.createChannel("finance", bryan.id);
    assert.deepEqual((await call(base, "GET", "/api/channels", undefined, helper.token)).body.channels.map((x: any) => x.name), ["general"]);

    // The account itself: no password, SSO, keys or admin rights.
    for (const f of [() => store.setAdmin(helper.id, true), () => store.resetUser(helper.id), () => store.setSso(helper.id, "https://id", "x"), () => store.addSshKey(helper.id, { name: "k", algo: "a", publicKey: "p", fingerprint: "f" })]) assert.throws(f, StoreError);
    const admin = (method: string, p: string, body?: unknown) => call(base, method, p, body, bryan.token);
    assert.equal((await admin("POST", "/api/admin/users/helper/promote")).status, 409);
    assert.equal((await admin("POST", "/api/admin/bots", { username: "bryan" })).status, 409);
    assert.deepEqual((await admin("GET", "/api/admin/users")).body.users.map((u: any) => u.username), ["bryan", "mary"]);
    assert.equal((await call(base, "POST", "/api/login", { username: "helper", secret: "x", deviceName: "x" })).status, 401);

    // One posted already; the limit is 30 a minute, whichever way.
    const post = () => call(base, "POST", `/api/conversations/${general}/messages`, { body: "spam" }, helper.token);
    for (let i = 0; i < 29; i++) assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 429);
    b.send({ type: "send", conversationId: general, body: "spam" });
    assert.match((await b.next("error")).message, /Too many/);
    assert.equal((await fetch(`${base}/upload?conversation=${general}&name=a.txt`, { method: "POST", headers: { authorization: `Bearer ${helper.token}` }, body: "x" })).status, 429);

    // A new token ends the old one; deleting removes it for everyone.
    assert.deepEqual((await admin("GET", "/api/admin/bots")).body.bots.map((x: any) => [x.username, x.presence, x.conversations, x.readsAll]), [["helper", "online", 1, 1], ["other", "online", 1, 1]]);
    const closed = new Promise<number>((r) => b.ws.on("close", r));
    const fresh = (await admin("POST", "/api/admin/bots/helper/token")).body.token;
    assert.equal(await closed, 4001);
    assert.equal((await call(base, "GET", "/api/me", undefined, helper.token)).status, 401);
    assert.equal((await call(base, "GET", "/api/me", undefined, fresh)).status, 200);
    assert.equal((await admin("DELETE", "/api/admin/bots/mary")).status, 404);
    assert.equal((await admin("DELETE", "/api/admin/bots/helper")).status, 200);
    assert.equal((await a.next("userRemoved")).username, "helper");
    c.ws.close();
  } finally {
    a.ws.close();
    await stop();
  }
});

test("library: replies in order, strips its name, reports errors, and answers what it missed", async () => {
  const { store, base, mary, bryan, helper, a, general, stop } = await setup();
  const logs: string[] = [];
  const got: string[] = [];
  const make = (catchUpMinutes?: number) =>
    new Bot({ token: helper.token, serverUrl: base, catchUpMinutes, log: (t) => logs.push(t) }).onMessage(async (m: BotMessage) => {
      got.push(`${m.where} ${m.from}: ${m.text}`);
      if (m.text === "crash") throw new Error("boom");
      if (m.text === "slow") await new Promise((r) => setTimeout(r, 60));
      if (m.text === "history") return m.reply((await m.history()).map((h) => `${h.mine ? "me" : h.from}=${h.text}`).join("|"));
      await m.reply(`echo ${m.text}`);
    });
  const bodies = () => store.history(general).messages.filter((m) => m.kind === "text").map((m) => `${m.username}: ${m.body}`);
  try {
    store.addMember(general, helper.id);
    await new Promise((r) => setTimeout(r, 5));
    let bot = make();
    await bot.start();
    assert.equal(bot.name, "helper");
    for (const t of ["@helper: slow", "@helper quick", "hidden", "thanks @helper"]) a.send({ type: "send", conversationId: general, body: t });
    assert.equal((await a.next("typing")).username, "helper");
    await until(() => bodies().length === 7);
    assert.deepEqual(got.splice(0), ["#general bryan: slow", "#general bryan: quick", "#general bryan: thanks @helper"]);
    assert.deepEqual(bodies().filter((b) => b.startsWith("helper")), ["helper: echo slow", "helper: echo quick", "helper: echo thanks @helper"]);

    a.send({ type: "send", conversationId: general, body: "@helper crash" });
    await until(() => bodies().at(-1)!.includes("something went wrong"));
    assert.ok(logs.some((l) => l.includes("boom")));
    await bot.send("#general", "unasked");
    await assert.rejects(bot.send("#nope", "x"), /isn't in #nope/);
    assert.equal(bodies().at(-1), "helper: unasked");
    await bot.stop();
    got.length = 0;

    // Off for a while: only what's recent, in order, once.
    const old = store.addMessage(general, mary.id, "@helper ancient");
    store.db.prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 2 * 3_600_000).toISOString(), old.id);
    store.db.prepare("UPDATE members SET joined_at = '2020'").run();
    for (let i = 0; i < 205; i++) store.addMessage(general, mary.id, `@helper ${i}`); // more than one catch-up page
    const dm = store.getOrCreateDm(bryan.id, helper.id).id;
    store.addMessage(dm, bryan.id, "missed you");
    const seen: string[] = [];
    bot = new Bot({ token: helper.token, serverUrl: base, log: () => {} }).onMessage((m) => void seen.push(m.text));
    await bot.start();
    await until(() => seen.length >= 206);
    assert.deepEqual(seen.filter((t) => /^\d/.test(t)), Array.from({ length: 205 }, (_, i) => String(i)));
    assert.ok(seen.includes("missed you") && !seen.includes("ancient"));
    await bot.stop();
    bot = make();
    await bot.start();
    a.send({ type: "send", conversationId: dm, body: "history" });
    await until(() => got.length === 1);
    await bot.stop(); // waits for the answer
    assert.deepEqual(got, ["@bryan bryan: history"]); // nothing twice after a restart
    assert.equal(store.history(dm).messages.at(-1)!.body, "bryan=missed you|bryan=history");

    store.newBotToken(helper.id);
    await assert.rejects(make().start(), /refused the token/);
  } finally {
    a.ws.close();
    await stop();
  }
});

test("long answers are split at line breaks and spaces", () => {
  assert.deepEqual(splitText("  hi \n"), ["hi"]);
  assert.deepEqual(splitText("   "), []);
  assert.deepEqual(splitText("aaaa bbbb\ncccc", 10), ["aaaa bbbb", "cccc"]);
  assert.deepEqual(splitText("aaaa bbbb cccc", 10), ["aaaa bbbb", "cccc"]);
  assert.deepEqual(splitText("x".repeat(25), 10).map((s) => s.length), [10, 10, 5]);
  assert.equal(splitText("x" + "😀".repeat(10), 10).join(""), "x" + "😀".repeat(10));
  assert.ok(splitText("x" + "😀".repeat(10), 10).every((s) => encodeURIComponent(s)));
});

test("threads: own messages, followers, mentions bring people and bots in, archive and reopen", async () => {
  const { store, base, bryan, mary, helper, a, general, stop } = await setup();
  const m = connect(base, mary.token);
  const b = connect(base, helper.token);
  try {
    await m.next("hello");
    await b.next("hello");
    a.send({ type: "invite", conversationId: general, usernames: ["helper"] });
    await b.next("conversation");
    const start = async (name: string) => {
      a.send({ type: "thread", conversationId: general, name });
      for (;;) {
        const c = await a.next("conversation");
        if (c.open) return c.conversation;
      }
    };
    const t = await start(" Fix the NVR ");
    assert.deepEqual([t.name, t.type, t.parentId, t.members], ["Fix the NVR", "group", general, ["bryan"]]);
    assert.equal((await start("fix the nvr")).id, t.id); // opens it, any case
    const say = (body: string, c = a, id = t.id) => c.send({ type: "send", conversationId: id, body });

    // The channel gets a note; only followers get the rest, and others can't post without joining.
    const ping = async (c: typeof a) => (c.send({ type: "ping" }), await c.next("pong"), c.drain());
    say("first");
    await ping(a);
    assert.deepEqual((await ping(m)).filter((x) => x.type === "msg").map((x) => (x as any).message.body), ["bryan added helper (a bot: it gets the messages that mention @helper)", "bryan started a thread: Fix the NVR   (see /threads)"]);
    say("x", m);
    await m.next("error");
    assert.deepEqual((await ping(b)).filter((x) => x.type !== "conversation"), []);

    // One mention brings the bot in, and from then on it gets everything, but not what came before.
    say("@helper is it up?");
    assert.equal((await b.next("conversation")).conversation.parentId, general);
    assert.equal((await b.next("msg")).message.body, "@helper is it up?");
    say("and the cameras?");
    assert.equal((await b.next("msg")).message.body, "and the cameras?");
    assert.deepEqual((await call(base, "GET", `/api/conversations/${t.id}/messages`, undefined, helper.token)).body.messages.map((x: any) => x.body), ["@helper is it up?", "and the cameras?"]);
    say("no mention", a, general);
    assert.equal((await ping(b)).some((x) => x.type === "msg"), false);
    assert.equal((await call(base, "POST", "/api/admin/bots/helper/access", { conversationId: t.id, all: true }, bryan.token)).status, 400);

    // Archived: out of the list, still in search; an answer reopens it, unread.
    a.send({ type: "read", conversationId: t.id, messageId: store.getConversation(t.id, bryan.id)!.lastMessageId });
    a.send({ type: "archive", conversationId: general });
    assert.match((await a.next("error")).message, /Only threads/);
    a.send({ type: "archive", conversationId: t.id });
    await ping(a);
    assert.equal(store.listConversations(bryan.id).some((c) => c.id === t.id), false);
    assert.equal(store.search(bryan.id, "cameras").length, 1);
    assert.deepEqual((await call(base, "GET", `/api/conversations/${general}/threads`, undefined, mary.token)).body.threads.map((x: any) => [x.name, x.archived, x.messages, x.joined, x.members]), [["Fix the NVR", true, 3, false, ["bryan", "helper"]]]);
    assert.equal((await call(base, "GET", `/api/conversations/${general}/threads`, undefined, helper.token)).status, 403);
    assert.equal((await call(base, "POST", `/api/conversations/${t.id}/messages`, { body: "done @mary" }, helper.token)).status, 200);
    const back = (await a.next("conversation")).conversation;
    assert.deepEqual([back.id, back.archived], [t.id, undefined]);
    assert.equal(store.listConversations(bryan.id).find((c) => c.id === t.id)!.unread, 1);
    assert.ok(store.getConversation(t.id, mary.id)!.unread >= 1); // mentioned, so it shows up with the message unread

    // "All messages" in the channel covers new threads and the open ones it isn't in.
    const t2 = await start("other");
    await call(base, "POST", "/api/admin/bots/helper/access", { conversationId: general, all: true }, bryan.token);
    const t3 = await start("third");
    assert.ok(store.isMember(t2.id, helper.id) && store.isMember(t3.id, helper.id));
    assert.deepEqual(store.listBots().map((x) => [x.conversations, x.readsAll]), [[1, 1]]);

    // Leaving the channel (or being taken out) leaves its threads too.
    assert.equal((await call(base, "DELETE", `/api/conversations/${general}/bots/helper`, undefined, mary.token)).status, 200);
    for (const id of [t.id, t2.id, t3.id]) assert.equal(store.isMember(id, helper.id), false);
    a.send({ type: "invite", conversationId: t.id, usernames: ["helper"] });
    assert.match((await a.next("error")).message, /Invite them there first/);
    a.send({ type: "thread", conversationId: t.id, name: "nested" });
    assert.match((await a.next("error")).message, /channels and groups/);

    // A private group's threads are only for its members.
    const g = store.createGroup("private", bryan.id, []);
    store.createThread(g, "hush", bryan.id, []);
    m.send({ type: "thread", conversationId: g, name: "hush" });
    assert.match((await m.next("error")).message, /Not a member/);
    assert.equal((await call(base, "GET", `/api/conversations/${g}/threads`, undefined, mary.token)).status, 404);
  } finally {
    for (const c of [a, b, m]) c.ws.close();
    await stop();
  }
});

test("live output: people in the conversation see it, nobody else, and nothing is saved", async () => {
  const { base, store, bryan, mary, helper, a, general, stop } = await setup();
  const m = connect(base, mary.token);
  const bot = new Bot({ token: helper.token, serverUrl: base, log: () => {} });
  try {
    await m.next("hello");
    bot.onMessage(async (msg) => {
      for (const t of ["Let me", "Let me see", "Let me see the logs"]) msg.progress(t);
      await new Promise((r) => setTimeout(r, 600));
      msg.progress("x".repeat(5000));
      await new Promise((r) => setTimeout(r, 100));
      msg.progress("never sent: the answer comes first");
      if (msg.text !== "quiet") await msg.reply("done");
    });
    await bot.start();
    a.send({ type: "dm", username: "helper" });
    const dm = (await a.next("conversation")).conversation.id;
    const until = async (type: "msg" | "progress", done: (x: any) => boolean) => {
      const seen: any[] = [];
      for (;;) {
        const x = (await a.next(type)) as any;
        seen.push(x);
        if (done(x)) return seen;
      }
    };
    a.send({ type: "send", conversationId: dm, body: "go" });
    const live = await until("progress", (x) => x.text.startsWith("xxx"));
    assert.deepEqual(live.map((x) => [x.conversationId, x.username, x.text.length > 50 ? x.text.length : x.text]).slice(-2), [[dm, "helper", "Let me see the logs"], [dm, "helper", 4000]]);
    await until("msg", (x) => x.message.body === "done");
    a.send({ type: "send", conversationId: dm, body: "quiet" });
    await until("progress", (x) => x.text === ""); // no answer: taken away

    assert.deepEqual(store.history(dm, {}).messages.map((x) => x.body), ["go", "done", "quiet"]);
    m.send({ type: "progress", conversationId: general, text: "I'm no bot" });
    assert.match((await m.next("error")).message, /Only bots/);
    assert.deepEqual(m.drain().filter((x) => x.type === "progress"), []);
    void bryan;
  } finally {
    await bot.stop();
    m.ws.close();
    await stop();
  }
});

test("alone with a bot it reads everything; not once someone else is there, and never what others wrote before", async () => {
  const { store, base, bryan, mary, helper, a, stop } = await setup();
  const m = connect(base, mary.token);
  try {
    await m.next("hello");
    a.send({ type: "join", name: "hermes" });
    const id = (await a.next("conversation")).conversation.id;
    const ping = async (c: typeof a) => (c.send({ type: "ping" }), await c.next("pong"), c.drain());
    const say = async (body: string, c = a) => (c.send({ type: "send", conversationId: id, body }), await ping(c));
    const sees = () => store.history(id, { bot: helper.id }).messages.map((x) => x.body);
    const last = () => store.history(id).messages.at(-1)!.body;
    const conv = () => store.getConversation(id, bryan.id)!;

    await say("before the bot");
    a.send({ type: "invite", conversationId: id, usernames: ["helper"] });
    await ping(a);
    assert.match(last(), /helper \(a bot: it gets every message while only one person is here\)/);
    await say("one");
    assert.deepEqual(sees(), ["one"]);
    assert.deepEqual([conv().bots, conv().botsRead], [undefined, true]);

    m.send({ type: "join", name: "hermes" });
    await ping(m);
    assert.match(last(), /More than one person is here now, so helper \(a bot\) only gets messages with @helper.*\/channels set bots$/);
    await say("secret", m);
    await say("@helper hi", m);
    assert.deepEqual(sees(), ["@helper hi"]);
    assert.equal(conv().botsRead, undefined);

    m.send({ type: "leave", conversationId: id });
    await ping(m);
    assert.match(last(), /Only one person is here now, so helper \(a bot\) gets every message/);
    await say("two");
    assert.deepEqual(sees(), ["@helper hi", "two"]); // not mary's secret

    // Deleting an account counts as leaving too.
    const joe = store.createUser("joe").user;
    store.addMember(id, joe.id);
    assert.equal(store.readsAll(id, helper.id), false);
    store.deleteUser(joe.id);
    assert.equal(store.readsAll(id, helper.id), true);
  } finally {
    m.ws.close();
    a.ws.close();
    await stop();
  }
});

test("/channels set bots: all, mentions and auto, also for bots that come later; admins only", async () => {
  const { store, base, bryan, mary, helper, a, general, stop } = await setup();
  try {
    const other = store.createBot("other").user;
    const set = async (mode: unknown, id = general, token = bryan.token) => (await call(base, "POST", `/api/admin/conversations/${id}/bots`, { mode }, token)).status;
    const last = () => store.history(general).messages.at(-1)!.body;
    store.addMember(general, helper.id);
    assert.equal(store.readsAll(general, helper.id), false); // bryan and mary
    assert.deepEqual([await set("all", general, mary.token), await set("all", general, helper.token), await set("some"), await set("all", 999)], [403, 403, 400, 404]);

    const thread = store.createThread(general, "t", bryan.id, []);
    assert.equal(await set("all"), 200);
    assert.equal(last(), "bryan lets bots read every message here from now on");
    store.addMember(general, other.id);
    assert.deepEqual([store.readsAll(general, helper.id), store.readsAll(general, other.id), store.isMember(thread, helper.id)], [true, true, true]);
    assert.equal(store.getConversation(general, mary.id)!.bots, "all");
    assert.equal(await set("all", thread), 400);
    const notes = store.history(general).messages.length;
    assert.equal(await set("all"), 200); // nothing new to tell
    assert.equal(store.history(general).messages.length, notes);
    const one = (all: boolean) => call(base, "POST", "/api/admin/bots/helper/access", { conversationId: general, all }, bryan.token);
    assert.match((await one(false)).body.error, /still gets every message.*\/channels set bots mentions/);

    assert.equal(await set("auto"), 200);
    assert.deepEqual(store.botsReadingAll(general), []);
    assert.equal((await one(true)).status, 200); // the older way: one bot
    assert.deepEqual(store.botsReadingAll(general), [helper.id]);
    assert.equal(await set("mentions"), 200);
    assert.deepEqual(store.botsReadingAll(general), []);
    store.removeMember(general, mary.id);
    assert.deepEqual(store.botsReadingAll(general), []); // chosen, so being alone doesn't matter
    assert.equal(await set("auto"), 200);
    assert.deepEqual(store.botsReadingAll(general).sort(), [helper.id, other.id].sort());
  } finally {
    a.ws.close();
    await stop();
  }
});

test("updating an existing database: bots keep what they read, and those alone with someone read everything from now on", () => {
  const dir = mkdtempSync(join(tmpdir(), "devx-"));
  const file = join(dir, "x.sqlite");
  try {
    let s = new Store(file);
    const [al, mo] = ["al", "mo"].map((u) => s.createUser(u).user.id) as [number, number];
    const bot = s.createBot("helper").user.id;
    const [solo, both, allowed] = ["solo", "both", "allowed"].map((c) => s.createChannel(c, al)) as [number, number, number];
    for (const c of [both, allowed]) s.addMember(c, mo);
    for (const c of [solo, both, allowed]) s.addMember(c, bot);
    s.setReadsAll(allowed, bot, true);
    s.addMessage(solo, al, "old");
    s.close();
    const db = new Database(file);
    db.exec(`UPDATE members SET reads_all_from = NULL WHERE conversation_id = ${solo}; ALTER TABLE conversations DROP COLUMN bot_mode; ALTER TABLE conversations DROP COLUMN cleared_to; ALTER TABLE members DROP COLUMN reads_all_set;
      ALTER TABLE members DROP COLUMN passing; DROP TABLE connector_seen; ALTER TABLE messages DROP COLUMN team; DROP TABLE connector_plain_ok; DROP TABLE themes; DROP TABLE connector_events; DROP TABLE connector_refs; DROP TABLE connector_threads; DROP TABLE connector_settings; DROP TABLE connector_channels; DROP TABLE connectors; ALTER TABLE users DROP COLUMN is_connector;
      DROP INDEX messages_thread; ALTER TABLE messages DROP COLUMN outside; ALTER TABLE messages DROP COLUMN out; ALTER TABLE messages DROP COLUMN thread_id;
      DROP TABLE settings; ALTER TABLE users DROP COLUMN servers; ALTER TABLE users DROP COLUMN keys; DROP TABLE plugin_access_users; DROP TABLE plugin_access; DROP TABLE plugin_settings; DROP TABLE plugin_versions; DROP TABLE plugin_repos; DROP INDEX messages_links; ALTER TABLE messages DROP COLUMN links; ALTER TABLE messages DROP COLUMN links_from; ALTER TABLE messages DROP COLUMN plugin; DROP TABLE plugin_things; DROP TABLE plugins; ALTER TABLE users DROP COLUMN sso_issuer; ALTER TABLE devices DROP COLUMN sso_verified; ALTER TABLE ssh_keys DROP COLUMN sso_verified; PRAGMA user_version = 5`);
    db.close();
    s = new Store(file);
    assert.deepEqual([solo, both, allowed].map((c) => s.readsAll(c, bot)), [true, false, true]);
    s.addMessage(solo, al, "new");
    assert.deepEqual(s.history(solo, { bot }).messages.map((x) => x.body), ["new"]);
    const joe = s.createUser("joe").user.id;
    for (const c of [solo, allowed]) s.addMember(c, joe);
    assert.deepEqual([solo, both, allowed].map((c) => s.readsAll(c, bot)), [false, false, true]);
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an answer that can't be posted is tried again, and posted once", async () => {
  const { base, store, helper, a, stop } = await setup();
  const bot = new Bot({ token: helper.token, serverUrl: base, log: () => {} });
  try {
    const post = bot.api.post.bind(bot.api);
    let tries = 0;
    bot.api.post = async (...args) => {
      tries++;
      if (tries === 1) throw new ApiError(0, "down"); // never arrived
      const r = await post(...args);
      if (tries === 2) throw new ApiError(0, "down"); // arrived, but the bot doesn't know
      return r;
    };
    bot.onMessage((msg) => msg.reply("done"));
    await bot.start();
    a.send({ type: "dm", username: "helper" });
    const dm = (await a.next("conversation")).conversation.id;
    a.send({ type: "send", conversationId: dm, body: "go" });
    for (let i = 0; i < 100 && tries < 3; i++) await new Promise((r) => setTimeout(r, 60));
    await bot.stop();
    assert.equal(tries, 3);
    assert.deepEqual(store.history(dm).messages.map((x) => x.body), ["go", "done"]);
  } finally {
    await bot.stop();
    a.ws.close();
    await stop();
  }
});
