import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@devx/protocol";
import { displayWidth } from "./format.js";
import { blocksOf, inline, layout, parseMarkdown, withoutMarks, type Span } from "./markdown.js";

/** **b** → b:…, so a test reads at a glance. */
const look = (spans: Span[]) => spans.map((s) => `${s.bold ? "B" : ""}${s.italic ? "I" : ""}${s.code ? "C" : ""}${s.dim ? "D" : ""}${s.url ? "L" : ""}${s.bold || s.italic || s.code || s.dim || s.url ? `<${s.text}>` : s.text}`).join("");
const people = (t: string) => look(inline(t, false));
const bot = (t: string) => look(inline(t, true));
const rows = (body: string, width: number, isBot = true) => layout(parseMarkdown(body, isBot)!, width).map((r) => r.map((s) => s.text).join(""));

test("bold, italic, code and links in a line", () => {
  for (const f of [people, bot]) {
    assert.equal(f("a **b c** d *e* `f*g*`"), "a B<b c> d I<e> C<f*g*>");
    assert.equal(f("***both***, **a *b* c**"), "BI<both>, B<a >BI<b>B< c>");
    assert.equal(f("**see `x` now**"), "B<see >BC<x>B< now>");
    assert.equal(f("``a ` b``"), "C<a ` b>");
    assert.equal(f("no `end, 2 ** 3, a * b, **open"), "no `end, 2 ** 3, a * b, **open");
    assert.equal(f("[docs](https://a.com/x_(y)) ok"), "L<docs>D< (https://a.com/x_(y))> ok");
    assert.equal(f("**https://a.com/a_b_c**"), "BL<https://a.com/a_b_c>");
    assert.equal(f("`https://a.com`"), "CL<https://a.com>");
  }
  assert.equal(bot("__b__ _i_ snake_case_name \\*no\\*"), "B<b> I<i> snake_case_name *no*");
});

test("what people type stays as it is", () => {
  for (const t of ["rm *.log *.tmp", "__init__.py and _x_", "# restart nginx", "ls /var/*/x /tmp/*/y", "2*3*4", "select count(*), sum(*)", "C:\\*\\new \\_x", "**/*.ts **/*.js", "* * * * * /usr/bin/backup", "a > b", "1. ", "--- a", "x | y", "#general", "snake_case_name"])
    assert.equal(parseMarkdown(t, false), null, t);
  assert.equal(parseMarkdown("select count(*), sum(*)", true), null);
  assert.equal(parseMarkdown("hello\n\nhttps://a.com/*x*", true), null);
});

test("a link says where it really goes, and only http(s) is one", () => {
  assert.equal(bot("[https://bank.com](https://evil.com)"), "L<https://bank.com>D< (https://evil.com)>");
  assert.match(bot(`[x](https://evil.com/${"a".repeat(80)})`), /D< \(https:\/\/evil\.com\/…\)>/);
  assert.match(bot("[x](https://bank.com@evil.com/)"), /D< \(https:\/\/evil\.com\/…\)>/);
  assert.match(bot("[x](https://bаnk.com/)"), /xn--/); // a Cyrillic а
  for (const t of ["[x](javascript:alert(1))", "[x](file:///etc/passwd)", "![x](data:abc)"]) assert.ok(!inline(t, true).some((s) => s.url), t);
});

test("code blocks keep everything", () => {
  const code = "if x:\n    **y** = `1`  \n\n# done";
  assert.deepEqual(parseMarkdown(`\`\`\`python\n${code}\n\`\`\`\nthen`, false), [{ kind: "code", text: code, lang: "python" }, { kind: "text", spans: [{ text: "then" }] }]);
  assert.deepEqual(parseMarkdown("```ls -la *.log\npwd```", false), [{ kind: "code", text: "ls -la *.log\npwd" }]);
  assert.deepEqual(parseMarkdown("```\nnot closed", true), [{ kind: "code", text: "not closed" }]);
  assert.deepEqual(parseMarkdown("```rm *.log *.x```", false), [{ kind: "text", spans: [{ text: "rm *.log *.x", code: true }] }]);
});

test("headings and rules are for bots, lists and quotes for everyone", () => {
  const body = "# Title\n- one\n  - two\n3. three\n> said\n---";
  assert.deepEqual(parseMarkdown(body, true)!.map((b) => b.kind), ["heading", "item", "item", "item", "quote", "rule"]);
  assert.deepEqual(parseMarkdown(body, false)!.map((b) => b.kind), ["text", "item", "item", "item", "quote", "text"]);
  assert.deepEqual(rows("- a long item here\n  1. x\n> a long quote here", 12), ["• a long", "  item here", "  1. x", "│ a long", "│ quote here"]);
});

test("tables: columns if they fit, else a few lines for each row", () => {
  const t = "Hosts:\n| Name | Size |\n|:--|--:|\n| **web** | 5 |\n| db \\| old | 1200 | extra |";
  assert.deepEqual(rows(t, 60), ["Hosts:", "Name     │         Size", "─────────┼─────────────", "web      │            5", "db | old │ 1200 | extra"]);
  assert.deepEqual(rows(t, 20), ["Hosts:", "Name: web", "Size: 5", "────────", "Name: db | old", "Size: 1200 | extra"]);
  assert.equal(parseMarkdown("a | b\nc | d", true), null);
});

test("rows are never wider than the window, and keep all the text", () => {
  const body = "# A heading that is long\n- **bold words that wrap** and `code_that_is_very_long_indeed`\n```\na very long line of code goes here\n```\n| aaaaaaaa | 日本語日本語 |\n|---|---|\n| 1 | 👋👋👋 |";
  for (let w = 4; w < 50; w++) {
    const r = rows(body, w);
    for (const l of r) assert.ok(displayWidth(l) <= w, `${w}: ${l}`);
    assert.match(r.join("").replace(/[\s│]/g, ""), /boldwordsthatwrapandcode_that_is_very_long_indeedaverylonglineofcodegoeshere/);
  }
});

test("which messages are formatted, and what a notification says", () => {
  const m = (over: object) => ({ id: 1, conversationId: 1, username: "ai", kind: "text", body: "# **x**", createdAt: "", ...over }) as unknown as Message;
  const bots = new Set(["ai"]);
  assert.equal(blocksOf(m({}), bots)![0]!.kind, "heading");
  assert.equal(blocksOf(m({ username: "mary" }), bots)![0]!.kind, "text");
  for (const over of [{ plugin: "p" }, { outside: { name: "Jane" }, threadId: 2 }, { out: { to: "Jane" } }, { kind: "system" }]) assert.equal(blocksOf(m(over), bots), null);
  assert.equal(blocksOf(m({ username: "Jane ⇄", outside: { name: "Jane" } }), bots)![0]!.kind, "heading", "an email");
  assert.ok(layout(parseMarkdown("### Archived\n\ntext", true)!, 40)[0]!.every((s) => s.heading && s.bold), "a heading gets its color");
  assert.deepEqual(layout(parseMarkdown("a **b**\n\nc", false)!, 40).map((r) => r.length), [2, 0, 1], "a blank line between paragraphs stays");
  assert.equal(withoutMarks("## Done\n- **3** files\n| a | b |\n|-|-|\n| 1 | 2 |", true), "Done\n• 3 files\na, b\n1, 2");
});

test("a hostile message takes no time", () => {
  const from = performance.now();
  for (const t of ["*a ", "**a", "`", "[", "_a_", "| ", "a|-", " ", "(*", "[a](https://b.c/(", "https://a.b "]) parseMarkdown(t.repeat(4000 / t.length), true);
  assert.ok(performance.now() - from < 3000, `${performance.now() - from} ms`);
});
