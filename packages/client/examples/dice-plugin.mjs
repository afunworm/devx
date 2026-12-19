// An example plugin for /dev/x: adds /dice. Plain Node.js (22 or newer), no packages. The contract is in PLUGINS.md.
//   DEVX_PLUGIN_SECRET=dxp_… node dice-plugin.mjs
// It listens on port 8080 (PORT changes that), and prints who the chat says is asking.
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import http from "node:http";

const secret = process.env.DEVX_PLUGIN_SECRET;
if (!secret) {
  console.error("Set DEVX_PLUGIN_SECRET to the secret you got when the plugin was added.");
  process.exit(1);
}

const THINGS = [
  {
    name: "dice",
    about: "kinds of dice",
    list: true,
    default: "roll", // "/dice 2d6" is "/dice roll 2d6"
    actions: [{ name: "roll", example: "2d6", optional: true, hint: "roll some dice" }],
  },
];

/** What the command answers: { text, links } or { error }. */
function run({ thing, action, text }) {
  if (thing === "dice" && action === null)
    return { text: "d6, d20, or any other number of sides.\nTwo six-sided ones: /dice roll 2d6", links: [{ label: "About dice", url: "https://en.wikipedia.org/wiki/Dice" }] };
  if (thing === "dice" && action === "roll") {
    const m = /^(\d{0,2})d(\d{1,3})$/i.exec(text || "1d6");
    const count = Number(m?.[1] || 1);
    const sides = Number(m?.[2]);
    if (!m || count < 1 || count > 20 || sides < 2) return { error: `I don't know the die “${text}”. Try 2d6: up to 20 dice, 2 to 999 sides.` };
    const rolls = Array.from({ length: count }, () => randomInt(1, sides + 1));
    return { text: count === 1 ? `${rolls[0]}` : `${rolls.join(" + ")} = ${rolls.reduce((a, b) => a + b)}` };
  }
  return { error: "I can't do that. Try /dice roll 2d6" };
}

/** Is it from the chat server? Checked on the raw bytes, before parsing. */
function signed(raw, header) {
  const want = Buffer.from("v1=" + createHmac("sha256", secret).update(raw).digest("hex"));
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Request ids of the last 10 minutes. */
const seen = new Map();
function fresh({ id, time }) {
  const now = Date.now();
  for (const [old, at] of seen) if (now - at > 10 * 60_000) seen.delete(old);
  if (typeof id !== "string" || typeof time !== "number" || Math.abs(now / 1000 - time) > 5 * 60 || seen.has(id)) return false;
  seen.set(id, now);
  return true;
}

/** Who the chat says is asking. To recognize someone, compare issuer and subject, both exactly. Never the username. */
function who(user) {
  if (!user) return "the chat server itself";
  return `${user.username}, ssoVerified: ${user.ssoVerified}, ${user.sso ? `issuer: ${JSON.stringify(user.sso.issuer)}, subject: ${JSON.stringify(user.sso.subject)}` : "sso: null"}`;
}

const server = http.createServer(async (req, res) => {
  const answer = (status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ v: 1, ...body }));
  };
  try {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 64 * 1024) return req.destroy();
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks);
    if (req.method !== "POST" || !signed(raw, req.headers["devx-signature"])) {
      console.log("refused: no valid signature");
      return answer(401, {});
    }
    const request = JSON.parse(raw.toString("utf8"));
    if (!fresh(request)) {
      console.log("refused: too old, or sent twice");
      return answer(401, {});
    }
    console.log(`${request.type} from ${who(request.user)}`);
    if (request.type === "describe") return answer(200, { things: THINGS }); // the same for everyone
    if (request.type === "run") return answer(200, run(request));
    answer(400, {});
  } catch (err) {
    console.error(err);
    if (!res.headersSent) answer(500, {});
  }
});
server.listen(Number(process.env.PORT ?? 8080), () => console.log(`dice plugin listening on port ${server.address().port}`));
