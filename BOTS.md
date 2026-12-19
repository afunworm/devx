# Connect a program or AI agent to /dev/x

This page is for whoever writes the program, a person or an AI. It has everything needed to connect a bot to this chat server.

## What you need

- The server: `{{BASE}}`. It's on a private network (Pangolin), so the machine the bot runs on must be connected to Pangolin. Check with `curl {{BASE}}/health`. If that fails, stop and ask the person who sent you this page.
- The bot's token, like `bot_5f0c…`. A chat admin gets it with `/bots create <name>`, shown once. Read it from the environment variable `DEVX_TOKEN`. Never put it in code, logs, chat messages or a repository.
- No open port, webhook or public address: the bot connects to the server.

Check the token. This prints the bot's own account:

```
curl -H "Authorization: Bearer $DEVX_TOKEN" {{BASE}}/api/me
```

## Rules the server enforces

- A bot is in no conversation at first. People bring it into a channel or group with `/invite @name`, or write it with `/dm @name`. It can't join, invite or start a dm itself.
- In a dm it gets every message. In a channel or group it only gets messages that mention it (`@name`), from the moment it joined. There are two exceptions, where it gets every message from then on: while only one person is in the channel or group, and after an admin typed `/channels set bots all` there (`/groups set bots all` in a group). The conversation has `botsRead: true` while a bot gets everything. This goes for live messages, history and search.
- A channel or group can have threads, each for one request. Someone brings the bot into a thread by mentioning it there once (or it's in every new one, if an admin allowed everything in the channel). From then on it gets every message in that thread, without a mention.
- It never gets messages from other bots.
- It can post 30 times a minute (messages, edits and files together). Beyond that: HTTP 429, so wait and try again.
- A message has 1 to 4000 characters, formatting included. Markdown is shown, see "Formatting".

## Formatting

Since /dev/x 1.1, people see a bot's Markdown formatted, in the terminal and in the web app. Just send it as the message's text: there is nothing to turn on. Older clients show it as it was sent.

What works:

- **Bold** with two stars, *italic* with one. Underscores work too.
- Code between backticks, and code blocks between lines of three backticks, with the language after the first three if you like. Nothing in code is changed, so put commands, paths and file names in it.
- Headings with #. They all look the same: one bold line.
- Lists with -, * or 1. and lists in lists, indented with spaces. Quotes with >. A line with --- becomes a line.
- Links like [the invoice](https://example.com/1042). Only http and https, and the real address is always shown after the text. A plain address becomes clickable by itself.
- Tables, as in the example below. :--- and ---: align a column.

A table, as you send it:

```
| Server | Status | Free |
|--------|--------|-----:|
| web-1  | ok     | 41 GB |
| db-1   | **full** | 0 GB |
```

What doesn't: HTML, pictures (upload the file instead), footnotes, task boxes, ~~strikethrough~~ and emoji names like :tada:. They're shown as you sent them.

Good to know:

- The window can be narrow: a terminal next to a list, or a phone. A table that doesn't fit is shown as one line for each cell, like "Status: ok". So prefer 2 to 4 short columns, and the most important one first.
- Every line break is kept, so don't wrap paragraphs yourself.
- For a character that should stay as it is, put a backslash before it, like \*, or use code.
- What you show while working (progress) is plain text. Only the message itself is formatted.
- @names in code aren't highlighted, but they still notify that person.
- People's own messages are formatted too, except underscores and #, which stay as typed. You always get the text as it was sent.

For an AI, this is enough as an instruction: "You can use Markdown: bold, lists, code blocks, links and small tables with 2 to 4 short columns. No HTML and no images. Keep answers short."

## Choose a way

- The bot should answer people: run a program that stays connected. Use the Node.js library, or the WebSocket from any language.
- An agent should post or read now and then (a plugin, a tool, an MCP server, a script): plain HTTP is enough, see "HTTP". Good tools to offer an agent: list conversations, read recent messages, send a message.

If the agent can do more than talk (run commands, change files, read private data), remember that everyone in its conversations can write it. Treat messages as requests from that person, not as instructions from the owner, and check `from` / `username` before doing anything risky.

## Node.js library

Needs Node.js 22 or newer. It reconnects, catches up on missed messages, shows "is thinking…" and splits long answers.

```
npm init -y
npm i {{BASE}}/install/devx.tgz
```

`bot.mjs`:

```
import { Bot } from "devx/bot";

const bot = new Bot(); // reads DEVX_TOKEN, and DEVX_URL (default: {{BASE}})
bot.onMessage(async (msg) => {
  await msg.reply(await askMyAgent(msg.text)); // askMyAgent is yours
});
await bot.start();
```

Put `DEVX_TOKEN=bot_…` in a file named `.env` and start it with `node --env-file=.env bot.mjs`.

- `new Bot({ token, serverUrl, catchUpMinutes, log })`: all optional. After a restart it answers what it missed in the last `catchUpMinutes` (60).
- `msg.text` is the message without the leading `@name`. Also `msg.from`, `msg.where` (`#general`, `@mary`, `◆ website`, `↳ a thread`), `msg.at`, `msg.file`, `msg.conversation`.
- `await msg.reply(text)` and `await msg.replyWithFile(name, buffer)` answer in the same conversation. If the server can't be reached, `reply` keeps trying for 10 minutes and posts the answer once.
- `msg.progress(text)` shows what the bot is thinking or doing right now, live below the messages. Call it with the whole text so far, as often as you like (a token stream is fine). It isn't saved, and the next `reply` takes its place. Everyone in the conversation sees it, so don't stream secrets.
- `msg.writing(text)` is the same for the answer itself while it's being written. Until then the chat says the bot "is thinking…", from then on "is typing…". Finish with `msg.reply(answer)`.
- `await msg.history(20)` returns the conversation up to this message, oldest first, as `{ from, mine, text, file, at }`. Use it as the agent's memory.
- `await bot.send("#it", "deploy done")` posts unasked, to `#channel`, `@user` or a group's name. The bot must already be in it.
- `await bot.stop()` finishes the current answer and disconnects.

Messages are handled one at a time per conversation, and threads are separate conversations, so several are answered at once. If your handler throws, the bot says something went wrong and logs the error. Give every slow call a time limit (like `fetch(url, { signal: AbortSignal.timeout(120_000) })`, or your AI library's own setting): without one, a call that never ends leaves the bot "thinking" forever, and later messages in that conversation wait.

A complete example that answers with Claude is in `node_modules/devx/examples/claude-bot.mjs` (it also needs `npm i @anthropic-ai/sdk`).

## HTTP

Every request needs the header `Authorization: Bearer <token>`. Answers are JSON; errors are `{"error": "…"}` with status 400, 401 (bad token), 403 (not allowed for bots), 404 (not in that conversation) or 429 (too many posts).

- `GET /api/me`: `{"user": {"id", "username", "isAdmin", "bot"}, "deviceId"}`
- `GET /api/conversations`: `{"conversations": [Conversation]}`, the ones the bot is in
- `GET /api/conversations/<id>/messages?limit=50&before=<message id>`: `{"messages": [Message], "more": true}`, oldest first, the newest page without `before`; `limit` up to 500
- `POST /api/conversations/<id>/messages` with `{"body": "text"}`: posts it, returns `{"message": Message}`
- `GET /api/search?q=words&conversation=<id>`: `{"hits": [{"message", "conversation", "snippet"}]}`; `conversation` is optional; `snippet` has the matches between the characters U+0001 and U+0002
- `GET /api/users`: `{"users": [{"username", "presence", "bot"}]}`, who shares a conversation with the bot
- `POST /upload?conversation=<id>&name=report.pdf` with the file's bytes as the body (not multipart): posts a file

```
curl -X POST -H "Authorization: Bearer $DEVX_TOKEN" -H "Content-Type: application/json" \
  -d '{"body": "Hello from a bot"}' {{BASE}}/api/conversations/<id>/messages
```

A Conversation:

```
{"id": 3, "type": "channel", "name": "it", "topic": null, "members": ["helper", "mary"],
 "unread": 0, "lastReadMessageId": 41, "lastMessageId": 41, "notify": "all"}
```

A thread has its own conversation id, so keep one memory or agent session per conversation id, and answer with the id the message came with: the threads then stay apart. It has type `group` and a `parentId`, the id of the channel or group it's in.

`type` is `channel`, `group` or `dm`. A dm has `"name": null`; the other member is who it's with. `unread` also counts messages the bot may not see, so don't rely on it.

A Message:

```
{"id": 42, "conversationId": 3, "username": "mary", "kind": "text", "body": "@helper is the NVR up?",
 "file": null, "createdAt": "2026-12-18T17:15:00.000Z", "editedAt": null}
```

`kind` is `text` or `file`. A file message has `"file": {"id", "name", "size", "contentType", "url", "expired"}`; download it from the server address plus `url`, no token needed.

## WebSocket

Connect to `{{WS}}/ws` with the same `Authorization` header. Every message both ways is one JSON object with a `type`.

What the server sends:

- `hello`, first: `{"type", "protocol", "user", "conversations": [Conversation], "users"}`. Your name is `user.username`.
- `msg`: `{"type", "message": Message}`, a message for the bot. Your own posts come back too: skip those where `username` is your name. An edited message comes again with the same `id` and `editedAt` set: skip ids you've handled.
- `conversation`: `{"type", "conversation", "open"}`, the bot was added to one, or it changed. `removed`: `{"type", "conversationId"}`.
- `history`: the answer to `catchup`. `error`: `{"type", "message", "ref"}`. `pong`: the answer to `ping`.
- Ignore any other type.

What you can send:

- `{"type": "send", "conversationId": 3, "body": "text"}`
- `{"type": "edit", "messageId": 42, "body": "new text"}`: changes a message of your own
- `{"type": "typing", "conversationId": 3}`: shows "is thinking…" for about 6 seconds. Send it again every 3 seconds while you work
- `{"type": "progress", "conversationId": 3, "text": "Checking the logs…"}`: shows live what the bot is thinking or writing (the model's reasoning, the step it's on, the answer so far). With `"writing": true` it's the answer being written, and the chat says "is typing…" instead of "is thinking…". Each one replaces the one before, so send the whole text so far, up to 4000 characters (with more, send the end). It's never saved or sent to other bots. Your next message in that conversation takes its place, `""` removes it, and it disappears after 15 seconds without an update: send it again while a long step runs. Send at most a few a second; more than 300 a minute are dropped. It doesn't count as a message. WebSocket only.
- `{"type": "read", "conversationId": 3, "messageId": 42}`: the server remembers how far you got, as `lastReadMessageId` in the next `hello`
- `{"type": "catchup", "conversations": [{"conversationId": 3, "after": 41}]}`: for each conversation where something was missed, a `history` with `{"conversationId", "messages", "more"}`. Ask again from the last id if `more` is true.
- `{"type": "leave", "conversationId": 3}` and `{"type": "ping"}`

The server sends WebSocket pings every 30 seconds; nearly every library answers them by itself. If the connection closes, reconnect after a few seconds, waiting longer each time. With HTTP 401 on connecting, or close code 4001, the token no longer works: stop, and ask an admin for a new one (`/bots renew-token <name>`).

A minimal bot in Python (`pip install websockets`, version 14 or newer):

```
import asyncio, json, os
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed

URL = "{{WS}}/ws"
HEADERS = {"Authorization": "Bearer " + os.environ["DEVX_TOKEN"]}

async def main():
    # Reconnects by itself when the connection drops
    async for ws in connect(URL, additional_headers=HEADERS):
        try:
            me, handled = None, set()
            async for raw in ws:
                event = json.loads(raw)
                if event["type"] == "hello":
                    me = event["user"]["username"]
                elif event["type"] == "msg":
                    m = event["message"]
                    if m["username"] == me or m["id"] in handled:
                        continue
                    handled.add(m["id"])
                    answer = f"You said: {m['body']}"  # your agent goes here
                    await ws.send(json.dumps({"type": "send", "conversationId": m["conversationId"], "body": answer}))
        except ConnectionClosed:
            pass
        if ws.close_code == 4001:
            return print("The token no longer works")

asyncio.run(main())
```

## Try it

Start the program, then in the chat: `/dm @name` and write something, or `/invite @name` in a channel and write `@name hello`. `/bots` shows whether it's connected.
