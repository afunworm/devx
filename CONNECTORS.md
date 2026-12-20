# Write a connector for /dev/x

This page is for whoever writes the connector, a person or an AI. A connector brings conversations from elsewhere into this chat: a mailbox, another chat, a contact form. People read and answer them here.

## How it works

- **Email is there already**: Gmail, Microsoft 365 and IMAP come with /dev/x, as `/connectors attach email #support`. Don't write another one for that, unless it does something else.
- A connector is a program of yours. It connects **out** to the chat server, so nothing has to be able to reach it. It can run anywhere that can open {{BASE}}.
- An admin gives it one or more channels (or private groups). **Each channel has its own settings**: one connector can serve three accounts in three channels.
- A channel belongs to one connector at most, with all its threads. **Each conversation from outside is a thread there**, for example one email conversation.
- People outside show up with a `⇄` after their name. No username can contain that, so nobody outside can pose as someone here.
- What people write in such a thread **stays in the chat**. Only a command you declare, like `/reply`, sends something out. You get those commands and nothing else: never what people write to each other. For live chat, an admin can make replies direct, so that what people type goes out as one of your commands: see "Live chat".
- Who may read a channel may read its threads and use its commands. Bots don't see what comes from outside.

What people see: a new conversation is a line in the channel, `↳ Invoice 1042: Where is my order?`. `/open` opens the newest one, `/open 3` another. From then on the thread is in their list. Archiving it takes it out again, and a new message from outside reopens it.

## What you need

- Its token, like `con_5f0c…`. A chat admin gets it with `/connectors create helpdesk`, shown once. The name is up to them. Read it from the environment variable `DEVX_TOKEN`, never put it in the code.
- The chat server, {{BASE}}, version 2.12 or newer (`{{BASE}}/health` shows it). It's only reachable over Pangolin, so the connector's machine needs the Pangolin client (a machine client for a server), and access to the resource.
- If you don't have these, or don't know which account or service it's for: stop and ask the person who sent you this page.

## What the admin does

```
/connectors create helpdesk
/connectors attach helpdesk #support
/connectors attach helpdesk #sales
/connectors set #support host=desk.acme.com user=support
/connectors set #support password
/connectors
```

A secret like `password` is asked for in a hidden input. `/connectors` shows for each channel whether it's ready, what's missing, and the problem you reported.

Design settings so that each channel can stand alone. Two channels may have different providers, or the same one twice.

## With Node.js: the library

Node.js 22 or newer. Install it from the chat server, which is also where it finds the address of the chat:

```
npm install {{BASE}}/install/devx.tgz
```

A complete connector. It brings the lines of a text file into the channel, and writes answers to another file:

```
import fs from "node:fs";
import { Connector } from "devx/connector";

const connector = new Connector({
  about: "lines of a text file",
  settings: [
    { name: "inbox", about: "the file to read", required: true, example: "/data/in.txt" },
    { name: "outbox", about: "the file answers go to", required: true, example: "/data/out.txt" },
  ],
  commands: {
    reply: {
      where: "thread",
      sends: true,
      example: "Thanks, it's on its way",
      hint: "answer them",
      async run({ channel, thread, text, user }) {
        await fs.promises.appendFile(channel.settings.outbox, `${user.username} to ${thread.ref}: ${text}\n`);
      },
    },
  },
  async open(channel) {
    await fs.promises.access(channel.settings.inbox); // throws if it's missing: people then see why in /connectors
    let busy = false;
    const read = async () => {
      if (busy) return;
      busy = true;
      try {
        const lines = (await fs.promises.readFile(channel.settings.inbox, "utf8")).split("\n").slice(0, -1);
        // The first time: only what comes from now on.
        if (channel.state === null) await channel.saveState({ read: lines.length });
        for (let n = channel.state.read; n < lines.length; n++) {
          const [name, text] = lines[n].split(": ");
          await channel.message({ ref: `line ${n}`, from: { name }, text: text || "(empty)", thread: { ref: name, title: name, to: name } });
          await channel.saveState({ read: n + 1 });
        }
        await channel.problem(null);
      } catch (err) {
        await channel.problem(err.message);
      } finally {
        busy = false;
      }
    };
    await read();
    const timer = setInterval(read, 1000);
    return () => clearInterval(timer);
  },
});
await connector.start();
```

What the library does for you:

- `open(channel)` is called for each channel that has all its required settings. It's called again when its settings change, after calling what your last `open` returned. If it throws, the message is shown in `/connectors`, and it's tried again after 5 seconds, then less often.
- `channel.settings` are that channel's own settings, as text. Use `channel.id` as the key for whatever you keep per channel.
- `channel.state` and `channel.saveState(value)`: something small that the chat keeps for you, like how far you've read. `null` the first time: start from now, not with years of mail.
- `channel.message(…)` returns the `ref` of the thread it's in, which is where its files go. `null`: that message was deleted here since.
- `channel.message(…)`, `channel.file(…)`, `channel.thread(…)` and `channel.change(ref, text)` return once the chat has it, and keep trying while it can't be reached. So save your state after them. A text over 4000 characters is cut, with all of it in an attached file.
- `channel.problem(text)`: what's wrong, like a password that isn't accepted. `null` when it works again. Admins in that channel are told.
- A command's `run` gets `{ channel, thread, text, user, file, again }`. Throw an `Error` if it didn't work: its message is shown to the person, so make it one they can use, without secrets in it.
- `typing({ channel, thread, user, on })` and `channel.typing(threadRef, name, on)`: who's typing, both ways. See "Live chat".
- `opened({ channel, thread, user })`: someone here read what came in, so you can mark it as read at your side. Once for each person, until something new comes in (/dev/x 1.4 or newer; older servers never call it).
- `connector.features`: what this chat server can do, like `["plain", "typing", "details", "opened", "keys", "addressed", "sync"]`. Empty on servers older than 2.14.
- `channel.posted()` and `channel.sync(list)`: when things are put away or read at your side. See "Put away at your side".
- `archived({ channel, thread, archived, user })`: someone archived a thread, or reopened it by writing in it. Return `{ note: "…" }` to say something in the thread. If it throws, that person is told why (both from 2.16 on).

`examples/form-connector.mjs` in the package is a larger one: a contact form with `/reply`, `/assign` and `/pin`.

## Settings

Up to 30. `name` is `a-z`, `0-9` and `-`, a letter first. `about` says what it is, in a few words. With `secret: true` it's typed hidden, kept encrypted and never shown again: use it for passwords and keys. `required: true`: the channel isn't opened without it. `example` is shown in the usage.

- `choices: ["gmail", "imap"]`: it can only be one of these. They're suggested.
- `when: {"provider": ["gmail"]}`: it's only used, shown and required while the setting `provider` is one of these. That other setting can't have a `when` itself. It's not in the settings you get while it isn't used.

`default` is what it starts with in a new channel (/dev/x 1.4 or newer, not for secrets). Channels that are there already keep what they have, so treat a missing value as before. With the choices `yes` and `no` it's a switch in the settings panel.

Every value is text. Check it in `open`, and throw an error that says what's wrong.

### Guides

Optional, /dev/x 1.2 or newer (older servers ignore it): how to set it up, step by step. Since 1.5 the settings themselves are filled in in a panel (`/connectors configure #channel`), which the chat draws from your list: choices to pick from, `yes` and `no` as a box to tick, secrets hidden. Tab goes from there to your guide and back. `/connectors setup #channel` shows it on a page of its own, with what's missing and what's wrong. Without one, that page lists the missing settings.

```js
guides: [
  {
    when: { provider: ["gmail"] }, // like a setting's; leave it out if there's one guide for all
    text: "## 1. Make an app password\n…\n\n```\n/connectors set {channel} password\n```",
  },
],
```

Up to 10, each with up to 12000 characters of Markdown: headings, lists, tables, links and code blocks. `{channel}` becomes the channel, and `{name-of-a-setting}` its value, or `<name-of-a-setting>` if it isn't set, is a secret, or has anything but letters, digits and `. _ @ : + -`. Put every command in a code block, with lines of at most 74 characters, so people can copy them.

## Commands

Up to 30. They're only suggested, and only work, in your channels. Two connectors can have the same command.

- The name is `a-z` and `0-9`, 2 to 24 characters, a letter first.
- `where`: `"thread"` for a conversation from outside, `"channel"` for the channel and everything in it (`/compose`, `/unread`).
- `hint`: what it does, up to 60 characters. `example`: an example of the text it takes; leave it out if it takes none. `optional: true`: it also works without the text. If the example starts with `@`, people are suggested.
- `sends: true`: the text leaves the chat. While someone types it, the chat shows who gets it.
- `addressed: true` (with `sends`; 1.8 or newer, older servers ignore it): its text starts with who gets it, like `/forward tom@acme.com, jane@acme.com Text`. The chat then shows those addresses while someone types, not who the thread is with. For older versions, put something like "the addresses you type first" in the thread's `to` for that command.
- `confirm: true`: the chat asks first. For what can't be undone.
- `key` (1.7 or newer, in `connector.features` as `"keys"`): a function key to suggest for it, `"F4"` to `"F10"` or `"F12"`, each only once. Only for a command or two that people use all day. It works in your channels, people's own keys come first (`/keys configure`), and a command with `sends` or one that needs text is only typed into the input. The chat itself has F4 for `/next` and F8 for `/archive next` there; yours would replace them. For people with several servers, F10 and F12 go between those instead. Older servers ignore it.
- `file: true` (with `sends`): it sends the last file that person uploaded in the thread. You get `file` with its name and content.
- `plain: true`: replies can be direct: what people type without a command goes out as this one. See "Live chat".
- `retry: true` (library only): see "Never twice".

The chat's own commands win, and you're told which of yours were left out. That includes `/archive` (handle `archived` instead), `/delete` (messages here; use `/trash`), `/open`, `/edit`, `/search`, `/find`, `/mute`, `/topic`, `/rename`, `/invite`, `/leave` and `/post`.

**Reply to one or to all** are two commands, not a setting, so nobody has to remember how it was set:

```
commands: {
  reply: { where: "thread", sends: true, example: "Thanks!", hint: "answer the sender", run: … },
  replyall: { where: "thread", sends: true, example: "Thanks, all!", hint: "answer everyone", run: … },
}
thread: { ref, title, to: { reply: "Jane", replyall: "Jane, Tom, sales@acme.com" } }
```

**What a command answers** (all of it optional):

- `text`: for the person who used it. A string alone means the same. Longer ones get a page.
- `note`: one line for everyone in that conversation, like "mary marked this as spam".
- `ref`: your id for what was sent. When its copy comes in later from the "Sent" folder with the same `ref`, it's ignored.
- `to`: who it went to, if that's not who it said.
- `thread`: changes to a thread, or a new one.
- `sent`: with a new `thread`, its first message. For `/compose`: return `{ thread: { ref, title, to }, sent: { text, ref } }` once it's sent. The person is taken to the new thread.

A command with `sends` in a thread shows in the thread at once, as "sending", then as sent or "not sent" with your reason. If your connector isn't running, it's sent when it's back. For any other command people wait for the answer, up to 45 seconds, and if the connector isn't running they're told that nothing was done.

## Threads and messages

- `ref` is your own id, up to 1000 characters: for a thread and for each message and file. Refs only have to be unique within a channel. Messages and files share theirs, so give an attachment its own, like `<message ref>#1`.
- **Posting the same `ref` again does nothing.** After a restart, simply post the last few again.
- `thread` in a message makes the thread if it's new. It needs a `title` then, up to 48 characters. Two threads can't have the same title in a channel: the second becomes "Invoice (2)". If the thread is there already, the title in a message is ignored, because people may have renamed it. `POST …/threads` does change it.
- Markdown in a message's text is shown formatted, from /dev/x 1.11.1 on: bold, lists, headings, quotes, code, tables and links, which always show their real address. No HTML.
- `answers` in a message: refs of earlier messages that it answers, the nearest first. If you don't know its thread yet, but one of these is here, it goes into that one's thread. For email, where an answer often only says what it answers.
- `data` in a thread: up to 16 KB of JSON that the chat keeps for you, like what you need to answer it. You get it with each command, **as it was when the command was used**: if something else came in meanwhile, a `/reply` still goes to the people it said. `null` deletes it.
- `to`: who gets what's sent, for each command or for all. Update it when someone joins or leaves the conversation.
- `assignee`: a username, or `null`. They must be in the channel, and then follow the thread. If they aren't, you get an error you can pass on as it is.
- `pinned`, `archived`: true or false. Archive a thread when it's closed at your side: its line then leaves the channel, until something new comes in.
- `unread`: only `true`, and only in a command's answer: the conversation counts as unread again for who used the command (/dev/x 1.4 or newer).
- `how`: `"in"` from outside (the default), `"out"` sent to them from elsewhere, like from a phone's mail app, `"note"` an internal note kept there.
- `files` in a message and `of` in what belongs to it (/dev/x 1.2 or newer, older servers ignore it): post the message with `files: 2`, then its two files with `of: "<the message's ref>"`. The channel then has one line for all of it, with 📎 2. Without `of`, each file of a thread that nobody follows yet gets a line of its own. A message can have `of` too.
- `details` in a message (2.16 or newer, older servers ignore it): what an email says above its text, like `{"title": "Re: Invoice 1042", "to": "support@acme.com", "cc": "tom@acme.com", "at": "2026-12-19T10:02:00Z"}`. All of it is optional. The chat shows it above the message, with the sender's name and address. `at` is when it was written, shown in each reader's own time. `title` can have 200 characters, `to` and `cc` 300. Leave it out for chats, where it would only be in the way.
- Without `thread`, a message goes into the channel itself. For feeds and alerts.
- An `@name` in what you post mentions nobody.

## Put away at your side

When people archive, delete or read something at your side (in the mailbox itself, say), the chat can follow. Optional, /dev/x **1.11 or newer**: `"sync"` in `connector.features`.

- `channel.posted()` (HTTP `GET /api/connector/messages?channel=7`): what came in from outside lately, the newest first: `[{"ref", "thread", "at", "gone", "read"}]`. Up to 90 days back, from threads that are open or were archived in the last 30 days, at most 5000. `gone` and `read` are what you said last, left out if you never did.
- `channel.sync([{ ref, gone, read }])` (HTTP `POST /api/connector/messages/sync` with `{"channel", "messages"}`, at most 500 at once; the library splits them for you): how they stand now. Leave out what you don't know. The answer is `{"changed": n}`, the conversations that changed here.
- Say only what changed since `posted()`: the chat acts on changes only, so saying the same again undoes nobody's work here.
- `gone: true` for each message: once none of a thread's messages is there anymore as far as you said, it's archived here. Unless it's pinned or someone's. `gone: false` for one of them reopens it. So also say `gone: false` for what's still there.
- `read: true`: it counts as read here for everyone, unless you said another message of the thread is still unread. `read: false`: unread again for everyone.
- `here: true`: you did it because of something here, like a command or `opened`. It's only noted, so it isn't done here a second time.
- Be careful with "not there": an answer that's empty because something failed would archive everything. The email connector only says `gone` for what's missing twice in a row.

## Live chat

Two things for conversations that go back and forth quickly. Both need a chat server of version **2.14 or newer**, and both are optional.

**Direct replies.** Without this, people type `/reply` for every message. Mark that command with `plain: true`:

```
reply: { where: "thread", sends: true, plain: true, example: "Thanks!", hint: "answer them", run: … }
```

- It needs `where: "thread"`, `sends: true` and an `example`, and can't have `file` or `confirm`. Only one command can have it.
- By itself it does nothing. An admin decides it for each channel: `/channels set replies direct` in that channel, and `/channels set replies command` for how it was (`/groups set replies …` in a private group). Servers of version 2.14 only know `/connectors plain #support on` and `off`, which still works. The channel is told. If your command loses `plain`, or another one gets it, replies need a command again.
- Then a message without a command, in a thread from outside, arrives as if they had typed your command: the same `run`, with nothing in it that says so, shown as "sending", "sent" or "not sent", and the same rules for "never twice". There's nothing else to write.
- The chat always shows who gets it, so keep the thread's `to` right. Each person confirms it once for each channel.
- You never get: messages in the channel or in other threads, `/team text` (for the people here only), files that are uploaded, and what bots, plugins or scripts write. Older chat clients keep messages in the chat.

**Who's typing.** Say `typing: true` in the description. With the library, give it a function instead, if you can show it at your side:

```
typing({ channel, thread, user, on }) { … },  // mary is typing for the people in thread.ref, or stopped
```

and call `channel.typing(threadRef, "Jane", true)` when someone types there.

- From outside: people with the thread open see "Jane ⇄ is typing…". It goes away with `on: false`, with the next message from outside, or after 10 seconds. So say it again every few seconds while they type.
- To outside: `on: true` at most every 3 seconds while someone types something that would reach them, and `on: false` when they stop, clear it or send it. Never what they type, and never for what stays in the chat. If `on: false` gets lost, forget it after about 10 seconds.
- Nothing of this is kept or repeated, and it's fine to lose some.

With `"opened": true` in the description you also get events like `{"id": 44, "type": "opened", "channel": 7, "thread": {…}, "user": {"username": "mary"}}`: answer them like the others. Older servers ignore it.

**Older chat servers** ignore `plain` and `typing` in the description, so always send them. The answer of `PUT /api/connector` has `"features": ["plain", "typing"]` from 2.14 on. Without that field there's no `POST /api/connector/typing` (you'd get a 404). The library looks at it for you: `channel.typing()` does nothing there.

## Never twice

An email that's sent twice is worse than one that fails. If your connector stops while it's sending, nobody knows whether it went out. The library then says so in the thread ("Check whether it was done"), and doesn't try again.

Set `retry: true` for commands that do no harm when they're done twice, like `/pin`.

## Without the library: HTTP

Any language. Every request has `Authorization: Bearer <token>`, JSON in and out, and goes to `{{BASE}}/api/connector…`. A connector's token works nowhere else. Errors have a status of 400 or more and `{"error": "…"}`. On 429, 5xx or no answer: try again later. On 401: the token was replaced.

**1. Say who you are**, at every start: `PUT /api/connector`

```
{"v": 1, "about": "email",
 "settings": [{"name": "host", "about": "mail server", "required": true, "example": "mail.acme.com"},
              {"name": "password", "about": "its password", "required": true, "secret": true}],
 "commands": [{"name": "reply", "where": "thread", "sends": true, "example": "Thanks!", "hint": "answer the sender"}]}
```

The answer has your channels. `GET /api/connector` gives the same again:

```
{"v": 1, "name": "email", "leftOut": [], "maxText": 4000, "maxFileBytes": 52428800,
 "features": ["plain", "typing", "details", "opened", "keys", "addressed", "sync"],
 "channels": [{"id": 7, "type": "channel", "name": "support", "ready": true, "state": null,
               "settings": {"host": "mail.acme.com", "password": "…"}}]}
```

**2. Get what's new**: `GET /api/connector/events?after=<last id>&wait=25`. It answers as soon as there's something, or after `wait` seconds (up to 50) with none. Leave `after` out at the start.

```
{"events": [
  {"id": 41, "type": "channels"},
  {"id": 42, "type": "run", "channel": 7, "thread": {"ref": "<a1@acme.com>", "title": "Invoice 1042", "data": null},
   "command": "reply", "text": "It's on its way", "user": {"username": "mary", "ssoVerified": false, "sso": null}},
  {"id": 43, "type": "archived", "channel": 7, "thread": {"ref": "<a1@acme.com>", "title": "Invoice 1042"},
   "archived": true, "user": {"username": "mary"}}]}
```

- `channels`: you were given a channel, lost one, or its settings changed. Get them again.
- `run`: a command. With `file: true` it also has `"file": {"name", "size", "contentType", "url"}`. The `url` is on the chat server and needs no token.
- Ignore types and fields you don't know.

Ask again with `after` **before** you start on them: that tells the chat you have them (`wait=0` gives an answer at once). Then do them, and say what became of each `run` and `archived`: `POST /api/connector/events/42` with `{}` or the fields under "What a command answers", or `{"error": "why not"}`. For `archived`, only `note` and `error` count.

After a restart, ask without `after`. You get what you never had, and what you had but didn't finish, marked `"again": true`.

Ask again right away, always. A connector that isn't asking counts as not running. Only one copy can ask at a time: another one gets a 409.

**3. Post what comes in**: `POST /api/connector/messages`

```
{"channel": 7, "ref": "<b2@acme.com>", "from": {"name": "Jane Doe", "address": "jane@acme.com"},
 "text": "Where is my order?",
 "thread": {"ref": "<a1@acme.com>", "title": "Invoice 1042", "to": {"reply": "Jane Doe"}}}
```

The answer is `{"id", "thread", "ref"}`: `ref` is the thread's, and not always the one you sent (see `answers`). `"repeated": true`: it was here already.

- `GET /api/connector/messages?channel=7` and `POST /api/connector/messages/sync`: see "Put away at your side".
- `POST /api/connector/messages/change` with `{"channel", "ref", "text"}`: it was changed there. `"text": null`: deleted.
- `POST /api/connector/files?channel=7&thread=…&ref=…&name=photo.jpg&from=Jane%20Doe&address=…&of=…`: a file. The body is the file itself. The thread must exist.
- `POST /api/connector/threads` with `{"channel", "ref", …}`: change a thread without a message.
- `POST /api/connector/channel` with `{"channel", "state"}` or `{"channel", "problem"}`.

**4. Live chat** (optional, 2.14 or newer, see there). In `PUT /api/connector`, `"plain": true` in one command, and `"typing": true`:

```
{"v": 1, "about": "live chat", "typing": true,
 "commands": [{"name": "reply", "where": "thread", "sends": true, "plain": true, "example": "Thanks!", "hint": "answer them"}]}
```

Direct replies are ordinary `run` events. Someone outside is typing: `POST /api/connector/typing`

```
{"channel": 7, "thread": "<a1@acme.com>", "name": "Jane", "on": true}
```

The answer is `{"ok": true}`, also if there's no such thread: then nothing happens. Without `"typing": true` in your description it's a 400.

Someone here is typing: with `"typing": true`, the answer of `GET /api/connector/events` has it next to `events`.

```
{"events": [],
 "typing": [{"channel": 7, "thread": {"ref": "<a1@acme.com>"}, "user": {"username": "mary"}, "on": true}]}
```

It makes a request that waits answer at once. It has no id: `after` stays as it was, and there's nothing to answer. Each one is given once, and not at all if you weren't asking.

Limits: 4000 characters in a message, 600 messages and files a minute, 600 times `/typing` a minute (counted on its own), 32 KB of state for each channel.

## The email connector, as an example

The one that comes with /dev/x uses only what's on this page. What it does, for connectors that are similar:

- One connector for Gmail, Microsoft 365 and IMAP: a setting `provider` with `choices`, and `when` for the settings that only some need.
- It keeps how far it has read in `state`, posts, and only then saves the new state. So nothing is lost, and nothing is there twice.
- The ref of a message is its id at the other side, and an attachment's is `<message ref>#1`. The thread's is the id of the conversation.
- It reads the "Sent" folder too, with `how: "out"`, so answers from a phone show up. What it sent itself it returned as `ref`, so that isn't posted again.
- What's needed to answer is in the thread's `data`, and who gets it in `to`, with their addresses: a name alone can say anything.
- It posts the text, without the earlier emails quoted below it. If that's in doubt, all of it. It never loads pictures or links.
- It looks at the inbox every minute or so, and tells the chat what was archived, deleted, moved, read or unread there (`follow-mailbox`).
- Commands: `/reply`, `/replyall`, `/replyfile`, `/forward`, `/recipients`, `/compose`, `/assign`, `/pin`, `/unpin`, `/markread`, `/markunread`, `/trash`, `/spam`.

## Another chat or a help desk

- Connect each mailbox or phone number in one place only: here, or in the other service. Otherwise the same message comes in twice, and gets two answers.
- Its conversation is a thread, its internal notes are `how: "note"`, and answers from others there are `how: "out"` with their name.
- Archiving a thread here means resolved there, and the other way around. A new message from a customer reopens both.
- If the other service can only call you by webhook, the connector has to be reachable for it. Asking it for what's new avoids that.
- For live chat, `plain: true` and `typing` save people from typing `/reply` each time. See "Live chat".
- Assign by username: if the names differ, let a setting hold a list like `mary=mary.smith`.

## Check before you hand it over

1. Two channels with different settings, at the same time: each message ends up in the right one.
2. A wrong password in one: `/connectors` says what's wrong, and the other one goes on.
3. `/reply` reaches the right person, once, and its copy isn't posted again.
4. Stop the connector, let something come in, start it: it's there once. Send a `/reply` while it's stopped: it goes out at the next start.
5. No secret is in the code, in a log or in an error message.
