// The client with two real servers at once, on a screen that only exists here.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { Hub, runChat } from "devx/embed";
import { hashPassword } from "./auth.js";
import { call, start } from "./testkit.js";

const until = async (what: string, f: () => unknown) => {
  for (let i = 0; i < 300; i++) {
    if (f()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never: ${what}`);
};

async function two() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-"));
  const file = path.join(dir, "config.json");
  process.env.DEVX_CONFIG = file;
  const [work, home] = [await start(), await start()];
  const people = (s: typeof work, names: string[]) => names.map((n) => s.store.createUser(n, { admin: n === "bryan" }));
  const [bw] = people(work, ["bryan", "mary", "zoe"]);
  const [bh, alex] = people(home, ["bryan", "alex"]);
  const login = (s: typeof work, id: number) => ({ serverUrl: s.base, token: s.store.createDevice(id, "pc").token, username: "bryan" });
  const config = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const write = (c: object) => fs.writeFileSync(file, JSON.stringify(c));
  const w = login(work, bw!.user.id);
  const h = login(home, bh!.user.id);
  const names = { [work.base]: "work", [home.base]: "home" };
  return {
    work, home, config, write, names, w, h, alex: alex!,
    both: { ...w, servers: [h], names, lastServer: work.base },
    post: (s: typeof work, from: string, text: string) => {
      const u = s.store.getUserByName(from)!;
      return call(s.base, "POST", "/api/conversations/1/messages", { body: text }, s.store.createDevice(u.id, "x").token);
    },
    stop: async () => {
      await Promise.all([work.stop(), home.stop()]);
      delete process.env.DEVX_CONFIG;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const quiet = { localFiles: false, clipboard: false };

test("two servers at once: live on both, and whatever is typed goes to the open one only", async () => {
  const t = await two();
  const notes: string[] = [];
  t.write(t.both);
  const hub = new Hub({ notify: (title) => notes.push(title), model: quiet, deviceName: "pc" });
  try {
    hub.start();
    const [work, home] = hub.sessions as [(typeof hub.sessions)[0], (typeof hub.sessions)[0]];
    assert.deepEqual([work.name, home.name, hub.active?.name, hub.all], ["work", "home", "work", true]);
    const body = (s: typeof work) => (s.chat?.model.messages.get(1) ?? []).filter((m) => m.kind === "text").map((m) => m.body);
    await until("both are online", () => [work, home].every((s) => s.chat?.model.me && s.chat.model.messages.has(1)));

    await work.chat!.model.submit("for work");
    await until("it's posted", () => body(work).length === 1);
    assert.equal(body(home).length, 0);
    assert.equal((t.home.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind = 'text'").get() as { n: number }).n, 0);

    // A message on the other one: unread there, with its name in the notification
    assert.equal((await t.post(t.home, "alex", "hey @bryan")).status, 200);
    await until("it's unread", () => hub.unread(home) === 1);
    assert.ok(notes.some((n) => n.startsWith("home · ")), notes.join());
    assert.equal(hub.unread(work), 0);

    // Its admin commands are its own, too: a user made here isn't there
    await work.chat!.model.submit("/users create newbie");
    await until("made", () => t.work.store.getUserByName("newbie"));
    assert.equal(t.home.store.getUserByName("newbie"), null);

    // Tab goes through both servers, F10 to the next one, and what was open is read
    const names = hub.order().map((x) => `${x.session.name}:${x.c.name}`);
    assert.deepEqual(names, ["work:general", "home:general"]);
    hub.cycle(1);
    assert.equal(hub.active, home);
    await until("read", () => hub.unread(home) === 0);
    assert.equal(t.config().lastServer, t.home.base);
    hub.next();
    assert.equal(hub.active, work);
    hub.goTo(1);
    assert.equal(hub.active, home);
    hub.toggleAll();
    assert.deepEqual([hub.shown.length, hub.order().length, t.config().allServers], [1, 1, false]);
    hub.cycle(1);
    assert.equal(hub.active, home, "with one server in the sidebar, Tab stays there");

    // In the sidebar, Tab goes on to the people without a private chat, and makes none
    const seen: string[] = [];
    let at = hub.cycleAll(1, null);
    for (; at && seen.length < 9; at = hub.cycleAll(1, at)) seen.push(at.name);
    assert.ok(seen.includes("alex"), seen.join());
    assert.deepEqual([at, hub.active, home.chat!.model.current], [null, home, 1], "then back to the first conversation");
    assert.equal(hub.cycleAll(-1, null)?.name, seen.at(-1), "and backwards");
    assert.equal(hub.cycleAll(-1, { session: home, name: seen[0]! }), null);
    assert.ok(!home.chat!.model.convs.some((c) => c.type === "dm"));

    // The theme is this device's
    await home.chat!.model.submit("/theme amber");
    assert.deepEqual([hub.theme, work.chat!.model.theme, t.config().theme], ["amber", "amber", "amber"]);

    // One made on a server: kept with its colors, used on the other server too, and changed when it changes there
    await home.chat!.model.submit("/themes create dusk nord title=#112233");
    assert.deepEqual([hub.colors.title, t.config().theme, t.config().themeColors?.from], ["#112233", "dusk", t.home.base]);
    hub.activate(work);
    assert.equal(hub.colors.title, "#112233");
    await home.chat!.model.submit("/themes set dusk title=#445566");
    await until("the new color", () => hub.colors.title === "#445566" && t.config().themeColors?.theme.title === "#445566");
    await home.chat!.model.submit("/themes delete dusk");
    assert.equal(hub.colors.title, "#445566"); // still on this device
    await home.chat!.model.submit("/theme amber");
    assert.equal(t.config().themeColors, undefined);
    hub.activate(home);

    // One server is gone: the other goes on
    await t.work.stop();
    await until("offline", () => work.chat!.model.conn.state === "offline");
    await home.chat!.model.submit("still here");
    await until("posted", () => body(home).includes("still here"));
  } finally {
    hub.close();
    await t.home.stop();
    delete process.env.DEVX_CONFIG;
  }
});

test("adding, signing in again, renaming and removing a server, all from the chat", async () => {
  const t = await two();
  const invite = t.home.store.createUser("guest").invite!;
  const hub = new Hub({ notify: () => {}, model: quiet, deviceName: "pc", suggested: t.work.base });
  try {
    hub.start(); // nothing known yet
    assert.equal(hub.signIn?.step, "server");
    hub.cancelSignIn();
    assert.ok(hub.signIn, "there's nowhere else to go");
    hub.close();

    t.write({ ...t.w, names: t.names });
    const chat = new Hub({ notify: () => {}, model: quiet, deviceName: "laptop" });
    chat.start();
    const model = chat.active!.chat!.model;
    await until("online", () => model.me);
    await model.submit(`/servers add ${t.home.base}`);
    await until("asks who", () => chat.signIn?.step === "username");
    chat.cancelSignIn();
    assert.equal(chat.signIn, null);
    assert.equal(chat.active!.name, "work");
    await model.submit(`/servers add ${t.home.base}`);
    await until("asks who", () => chat.signIn?.step === "username");
    const flow = chat.signIn!;
    await flow.submit("guest");
    await flow.submit(invite);
    await flow.submit("password1");
    await flow.submit("password1");
    assert.equal(chat.signIn, null);
    await until("in", () => chat.active!.serverUrl === t.home.base && chat.active!.chat?.model.me === "guest");
    assert.deepEqual(chat.sessions.map((s) => s.name), ["work", "home"]);
    const saved = t.config();
    assert.deepEqual([saved.serverUrl, saved.servers.length, saved.servers[0].username], [t.work.base, 1, "guest"]);

    // Adding it again just goes there
    chat.activate(chat.sessions[0]!);
    await model.submit(`/servers add ${t.home.base}`);
    await until("there", () => chat.active!.name === "home" && !chat.signIn);

    // Signed out from elsewhere: asks, but doesn't start anything by itself; the other server is fine
    const guest = t.home.store.getUserByName("guest")!;
    for (const d of t.home.store.listDevices(guest.id)) await fetch(`${t.home.base}/api/devices/${d.id}`, { method: "DELETE", headers: { authorization: `Bearer ${saved.servers[0].token}` } });
    await until("signed out", () => chat.sessions[1]!.chat === null);
    assert.equal((chat.signIn as { step: string } | null)?.step, "ready");
    chat.next();
    assert.deepEqual([chat.active!.name, chat.signIn], ["work", null]);

    await model.submit("/servers rename work office");
    assert.equal(chat.active!.name, "office");
    await model.submit("/servers remove home");
    assert.deepEqual([chat.sessions.length, t.config().servers.length], [1, 0]);
    await model.submit("/servers remove office");
    await until("asks for one", () => chat.signIn?.step === "server");
    assert.equal(t.config().token, undefined);
    chat.close();
  } finally {
    await t.stop();
  }
});

test("on screen: all servers or one, where you write, drafts that stay with their server, and the keys", async () => {
  const t = await two();
  t.write(t.both);
  for (const { id } of t.home.store.db.prepare("SELECT id FROM users").all() as { id: number }[]) t.home.store.changeKeys(id, "all", { F2: "/servers next" });
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 24 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  let frame = "";
  stdout.on("data", (d: Buffer) => (frame += d.toString("utf8")));
  // Only what changed is drawn, so a full frame comes from changing the size.
  const screen = async () => {
    await new Promise((r) => setTimeout(r, 120));
    frame = "";
    stdout.columns = stdout.columns === 110 ? 111 : 110;
    stdout.emit("resize");
    await new Promise((r) => setTimeout(r, 120));
    return frame.replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  };
  const press = async (k: string) => (stdin.write(k), new Promise((r) => setTimeout(r, 60)));
  const ac = new AbortController();
  const done = runChat({ stdin: stdin as never, stdout: stdout as never, notifications: "off", images: "off", localFiles: false, clipboard: false, remote: true, patchConsole: false, signal: ac.signal, version: "99.0.0", downloadedFrom: "http://devx.internal" });
  try {
    let s = "";
    for (let i = 0; i < 30 && !/1 # general[^]*2 # general/.test(s); i++) s = await screen();
    assert.match(s, /work[^]*1 # general[^]*@mary[^]*home[^]*2 # general[^]*@alex/);
    assert.match(s, /work > /);
    assert.match(s, /v99\.0\.0 from devx\.internal *$/m);
    await press("a secret plan for work");
    await press("\x1bOQ"); // F2 is free now
    assert.match(await screen(), /work > a secret plan[^]*F10 next server/);
    await press("\x1b[21~"); // F10
    s = await screen();
    assert.match(s, /home > /);
    assert.doesNotMatch(s, /secret plan/, "a draft never moves to another server");
    await press("\x1b[24~"); // F12
    s = await screen();
    assert.doesNotMatch(s, /@mary/);
    assert.match(s, /@alex/);
    await press("\x1b[[B"); // F2 on a Windows console: their own key for it on this server
    s = await screen();
    assert.match(s, /work > a secret plan for work/);
    await press("\x1b[24~"); // F12
    await press("\x10"); // Ctrl+P, then through the people of both servers
    for (let i = 0; i < 6; i++) await press("\x1b[B");
    await press("\r");
    s = await screen();
    assert.match(s, /home > [^]*/);
    await until("a dm with alex", () => t.home.store.db.prepare("SELECT 1 FROM conversations WHERE type = 'dm'").get());
    assert.equal(t.work.store.db.prepare("SELECT 1 FROM conversations WHERE type = 'dm'").get(), undefined);
  } finally {
    ac.abort();
    await done;
    await t.stop();
  }
});

test("/channels clear: every message, file and thread is gone, for everyone, also for who was away", async () => {
  const s = await start();
  const user = (n: string, admin = false) => s.store.createUser(n, { admin }).user.id;
  const token = (id: number) => s.store.createDevice(id, "pc").token;
  const [bryan, mary] = [user("bryan", true), user("mary")];
  const hubs = [bryan, mary].map((id) => new Hub({ only: { serverUrl: s.base, token: token(id) }, notify: () => {}, model: quiet }));
  const general = s.store.getChannelByName("general")!;
  const upload = async () => (await (await fetch(`${s.base}/upload?conversation=${general}&name=a.txt`, { method: "POST", headers: { authorization: `Bearer ${token(mary)}`, "content-type": "text/plain" }, body: "secret" })).json()) as { message: { file: { url: string } } };
  try {
    hubs.forEach((h) => h.start());
    const [b, m] = hubs.map((h) => h.sessions[0]!.chat!.model) as [ReturnType<typeof model>, ReturnType<typeof model>];
    await until("online", () => [b, m].every((x) => x.me && x.isLoaded(general)));
    const notes = (x: typeof b) => [...x.notices.values()].flat().map((n) => n.text).join("\n");
    for (let i = 0; i < 250; i++) s.store.addMessage(general, mary, `old ${i}`);
    const other = s.store.createChannel("it", bryan);
    s.store.addMessage(other, bryan, "old but elsewhere");
    const { message } = await upload();
    const file = s.base + new URL(message.file.url, s.base).pathname;
    assert.equal((await fetch(file)).status, 200);
    await m.submit("/threads create plans");
    await until("a thread", () => m.conversation()?.parentId === general);
    await m.submit("old in the thread");
    await until("posted", () => (m.messages.get(m.current!) ?? []).some((x) => x.body === "old in the thread"));
    await m.submit("/search old");
    assert.equal(m.results!.hits.length, 30);
    const size = s.store.channelSize(general);
    assert.deepEqual([size.files, size.threads], [1, 1]);

    await m.submit("/channels clear #general");
    assert.match(notes(m), /Only admins/);
    assert.equal((await call(s.base, "POST", `/api/admin/conversations/${general}/clear`, {}, token(mary))).status, 403);
    for (const line of ["/channels clear", "/channels clear nope", "/channels clear -y #general", "/channels clear #general", "/who", "/channels yes"]) await b.submit(line);
    assert.equal(s.store.channelSize(general).messages, size.messages, "another command takes the question back");
    assert.match(notes(b), /Nothing to confirm/);

    await b.submit("/channels clear #general");
    assert.match(notes(b), new RegExp(`${size.messages} messages, 1 file and 1 thread\\?`));
    hubs[1]!.sessions[0]!.chat!.conn.close(); // mary loses the connection…
    await b.submit("/channels yes");
    assert.match(notes(b), /#general is empty/);
    assert.deepEqual(s.store.channelSize(general), { messages: 0, files: 0, threads: 0 });
    assert.equal((await fetch(file)).status, 404);
    assert.equal(s.store.db.prepare("SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH 'old'").pluck().get(), 1, "only the one in the other channel is found");
    await until("empty for the admin", () => b.messages.get(general)!.length === 0);
    assert.equal(s.store.history(other).messages.length, 1);
    assert.deepEqual(s.store.memberIds(general).sort(), [bryan, mary].sort());

    s.store.addMessage(general, bryan, "a new start");
    hubs[1]!.sessions[0]!.chat!.conn.start(); // …and comes back
    await until("only the new one", () => m.messages.get(general)?.map((x) => x.body).join() === "a new start" && !m.convs.some((c) => c.parentId));
    assert.equal(m.results?.hits.length ?? 0, 0, "also gone from search results on screen");
  } finally {
    hubs.forEach((h) => h.close());
    await s.stop();
  }
});

test("/servers sync: a new computer gets the list, adds it when asked, and no login ever leaves", async () => {
  const t = await two();
  const pc = process.env.DEVX_CONFIG!;
  const laptop = path.join(path.dirname(pc), "laptop.json");
  const bryan = t.work.store.getUserByName("bryan")!.id;
  const kept = () => t.work.store.getServers(bryan);
  const open = async () => {
    const hub = new Hub({ notify: () => {}, model: quiet, deviceName: "x" });
    hub.start();
    await until("online", () => hub.sessions.every((s) => !s.chat || (s.chat.model.me && s.chat.model.current)));
    return hub;
  };
  const said = (hub: Hub) => [...hub.active!.chat!.model.notices.values()].flat().map((n) => n.text).join("\n");
  const hubs: Hub[] = [];
  try {
    t.write(t.both);
    const a = await open();
    hubs.push(a);
    await model(a).submit("/servers sync");
    assert.match(said(a), /only on this computer/);
    assert.equal(kept(), null);
    await model(a).submit("/servers sync work");
    assert.match(said(a), /kept on work: home[\s\S]*never your logins/);
    assert.deepEqual(kept(), [{ serverUrl: t.home.base, name: "home" }]);
    await model(a).submit("/servers rename home house");
    await until("renamed there", () => kept()?.[0]?.name === "house");
    await until("saved", () => t.config().sync.known[0]?.name === "house"); // before the other "computer" gets its own file
    a.close();

    // The new computer: signs in to one, and is asked
    process.env.DEVX_CONFIG = laptop;
    t.work.store.setPassword(bryan, await hashPassword("correct horse"));
    const b = new Hub({ notify: () => {}, model: quiet, deviceName: "laptop", suggested: t.work.base });
    hubs.push(b);
    b.start();
    await b.signIn!.submit("");
    await b.signIn!.submit("bryan");
    await b.signIn!.submit("correct horse");
    await until("offered", () => b.active?.chat && said(b).includes("/servers yes"));
    assert.match(said(b), new RegExp(`house \\(${t.home.base}\\)`), "with its address");
    assert.equal(b.sessions.length, 1, "nothing is added by itself");
    await model(b).submit("/servers yes");
    assert.deepEqual(b.sessions.map((s) => [hostName(s), !!s.chat]).sort(), [[t.home.base, false], [t.work.base, true]].sort());
    const saved = JSON.parse(fs.readFileSync(laptop, "utf8"));
    assert.equal(saved.names[t.home.base], "house");
    assert.equal(saved.sync.serverUrl, t.work.base);
    await model(b).submit("/servers yes");
    assert.match(said(b), /Nothing to confirm/);

    // Removed here: gone from the list, but the other computer keeps using it
    await model(b).submit("/servers remove house");
    await until("removed there", () => kept()?.length === 0);
    await until("saved", () => JSON.parse(fs.readFileSync(laptop, "utf8")).sync.known.length === 0);
    b.close();
    process.env.DEVX_CONFIG = pc;
    const c = await open();
    hubs.push(c);
    assert.equal(c.sessions.length, 2);
    await model(c).submit("/servers sync");
    assert.match(said(c), /Only on this computer, because it was removed on another: house/);
    assert.deepEqual(kept(), []);
    await model(c).submit("/servers sync delete");
    assert.equal(kept(), null);
    assert.equal(t.config().sync, undefined);
    c.close();
    process.env.DEVX_CONFIG = laptop;
    const d = await open();
    hubs.push(d);
    await until("told", () => said(d).includes("was deleted"));
    assert.equal(kept(), null, "and it isn't put back");
    const all = JSON.stringify(t.work.store.db.prepare("SELECT servers FROM users").all());
    assert.ok(!all.includes(t.h.token));
  } finally {
    hubs.forEach((h) => h.close());
    process.env.DEVX_CONFIG = pc;
    await t.stop();
  }
});

test("the list of servers: one's own, checked, and not for bots", async () => {
  const s = await start();
  const token = (n: string) => s.store.createDevice(s.store.createUser(n, { admin: true }).user.id, "pc").token;
  const [bryan, mary] = [token("bryan"), token("mary")];
  const put = (servers: unknown, by = bryan) => call(s.base, "PUT", "/api/servers", { servers }, by).then((r) => r.status);
  try {
    assert.equal(await put([{ serverUrl: "https://a.example", name: "a", token: "sekret" }]), 200);
    assert.deepEqual((await call(s.base, "GET", "/api/servers", undefined, bryan)).body.servers, [{ serverUrl: "https://a.example", name: "a" }], "anything else isn't kept");
    assert.equal((await call(s.base, "GET", "/api/servers", undefined, mary)).body.servers, null);
    for (const bad of [null, "x", [{ serverUrl: "javascript:x" }], [{ serverUrl: "https://a.example/x" }], Array(51).fill({ serverUrl: "https://a.example" })]) assert.equal(await put(bad), 400);
    assert.equal(await put([], s.store.createBot("helper").token), 403);
    assert.equal((await call(s.base, "GET", "/api/servers")).status, 401);
  } finally {
    await s.stop();
  }
});

test("/search: pick a result, open it at its message however old it is, and go back", async () => {
  const s = await start();
  const [bryan, mary] = ["bryan", "mary"].map((n) => s.store.createUser(n).user.id) as [number, number];
  const general = s.store.getChannelByName("general")!;
  const it = s.store.createChannel("it", bryan);
  s.store.addMember(it, mary);
  const add = (text: string, where = it) => s.store.addMessage(where, mary, text).id;
  for (let i = 0; i < 5; i++) add(`before ${i}`);
  const first = add("the needle is here");
  for (let i = 0; i < 1300; i++) add(`filler ${i}`);
  const second = add("another needle");
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 24 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  let frame = "";
  stdout.on("data", (d: Buffer) => (frame += d.toString("utf8")));
  const screen = async () => {
    await new Promise((r) => setTimeout(r, 100));
    frame = "";
    stdout.columns = stdout.columns === 110 ? 111 : 110;
    stdout.emit("resize");
    await new Promise((r) => setTimeout(r, 100));
    return frame.replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  };
  const see = async (want: RegExp) => {
    let now = "";
    for (let i = 0; i < 25; i++) if (want.test((now = await screen()))) return now;
    assert.fail(`never ${want}:\n${now}`);
  };
  const press = async (k: string) => (stdin.write(k), new Promise((r) => setTimeout(r, 60)));
  const ac = new AbortController();
  const done = runChat({ serverUrl: s.base, token: s.store.createDevice(bryan, "pc").token, stdin: stdin as never, stdout: stdout as never, notifications: "off", images: "off", patchConsole: false, signal: ac.signal });
  try {
    await see(/#general — /);
    await press("/search needle");
    await press("\r");
    const list = await see(/2 results for “needle”/);
    assert.ok(list.indexOf("another needle") < list.indexOf("the needle is here"), "newest first");
    await press("\x1b[B");
    await press("\r");
    const there = await see(/▶.*the needle is here/);
    assert.match(there, /#it — [^]*before 4[^]*▶.*mary +the needle is here[^]*filler 0[^]*Result 2 of 2 · Esc/);
    await press("\x1b");
    await see(/2 results for/);
    await press("\x1b[A");
    await press("\r");
    assert.match(await see(/▶.*another needle/), /Result 1 of 2/);
    await press("\x1b");
    await see(/2 results for/);
    await press("\x1b");
    await see(/#general — /); // where /search was typed
    assert.equal(s.store.getMessage(second)!.body, "another needle");

    // A page of its own: no messages, nothing typed, and Esc goes back
    s.store.addMessage(general, mary, "still here");
    await press("/changelog");
    await press("\r");
    const top = await see(/What changed in each version/);
    assert.match(top, /• /);
    assert.doesNotMatch(top, /#general — /);
    await press("\x1b[6~");
    const further = await see(/Esc close · [1-9]/);
    assert.notEqual(further, top);
    // Typing below it: suggestions, with the page still there. Esc closes one thing at a time, and the text stays.
    await press("/chan");
    const both = await see(/What changed in each version[^]*#general > \/chan/);
    assert.match(both, /Esc close · [1-9][^]*\/channels[^]*/, "still scrolled to where it was");
    await press("\x1b");
    assert.match(await see(/What changed[^]*> \/chan/), /Esc close/);
    await press("\x1b");
    assert.match(await see(/#general — /), /> \/chan/);
    await press("\x15");
    await press("/channels");
    await press("\r");
    assert.match(await see(/Channels\s/), /channels join #name[^]*✓ #it/);
    await press("\r"); // nothing typed: nothing happens
    await press("/help");
    await press("\r");
    const help = await see(/Commands and keys/); // one page after another
    await press("\x1b[B");
    assert.notEqual(await see(/Esc close · [1-9]/), help, "↓ scrolls while nothing is typed");
    await press("hi all");
    await press("\r");
    await see(/#general — [^]*bryan +hi all/); // a message shows where it went
    await press("/channels");
    await press("\r");
    await see(/Channels\s/);
    await press("\x1b");
    assert.doesNotMatch(await see(/#general — /), /channels join #name/, "nothing is left of a list");
  } finally {
    ac.abort();
    await done;
  }

  // Without a screen: archived threads, messages that are gone, and going somewhere else
  const hub = new Hub({ only: { serverUrl: s.base, token: s.store.createDevice(bryan, "x").token }, notify: () => {}, model: quiet });
  try {
    hub.start();
    const m = model(hub);
    await until("online", () => m.me && m.isLoaded(general));
    await m.submit("/join #it");
    await m.submit("/threads create plans");
    await until("a thread", () => m.conversation()?.parentId === it);
    const thread = m.current!;
    await m.submit("a needle in a thread");
    await until("posted", () => m.messages.get(thread)?.length);
    await m.submit("/threads archive");
    await until("archived", () => !m.conversation(thread));
    await m.submit("/search thread needle");
    await m.openHit(0);
    assert.deepEqual([m.current, m.hit?.ready], [thread, true]);
    m.open(general);
    assert.deepEqual([m.hit, m.results], [null, null], "gone somewhere else: the search is over");

    await m.submit("/search needle");
    s.store.db.prepare("DELETE FROM messages WHERE id = ?").run(first);
    await m.openHit(m.results!.hits.findIndex((x) => x.message.id === first));
    assert.equal(m.results!.open, true);
    assert.match(m.notices.get(m.current!)!.at(-1)!.text, /isn't there anymore/);
    await m.submit("/search nothinglikethis");
    assert.equal(m.results, null);
  } finally {
    hub.close();
    await s.stop();
  }
});
const hostName = (s: { serverUrl: string }) => s.serverUrl;
const model = (h: Hub) => h.sessions[0]!.chat!.model;
