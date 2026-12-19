import { test } from "node:test";
import assert from "node:assert/strict";
import { call, start } from "./testkit.js";

test("gif search: asks GIPHY once per query, hides the key, explains problems", async () => {
  const asked: URL[] = [];
  let reply: () => Response = () => Response.json({ data: [{ id: "JIX9t2j0ZTN9S", title: "Funny Cat GIF", images: {} }, { id: "../evil", title: "x" }, { id: "abcdef123" }] });
  const s = await start({ giphyApiKey: "sekret" }, (async (u: string) => (asked.push(new URL(u)), reply())) as unknown as typeof fetch);
  try {
    const token = s.store.createDevice(s.store.createUser("al").user.id, "t").token;
    const find = (q: string, t?: string) => call(s.base, "GET", `/api/gifs?q=${encodeURIComponent(q)}`, undefined, t);
    assert.equal((await find("cat")).status, 401);
    assert.deepEqual((await find("Funny  CAT", token)).body, { gifs: [{ id: "JIX9t2j0ZTN9S", title: "Funny Cat GIF" }, { id: "abcdef123", title: "GIF" }] });
    await find("funny cat", token);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.searchParams.get("q"), "funny cat");
    assert.equal(asked[0]!.searchParams.get("rating"), "pg");
    for (const [status, says] of [[429, /hourly/], [403, /giphy-key/], [500, /500/]] as const) {
      reply = () => new Response("{}", { status });
      const r = await find(`q${status}`, token);
      assert.equal(r.status, 502);
      assert.match(r.body.error, says);
    }
    reply = () => {
      throw new TypeError("failed https://api.giphy.com/?api_key=sekret");
    };
    assert.doesNotMatch(JSON.stringify((await find("down", token)).body), /sekret/);
  } finally {
    await s.stop();
  }
});

test("gif search: without a key it says what still works", async () => {
  const s = await start();
  try {
    const token = s.store.createDevice(s.store.createUser("al").user.id, "t").token;
    const r = await call(s.base, "GET", "/api/gifs?q=cat", undefined, token);
    assert.equal(r.status, 404);
    assert.match(r.body.error, /GIPHY link/);
  } finally {
    await s.stop();
  }
});
