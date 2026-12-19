import { test } from "node:test";
import assert from "node:assert/strict";
import { conversationLabel, formatBytes, MAX_BODY, parseClientMessage, parseServerMessage, USERNAME_RE } from "./index.js";

test("parses valid client messages", () => {
  assert.deepEqual(parseClientMessage('{"type":"send","conversationId":1,"body":"hi"}'), {
    type: "send",
    conversationId: 1,
    body: "hi",
  });
  assert.deepEqual(parseClientMessage('{"type":"dm","username":"mary"}'), { type: "dm", username: "mary" });
});

test("rejects bad client messages", () => {
  assert.equal(parseClientMessage("not json"), null);
  assert.equal(parseClientMessage('{"type":"nope"}'), null);
  assert.equal(parseClientMessage('{"type":"send","conversationId":1,"body":""}'), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "send", conversationId: 1, body: "x".repeat(MAX_BODY + 1) })), null);
});

test("parses server messages", () => {
  const m = parseServerMessage(
    JSON.stringify({
      type: "msg",
      message: { id: 1, conversationId: 2, username: "bryan", kind: "text", body: "yo", file: null, createdAt: "2026-01-01T00:00:00.000Z", editedAt: null },
    }),
  );
  assert.equal(m?.type, "msg");
});

test("labels conversations", () => {
  assert.equal(conversationLabel({ type: "channel", name: "general", members: [] }, "bryan"), "#general");
  assert.equal(conversationLabel({ type: "dm", name: null, members: ["bryan", "mary"] }, "bryan"), "@mary");
  assert.equal(conversationLabel({ type: "group", name: "website", members: [] }, "bryan"), "◆ website");
});

test("username rule", () => {
  assert.ok(USERNAME_RE.test("bryan"));
  assert.ok(USERNAME_RE.test("mary.k"));
  assert.ok(!USERNAME_RE.test("Bryan"));
  assert.ok(!USERNAME_RE.test("a"));
  assert.ok(!USERNAME_RE.test("-x"));
});

test("formats sizes", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(50 * 1024 * 1024), "50 MB");
});

test("parses the newer client messages", () => {
  assert.equal(parseClientMessage('{"type":"group","name":"website","usernames":["mary"]}')?.type, "group");
  assert.equal(parseClientMessage('{"type":"notify","conversationId":1,"level":"loud"}'), null);
  assert.equal(parseClientMessage('{"type":"catchup","conversations":[{"conversationId":1,"after":5}]}')?.type, "catchup");
});
