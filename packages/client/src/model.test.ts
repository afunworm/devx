import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ClientMessage, Conversation, Message } from "@devx/protocol";
import type { Api } from "./api.js";
import { BUILT_IN } from "./commands.js";
import { shownValue } from "./panel.js";
import { ChatModel, helpLines } from "./model.js";
import { headingColor, THEMES } from "./themes.js";
import { helpRows } from "./page.js";
import { leavesTooEarly, pressed } from "./keys.js";
import type { SavedTheme, Theme } from "@devx/protocol";
import { people, split } from "./people.js";
import { displayWidth } from "./format.js";
import { nameWidth, topScroll, windowItems } from "./tui/MessagePane.js";
import { type Item } from "./items.js";

const conv = (id: number, over: Partial<Conversation> = {}): Conversation => ({
  id,
  type: "channel",
  name: `c${id}`,
  topic: null,
  members: ["bryan", "mary"],
  unread: 0,
  lastReadMessageId: 0,
  lastMessageId: null,
  notify: "all",
  ...over,
});

let nextId = 100;
const msg = (conversationId: number, username: string, body: string, over: Partial<Message> = {}): Message => ({
  id: ++nextId,
  conversationId,
  username,
  kind: "text",
  body,
  file: null,
  createdAt: new Date().toISOString(),
  editedAt: null,
  ...over,
});

function setup(history: Record<number, Message[]> = {}) {
  const sent: ClientMessage[] = [];
  const notes: string[] = [];
  const api = {
    history: async (id: number) => ({ messages: history[id] ?? [], more: false }),
    channels: async () => ({ channels: [] }),
    search: async () => ({ hits: [] }),
    commands: async () => Promise.reject(Object.assign(new Error("Not found"), { status: 404 })),
    runCommand: async () => Promise.reject(Object.assign(new Error("Not found"), { status: 404 })),
  } as unknown as Api;
  const model = new ChatModel({ api, send: (m) => (sent.push(m), true), notify: (t, b) => notes.push(`${t}: ${b}`), localFiles: true, clipboard: false });
  return { model, sent, notes };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("hello opens #general and loads it; unread and notifications for other conversations", async () => {
  const { model, sent, notes } = setup({ 1: [msg(1, "mary", "old")] });
  model.handleServer({
    type: "hello",
    protocol: 2,
    user: { id: 1, username: "bryan", isAdmin: false },
    conversations: [conv(1, { name: "general" }), conv(2, { name: "it" }), conv(3, { type: "dm", name: null, notify: "mute" })],
    users: [{ username: "mary", presence: "online" }],
  });
  await tick();
  assert.equal(model.current, 1);
  assert.equal(model.messages.get(1)!.length, 1);

  model.handleServer({ type: "msg", message: msg(2, "mary", "ping @bryan") });
  assert.equal(model.conversation(2)!.unread, 1);
  assert.ok(model.mentioned.has(2));
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /mary in #it \(mentioned you\)/);

  model.handleServer({ type: "msg", message: msg(3, "mary", "psst") }); // muted dm
  assert.equal(model.conversation(3)!.unread, 1);
  assert.equal(notes.length, 1);

  model.handleServer({ type: "msg", message: msg(1, "bryan", "my own") });
  assert.equal(notes.length, 1);

  model.open(2);
  await tick();
  assert.equal(model.conversation(2)!.unread, 0);
  assert.ok(!model.mentioned.has(2));
  assert.ok(sent.some((m) => m.type === "read" && m.conversationId === 2));
});

test("reconnect asks for catch-up; history fills the gap", async () => {
  const first = msg(1, "mary", "one");
  const { model, sent } = setup({ 1: [first] });
  const hello = {
    type: "hello" as const,
    protocol: 2,
    user: { id: 1, username: "bryan", isAdmin: false },
    conversations: [conv(1, { name: "general" })],
    users: [],
  };
  model.handleServer(hello);
  await tick();
  model.handleServer(hello); // reconnected
  const catchup = sent.find((m) => m.type === "catchup");
  assert.deepEqual(catchup, { type: "catchup", conversations: [{ conversationId: 1, after: first.id }] });
  model.handleServer({ type: "history", conversationId: 1, messages: [msg(1, "mary", "two")], more: false });
  assert.deepEqual(
    model.messages.get(1)!.map((m) => m.body),
    ["one", "two"],
  );
});

test("commands become protocol messages", async () => {
  const { model, sent } = setup();
  model.handleServer({
    type: "hello",
    protocol: 2,
    user: { id: 1, username: "bryan", isAdmin: false },
    conversations: [conv(1, { name: "general" }), conv(5, { type: "group", name: "website" })],
    users: [],
  });
  await tick();
  sent.length = 0;
  await model.submit("/new mary: inventory @Mary @tom");
  await model.submit("/join #ops");
  await model.submit("/dm @mary");
  await model.submit("//not a command");
  model.open(5);
  await model.submit("/invite @tom");
  await model.submit("/topic launch friday");
  await model.submit("/rename website v2");
  await model.submit("/notify mentions");
  await model.submit("/mute");
  await model.submit("/leave");
  const kinds = sent.filter((m) => m.type !== "read").map((m) => m.type);
  assert.deepEqual(kinds, ["group", "join", "dm", "send", "invite", "topic", "rename", "notify", "notify", "leave"]);
  assert.deepEqual(sent.find((m) => m.type === "group"), { type: "group", name: "mary: inventory", usernames: ["mary", "tom"] });
  assert.equal((sent.find((m) => m.type === "send") as { body: string }).body, "/not a command");

  await model.submit("/bogus");
  assert.match(model.notices.get(5)!.at(-1)!.text, /Unknown command/);
});

test("info: which one is meant, on a page; an older server", async () => {
  const asked: string[] = [];
  let old = false;
  const api = {
    history: async () => ({ messages: [], more: false }),
    channels: async () => ({ channels: [{ id: 9, name: "ops", topic: null, members: 1, joined: false }] }),
    threads: async () => ({ threads: [{ id: 4, name: "fix NVR", archived: true, members: [], messages: 1, lastMessageAt: null, joined: false }] }),
    info: async () => ({ ok: true, protocol: 2, version: "1.0.0", sso: false, ssh: null, maxUploadBytes: 1048576 }),
    details: async (kind: string, name: string | number = "") => {
      asked.push(`${kind} ${name}`.trim());
      if (old) throw new Error("Not found");
      return { rows: [{ name: "topic", text: "servers" }, { heading: "PEOPLE" }, { name: "first", at: "2026-01-02T10:00:00.000Z" }] };
    },
  } as unknown as Api;
  const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: false, clipboard: false });
  m.handleServer({
    type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin: true },
    conversations: [conv(1, { name: "general", members: ["bryan", "helper"] }), conv(2, { type: "group", name: "Web site" }), conv(3, { type: "dm", name: null, members: ["bryan", "mary"] }), conv(5, { type: "group", name: "old pc", parentId: 1 })],
    users: [{ username: "helper", presence: "online", bot: true }, { username: "mary", presence: "online" }],
  });
  const at = async (id: number, line: string) => {
    m.open(id);
    await tick();
    await m.submit(line);
    return asked.splice(0).join();
  };
  assert.equal(await at(1, "/channels info"), "conversation 1");
  assert.deepEqual([m.page!.title, (m.page as { text: string }).text.split("\n").slice(0, 3)], ["#general", ["  topic  servers", "", "PEOPLE"]]);
  assert.match((m.page as { text: string }).text, /first +2026-01-02 .* days ago\)/);
  assert.deepEqual([await at(1, "/channel info #ops"), await at(5, "/channels info"), await at(2, "/group info"), await at(1, "/groups info web site"), await at(5, "/thread info"), await at(1, "/threads info fix")], ["conversation 9", "conversation 1", "conversation 2", "conversation 2", "conversation 5", "conversation 4"]);
  assert.deepEqual([await at(1, "/users info"), await at(3, "/user info"), await at(1, "/users info @Mary"), await at(1, "/bot info"), await at(1, "/plugins info Dice"), await at(1, "/connectors info email"), await at(1, "/servers info")], ["user bryan", "user mary", "user mary", "user helper", "plugin dice", "connector email", "server"]);
  for (const line of ["/channels info nope", "/groups info", "/groups info nope", "/threads info nope", "/bots info mary", "/plugins info", "/connectors info", "/servers info other"]) assert.equal(await at(1, line), "", line);
  old = true;
  await at(1, "/channels info");
  assert.match(allNotes(m, 1), /too old for that: it needs \/dev\/x 1\.6/);
  await at(1, "/servers info");
  assert.match((m.page as { text: string }).text, /version +1\.0\.0 /);
});

test("keys: mine for here, mine everywhere, the connector's, the chat's; one key never sends anything outside", async () => {
  const sent: object[] = [];
  const ran: string[] = [];
  const drafts: string[] = [];
  const api = { history: async () => ({ messages: [], more: false }), commands: async () => ({ things: [] }) } as unknown as Api;
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: false, clipboard: false });
  m.on("draft", (d) => drafts.push(d));
  const commands = [
    { name: "markread", where: "thread", hint: "", key: "F5" },
    { name: "reply", where: "thread", sends: true, example: "Thanks", hint: "", key: "F7" },
  ];
  const hello = {
    type: "hello" as const, protocol: 2, user: { id: 1, username: "bryan", isAdmin: false }, users: [],
    conversations: [conv(1, { name: "general" }), conv(2, { name: "support", connector: { name: "mailer", commands } }), conv(3, { type: "group", name: "Order 5", parentId: 2, connector: { name: "mailer", linked: true } as never })],
  };
  m.handleServer({ ...hello, keys: {} });
  const press = (id: number, key: string, draft = "") => {
    m.open(id);
    m.pressKey(key as never, draft, (c) => ran.push(c));
    return [ran.splice(0), drafts.splice(0)].flat().join();
  };
  const hints = (id: number) => (m.open(id), m.keyHints().map((k) => `${k.key} ${k.label}`).join(", "));
  assert.deepEqual([press(1, "F1"), press(1, "F4"), press(1, "F5")], ["/help", "", ""]);
  assert.deepEqual([press(3, "F2"), press(3, "F3"), press(2, "F4"), press(3, "F5"), press(3, "F6")], ["/open 1", "/previous", "/next", "/markread", "/archive next"]);
  assert.deepEqual([hints(1), hints(2), hints(3)], ["", "F2 open 1, F3 previous, F4 next", "F2 open 1, F4 next, F5 markread, F6 archive next, F7 reply"]);
  assert.deepEqual([press(3, "F7"), press(3, "F7", "On its way")], ["/reply ", "/reply On its way"]);
  assert.equal(press(3, "F7", "/note x"), "");
  assert.match(allNotes(m, 3), /There's a command in the input already/);

  // In the panel
  m.open(3);
  await m.submit("/keys configure f9");
  const panel = m.panel!;
  const field = (name: string) => panel.spec.rows.flatMap((r) => ("field" in r && r.field.name === name ? [r.field] : []))[0]!;
  assert.deepEqual([panel.current!.kind === "field" && panel.current!.field.name, field("all F1").fallback, field("2 F5").fallback], ["all F9", "/help", "/markread"]);
  assert.ok(panel.press("F6") && panel.current!.kind === "field" && panel.current!.field.name === "2 F6");
  // Cleared is cleared: the default only comes back if it's cleared once more. Also for everywhere, from any channel
  const f6 = field("2 F6"); // the chat's own, like F5 is the connector's
  panel.clear(f6);
  assert.deepEqual([panel.valueOf(f6), panel.clears(f6)], ["off", "default"]);
  panel.clear(f6);
  assert.deepEqual([panel.valueOf(f6), panel.count, panel.clears(f6)], ["", 0, "none"]);
  assert.deepEqual([field("all F5").fallback, field("all F6").fallback, field("all F8").fallback], ["/markread", "/archive next", undefined]);
  assert.match(field("all F5").about, /In channels with a connector it's \/markread/);
  panel.clear(field("all F8"));
  assert.equal(panel.count, 0);
  // F11 is there to say why it can't have one; F10 and F12 can
  panel.set(field("all F11"), "/who");
  assert.deepEqual([panel.count, !!field("all F11").locked, !!field("all F10").locked, !!field("all F12").locked], [0, true, false, false]);
  assert.match(field("all F10").about, /next server, unless you put something else here/);
  assert.deepEqual(panel.spec.rows.flatMap((r) => ("field" in r && r.field.name.startsWith("all ") ? [r.field.label] : [])).slice(-3), ["F10", "F11", "F12"]);
  panel.set(field("all F9"), "weather San Diego");
  panel.set(field("all F1"), "/who");
  panel.set(field("2 F6"), "OFF");
  sent.length = 0;
  await panel.save();
  assert.deepEqual(sent, [{ type: "keys", keys: { F9: "/weather San Diego", F1: "/who" } }, { type: "keys", conversationId: 2, keys: { F6: "off" } }]);
  assert.deepEqual([field("all F9").value, field("2 F6").value, panel.count], ["/weather San Diego", "off", 0]);
  panel.set(field("all F5"), "//hello");
  await panel.save();
  assert.match(panel.note!.text, /isn't a command/);
  panel.undo(field("all F5"));
  panel.set(field("all F5"), "archive next && markread");
  await panel.save();
  assert.match(panel.note!.text, /\/archive next goes to another conversation, so it has to be the last one/);
  panel.set(field("all F5"), "markread&&archive next");
  await panel.save();
  assert.deepEqual(sent.at(-1), { type: "keys", keys: { F5: "/markread && /archive next" } });
  m.leavePanel();
  assert.deepEqual([press(3, "F6"), press(1, "F1"), press(1, "F9")], ["", "/who", ""]);
  assert.match(allNotes(m, 1), /F9 is \/weather San Diego, which doesn't work here/);
  await m.submit("/keys");
  assert.match(pageText(m), /F1 +\/who +yours/);

  m.handleServer({ type: "keys", keys: { all: { F5: "off", F6: "off" } } });
  assert.deepEqual([press(3, "F5"), press(3, "F6"), hints(3)], ["", "", "F2 open 1, F4 next, F7 reply"]);
  // Changed on another device; and what only goes into the input
  const at = { isAdmin: true, here: [], plugins: new Map([["dice", { about: "", list: true, actions: [{ name: "roll", example: "2d6", hint: "" }] }]]) } as unknown as Parameters<typeof pressed>[1];
  m.handleServer({ type: "keys", keys: { all: { F1: "off" } } });
  assert.equal(press(1, "F1"), "");
  assert.deepEqual(["/users", "/channels create", "/gif", "/gif cats", "/plugins yes", "/delete -y 3", "/post", "/dice roll 2d6", "/dice roll", "/dice", "/nothing"].map((c) => pressed(c, at)), ["run", "type", "type", "run", "type", "type", "type", "run", "type", "run", null]);
  // Several on one key: in turn, until one doesn't work
  m.open(3);
  const ranHere: string[] = [];
  let works = true;
  (api as any).runConnector = async (id: number, command: string) => {
    await new Promise((r) => setTimeout(r, 5));
    ranHere.push(`${command} ${id}`);
    if (!works) throw new Error("No mailbox");
    return {};
  };
  const chain = async (command: string, while_ = () => {}) => {
    m.handleServer({ type: "keys", keys: { all: { F9: command } } });
    m.open(3);
    ranHere.length = sent.length = 0;
    m.pressKey("F9", "", (c) => ran.push(c));
    while_();
    await new Promise((r) => setTimeout(r, 40));
    return [...ranHere, ...sent.filter((x: any) => x.type === "archive").map((x: any) => `archive ${x.conversationId}`)];
  };
  assert.deepEqual(await chain("/markread && /archive next"), ["markread 3", "archive 3"]);
  m.handleServer(hello);
  m.handleServer({ type: "keys", keys: { all: { F9: "/markread && /archive next" } } });
  m.open(3);
  assert.match(m.keyHints().map((k) => k.label).join(), /markread\+archive/);
  assert.deepEqual(await chain("/markread && /archive next", () => m.open(1)), ["markread 3"]);
  assert.match(allNotes(m, 1), /\/archive next wasn't done: you're in another conversation/);
  works = false;
  assert.deepEqual(await chain("/markread && /archive next"), ["markread 3"]);
  assert.match(allNotes(m, 3), /No mailbox[^]*So \/archive next wasn't done/);
  works = true;
  for (const no of ["/reply hi && /archive next", "/next && /markread", "/previous && /markread", "/markread && /nothing"]) assert.deepEqual(await chain(no), [], no);
  assert.deepEqual([leavesTooEarly("/next && /markread"), leavesTooEarly("/markread && /archive next")], ["/next", undefined]);
  // An older server has none to keep, but the usual ones work
  m.handleServer(hello);
  assert.equal(press(1, "F1"), "/help");
  await m.submit("/keys configure");
  assert.match(allNotes(m, 1), /too old for your own keys/);
});

test("panels: notifications of everything, a theme's colors, names of servers, who can use a plugin", async () => {
  const calls: unknown[] = [];
  let plugin: object = { name: "dice", url: "http://dice:8080/", enabled: true, commands: ["dice"], conflicts: [], access: [{ command: null, everyone: false, admins: true, users: ["mary"] }], links: ["vnc"] };
  const api = {
    history: async () => ({ messages: [], more: false }), commands: async () => ({ things: [] }), connectors: async () => ({ connectors: [] }),
    adminPlugins: async () => ({ plugins: [plugin] }),
    adminPlugin: async (...a: unknown[]) => (calls.push(a), {}), pluginAccess: async (...a: unknown[]) => (calls.push(a), {}), pluginLinks: async (...a: unknown[]) => (calls.push(a), {}),
    saveTheme: async (name: string, theme: Theme) => (calls.push([name, theme.title, theme.text]), { themes: [{ name, by: "bryan", theme }] }),
  } as unknown as Api;
  const book = { list: () => [{ name: "work", host: "devx.internal" }, { name: "b.internal", host: "b.internal" }], rename: (a: string, b: string) => (calls.push(["rename", a, b]), "") };
  const m = new ChatModel({ api, send: (x) => (calls.push(x), true), notify: () => {}, localFiles: false, clipboard: false, servers: book as never });
  m.handleServer({ ...helloAs(true), themes: [{ name: "sunset", by: "bryan", theme: { ...THEMES.amber!, text: "#ffffff" } }] });
  await tick();
  const field = (name: string) => m.panel!.spec.rows.flatMap((r) => ("field" in r && r.field.name === name ? [r.field] : []))[0]!;
  const change = async (line: string, changes: Record<string, string>) => {
    await m.submit(line);
    calls.length = 0;
    for (const [k, v] of Object.entries(changes)) m.panel!.set(field(k), v);
    await m.panel!.save();
    return calls.splice(0);
  };
  assert.deepEqual(await change("/notify", { 2: "mute" }), [{ type: "notify", conversationId: 2, level: "mute" }]);
  assert.deepEqual(await change("/themes set sunset", { title: "#ff8800", text: "" }), [["sunset", "#ff8800", undefined]]);
  assert.deepEqual(await change("/themes configure sunset", { title: "orange" }), []);
  assert.match(m.panel!.note!.text, /title: expected a color/);
  m.panel!.undo(field("title"));
  await m.submit("/themes set amber");
  assert.match(field("title").locked!, /comes with/);
  assert.deepEqual(await change("/servers configure", { "devx.internal": "", "b.internal": "home" }), [["rename", "work", "devx.internal"], ["rename", "b.internal", "home"]]);
  assert.deepEqual(await change("/plugins access dice", { on: "no", links: "", "/dice": "@tom mary", access: "" }), [["dice", "off"], ["dice", []], ["/dice", ["@tom", "mary"]], ["dice", ["everyone"]]]);
  assert.deepEqual([field("access").value, field("address").value], ["admins, @mary", "http://dice:8080/"]);
});

test("/… configure: for everything that has settings, with or without a name", async () => {
  const calls: unknown[] = [];
  const log = (name: string, r: unknown = {}) => async (...a: unknown[]) => (calls.push([name, ...a]), r);
  const at = (id: number, label: string) => ({ id, label, connector: "email", problem: null, settings: [{ name: "mark-read", about: "", set: true, value: "opened", choices: ["opened", "never"] }] });
  const channels = [at(2, "#support"), at(3, "#sales")];
  let plugins = [{ name: "dice", url: "http://dice:8080/", enabled: true, commands: ["dice"], conflicts: [] }];
  const users = [{ username: "bryan", isAdmin: true }, { username: "mary", isAdmin: false }, { username: "tom", isAdmin: true }];
  const api = {
    history: async () => ({ messages: [], more: false }), commands: async () => ({ things: [] }), threads: async () => ({ threads: [] }), channels: async () => ({ channels: [] }), bots: async () => ({ bots: [] }), themes: async () => ({ themes: [] }), settings: async () => ({ settings: [] }),
    connectors: async () => ({ connectors: [{ name: "email", about: "", channels }] }), connectorAt: async (id: number) => ({ channel: channels.find((c) => c.id === id) }), setConnector: log("connector", { channel: channels[0] }),
    adminPlugins: async () => ({ plugins }), adminPlugin: log("plugin"), adminUsers: async () => ({ users }), adminUser: log("user"), setBotMode: log("bots"),
    renamePlugin: async (a: string, b: string) => (calls.push(["rename", a, b]), (plugins = [{ ...plugins[0]!, name: b }]), { name: b }),
  } as unknown as Api;
  const kept: Record<string, string> = { notifications: "auto", images: "auto" };
  const device = { get: (n: string) => kept[n]!, set: (n: string, v: string) => void (kept[n] = v), choices: { notifications: ["auto", "bell", "off"], images: ["auto", "off"] } };
  const make = (isAdmin: boolean, over: object = { device }) => {
    const m = new ChatModel({ api, send: (x: object) => (calls.push(x), true), notify: () => {}, localFiles: false, clipboard: false, ...over } as never);
    m.handleServer({ ...helloAs(isAdmin), conversations: [conv(1, { name: "general", members: ["bryan", "helper"] }), conv(2, { name: "support", connector: { name: "email", commands: [] } as never }), conv(4, { type: "group", name: "Site" }), conv(5, { type: "group", name: "Fix it", parentId: 1 })], users: [{ username: "helper", presence: "online", bot: true }] });
    return m;
  };
  const m = make(true);
  await tick();
  m.open(1);
  const rows = () => m.panel!.spec.rows;
  const field = (name: string) => rows().flatMap((r) => ("field" in r && r.field.name === name ? [r.field] : []))[0]!;
  const links = () => rows().flatMap((r) => ("link" in r ? [r.link] : []));
  const opened = async (line: string, id = 1) => {
    if (m.panel) m.leavePanel();
    m.open(id);
    calls.length = 0;
    await m.submit(line);
    return m.panel?.spec.title;
  };
  const save = async (changes: Record<string, string>) => {
    for (const [k, v] of Object.entries(changes)) m.panel!.set(field(k), v);
    calls.length = 0;
    await m.panel!.save();
    return calls.splice(0);
  };

  // Channels: the open one, or another; its connector's settings are one step away
  assert.equal(await opened("/channels configure"), "Settings of #general");
  assert.match(field("name").locked!, /keeps its name/);
  assert.deepEqual(links(), []);
  assert.equal(await opened("/channels configure support"), "Settings of #support");
  assert.deepEqual(await save({ name: "#Help" }), [{ type: "rename", conversationId: 2, name: "help" }]);
  assert.deepEqual(await save({ name: "general" }), []);
  assert.match(m.panel!.note!.text, /#general already exists/);
  m.panel!.undo(field("name"));
  await links()[0]!.open();
  assert.deepEqual([m.panel!.spec.title, field("mark-read").value], ["email in #support", "opened"]);
  m.leavePanel();
  assert.equal(m.panel!.spec.title, "Settings of #support");
  assert.equal(await opened("/groups configure site"), "Settings of ◆ Site".replace("◆ ", m.label(m.conversation(4)!).startsWith("◆") ? "◆ " : ""));
  assert.equal(await opened("/threads configure", 5) !== undefined && field("name").value, "Fix it");
  assert.equal(await opened("/channels configure nope"), undefined);
  assert.match(allNotes(m), /You aren't in a channel #nope/);
  await opened("/channels configure bots mentions");
  assert.deepEqual(calls, [["bots", 1, "mentions"]]);

  // Connectors and plugins: the one that's here, the only one, or a choice
  assert.equal(await opened("/connectors configure", 2), "email in #support");
  assert.equal(await opened("/connectors configure #support"), "email in #support");
  assert.equal(await opened("/connectors configure"), "Which connector?");
  assert.deepEqual(links().map((l) => l.name), ["email in #support", "email in #sales"]);
  await links()[1]!.open();
  assert.equal(m.panel!.spec.title, "email in #sales");
  m.leavePanel();
  assert.equal(m.panel!.spec.title, "Which connector?");
  assert.equal(await opened("/plugins configure"), "Plugin dice");
  assert.deepEqual(await save({ name: "games", on: "no" }), [["plugin", "dice", "off"], ["rename", "dice", "games"]]);
  assert.equal(m.panel!.spec.title, "Plugin games");

  // People and bots
  assert.equal(await opened("/users configure mary"), "Who's an admin");
  assert.ok(m.panel!.current!.kind === "field" && m.panel!.current!.field.name === "mary");
  assert.deepEqual(await save({ bryan: "no", mary: "yes" }), []);
  assert.match(m.panel!.note!.text, /Make mary an admin\?.*You're then not an admin anymore/);
  await m.panel!.save();
  assert.deepEqual(calls.splice(0), [["user", "mary", "promote"], ["user", "bryan", "demote"]]);
  assert.equal(await opened("/bots configure helper"), "What helper can read");
  assert.equal(rows().length, 1);
  assert.deepEqual(await save({ 1: "all" }), []);
  await m.panel!.save();
  assert.deepEqual(calls.splice(0), [["bots", 1, "all"]]);

  // This device
  await opened("/settings");
  assert.ok(["admins", "bots", "email in #sales", "plugin games"].every((n) => links().some((l) => l.name === n)));
  await save({ "device notifications": "bell" });
  assert.equal(kept.notifications, "bell");

  // It's what is suggested, and "set" still works
  const labels = (t: string) => m.suggest(t).items.map((i) => i.label);
  for (const t of ["channels", "groups", "threads", "users", "bots", "plugins", "connectors", "themes"]) assert.ok(labels(`/${t} `).includes("configure") && !labels(`/${t} `).includes("set"), t);
  assert.deepEqual(labels("/channels configure #s"), ["#support"]);
  const p = make(false, {});
  await tick();
  for (const line of ["/users configure", "/bots configure", "/connectors configure", "/plugins configure"]) await p.submit(line);
  assert.equal(p.panel, null);
  await p.submit("/settings");
  assert.ok(!p.panel!.spec.rows.some((r) => "heading" in r && r.heading === "This device"));
});

test("help: two columns, gaps between groups, and headings that aren't the color of commands", () => {
  const rows: [string, string][] = [["/who", "members"], ["/channels", "list them"], ["  create #name", "new public channel"], ["/mute", "mute, or unmute this conversation for as long as you like"]];
  const out = helpRows(["TALK", ...rows, "ADMIN", ["/a-very-long-command with much after it", "x"]], 76).map((r) => r.parts.map((p) => p.text).join(""));
  const row = (name: string, about: string) => `  ${name.padEnd(28)}${about}`;
  assert.deepEqual(out, ["TALK", row("/who", "members"), "", row("/channels", "list them"), row("  create #name", "new public channel"), "", row("/mute", "mute, or unmute this conversation for as long"), row("", "as you like"), "", "ADMIN", "  /a-very-long-command with much after it", row("", "x")]);
  for (const [name, t] of Object.entries(THEMES)) assert.ok(headingColor(t) && headingColor(t) !== t.accent, name);
});

test("typing indicator expires", () => {
  let now = 1000;
  const { model } = setup();
  (model as unknown as { now: () => number }).now = () => now;
  model.handleServer({ type: "typing", conversationId: 1, username: "mary" });
  assert.deepEqual(model.typingIn(1), ["mary"]);
  now += 10_000;
  assert.deepEqual(model.typingIn(1), []);
});

test("/theme lists, switches and tells the server; the saved theme comes back with hello", async () => {
  const { model, sent } = setup();
  const hello = { type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin: false }, conversations: [conv(1, { name: "general" })], users: [] } as const;
  model.handleServer({ ...hello, conversations: [...hello.conversations], users: [] });
  assert.equal(model.theme, "matrix");
  await model.submit("/theme AMBER");
  assert.equal(model.theme, "amber");
  assert.deepEqual(sent.at(-1), { type: "theme", theme: "amber" });
  await model.submit("/theme nope");
  assert.equal(model.theme, "amber");
  for (const [saved, want] of [["nord", "nord"], ["from-the-future", "matrix"], [null, "matrix"]] as const) {
    model.handleServer({ ...hello, conversations: [...hello.conversations], users: [], theme: saved });
    assert.equal(model.theme, want);
  }
  await model.submit("/create #Printers");
  assert.deepEqual(sent.at(-1), { type: "join", name: "printers" });
});

test("help fits next to the sidebar on 80 columns, and scrolling stops at the top", () => {
  const HELP = helpLines(true);
  assert.equal(helpLines(false).some((l) => /\/delete|promote/.test(l)), false);
  for (const line of HELP) assert.ok(displayWidth(line) <= 54, line);
  const items: Item[] = HELP.map((text, i) => ({ kind: "notice", key: `n${i}`, n: { id: i, afterId: 0, text, tone: "info" } }));
  const shown = windowItems(items, topScroll(items, 56, 17, 4), 56, 17, 4);
  assert.equal(shown.length, 17);
  assert.equal(shown[0]!.key, "n0");
  assert.equal(topScroll(items.slice(0, 5), 56, 17, 4), 0);
  assert.equal(topScroll([], 56, 17, 4), 0);
});

/** The page that's open. */
const pageText = (m: ChatModel) => (m.page ? [m.page.title, m.page.hint, "text" in m.page ? m.page.text : "formatted" in m.page ? m.page.formatted : m.page.markdown].filter((x) => x !== undefined).join("\n") : "");
/** What a command showed: notes, and the page if it opened one. */
const allNotes = (m: ChatModel, id = m.current!) => [...(m.notices.get(id) ?? []).map((n) => n.text), ...(m.page ? [pageText(m)] : [])].join("\n");

const helloAs = (isAdmin: boolean, version?: string) => ({
  type: "hello" as const,
  protocol: 2,
  user: { id: 1, username: "bryan", isAdmin },
  conversations: [conv(1, { name: "general" }), conv(2, { name: "it" })],
  users: [],
  version,
});
const lastNote = (m: ChatModel) => m.notices.get(m.current!)?.at(-1)?.text ?? "";

test("/edit: alone it puts my last message back in the input; with text it changes it", async () => {
  const mine = msg(1, "bryan", "helo wrld");
  const { model, sent } = setup({ 1: [msg(1, "bryan", "older"), mine, msg(1, "mary", "hi")] });
  model.handleServer(helloAs(false));
  await tick();
  let draft = "";
  model.on("draft", (t) => (draft = t));
  await model.submit("/edit");
  assert.equal(draft, "/edit helo wrld");
  await model.submit("/edit hello  world\nline 2");
  assert.deepEqual(sent.at(-1), { type: "edit", messageId: mine.id, body: "hello  world\nline 2" });
  await model.submit("/delete @mary");
  assert.match(lastNote(model), /Only admins/);
});

test("/delete: admins pick a message, see it, and confirm", async () => {
  const list = [msg(1, "mary", "first"), msg(1, "mary", "second"), msg(1, "bryan", "mine")];
  const { model, sent } = setup({ 1: list });
  model.handleServer(helloAs(true));
  await tick();
  const deletes = () => sent.filter((m) => m.type === "delete");
  await model.submit("/delete yes");
  assert.equal(deletes().length, 0);
  await model.submit("/delete @mary 2");
  assert.equal(deletes().length, 0);
  assert.ok(model.notices.get(1)!.some((n) => n.text.includes("mary: first")));
  await model.submit("/delete yes");
  assert.deepEqual(deletes(), [{ type: "delete", messageId: list[0]!.id }]);
  await model.submit("/delete yes"); // only once
  await model.submit("/delete @mary 3");
  await model.submit("/delete yes");
  assert.equal(deletes().length, 1);
  // Picked in one conversation, confirmed in another: refused.
  await model.submit("/delete @mary");
  model.open(2);
  await tick();
  await model.submit("/delete yes");
  assert.equal(deletes().length, 1);
});

test("/delete several at once, and -y: no question; a wrong number deletes nothing; numbers don't move", async () => {
  const list = [1, 2, 3, 4, 5].map((i) => msg(1, i % 2 ? "mary" : "bryan", `text ${i}`)); // newest last, so number 1 is "text 5"
  const { model, sent } = setup({ 1: list });
  model.handleServer({ ...helloAs(true), users: [{ username: "mary", presence: "online" }] as never });
  await tick();
  const deleted = () => sent.splice(0).flatMap((m) => (m.type === "delete" ? [list.findIndex((x) => x.id === m.messageId) + 1] : []));
  for (const line of ["/delete 1 2 3", "/delete 1,2,3", "/delete 3, 2 ,1,1"]) {
    await model.submit(line);
    assert.deepEqual(deleted(), [], line);
    assert.match(allNotes(model), /Delete these 3 messages[^]*text 3\n[^]*text 4\n[^]*text 5\n\/delete yes  deletes them/);
    await model.submit("/delete yes");
    assert.deepEqual(deleted(), [3, 4, 5], line);
    await model.submit("/delete yes");
    assert.deepEqual(deleted(), []);
  }
  for (const [line, want] of [["/delete -y 1 2", [4, 5]], ["/delete 2,4 --yes", [2, 4]], ["/del -Y 5", [1]], ["/delete -y @mary 1 3", [1, 5]], ["/delete @mary -y", [5]]] as const) {
    await model.submit(line);
    assert.deepEqual(deleted(), want, line);
  }
  for (const line of ["/delete -y 1 9", "/delete -y 0", "/delete -y 1-3", "/delete -y 1 two", "/delete -y 2 @mary", "/delete -y", "/delete -y @mary 4", "/delete -y @nobody"]) {
    await model.submit(line);
    assert.deepEqual(deleted(), [], line);
    assert.equal(model.notices.get(1)!.at(-1)!.tone, "error", line);
  }
  // Someone writes while the numbers are on screen: they stay where they were.
  const at = (n: number, text: string) => [...model.numbers(text)!].find(([, x]) => x === n)?.[0];
  for (const t of ["/delete ", "/delete -", "/delete -y 1, 2", "/delete @mary -y 1"]) assert.ok(model.numbers(t), t);
  assert.equal(model.numbers("/delete yes"), null);
  assert.equal(at(1, "/delete -y "), list[4]!.id);
  const late = msg(1, "mary", "late");
  model.handleServer({ type: "msg", message: late });
  assert.equal(at(1, "/delete -y 1"), list[4]!.id);
  assert.equal(model.numbers("/delete -y 1")!.get(late.id), undefined);
  await model.submit("/delete -y 1");
  assert.deepEqual(deleted(), [5]);
  model.numbers(""); // the input is empty again
  assert.equal(at(1, "/delete "), late.id);
});

test("-y in other commands that ask; where it isn't an option it stays text", async () => {
  const calls: string[] = [];
  const rec = (n: string, r: object = {}) => async (...a: unknown[]) => (calls.push([n, ...a].join(" ")), r);
  const api = {
    history: async () => ({ messages: [], more: false }),
    adminUser: rec("user", { invite: "AAAA" }), deleteBot: rec("delbot"), newBotToken: rec("token", { token: "t" }), setBotAccess: rec("access"), setBotMode: rec("mode"),
    adminPlugins: async () => ({ plugins: [{ name: "dice" }] }), adminPlugin: rec("plugin", { secret: "s" }), changePlugin: rec("change"), installPlugin: rec("install"),
  } as unknown as Api;
  const sent: unknown[] = [];
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: true, clipboard: false });
  m.handleServer({ ...helloAs(true), users: [{ username: "mary", presence: "online" }, { username: "helper", presence: "online", bot: true }] as never });
  await tick();
  for (const [line, want] of [["/users delete -y mary", "user mary delete"], ["/user reset mary -y", "user mary reset"], ["/bots delete -y helper", "delbot helper"], ["/bots renew-token helper --yes", "token helper"], ["/channels set bots all -y", "mode 1 all"], ["/plugins delete -y dice", "plugin dice delete"], ["/plugins -y renew-secret dice", "plugin dice secret"]] as const) {
    await m.submit(line);
    assert.deepEqual(calls.splice(0), [want], line);
    await m.submit(`/${line.split(" ")[0]!.slice(1).replace(/s?$/, "s")} yes`); // nothing is left to confirm
    assert.deepEqual(calls.splice(0), [], line);
  }
  for (const line of ["/plugins install https://github.com/a/b -y", "/plugins update -y dice"]) await m.submit(line);
  assert.deepEqual(calls, []);
  assert.match(allNotes(m), /-y doesn't work here/);
  sent.length = 0;
  await m.submit("/topic use rm -y here");
  assert.deepEqual(sent, [{ type: "topic", conversationId: 1, topic: "use rm -y here" }]);
});

test("edits and deletions replace the message, without unread counts or notifications", async () => {
  const m1 = msg(1, "mary", "typo");
  const { model, notes } = setup({ 1: [m1] });
  model.handleServer(helloAs(false));
  await tick();
  const editedAt = new Date().toISOString();
  model.handleServer({ type: "msg", message: { ...m1, body: "fixed @bryan", editedAt } });
  assert.deepEqual(model.messages.get(1)!.map((m) => m.body), ["fixed @bryan"]);
  model.handleServer({ type: "msg", message: msg(2, "mary", "changed elsewhere", { editedAt }) });
  assert.equal(model.conversation(2)!.unread, 0);
  assert.deepEqual(notes, []);
});

test("offers an update when the server has another version", async () => {
  const at = (version?: string) => {
    const model = new ChatModel({ api: { history: async () => ({ messages: [], more: false }) } as unknown as Api, send: () => true, notify: () => {}, localFiles: true, clipboard: false, version: "1.2.0", serverUrl: "http://devx.internal" });
    model.handleServer(helloAs(false, version));
    model.handleServer(helloAs(false, version)); // a reconnect doesn't repeat it
    return model;
  };
  const model = at("1.3.0");
  assert.deepEqual(model.update, { from: "1.2.0", to: "1.3.0" });
  assert.deepEqual(model.notices.get(1)!.map((n) => n.text), ["/dev/x 1.2.0 → 1.3.0 is available. Quit with Ctrl+C, then run:", "  npm i -g http://devx.internal/install/devx.tgz"]);
  const busy = new ChatModel({ api: { history: async () => ({ messages: [], more: false }) } as unknown as Api, send: () => true, notify: () => {}, localFiles: true, clipboard: false, version: "1.2.0", serverUrl: "http://x" });
  busy.handleServer({ ...helloAs(false, "1.3.0"), conversations: [conv(1, { name: "general", lastMessageId: 42 })] });
  assert.equal(busy.notices.get(1)![0]!.afterId, 42); // below the messages that load next
  assert.equal(at("1.2.0").update, null);
  assert.equal(at(undefined).update, null);
});

test("/user: risky changes need a confirmation; the invite code is shown; non-admins are refused", async () => {
  const calls: string[] = [];
  const api = {
    history: async () => ({ messages: [], more: false }),
    adminUsers: async () => ({ users: [{ username: "mary", isAdmin: true, sso: true, state: "active", devices: 2, keys: 1, presence: "online", lastSeenAt: null }] }),
    adminAddUser: async (u: string) => (calls.push(`add ${u}`), { username: u, invite: "AAAA-BBBB-CCCC" }),
    adminUser: async (u: string, action: string) => (calls.push(`${action} ${u}`), { username: u, invite: "DDDD-EEEE-FFFF", devices: 2 }),
  } as unknown as Api;
  const make = async (isAdmin: boolean) => {
    const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false });
    m.handleServer({ ...helloAs(isAdmin), users: [{ username: "mary", presence: "online" }] });
    await tick();
    return m;
  };
  const m = await make(true);
  const notes = () => allNotes(m, 1);
  await m.submit("/users");
  assert.match(notes(), /● mary +online +2 dev {2}admin sso 1 ssh/);
  await m.submit("/users create @Joe");
  assert.match(notes(), /AAAA-BBBB-CCCC/);
  await m.submit("/user signout mary");
  await m.submit("/user demote mary");
  assert.deepEqual(calls.splice(0), ["add joe", "signout mary", "demote mary"]);
  for (const action of ["reset", "promote", "delete"]) {
    await m.submit(`/users ${action} @mary`);
    assert.deepEqual(calls, []);
    await m.submit("/users yes");
    assert.deepEqual(calls.splice(0), [`${action} mary`]);
  }
  await m.submit("/user yes"); // not twice
  await m.submit("/user delete mary");
  await m.submit("/user"); // anything else cancels
  await m.submit("/user yes");
  await m.submit("/user delete nobody");
  await m.submit("/user yes");
  assert.deepEqual(calls, []);
  const n = await make(false);
  await n.submit("/user add joe");
  await n.submit("/users create joe");
  assert.match(allNotes(n), /Only admins/);
  await n.submit("/users");
  assert.match(allNotes(n), /Online \(1\): mary/);
  assert.deepEqual(calls, []);
});

test("notes: the next command replaces them, sticky ones wait for Esc, progress goes when done", async () => {
  let finish = () => {};
  const api = {
    history: async () => ({ messages: [msg(1, "mary", "hi")], more: false }),
    adminAddUser: async (u: string) => ({ username: u, invite: "AAAA-BBBB-CCCC" }),
    upload: () => new Promise<void>((r) => (finish = r)),
  } as unknown as Api;
  const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: true, readClipboardImage: async () => Buffer.from("png") });
  m.handleServer(helloAs(true));
  await tick();
  const notes = () => (m.notices.get(1) ?? []).map((n) => n.text).join("\n");
  await m.submit("/delete @mary");
  assert.match(notes(), /Delete this message/);
  await m.submit("/delete yes");
  assert.equal(notes(), "");
  await m.submit("/user add joe");
  await m.submit("/help");
  await m.submit("/theme amber");
  assert.match(notes(), /AAAA-BBBB-CCCC/); // shown once, so it stays
  assert.match(notes(), /Theme: amber/);
  assert.doesNotMatch(notes(), /KEYS/);
  m.hideNotes(); // Esc
  assert.equal(notes(), "");
  assert.equal(m.messages.get(1)!.length, 1);
  const upload = m.submit("/paste");
  await tick();
  assert.match(notes(), /Uploading/);
  finish();
  await upload;
  assert.equal(notes(), "");
});

test("/bot: token shown once, risky changes confirmed, where they were asked; a tag and /who show bots", async () => {
  const calls: string[] = [];
  const api = {
    history: async () => ({ messages: [], more: false }),
    addBot: async (u: string) => (calls.push(`add ${u}`), { username: u, token: "bot_123" }),
    newBotToken: async (u: string) => (calls.push(`token ${u}`), { username: u, token: "bot_456" }),
    deleteBot: async (u: string) => void calls.push(`delete ${u}`),
    setBotAccess: async (u: string, id: number, all: boolean) => void calls.push(`access ${u} ${id} ${all}`),
    removeBot: async (u: string, id: number) => void calls.push(`remove ${u} ${id}`),
    bots: async () => ({ bots: [{ username: "helper", presence: "offline", lastSeenAt: null, conversations: 2, readsAll: 1 }] }),
  } as unknown as Api;
  const make = async (admin: boolean) => {
    const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false });
    m.handleServer({ ...helloAs(admin), conversations: [conv(1, { name: "general", members: ["bryan", "helper"] }), conv(2, { name: "it" })], users: [{ username: "helper", presence: "online", bot: true }, { username: "mary", presence: "online" }] });
    await tick();
    return m;
  };
  const m = await make(true);
  const notes = (id = 1) => allNotes(m, id);
  await m.submit("/bot add @Robo");
  await m.submit("/who");
  assert.match(notes(), /^bot_123$/m); // alone on its line, and it stays
  assert.match(notes(), /helper \(bot\)/);
  await m.submit("/bot all helper");
  assert.deepEqual(calls.splice(0), ["add robo"]);
  m.open(2);
  await tick();
  await m.submit("/bot yes");
  assert.deepEqual(calls.splice(0), ["access helper 1 true"]); // not the conversation open now
  await m.submit("/bot yes");
  await m.submit("/bot delete mary");
  await m.submit("/bot yes");
  assert.deepEqual(calls, []);
  for (const line of ["/bots mentions helper", "/bots remove helper", "/bots renew-token helper", "/bot yes", "/bot delete @helper", "/bot yes"]) await m.submit(line);
  assert.deepEqual(calls.splice(0), ["access helper 2 false", "remove helper 2", "token helper", "delete helper"]);
  await m.submit("/bots");
  assert.match(notes(2), /○ helper +in 2, reads all of 1, last seen never/);
  await m.submit("/bots help");
  assert.match(notes(2), /\/bots create helper/);
  for (const l of pageText(m).split("\n")) assert.ok(displayWidth(l) <= 54, l);

  const p = await make(false);
  for (const line of ["/bot add x1", "/bot all helper", "/bot yes", "/bot delete helper"]) await p.submit(line);
  assert.deepEqual(calls, []);
  await p.submit("/bot remove helper");
  assert.deepEqual(calls, ["remove helper 1"]);
  assert.deepEqual(p.suggest("/bots ").items.map((i) => i.label), ["info", "remove"]);
  assert.deepEqual(p.suggest("/bot remove ").items.map((i) => i.insert), ["@helper "]);

  const items: Item[] = [{ kind: "msg", key: "a", m: msg(1, "helper", "hi") }];
  assert.equal(nameWidth(items), 6);
  assert.equal(nameWidth(items, m.bots), 10);
});

test("threads: below their channel, archived ones leave the list, /thread and /threads work from inside one", async () => {
  const threads = [{ id: 5, name: "fix NVR", archived: false, members: ["bryan"], messages: 1, lastMessageAt: null, joined: true }, { id: 6, name: "old one", archived: true, members: [], messages: 2, lastMessageAt: null, joined: false }];
  const asked: number[] = [];
  const api = { history: async () => ({ messages: [], more: false }), threads: async (id: number) => (asked.push(id), { threads }) } as unknown as Api;
  const sent: ClientMessage[] = [];
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: true, clipboard: false });
  const thread = (id: number, name: string, over: Partial<Conversation> = {}) => conv(id, { type: "group", name, parentId: 2, members: ["bryan"], ...over });
  m.handleServer({ ...helloAs(false), conversations: [thread(6, "a later one"), thread(5, "fix NVR"), conv(3, { name: "zed" }), conv(2, { name: "hermes", members: ["bryan", "hermes"] }), conv(1, { name: "general" })] });
  await tick();
  const ids = () => m.convs.map((c) => c.id);
  assert.deepEqual(ids(), [1, 2, 5, 6, 3]);
  assert.equal(m.label(m.conversation(5)!), "↳ fix NVR");

  m.open(5);
  await tick();
  await m.submit("/thread renew the certs");
  assert.deepEqual(sent.at(-1), { type: "thread", conversationId: 2, name: "renew the certs" });
  await m.submit("/threads create archive the mail"); // a name may start like an action
  assert.deepEqual(sent.at(-1), { type: "thread", conversationId: 2, name: "archive the mail" });
  await m.submit("/threads open FIX nvr");
  assert.deepEqual(sent.at(-1), { type: "thread", conversationId: 2, name: "fix NVR" });
  const before = sent.length;
  for (const [line, want] of [["/threads open nope", /No thread “nope”/], ["/threads nope", /can't “nope”/], ["/threads archive fix NVR", /Open it first/], ["/threads create", /Usage/]] as const) {
    await m.submit(line);
    assert.match(allNotes(m), want);
  }
  assert.equal(sent.length, before);
  asked.length = 0;
  await m.submit("/threads");
  assert.match(allNotes(m, 5), /Threads in #hermes[^]*✓ fix NVR[^]*Archived[^]* {4}old one/);
  m.suggest("/thread ");
  await tick();
  assert.deepEqual(m.suggest("/threads open o").items.map((i) => i.insert), ["old one"]);
  assert.deepEqual(asked, [2, 2]);
  assert.deepEqual(m.suggest("hey @h").items.map((i) => i.insert), ["@hermes "]); // not in the thread yet

  await m.submit("/threads archive");
  assert.deepEqual(sent.at(-1), { type: "archive", conversationId: 5 });
  m.handleServer({ type: "conversation", conversation: thread(5, "fix NVR", { archived: true }), open: false });
  assert.deepEqual([m.current, ids()], [2, [1, 2, 6, 3]]);
  await m.submit("/archive");
  assert.match(lastNote(m), /Only threads/);

  // Someone else archives the one I'm reading: it stays until I leave it. Opening an archived one shows it.
  m.open(6);
  m.handleServer({ type: "conversation", conversation: thread(6, "a later one", { archived: true }), open: false });
  assert.equal(m.current, 6);
  m.handleServer({ type: "conversation", conversation: thread(5, "fix NVR", { archived: true }), open: true });
  assert.deepEqual([m.current, ids()], [5, [1, 2, 5, 3]]);
  m.open(1);
  assert.deepEqual(ids(), [1, 2, 3]);
});

test("web app: nothing is read while the conversation isn't on screen; help leaves out keys", async () => {
  const sent: ClientMessage[] = [];
  const api = { history: async () => ({ messages: [], more: false }) } as unknown as Api;
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: false, clipboard: false, web: true });
  m.looking = false;
  m.handleServer({ ...helloAs(false), conversations: [conv(1, { name: "general", unread: 2, lastReadMessageId: 3, lastMessageId: 5 })] });
  await tick();
  const msg = (id: number, body: string): Message => ({ id, conversationId: 1, username: "mary", kind: "text", body, file: null, createdAt: new Date().toISOString(), editedAt: null });
  m.handleServer({ type: "msg", message: msg(6, "hi @bryan") });
  assert.deepEqual([m.current, m.conversation()!.unread, m.mentioned.has(1), sent.length], [1, 3, true, 0]);

  m.setLooking(true);
  assert.deepEqual(sent, [{ type: "read", conversationId: 1, messageId: 6 }]);
  assert.deepEqual([m.conversation()!.unread, m.markers.get(1)], [0, 3]);
  m.handleServer({ type: "msg", message: msg(7, "again") });
  assert.equal(sent.length, 2);

  await m.submit("/help");
  const help = pageText(m);
  assert.match(help, /^Commands and keys\nTALK\n +\/dm [^]*\/thread[^]*\/logout/);
  assert.doesNotMatch(help, /Ctrl|PgUp|\/upload|\/quit|\/view/);
  assert.equal(m.suggest("/up").items.length, 0);
});

test("/things action name: same for channels and groups, in the singular too; the older commands still work", async () => {
  const sent: ClientMessage[] = [];
  const api = { history: async () => ({ messages: [], more: false }), channels: async () => ({ channels: [{ name: "ops", topic: null, members: 2, joined: false }] }) } as unknown as Api;
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: true, clipboard: false });
  m.handleServer({ ...helloAs(false), conversations: [conv(1, { name: "general" }), conv(4, { type: "group", name: "website", members: ["bryan", "mary"] })] });
  await tick();
  for (const line of ["/channels create #Ops", "/channel create ops", "/channels join ops", "/create #ops", "/join ops"]) {
    sent.length = 0;
    await m.submit(line);
    assert.deepEqual(sent, [{ type: "join", name: "ops" }], line);
  }
  for (const line of ["/groups create web shop @mary", "/group create web shop @mary", "/new web shop @mary", "/group web shop @mary"]) {
    sent.length = 0;
    await m.submit(line);
    assert.deepEqual(sent, [{ type: "group", name: "web shop", usernames: ["mary"] }], line);
  }
  sent.length = 0;
  for (const [line, want] of [["/channels", /#ops/], ["/groups", /website +bryan, mary/], ["/people", /Everyone/], ["/channels help", /\/channels create #name/], ["/channels delete #ops", /can't “delete”/]] as const) {
    await m.submit(line);
    assert.match(allNotes(m), want);
  }
  assert.deepEqual(sent, []);
});

test("/plugins allow-links: shows and sets what a plugin may link to; its answers have them as links", async () => {
  const { model } = setup();
  let links = ["vnc"];
  const set: unknown[][] = [];
  const p = () => ({ name: "portal", url: "http://p", enabled: true, commands: ["assets"], conflicts: [], links });
  const api = {
    history: async () => ({ messages: [], more: false }), commands: async () => ({ things: [] }), adminPlugins: async () => ({ plugins: [p()] }),
    pluginLinks: async (n: string, s: string[]) => (set.push([n, s]), (links = s), { plugin: p() }),
    runCommand: async () => ({ answer: "a", plugin: "portal", text: "PC-12", links: [{ label: "Connect", url: "rustdesk://1" }, { label: "", url: "https://x.example" }], leftOut: ["ssh"] }),
  };
  (model as unknown as { deps: { api: object } }).deps.api = api;
  model.handleServer({ type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin: true }, conversations: [], users: [] });
  await tick();
  const run = async (line: string) => (await model.submit(line), allNotes(model, -1));
  assert.match(await run("/plugins allow-links portal"), /start with: http, https, vnc\n.*\/plugins allow-links portal rustdesk\n.*portal none/);
  assert.match(await run("/plugins allow-links portal rustdesk, ssh"), /http, https, vnc, rustdesk, ssh\n.*Not every terminal/);
  assert.match(await run("/plugins"), /links: also vnc, rustdesk, ssh/);
  await run("/plugins allow-links portal none");
  assert.deepEqual(set, [["portal", ["vnc", "rustdesk", "ssh"]], ["portal", []]]);
  assert.match(await run("/plugins links portal"), /start with: http, https\n/, "its first name still works");
  assert.match(await run("/plugins allow-links nope"), /No plugin named nope/);
  model.handleServer({ type: "commands", things: [{ name: "assets", about: "", list: true, plugin: "portal", actions: [] }] });
  assert.match(await run("/assets"), /Connect: rustdesk:\/\/1\n[^]*Left out: ssh links[^]*\/plugins allow-links portal/);
  assert.deepEqual(model.notices.get(-1)!.find((n) => n.text.startsWith("Connect"))!.links, ["rustdesk://1"]);
});

test("/servers: lists, goes to, adds and names; only where there can be several", async () => {
  const api = { history: async () => ({ messages: [], more: false }) } as unknown as Api;
  const s = (name: string, more: object) => ({ name, host: name, signedIn: true, online: true, current: false, unread: 0, ...more });
  const list = [s("work", { host: "a.internal", username: "al", current: true, version: "1.8.0" }), s("b.internal", { username: "bo", online: false, unread: 2 }), s("c.internal", { signedIn: false, online: false })];
  const did: string[] = [];
  const book = {
    list: () => list,
    open: (n: string) => {
      did.push(`open ${n}`);
      if (n === "down") throw new Error("doesn't know the server down");
    },
    next: () => void did.push("next"),
    toggleAll: () => void did.push("all"),
    add: (n: string) => void did.push(`add ${n}`),
    login: (n: string) => void did.push(`login ${n}`),
    rename: (n: string, to: string) => (did.push(`rename ${n} ${to}`), "ok"),
    remove: async (n: string) => (did.push(`remove ${n}`), `Removed ${n}.`),
  };
  const themes: string[] = [];
  const make = (over: object) => {
    const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false, version: "1.13.0", downloadedFrom: "http://a.internal", ...over });
    return { m };
  };
  const { m } = make({ servers: book, setTheme: (x: string) => themes.push(x), send: (x: { type: string }) => (assert.notEqual(x.type, "theme"), true) });
  m.handleServer(helloAs(false, "1.9.0"));
  await tick();
  assert.equal(m.update as unknown, null); // an older server among several doesn't ask for its older client
  await m.submit("/servers");
  assert.match(allNotes(m), /✓ work +al +a\.internal +v1\.8\.0\n +b\.internal +bo, offline, 2 unread\n +c\.internal +signed out\n\nYour client: 1\.13\.0 from a\.internal\./);
  for (const line of ["/servers open b.internal", "/server add chat.example.com", "/servers add", "/servers login", "/servers rename b.internal home", "/servers remove b.internal", "/servers open down"]) await m.submit(line);
  assert.deepEqual(did, ["open b.internal", "add chat.example.com", "add ", "login ", "rename b.internal home", "remove b.internal", "open down"]);
  assert.match(allNotes(m), /doesn't know the server down/);
  assert.deepEqual(m.suggest("/servers ").items.map((i) => i.label), ["info", "add", "open", "next", "all", "configure", "rename", "login", "sync", "remove"]);
  assert.deepEqual(m.suggest("/servers open ").items.map((i) => i.insert), ["b.internal", "c.internal"]);
  assert.deepEqual(m.suggest("/servers rename w").items.map((i) => i.insert), ["work "]);
  // F10 and F12 go between servers, the first keys are free
  did.length = 0;
  assert.deepEqual(m.keysHere().map((k) => `${k.key} ${k.command}`), ["F1 /help", "F10 /servers next", "F12 /servers all"]);
  for (const key of ["F2", "F3", "F10", "F12"] as const) m.pressKey(key, "", (c) => void m.submit(c));
  await tick();
  assert.deepEqual([did, m.keyHints()], [["next", "all"], []]);
  await m.submit("/theme amber"); // stays on this device
  assert.deepEqual(themes, ["amber"]);

  const one = make({}).m;
  one.handleServer(helloAs(false, "1.9.0"));
  await tick();
  assert.equal(one.update?.to, "1.9.0");
  assert.deepEqual(one.suggest("/serv").items, []);
  assert.deepEqual(one.keysHere().map((k) => k.key), ["F1"]);
  await one.submit("/servers");
  assert.match(allNotes(one), /belongs to one server/);
  await one.submit("/help");
  assert.doesNotMatch(allNotes(one), /servers|add address/);
  assert.match(allNotes(one), /THIS CONVERSATION/);
  m.handleServer(helloAs(false, "1.14.0"));
  assert.equal(m.update?.to, "1.14.0");
});

test("/edit and /delete number the messages while they're typed, and take the number", async () => {
  const list = [msg(1, "bryan", "one"), msg(1, "mary", "two"), msg(1, "bryan", "three"), msg(1, "mary", "four")];
  const { model, sent } = setup({ 1: list });
  model.handleServer({ ...helloAs(true), users: [{ username: "mary", presence: "online" }, { username: "bryan", presence: "online" }] });
  await tick();
  const shown = (text: string) => list.map((m) => model.numbers(text)?.get(m.id) ?? 0);
  assert.deepEqual(shown("/edit"), [2, 0, 1, 0]);
  assert.deepEqual(shown("/edit 2"), [2, 0, 1, 0]);
  assert.deepEqual(shown("/delete "), [4, 3, 2, 1]);
  assert.deepEqual(shown("/delete @ma"), [4, 3, 2, 1]);
  assert.deepEqual(shown("/delete @mary 2"), [0, 2, 0, 1]);
  for (const t of ["", "/ed", "/edit new text", "hi /edit"]) assert.equal(model.numbers(t), null, t);

  let draft = "";
  model.on("draft", (t) => (draft = t));
  await model.submit("/edit 2");
  assert.equal(draft, "/edit one");
  assert.equal(model.numbers("/edit 1"), null); // now it's the new text
  await model.submit("/edit 1");
  assert.deepEqual(sent.at(-1), { type: "edit", messageId: list[0]!.id, body: "1" });
  await model.submit("/edit 2");
  model.typed("never mind");
  await model.submit("/edit fixed");
  assert.deepEqual(sent.at(-1), { type: "edit", messageId: list[2]!.id, body: "fixed" }); // the last one again
  await model.submit("/edit 9");
  assert.match(lastNote(model), /no number 9/);

  await model.submit("/delete 3");
  assert.match(allNotes(model), /mary: two/);
  await model.submit("/delete yes");
  assert.deepEqual(sent.at(-1), { type: "delete", messageId: list[1]!.id });
  const before = sent.length;
  await model.submit("/delete");
  await model.submit("/delete yes");
  assert.equal(sent.length, before);

  model.handleServer(helloAs(false));
  assert.equal(model.numbers("/delete "), null);
});

test("a bot's live output: the latest text, until it posts, clears it or goes quiet", async () => {
  let now = 1000;
  const m = new ChatModel({ api: { history: async () => ({ messages: [], more: false }) } as unknown as Api, send: () => true, notify: () => {}, localFiles: true, clipboard: false, now: () => now });
  m.handleServer(helloAs(false));
  await tick();
  const say = (text: string) => m.handleServer({ type: "progress", conversationId: 1, username: "helper", text });
  say("thin");
  say("thinking\u001b[31m\nmore");
  assert.deepEqual(m.progressIn(1), [{ username: "helper", text: "thinking [31m\nmore", writing: false }]);
  assert.deepEqual(m.progressIn(2), []);
  say("");
  assert.deepEqual(m.progressIn(1), []);
  say("again");
  m.handleServer({ type: "msg", message: msg(1, "helper", "done") });
  assert.deepEqual(m.progressIn(1), []);
  say("stuck");
  now += 16_000;
  assert.deepEqual(m.progressIn(1), []);
});

test("people: those I write with first, then who's online; the sidebar shares its rows", async () => {
  const m = new ChatModel({ api: { history: async () => ({ messages: [], more: false }) } as unknown as Api, send: () => true, notify: () => {}, localFiles: true, clipboard: false });
  m.handleServer({ ...helloAs(false), conversations: [conv(1, { name: "general" }), conv(2, { type: "dm", name: null, members: ["bryan", "zed"] })], users: [{ username: "bryan", presence: "online" }, { username: "zed", presence: "offline" }, { username: "al", presence: "offline" }, { username: "mo", presence: "online" }, { username: "bo", presence: "online", bot: true }] });
  await tick();
  assert.deepEqual(people(m).map((p) => [p.name, p.dm?.id, p.bot]), [["zed", 2, false], ["bo", undefined, true], ["mo", undefined, false], ["al", undefined, false]]);
  assert.deepEqual([split(20, 3, 4), split(20, 30, 4), split(20, 30, 40), split(20, 3, 40), split(20, 5, 0)], [[16, 4], [16, 4], [10, 10], [3, 17], [20, 0]]);
});

test("/channels set bots: shows it, asks before all, works on the open one", async () => {
  const calls: string[] = [];
  const api = { history: async () => ({ messages: [], more: false }), setBotMode: async (id: number, mode: string) => void calls.push(`${id} ${mode}`) } as unknown as Api;
  const sent: ClientMessage[] = [];
  const make = async (admin: boolean) => {
    const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: true, clipboard: false });
    m.handleServer({ ...helloAs(admin), conversations: [conv(1, { name: "hermes", members: ["bryan", "helper"], botsRead: true }), conv(2, { type: "group", name: "site", bots: "mentions" }), conv(3, { type: "dm", name: null, members: ["bryan", "helper"] })], users: [{ username: "helper", presence: "online", bot: true }] });
    await tick();
    m.open(1);
    await tick();
    return m;
  };
  const m = await make(true);
  await m.submit("/channels set");
  assert.equal(m.panel!.spec.title, "Settings of #hermes");
  m.leavePanel();
  await m.submit("/channels set bots");
  assert.match(allNotes(m), /#hermes, bots: auto .*\nRight now: a bot gets every message/);
  await m.submit("/channels set bots all");
  assert.match(lastNote(m), /Confirm with: \/channels yes/);
  m.open(2);
  await tick();
  await m.submit("/channels yes");
  assert.deepEqual(calls.splice(0), ["1 all"]); // the one it was about
  await m.submit("/channels yes");
  assert.match(lastNote(m), /Nothing to confirm/);
  await m.submit("/group set bots"); // not a group named "set"
  assert.match(allNotes(m), /site, bots: mentions/);
  await m.submit("/groups set bots auto");
  await m.submit("/channel set bots Mentions");
  assert.deepEqual(calls.splice(0), ["2 auto", "2 mentions"]);
  for (const line of ["/channels set bots some", "/channels set #x bots all", "/channels set color"]) await m.submit(line);
  m.open(3);
  await tick();
  await m.submit("/channels set bots all");
  assert.match(lastNote(m), /always gets every message/);
  const p = await make(false);
  await p.submit("/channels set bots all");
  assert.match(lastNote(p), /Only admins/);
  assert.deepEqual(calls, []);
  assert.deepEqual(sent.filter((x) => x.type === "group"), []);
});

test("a bot thinks until it writes its answer; losing its connection ends that", async () => {
  const { model: m } = setup({ 1: [] });
  m.handleServer({ ...helloAs(false), users: [{ username: "helper", presence: "online", bot: true }, { username: "mary", presence: "online" }] });
  await tick();
  const typing = (username: string) => m.handleServer({ type: "typing", conversationId: 1, username });
  const progress = (text: string, writing?: boolean) => m.handleServer({ type: "progress", conversationId: 1, username: "helper", text, writing });
  typing("helper");
  assert.equal(m.activity(1), "helper is thinking…");
  typing("mary");
  progress("hmm");
  assert.equal(m.activity(1), "helper is thinking… · mary is typing…");
  progress("The NVR", true);
  assert.equal(m.activity(1), "mary, helper are typing…".replace("mary, helper", "helper, mary"));
  progress("");
  assert.equal(m.activity(1), "mary is typing…");
  typing("helper");
  progress("hmm");
  m.handleServer({ type: "presence", username: "helper", presence: "offline", bot: true });
  assert.deepEqual([m.activity(1), m.progressIn(1)], ["mary is typing…", []]);
  assert.equal(m.activity(null), "");
});

test("plugin commands: the same rules as ours; the text goes to the server as typed, and the answer is a private note", async () => {
  const { model, sent } = setup();
  const runs: unknown[][] = [];
  const things = [{ name: "dice", about: "kinds of dice", list: true, plugin: "games", actions: [{ name: "roll", example: "2d6", optional: true, hint: "roll some" }, { name: "find", example: "words", hint: "search" }, { name: "stats", hint: "numbers" }] }, { name: "coins", about: "coins", list: false, plugin: "games", actions: [{ name: "create", example: "name", hint: "new" }] }];
  let listed: unknown = [];
  let fresh = 0;
  let result: () => Promise<unknown> = async () => ({ plugin: "games", text: "4 + 3 = 7\nsee /quit", links: [{ label: "Rules", url: "https://example.com/dice" }] });
  (model as unknown as { deps: { api: object } }).deps.api = { history: async () => ({ messages: [], more: false }), commands: async (f: boolean) => ((fresh += f ? 1 : 0), { things: listed }), runCommand: (...a: unknown[]) => (runs.push(a), result()) };
  model.handleServer({ type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin: false }, conversations: [], users: [] });
  await tick();
  const shown = () => (model.notices.get(-1) ?? []).map((n) => [n.tone, n.text]);
  const last = async (text: string) => (await model.submit(text), allNotes(model, -1));
  assert.deepEqual(model.suggest("/di").items, []);
  assert.equal(helpLines(false).includes("FROM PLUGINS"), false);

  model.handleServer({ type: "commands", things });
  assert.deepEqual(model.suggest("/di").items.map((i) => i.insert), ["/dice "]);
  assert.match(await last("/help"), /FROM PLUGINS\n  \/post +share the last answer here\n  \/dice +kinds of dice\n    roll 2d6 +roll some/);
  listed = things;
  await model.submit("/dice Find two  words 'x' ");
  assert.deepEqual(runs.at(-1), ["dice", "find", "two  words 'x'"]);
  assert.deepEqual(shown(), [["info", "From games, only you see this:"], ["answer", "4 + 3 = 7"], ["answer", "see /quit"], ["answer", "Rules: https://example.com/dice"]]);
  for (const bare of ["/dice", "/dice list"]) {
    await model.submit(bare);
    assert.deepEqual(runs.at(-1), ["dice", null, ""]);
  }
  await model.submit("/coin add euro"); // one or several, and add = create, like for ours
  assert.deepEqual(runs.at(-1), ["coins", "create", "euro"]);

  let asked = runs.length;
  assert.match(await last("/dice help"), /^\/dice: what it can do\n  \/dice +kinds of dice\n  \/dice roll 2d6 +roll some/);
  assert.match(await last("/coins"), /\/coins create name +new/);
  assert.equal(await last("/dice find"), "Usage: /dice find words");
  assert.equal(await last("/dice stats now"), "Nothing goes after /dice stats");
  assert.equal(fresh, 0);
  assert.match(await last("/dice fly"), /\/dice can't “fly”. It can:/);
  assert.equal(fresh, 1, "it looks for a new action first");
  assert.equal(runs.length, asked);
  listed = [{ ...things[0]!, actions: [...things[0]!.actions, { name: "fly", hint: "new" }] }];
  await model.submit("/dice fly");
  assert.deepEqual(runs.at(-1), ["dice", "fly", ""]);

  // A default action: for what isn't an action, list or help. As typed.
  listed = [{ ...things[0]!, default: "find" }, things[1]!];
  model.handleServer({ type: "commands", things: listed as typeof things });
  for (const [line, action, text] of [["/dice 1995  Pro", "find", "1995  Pro"], ["/dice find stats", "find", "stats"], ["/dice stats", "stats", ""], ["/dice list", null, ""]] as const) {
    await model.submit(line);
    assert.deepEqual(runs.at(-1), ["dice", action, text]);
  }
  assert.match(await last("/dice help"), /\/dice \[find\] words +search/);
  assert.equal(await last("/dice find"), "Usage: /dice find words");
  await model.submit("/coin create 1");
  assert.deepEqual(runs.at(-1), ["coins", "create", "1"]);
  assert.deepEqual(model.suggest("/coin ").items.map((i) => i.insert), ["create "]);
  result = async () => ({ plugin: "games", text: "x", links: [], private: true });
  assert.match(await last("/dice 1"), /only you see this \(private: \/post can't share it\):/);

  result = async () => Promise.reject(Object.assign(new Error("Not found"), { status: 404 })); // also a server without plugins
  await model.submit("/nope x");
  assert.deepEqual(shown(), [["error", "Unknown command /nope. Try /help"]]);
  result = async () => Promise.reject(Object.assign(new Error("dice isn't answering right now."), { status: 502 }));
  await model.submit("/dice");
  assert.deepEqual(shown(), [["error", "dice isn't answering right now."]]);
  asked = runs.length;
  await model.submit("/etc/passwd");
  assert.equal(runs.length, asked);
  assert.deepEqual(sent, []);
});

test("plugins can't have a word the chat understands itself", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "model.ts"), "utf8");
  const body = src.slice(src.indexOf("private async command("));
  const words = [...body.matchAll(/^        case "(\w+)":/gm)].map((m) => m[1]!);
  assert.ok(words.length > 50);
  assert.deepEqual(words.filter((w) => !BUILT_IN.has(w)), []);
  for (const w of ["channel", "user", "bots", "server", "logout"]) assert.ok(BUILT_IN.has(w));
});

test("/plugins: for admins; a new secret and deleting ask first, and the secret stays on screen", async () => {
  const calls: string[] = [];
  const info = { name: "dice", url: "http://dice:8080/", enabled: true, commands: ["dice"], ms: 12, conflicts: [{ name: "theme", owner: null }] };
  let checked: object = { plugin: { ...info, conflicts: [] }, added: [], removed: [] };
  const api = {
    history: async () => ({ messages: [], more: false }),
    commands: async () => ({ things: [] }),
    adminPlugins: async (quick = false) => (calls.push(quick ? "quick" : "list"), { plugins: [info, { ...info, name: "casino", ms: undefined, problem: "can't reach it (ECONNREFUSED)", conflicts: [] }] }),
    addPlugin: async (name: string, url: string) => (calls.push(`add ${name} ${url}`), { name, secret: "dxp_1" }),
    adminPlugin: async (name: string, action: string, url?: string) => (calls.push([action, name, url].filter(Boolean).join(" ")), action === "secret" ? { secret: "dxp_2", watching: true } : checked),
    renamePlugin: async (name: string, to: string) => (calls.push(`rename ${name} ${to}`), { name: to }),
  } as unknown as Api;
  const make = (isAdmin: boolean) => {
    const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false, serverUrl: "http://chat.test" });
    m.handleServer({ type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin }, conversations: [], users: [] });
    return m;
  };
  const m = make(true);
  const notes = (x = m) => allNotes(x, -1);
  await m.submit("/plugins");
  assert.match(notes(), /● dice   http:\/\/dice:8080\/   answers in 12 ms\n    \/dice\n    can't have \/theme: it's the chat's own\n✗ casino.*\n    can't reach it/);
  for (const word of ["connect", "create"]) {
    await m.submit(`/plugins ${word} Games http://Games:8080/Path`);
    assert.equal(calls.at(-1), "add games http://Games:8080/Path");
  }
  assert.match(notes(), /Then: \/plugins refresh games/); // a server that doesn't keep asking
  assert.match(notes(), /dxp_1\n[\s\S]*http:\/\/chat\.test\/docs\/plugins/);
  const said = async (line: string) => (await m.submit(line), m.notices.get(-1)!.at(-1)!.text);
  assert.equal(await said("/plugin check dice"), "dice: 1 command, no new ones");
  checked = { plugin: { ...info, name: "portal", commands: ["assets", "devices", "lookup"], conflicts: [] }, added: ["assets", "lookup"], removed: ["old"] };
  assert.equal(await said("/plugins refresh portal"), "portal: 3 commands, 2 new: /assets, /lookup, 1 gone: /old");
  checked = { plugin: { ...info, ms: undefined, problem: "can't reach it (ECONNREFUSED)" }, added: [], removed: [] };
  assert.equal(await said("/plugins refresh dice"), "dice: can't reach it (ECONNREFUSED). It keeps its 1 command");
  assert.match(await said("/plugins rename portal Store"), /portal is now called store/);
  assert.equal(calls.at(-1), "rename portal store");
  assert.equal(await said("/plugins rename portal"), "Usage: /plugins rename portal games");
  assert.ok(!m.suggest("/plugins c").items.some((i) => /create|check/.test(i.label)));
  assert.match(notes(), /dxp_1/); // until Esc
  m.hideNotes();
  calls.length = 0;
  await m.submit("/plugins renew-secret dice");
  assert.deepEqual(calls, ["quick"]);
  await m.submit("/plugins yes");
  assert.equal(calls.at(-1), "secret dice");
  assert.match(notes(), /I'll tell you here as soon as dice answers, for the next 10 minutes\.\n[\s\S]*dxp_2/);
  await m.submit("/plugins delete dice");
  await m.submit("/plugins off dice"); // something else in between
  await m.submit("/plugins yes");
  assert.match(notes(), /Nothing to confirm/);
  assert.ok(!calls.includes("delete dice"));
  await m.submit("/plugins delete nope");
  assert.match(notes(), /No plugin named nope/);
  m.suggest("/plugins refresh ");
  await tick();
  assert.deepEqual(m.suggest("/plugins refresh d").items.map((i) => i.insert), ["dice"]);

  const p = make(false);
  calls.length = 0;
  for (const line of ["/plugins", "/plugins create x http://x", "/plugin yes"]) await p.submit(line);
  assert.match(notes(p), /Only admins can use \/plugins/);
  assert.deepEqual(p.suggest("/plug").items, []);
  assert.deepEqual(calls, []);
  assert.ok(!helpLines(false).some((l) => /plugin/.test(l)) && helpLines(true).some((l) => /\/plugins/.test(l)));
});

test("plugins from GitHub: what's asked for is shown, secrets are typed hidden; access", async () => {
  const calls: unknown[][] = [];
  const sent: unknown[] = [];
  const settings = [{ name: "API_KEY", about: "from example.com", required: true }];
  const source = (set: boolean) => ({ repo: "someone/weather", ref: null, sha: "a".repeat(40), previous: null, hosts: ["api.example.com"], identity: false, settings: settings.map((s) => ({ ...s, set })) });
  const info = (set: boolean) => ({ name: "weather", url: "https://github.com/someone/weather", enabled: true, commands: ["weather"], conflicts: [], source: source(set), access: [{ command: null, everyone: false, admins: true, users: [] }, { command: "weather", everyone: false, admins: false, users: ["mary", "tom"] }] });
  const base = { id: "x1", kind: "install", name: "weather", about: "the weather", repo: "someone/weather", ref: null, private: false, sha: "a".repeat(40), date: "2026-12-01T10:00:00Z", message: "First", files: 2, bytes: 2048, hosts: ["api.example.com"], settings, identity: false };
  const rec = (name: string, answer: unknown) => async (...a: unknown[]) => (calls.push([name, ...a]), answer);
  const api = {
    history: async () => ({ messages: [], more: false }),
    commands: async () => ({ things: [] }),
    adminPlugins: async () => ({ plugins: [info(false)] }),
    installPlugin: rec("install", { approval: base }),
    changePlugin: rec("change", { approval: { ...base, id: "x2", kind: "update", sha: "b".repeat(40), from: "a".repeat(40), identity: true, added: { hosts: ["cdn.example.com"], settings: [], identity: true }, changes: { url: "https://github.com/c", total: 12, commits: [{ sha: "bbbbbbb", message: "Second" }], files: ["plugin.mjs"], fileCount: 1, rewritten: false } } }),
    approvePlugin: rec("approve", { plugin: info(false) }),
    setPlugin: rec("set", { plugin: info(true) }),
    pluginAccess: rec("access", { plugin: info(true) }),
  } as unknown as Api;
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: true, clipboard: false });
  m.handleServer({ type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin: true }, conversations: [conv(1, { name: "general" }), conv(2, { name: "it" })], users: [{ username: "mary", presence: "online" }, { username: "tom", presence: "online" }] as never });
  await tick();
  const said = async (line: string) => (await m.submit(line), allNotes(m));

  const ask = await said("/plugins install https://github.com/Someone/weather");
  assert.deepEqual(calls.at(-1), ["install", "https://github.com/Someone/weather", undefined]);
  for (const part of ["https://github.com/someone/weather\n", "a".repeat(40), "web       api.example.com", "API_KEY: from example.com", "people    the username", "Only install code you trust", "/plugins yes"]) assert.ok(ask.includes(part), part);
  assert.match(await said("/plugins yes"), /Done: weather is at commit aaaaaaa\.\nIt needs API_KEY \(from example\.com\): \/plugins set weather API_KEY/);
  assert.deepEqual(calls.at(-1), ["approve", "x1"]);
  assert.match(await said("/plugins yes"), /Nothing to confirm/);
  const more = await said("/plugins update weather");
  assert.match(more, /⚠ IT ASKS FOR MORE THAN BEFORE:\n    web access to cdn\.example\.com\n    THE SSO IDENTITY/);
  assert.match(more, /Second\n    and 11 more/);

  // A secret: hidden, goes to the server only as a setting; never a message, never a command
  sent.length = 0;
  await m.submit("/plugins set weather api_key");
  assert.ok(m.asking);
  m.typed("hunter2");
  assert.deepEqual(m.suggest("/pl").items, []);
  await m.submit("hunter2");
  assert.equal(m.asking, null);
  assert.deepEqual(calls.at(-1), ["set", "weather", "API_KEY", "hunter2"]);
  assert.ok(!JSON.stringify([...m.notices]).includes("hunter2"));
  const before = calls.length;
  assert.match(await said("/plugins set weather API_KEY hunter3"), /Don't type the value here/);
  for (const giveUp of [() => m.submit(""), () => m.cancelAsking(), () => m.open(2)]) {
    m.open(1);
    await m.submit("/plugins set weather API_KEY");
    assert.ok(m.asking);
    await giveUp();
    assert.equal(m.asking, null);
  }
  assert.equal(calls.length, before);
  assert.ok(!sent.some((x) => ["send", "typing"].includes((x as { type: string }).type)), JSON.stringify(sent));

  assert.match(await said("/plugins access"), /weather: admins\n    \/weather: @mary, @tom/);
  await m.submit("/plugins access /weather @mary, tom");
  assert.deepEqual(calls.at(-1), ["access", "/weather", ["@mary", "tom"]]);
  m.suggest("/plugins access ");
  await tick();
  assert.deepEqual(m.suggest("/plugins access ").items.map((i) => i.label), ["/weather", "weather"]);
  assert.deepEqual(m.suggest("/plugins access /weather ").items.map((i) => i.label), ["admins", "everyone", "@mary", "@tom", "@bryan"]);
  assert.deepEqual(m.suggest("/plugins access /weather @mary @t").items.map((i) => i.insert), ["@tom "]);
  assert.deepEqual(m.suggest("/plugins set weather a").items.map((i) => i.insert), ["API_KEY"]);
  assert.ok(m.suggest("/plugins re").items.some((i) => i.label.includes("renew-secret")) && !m.suggest("/plugins se").items.some((i) => /secret/.test(i.label)));
});

test("/post: the last answer shown in this conversation, once; never an older one or another conversation's", async () => {
  const { model } = setup();
  const posts: unknown[][] = [];
  let n = 0;
  let fail: { status: number } | null = null;
  Object.assign((model as unknown as { deps: { api: object } }).deps.api, {
    commands: async () => ({ things: [{ name: "dice", about: "kinds", list: true, plugin: "dice", actions: [] }] }),
    runCommand: async () => (fail ? Promise.reject(Object.assign(new Error("no"), fail)) : { answer: `a${++n}`, plugin: "dice", text: "7", links: [] }),
    postAnswer: async (...a: unknown[]) => (posts.push(a), fail ? Promise.reject(Object.assign(new Error("no"), fail)) : {}),
  });
  model.handleServer({ type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin: false }, conversations: [conv(1, { name: "general" }), conv(2, { name: "it" })], users: [] });
  await tick();
  const last = () => model.notices.get(model.current!)?.at(-1)?.text ?? "";
  await model.submit("/post");
  assert.match(last(), /Nothing to post here.*like \/dice/);
  await model.submit("/dice");
  model.open(2);
  await model.submit("/post");
  assert.match(last(), /Nothing to post here/);
  model.open(1);
  fail = { status: 502 };
  await model.submit("/post"); // the server is away: it can be tried again
  fail = null;
  await model.submit("/post");
  assert.deepEqual(posts.splice(0), [["a1", 1], ["a1", 1]]);
  await model.submit("/post");
  assert.equal(posts.length, 0);
  await model.submit("/dice");
  fail = { status: 422 };
  await model.submit("/dice"); // an error is on screen now
  fail = null;
  await model.submit("/post");
  assert.equal(posts.length, 0);
  // A posted answer: no mention, no /edit
  model.handleServer({ type: "msg", message: msg(2, "mary", "@bryan 7", { plugin: "dice" }) });
  assert.equal(model.mentioned.has(2), false);
  model.handleServer({ type: "msg", message: msg(1, "bryan", "/dice (dice plugin)\n7", { plugin: "dice" }) });
  await model.submit("/edit");
  assert.match(last(), /no message here to edit/);
});

test("/settings: lists, changes, asks before deleting files, and hides keys", async () => {
  const calls: string[] = [];
  const api = {
    history: async () => ({ messages: [], more: false }),
    commands: async () => ({ things: [] }),
    adminPlugins: async () => ({ plugins: [{ name: "weather", url: "", enabled: true, commands: [], conflicts: [], guide: "## 1. Get a key", source: { repo: "", ref: null, sha: "abc", previous: null, hosts: [], identity: false, settings: [{ name: "API_KEY", about: "a key", required: true, set: false }, { name: "CITY", about: "where", required: false, secret: false, set: true, value: "Oslo" }] } }] }),
    setPlugin: async (name: string, s: string, value: string | null) => (calls.push(`${name} ${s}=${value}`), {}),
    connectors: async () => ({ connectors: [] }),
    settings: async () => ({ settings: [{ name: "upload-limit", set: false, value: "50 MB" }, { name: "giphy-key", secret: true, set: true, value: null }] }),
    setSetting: async (name: string, value: string | null) => (calls.push(`${name}=${value}`), { setting: name === "giphy-key" ? { name, secret: true, set: true, value: null } : { name, set: value !== null, value: value ?? "x" }, notes: ["a note"] }),
  } as unknown as Api;
  const sent: ClientMessage[] = [];
  const model = new ChatModel({ api, send: (m) => (sent.push(m), true), notify: () => {}, localFiles: false, clipboard: false });
  model.handleServer({ type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin: true }, conversations: [conv(1)], users: [] });
  model.open(1);
  await tick();
  sent.length = 0;
  const said = () => allNotes(model, 1);
  await model.submit("/settings");
  const panel = () => model.panel!;
  const field = (name: string) => panel().spec.rows.flatMap((r) => ("field" in r && r.field.name === name ? [r.field] : []))[0]!;
  assert.deepEqual(panel().rows().map((r) => ("heading" in r ? `# ${r.heading}` : "field" in r ? r.field.name : `> ${r.link.name}`)), ["# You", "theme", "> notifications", "# #c1", "name", "notifications", "topic", "bots", "# For everyone", "> server", "> admins", "> bots", "> plugin weather"]);
  // Nothing is sent before it's saved, and leaving asks once
  panel().set(field("topic"), "all of it");
  panel().turn(field("notifications"));
  assert.equal(panel().count, 2);
  assert.equal(sent.length, 0);
  assert.equal(model.leavePanel(), false);
  assert.match(panel().note!.text, /2 changes aren't saved yet/);
  await panel().save();
  assert.deepEqual(sent.splice(0), [{ type: "topic", conversationId: 1, topic: "all of it" }, { type: "notify", conversationId: 1, level: "mentions" }]);
  assert.equal(field("notifications").value, "mentions");
  assert.deepEqual([panel().count, panel().note], [0, { text: "Saved.", bad: false }]);
  // Back goes to where it was opened from
  const links = () => panel().rows().flatMap((r) => ("link" in r ? [r.link] : []));
  model.openLink(() => links()[1]!.open());
  await tick();
  assert.equal(panel().spec.title, "Settings of this server");
  assert.deepEqual([shownValue(field("upload-limit"), "", false), shownValue(field("giphy-key"), "", false)], ["50 MB (default)", "set (hidden)"]);
  model.leavePanel();
  await tick();
  assert.equal(panel().spec.title, "Settings");
  model.openLink(() => links().find((l) => l.name === "plugin weather")!.open());
  await tick();
  // A plugin's own: what doesn't say it isn't a secret is one
  assert.deepEqual([panel().spec.state, field("API_KEY").secret, field("CITY").secret, field("CITY").value], ["missing: API_KEY", true, undefined, "Oslo"]);
  panel().set(field("API_KEY"), "k1");
  panel().set(field("CITY"), "");
  assert.equal(shownValue(field("API_KEY"), "k1", true), "•••••• (new)");
  assert.equal(shownValue(field("github-token"), "", false), "type one to change it"); // the server doesn't say whether there is one
  await panel().save();
  assert.deepEqual(calls.splice(0), ["weather API_KEY=k1", "weather CITY=null"]);
  panel().spec.guide!();
  assert.equal(model.page!.title, "Set up weather");
  model.page!.fill!();
  assert.equal(panel().spec.title, "Plugin weather");
  model.leavePanel();
  assert.equal(model.panel, null);
  await model.submit("/settings server");
  panel().set(field("giphy-key"), "");
  panel().undo(field("giphy-key"));
  assert.equal(panel().count, 0);
  await model.submit("/settings set upload-limit 100 MB");
  assert.match(said(), /a note/);
  await model.submit("/setting set upload-limit");
  assert.match(said(), /now: 50 MB\nChange it: \/settings set upload-limit 50/);
  await model.submit("/settings unset upload-limit");
  await model.submit("/settings set keep-files 30");
  assert.match(said(), /older than 30 days\?[\s\S]*\/settings yes/);
  await model.submit("/settings yes");
  await model.submit("/settings yes");
  assert.match(said(), /Nothing to confirm/);
  await model.submit("/settings set -y keep-files 7");
  await model.submit("/settings set keep-files forever");
  await model.submit("/settings set giphy-key abc");
  assert.match(said(), /Don't type it here/);
  await model.submit("/settings set giphy-key");
  assert.ok(model.asking);
  await model.submit("sekret");
  assert.doesNotMatch(JSON.stringify([...model.notices]), /sekret/);
  await model.submit("/settings set nope 1");
  assert.match(said(), /No setting “nope”/);
  assert.deepEqual(calls, ["upload-limit=100 MB", "upload-limit=null", "keep-files=30", "keep-files=7", "keep-files=forever", "giphy-key=sekret"]);
  assert.deepEqual(model.suggest("/settings set up").items.map((i) => i.insert), ["upload-limit "]);
});

test("messages and edits that arrive while their conversation is loading aren't lost", async () => {
  let answer = (_: unknown) => {};
  const api = { history: () => new Promise((r) => (answer = r)), commands: async () => ({ things: [] }) } as unknown as Api;
  const model = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: false, clipboard: false });
  model.handleServer({ type: "hello", protocol: 2, user: { id: 1, username: "bryan", isAdmin: false }, conversations: [conv(1)], users: [] });
  model.open(1);
  const old = msg(1, "mary", "before");
  const late = msg(1, "mary", "while loading");
  model.handleServer({ type: "msg", message: late });
  model.handleServer({ type: "msg", message: { ...old, body: "before, edited", editedAt: "2026-12-19T10:00:00.000Z" } });
  model.handleServer({ type: "msg", message: msg(1, "mary", "an edit of something older", { id: 1, editedAt: "2026-12-19T10:00:00.000Z" }) });
  answer({ messages: [old], more: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(model.messages.get(1)!.map((m) => m.body), ["before, edited", "while loading"]);
});

test("lists get a page and leave nothing behind; a plugin's longer answer gets one too, with its note for /post", async () => {
  const sent: ClientMessage[] = [];
  let answer: (a: object) => void = () => {};
  const posted: unknown[] = [];
  const api = {
    history: async () => ({ messages: [], more: false }),
    commands: async () => ({ things: [] }),
    channels: async () => ({ channels: [{ name: "it", topic: null, members: 2, joined: true }] }),
    sshCode: async () => ({ code: "ABCD-EFGH", minutes: 10, command: "ssh -p 1122 devx.internal", fingerprint: null }),
    runCommand: () => new Promise((r) => (answer = r)),
    postAnswer: async (...a: unknown[]) => posted.push(a),
  } as unknown as Api;
  const notified: string[] = [];
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: (title) => notified.push(title), localFiles: true, clipboard: false });
  m.handleServer({ ...helloAs(false), users: [{ username: "mary", presence: "online" }] });
  await tick();
  m.handleServer({ type: "commands", things: [{ name: "stock", about: "what we have", list: true, actions: [{ name: "find", hint: "search", example: "words" }], plugin: "portal" }] });
  m.open(1);
  const page = () => m.page;
  const notes = () => (m.notices.get(1) ?? []).map((n) => n.text);

  for (const [line, title] of [["/channels", "Channels"], ["/help", "Commands and keys"], ["/channels help", "/channels: what you can do"], ["/who", "Members of #general"], ["/theme", "Themes"], ["/ssh", "Sign in over SSH"], ["/stock help", "/stock: what it can do"]] as const) {
    await m.submit(line);
    assert.equal(m.page?.title, title);
    m.closePage();
    assert.deepEqual([m.page, notes()], [null, []], line);
  }
  await m.submit("/channels");
  m.typed("/edi");
  await m.submit("");
  assert.equal(m.page?.title, "Channels", "it stays while you type");
  m.typed("/edit ");
  assert.equal(m.page as unknown, null, "but the numbers for /edit are next to the messages");
  await m.submit("/channels nope");
  assert.equal(m.page, null);
  assert.match(notes().join(), /can't “nope”/, "errors stay in the chat");

  // Covered: messages aren't read yet, and they notify
  await m.submit("/channels");
  sent.length = 0;
  m.handleServer({ type: "msg", message: { id: 900, conversationId: 1, username: "mary", kind: "text", body: "psst", file: null, createdAt: new Date().toISOString(), editedAt: null } });
  assert.deepEqual([m.conversation()!.unread, sent, notified], [1, [], ["mary in #general"]]);
  m.closePage();
  assert.deepEqual([m.conversation()!.unread, sent], [0, [{ type: "read", conversationId: 1, messageId: 900 }]]);
  assert.equal(m.markers.has(1), true);

  const long = { answer: "a1", plugin: "portal", text: Array.from({ length: 9 }, (_, i) => `row ${i}`).join("\n"), links: [{ url: "rustdesk://1" }] };
  const run = async (meanwhile: () => void, a: object = long) => {
    const done = m.submit("/stock");
    await tick();
    meanwhile();
    answer(a);
    await done;
  };
  await run(() => {}, { ...long, text: "just this", links: [] });
  assert.equal(page(), null, "a short one is a note");
  await run(() => {});
  assert.equal(page()?.title, "From portal");
  assert.deepEqual((page() as { links?: string[] }).links, ["rustdesk://1"]);
  assert.match(page()!.hint!, /\/post shares it/);
  m.closePage();
  assert.ok(notes().includes("row 8"));
  await m.submit("/post");
  assert.deepEqual(posted, [["a1", 1]]);
  await run(() => {}, { ...long, private: true });
  assert.match(page()!.hint!, /can't share it/);
  m.closePage();

  // Busy with something else when it comes: only the note
  for (const busy of [() => m.typed("hel"), () => m.open(2), () => m.setLooking(false), () => void m.submit("hello")]) {
    m.setLooking(true);
    m.open(1);
    await run(busy);
    assert.equal(m.page, null);
    assert.ok(notes().includes("row 8"));
  }
});

test("a connector's channel: its commands only where they work, who gets what's typed, and confirming", async () => {
  const runs: unknown[] = [];
  let answer: object = {};
  const line = msg(2, "Jane ⇄", "↳ Invoice: where is it, @bryan?", { outside: { name: "Jane" }, threadId: 6 });
  const api = {
    history: async (id: number) => ({ messages: id === 2 ? [line] : [], more: false }),
    commands: async () => ({ plugins: [] }),
    threads: async () => ({ threads: [{ id: 6, name: "Invoice", archived: false, members: [], messages: 1, lastMessageAt: null, joined: false, assignee: "mary", pinned: true }] }),
    runConnector: async (...a: unknown[]) => (runs.push(a), answer),
  } as unknown as Api;
  const sent: ClientMessage[] = [];
  const notes: string[] = [];
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: (t) => notes.push(t), localFiles: true, clipboard: false });
  const commands = [
    { name: "reply", where: "thread", sends: true, example: "Thanks!", hint: "answer the sender" },
    { name: "forward", where: "thread", sends: true, addressed: true, example: "tom@acme.com hi", hint: "pass it on" },
    { name: "trash", where: "thread", confirm: true, hint: "throw it away" },
    { name: "assign", where: "thread", example: "@mary", hint: "who takes care of it" },
    { name: "compose", where: "channel", sends: true, example: "jane@acme.com hi", hint: "write to someone" },
  ];
  const thread = conv(5, { type: "group", name: "Order", parentId: 2, members: ["bryan", "mary"], connector: { name: "email", linked: true, to: { reply: "Jane, Tom" } } });
  m.handleServer({ ...helloAs(false), conversations: [conv(1, { name: "general" }), conv(2, { name: "support", members: ["bryan", "mary"], connector: { name: "email", commands } }), thread], users: [{ username: "mary", presence: "online" }] });
  await tick();
  const labels = (t: string) => m.suggest(t).items.map((i) => i.label);
  assert.ok(!labels("/rep").some((l) => l.startsWith("/reply"))); // #general has no connector
  m.open(2);
  await tick();
  assert.ok(labels("/comp").some((l) => l.startsWith("/compose")));
  assert.ok(!labels("/rep").some((l) => l.startsWith("/reply")));
  assert.equal(m.aim("hello"), null);
  await m.submit("/help");
  assert.match(pageText(m), /FROM OUTSIDE, IN THIS CHANNEL[^]*\/reply Thanks!/);
  m.closePage();
  assert.equal(m.aim("/compose x")!.out, true);
  await m.submit("/reply hi");
  assert.match(allNotes(m), /Open one first: \/open/);
  assert.equal(m.numbers("/open ")?.get(line.id) !== undefined, true);
  await m.submit("/open");
  assert.deepEqual(sent.at(-1), { type: "thread", conversationId: 2, name: "Invoice" });

  m.open(5);
  await tick();
  assert.deepEqual(m.aim("/reply on its way"), { text: "→ Jane, Tom", out: true });
  assert.deepEqual(m.aim("hm"), { text: "Only people here see this. /reply answers Jane, Tom", out: false });
  // Who's typed, not who the thread is with
  assert.deepEqual(["/forward", "/forward tom@acme.com", "/forward tom@acme.com, al@x.com look at jane@x.com"].map((t) => m.aim(t)!.text), ["→ the addresses you type first", "→ tom@acme.com", "→ tom@acme.com, al@x.com"]);
  assert.equal(m.aim(""), null);
  assert.deepEqual(m.suggest("/assign @").items.map((i) => i.insert), ["@mary ", "@bryan "]);
  await m.submit("/reply on its  way");
  assert.deepEqual(runs.pop(), [5, "reply", "on its  way"]);
  await m.submit("/trash");
  assert.deepEqual(runs, []);
  assert.match(allNotes(m), /Confirm with: \/trash yes/);
  await m.submit("/trash yes");
  assert.deepEqual(runs.pop(), [5, "trash", ""]);
  await m.submit("/trash yes"); // only once
  assert.deepEqual(runs, []);
  await m.submit("/trash");
  m.open(2);
  m.open(5);
  await m.submit("/who");
  await m.submit("/trash yes"); // something else came in between
  assert.deepEqual(runs, []);
  await m.submit("/trash -y");
  assert.equal(runs.length, 1);
  answer = { text: "3 new" };
  await m.submit("/compose x");
  assert.match(allNotes(m), /From email, only you see this:\n3 new/);

  // A name that someone outside writes calls nobody, and what's sent can't be edited
  notes.length = 0;
  m.handleServer({ type: "msg", message: msg(2, "Jane ⇄", "@bryan hi", { outside: { name: "Jane" } }) });
  assert.ok(!m.mentioned.has(2) && !notes.some((n) => n.includes("mentioned")));
  m.handleServer({ type: "msg", message: msg(5, "bryan", "sent", { out: { to: "Jane", state: "sent" } }) });
  let draft = "";
  m.on("draft", (t) => (draft = t));
  await m.submit("/edit");
  assert.equal(draft, "");
});

test("/connectors: the same connector in two channels, secrets hidden, and nothing is deleted without asking", async () => {
  const calls: unknown[][] = [];
  const settings = (set: string[]) => [{ name: "host", about: "mail server", required: true, example: "mail.acme.com", set: set.includes("host"), value: "a.example" }, { name: "password", about: "its password", required: true, secret: true, set: set.includes("password") }];
  const have: Record<number, string[]> = { 1: [], 2: ["host", "password"] };
  const channel = (id: number) => ({ id, label: id === 1 ? "#general" : "#it", connector: "email", problem: null, settings: settings(have[id]!) });
  const log = (name: string, r: (...a: any[]) => unknown) => async (...a: any[]) => (calls.push([name, ...a]), r(...a));
  const api = {
    history: async () => ({ messages: [], more: false }),
    channels: async () => ({ channels: [] }),
    commands: async () => ({ plugins: [] }),
    connectors: async () => ({ connectors: [{ name: "email", about: "mailboxes", online: true, lastSeenAt: null, known: true, settings: [], commands: ["reply"], leftOut: ["archive"], channels: [channel(1), channel(2)] }] }),
    connectorAt: async (id: number) => ({ channel: channel(id) }),
    addConnector: log("create", (name) => ({ name, token: "con_123" })),
    attachConnector: log("attach", (_, id) => ({ channel: channel(id) })),
    setConnector: log("set", (id, v) => (have[id]!.push(...Object.keys(v)), { channel: channel(id) })),
    detachConnector: log("detach", () => ({ name: "email" })),
    deleteConnector: log("delete", (name) => ({ name })),
  } as unknown as Api;
  const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false, serverUrl: "http://chat.test" });
  m.handleServer(helloAs(true));
  await tick();
  await m.submit("/connectors create email");
  assert.match(allNotes(m), /con_123\n(.*\n)?http:\/\/chat\.test\/docs\/connectors/);
  await m.submit("/connectors attach email #it");
  await m.submit("/connectors attach email"); // the open channel
  assert.deepEqual(calls.splice(0), [["create", "email"], ["attach", "email", 2], ["attach", "email", 1]]);
  assert.match(allNotes(m), /It needs host \(mail server\): \/connectors set #general host mail\.acme\.com\nIt needs password \(its password\): \/connectors set #general password$/);

  await m.submit("/connectors set #general password hunter2");
  assert.deepEqual(calls, []);
  assert.ok(!lastNote(m).includes("hunter2"));
  await m.submit("/connectors set password");
  assert.ok(m.asking);
  await m.submit("hunter2");
  await m.submit("/connectors set #general host=b.example");
  assert.deepEqual(calls.splice(0), [["set", 1, { password: "hunter2" }], ["set", 1, { host: "b.example" }]]);
  assert.match(lastNote(m), /It has all it needs/);
  assert.ok(![...m.notices.values()].flat().some((n) => n.text.includes("hunter2")));
  await m.submit("/connectors set #general nope x");
  assert.match(lastNote(m), /no setting “nope”. There are: host, password/);

  await m.submit("/connectors");
  assert.match(pageText(m), /● email {3}mailboxes\n {4}\/reply\n {4}can't have \/archive.*\n {4}#general {3}ready\n {4}#it {3}ready/);
  m.closePage();
  m.suggest("/connectors ");
  await tick();
  assert.deepEqual(m.suggest("/connectors set ").items.map((i) => i.label), ["#general", "#it"]);
  assert.deepEqual(m.suggest("/connectors set #it ").items.map((i) => i.insert), ["host ", "password"]);
  for (const [cmd, call] of [["detach #it", ["detach", 2]], ["delete email", ["delete", "email"]]] as const) {
    await m.submit(`/connectors ${cmd}`);
    assert.deepEqual(calls, []);
    await m.submit("/connectors yes");
    assert.deepEqual(calls.splice(0), [[...call]]);
  }
  await m.submit("/connectors yes");
  assert.deepEqual(calls, []);
});

test("/connectors: one that comes with /dev/x, and settings that only some providers need", async () => {
  let provider: string | undefined;
  const channel = () => ({
    id: 1,
    label: "#general",
    connector: "email",
    problem: null,
    settings: [
      { name: "provider", about: "where", required: true, choices: ["gmail", "microsoft365"], set: !!provider, ...(provider ? { value: provider } : {}) },
      { name: "password", about: "app password", required: true, secret: true, when: { provider: ["gmail"] }, set: false, ...(provider === "gmail" ? {} : { off: true }) },
      { name: "tenant-id", about: "directory", required: true, when: { provider: ["microsoft365"] }, set: false, ...(provider === "microsoft365" ? {} : { off: true }) },
    ],
  });
  const api = {
    history: async () => ({ messages: [], more: false }),
    channels: async () => ({ channels: [] }),
    commands: async () => ({ plugins: [] }),
    connectors: async () => ({ connectors: [{ name: "email", about: "mailboxes", online: false, lastSeenAt: null, known: true, builtin: true, settings: [], commands: ["reply"], leftOut: [], channels: provider ? [channel()] : [] }] }),
    connectorAt: async () => ({ channel: channel() }),
    attachConnector: async () => ({ channel: channel() }),
    setConnector: async (_: number, v: Record<string, string>) => ((provider = v.provider ?? provider), { channel: channel() }),
  } as unknown as Api;
  const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false });
  m.handleServer(helloAs(true));
  await tick();
  await m.submit("/connectors");
  assert.match(pageText(m), /email {3}mailboxes, comes with \/dev\/x/);
  m.closePage();
  await m.submit("/connectors attach email");
  assert.match(allNotes(m), /provider/);
  assert.ok(!/password|tenant-id/.test(allNotes(m)));
  await m.submit("/connectors set provider microsoft365");
  assert.match(allNotes(m), /It needs tenant-id/);
  assert.ok(!allNotes(m).includes("password"));
  m.suggest("/connectors set #general ");
  await tick();
  assert.deepEqual(m.suggest("/connectors set #general ").items.map((i) => i.insert.trim()), ["provider", "tenant-id"]);
  assert.deepEqual(m.suggest("/connectors set #general provider ").items.map((i) => i.insert), ["gmail", "microsoft365"]);
});

test("/themes: your own from another one, in use at once; others' can be used but not offered for changing", async () => {
  const saved: unknown[][] = [];
  const blue = { ...THEMES.nord!, about: "mary's blue" };
  let list: SavedTheme[] = [{ name: "blue", by: "mary", theme: blue }];
  const api = {
    history: async () => ({ messages: [], more: false }),
    saveTheme: async (name: string, theme: Theme, isNew: boolean) => (saved.push([name, isNew]), (list = [...list.filter((t) => t.name !== name), { name, by: "bryan", theme }]), { themes: list }),
    deleteTheme: async (name: string) => ({ themes: (list = list.filter((t) => t.name !== name)) }),
  } as unknown as Api;
  const sent: ClientMessage[] = [];
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: true, clipboard: false });
  m.handleServer({ ...helloAs(false), themes: list, theme: "blue" });
  await tick();
  assert.equal(m.colors, blue);
  await m.submit("/themes");
  assert.match(pageText(m), /✓ blue +mary's blue/);
  m.closePage();
  await m.submit("/theme create sunset amber title=#ff8800 about=sunset at sea");
  assert.deepEqual([saved.pop(), m.theme, m.colors.title, m.colors.about, m.colors.link], [["sunset", true], "sunset", "#ff8800", "sunset at sea", THEMES.amber!.link]);
  assert.deepEqual(sent.at(-1), { type: "theme", theme: "sunset" });
  await m.submit("/themes set sunset text=#111111");
  assert.deepEqual(saved.pop(), ["sunset", false]);
  assert.match(lastNote(m), /Hard to read on #120c02: text/);
  for (const line of ["/themes set sunset title=orange!", "/themes set sunset", "/themes create a nope title=#ffffff", "/themes create set", "/themes create Ünique"]) await m.submit(line);
  assert.deepEqual(saved, []);
  assert.deepEqual(m.suggest("/themes set ").items.map((i) => i.insert), ["sunset "]);
  assert.ok(m.suggest("/themes set sunset ti").items.some((i) => i.insert === "title="));
  assert.ok(m.suggest("/theme bl").items.some((i) => i.label === "blue"));
  assert.ok(m.suggest("/themes create x am").items.some((i) => i.label === "amber"));
  // Changed by someone else: at once. Deleted: the default colors
  m.handleServer({ type: "themes", themes: [{ name: "sunset", by: "bryan", theme: { ...blue, title: "#123456" } }] });
  assert.equal(m.colors.title, "#123456");
  await m.submit("/themes delete sunset");
  assert.equal(m.colors, THEMES.matrix);
  assert.match(allNotes(m), /To have it back: \/themes create sunset about=mary's blue .*title=#123456/);
  await m.submit("/themes amber"); // the older form
  assert.equal(m.theme, "amber");
});

test("plain messages to someone outside: who gets them is always in view, asked once, /team stays here, typing says no text", async () => {
  const runs: unknown[][] = [];
  let fail = "";
  const api = {
    history: async () => ({ messages: [], more: false }),
    commands: async () => ({ plugins: [] }),
    runConnector: async (...a: unknown[]) => {
      runs.push(a);
      if (fail) throw new Error(fail);
      return {};
    },
  } as unknown as Api;
  const sent: ClientMessage[] = [];
  let now = 1_000_000;
  const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: true, clipboard: false, now: () => now });
  const commands = [{ name: "reply", where: "thread", sends: true, plain: true, example: "Thanks!", hint: "answer" }, { name: "trash", where: "thread", hint: "throw it away" }];
  const home = (plain?: object) => conv(2, { name: "support", members: ["bryan", "mary"], connector: { name: "chat", commands, typing: true, ...(plain ? { plain } : {}) } as any });
  const thread = conv(5, { type: "group", name: "Order", parentId: 2, members: ["bryan", "mary"], connector: { name: "chat", linked: true, to: { reply: "Jane" } } });
  const hello = (plain?: object) => m.handleServer({ ...helloAs(false), conversations: [conv(1, { name: "general" }), home(plain), thread] });
  const take = (type: string) => sent.splice(0).filter((x) => x.type === type);
  hello();
  await tick();
  m.open(5);
  await tick();
  // Off: it stays here, and only /reply is told as typing
  assert.equal(m.aim(""), null);
  sent.length = 0;
  m.typed("hel");
  assert.deepEqual(take("typingOut"), []);
  m.typed("/reply");
  m.typed("/reply ");
  assert.deepEqual(take("typingOut"), []);
  m.typed("/reply h");
  now += 1000;
  m.typed("/reply he");
  assert.deepEqual(take("typingOut"), [{ type: "typingOut", conversationId: 5, on: true, command: "reply" }]);
  now += 3000;
  m.typed("/reply hel");
  assert.equal(take("typingOut").length, 1);
  m.typed("");
  assert.deepEqual(take("typingOut"), [{ type: "typingOut", conversationId: 5, on: false }]);
  await m.submit("just us");
  assert.deepEqual(take("send"), [{ type: "send", conversationId: 5, body: "just us" }]);
  assert.deepEqual(runs, []);

  // On, the first time
  hello({ command: "reply", ok: false });
  assert.deepEqual(m.aim(""), { text: "→ Jane", out: true, plain: true });
  assert.deepEqual(m.aim("//x"), m.aim(""));
  assert.equal(m.aim("/team x")!.out, false);
  assert.equal(m.aim("/who"), null);
  m.typed("hi");
  assert.deepEqual(take("typingOut"), []); // not confirmed
  await m.submit("hi  there");
  assert.deepEqual([runs, take("send")], [[], []]);
  assert.match(allNotes(m), /goes to Jane\. Replies are direct in #support: [^]*hi {2}there[^]*\/yes/);
  assert.deepEqual(m.aim("/yes"), { text: "→ Jane", out: true });
  await m.submit("/yes");
  assert.deepEqual(runs.splice(0), [[5, "reply", "hi  there", { sure: true }]]);
  await m.submit("/yes"); // only once
  assert.deepEqual(runs, []);
  await m.submit("again");
  await m.submit("/who"); // something else in between
  await m.submit("/yes");
  assert.deepEqual(runs, []);

  hello({ command: "reply", ok: true });
  sent.length = 0;
  now += 5000;
  m.typed("he");
  assert.deepEqual(take("typingOut"), [{ type: "typingOut", conversationId: 5, on: true, command: "reply", plain: true }]);
  m.typed("/team he");
  assert.deepEqual(take("typingOut"), [{ type: "typingOut", conversationId: 5, on: false }]);
  await Promise.all([m.submit("one"), m.submit("//two")]);
  assert.deepEqual(runs.splice(0).map((r) => r[2]), ["one", "/two"]);
  await m.submit("/team careful with this one");
  assert.deepEqual(take("send"), [{ type: "send", conversationId: 5, body: "careful with this one", team: true }]);
  fail = "Replies aren't direct here anymore. Nothing was sent.";
  await m.submit("lost?");
  assert.match(allNotes(m), /Nothing was sent[^]*lost\?/); // the text isn't lost
  // Elsewhere it's as ever
  m.open(2);
  assert.equal(m.aim(""), null);
  runs.length = 0;
  await m.submit("in the channel");
  assert.deepEqual([runs, take("send").length], [[], 1]);
  await m.submit("/team x");
  assert.match(lastNote(m), /Nobody outside/);

  // Jane types
  m.open(5);
  m.handleServer({ type: "typing", conversationId: 5, username: "Jane ⇄", outside: true });
  now += 9000;
  assert.equal(m.activity(5), "Jane ⇄ is typing…");
  now += 1500;
  assert.ok(!m.activity(5));
  m.handleServer({ type: "typing", conversationId: 5, username: "Jane ⇄", outside: true });
  m.handleServer({ type: "typingEnd", conversationId: 5, username: "Jane ⇄" });
  assert.ok(!m.activity(5));
  m.handleServer({ type: "typing", conversationId: 5, username: "Jane ⇄", outside: true });
  m.handleServer({ type: "msg", message: msg(5, "Jane Doe ⇄", "hi", { outside: { name: "Jane Doe" } }) });
  assert.ok(!m.activity(5));
});

test("/connectors plain: still works, but nothing shows it; /connectors says how replies work", async () => {
  let on = false;
  let has = true;
  const calls: unknown[][] = [];
  const channel = () => ({ id: 2, label: "#it", connector: "chat", problem: null, settings: [], ...(has ? { plain: { command: "reply", on } } : {}) });
  const api = {
    history: async () => ({ messages: [], more: false }),
    channels: async () => ({ channels: [] }),
    commands: async () => ({ plugins: [] }),
    connectors: async () => ({ connectors: [{ name: "chat", about: "live chat", online: true, lastSeenAt: null, known: true, settings: [], commands: ["reply"], leftOut: [], channels: [channel()] }] }),
    connectorAt: async () => ({ channel: channel() }),
    setPlain: async (id: number, v: boolean) => (calls.push([id, v]), (on = v), { channel: channel() }),
  } as unknown as Api;
  const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false });
  m.handleServer(helloAs(true));
  await tick();
  await m.submit("/connectors plain #it on");
  assert.deepEqual(calls.splice(0), [[2, true]]);
  assert.match(allNotes(m), /Replies are direct in #it: [^]*\/channels set replies command/);
  await m.submit("/connectors");
  assert.match(pageText(m), /#it {3}ready {3}replies: direct/);
  m.closePage();
  await m.submit("/connectors plain #it");
  assert.deepEqual(calls, []);
  await m.submit("/connectors plain #it maybe");
  assert.match(lastNote(m), /Usage/);
  m.suggest("/connectors ");
  await tick();
  assert.ok(!m.suggest("/connectors ").items.some((i) => i.label === "plain"));
  assert.deepEqual(m.suggest("/connectors plain #it ").items, []);
  await m.submit("/connectors help");
  assert.ok(!pageText(m).includes("plain"));
  m.closePage();
  has = false;
  await m.submit("/connectors plain #it");
  assert.match(lastNote(m), /can't be direct in #it: chat only sends/);
});

test("/channels set replies: in a channel, a group and a thread; who isn't an admin can look; refused without a connector for it", async () => {
  const calls: unknown[][] = [];
  const api = {
    history: async () => ({ messages: [], more: false }),
    commands: async () => ({ plugins: [] }),
    setPlain: async (id: number, on: boolean) => (calls.push([id, on]), { channel: { id, label: null, connector: "chat", problem: null, settings: [], plain: { command: "answer", on } } }),
  } as unknown as Api;
  const answer = { name: "answer", where: "thread", sends: true, plain: true, example: "Hi", hint: "answer them" };
  const make = async (admin: boolean) => {
    const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false });
    const chat = (more = {}) => ({ name: "chat", commands: [answer], ...more }) as any;
    m.handleServer({
      ...helloAs(admin),
      conversations: [
        conv(1, { name: "general" }),
        conv(2, { name: "support", connector: chat() }),
        conv(3, { name: "live", connector: chat({ plain: { command: "answer", ok: true } }) }),
        conv(4, { type: "group", name: "site", connector: chat() }),
        conv(5, { name: "mail", connector: { name: "email", commands: [{ ...answer, name: "reply", plain: undefined }] } as any }),
        conv(6, { type: "group", name: "Order", parentId: 2, connector: { name: "chat", linked: true, to: { answer: "Jane" } } }),
        conv(7, { type: "dm", name: null, members: ["bryan", "mary"] }),
      ],
    });
    await tick();
    return m;
  };
  const m = await make(true);
  const at = async (id: number, line: string, who = m) => {
    who.open(id);
    await tick();
    await who.submit(line);
    return allNotes(who);
  };
  assert.match(await at(2, "/channels set replies"), /Replies need a command in #support: .* stays here\. \/answer sends it\.\nChange it with \/channels set replies direct/);
  assert.match(await at(3, "/channels set replies"), /Replies are direct in #live: what you type in a conversation goes to the person outside\. \/team text stays here\.\nChange it with \/channels set replies command/);
  await at(2, "/channels set");
  assert.deepEqual(calls, []);
  assert.match(await at(2, "/channels set replies direct"), /Replies are direct in #support/);
  assert.match(await at(3, "/channel set Replies COMMAND"), /Replies need a command in #live: .*\/answer sends it/);
  assert.match(await at(4, "/group set replies direct"), /Replies are direct in (◆ )?site/); // not a group named "set"
  assert.match(await at(4, "/groups set replies"), /\/groups set replies direct/);
  // In a thread from outside: its channel
  assert.match(await at(6, "/channels set replies"), /in #support: /);
  assert.match(await at(6, "/channels set replies direct"), /Replies are direct in #support/);
  assert.deepEqual(calls.splice(0), [[2, true], [3, false], [4, true], [2, true]]);
  assert.deepEqual(m.suggest("/channels set replies ").items.map((i) => i.hint), ["what you type goes to them", "only /answer sends"]);
  for (const [id, why] of [[1, /no connector in #general/], [5, /can't be direct in #mail: email only sends/], [7, /dm/]] as const) {
    assert.match(await at(id, "/channels set replies direct"), why);
    assert.deepEqual(m.suggest("/channels set r").items, []);
  }
  assert.match(await at(2, "/channels set replies on"), /Usage: \/channels set replies direct, or command/);
  await at(2, "/help");
  assert.match(pageText(m), /\/channels configure +replies direct, or not/);
  for (const l of pageText(m).split("\n")) assert.ok(displayWidth(l) <= 54, l);
  m.closePage();

  const p = await make(false);
  assert.match(await at(6, "/channels set replies", p), /Replies need a command in #support: [^]*Only admins can change it/);
  assert.match(await at(2, "/channels set replies direct", p), /Only admins/);
  assert.deepEqual(calls, []);
});

test("numbers for /open and /view: next to what they pick; in a thread, a list of what came into its channel", async () => {
  const file = (name: string, contentType: string, expired = false) => ({ id: name, name, size: 1, contentType, url: `/f/${name}`, expired });
  const line = (who: string, text: string, threadId: number) => msg(2, `${who} ⇄`, `↳ ${text}`, { outside: { name: who }, threadId });
  const lines = [line("Jane", "Invoice: where is it?", 5), msg(2, "mary", "hm"), line("Tom", "Offer: hi", 6)];
  const pics = [msg(1, "mary", "", { kind: "file", file: file("a.png", "image/png") }), msg(1, "mary", "", { kind: "file", file: file("b.pdf", "application/pdf") }), msg(1, "mary", "", { kind: "file", file: file("c.png", "image/png") }), msg(1, "mary", "", { kind: "file", file: file("d.png", "image/png", true) })];
  let asked = 0;
  let broken = true;
  const api = {
    history: async (id: number) => {
      if (id === 2 && asked++ === 0 && broken) throw new Error("offline");
      return { messages: id === 1 ? pics : id === 2 ? lines : [], more: false };
    },
    commands: async () => ({ plugins: [] }),
    threads: async (id: number) => ({ threads: id === 2 ? [{ id: 6, name: "Offer", archived: false, members: [], messages: 1, lastMessageAt: null, joined: false }] : [] }),
  } as unknown as Api;
  const make = async (web = false) => {
    const sent: ClientMessage[] = [];
    const m = new ChatModel({ api, send: (x) => (sent.push(x), true), notify: () => {}, localFiles: true, clipboard: false, web });
    const home = conv(2, { name: "support", connector: { name: "email", commands: [] } as any });
    m.handleServer({ ...helloAs(false), conversations: [conv(1, { name: "general" }), home, conv(5, { type: "group", name: "Invoice", parentId: 2, connector: { name: "email", linked: true } as any })] });
    await tick();
    return { m, sent };
  };
  const { m, sent } = await make();
  m.open(1);
  await tick();
  assert.deepEqual([...m.numbers("/view ")!], [[pics[2]!.id, 1], [pics[0]!.id, 2]]);
  assert.equal(m.numbers("/open "), null); // nothing to open here
  const seen: string[] = [];
  m.on("view", (f: { name: string }) => seen.push(f.name));
  await m.submit("/view 2");
  assert.deepEqual(seen, ["a.png"]);
  await m.submit("/view 3");
  assert.match(lastNote(m), /no image 3 here/);

  // In a thread, its channel not loaded yet, and that fails: asked once, not over and over
  m.open(5);
  await tick();
  asked = 0;
  for (const x of ["/open ", "/open ", "/open 1"]) m.suggest(x), await tick();
  assert.equal(asked, 1);
  await m.submit("/who");
  broken = false;
  m.suggest("/open ");
  await tick();
  assert.deepEqual(m.suggest("/open ").items, [{ insert: "1", label: "1  Tom ⇄", hint: "Offer: hi" }, { insert: "2", label: "2  Jane ⇄", hint: "Invoice: where is it?" }]);
  // One more comes in while it's typed: the numbers stay
  m.handleServer({ type: "msg", message: line("Eve", "New: hello", 7) });
  assert.deepEqual(m.suggest("/open ").items.map((i) => i.label), ["1  Tom ⇄", "2  Jane ⇄"]);
  assert.deepEqual(m.suggest("/open 2").items, []); // complete
  await m.submit("/open 1");
  assert.deepEqual(sent.at(-1), { type: "thread", conversationId: 2, name: "Offer" });
  // In the channel they're next to the messages
  m.open(2);
  await tick();
  assert.equal(m.numbers("/open ")!.get(lines[0]!.id), 3);
  assert.deepEqual(m.suggest("/open ").items, []);
  assert.equal((await make(true)).m.numbers("/view "), null); // the web app has no /view
});

test("/export: explains first, starts with yes, shows the code on a page, and can be undone", async () => {
  const calls: string[] = [];
  let moving = false;
  const api = {
    history: async () => ({ messages: [], more: false }),
    commands: async () => ({ things: [] }),
    exportStatus: async () => ({ moving, to: null }),
    startExport: async () => (calls.push("start"), (moving = true), { code: "AAAA-BBBB-CCCC-DDDD-EEEE" }),
    stopExport: async () => (calls.push("stop"), (moving = false), { moving, to: null }),
  } as unknown as Api;
  const make = (admin: boolean) => {
    const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false, serverUrl: "http://devx.internal" });
    m.handleServer(helloAs(admin));
    return m;
  };
  const mary = make(false);
  await tick();
  await mary.submit("/export yes");
  assert.match(lastNote(mary), /Only admins/);
  const m = make(true);
  await tick();
  await m.submit("/export");
  assert.deepEqual(calls, []);
  await m.submit("/export yes");
  assert.deepEqual(calls, ["start"]);
  assert.match(pageText(m), /http:\/\/devx\.internal[\s\S]*AAAA-BBBB-CCCC-DDDD-EEEE/);
  await m.submit("/export undo");
  assert.deepEqual(calls, ["start", "stop"]);
});

test("/export turned off on the server: not in the help or the suggestions, and it doesn't start; undo still works", async () => {
  const calls: string[] = [];
  const api = {
    history: async () => ({ messages: [], more: false }),
    commands: async () => ({ things: [] }),
    startExport: async () => (calls.push("start"), { code: "x" }),
    stopExport: async () => (calls.push("stop"), { moving: false, to: null }),
  } as unknown as Api;
  const listed = async (web: boolean, off: boolean) => {
    const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: !web, clipboard: false, web });
    m.handleServer({ ...helloAs(true), ...(off ? { export: false } : {}) } as Parameters<typeof m.handleServer>[0]);
    await tick();
    const suggested = m.suggest("/exp").items.length > 0;
    await m.submit("/help");
    return { m, seen: [suggested, /\/export/.test(m.page ? pageText(m) : lastNote(m))] };
  };
  for (const web of [false, true]) {
    assert.deepEqual((await listed(web, false)).seen, [true, true]);
    const { m, seen } = await listed(web, true);
    assert.deepEqual(seen, [false, false]);
    await m.submit("/export yes");
    assert.match(lastNote(m), /turned off on this server/);
  }
  assert.deepEqual(calls, []);
  await (await listed(false, true)).m.submit("/export undo");
  assert.deepEqual(calls, ["stop"]);
});

test("/connectors setup: the steps on a page, which comes back after each command and says when it works", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const set: Record<string, string> = {};
  let problem: string | null = null;
  const channel = () => ({
    id: 1,
    label: "#general",
    connector: "email",
    problem,
    guide: set.provider ? "## 1. Do this\n```\n/connectors set #general password\n```" : "",
    settings: [
      { name: "provider", about: "where it is", required: true, choices: ["gmail", "imap"], set: !!set.provider, value: set.provider },
      { name: "password", about: "its password", required: true, secret: true, set: !!set.password, ...(set.provider ? {} : { off: true }) },
    ],
  });
  const api = {
    history: async () => ({ messages: [], more: false }),
    channels: async () => ({ channels: [] }),
    commands: async () => ({ plugins: [] }),
    connectorAt: async () => ({ channel: channel() }),
    setConnector: async (_: number, v: Record<string, string>) => (Object.assign(set, v), { channel: channel() }),
  } as unknown as Api;
  const m = new ChatModel({ api, send: () => true, notify: () => {}, localFiles: true, clipboard: false });
  m.handleServer(helloAs(true));
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  await settle();
  await m.submit("/connectors setup");
  assert.match(pageText(m), /Set up email in #general[\s\S]*Choose the provider[\s\S]*\/connectors set #general provider gmail\n\/connectors set #general provider imap/);
  await m.submit("/connectors set provider gmail");
  assert.match(pageText(m), /✓ provider: gmail\n\*\*missing:\*\* password[\s\S]*1\. Do this/);
  assert.equal(m.page!.state, "missing: password");
  await m.submit("/connectors set password");
  assert.ok(m.asking && !m.page);
  await m.submit("hunter2");
  assert.match(m.page!.state!, /^ready/);
  assert.ok(!pageText(m).includes("hunter2"));
  problem = "it refused the password";
  t.mock.timers.tick(3000);
  await settle();
  assert.equal(m.page!.state, "✗ it refused the password");
  // Closed, or something else sent: it stays away
  m.closePage();
  t.mock.timers.tick(9000);
  await settle();
  assert.equal(m.page, null);
  await m.submit("/connectors set password");
  await m.submit("again");
  assert.equal(m.page, null);
});
