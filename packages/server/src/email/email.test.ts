import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { fillGuide, parseDescribe } from "../connectors.js";
import { describe } from "./describe.js";
import { call, connect, start } from "../testkit.js";
import { emailConnector } from "./connector.js";
import { parseMail } from "./imap.js";
import { fwdSubject, newText, onTop, parseCompose, parseForward, reSubject, titleOf, who } from "./mail.js";

const until = async (what: string, ok: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; !(await ok()); ) {
    if (Date.now() > end) throw new Error(`timeout waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

test("answers are shown without the earlier emails below them, and nothing else is left out", () => {
  const re = (text: string) => newText(text, "Re: Order", true);
  assert.equal(re("Thanks!\n\nOn Mon, Dec 14, 2026 at 9:00 AM Support\n<support@acme.com> wrote:\n\n> We sent it.\n>\n> Support\n"), "Thanks!");
  assert.equal(re("Danke!\n\nAm 14.12.2026 um 09:00 schrieb Support:\n> Ist unterwegs.\n"), "Danke!");
  assert.equal(re("Yes please\r\n\r\n________________________________\r\nFrom: Support <support@acme.com>\r\nSent: Monday, December 14, 2026 9:00\r\nTo: Jane <jane@x.com>\r\nSubject: Order\r\n\r\nShall we?"), "Yes please");
  assert.equal(re("Ja\n\nVon: Support <support@acme.com>\nGesendet: Montag\nAn: Jane\nBetreff: Order\n\nSollen wir?"), "Ja");
  assert.equal(re("Ok\n\n-----Original Message-----\nFrom: x"), "Ok");
  // In doubt: all of it
  const between = "> Which size?\nLarge\n> Which color?\nBlue";
  assert.equal(re(between), between);
  assert.equal(re("> only a quote"), "> only a quote");
  const note = "From: the station you take bus 5\nand then walk. Note: it's far";
  assert.equal(re(note), note);
  const forwarded = "See below\n\nFrom: Tom <tom@x.com>\nSent: Monday\nTo: Jane\nSubject: Offer\n\nThe offer";
  assert.equal(newText(forwarded, "Fwd: Offer", true), forwarded);
  assert.equal(newText(forwarded, "Offer", false), forwarded);
  assert.equal(newText("\u200c \u034f\u00a0\n\u200c\n \u200b\nSale\n\u200c\nToday", "Sale", false), "Sale\n\nToday");

  assert.equal(titleOf("RE: Fwd: AW:  Where is   my order?"), "Where is my order?");
  assert.equal(titleOf("Re: "), "(no subject)");
  assert.equal(titleOf("Reference: 12"), "Reference: 12");
  assert.deepEqual([reSubject("Order"), reSubject("RE: Order")], ["Re: Order", "RE: Order"]);
  assert.equal(who([{ name: "Jane", address: "jane@x.com" }, { name: "", address: "tom@x.com" }]), "Jane <jane@x.com>, tom@x.com");
  assert.match(who(Array.from({ length: 30 }, (_, i) => ({ name: "", address: `person${i}@example.com` }))), /person0@example\.com, .* and \d+ more$/);
});

test("the setup guides: one for every provider, about settings that exist, with commands short enough to copy", () => {
  const { settings, guides } = parseDescribe(describe);
  const names = new Set(["channel", ...settings.map((x) => x.name)]);
  for (const provider of settings.find((x) => x.name === "provider")!.choices!) {
    const mine = guides!.filter((g) => g.when?.provider?.includes(provider));
    assert.equal(mine.length, 1, provider);
    const [{ text }] = mine as [{ text: string }];
    for (const [, name] of text.matchAll(/\{([a-z][a-z-]*)\}/g)) assert.ok(names.has(name!), name);
    for (const x of settings.filter((x) => x.required && x.name !== "provider" && x.when?.provider?.includes(provider))) assert.match(text, new RegExp(`/connectors set \\{channel\\} ${x.name}\\b`), x.name);
    const filled = fillGuide(text, "#support", settings, { address: "support@acme.com", "client-id": "00000000-0000-0000-0000-000000000000" });
    let code = false;
    for (const line of filled.split("\n")) {
      if (line.startsWith("```")) code = !code;
      else if (code) assert.ok(line.length <= 74, line);
    }
    assert.equal(code, false);
  }
});

test("/compose: who, subject and text", () => {
  assert.deepEqual(parseCompose("jane@acme.com Your order | It's on its way | really"), { to: [{ name: "", address: "jane@acme.com" }], subject: "Your order", text: "It's on its way | really" });
  assert.deepEqual(parseCompose("a@x.com, b@x.com,A@x.com Hi there\nLine 1\nLine 2"), { to: [{ name: "", address: "a@x.com" }, { name: "", address: "b@x.com" }], subject: "Hi there", text: "Line 1\nLine 2" });
  for (const bad of ["", "jane@acme.com", "jane@acme.com Subject", "jane Subject | text", "jane@acme.com,tom Subject | text", "jane@acme.com | text"]) assert.throws(() => parseCompose(bad), /Write it like this/, bad);
});

test("/forward: who and the text, above an email that stays as it is", () => {
  assert.deepEqual(parseForward("tom@x.com, al@x.com Can you, please"), { to: [{ name: "", address: "tom@x.com" }, { name: "", address: "al@x.com" }], text: "Can you, please" });
  assert.deepEqual(parseForward(" tom@x.com "), { to: [{ name: "", address: "tom@x.com" }], text: "" });
  for (const bad of ["", "Tom look", "tom@x.com, look"]) assert.throws(() => parseForward(bad), /Write it like this: \/forward/, bad);
  assert.deepEqual([fwdSubject("Order"), fwdSubject("FW: Order"), fwdSubject("Re: Order")], ["Fwd: Order", "FW: Order", "Fwd: Re: Order"]);
  assert.equal(onTop("a <b>\nc", '<html><body class="x"><p>$&</p></body></html>'), '<html><body class="x"><div>a &lt;b&gt;<br>\nc</div><br>\n<p>$&</p></body></html>');
  assert.equal(onTop("", "<p>x</p>"), "<p>x</p>");
});

test("an email as it's written: conversation, people, files", async () => {
  const pixel = Buffer.alloc(40).toString("base64");
  const m = await parseMail(
    Buffer.from(
      [
        "Message-ID: <c@x>", "In-Reply-To: <b@x>", "References: <a@x>", " <b@x>", "From: =?UTF-8?Q?J=C3=A4ne?= <jane@x.com>", "Reply-To: sales@x.com", "To: Support <support@acme.com>, team: tom@x.com;", "Subject: Re: Order",
        'Content-Type: multipart/mixed; boundary="m"', "", "--m", 'Content-Type: multipart/related; boundary="r"', "", "--r", "Content-Type: text/html; charset=utf-8", "",
        '<p>Hello <b>you</b></p><img src="cid:logo"><script>bad()</script>', "--r", "Content-Type: image/png", "Content-ID: <logo>", "Content-Transfer-Encoding: base64", "", pixel, "--r--",
        "--m", 'Content-Type: text/plain; name="notes.txt"', 'Content-Disposition: attachment; filename="notes.txt"', "", "my notes", "--m--", "",
      ].join("\r\n"),
    ),
    "none",
    false,
  );
  assert.deepEqual([m.ref, m.thread, m.answers, m.from, m.replyTo.map((p) => p.address), m.to.map((p) => p.address)], ["c@x", "a@x", ["b@x", "a@x"], { name: "Jäne", address: "jane@x.com" }, ["sales@x.com"], ["support@acme.com", "tom@x.com"]]);
  assert.match(m.text, /^Hello you/);
  assert.ok(!m.text.includes("bad()"));
  assert.deepEqual(m.files.map((f) => f.name), ["notes.txt"]); // not the logo
  assert.equal(String(await m.files[0]!.content()).trim(), "my notes");
  // The ways mail programs put one together
  const html = "Content-Type: text/html; charset=utf-8\r\n\r\n<p>Hello <b>you</b></p>";
  const plain = "Content-Type: text/plain\r\n\r\nHello you";
  const image = "Content-Type: image/png\r\nContent-ID: <logo>\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA";
  const multi = (type: string, ...parts: string[]) => `Content-Type: multipart/${type}; boundary="${type}"\r\n\r\n${parts.map((p) => `--${type}\r\n${p}\r\n`).join("")}--${type}--\r\n`;
  for (const [name, mail] of Object.entries({ html, plain, related: multi("related", html, image), mixed: multi("mixed", html, image), both: multi("mixed", multi("related", html, image), image), alternative: multi("alternative", plain, html), outlook: multi("related", multi("alternative", plain, html), image), onlyHtml: multi("alternative", html), apple: multi("alternative", plain, multi("related", html, image)) }))
    assert.equal((await parseMail(Buffer.from(`Subject: x\r\nMIME-Version: 1.0\r\n${mail}`), "x", false)).text, "Hello you", name);
  const bare = await parseMail(Buffer.from("Subject: x\r\n\r\nhi"), "INBOX 1 5", false);
  assert.deepEqual([bare.ref, bare.thread, bare.text], ["INBOX 1 5", "INBOX 1 5", "hi"]);
});

const logs: string[] = [];
test("Microsoft 365: the last days, and what counts as read", async () => {
  const [s, g] = [await chat(), await fakeGraph()];
  const { c } = await connector(s, { microsoft: { login: g.base, graph: g.base } });
  try {
    const id = s.channel("support");
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const old = (days: number, m: object) => Object.assign(g.add({ from: person("jane@x.com", "Jane"), ...m }), { receivedDateTime: ago(days), lastModifiedDateTime: ago(days) });
    old(9, { conversationId: "nine", subject: "Nine", body: { content: "too old" } });
    old(2, { body: { content: "Where is it?" } });
    old(1, { folder: "sentitems", from: person("support@acme.com", "Support"), toRecipients: [person("jane@x.com")], body: { content: "Tomorrow" } });
    const last = old(0.5, { body: { content: "Thanks" } });
    await s.at(id, "PUT", { name: "mail" });
    await s.at(id, "POST", { settings: { provider: "microsoft365", address: "support@acme.com", "tenant-id": "tenant", "client-id": "client", "client-secret": "right", "days-back": "soon" } });
    await until("the problem", async () => /days-back has to be a number from 0 to 30/.test((await s.problem(id)) ?? ""));
    await s.at(id, "POST", { settings: { "days-back": "3" } });
    await until("the old ones", () => s.threads(id)[0] && s.bodies(s.threads(id)[0]!.id).length === 3);
    const t = s.threads(id)[0]!.id;
    assert.deepEqual(s.bodies(t), ["Jane ⇄: Where is it?", "Support →: Tomorrow", "Jane ⇄: Thanks"]);
    assert.equal(s.store.history(t).messages.find((m) => m.body === "Thanks")!.outside!.details!.at, last.receivedDateTime);
    assert.ok(g.mails.every((m) => !m.isRead)); // nothing is marked unless somebody wants that
    s.store.addMember(t, s.mary);

    assert.match((await s.run(t, "markread")).body.text, /2 emails/);
    assert.equal(g.mails.filter((m) => m.isRead).length, 2);
    assert.equal((await s.run(t, "markunread")).status, 200);
    assert.deepEqual(g.mails.filter((m) => m.conversationId === last.conversationId && m.folder === "inbox").map((m) => m.isRead), [true, false]);

    const settings = (o: object) => s.at(id, "POST", { settings: o });
    await settings({ "mark-read": "answered" });
    const fresh = g.add({ from: person("jane@x.com", "Jane"), conversationId: "new", subject: "New", body: { content: "Hi" } });
    await until("the new one", () => s.threads(id).length === 2);
    assert.ok(!fresh.isRead);
    const n = s.threads(id).find((x) => x.name === "New")!.id;
    s.store.addMember(n, s.mary);
    await s.run(n, "reply", "Hello");
    await until("it to be read", () => s.outs(n)[0]?.state === "sent" && fresh.isRead);
    assert.equal(last.isRead, false); // another conversation
    // Once someone reads it here; /markunread makes it unread here and there
    await settings({ "mark-read": "opened" });
    const maryThere = connect(s.base, s.marys);
    await maryThere.next("hello");
    const opened = g.add({ from: person("jane@x.com", "Jane"), conversationId: "opened", subject: "Opened", body: { content: "Hi" } });
    await until("it to come in", () => s.threads(id).some((x) => x.name === "Opened"));
    const isUnread = () => s.threads(id).find((x) => x.name === "Opened")!.unread;
    assert.deepEqual([!!opened.isRead, isUnread()], [false, true]);
    maryThere.send({ type: "thread", conversationId: id, name: "Opened" });
    await until("it to be read there too", () => opened.isRead);
    assert.equal(isUnread(), false);
    assert.equal((await s.run(s.threads(id).find((x) => x.name === "Opened")!.id, "markunread")).status, 200);
    assert.deepEqual([opened.isRead, isUnread()], [false, true]);
    maryThere.ws.close();
    await settings({ "mark-read": "always" });
    const second = g.add({ from: person("jane@x.com", "Jane"), conversationId: "new", subject: "Re: New", body: { content: "Bye" } });
    await until("that one too", () => second.isRead);

    // More days later on: only what wasn't there yet
    await settings({ "days-back": "10" });
    await until("the older one", () => s.threads(id).some((x) => x.name === "Nine"));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(s.bodies(t).length, 3);
    const first = s.threads(id).find((x) => x.name === "New")!.id;
    assert.equal(s.bodies(first).length, 3);
  } finally {
    await c.stop();
    g.close();
    await s.stop();
  }
});

interface Fake {
  id: string;
  conversationId: string;
  folder: string;
  subject: string;
  from?: object;
  toRecipients: object[];
  ccRecipients: object[];
  replyTo: object[];
  receivedDateTime: string;
  lastModifiedDateTime: string;
  hasAttachments: boolean;
  isDraft: boolean;
  isRead?: boolean;
  body: { content: string };
  files: { id: string; name: string; isInline: boolean; content: Buffer }[];
}
const person = (address: string, name = "") => ({ emailAddress: { address, name } });

/** As much of Microsoft's sign-in and Graph API as the connector uses. */
async function fakeGraph() {
  const mails: Fake[] = [];
  const requests: string[] = [];
  const state = { secret: "right", busy: 0, sendStatus: 202, denied: false };
  let n = 0;
  let clock = Date.now() + 1000;
  const stamp = () => new Date((clock += 1000)).toISOString();
  const add = (m: Partial<Fake>): Fake => {
    const at = stamp();
    const mail: Fake = { id: `id/${++n}=`, conversationId: "conv'1", folder: "inbox", subject: "Order", toRecipients: [person("support@acme.com")], ccRecipients: [], replyTo: [], receivedDateTime: at, lastModifiedDateTime: at, hasAttachments: false, isDraft: false, body: { content: "" }, files: [], ...m };
    mails.push(mail);
    return mail;
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d)).on("end", () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url!, "http://x");
      const answer = (status: number, body?: unknown, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(body === undefined ? "" : Buffer.isBuffer(body) ? body : JSON.stringify(body));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      if (url.pathname === "/tenant/oauth2/v2.0/token")
        return new URLSearchParams(String(raw)).get("client_secret") === state.secret ? answer(200, { access_token: "tok", expires_in: 3600 }) : answer(401, { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." });
      if (url.pathname === "/upload") return requests.push(`PUT ${req.headers["content-range"]} ${req.headers.authorization ?? "no token"}`), answer(200, {});
      const p = decodeURIComponent(url.pathname).replace("/v1.0/users/support@acme.com", "");
      requests.push(`${req.method} ${p}`);
      if (req.headers.authorization !== "Bearer tok" || !String(req.headers.prefer).includes('IdType="ImmutableId"')) return answer(401, {});
      if (state.denied) return answer(403, { error: { code: "ErrorAccessDenied", message: "Access is denied" } });
      if (state.busy > 0) return state.busy--, answer(429, {}, { "retry-after": "0.01" });
      const body = raw.length ? (JSON.parse(String(raw)) as any) : {};
      let m;
      if ((m = /^\/mailFolders\/(\w+)$/.exec(p))) return answer(200, { id: m[1] });
      if ((m = /^\/mailFolders\/(\w+)\/messages$/.exec(p))) {
        const filter = url.searchParams.get("$filter")!;
        const inFolder = mails.filter((x) => x.folder === m![1]);
        const conv = /^conversationId eq '(.*)'$/.exec(filter)?.[1]!.replaceAll("''", "'");
        if (conv) return answer(200, { value: inFolder.filter((x) => x.conversationId === conv).map(({ id, receivedDateTime }) => ({ id, receivedDateTime })).reverse() });
        const since = /^receivedDateTime ge (.*)$/.exec(filter)?.[1];
        if (since) return answer(200, { value: inFolder.filter((x) => x.receivedDateTime >= since).map(({ id, receivedDateTime, isRead }) => ({ id, receivedDateTime, isRead: !!isRead })) });
        const from = /^lastModifiedDateTime ge (.*)$/.exec(filter)![1]!;
        const skip = Number(url.searchParams.get("skip") ?? 0);
        const found = inFolder.filter((x) => x.lastModifiedDateTime >= from).sort((a, b) => (a.lastModifiedDateTime < b.lastModifiedDateTime ? -1 : 1));
        url.searchParams.set("skip", String(skip + 2)); // two on a page
        return answer(200, { value: found.slice(skip, skip + 2).map(({ files: _, ...x }) => x), ...(found.length > skip + 2 ? { "@odata.nextLink": `${base}${url.pathname}${url.search}` } : {}) });
      }
      if (p === "/messages" && req.method === "POST") return answer(201, add({ ...body, conversationId: "new", folder: "drafts", isDraft: true }));
      const mail = mails.find((x) => p.startsWith(`/messages/${x.id}`));
      if (!mail) return answer(404, { error: { message: "not found" } });
      const rest = p.slice(`/messages/${mail.id}`.length);
      if (rest === "/createReply") return answer(201, add({ conversationId: mail.conversationId, subject: `Re: ${mail.subject}`, folder: "drafts", isDraft: true, toRecipients: [person("somebody-else@x.com")] }));
      if (rest === "/createForward") return answer(201, add({ conversationId: mail.conversationId, subject: `FW: ${mail.subject}`, folder: "drafts", isDraft: true, toRecipients: [], files: [...mail.files], body: { content: String(req.headers.prefer).includes('"html"') ? `<html><body><p>${mail.body.content}</p></body></html>` : "not html" } }));
      if (rest === "" && req.method === "GET") return answer(200, { ...mail, files: undefined });
      if (rest === "" && req.method === "PATCH") return Object.assign(mail, body), answer(200, {});
      if (rest === "" && req.method === "DELETE") return mails.splice(mails.indexOf(mail), 1), answer(204);
      if (rest === "/attachments" && req.method === "GET") return answer(200, { value: mail.files.map(({ content, ...f }) => ({ "@odata.type": "#microsoft.graph.fileAttachment", size: content.length, ...f })) });
      if (rest === "/attachments") return mail.files.push({ id: "f", name: body.name, isInline: false, content: Buffer.from(body.contentBytes, "base64") }), answer(201, {});
      if (rest === "/attachments/createUploadSession") return answer(201, { uploadUrl: `${base}/upload?authtoken=x` });
      if ((m = /^\/attachments\/(\w+)\/\$value$/.exec(rest))) return answer(200, mail.files.find((f) => f.id === m![1])!.content);
      if (rest === "/move") return (mail.folder = body.destinationId), answer(201, {});
      if (rest === "/send") {
        if (state.sendStatus < 300) Object.assign(mail, { folder: "sentitems", isDraft: false, lastModifiedDateTime: stamp(), receivedDateTime: stamp(), from: person("support@acme.com", "Support") });
        return answer(state.sendStatus, state.sendStatus < 300 ? undefined : { error: { message: "no" } });
      }
      return answer(400, { error: { message: `unknown ${req.method} ${p}` } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { mails, requests, state, add, stamp, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => (server.closeAllConnections(), server.close()) };
}

/** A chat with an admin (al) and mary in #support, and what's needed to look into it. */
async function chat() {
  const s = await start();
  const al = s.store.createUser("al", { admin: true }).user.id;
  const mary = s.store.createUser("mary").user.id;
  const admin = s.store.createDevice(al, "pc").token;
  const marys = s.store.createDevice(mary, "pc").token;
  const channel = (name: string) => {
    const id = s.store.createChannel(name, al);
    s.store.addMember(id, mary);
    return id;
  };
  return {
    ...s,
    mary,
    admin,
    marys,
    channel,
    at: (id: number, method: string, body?: unknown) => call(s.base, method, `/api/admin/conversations/${id}/connector`, body, admin),
    run: (conversationId: number, command: string, text = "") => call(s.base, "POST", "/api/connectors/run", { conversationId, command, text }, marys),
    bodies: (id: number) => s.store.history(id).messages.filter((m) => m.kind !== "system").map((m) => `${m.username}: ${m.body}`),
    outs: (id: number) => s.store.history(id).messages.flatMap((m) => (m.out ? [m.out] : [])),
    threads: (id: number) => s.store.listThreads(id, mary),
    problem: async (id: number) => (await call(s.base, "GET", `/api/admin/conversations/${id}/connector`, undefined, admin)).body.channel.problem as string | null,
  };
}

/** An email connector of its own, next to the server's, with other addresses for the mail servers. */
async function connector(s: Awaited<ReturnType<typeof chat>>, over: object) {
  const { token } = (await call(s.base, "POST", "/api/admin/connectors", { name: "mail" }, s.admin)).body;
  const make = () => emailConnector({ token, serverUrl: s.base, log: (l) => void logs.push(l), checkMs: 60, ...over });
  const c = make();
  await c.start();
  return { c, make };
}

test("Microsoft 365: in, out, files, trash, and what's wrong", async () => {
  const [s, g] = [await chat(), await fakeGraph()];
  let { c, make } = await connector(s, { microsoft: { login: g.base, graph: g.base } });
  try {
    const id = s.channel("support");
    g.add({ from: person("old@x.com"), body: { content: "from before" } }).receivedDateTime = "2026-01-01T00:00:00Z";
    await s.at(id, "PUT", { name: "mail" });
    await s.at(id, "POST", { settings: { provider: "microsoft365", address: "support@acme.com", "tenant-id": "tenant", "client-id": "client", "client-secret": "wrong", signature: "Regards, {user}\\nAcme" } });
    await until("the problem", async () => /secret's value, not its ID/.test((await s.problem(id)) ?? ""));
    await s.at(id, "POST", { settings: { "client-secret": "right" } });
    await until("it to work", () => g.requests.some((r) => r.includes("inbox")));
    const state = () => s.store.db.prepare("SELECT state FROM connector_channels").pluck().get();
    await until("its state", state);

    const first = g.add({ from: person("jane@x.com", "Jane"), toRecipients: [person("support@acme.com"), person("tom@x.com", "Tom")], ccRecipients: [person("SUPPORT@acme.com"), person("cc@x.com")], body: { content: "Where is it?\r\n[cid:shot]" }, files: [{ id: "a", name: "shot.png", isInline: true, content: Buffer.alloc(20_000) }, { id: "b", name: "logo.png", isInline: true, content: Buffer.alloc(100) }] });
    await until("the thread", () => s.threads(id).length);
    const [t] = s.threads(id);
    assert.equal(t!.name, "Order");
    await until("the picture", () => s.bodies(t!.id).length === 2);
    assert.equal(first.isRead, undefined);
    // Read in Outlook: read here too
    const seen = () => s.store.db.prepare("SELECT COUNT(*) FROM connector_seen WHERE conversation_id = ?").pluck().get(t!.id) as number;
    assert.equal(seen(), 0);
    first.isRead = true;
    await until("read here", () => seen() > 0);
    delete first.isRead;
    s.store.addMember(t!.id, s.mary); // only now: the channel has one line for it all, also while nobody is in the thread
    assert.deepEqual(s.bodies(id).filter((b) => b.includes("↳")).map((b) => b.replace(/^.*?↳/, "↳")), ["↳ Order: Where is it? [cid:shot]  📎 1"]);
    assert.match(s.bodies(t!.id).join("\n"), /^Jane ⇄: Where is it\?\n\[cid:shot\]\nJane ⇄: 📎 shot\.png/);
    assert.deepEqual(s.store.getConversation(t!.id, s.mary)!.connector!.to, { "": "Jane <jane@x.com>", forward: "the addresses you type first", replyall: "Jane <jane@x.com>, Tom <tom@x.com>, cc@x.com" });

    const { at, ...above } = s.store.history(t!.id).messages.find((m) => m.kind === "text")!.outside!.details!;
    assert.deepEqual(above, { title: "Order", to: "support@acme.com, Tom <tom@x.com>", cc: "SUPPORT@acme.com, cc@x.com" });
    assert.equal(at, new Date(first.receivedDateTime).toISOString());

    // Read in Outlook: it changes, but it isn't a new email
    first.lastModifiedDateTime = g.stamp();
    // Answers, also while Microsoft says "too busy"
    g.state.busy = 2;
    await s.run(t!.id, "reply", "Tomorrow");
    await until("it to be sent", () => s.outs(t!.id)[0]?.state === "sent");
    let sent = g.mails.at(-1)!;
    assert.deepEqual([sent.folder, sent.toRecipients, sent.ccRecipients, sent.body.content], ["sentitems", [person("jane@x.com", "Jane")].map((p) => ({ emailAddress: { address: p.emailAddress.address, name: "Jane" } })), [], "Tomorrow\n\nRegards, mary\nAcme"]);
    await s.run(t!.id, "replyall", "All of you");
    await until("the second", () => s.outs(t!.id)[1]?.state === "sent");
    sent = g.mails.at(-1)!;
    assert.deepEqual([sent.toRecipients.length, sent.ccRecipients.length], [2, 1]);

    // Forwarded: the email that came in, not our answers to it, with its files. Replies still go to Jane
    await s.run(t!.id, "forward", "boss@acme.com What do <you> think?");
    await until("it to be forwarded", () => s.outs(t!.id)[2]?.state === "sent");
    assert.equal(s.outs(t!.id)[2]!.to, "boss@acme.com");
    sent = g.mails.at(-1)!;
    assert.deepEqual([sent.folder, sent.subject, sent.toRecipients, sent.ccRecipients, sent.files.length], ["sentitems", "FW: Order", [{ emailAddress: { address: "boss@acme.com" } }], [], 2]);
    assert.match(sent.body.content, /^<html><body><div>What do &lt;you&gt; think\?<br>\n<br>\nRegards, mary<br>\nAcme<\/div><br>\n<p>Where is it\?/);
    await s.run(t!.id, "forward", "boss What do you think?");
    await until("the wrong address", () => s.outs(t!.id)[3]?.state === "failed");

    // Who gets the replies: for both commands, until the next email
    const to = () => s.store.getConversation(t!.id, s.mary)!.connector!.to!;
    const first2 = { ...to() };
    const change = async (text: string) => (await s.run(t!.id, "recipients", text)) as { status: number; body: any };
    assert.match((await change("")).body.text, /\/reply goes to Jane <jane@x\.com>\n\/replyall goes to Jane <jane@x\.com>, Tom <tom@x\.com>, Cc: cc@x\.com[^]*\/recipients add/);
    assert.equal((await change("add new@x.com")).status, 200);
    assert.equal((await change("cc TOM@x.com")).status, 200);
    assert.deepEqual([to()[""], to().replyall], ["Jane <jane@x.com>, new@x.com, Tom <tom@x.com>", "Jane <jane@x.com>, new@x.com, cc@x.com, Tom <tom@x.com>"]);
    assert.equal((await change("remove jane@x.com")).status, 200);
    for (const [bad, why] of [["remove new@x.com", /would go to nobody/], ["remove who@x.com", /doesn't get the replies/], ["add support@acme.com", /is this mailbox/], ["add Tom", /isn't an email address/], ["hello", /Write it like this/]] as const) assert.match(JSON.stringify((await change(bad)).body), why);
    await s.run(t!.id, "reply", "To the new ones");
    await until("that one", () => s.outs(t!.id)[4]?.state === "sent");
    sent = g.mails.at(-1)!;
    const list = (x: object[]) => x.map((p: any) => p.emailAddress.address);
    assert.deepEqual([list(sent.toRecipients), list(sent.ccRecipients)], [["new@x.com"], ["tom@x.com"]]);
    assert.equal((await change("set only@x.com")).status, 200);
    assert.deepEqual([to()[""], to().replyall], ["only@x.com", "only@x.com"]);
    assert.equal((await change("reset")).status, 200);
    assert.deepEqual(to(), first2);
    assert.match(s.store.history(t!.id).messages.map((x) => x.body).join("\n"), /mary added new@x\.com to the replies\nmary added Tom <tom@x\.com> to the replies, as Cc\nmary took Jane/);
    const outs = s.outs(t!.id).length;

    // Files: a small one with the draft, a large one in pieces and without the token
    for (const [name, size] of [["small.txt", 10], ["large.bin", 900_000]] as const) {
      await fetch(`${s.base}/upload?conversation=${t!.id}&name=${name}`, { method: "POST", headers: { authorization: `Bearer ${s.marys}` }, body: Buffer.alloc(size) });
      await s.run(t!.id, "replyfile");
    }
    await until("the files", () => s.outs(t!.id).slice(outs).filter((o) => o.state === "sent").length === 2);
    assert.ok(g.mails.some((m) => m.folder === "sentitems" && m.files[0]?.name === "small.txt" && m.files[0].content.length === 10));

    // Someone answers from Outlook: shown as sent from there. Ours aren't shown twice
    const before = s.bodies(t!.id).length;
    g.add({ folder: "sentitems", from: person("support@acme.com", "Support"), toRecipients: [person("jane@x.com")], body: { content: "From my phone" } });
    await until("the one from Outlook", () => s.bodies(t!.id).length > before);
    await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(s.bodies(t!.id).slice(before), ["Support →: From my phone"]);

    // Not sent, for sure; and: nobody knows
    g.state.sendStatus = 400;
    await s.run(t!.id, "reply", "no");
    await until("the refusal", () => s.outs(t!.id).at(-1)!.state === "failed");
    assert.ok(!g.mails.some((m) => m.folder === "drafts")); // cleaned up
    g.state.sendStatus = 503;
    await s.run(t!.id, "reply", "maybe");
    await until("the doubt", () => /look in the mailbox's sent folder/.test(s.outs(t!.id).at(-1)!.error ?? ""));
    g.state.sendStatus = 202;

    const composed = await s.run(id, "compose", "new@x.com Offer | Ten percent");
    assert.deepEqual(s.outs(composed.body.open), [{ to: "new@x.com", state: "sent" }]);
    assert.equal((await s.run(id, "compose", "nobody Offer | x")).status, 422);

    // The trash: out of the inbox, and the thread is archived. A new email reopens it
    assert.equal((await s.run(t!.id, "trash")).status, 200);
    assert.deepEqual([first.folder, s.store.isArchived(t!.id)], ["deleteditems", true]);
    g.add({ from: person("jane@x.com", "Jane"), subject: "RE: Order", body: { content: "Thanks\r\n\r\nFrom: Support <support@acme.com>\r\nSent: today\r\nTo: Jane\r\nSubject: Order\r\n\r\nTomorrow" } });
    await until("it to reopen", () => !s.store.isArchived(t!.id));
    assert.equal(s.bodies(t!.id).at(-1), "Jane ⇄: Thanks");

    // /archive: in the mailbox too, unless somebody doesn't want that
    const ws = connect(s.base, s.marys);
    await ws.next("hello");
    const archive = () => ws.send({ type: "archive", conversationId: t!.id });
    const inInbox = () => g.mails.filter((m) => m.folder === "inbox" && m.conversationId === first.conversationId).length;
    const notes = () => s.store.history(t!.id).messages.filter((m) => /in the mailbox too/.test(m.body)).map((m) => m.body);
    assert.equal(inInbox(), 1);
    archive();
    await until("the note", () => notes().length);
    assert.deepEqual([notes(), inInbox(), s.store.isArchived(t!.id)], [["mary archived this in the mailbox too (1 email)"], 0, true]);
    await s.at(id, "POST", { settings: { archive: "no" } });
    g.add({ from: person("jane@x.com", "Jane"), subject: "RE: Order", body: { content: "One more" } });
    await until("it to reopen again", () => !s.store.isArchived(t!.id));
    archive();
    await until("it to be archived", () => s.store.isArchived(t!.id));
    await until("the connector to be done", () => !s.store.db.prepare("SELECT COUNT(*) FROM connector_events WHERE type = 'archived'").pluck().get());
    assert.deepEqual([inInbox(), notes().length], [1, 1]);
    ws.ws.close();

    // So many people with such long names that it can't all be kept: /reply still works, /replyall says why not
    const many = Array.from({ length: 200 }, (_, i) => person(`person-${i}@example-company.com`, "n".repeat(300)));
    g.add({ from: person("jane@x.com", "Jane".repeat(5000)), conversationId: "many", subject: "s".repeat(5000), toRecipients: many, body: { content: "x".repeat(30_000) }, hasAttachments: true, files: [{ id: "a", name: `${"f".repeat(20_000)}.pdf`, isInline: false, content: Buffer.from("pdf") }] });
    await until("the big one", () => s.threads(id).some((t) => t.name.startsWith("sss")));
    const big = s.threads(id).find((t) => t.name.startsWith("sss"))!.id;
    s.store.addMember(big, s.mary);
    await s.run(big, "reply", "ok");
    await s.run(big, "replyall", "ok");
    await until("both answers", () => s.outs(big).every((o) => o.state !== "sending"));
    await until("its files", () => /message\.txt[^]*f\.pdf/.test(s.bodies(big).join("\n")));
    assert.deepEqual(s.outs(big).map((o) => [o.state, o.error?.slice(0, 24)]), [["sent", undefined], ["failed", "There are more than 60 p"]]);

    // Off while two come in: both are there afterwards, once
    await c.stop();
    for (const x of ["one", "two"]) g.add({ from: person("jane@x.com", "Jane"), conversationId: x, subject: x, body: { content: x } });
    c = make();
    await c.start();
    await until("both", () => s.threads(id).length === 5).catch((e) => assert.fail(`${e.message} ${JSON.stringify(s.threads(id).map((t) => [t.name.slice(0, 9), t.archived]))} ${JSON.stringify(s.store.db.prepare("SELECT state, problem FROM connector_channels").all())} ${logs.slice(-5).join(" | ")}`));
    await new Promise((r) => setTimeout(r, 250));
    for (const x of ["one", "two"]) assert.deepEqual(s.bodies(s.threads(id).find((t) => t.name === x)!.id), [`Jane ⇄: ${x}`]);

    g.state.denied = true;
    await until("the missing permission", async () => /Access is denied|may not read/.test((await s.problem(id)) ?? ""));
    g.state.denied = false;
    await until("it to work again", async () => (await s.problem(id)) === null);
  } finally {
    await c.stop();
    g.close();
    await s.stop();
  }
});

test("email comes with /dev/x: giving it a channel starts it, with only the settings that its provider needs", async () => {
  const s = await chat();
  try {
    const list = async () => (await call(s.base, "GET", "/api/admin/connectors", undefined, s.admin)).body.connectors;
    assert.deepEqual((await list()).map((c: any) => [c.name, c.builtin, c.channels.length]), [["email", true, 0]]);
    assert.equal(s.store.getUserByName("email") ?? null, null); // the name is only taken once it's used
    assert.match((await call(s.base, "POST", "/api/admin/connectors", { name: "email" }, s.admin)).body.error, /comes with \/dev\/x.*\/connectors attach email/);

    const [support, sales] = [s.channel("support"), s.channel("sales")];
    const first = (await s.at(support, "PUT", { name: "email" })).body.channel;
    assert.equal(first.settings.find((x: any) => x.name === "mark-read").value, "opened"); // what a new channel starts with
    assert.deepEqual(first.settings.filter((x: any) => x.required && !x.off).map((x: any) => x.name), ["provider", "address"]); // known at once
    assert.match((await s.at(support, "POST", { settings: { provider: "hotmail" } })).body.error, /gmail, microsoft365, imap/);
    const gmail = (await s.at(support, "POST", { settings: { provider: "gmail", address: "support@acme.com" } })).body.channel;
    assert.deepEqual(gmail.settings.filter((x: any) => x.required && !x.off && !x.set).map((x: any) => x.name), ["password"]);
    await s.at(sales, "PUT", { name: "email" });
    const ms = (await s.at(sales, "POST", { settings: { provider: "microsoft365", address: "sales@acme.com", "tenant-id": "t" } })).body.channel;
    assert.deepEqual(ms.settings.filter((x: any) => x.required && !x.off && !x.set).map((x: any) => x.name), ["client-id", "client-secret"]);

    await until("it to run", async () => (await list())[0].online);
    // A server that can't be reached: it runs for real, and says what's wrong
    await s.at(support, "POST", { settings: { provider: "imap", "imap-host": "127.0.0.1:1", "smtp-host": "127.0.0.1:1", password: "secret-x" } });
    await until("the problem", async () => /Can't read mail at 127\.0\.0\.1:1/.test((await s.problem(support)) ?? ""));
    assert.ok(!JSON.stringify(await list()).includes("secret-x"));
    assert.match((await call(s.base, "POST", "/api/admin/connectors/email/token", undefined, s.admin)).body.error, /needs no token/);

    // It ends with its last channel, and its settings are gone
    await s.at(support, "DELETE");
    assert.equal((await list())[0].online, true);
    await s.at(sales, "DELETE");
    assert.equal((await list())[0].online, false);
    assert.equal(s.store.db.prepare("SELECT COUNT(*) FROM connector_settings").pluck().get(), 0);
    assert.equal((await s.at(sales, "PUT", { name: "email" })).status, 200);
    assert.equal((await call(s.base, "DELETE", "/api/admin/connectors/email", undefined, s.admin)).status, 200);
    assert.deepEqual((await list()).map((c: any) => [c.name, c.builtin, c.online]), [["email", true, false]]);
  } finally {
    await s.stop();
  }
});

// A real mail server. Start it with:
//   docker run --rm -p 127.0.0.1:3993:3993 -p 127.0.0.1:3465:3465 -e GREENMAIL_OPTS="-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=support:pw@acme.com,jane:pw@x.com -Dgreenmail.users.login=email" greenmail/standalone:2.1.5
// and run the tests with DEVX_TEST_MAIL=127.0.0.1
const mailHost = process.env.DEVX_TEST_MAIL;
test("IMAP and SMTP, with a real mail server", { skip: mailHost ? false : "needs a mail server: see above" }, async () => {
  const s = await chat();
  const tls = { rejectUnauthorized: false };
  const imap = `${mailHost}:3993`;
  const smtp = `${mailHost}:3465`;
  let { c, make } = await connector(s, { tls });
  const jane = nodemailer.createTransport({ host: mailHost!, port: 3465, secure: true, auth: { user: "jane@x.com", pass: "pw" }, tls });
  const box = new ImapFlow({ host: mailHost!, port: 3993, secure: true, auth: { user: "jane@x.com", pass: "pw" }, tls, logger: false });
  const own = new ImapFlow({ host: mailHost!, port: 3993, secure: true, auth: { user: "support@acme.com", pass: "pw" }, tls, logger: false });
  /** The last email Jane got. */
  const got = async (n: number) => {
    const lock = await box.getMailboxLock("INBOX");
    try {
      await until(`email ${n} at Jane's`, async () => (await box.noop(), box.mailbox && box.mailbox.exists >= n));
      const m = await box.fetchOne("*", { source: true });
      return parseMail((m as { source: Buffer }).source, "", false);
    } finally {
      lock.release();
    }
  };
  try {
    await box.connect();
    await own.connect();
    for (const f of ["Sent", "Trash"]) await own.mailboxCreate(f).catch(() => {});
    const start = box.mailbox ? box.mailbox.exists : ((await box.status("INBOX", { messages: true })) as { messages: number }).messages;
    await jane.sendMail({ from: "jane@x.com", to: "support@acme.com", subject: "Too old", text: "before" });

    const id = s.channel("support");
    await s.at(id, "PUT", { name: "mail" });
    await s.at(id, "POST", { settings: { provider: "imap", address: "support@acme.com", "imap-host": imap, "smtp-host": smtp, password: "wrong", "sender-name": "Acme Support" } });
    await until("the problem", async () => /doesn't accept the login/.test((await s.problem(id)) ?? ""), 20_000);
    await s.at(id, "POST", { settings: { password: "pw" } });
    await until("its state", () => s.store.db.prepare("SELECT state FROM connector_channels").pluck().get());

    const unread = async () => ((await own.status("INBOX", { unseen: true })) as { unseen: number }).unseen;
    // The last days, also when it's decided later
    await s.at(id, "POST", { settings: { "days-back": "2" } });
    await until("the old one", () => s.threads(id).some((x) => x.name === "Too old"));
    const old = s.threads(id)[0]!.id;
    s.store.addMember(old, s.mary);
    assert.equal(s.bodies(old)[0], "jane@x.com ⇄: before");
    const above = s.store.history(old).messages.find((m) => m.kind === "text")!.outside!.details!;
    assert.deepEqual([above.title, above.to, Math.abs(Date.now() - Date.parse(above.at!)) < 600_000], ["Too old", "support@acme.com", true]);
    assert.equal(await unread(), 1);
    assert.equal((await s.run(old, "markread")).status, 200);
    assert.equal(await unread(), 0);
    assert.equal((await s.run(old, "markunread")).status, 200);
    assert.equal(await unread(), 1);
    await s.at(id, "POST", { settings: { "mark-read": "always" } });

    const first = await jane.sendMail({ from: "Jane <jane@x.com>", to: "support@acme.com, tom@x.com", subject: "Order 5", text: "Where is it?", attachments: [{ filename: "bill.txt", content: "5 $" }] });
    await until("the thread", () => s.threads(id).some((x) => x.name === "Order 5" && s.bodies(x.id).length === 2));
    const t = s.threads(id).find((x) => x.name === "Order 5")!;
    await until("it to be read", async () => (await unread()) === 1);
    assert.equal(t.name, "Order 5");
    assert.deepEqual(s.bodies(t.id), ["Jane ⇄: Where is it?", "Jane ⇄: 📎 bill.txt (3 B)"]);
    s.store.addMember(t.id, s.mary);

    await s.run(t.id, "reply", "Tomorrow");
    await until("it to be sent", () => s.outs(t.id)[0]?.state !== "sending");
    assert.deepEqual(s.outs(t.id), [{ to: "Jane <jane@x.com>", state: "sent" }]);
    const reply = await got(start + 1);
    assert.deepEqual([reply.subject, reply.text, reply.from, reply.to.map((p) => p.address), reply.thread], ["Re: Order 5", "Tomorrow", { name: "Acme Support", address: "support@acme.com" }, ["jane@x.com"], first.messageId.slice(1, -1)]);

    // Jane's program only says what it answers, not the whole conversation: it still ends up in the same thread. Twice a file
    await jane.sendMail({ from: "Jane <jane@x.com>", to: "support@acme.com", subject: "Re: Order 5", text: "Thanks!\n\nOn Monday Acme wrote:\n> Tomorrow", inReplyTo: `<${reply.ref}>` });
    await until("her answer", () => s.bodies(t.id).at(-1) === "Jane ⇄: Thanks!");
    assert.equal(s.threads(id).length, 2);
    await new Promise((r) => setTimeout(r, 400)); // our copy in "Sent" was read by now
    assert.equal(s.bodies(t.id).length, 4);

    await fetch(`${s.base}/upload?conversation=${t.id}&name=offer.txt`, { method: "POST", headers: { authorization: `Bearer ${s.marys}` }, body: "10%" });
    await s.run(t.id, "replyfile", "See the file");
    await until("the file", () => s.outs(t.id)[1]?.state === "sent");
    const withFile = await got(start + 2);
    assert.deepEqual([withFile.files[0]?.name, String(await withFile.files[0]?.content()), withFile.answers.length], ["offer.txt", "10%", 2]);

    // Forwarded, here to Jane too: what came in, although it was answered since, with its picture where it was
    await jane.sendMail({ from: "Jane <jane@x.com>", to: "support@acme.com", subject: "Photo", text: "Look", html: '<html><body><b>Look</b><img src="cid:pic"></body></html>', attachments: [{ filename: "pic.png", content: Buffer.alloc(20_000, 1), cid: "pic" }, { filename: "bill.txt", content: "5 $" }] });
    await until("the photo", () => s.threads(id).some((x) => x.name === "Photo" && s.bodies(x.id).length === 3));
    const photo = s.threads(id).find((x) => x.name === "Photo")!.id;
    s.store.addMember(photo, s.mary);
    await s.run(photo, "reply", "Nice");
    await until("the answer", () => s.outs(photo)[0]?.state === "sent");
    await s.run(photo, "forward", "jane@x.com See <below>");
    await until("it to be forwarded", () => s.outs(photo)[1] && s.outs(photo)[1]!.state !== "sending");
    assert.deepEqual(s.outs(photo)[1], { to: "jane@x.com", state: "sent" });
    const passed = await got(start + 4);
    assert.equal(passed.subject, "Fwd: Photo");
    assert.match(passed.text, /^See <below>[^]*Forwarded message[^]*From: Jane <jane@x\.com>[^]*Subject: Photo[^]*Look/);
    assert.deepEqual([passed.files.map((f) => f.name).sort(), (await passed.files.find((f) => f.name === "bill.txt")!.content()).toString()], [["bill.txt", "pic.png"], "5 $"]);
    const raw = String(((await (async () => { const lock = await box.getMailboxLock("INBOX"); try { return await box.fetchOne("*", { source: true }); } finally { lock.release(); } })()) as { source: Buffer }).source);
    assert.match(raw, /src=3D"cid:pic"|src="cid:pic"/);
    assert.match(raw, /Content-I[dD]: <pic>/);
    assert.equal((await s.run(photo, "trash")).status, 200);

    const composed = await s.run(id, "compose", "jane@x.com Hello | New one");
    assert.equal(s.store.history(composed.body.open).messages[0]!.body, "New one");
    assert.equal((await got(start + 5)).subject, "Hello");

    // Done in the mailbox itself: read there is read here, for everyone; archived there and back again
    await s.at(id, "POST", { settings: { "mark-read": "opened" } });
    const seen = () => s.store.db.prepare("SELECT user_id FROM connector_seen WHERE conversation_id = ?").pluck().all(old) as number[];
    const inFolder = async (f: string, what: (lock: unknown) => Promise<unknown>) => {
      const lock = await own.getMailboxLock(f);
      try {
        await what(lock);
      } finally {
        lock.release();
      }
    };
    await own.mailboxCreate("Archive").catch(() => {});
    assert.equal(seen().includes(s.mary), false);
    await inFolder("INBOX", () => own.messageFlagsAdd({ subject: "Too old" }, ["\\Seen"]));
    await until("read here", () => seen().includes(s.mary), 10_000);
    await inFolder("INBOX", () => own.messageMove({ subject: "Too old" }, "Archive"));
    await until("archived here", () => s.store.isArchived(old), 10_000);
    await inFolder("Archive", () => own.messageMove("1:*", "INBOX"));
    await until("back here", () => !s.store.isArchived(old), 10_000);
    await s.at(id, "POST", { settings: { "mark-read": "always" } });

    // Off while one comes in and one is sent
    await c.stop();
    await jane.sendMail({ from: "Jane <jane@x.com>", to: "support@acme.com", subject: "While you were away", text: "hi" });
    await s.run(t.id, "reply", "later");
    c = make();
    await c.start();
    await until("both", () => s.threads(id).some((x) => x.name === "While you were away") && s.outs(t.id)[2]?.state === "sent");
    assert.equal((await got(start + 6)).text, "later");

    assert.equal((await s.run(t.id, "trash")).status, 200);
    const count = async (f: string) => ((await own.status(f, { messages: true })) as { messages: number }).messages;
    assert.deepEqual([await count("Trash"), await count("Sent")], [3, 6]);
    assert.equal(s.store.isArchived(t.id), true);
  } finally {
    await c.stop();
    jane.close();
    await box.logout().catch(() => {});
    await own.logout().catch(() => {});
    await s.stop();
  }
});
