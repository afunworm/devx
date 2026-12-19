import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { start } from "./testkit.js";
import { baseFrom, changelogHtml, welcomeHtml, welcomeText } from "./welcome.js";

const info = { base: "http://devx.internal", version: "1.2.3", sshPort: 1122, sso: false, ssoDefault: false };

test("welcome: install, ssh and admin steps use the visited address", () => {
  const text = welcomeText(info);
  assert.match(text, /npm i -g http:\/\/devx\.internal\/install\/devx\.tgz/);
  assert.match(text, /winget install[\s\S]*Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned[\s\S]*npm i -g/); // npm.ps1 is blocked without it
  assert.match(text, /\$n="\$env:APPDATA\\npm";/);
  assert.match(text, /INSTALL ON WINDOWS[\s\S]*winget[\s\S]*INSTALL ON LINUX[\s\S]*sudo npm i -g http:\/\/devx\.internal\//);
  assert.match(text, /ON YOUR PHONE[\s\S]*http:\/\/devx\.internal\/webapp/);
  assert.match(text, /no callback URL/);
  assert.match(text, /ssh -p 1122 devx\.internal/);
  assert.match(text, /devx-admin recover/);
  assert.doesNotMatch(text, /to use SSO/);
  assert.match(welcomeText({ ...info, sso: true }), /instead of a password to use SSO/);
  assert.match(welcomeText({ ...info, sso: true, ssoDefault: true }), /sign in with SSO: scan/);
  assert.doesNotMatch(welcomeText({ ...info, sshPort: 0 }), /ssh -p/);
  assert.match(welcomeHtml(info), /recover &#60;username&#62;/);
  assert.doesNotMatch(text, /setup code/);
  assert.match(welcomeText({ ...info, setup: true }), /THIS SERVER IS NEW[\s\S]*docker logs devx_server[\s\S]*INSTALL ON WINDOWS/);
});

test("welcome: an odd Host header never reaches the commands", () => {
  assert.equal(baseFrom("devx.internal:8080"), "http://devx.internal:8080");
  for (const bad of [undefined, "", "x;rm -rf ~", "<script>", "a b", "$(id)"]) assert.equal(baseFrom(bad), "http://devx.internal");
});

test("welcome: HTML for browsers, text for curl, on / and /install", async () => {
  const { base, stop } = await start();
  try {
    for (const p of ["/", "/install"]) {
      const html = await fetch(base + p, { headers: { accept: "text/html,*/*" } });
      assert.match(html.headers.get("content-type")!, /text\/html/);
      assert.match(await html.text(), /<title>\/dev\/x<\/title>/);
      assert.match((await fetch(base + p)).headers.get("content-type")!, /text\/plain/);
    }
  } finally {
    await stop();
  }
});

test("changelog: starts with the current version, as a page and as text", async () => {
  const { base, stop } = await start();
  try {
    const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const text = await (await fetch(`${base}/changelog`)).text();
    assert.equal(/^## (\S+)/m.exec(text)?.[1], version, "add this version to CHANGELOG.md");
    const html = await (await fetch(`${base}/changelog`, { headers: { accept: "text/html" } })).text();
    assert.match(html, /<h2>1\.0\.0/);
    assert.match(html, /<code>\/help<\/code>/);
    assert.equal(html.split("<ul").length, html.split("</ul>").length);
    assert.match(changelogHtml("- <script>"), /<li>&#60;script&#62;<\/li>/);
  } finally {
    await stop();
  }
});

test("/docs/plugins: the same for plugins", async () => {
  const { base, stop } = await start();
  try {
    const text = await (await fetch(`${base}/docs/plugins`)).text();
    assert.match(text, /^# Write a plugin/);
    assert.ok(text.includes(`${base}/install/devx.tgz`) && !text.includes("{{"));
    assert.equal(await (await fetch(`${base}/docs/plugins.md`, { headers: { accept: "text/html" } })).text(), text);
    const html = await (await fetch(`${base}/docs/plugins`, { headers: { accept: "text/html" } })).text();
    assert.match(html, /<h3>describe<\/h3>/);
    assert.match(html, /<strong>Compare <code>issuer<\/code> exactly|<strong>Compare/);
    assert.equal(html.split("<pre>").length * 2 - 1, text.split("```").length);
    assert.match(html, /href="\/docs\/plugins\.md"/);
    assert.match(await (await fetch(base, { headers: { accept: "text/html" } })).text(), /href="\/docs\/plugins"/);
  } finally {
    await stop();
  }
});

test("/docs: a page for people, Markdown for an AI, with this server's address", async () => {
  const { base, stop } = await start();
  try {
    const md = await fetch(`${base}/docs`);
    assert.match(md.headers.get("content-type")!, /text\/markdown/);
    const text = await md.text();
    assert.ok(text.includes(`${base}/install/devx.tgz`) && text.includes(`${base.replace("http", "ws")}/ws`));
    assert.doesNotMatch(text, /\{\{/);
    assert.equal(await (await fetch(`${base}/docs.md`, { headers: { accept: "text/html" } })).text(), text);
    const html = await (await fetch(`${base}/docs`, { headers: { accept: "text/html" } })).text();
    assert.match(html, /<pre>import asyncio/);
    assert.equal(html.split("<pre>").length * 2 - 1, text.split("```").length); // every block closed
    assert.equal(html.split("<ul").length, html.split("</ul>").length);
  } finally {
    await stop();
  }
});
