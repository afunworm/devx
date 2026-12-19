import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Api } from "./api.js";
import { shares } from "./people.js";
import { SignInFlow, type SignedIn } from "./signin.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const ok = { status: "ok" as const, token: "t", deviceId: 1, user: { id: 1, username: "mary", isAdmin: false } };

function make(over: { sso?: boolean; login?: string; address?: string; wait?: boolean; suggested?: string; polls?: unknown[]; known?: (u: string) => boolean } = {}) {
  const asked: unknown[][] = [];
  const polls = over.polls ?? [];
  const api = (url: string) =>
    ({
      info: async () => {
        asked.push(["info", url]);
        if (url.includes("down")) throw new Error("Can't reach it");
        return { sso: over.sso ?? false, login: over.login ?? "password" };
      },
      login: async (r: { secret: string; newPassword?: string }) => {
        asked.push(["login", r]);
        if (r.secret === "INVITE" && !r.newPassword) return { status: "set-password" };
        if (r.secret !== "password1" && r.secret !== "INVITE") throw new Error("Wrong username or password");
        return ok;
      },
      ssoStart: async () => (asked.push(["sso"]), { handle: "h", userCode: "ABCD", verificationUri: "https://id.example/d", verificationUriComplete: null, interval: 0.005, expiresIn: 5 }),
      ssoPoll: async () => {
        asked.push(["poll"]);
        const p = polls.shift() ?? { status: "pending", interval: 0.005 };
        if (p instanceof Error) throw p;
        return p;
      },
    }) as unknown as Api;
  const f = new SignInFlow({ suggested: over.suggested ?? "", address: over.address, wait: over.wait, known: over.known, deviceName: "pc", makeApi: api });
  const done: SignedIn[] = [];
  f.on("done", (r) => done.push(r));
  return { f, done, asked, text: () => f.lines(100, 40).join("\n") };
}

test("signing in: the server, then a password; a wrong one asks again", async () => {
  const { f, done, asked, text } = make({ suggested: "devx.internal" });
  assert.deepEqual([f.step, f.prompt.label], ["server", "Server"]);
  await f.submit("down.internal");
  assert.deepEqual([f.step, f.error], ["server", "Can't reach it"]);
  await f.submit("not a host");
  assert.match(f.error, /Not a server address/);
  f.cancel();
  const g = make({ suggested: "devx.internal" });
  await g.f.submit("");
  assert.deepEqual([g.asked[0], g.f.step], [["info", "http://devx.internal"], "username"]);
  await g.f.submit("");
  assert.equal(g.f.step, "username");
  await g.f.submit("mary");
  assert.ok(g.f.prompt.hidden);
  await g.f.submit("nope");
  assert.deepEqual([g.f.step, g.f.error], ["username", "Wrong username or password"]);
  await g.f.submit(""); // the same name again
  await g.f.submit("password1");
  assert.deepEqual(g.done, [{ ...ok, serverUrl: "http://devx.internal" }]);
  assert.deepEqual([done, asked.length, text().includes("encrypted")], [[], 1, false]);
});

test("signing in with an invite code: choosing a password", async () => {
  const { f, done, asked, text } = make({ address: "http://chat.example.com" });
  await tick();
  assert.match(text(), /not encrypted/); // public, without https
  await f.submit("mary");
  await f.submit("INVITE");
  assert.equal(f.step, "new");
  await f.submit("short");
  assert.match(f.error, /Too short/);
  await f.submit("password1");
  await f.submit("password2");
  assert.deepEqual([f.step, f.prompt.hidden], ["new", true]);
  await f.submit("password1");
  await f.submit("password1");
  assert.equal(done.length, 1);
  assert.deepEqual(asked.at(-1), ["login", { username: "mary", secret: "INVITE", newPassword: "password1", deviceName: "pc" }]);
});

test("signing in with SSO: waits, survives a lost connection, and can be given up on", async () => {
  const a = make({ address: "https://chat.example.com", sso: true, login: "sso", polls: [{ status: "pending", interval: 0.005 }, new Error("network"), ok] });
  await tick(1);
  assert.equal(a.f.step, "sso");
  assert.match(a.text(), /ABCD/);
  await tick(150);
  assert.equal(a.done.length, 1);

  const b = make({ address: "https://chat.example.com", sso: true, login: "sso" });
  await tick(1);
  await b.f.submit(""); // a password instead
  assert.equal(b.f.step, "username");
  const polls = b.asked.length;
  await tick(60);
  assert.ok(b.asked.length <= polls + 1, "it stops asking");
  await b.f.submit("mary");
  await b.f.submit(""); // and back
  assert.equal(b.f.step, "sso");
  b.f.cancel();

  const c = make({ address: "https://chat.example.com", sso: true, login: "sso", wait: true });
  await tick();
  assert.deepEqual([c.asked, c.f.step], [[], "ready"], "nothing starts while you're passing by");
  await c.f.submit("");
  assert.equal(c.f.step, "sso");
  c.f.cancel();

  const d = make({ address: "b.internal", known: (u) => u === "http://b.internal" });
  await tick();
  assert.notEqual(d.f.step, "username");
});

test("rows for several servers: what each needs if it fits, else fair shares", () => {
  assert.deepEqual(shares(20, [5, 8]), [5, 8]);
  assert.deepEqual(shares(20, [5, 80]), [5, 15]);
  assert.deepEqual(shares(20, [50, 80]), [10, 10]);
  assert.deepEqual(shares(21, [50, 3, 80]), [9, 3, 9]);
  assert.deepEqual(shares(2, [5, 5, 5]), [1, 1, 0]);
  assert.deepEqual(shares(0, [5]), [0]);
  assert.deepEqual(shares(5, []), []);
});

test("something else answers instead of /dev/x: it says so, and the password isn't passed on", async () => {
  const got: string[] = [];
  const server = http.createServer((req, res) => {
    got.push(req.url!);
    if (req.url === "/elsewhere") return res.end("{}");
    const how = req.headers.authorization?.slice(7);
    if (how === "gate") return res.writeHead(307, { location: `http://localhost:${port}/elsewhere` }).end();
    if (how === "https") return res.writeHead(301, { location: `https://127.0.0.1:${port}/api/info` }).end();
    if (how === "401") return res.writeHead(401, { "content-type": "text/plain" }).end("Unauthorized");
    if (how === "json") return res.writeHead(401, { "content-type": "application/json" }).end('{"error":"Wrong username or password"}');
    if (how === "down") return res.writeHead(502, { "content-type": "text/html" }).end("<html>");
    res.writeHead(200, { "content-type": "text/html" }).end("<html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  const login = (how: string) => new Api(url, how).login({ username: "mary", secret: "INVITE", deviceName: "pc" });
  try {
    await assert.rejects(login("gate"), { status: 0, message: /^localhost:\d+ asks for a sign-in before .*Pangolin/ });
    await assert.rejects(login("401"), /^ApiError|Something asks for a sign-in/);
    await assert.rejects(login("https"), { message: `Use https://127.0.0.1:${port} instead` });
    await assert.rejects(login("page"), /is a website, not a \/dev\/x server/);
    await assert.rejects(login("json"), { status: 401, message: "Wrong username or password" });
    await assert.rejects(login("down"), { status: 502, message: "HTTP 502" });
    assert.ok(!got.includes("/elsewhere"));

    const f = new SignInFlow({ suggested: "", deviceName: "pc" });
    await f.submit(url);
    assert.deepEqual([f.step, f.error], ["server", `${url} is a website, not a /dev/x server`], "at the address, before asking who you are");
  } finally {
    server.close();
  }
});
