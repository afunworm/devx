// A plugin that's installed from GitHub: put this folder's files in a repository of their own, then in the chat:
//   /plugins install https://github.com/you/your-repository
// It adds /releases owner/project. Everything about plugins: PLUGINS.md, at /docs/plugins on the chat server.
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const THINGS = [{ name: "releases", about: "the latest release of a GitHub project", default: "of", actions: [{ name: "of", example: "nodejs/node", hint: "its latest release" }] }];

async function run({ text }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(text)) return { error: "Expected owner/project, like nodejs/node" };
  const { GITHUB_TOKEN } = process.env;
  const res = await fetch(`https://api.github.com/repos/${text}/releases/latest`, {
    headers: { "user-agent": "devx-plugin", ...(GITHUB_TOKEN ? { authorization: `Bearer ${GITHUB_TOKEN}` } : {}) },
  });
  if (res.status === 404) return { error: `${text} has no releases, or doesn't exist` };
  if (!res.ok) return { error: `GitHub answered HTTP ${res.status}. Try again later.` };
  const r = await res.json();
  return { text: `${text}: ${r.name || r.tag_name}, ${r.published_at.slice(0, 10)}`, links: [{ label: "Release", url: r.html_url }] };
}

const signed = (raw, header = "") => {
  const mine = Buffer.from("v1=" + createHmac("sha256", process.env.DEVX_PLUGIN_SECRET).update(raw).digest("hex"));
  const theirs = Buffer.from(header);
  return mine.length === theirs.length && timingSafeEqual(mine, theirs);
};

createServer(async (req, res) => {
  const answer = (status, body) => res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ v: 1, ...body }));
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    if (!signed(raw, req.headers["devx-signature"])) return answer(401, {});
    const request = JSON.parse(raw.toString("utf8"));
    if (Math.abs(Date.now() / 1000 - request.time) > 300) return answer(401, {});
    if (request.type === "describe") return answer(200, { things: THINGS });
    if (request.type === "run") return answer(200, await run(request));
    answer(400, {});
  } catch (err) {
    console.error(err);
    answer(500, {});
  }
}).listen(Number(process.env.PORT ?? 8080));
