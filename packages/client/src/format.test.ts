import { test } from "node:test";
import assert from "node:assert/strict";
import { lastRows, dayLabel, displayWidth, detailLines, formatTime, fuzzyScore, linkify, mentions, rowsFor, splitCommands, splitMentions, splitNames, userColor } from "./format.js";
import { qrRows, signInPanel } from "./qr.js";

test("user colors are stable", () => {
  assert.equal(userColor("mary", ["red", "blue"]), userColor("mary", ["red", "blue"]));
});

test("time format", () => {
  const now = new Date(2026, 11, 18, 15, 0);
  assert.equal(formatTime(new Date(2026, 11, 18, 9, 5).toISOString(), now), "09:05");
  assert.equal(formatTime(new Date(2026, 11, 17, 23, 59).toISOString(), now), "12-17 23:59");
});

test("widths and wrapping", () => {
  assert.equal(displayWidth("abc"), 3);
  assert.equal(displayWidth("📎x"), 3);
  assert.equal(rowsFor("a".repeat(25), 10), 3);
  assert.equal(rowsFor("aaaa bbbb cccc", 10), 2); // word wrap: "aaaa bbbb" / "cccc"
  assert.equal(rowsFor("aaaaaa bbbbbb", 10), 2);
  assert.equal(rowsFor("a\nb", 10), 2);
  assert.equal(rowsFor("", 10), 1);
});

test("mentions", () => {
  assert.deepEqual(splitMentions("hey @bryan, look", "bryan"), [
    { text: "hey ", mention: false },
    { text: "@bryan", mention: true },
    { text: ", look", mention: false },
  ]);
  assert.ok(mentions("@Bryan ping", "bryan"));
  assert.ok(!mentions("@bryanx ping", "bryan"));
  assert.ok(!mentions("email bryan@x.com", "bryan"));
  assert.ok(mentions("thanks @bryan.", "bryan"));
  assert.ok(!mentions("@bryan.k hi", "bryan"));
});

test("linkify", () => {
  assert.deepEqual(linkify("see http://chat.internal:8080/f/x/a.png, ok"), [
    { text: "see " },
    { text: "http://chat.internal:8080/f/x/a.png", url: "http://chat.internal:8080/f/x/a.png" },
    { text: ", ok" },
  ]);
  assert.deepEqual(linkify("no links"), [{ text: "no links" }]);
  // Others only when they're given, as a whole word, and never the dangerous ones
  const text = "Connect: rustdesk://1?u=https://x.example\nrustdesk://12 https://a.example";
  const urls = (links?: string[]) => linkify(text, links).flatMap((p) => p.url ?? []);
  assert.deepEqual(urls(), ["https://x.example", "https://a.example"]);
  assert.deepEqual(urls(["rustdesk://1?u=https://x.example", "rustdesk://1"]), ["rustdesk://1?u=https://x.example", "https://a.example"]);
  assert.deepEqual(linkify("javascript:alert(1) file:///x data:x", ["javascript:alert(1)", "file:///x", "data:x"]), [{ text: "javascript:alert(1) file:///x data:x" }]);
  assert.deepEqual(linkify("a:b c", ["a:b"]), [{ text: "a:b c" }], "too short");
});

test("day labels", () => {
  const now = new Date(2026, 11, 18, 12);
  assert.equal(dayLabel(new Date(2026, 11, 18, 1).toISOString(), now), "Today");
  assert.equal(dayLabel(new Date(2026, 11, 17, 23).toISOString(), now), "Yesterday");
  assert.equal(dayLabel(new Date(2026, 11, 15).toISOString(), now), "Tue Dec 15");
});

test("fuzzy", () => {
  assert.ok(fuzzyScore("gen", "#general") > fuzzyScore("gen", "@greg-nolan"));
  assert.equal(fuzzyScore("xyz", "#general"), -1);
  assert.ok(fuzzyScore("mw", "◆ mary: website") > 0);
});

test("hints: real /commands are picked out, paths and message text aren't", () => {
  const cmds = (t: string) => splitCommands(t).filter((p) => p.command).map((p) => p.text);
  assert.deepEqual(cmds("  /view"), ["/view"]);
  assert.deepEqual(cmds("Message #general   (/help for commands)"), ["/help"]);
  assert.deepEqual(cmds("latest image (/view 2: 2nd)"), ["/view"]);
  assert.deepEqual(cmds("Unknown command /nope. Try /help"), ["/help"]);
  assert.deepEqual(splitCommands("/dice roll, /help, a/dice, /dices", ["dice", "coins"]).filter((p) => p.command).map((p) => p.text), ["/dice", "/help"]);
  assert.deepEqual(cmds("Uploading /home/me/new/view.png, /topic.txt and/new"), []);
  assert.equal(splitCommands("a /dm b").map((p) => p.text).join(""), "a /dm b");
});

test("sign-in panel: QR code beside the text, below it, or left out, depending on the terminal", () => {
  const url = "https://oidc.example.com/device?code=ABCD1234";
  const o = { verificationUri: "https://oidc.example.com/device", verificationUriComplete: url, userCode: "ABCD1234" };
  const rows = qrRows(url);
  const w = rows[0]!.length;
  assert.ok(rows.every((r) => r.length === w) && rows.length <= 21 && w <= 41, `${w}x${rows.length}`);
  const strip = (s: string) => s.replace(/\x1b\][^\x07]*\x07/g, "").replace(/\x1b\[[0-9;]*m/g, "");
  const lines = (cols: number, r: number) => strip(signInPanel(o, cols, r)).split("\n");
  assert.equal(lines(80, 24).length, rows.length);
  assert.ok(lines(80, 24).every((l) => l.length <= 80));
  assert.ok(lines(50, 40).length > rows.length);
  assert.ok(!lines(80, 10).join("").includes("█"));
  for (const [c, r] of [[80, 24], [50, 40], [80, 10], [0, 0]] as const) assert.match(lines(c, r).join("\n"), /oidc\.example\.com\/device[\s\S]*ABCD1234/);
});

test("the last rows of a long text", () => {
  assert.deepEqual(lastRows("aa bb cc\n\ndd", 5, 9), ["aa bb", "cc", "dd"]);
  assert.deepEqual(lastRows("aa bb cc\ndd", 5, 2), ["cc", "dd"]);
  assert.deepEqual(lastRows("a 123456789012 b", 5, 9), ["a", "12345", "67890", "12 b"]);
  assert.deepEqual(lastRows("", 5, 9), []);
});

test("@names of people who exist", () => {
  const known = new Set(["mary", "bo.b", "bryan"]);
  const names = (t: string) => splitNames(t, known).map((p) => (p.who ? `<${p.who}>` : p.text)).join("");
  assert.equal(names("hi @Mary, @bo.b. and @bryan: @nobody x@mary.com @maryx"), "hi <mary>, <bo.b>. and <bryan>: @nobody x@mary.com @maryx");
  assert.equal(splitNames("@Mary!", known)[0]!.text, "@Mary");
  assert.deepEqual(splitNames("", known), []);
});

test("what's above an email: title, sender with address, when, to whom", () => {
  const at = new Date(2026, 11, 8, 9, 5).toISOString();
  assert.deepEqual(detailLines({ outside: { name: "Jane Doe", address: "jane@acme.com", details: { title: "Re: Order", to: "support@acme.com", cc: "tom@x.com", at } } }), { title: "Re: Order", rest: ["From Jane Doe <jane@acme.com> · Dec 8, 2026, 09:05", "To support@acme.com · Cc tom@x.com"] });
  assert.deepEqual(detailLines({ outside: { name: "jane@acme.com", address: "jane@acme.com", details: { title: "Hi" } } }), { title: "Hi", rest: ["From jane@acme.com"] });
  assert.equal(detailLines({ outside: { name: "Jane" } }), null);
  assert.equal(detailLines({}), null);
});
