import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { createGateway, isPublic } from "./gateway.js";
import { makeGrant, readGrant } from "./grant.js";

test("only public addresses", () => {
  for (const a of ["1.1.1.1", "8.8.8.8", "172.15.0.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450::1"]) assert.ok(isPublic(a), a);
  for (const a of [
    "127.0.0.1", "10.88.99.99", "172.17.0.1", "172.31.255.255", "192.168.1.1", "100.90.128.1", "169.254.169.254", "0.0.0.0", "198.19.0.1", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fe80::1%eth0", "fd00::1", "fc00::1", "ff02::1", "::ffff:10.0.0.1", "::ffff:1.1.1.1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "2001:0:1::", "localhost", "1.1", "",
  ])
    assert.ok(!isPublic(a), a);
});

test("a grant can't be changed, or made without the key", () => {
  const g = makeGrant("k", { name: "weather", hosts: ["api.example.com"] });
  assert.deepEqual(readGrant("k", g), { name: "weather", hosts: ["api.example.com"] });
  const wider = Buffer.from(JSON.stringify({ name: "weather", hosts: ["evil.example"] })).toString("base64url") + "." + g.split(".")[1];
  for (const bad of [wider, makeGrant("other", { name: "weather", hosts: [] }), "", "x", "x.y"]) assert.equal(readGrant("k", bad), null);
  assert.equal(readGrant("", makeGrant("", { name: "x", hosts: [] })), null, "no key yet: nothing is valid");
});

test("the gateway: approved hosts, port 443 and public addresses only; also when a name changes its address", async () => {
  const site = net.createServer((s) => s.on("error", () => {}).on("data", (d) => s.write(`echo ${d}`)));
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  const names: Record<string, string[]> = { "api.example.com": ["93.184.216.34"], "inside.example.com": ["10.88.99.99"], "mixed.example.com": ["93.184.216.34", "127.0.0.1"], "own.example.com": ["93.184.216.99"] };
  const looked: string[] = [];
  const connected: string[] = [];
  const logs: string[] = [];
  const gw = createGateway({
    key: () => "k",
    log: (m) => logs.push(m),
    blocked: ["93.184.216.99"],
    lookup: async (h) => (looked.push(h), names[h] ?? Promise.reject(new Error("ENOTFOUND"))),
    connect: (a) => (connected.push(a), net.connect((site.address() as AddressInfo).port, "127.0.0.1")),
  });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
  const port = (gw.address() as AddressInfo).port;
  const grant = makeGrant("k", { name: "weather", hosts: [...Object.keys(names), "gone.example.com", "93.184.216.34"] });
  const tunnel = (target: string, token = grant) =>
    new Promise<{ status: number; socket: net.Socket }>((resolve, reject) =>
      http.request({ port, host: "127.0.0.1", method: "CONNECT", path: target, agent: false, headers: token ? { "proxy-authorization": "Basic " + Buffer.from(`x:${token}`).toString("base64") } : {} }).on("connect", (res, socket) => resolve({ status: res.statusCode!, socket })).on("error", reject).end(),
    );
  try {
    const ok = await tunnel("api.example.com:443");
    assert.equal(ok.status, 200);
    ok.socket.write("hi");
    assert.equal(String(await new Promise((r) => ok.socket.once("data", r))), "echo hi");
    assert.deepEqual(connected, ["93.184.216.34"], "to the address that was checked, not to the name");
    ok.socket.destroy();

    for (const bad of ["evil.example:443", "api.example.com:80", "api.example.com:22", "inside.example.com:443", "mixed.example.com:443", "own.example.com:443", "gone.example.com:443", "127.0.0.1:443", "[::1]:443", "x"]) {
      const r = await tunnel(bad);
      assert.equal(r.status, 403, bad);
      r.socket.destroy();
    }
    for (const token of ["", "x.y", makeGrant("other", { name: "weather", hosts: ["api.example.com"] })]) assert.equal((await tunnel("api.example.com:443", token)).status, 403);
    // The name now leads inside: checked again for each connection
    names["api.example.com"] = ["192.168.1.10"];
    assert.equal((await tunnel("API.example.com:443")).status, 403);
    assert.ok(logs.some((l) => l === "weather: refused: api.example.com leads to 192.168.1.10, which isn't a public address"), logs.join("\n"));
    assert.ok(!looked.includes("evil.example"), "it doesn't even look up others");
    assert.equal(connected.length, 1);
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 403);
  } finally {
    gw.closeAllConnections();
    gw.close();
    site.close();
  }
});
