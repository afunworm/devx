// The web app: its files, and signing in with a cookie instead of a token.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { hashPassword } from "./auth.js";
import { start } from "./testkit.js";

async function setup() {
  const s = await start({}, (async (url: string | URL | Request) => {
    assert.match(String(url), /^https:\/\/media\.giphy\.com\/media\/abcde12345\/200w\.gif$/);
    return new Response(Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(20)]));
  }) as typeof fetch);
  const { user } = s.store.createUser("bryan");
  s.store.setPassword(user.id, await hashPassword("correct horse"));
  const signIn = async (headers: Record<string, string> = { "x-devx-web": "1" }) => {
    const res = await fetch(`${s.base}/api/login`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ username: "bryan", secret: "correct horse", deviceName: "phone" }) });
    return { body: (await res.json()) as { token: string }, cookie: res.headers.get("set-cookie") };
  };
  return { ...s, signIn };
}

const upgrade = (base: string, headers: Record<string, string>) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(base.replace("http", "ws") + "/ws", { headers });
    ws.on("open", () => (ws.close(), resolve(101)));
    ws.on("unexpected-response", (_q, r) => (resolve(r.statusCode!), ws.terminate()));
    ws.on("error", () => {});
  });

test("web app: the token goes into a cookie scripts can't read, and only works from this server's own pages", async () => {
  const { base, signIn, stop } = await setup();
  try {
    const plain = await signIn({});
    assert.ok(plain.body.token && !plain.cookie); // the terminal client
    const web = await signIn();
    assert.equal(web.body.token, "");
    assert.match(web.cookie!, /^devx_session=[\w-]{20,}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    const cookie = web.cookie!.split(";")[0]!;

    assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: `other=1; ${cookie}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: "devx_session=nope" } })).status, 401);

    const post = (headers: Record<string, string>) => fetch(`${base}/api/conversations/1/messages`, { method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body: '{"body":"hi"}' }).then((r) => r.status);
    assert.equal(await post({ origin: base }), 200);
    for (const headers of [{}, { origin: "http://evil.example" }, { origin: "null" }] as Record<string, string>[]) assert.equal(await post(headers), 401);

    assert.equal(await upgrade(base, { cookie, origin: base }), 101);
    assert.equal(await upgrade(base, { cookie, origin: "http://evil.example" }), 401);
    assert.equal(await upgrade(base, { cookie }), 401);
    assert.equal(await upgrade(base, { authorization: `Bearer ${plain.body.token}`, origin: "http://elsewhere" }), 101); // a token isn't sent by itself

    const gif = await fetch(`${base}/api/gifs/abcde12345?size=preview`, { headers: { cookie } });
    assert.deepEqual([gif.status, gif.headers.get("content-type")], [200, "image/gif"]);
    assert.equal((await fetch(`${base}/api/gifs/abcde12345`)).status, 401);

    const out = await fetch(`${base}/api/logout`, { method: "POST", headers: { cookie, origin: base } });
    assert.match(out.headers.get("set-cookie")!, /^devx_session=; .*Max-Age=0/);
    assert.equal((await fetch(`${base}/api/me`, { headers: { cookie } })).status, 401);
  } finally {
    await stop();
  }
});

test("web app: serves its files only, cached by their hash, and locked down", async () => {
  const { base, dataDir, stop } = await start();
  try {
    assert.equal((await fetch(`${base}/webapp`)).status, 404); // not built
  } finally {
    await stop();
  }
  const s = await start();
  fs.mkdirSync(path.join(s.dataDir, "web"));
  fs.writeFileSync(path.join(s.dataDir, "web", "index.html"), '<meta content="{{VERSION}}"><script src="/webapp/app.js?v={{HASH}}"></script>');
  fs.writeFileSync(path.join(s.dataDir, "web", "app.js"), "1;");
  fs.writeFileSync(path.join(s.dataDir, "secret.txt"), "x");
  try {
    const page = await fetch(`${s.base}/webapp`);
    const html = await page.text();
    assert.match(html, /content="test"/);
    assert.match(page.headers.get("content-security-policy")!, /default-src 'none'; script-src 'self';.*connect-src 'self' ws:\/\/127\.0\.0\.1:\d+;/);
    assert.equal(page.headers.get("cache-control"), "no-cache");
    const js = await fetch(s.base + /src="([^"]+)"/.exec(html)![1]!);
    assert.equal(await js.text(), "1;");
    assert.match(js.headers.get("cache-control")!, /immutable/);
    assert.equal((await fetch(`${s.base}/webapp/app.js?v=old`)).headers.get("cache-control"), "no-cache");
    for (const p of ["/webapp/secret.txt", "/webapp/..%2fsecret.txt", "/webapp/none.js"]) assert.notEqual((await fetch(s.base + p)).status, 200);
  } finally {
    await s.stop();
  }
  assert.ok(dataDir);
});
