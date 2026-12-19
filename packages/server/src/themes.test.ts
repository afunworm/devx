import { test } from "node:test";
import assert from "node:assert/strict";
import { THEMES } from "devx/themes";
import { call, connect, start } from "./testkit.js";

test("themes people make: for everyone, changed only by their maker or an admin", async () => {
  const s = await start();
  try {
    const token = (name: string, admin = false) => s.store.createDevice(s.store.createUser(name, { admin }).user.id, "pc").token;
    const [al, mary, tom] = [token("al", true), token("mary"), token("tom")];
    const bot = s.store.createBot("helper").token;
    const save = (as: string, name: string, theme: unknown, isNew = true) => call(s.base, "PUT", `/api/themes/${name}`, { theme, isNew }, as);
    const c = connect(s.base, tom);
    assert.deepEqual((await c.next("hello")).themes, []);
    const sunset = { ...THEMES.amber!, about: "sun\x1b[2Jset" };
    assert.equal((await save(mary, "sunset", sunset)).status, 200);
    const [got] = (await c.next("themes")).themes;
    assert.deepEqual([got!.name, got!.by, got!.theme.title], ["sunset", "mary", "#ffb000"]);
    assert.ok(!got!.theme.about.includes("\x1b"));
    for (const [as, name, theme, isNew, status] of [
      [tom, "sunset", sunset, false, 403],
      [mary, "sunset", sunset, true, 409],
      [tom, "matrix", sunset, true, 409], // comes with /dev/x
      [tom, "other", sunset, false, 404],
      [tom, "bad", { ...sunset, title: "\x1b[31m" }, true, 400],
      [tom, "bad", { ...sunset, users: [] }, true, 400],
      [bot, "bots", sunset, true, 403],
      [al, "sunset", { ...sunset, title: "#ffffff" }, false, 200],
    ] as const)
      assert.equal((await save(as, name, theme, isNew)).status, status, `${name} ${status}`);
    assert.deepEqual(s.store.listThemes().map((t) => [t.name, t.by, t.theme.title]), [["sunset", "mary", "#ffffff"]]); // still mary's
    c.ws.close();
    assert.equal((await call(s.base, "DELETE", "/api/themes/sunset", undefined, tom)).status, 403);
    s.store.deleteUser(s.store.getUserByName("mary")!.id); // it stays; admins can delete it
    assert.equal(s.store.listThemes()[0]!.by, "");
    assert.equal((await call(s.base, "DELETE", "/api/themes/sunset", undefined, al)).status, 200);
    assert.equal((await call(s.base, "DELETE", "/api/themes/sunset", undefined, al)).status, 404);
  } finally {
    await s.stop();
  }
});
