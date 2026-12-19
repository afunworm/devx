import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanList, merge, type SyncState } from "./sync.js";

const s = (n: string, name?: string) => ({ serverUrl: `https://${n}.example`, ...(name ? { name } : {}) });
const on = (known: SyncState["known"] = [], apart: string[] = []): SyncState => ({ serverUrl: "https://home.example", known, apart });
const urls = (l: { serverUrl: string }[]) => l.map((x) => x.serverUrl.slice(8, -8));

test("syncing the list: what's added, renamed or removed here goes there; what's new there is only offered", () => {
  let r = merge([s("a", "work")], [], on());
  assert.deepEqual([urls(r.list), r.push, r.offer], [["a"], true, []]);
  r = merge([s("a", "work")], [s("a", "work"), s("b", "lab")], r.state);
  assert.deepEqual([r.push, urls(r.offer)], [false, ["b"]]);
  r = merge([s("a", "work")], r.list, r.state);
  assert.deepEqual([r.push, r.offer], [false, []], "offered once, and not taken for removed here");
  r = merge([s("a", "job"), s("b", "mine")], r.list, r.state);
  assert.deepEqual([r.push, r.list[0]!.name, r.list[1]!.name], [true, "job", "lab"], "renamed here; another name at adding isn't a rename");
  r = merge([s("b", "mine")], r.list, r.state);
  assert.deepEqual([urls(r.list), r.push], [["b"], true], "removed here");
});

test("syncing the list: removed on another computer stays here, and isn't put back", () => {
  let r = merge([s("a"), s("b")], [s("a"), s("b")], on([s("a"), s("b")]));
  r = merge([s("a"), s("b")], [s("a")], r.state);
  assert.deepEqual([urls(r.list), r.push, r.state.apart], [["a"], false, ["https://b.example"]]);
  r = merge([s("a"), s("b")], [s("a")], r.state);
  assert.equal(r.push, false);
  // A name changed there doesn't change here: it could make one server look like another
  r = merge([s("a", "work")], [s("a", "home")], on([s("a", "work")]));
  assert.deepEqual([r.push, r.list[0]!.name], [false, "home"]);
});

test("a list from a server is cleaned", () => {
  assert.deepEqual(cleanList([s("a", "ok"), s("a", "again"), { serverUrl: "javascript:alert(1)" }, { serverUrl: "https://u:p@b.example/x?y", name: "\x1b[31m" }, null, "x", { serverUrl: 1 }]), [s("a", "again"), s("b")]);
  assert.deepEqual(cleanList({}), []);
  assert.equal(cleanList(Array.from({ length: 99 }, (_, i) => s(`h${i}`))).length, 50);
});
