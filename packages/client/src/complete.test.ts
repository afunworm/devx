import { test } from "node:test";
import assert from "node:assert/strict";
import { complete, type CompletionContext } from "./complete.js";

const ctx: CompletionContext = {
  commands: [["/dm @user", "private chat"], ["/groups", "group"], ["/delete @user", "delete"], ["/theme", "list"], ["/theme name", "switch"], ["/mute", "mute"], ["/who", "members"], ["/users", "list"], ["/channels", "list"]],
  me: "al",
  users: [{ username: "al", presence: "online" }, { username: "mary", presence: "offline" }, { username: "mo", presence: "online" }, { username: "richard", presence: "away" }],
  members: ["al", "mary", "mo"],
  channels: [{ name: "it", hint: "server stuff" }, { name: "ideas", hint: "" }],
};
const ins = (text: string) => complete(text, ctx).items.map((i) => i.insert);

test("suggests commands, one line each, and stops when there is nothing left to add", () => {
  assert.deepEqual(ins("/d"), ["/dm ", "/delete "]);
  assert.deepEqual(ins("/mute "), []);
  assert.deepEqual(ins("/mu"), ["/mute"]);
  assert.deepEqual(ins("/mute"), []);
  assert.deepEqual(ins("/user"), ["/users "]);
  assert.deepEqual(ins("/users"), ["/users info "]); // the rest is for admins
  assert.deepEqual(ins("/channel"), ["/channels "]);
  assert.deepEqual(ins("/channels"), ["/channels info ", "/channels create ", "/channels join ", "/channels configure "]); // spelled out: what can come after it
  assert.deepEqual(ins("/channels join"), ["join #it", "join #ideas"]);
  assert.deepEqual(ins("/channels create"), []);
  assert.deepEqual(ins("/theme").slice(0, 2), ["/theme matrix", "/theme amber"]);
  assert.deepEqual(ins("/dm")[0], "/dm @mo ");
  assert.deepEqual(ins("/dm @mo"), []);
  assert.equal(ins("/").length, 8);
  assert.deepEqual(ins("//d"), []);
  assert.deepEqual(ins("hello /d"), []);
});

test("plugins' commands are suggested like our own", () => {
  const plugins = new Map([["dice", { about: "kinds of dice", list: true, actions: [{ name: "roll", example: "2d6", hint: "roll some" }, { name: "stats", hint: "numbers" }] }], ["lunch", { about: "today's", list: true, actions: [] }]]);
  const of = (text: string) => complete(text, { ...ctx, commands: [...ctx.commands, ["/dice", "kinds of dice"], ["/lunch", "today's"]], plugins }).items.map((i) => i.insert);
  assert.deepEqual(of("/di"), ["/dice "]);
  assert.deepEqual(of("/dice"), ["/dice roll ", "/dice stats"]);
  assert.deepEqual(of("/dice r"), ["roll "]);
  assert.deepEqual(of("/dice roll 2"), []);
  assert.deepEqual(of("/lu"), ["/lunch"]);
  assert.deepEqual(of("/lunch "), []);
});

test("suggests what a command takes: people (online first), channels, options", () => {
  assert.deepEqual(ins("/dm "), ["@mo ", "@richard ", "@mary "]);
  assert.deepEqual(ins("/dm @m"), ["@mo ", "@mary "]);
  assert.deepEqual(ins("/dm ri"), ["@richard "]);
  assert.deepEqual(ins("/dm @mo hi"), []);
  assert.deepEqual(ins("/delete @"), ["@mo ", "@mary "]);
  assert.deepEqual(ins("/invite @"), ["@richard "]);
  assert.deepEqual(ins("/new web"), []);
  assert.deepEqual(ins("/new web @mo @"), ["@richard ", "@mary "]);
  assert.deepEqual(ins("/join #i"), ["#it", "#ideas"]);
  assert.deepEqual(ins("/notify m"), ["mentions", "mute"]);
  assert.deepEqual(ins("/theme am"), ["amber"]);
  assert.deepEqual(ins("/channels "), ["info ", "create ", "join ", "configure "]);
  assert.deepEqual(ins("/channels join #i"), ["#it", "#ideas"]);
  assert.deepEqual(ins("/channels create #i"), []);
  assert.deepEqual(ins("/groups create web"), []);
  assert.deepEqual(ins("/groups create web @mo @"), ["@richard ", "@mary "]);
  assert.deepEqual(ins("/threads a"), ["archive"]);
  assert.deepEqual(ins("/users "), ["info "]); // not an admin
  const admin = (text: string) => complete(text, { ...ctx, isAdmin: true }).items.map((i) => i.insert);
  assert.deepEqual(admin("/users re"), ["reset "]);
  assert.deepEqual(admin("/users reset ma"), ["@mary "]);
  assert.deepEqual(admin("/user reset ma"), ["@mary "]);
  assert.deepEqual(ins("/constructor "), []);
});

test("suggests members after an @ in a message, not in an email address", () => {
  assert.deepEqual(ins("ask @ma"), ["@mary "]);
  assert.deepEqual(ins("ask @ri"), []);
  assert.deepEqual(ins("me@ma"), []);
  assert.deepEqual(ins("plain text"), []);
});

test("/channels set walks through what bots read, for admins", () => {
  const ctx = { commands: [], me: "al", isAdmin: true, users: [], members: [], channels: [] };
  const ins = (t: string, isAdmin = true) => complete(t, { ...ctx, isAdmin }).items.map((i) => i.insert);
  assert.deepEqual(ins("/channels set "), ["bots "]);
  assert.deepEqual(ins("/groups set bots "), ["all", "mentions", "auto"]);
  assert.deepEqual(ins("/channels set bots m"), ["mentions"]);
  assert.deepEqual(ins("/channels set bots ", false), []);
  assert.ok(!ins("/bots ").includes("all "));
  const replies = (t: string, isAdmin = true) => complete(t, { ...ctx, isAdmin, replyCommand: "answer" }).items.map((i) => [i.insert, i.hint]);
  assert.deepEqual(replies("/channels set ").map(([i]) => i), ["bots ", "replies "]);
  assert.deepEqual(replies("/groups set replies "), [["direct", "what you type goes to them"], ["command", "only /answer sends"]]);
  assert.deepEqual(replies("/channels set replies d").map(([i]) => i), ["direct"]);
  assert.deepEqual(replies("/channels set replies ", false), []);
  assert.deepEqual(replies("/channels set ", false).length, 2); // they can look
  assert.deepEqual(ins("/channels set replies "), []);
});
