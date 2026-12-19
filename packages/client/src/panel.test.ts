import assert from "node:assert/strict";
import { test } from "node:test";
import { Panel, shownValue, type Field, type PanelSpec } from "./panel.js";

const provider: Field = { name: "provider", about: "", value: "gmail", choices: ["gmail", "imap"] };
const host: Field = { name: "host", about: "", value: "", required: true, when: { provider: ["imap"] } };
const password: Field = { name: "password", about: "", value: "", secret: true, set: true };
const names = (p: Panel) => p.stops().map((s) => (s.kind === "field" ? s.field.name : s.kind));

test("a panel: fields that depend on others, everything saved together, what failed stays", async () => {
  const saved: Record<string, string | null>[] = [];
  let problem = "";
  const spec = (): PanelSpec => ({
    title: "x",
    rows: [provider, host, password].map((field) => ({ field: { ...field } })),
    check: (c) => (c.host === "danger" ? "Sure?" : null),
    async save(c) {
      if (problem) throw new Error(problem);
      saved.push(c);
    },
  });
  const p = new Panel(spec(), () => {});
  const f = (name: string) => p.spec.rows.flatMap((r) => ("field" in r && r.field.name === name ? [r.field] : []))[0]!;
  assert.deepEqual(names(p), ["provider", "password", "save"]);
  p.turn(f("provider"));
  assert.deepEqual(names(p), ["provider", "host", "password", "save"]);
  p.set(f("host"), " mail.example.com ");
  p.turn(f("provider")); // round again: as it was, so host isn't used and isn't saved
  assert.equal(p.count, 0);
  p.turn(f("provider"), -1);
  p.set(f("password"), "");
  assert.equal(shownValue(f("password"), "", true), "(will be forgotten)");
  problem = "The server said no";
  await p.save();
  assert.deepEqual([p.note, p.count], [{ text: "The server said no", bad: true }, 3]);
  problem = "";
  await p.save();
  assert.deepEqual(saved, [{ provider: "imap", host: "mail.example.com", password: null }]);
  assert.deepEqual([p.count, f("host").value, f("password").set], [0, "mail.example.com", false]);
  assert.equal(p.mayLeave(), true);
  // Something to confirm: the second time means it, unless something was changed in between
  p.set(f("host"), "danger");
  await p.save();
  assert.match(p.note!.text, /^Sure\? Save again/);
  p.set(f("host"), "safe");
  p.set(f("host"), "danger");
  await p.save();
  assert.equal(saved.length, 1);
  await p.save();
  assert.equal(saved.length, 2);
});

test("a panel: what's new on the server comes in, without losing what was typed", async () => {
  let state = "missing";
  const make = (): PanelSpec => ({ title: "x", state, rows: [{ field: { ...password } }, { field: { ...provider } }], save: async () => {}, refresh: async () => make(), back: () => {} });
  const p = new Panel(make(), () => {});
  p.goTo("provider");
  p.turn(provider);
  state = "ready";
  await p.refresh();
  assert.equal(p.spec.state, "ready");
  assert.ok(p.spec.back);
  assert.equal(p.count, 1);
  assert.equal(p.current?.kind === "field" && p.current.field.name, "provider");
});

test("a panel: yes and no are a box; a secret never shows", () => {
  const f: Field = { name: "a", about: "", value: "yes", choices: ["yes", "no"] };
  assert.deepEqual([shownValue(f, "yes", false), shownValue(f, "no", true)], ["[x]", "[ ]"]);
  assert.doesNotMatch(shownValue(password, "hunter2", true), /hunter/);
  const locked = new Panel({ title: "", rows: [{ field: { ...provider, locked: "no" } }], save: async () => {} }, () => {});
  locked.turn((locked.current as { field: Field }).field);
  assert.equal(locked.count, 0);
});
