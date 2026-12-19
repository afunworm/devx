import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "./store.js";

const fresh = () => new Store(":memory:");

test("creates #general and puts new users in it", () => {
  const s = fresh();
  const { user, invite } = s.createUser("bryan", { admin: true });
  assert.match(invite, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.ok(user.isAdmin && user.hasInvite && !user.passwordHash);
  const convs = s.listConversations(user.id);
  assert.equal(convs.length, 1);
  assert.equal(convs[0]!.name, "general");
  assert.deepEqual(convs[0]!.members, ["bryan"]);
});

test("invite codes: case/dash-insensitive, single use", () => {
  const s = fresh();
  const { user, invite } = s.createUser("mary");
  assert.ok(s.checkInvite(user.id, invite.toLowerCase().replace(/-/g, "")));
  assert.ok(!s.checkInvite(user.id, "AAAA-BBBB-CCCC"));
  s.setPassword(user.id, "hash");
  assert.ok(!s.checkInvite(user.id, invite));
});

test("device tokens authenticate until revoked", () => {
  const s = fresh();
  const { user } = s.createUser("bryan");
  const { token, deviceId } = s.createDevice(user.id, "laptop");
  assert.equal(s.authenticate(token)?.user.username, "bryan");
  assert.equal(s.authenticate(token + "x"), null);
  assert.equal(s.listDevices(user.id, deviceId)[0]!.current, true);
  assert.ok(s.revokeDevice(user.id, deviceId));
  assert.equal(s.authenticate(token), null);
});

test("messages, history paging and unread counts", () => {
  const s = fresh();
  const a = s.createUser("bryan").user;
  const b = s.createUser("mary").user;
  const general = s.listConversations(a.id)[0]!.id;
  s.addMessage(general, b.id, "first");
  assert.equal(s.getConversation(general, a.id)!.unread, 1);
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) ids.push(s.addMessage(general, a.id, `m${i}`).id);

  assert.equal(s.getConversation(general, a.id)!.unread, 0); // posting marks the conversation read
  assert.equal(s.getConversation(general, b.id)!.unread, 5); // own messages never count
  s.markRead(general, b.id, ids[2]!);
  assert.equal(s.getConversation(general, b.id)!.unread, 2);
  s.markRead(general, b.id, ids[0]!); // never moves backwards
  assert.equal(s.getConversation(general, b.id)!.unread, 2);

  const page = s.history(general, { limit: 3 });
  assert.deepEqual(page.messages.map((m) => m.body), ["m2", "m3", "m4"]);
  assert.ok(page.more);
  const older = s.history(general, { before: page.messages[0]!.id, limit: 10 });
  assert.deepEqual(older.messages.map((m) => m.body), ["first", "m0", "m1"]);
  assert.ok(!older.more);
});

test("exactly one dm per pair, members only", () => {
  const s = fresh();
  const a = s.createUser("bryan").user;
  const b = s.createUser("mary").user;
  const c = s.createUser("tom").user;
  const first = s.getOrCreateDm(a.id, b.id);
  assert.ok(first.created);
  assert.deepEqual(s.getOrCreateDm(b.id, a.id), { id: first.id, created: false });
  assert.ok(s.isMember(first.id, a.id) && s.isMember(first.id, b.id) && !s.isMember(first.id, c.id));
  assert.deepEqual(s.getConversation(first.id, a.id)!.members, ["bryan", "mary"]);
  assert.equal(s.getConversation(first.id, c.id), null);
});

test("users joining later aren't flooded with old unread", () => {
  const s = fresh();
  const a = s.createUser("bryan").user;
  const general = s.listConversations(a.id)[0]!.id;
  s.addMessage(general, a.id, "before mary");
  const b = s.createUser("mary").user;
  assert.equal(s.getConversation(general, b.id)!.unread, 0);
  assert.equal(s.history(general).messages.length, 1);
});

test("channels, groups, membership and notify levels", () => {
  const s = fresh();
  const a = s.createUser("bryan").user;
  const b = s.createUser("mary").user;
  const it = s.createChannel("it", a.id, "server stuff");
  assert.ok(s.isMember(it, a.id) && !s.isMember(it, b.id));
  assert.deepEqual(
    s.listChannels(b.id).map((c) => [c.name, c.joined, c.members]),
    [
      ["general", true, 2],
      ["it", false, 1],
    ],
  );
  const g1 = s.createGroup("website", a.id, [b.id]);
  const g2 = s.createGroup("inventory", a.id, [b.id]);
  assert.notEqual(g1, g2);
  assert.deepEqual(s.getConversation(g1, b.id)!.members, ["bryan", "mary"]);
  assert.ok(s.removeMember(g1, b.id));
  assert.equal(s.getConversation(g1, b.id), null);
  s.rename(g2, "inventory 2");
  s.setTopic(g2, "counts");
  s.setNotify(g2, b.id, "mentions");
  const c = s.getConversation(g2, b.id)!;
  assert.deepEqual([c.name, c.topic, c.notify], ["inventory 2", "counts", "mentions"]);
  assert.equal(s.getConversation(g2, a.id)!.notify, "all"); // per member
});

test("system messages don't count as unread; catch-up returns what's after", () => {
  const s = fresh();
  const a = s.createUser("bryan").user;
  const b = s.createUser("mary").user;
  const g = s.listConversations(a.id)[0]!.id;
  const first = s.addMessage(g, a.id, "one");
  s.addSystemMessage(g, "bryan set the topic");
  s.addMessage(g, a.id, "two");
  assert.equal(s.getConversation(g, b.id)!.unread, 2);
  const sys = s.history(g).messages.find((m) => m.kind === "system")!;
  assert.equal(sys.username, "");
  assert.deepEqual(
    s.messagesAfter(g, first.id).messages.map((m) => m.body),
    ["bryan set the topic", "two"],
  );
  assert.ok(s.messagesAfter(g, 0, 1).more);
});

test("full-text search: only your conversations, prefix on the last word, operators are text", async () => {
  const { ftsQuery } = await import("./store.js");
  assert.equal(ftsQuery('the "NVR" OR*'), '"the" "NVR" "OR"*');
  assert.equal(ftsQuery("!!!"), null);
  const s = fresh();
  const a = s.createUser("bryan").user;
  const b = s.createUser("mary").user;
  const c = s.createUser("tom").user;
  const general = s.listConversations(a.id)[0]!.id;
  s.addMessage(general, a.id, "is the camera NVR back up?");
  const secret = s.createGroup("secret", a.id, [b.id]);
  s.addMessage(secret, b.id, "camera passwords rotated");
  assert.equal(s.search(c.id, "camera").length, 1);
  assert.equal(s.search(b.id, "cam").length, 2);
  assert.equal(s.search(b.id, "camera", { conversationId: secret }).length, 1);
  assert.equal(s.search(b.id, "rotated camera")[0]!.conversation.name, "secret");
  assert.equal(s.search(b.id, "nothing-like-this").length, 0);
});

test("files attach to messages", () => {
  const s = fresh();
  const a = s.createUser("bryan").user;
  const g = s.listConversations(a.id)[0]!.id;
  s.createFile({ id: "A".repeat(22), userId: a.id, name: "x.png", size: 10, contentType: "image/png" });
  const m = s.attachFile("A".repeat(22), g, a.id, "📎 x.png (10 B)");
  assert.equal(m.kind, "file");
  assert.deepEqual(m.file, { id: "A".repeat(22), name: "x.png", size: 10, contentType: "image/png", url: `/f/${"A".repeat(22)}/x.png`, expired: false });
  assert.equal(s.getFile("A".repeat(22))!.conversationId, g);
});

test("ephemeral (ssh session) devices are hidden and cleaned up", () => {
  const s = fresh();
  const a = s.createUser("bryan").user;
  const { token } = s.createDevice(a.id, "ssh 1.2.3.4", { ephemeral: true });
  assert.ok(s.authenticate(token));
  assert.equal(s.listDevices(a.id).length, 0);
  assert.equal(s.deleteEphemeralDevices(), 1);
  assert.equal(s.authenticate(token), null);
});
