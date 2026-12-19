# Write a plugin for /dev/x

This page is for whoever writes the plugin, a person or an AI. It has everything needed to add slash commands like `/dice roll 2d6` to this chat server, in any language.

## Two ways to run one

- **By address:** you run the web service yourself, anywhere the chat server can reach. For anything that needs your own data, network or storage.
- **From GitHub:** the chat server runs it, isolated, from a repository with a small manifest. For small things that only need a few public web addresses. See "Install it from GitHub".

The requests, answers and limits are the same, so a plugin can move from one to the other.

## How it works

- A plugin is a small web service of yours. The chat server calls it over HTTP. People's chat programs never talk to it.
- It has one address, for example `http://dice:8080/devx`, and answers two kinds of `POST` request there: `describe` (which commands does this person have?) and `run` (someone used one).
- The commands are yours. Add or change one in your plugin and the chat picks it up: nothing to release or restart there.
- The chat server must be able to open the address. It can't use Pangolin's `.internal` names. On the same Docker host, use the container's name on a network both are in, like `http://dice:8080`. Otherwise use an `https` address.
- A plugin only gets the command that was typed and who typed it. It never gets messages, member lists or which conversation it was typed in.

## What you need

- A web service in any language, and a place to run it. The examples here are in Node.js 22 or newer, without packages.
- Its secret, like `dxp_5f0c…`. A chat admin gets it with `/plugins connect <name> <address>`, shown once. Read it from the environment variable `DEVX_PLUGIN_SECRET`.
- If the chat server can't open the address, or you don't have the secret: stop and ask the person who sent you this page.

## Version

Every request and every answer has `"v": 1`. Within a version, fields are only ever added. Ignore fields you don't know; the chat server does the same with yours.

Added later: `default` and `private`, in chat server 1.16.0. An older one ignores them, so there a `private` answer can be posted. `/health` on the chat server shows its version.

## Requests

Both are a `POST` with `Content-Type: application/json; charset=utf-8`. These fields are always there:

- `v`: 1
- `type`: `describe` or `run`. Answer any other type with HTTP 400.
- `id`: different for every request
- `time`: when it was sent, in seconds since 1970 (UTC)
- `user`: who is asking, see "Who is asking"

Check the signature before anything else, see "Check the signature".

### describe

```
{"v": 1, "type": "describe", "id": "0b9e2c1d-…", "time": 1797638400,
 "user": {"username": "mary", "ssoVerified": true,
          "sso": {"issuer": "https://id.example.com", "subject": "8d3e"}}}
```

Answer with the commands this person has:

```
{"v": 1, "things": [
  {"name": "dice", "about": "kinds of dice", "list": true, "default": "roll",
   "actions": [
     {"name": "roll", "example": "2d6", "optional": true, "hint": "roll some dice"}
   ]}
]}
```

Commands follow the chat's own rule: `/things` lists them, `/things action name` does something with one.

- `name` (thing): the word after the slash. `a-z` and `0-9`, 2 to 24 characters, a letter first.
- `about`: what `/dice` alone does or is about, in a few words.
- `list`: true if `/dice` alone does something: you get a `run` with `"action": null`. Without it, the chat shows how to use the command.
- `actions`: what can be done. `name` follows the same rule as for things, and can't be `list`, `help` or `yes`.
- `hint`: what the action does, in a few words.
- `example`: an example of the text after the action. Leave it out if the action takes no text.
- `optional`: true if the action also works without that text.
- `default` (thing): optional, the name of one of its actions that has an `example`. It's used when the first word isn't an action: `/dice 2d6` becomes `/dice roll 2d6`, and you get `"action": "roll", "text": "2d6"`. A mistyped action ends up there too, so choose one that only looks something up. Actions, `list` and `help` go first: to search for the word “info”, people type the action, `/things find info`.

People can leave out an `s` at the end of a command: `/device 1995` is `/devices 1995`, and you get `"thing": "devices"`. Nothing to do for you. A command named exactly `device` goes first.

**`"user": null`** means the chat server itself is asking. Answer with every command you have, for anyone. This decides which command names are yours:

- The chat's own commands always win, and a name another plugin has can't be yours too. An admin is told; your other commands work.
- You keep your names while your plugin is down or gives an invalid answer. Only a valid answer without a name gives it up.
- One mistake (a bad name, a missing field, the same name twice) makes the whole answer invalid.

### run

```
{"v": 1, "type": "run", "id": "5f0c6a52-…", "time": 1797638400,
 "user": {"username": "mary", "ssoVerified": true,
          "sso": {"issuer": "https://id.example.com", "subject": "8d3e"}},
 "thing": "dice", "action": "roll", "text": "2d6"}
```

- `action`: null for `/dice` alone.
- `text`: everything after the action, as typed, without the spaces around it. `""` if there is nothing. Up to 4000 characters.

Check again that this person may do this: what you answered to `describe` only decides what is suggested.

Answer with HTTP 200 and one of these:

```
{"v": 1, "text": "4 + 3 = 7", "links": [{"label": "Rules", "url": "https://example.com/dice"}]}
{"v": 1, "error": "I don't know the die “d7x”. Try 2d6."}
```

- `text`: required, plain text, no Markdown. It's read in a terminal and on a phone, so keep lines short and don't draw wide tables. An answer of more than a few lines opens on its own screen; after closing it, it's a note in the chat.
- `links`: optional. `http` and `https` always work, others only if an admin allowed them for your plugin (see [Links](#links)). The rest are left out.
- `private`: optional. With `"private": true` the person can't post the answer to a conversation with `/post`, and is told why. Set it when the text or the links have something that others shouldn't see, like a customer's details. The chat server then doesn't keep the answer at all. It doesn't stop someone from copying text by hand.
- `error`: something this person should read, like a name that doesn't exist or something they may not do.

Any other status means your plugin is broken. The person then gets a general message, never what you sent. Use 401 for a bad signature, so that an admin is told to check the secret.

### Links

An admin can let your plugin send links that open a program on people's devices, like `rustdesk://123456789`: with `/plugins allow-links portal rustdesk`. Until then such links are left out, without an error. Admins who use the command are told; others aren't. So put what people need in `text` too.

- People always see the full address, next to your label.
- The server may escape characters in it: spaces, quotes, brackets and everything that isn't ASCII become `%20` and the like. At most 2000 characters, and no password in front of an `@`.
- `javascript:`, `data:`, `file:`, `vbscript:`, `blob:`, `view-source:`, `smb:`, `search-ms:`, `ms-msdt:`, browsers' own ones and similar can't be allowed by anyone: they run code, or open files and pages on people's own devices.
- The address often holds something that others shouldn't have, like a password. Then set `"private": true`.

The device needs the program, and the terminal has to open the link:

| Where | Links other than http and https |
|---|---|
| Web app | open. On a phone, if an app there handles them |
| Windows Terminal | open with Ctrl+click. Version 1.24 and newer ask first, unless the scheme is in its setting `safeUriSchemes` |
| Terminal in VS Code | only those in its setting `terminal.integrated.allowedLinkSchemes` |
| Konsole | off at first. Turn on links in the profile, and add the scheme to the list there |
| tmux | 3.4 or newer, with `set -ga terminal-features "*:hyperlinks"`; then it's up to the terminal around it |
| GNU screen, PuTTY, the old Windows console window, macOS Terminal | **can't open them.** Copy the address |

Others that support terminal hyperlinks (OSC 8), like GNOME Terminal, kitty, WezTerm, iTerm2 and Alacritty, pass the address on to the system. Over SSH it's the terminal in front of you that counts.

### Limits

- An answer to `describe` can have `"guide"` next to `things`: Markdown, up to 12000 characters, for admins, about setting up your app (/dev/x 1.5 or newer; older servers ignore it). `/plugins setup dice` shows it. Put no secrets in it.
- `describe` must answer within 3 seconds, `run` within 10. For longer work, answer that it started, with a link.
- A run is never sent twice. After a timeout the person is told that it may still have been done.
- An answer over 64 KB is refused. Text is cut after 4000 characters or 100 lines, and the person sees that it was.
- At most 10 links, with an address of up to 2000 characters and a label of up to 80.
- At most 20 things with 20 actions each. `about` and `hint` are cut after 80 characters, `example` after 40.
- 30 runs a minute per person, and 20 at once per plugin.
- Redirects aren't followed.
- Terminal escape sequences, control characters and characters that change the text direction are removed.

## Who is asking

`user` comes from the chat server's own sign-in, never from what the person's program claims. What they may do is your decision.

- `sso`: the person's account at the identity provider, or null if the chat doesn't know it.
- `ssoVerified`: true only if this session began with an SSO sign-in, or with an SSH key that was added in such a session. False for passwords, and for sessions and keys from before this was recorded.
- `username`: their name in the chat, only for showing.

Rules:

- **Decide who someone is by `issuer` and `subject` together, never by `username`.** A chat admin can create an account with any name.
- **Compare `issuer` exactly, character by character.** `https://id.example.com` and `https://id.example.com/` are different. Don't trim, lowercase or match a part of it.
- **For anything private, require `ssoVerified: true`.** A chat admin can reset someone's account and sign in to it with a password. The request then still has that person's `sso`, but with `ssoVerified: false`.
- If `sso` is null or `ssoVerified` is false, answer with an `error` like “Sign in to the chat with SSO to use this.” They can do that in the chat, with `/servers login`.
- `ssoVerified` says how the session began, not when. Chat sessions don't expire, so look up in your own data whether the person is still allowed.

## Check the signature

Every request has this header:

```
Devx-Signature: v1=<HMAC-SHA256 of the body, in lowercase hex>
```

The key is your plugin's secret, the whole text including `dxp_`. Then:

1. Take the body as raw bytes, before parsing it. JSON that was parsed and written again has other bytes.
2. Compute the HMAC-SHA256 and compare it in constant time. If it's wrong or missing: HTTP 401, and nothing else.
3. Now parse the JSON. If `time` is more than 5 minutes from your clock: HTTP 401.
4. If you've seen this `id` in the last 10 minutes: HTTP 401.

Test your code with this example (231 bytes, no line break at the end). Skip steps 3 and 4 for it:

```
secret     dxp_00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff
body       {"v":1,"type":"run","id":"5f0c6a52-6c1e-4c39-9d0b-0a4f7c1f2b11","time":1797638400,"user":{"username":"mary","ssoVerified":true,"sso":{"issuer":"https://id.example.com","subject":"8d3e"}},"thing":"dice","action":"roll","text":"2d6"}
signature  v1=e8b7915b9395a06fd869bb688cb6f24ee4a23fd8e50cb316951830b5a43d6324
```

In Node.js:

```
import { createHmac, timingSafeEqual } from "node:crypto";

function signed(rawBody, header, secret) {
  const want = Buffer.from("v1=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}
```

In Python:

```
import hashlib, hmac

def signed(raw_body: bytes, header: str, secret: str) -> bool:
    want = "v1=" + hmac.new(secret.encode(), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(want.encode(), (header or "").encode())
```

The signature proves that a request is from the chat server. It doesn't hide anything, and your answers aren't signed: use `https` unless the network between the two is private.

Never put the secret in code, logs or a repository.

## A complete plugin

`plugin.mjs` is everything: the signature, repeated requests, `describe` and `run`. Change `THINGS` and `run`.

```
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import http from "node:http";

const secret = process.env.DEVX_PLUGIN_SECRET;
if (!secret) throw new Error("Set DEVX_PLUGIN_SECRET");

const THINGS = [
  { name: "dice", about: "kinds of dice", list: true, default: "roll", actions: [
    { name: "roll", example: "2d6", hint: "roll some dice" },
  ] },
];

function run({ user, thing, action, text }) {
  if (thing === "dice" && action === null) return { text: "Any number of sides. Try /dice roll 2d6" };
  if (thing === "dice" && action === "roll") {
    const [, count, sides] = /^([1-9])d([1-9]\d?)$/.exec(text) ?? [];
    if (!count) return { error: `I don't know the die “${text}”. Try 2d6.` };
    const rolls = Array.from({ length: Number(count) }, () => randomInt(Number(sides)) + 1);
    return { text: `${rolls.join(" + ")} = ${rolls.reduce((a, b) => a + b)}` };
  }
  // For something private, first: if (!user.ssoVerified) return { error: "Sign in to the chat with SSO to use this." };
  // Then look the person up by user.sso.issuer and user.sso.subject.
  return { error: "I can't do that. Try /dice roll 2d6" };
}

function signed(raw, header) {
  const want = Buffer.from("v1=" + createHmac("sha256", secret).update(raw).digest("hex"));
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

const seen = new Map(); // request id → when
function fresh({ id, time }) {
  const now = Date.now();
  for (const [old, at] of seen) if (now - at > 10 * 60_000) seen.delete(old);
  if (Math.abs(now / 1000 - time) > 5 * 60 || seen.has(id)) return false;
  seen.set(id, now);
  return true;
}

http.createServer(async (req, res) => {
  const answer = (status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ v: 1, ...body }));
  };
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    if (!signed(raw, req.headers["devx-signature"])) return answer(401, {});
    const request = JSON.parse(raw.toString("utf8"));
    if (!fresh(request)) return answer(401, {});
    if (request.type === "describe") return answer(200, { things: THINGS });
    if (request.type === "run") return answer(200, await run(request));
    answer(400, {});
  } catch (err) {
    console.error(err);
    if (!res.headersSent) answer(500, {});
  }
}).listen(Number(process.env.PORT ?? 8080), () => console.log("plugin ready"));
```

## What people see

Only the person who asked sees the answer. It isn't stored, searchable or sent to bots.

They can then post it to the conversation with `/post`. The message has their name, the command, and your plugin's name.

- An answer with `"private": true` can't be posted.
- It posts the last answer shown to them in that conversation, in that session. An answer they got on another device is never posted. If their last command there gave an error, there's nothing to post.
- The chat server posts its own copy, once, for up to an hour. Nobody can change it, before or after.
- The message has at most 4000 characters. The command is cut to 200. Links are kept whole, in order, until they take up 1500; the rest are left out. Then your text is cut to what's left. The message says when something was left out.
- An `@name` in your text mentions nobody: it notifies no one and doesn't make a bot read the message. An invisible character after the `@` may be added for this.
- From then on it's a message like any other: stored, searchable, and read by bots that read everything there.

## For who runs the chat server

Plugin secrets aren't stored. They're computed from `ENCRYPTION_KEY`, which is only in the server's environment, and from a random value per plugin in the database. (Those that came from a devchat server stay as they were, encrypted with that key.) So a copy of the database gives no secrets away.

- Keep a copy of `ENCRYPTION_KEY` somewhere safe, but not with the backups.
- **If it's lost, every plugin needs a new secret.**

Plugins are managed in the chat, by admins:

- `/plugins`: every plugin, whether it answers right now, its commands, and names it can't have
- `/plugins connect dice http://dice:8080/`: adds one and shows its secret, once. The chat then asks it every few seconds, for up to 10 minutes, and says when it answers
- `/plugins refresh dice`: asks it for its commands again and says what's new, or why it failed
- `/plugins rename dice games`: another name for the plugin. Its commands and secret stay
- `/plugins address dice http://…`: it moved
- `/plugins off dice`, `/plugins on dice`: its commands stop, or come back. It keeps their names
- `/plugins renew-secret dice`: a new secret. The old one stops working right away, and the chat says when the plugin answers with the new one
- `/plugins delete dice`: removes it, and its names are free again

- `/plugins allow-links portal rustdesk`: what else than `http` and `https` the plugin may link to, one or more. It's added to what's allowed already. `none` takes all of it back, also in messages that were posted: they keep the address as plain text, for people who open the chat after that. With only the plugin's name it shows what's allowed. Allow only programs you know: the link is the plugin's, with everything in it
- `/plugins access /dice @mary @tom`: only they can use `/dice`. `admins` is every admin, `everyone` takes the limit away, and a plugin's name instead of the command means all its commands. The chat server enforces it, before your plugin is asked. What a person may see is still for your plugin to decide

## Install it from GitHub

The repository has your program and a `devx-plugin.json`, both reached from its top folder:

```
{
  "v": 1,
  "name": "weather",
  "about": "the weather anywhere",
  "main": "plugin.mjs",
  "hosts": ["api.example.com"],
  "settings": [{"name": "API_KEY", "about": "from example.com", "required": true}],
  "identity": false
}
```

- `name`: 2 to 24 characters, `a-z`, `0-9` and `-`, a letter first.
- `main`: the file to run, `.js`, `.mjs` or `.ts`. It may import other files of the repository.
- `hosts`: the public names it needs, exactly, at most 10. No `*`, ports or IP addresses.
- `settings`: values that an admin types in the chat, at most 10. Your program gets them as environment variables. `required` is true unless you say false: until it's set, the plugin doesn't run. Every setting is a secret, typed hidden and never shown again, unless it has `"secret": false`. Then its value is shown, and it can have `"choices": ["c", "f"]`: up to 20 words of letters, digits, `.`, `_` and `-`, to pick from (`yes` and `no`: a box to tick). Both need /dev/x 1.5; older servers treat everything as a secret.
- `guide` (optional, /dev/x 1.5): a Markdown file in the repository, like `"SETUP.md"`, that says how to set it up: where to get the key, what to click. Up to 12000 characters. `/plugins setup weather` shows it, and the admin goes from there to the settings. The panel is the chat's own: you only describe the settings.
- `identity`: true if you need `sso` and `ssoVerified`. Without it you only get `username`, `sso` is null and `ssoVerified` false. The admin is warned about it, so ask only if you need it.

An admin installs it with `/plugins install https://github.com/someone/weather` (add `/tree/branch` for a branch, or `private` after it for a private repository), sees what it asks for, and confirms.

### How it runs

- In [Deno](https://deno.com), which runs the Node.js program on this page unchanged: listen on `PORT`, and check signatures with `DEVX_PLUGIN_SECRET`. Both are set for you.
- **There is no storage.** It can't read or write files, apart from its own code. What it keeps in memory is gone when it stops, and it's stopped when nobody uses it for a while. If you need to keep something, run it by address.
- **Use `fetch` for the web**, to `https` addresses of your `hosts`. `node:https`, sockets and other ports don't get out. A redirect to a host that isn't in `hosts` fails. Private and internal addresses are refused, whatever name leads to them.
- **No packages are downloaded.** Put what you need in the repository, for example bundled into one file.
- It can't start programs. Environment variables other than yours aren't there.
- Each plugin has a memory limit, 128 MB unless the server's admin changed it. Over it, it's stopped, and started again for the next command.
- At most 200 files and 5 MB, no links or submodules, and no `export-ignore` or `export-subst` in `.gitattributes`.

### Updates

It stays at the exact commit that was approved. `/plugins update weather` gets the newest commit of the branch, shows what changed, and warns if it asks for more than before. Nothing changes until an admin confirms.

- `/plugins rollback weather`: back to the version before, also when GitHub is down
- `/plugins configure weather`: all its settings in a panel. `/plugins set weather API_KEY` asks for one, hidden. `/plugins unset weather API_KEY` forgets it. Nobody can read a secret back in the chat
- `/plugins setup weather`: your guide, if there is one
- `/plugins github-token weather`: a new token for a private repository

Installed plugins don't need GitHub: their code is kept in the chat server's database.

## Try it

First without the chat. Start the plugin with a secret you make up:

```
DEVX_PLUGIN_SECRET=dxp_test node plugin.mjs
```

`try.mjs` sends it a signed request, like the chat does:

```
import { createHmac, randomUUID } from "node:crypto";

const [address, thing, action = null, ...text] = process.argv.slice(2);
const user = { username: "mary", ssoVerified: true, sso: { issuer: "https://id.example.com", subject: "8d3e" } };
const command = thing ? { type: "run", user, thing, action, text: text.join(" ") } : { type: "describe", user };
const body = JSON.stringify({ v: 1, id: randomUUID(), time: Math.floor(Date.now() / 1000), ...command });
const signature = "v1=" + createHmac("sha256", process.env.DEVX_PLUGIN_SECRET).update(body).digest("hex");
const res = await fetch(address, { method: "POST", body, headers: { "content-type": "application/json; charset=utf-8", "devx-signature": signature } });
console.log(res.status, await res.text());
```

```
DEVX_PLUGIN_SECRET=dxp_test node try.mjs http://localhost:8080/
DEVX_PLUGIN_SECRET=dxp_test node try.mjs http://localhost:8080/ dice roll 2d6
DEVX_PLUGIN_SECRET=dxp_wrong node try.mjs http://localhost:8080/
```

The first shows its commands, the second rolls, the third must give 401. (In PowerShell, set the secret first: `$env:DEVX_PLUGIN_SECRET = "dxp_test"`.)

Then in the chat:

- An admin types `/plugins connect dice http://dice:8080/`, with the address the chat server reaches it at.
- Restart the plugin with the secret that shows. The chat tells the admin when it answers.
- If it doesn't, `/plugins refresh dice` says why. If it refused the signature, the secret is wrong or the clock is off.
- `/dice roll 2d6`, the same without `roll`, and `/dice` followed by a space to see what is suggested.

A longer example that also prints who the chat says is asking: `npm i {{BASE}}/install/devx.tgz`, then `node_modules/devx/examples/dice-plugin.mjs`.
