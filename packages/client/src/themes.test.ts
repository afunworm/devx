import { test } from "node:test";
import assert from "node:assert/strict";
import { ThemeSchema } from "@devx/protocol";
import { changeTheme, contrast, hardToRead, THEMES, themeWords, type Theme } from "./themes.js";

const ratio = contrast;

test("themes: everything is readable; the high-contrast ones reach WCAG AAA (7:1)", () => {
  for (const [name, t] of Object.entries(THEMES)) {
    assert.ok(ThemeSchema.safeParse(t).success && t.background, name);
    assert.deepEqual(hardToRead(t), [], name);
    assert.notEqual(t.mention, t.text, `${name}: @names stand out`);
    if (name === "classic") continue; // the terminal's own colors
    const { about: _, background, highlight, match, users, border, ...text } = t;
    const aaa = name.startsWith("contrast");
    // Windows Terminal's and VS Code's default dark backgrounds, or white
    for (const bg of name === "contrast-light" ? ["#ffffff", "#f3f3f3"] : ["#000000", "#0c0c0c", "#1e1e1e", background!]) {
      for (const c of [...Object.values(text), ...users]) assert.ok(ratio(c, bg) >= (aaa ? 7 : 4), `${name}: ${c} on ${bg} is ${ratio(c, bg).toFixed(1)}:1`);
      if (aaa) assert.ok(ratio(border, bg) >= 7);
    }
    for (const c of [highlight, match]) assert.ok(ratio("#000000", c) >= 7, `${name}: black on ${c}`);
  }
});

test("a theme from words: on top of another, checked, and back to words", () => {
  const base = THEMES.amber!;
  const t = changeTheme(base, "about=a sunset at sea title=#FF8800 users=#ffffff,cyan".split(" ")) as Theme;
  assert.deepEqual([t.about, t.title, t.users, t.accent], ["a sunset at sea", "#FF8800", ["#ffffff", "cyan"], base.accent]);
  assert.deepEqual(changeTheme(THEMES.matrix!, themeWords(t).join(" ").split(" ")), t); // what's shown can be sent as it is
  for (const [words, why] of [["title=red;", /title: expected a color/], ["nope=#ffffff", /no “nope”/], ["sunset", /expected a color and its value/], ["users=", /1 to 16/], [`about=${"x".repeat(61)}`, /60/], ["title=\x1b[31m", /title: expected/]] as const) assert.match(String(changeTheme(base, [words])), why);
  assert.deepEqual(hardToRead({ ...base, text: "#222222", users: ["#000000"], highlight: "#111111" }), ["text", "highlight", "users"]);
  assert.deepEqual(hardToRead({ ...base, background: "#ffffff", text: "#000000" }).includes("text"), false);
});
