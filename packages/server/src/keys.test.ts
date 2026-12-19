import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDescribe } from "./connectors.js";
import { connect, start } from "./testkit.js";

test("keys: kept for each person, told to all their devices, and only commands", async () => {
  const s = await start();
  try {
    const id = s.store.createUser("mary").user.id;
    const other = s.store.createUser("tom").user.id;
    const it = s.store.createChannel("it", id);
    s.store.addMember(it, id);
    const secret = s.store.createGroup("secret", other, [other]);
    const [a, b] = [connect(s.base, s.store.createDevice(id, "pc").token), connect(s.base, s.store.createDevice(id, "phone").token)];
    const toms = connect(s.base, s.store.createDevice(other, "pc").token);
    assert.deepEqual((await a.next("hello")).keys, {});
    await b.next("hello");
    await toms.next("hello");
    a.ws.send(JSON.stringify({ type: "keys", keys: { F9: "/weather San Diego", F4: "off" } }));
    for (const c of [a, b]) assert.deepEqual((await c.next("keys")).keys, { all: { F9: "/weather San Diego", F4: "off" } });
    a.ws.send(JSON.stringify({ type: "keys", conversationId: it, keys: { F6: "/who" } }));
    await a.next("keys");
    a.ws.send(JSON.stringify({ type: "keys", keys: { F4: null, F2: null } }));
    assert.deepEqual((await a.next("keys")).keys, { all: { F9: "/weather San Diego" }, [it]: { F6: "/who" } });
    for (const bad of [{ keys: { F11: "/who" } }, { keys: { F9: "hello" } }, { keys: { F9: "//hello" } }, { keys: { F9: "/a\nb" } }, { conversationId: secret, keys: { F9: "/who" } }]) {
      a.ws.send(JSON.stringify({ type: "keys", ...bad }));
      await a.next("error");
    }
    // What they left takes its keys along
    s.store.removeMember(it, id);
    assert.deepEqual(s.store.changeKeys(id, "all", { F5: "/users" }), { all: { F9: "/weather San Diego", F5: "/users" } });
    assert.deepEqual(s.store.getKeys(other), {});
    for (const c of [a, b, toms]) c.ws.close();
  } finally {
    await s.stop();
  }
});

test("a connector suggests keys: once each, and not F1 to F3", () => {
  const of = (...keys: unknown[]) => parseDescribe({ v: 1, about: "x", commands: keys.map((key, i) => ({ name: `cmd${i}`, hint: "x", where: "thread", key })) }).commands.map((c) => c.key);
  assert.deepEqual(of("F6", undefined), ["F6", undefined]);
  for (const bad of [["F1"], ["F2"], ["F3"], ["F11"], ["f6"], [6], ["F6", "F6"]]) assert.throws(() => of(...bad), /key|twice/);
});
