import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClientConfig } from "./config.js";
import { findServer, firstServer, forgetServer, insideAddress, knownServers, loginFor, nameOf, putLogin, renameServer, serverAddress } from "./servers.js";

test("server addresses: the scheme may be left out; plain http only inside a network", () => {
  for (const [typed, want] of [
    ["devx.internal", "http://devx.internal"],
    [" localhost:3000/ ", "http://localhost:3000"],
    ["10.88.99.99", "http://10.88.99.99"],
    ["chat.example.com", "https://chat.example.com"],
    ["http://chat.example.com/webapp", "http://chat.example.com"],
    ["HTTPS://Chat.Example.com:8443/", "https://chat.example.com:8443"],
  ] as const)
    assert.equal(serverAddress(typed), want);
  for (const bad of ["", "ftp://x.example", "not a host", "http://"]) assert.throws(() => serverAddress(bad), /Not a server address/, bad);
});

test("which addresses are inside a network", () => {
  for (const h of ["devx.internal", "lab", "10.1.2.3", "192.168.1.4", "172.16.0.1", "100.90.1.1", "127.0.0.1"]) assert.ok(insideAddress(h), h);
  for (const h of ["chat.example.com", "8.8.8.8", "172.32.0.1", "100.1.1.1", "internal.example.com"]) assert.ok(!insideAddress(h), h);
});

test("one login per server, in the order they were added; older config files still work", () => {
  const tokens = (c: ClientConfig) => knownServers(c).map((s) => s.token);
  assert.deepEqual(tokens(putLogin({}, { serverUrl: "http://a.internal", token: "ta" })), ["ta"]);
  let cfg: ClientConfig = { serverUrl: "http://a.internal", token: "ta", username: "al", deviceId: 1, notifications: "bell" };
  assert.deepEqual(tokens(cfg), ["ta"]);
  cfg = putLogin(cfg, { serverUrl: "http://b.internal", token: "tb", username: "bo", deviceId: 2 });
  cfg = putLogin(cfg, { serverUrl: "https://c.example", token: "tc" });
  assert.deepEqual([cfg.serverUrl, cfg.token, cfg.notifications], ["http://a.internal", "ta", "bell"], "commands outside the chat stay with the first one");
  // Signing in again replaces the login, in its place
  cfg = putLogin(putLogin(cfg, { serverUrl: "http://b.internal", token: "tb2", username: "bo" }), { serverUrl: "http://a.internal/", token: "ta2", username: "al" });
  assert.deepEqual(tokens(cfg), ["ta2", "tb2", "tc"]);
  assert.equal(loginFor(cfg, "http://b.internal/")!.username, "bo");
  assert.deepEqual(tokens(firstServer(cfg, loginFor(cfg, "https://c.example")!)), ["tc", "ta2", "tb2"]);
  // An older client that changed the top of the file wins over the list.
  assert.deepEqual(tokens({ ...cfg, serverUrl: "http://b.internal", token: "tb3" }), ["tb3", "tc"]);
  assert.deepEqual(tokens(forgetServer(cfg, "http://b.internal")), ["ta2", "tc"]);
  assert.deepEqual([forgetServer(cfg, "http://a.internal").token, tokens(forgetServer(cfg, "http://a.internal"))], ["tb2", ["tb2", "tc"]]);
  assert.deepEqual(knownServers(forgetServer(forgetServer(forgetServer(cfg, "http://a.internal"), "http://b.internal"), "https://c.example")), []);

  cfg = renameServer(cfg, "http://a.internal", " Work ");
  assert.deepEqual([nameOf(cfg, "http://a.internal"), nameOf(cfg, "http://b.internal"), findServer(cfg, "work").token, findServer(cfg, "wo").token, findServer(cfg, "a.internal").token], ["work", "b.internal", "ta2", "ta2", "ta2"]);
  for (const bad of ["", "two words", "x".repeat(17), "\u001b[31m", "b.internal"]) assert.throws(() => renameServer(cfg, "http://a.internal", bad), Error, bad);
  assert.throws(() => renameServer(cfg, "http://b.internal", "work"), /another server called work/);
  assert.deepEqual(forgetServer(cfg, "http://a.internal").names, {});
});

test("servers are found by address, host, or the start of it when that's clear", () => {
  const cfg: ClientConfig = { serverUrl: "http://chat.one.internal", token: "1", servers: [{ serverUrl: "https://chat.two.example", token: "2" }, { serverUrl: "http://lab:8080", token: "3" }] };
  for (const [name, want] of [["https://chat.two.example/", "2"], ["chat.two.example", "2"], ["LAB", "3"], ["chat.o", "1"]] as const) assert.equal(findServer(cfg, name).token, want, name);
  assert.throws(() => findServer(cfg, "chat"), /Which one/);
  assert.throws(() => findServer(cfg, "nope"), /doesn't know/);
});
