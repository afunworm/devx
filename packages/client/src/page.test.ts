import assert from "node:assert/strict";
import { test } from "node:test";
import { displayWidth } from "./format.js";
import { pageLines, textRows } from "./page.js";

test("a page: headings, lists and long words fit the width", () => {
  const md = "# Title\n\nIntro with `code`.\n\n## 1.0\n\n- one two three four five\n- https://example.com/a/very/long/address 👋👋\n";
  assert.deepEqual(pageLines(md, 40).map((l) => l.text), ["Intro with code.", "", "1.0", "• one two three four five", "• https://example.com/a/very/long/address", "  👋👋"].flatMap((l) => (displayWidth(l) > 40 ? [l.slice(0, 40), "  " + l.slice(40)] : [l])).map((l) => l).join("|").replace("  s|  👋👋", "  s 👋👋").split("|"));
  assert.equal(pageLines(md, 40).find((l) => l.text === "1.0")!.heading, true);
  for (const w of [5, 12, 23]) for (const l of pageLines(md, w)) assert.ok(displayWidth(l.text) <= w, `${w}: ${l.text}`);
});

test("a page of text: columns stay, and a link that's cut still opens all of it", () => {
  const url = "https://example.com/a/very/long/address";
  const rows = textRows({ text: `ADMIN\n  /users          accounts and more\n\n${url} rustdesk://1`, links: ["rustdesk://1"] }, 24);
  const text = (r: (typeof rows)[number]) => r.parts.map((p) => p.text).join("");
  assert.deepEqual(rows.slice(0, 4).map(text), ["ADMIN", "  /users          ", "    accounts and more", ""]);
  assert.deepEqual([rows[0]!.heading, rows[1]!.heading], [true, undefined]);
  const links = rows.flatMap((r) => r.parts).filter((p) => p.url);
  assert.equal(links.filter((p) => p.url === url).map((p) => p.text).join(""), url);
  assert.ok(links.some((p) => p.url === "rustdesk://1"));
  assert.ok(!textRows({ text: "ADMIN", answer: true }, 24)[0]!.heading);
  for (const w of [5, 11, 40]) for (const r of textRows({ text: `    👋👋👋👋 ${url} and words` }, w)) assert.ok(displayWidth(text(r)) <= w, `${w}: ${text(r)}`);
});
