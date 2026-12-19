// An example connector: a contact form. Each channel it's given gets a web page of its own, on its own port. Who writes there
// becomes a thread in that channel, and /reply answers them on that page. It needs nothing but /dev/x.
//
//   /connectors create form            shows the token
//   DEVX_URL=http://devx.internal DEVX_TOKEN=con_… node form-connector.mjs
//   /connectors attach form #support   and then: /connectors set #support port 8091
//   /connectors attach form #sales     and then: /connectors set #sales port=8092 title=Sales
import { randomUUID } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { Connector } from "devx/connector";

const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The "other side": in a real connector this is a mailbox or another chat. Here it's a web page that forgets all when it stops. */
export function openForm({ port, title, onMessage }) {
  const visitors = new Map(); // id → { name, lines }
  const server = http.createServer(async (req, res) => {
    const id = new URL(req.url, "http://form").searchParams.get("id") ?? "";
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) if ((body += chunk).length > 10_000) return res.writeHead(413).end();
      const form = new URLSearchParams(body);
      const visitor = visitors.has(id) ? id : randomUUID();
      if (!visitors.has(visitor)) visitors.set(visitor, { name: form.get("name")?.trim() || "Visitor", lines: [] });
      const text = form.get("text")?.trim();
      if (text) {
        visitors.get(visitor).lines.push(`You: ${text}`);
        await onMessage({ visitor, name: visitors.get(visitor).name, text });
      }
      return res.writeHead(303, { location: `/?id=${visitor}` }).end();
    }
    const v = visitors.get(id);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>${escape(title)}</title>
<h1>${escape(title)}</h1>${(v?.lines ?? []).map((l) => `<p>${escape(l)}</p>`).join("")}
<form method="post">${v ? "" : '<p><input name="name" placeholder="Your name">'}<p><textarea name="text" required></textarea><p><button>Send</button> ${v ? '<a href="">Any answer yet?</a>' : ""}</form>`);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () =>
      resolve({
        port: server.address().port,
        answer(visitor, text) {
          const v = visitors.get(visitor);
          if (!v) throw new Error("This visitor is gone: the form was restarted since");
          v.lines.push(`Answer: ${text}`);
        },
        close: () => new Promise((done) => (server.close(done), server.closeAllConnections())),
      }),
    );
  });
}

export function formConnector(options = {}) {
  const forms = new Map(); // channel id → its form
  return new Connector({
    about: "a contact form on a web page",
    settings: [
      { name: "port", about: "where the page is", required: true, example: "8091" },
      { name: "title", about: "the page's title", example: "Support" },
    ],
    commands: {
      reply: {
        where: "thread",
        sends: true,
        example: "Thanks, we'll look into it",
        hint: "answer them",
        run: ({ channel, thread, text }) => forms.get(channel.id).answer(thread.ref, text),
      },
      pin: { where: "thread", hint: "keep it at the top", retry: true, run: ({ thread }) => ({ thread: { ref: thread.ref, pinned: true } }) },
      unpin: { where: "thread", hint: "no longer at the top", retry: true, run: ({ thread }) => ({ thread: { ref: thread.ref, pinned: false } }) },
      assign: {
        where: "thread",
        example: "@mary",
        hint: "who takes care of it",
        retry: true,
        run: ({ thread, text, user }) => ({ thread: { ref: thread.ref, assignee: text }, note: `${user.username} assigned this to ${text.replace(/^@/, "")}` }),
      },
      address: { where: "channel", hint: "where the form is", run: ({ channel }) => `http://localhost:${forms.get(channel.id).port}` },
    },
    async open(channel) {
      const port = Number(channel.settings.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`port must be a number, not ${channel.settings.port}`);
      const form = await openForm({
        port,
        title: channel.settings.title ?? channel.name,
        onMessage: ({ visitor, name, text }) => channel.message({ ref: randomUUID(), from: { name }, text, thread: { ref: visitor, title: `${name}: ${text.split("\n")[0]}`, to: name } }),
      });
      forms.set(channel.id, form);
      return () => (forms.delete(channel.id), form.close());
    },
    ...options,
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const connector = formConnector();
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => connector.stop().then(() => process.exit()));
  connector.start().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
