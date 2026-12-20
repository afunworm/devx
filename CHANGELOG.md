# Changelog

What changed in each version, newest first. Update with `npm i -g http://devx.internal/install/devx.tgz`.

## 1.11.2 (2026-12-20)

- **Long emails and bot answers look right in the terminal:** when one was taller than the screen, some of its lines were drawn on top of each other, and lines lost their first letter. PgUp and PgDn now also scroll through a message like that, so you can read its beginning.
- **Headings in messages have their own color**, in the terminal and the web app.

## 1.11.1 (2026-12-20)

- **Markdown in emails is formatted now**, in the terminal and the web app: headings, bold, lists, quotes, code, tables and links, which always show their real address. The same goes for anything else a connector brings in. What you send is still shown as you typed it, because that's what they get.

## 1.11.0 (2026-12-19)

- **Email follows the mailbox:** what you archive, delete or move out of the inbox in Outlook, Gmail or on your phone is archived here too, and it comes back when it's back in the inbox. Read and unread there counts here for everyone. Pinned conversations, and ones assigned to someone, stay. Turn it off, or keep only the moving, with the email setting `follow-mailbox` (`/channels configure`).
- **For connector authors:** `channel.posted()` and `channel.sync()` do the same for anything else. See "Put away at your side" at `/docs/connectors`.

## 1.10.0 (2026-12-19)

- **`/previous` goes back to the email you had open before**, and further back each time. Also to one you've just archived. `/prev` is the same.
- **New default keys for email, next to each other:** F2 `/open 1`, F3 `/previous`, F4 `/next`, F5 `/markread`, F6 `/archive next`. F8 is free now. What you set yourself stays as it is, and you can change or clear all of them with `/keys configure`.
- **Del on the keys page really clears a key now**, defaults too. Del once more brings the default back. Under "Everywhere" you also see what email uses, so you can clear it for all channels at once.

## 1.9.0 (2026-12-19)

- **`configure` opens a page with the settings of anything that has some**: `/channels`, `/groups`, `/threads`, `/users`, `/bots`, `/connectors`, `/plugins`, `/themes`, `/servers` and `/keys`. Without a name it's about the open one, or it asks which. `set` still works, to change one thing in one line.
- **`/channels configure`** has the name now too, and for admins the way to its email settings, like when an email counts as read.
- **New in those pages:** who's an admin (`/users configure`), what bots read in each channel (`/bots configure`), and a plugin's name and GitHub token.
- **`/settings` has this device's own settings:** how it tells you about messages, and how it shows pictures. They work at once.

## 1.8.0 (2026-12-19)

- **Email: `/forward tom@acme.com Can you check this?`** passes on the last email that came in, as it was, with its attachments. The line at the bottom shows who gets it.
- **Email: `/recipients`** shows who gets your replies, and changes it: `/recipients add tom@acme.com`, `cc`, `remove`, `set` (only them), `reset`. It's for `/reply` and `/replyall`, until the next email comes in.
- **Several commands on one key:** `/markread && /archive next` in `/keys configure` does one after the other. If one doesn't work, the rest isn't done.

## 1.7.3 (2026-12-19)

- **Which client you have, and where it came from:** the line at the bottom shows it on the right, like `v1.7.3 from devx.internal`. `/servers` says it too, with the version of each server, and so does `/servers info`.

## 1.7.2 (2026-12-19)

- `/keys configure` now shows F11 too, locked, and says why: terminals and browsers use it for full screen. F10 and F12 say what they do with several servers, and that you can change that.

## 1.7.1 (2026-12-19)

- **F2 and F3 are free for your own commands.** With several servers, F10 now goes to the next one and F12 shows all or one in the sidebar. Change those too with `/keys configure`: they're the commands `/servers next` and `/servers all`.

## 1.7.0 (2026-12-19)

- **Your own keys:** `/keys configure` puts any command on F1 and F4 to F12, like `/weather San Diego` on F9. Everywhere, or only in the open channel. They're kept with your account, so you have them on every computer, over SSH and in the web app.
- **Keys that are there already:** F1 is help. In channels where email comes in, F4 opens the next unread one, F6 marks it as read, and F8 archives it and goes to the next. Change them, or turn them off with `off`. The line at the bottom shows them.
- One key never sends anything to someone outside: such a command is only put in the input, for you to finish.
- On a phone these are buttons above the input.
- **More settings to fill in instead of typing commands:** notifications of every conversation (`/notify`), a theme's colors (`/themes set sunset`), what you call your servers (`/servers configure`), and for admins who can use a plugin, its address and its links (`/plugins set dice`). All of them are also in `/settings`.
- **Help is easier to read:** two columns, space between the groups, and headings in another color than the commands.
- `configure` works wherever `set` does, like `/channels configure`.

## 1.6.1 (2026-12-19)

- **Settings and setup guides only take the place of the conversation**, like the other pages. The sidebar, the input and the line at the bottom stay.
- In the settings you can send a command without closing them first: just type `/`. And you can type into a field right away, without Enter before it.
- **Fixed: `/open` showed an empty thread instead of the email** when its subject was longer than 48 characters and was cut right at a space. Emails that are here already open too.
- Newsletters don't start with a screen of blank lines anymore.

## 1.6.0 (2026-12-19)

- **`info` for everything:** `/channels info`, `/groups info`, `/threads info`, `/users info`, `/bots info` and `/servers info`, and for admins `/plugins info` and `/connectors info`. Who's in it and who's here, how much was written and when, files, bots, where an email goes, what a plugin may do, how full the server is, and more. With a name after it, or without one for what's open.
- You only see what you could find out anyway: nothing about private groups you're not in, and only you and admins see when somebody last signed in.

## 1.5.0 (2026-12-19)

- **`/settings` is a panel now**, for everyone: your theme and notifications, the channel's topic and bots, and for admins the server, connectors and plugins. Arrow keys to move, Space or ←→ to choose, Enter to type, Ctrl+S to save everything together. In the web app it's a form.
- **Straight to the right one:** `/settings server`, `/channels set`, `/connectors set #support` and `/plugins set weather`. The commands with a value after them still work.
- **Tab shows the steps** for setting up a connector or plugin, and goes back to the panel to fill it in.
- For plugin authors: settings can have choices, be visible instead of hidden, and come with a guide. See the plugin docs.
- **Some space between servers** in the sidebar, when several are shown.

## 1.4.0 (2026-12-19)

- **An email channel now shows what's left to do.** Each email has one line: `●` you haven't read it, `↩ mary` Mary answered, `→ bryan` it's assigned to Bryan. Once it's archived, its line is gone for everyone, until they write again. `/threads` and `/search` still find it. Other connectors work the same way.
- **`/archive next`** archives the open email and opens the next unread one. `/next` goes on without archiving, and now skips what's answered already.
- **Opening an email marks it as read in the mailbox**, in channels that get email from now on. For those you have: `/connectors set #channel mark-read opened`. `/markunread` makes it unread again, in the mailbox and for you here.
- An email that you only read leaves your sidebar when you go on. It stays if you answered, wrote in it, or it's assigned to you.

## 1.3.0 (2026-12-19)

- **`/next`** opens the next email you haven't read, also from within another one, so you can go through them: `/reply`, `/archive`, `/next`. Pinned ones come first, then the newest. It skips what's archived or assigned to someone else. It works for every connector.

## 1.2.0 (2026-12-19)

- **`/connectors setup #channel`** shows how to set up email, step by step, over the whole window: what to click at Microsoft, Google or another provider, commands to copy with your own values in them, and what to do when something doesn't work. It comes back after each command, and says at the top what's missing or wrong.
- **An email with attachments is one line in the channel**, with 📎 and how many there are. The files are in its thread, when you `/open` it. Emails that are there already stay as they are.
- The web app has a copy button on code blocks.

## 1.1.0 (2026-12-19)

- **Formatting in messages:** `**bold**`, `*italic*`, code in backticks, code blocks, lists, quotes, tables and links like `[text](https://example.com)`. In the terminal and the web app, for people and bots.
- A table that doesn't fit your window is shown as a few lines for each row, so it stays readable on a phone.
- A link always shows where it really goes.
- Put commands in backticks: nothing in there is changed. Underscores and `#` stay as you type them, so `__init__.py` is safe. Bots can use those for formatting too.
- **Tab also goes to people you haven't written with yet.** They're highlighted, and Enter opens the chat.
- `/edit` and search still have the text as it was typed. Emails and plugins' answers look as before.

## 1.0.1 (2026-12-19)

- `/export` can be turned off: set `ALLOW_EXPORT=no` in the server's environment and deploy again. Then it's not in the help or the suggestions, and the server refuses it. `/export undo` still works.

## 1.0.0 (2026-12-19)

The chat that was called devchat is now /dev/x. The command is `devx`.

Coming from devchat:

- **Everything moves with you:** accounts, passwords, messages, files, settings, bots, plugins and connectors. An admin sends `/export` in the old chat, then types its address and code when setting up the new server. No commands on the server.
- The old server is read-only from then on, so nothing gets lost in between. `/export undo` there takes that back.
- Install the new client, and sign in as you always did.
- Plugins keep their secrets and work as they are. Bots and connectors that run as programs of their own only need the new address.

What's new:

- Secrets, like the mailbox passwords of connectors and the keys of plugins, are encrypted with a key that's only in the server's environment: `ENCRYPTION_KEY`. A copy of the data has none of them in it.
- If that key is missing, or isn't the one the data was saved with, the server says so and doesn't start.
- `/export` also moves one /dev/x server to another.

What's here, in short:

- Channels, private groups, direct messages and threads, with history, search, mentions and unread counts.
- Files, images from the clipboard, GIFs, and pictures in the terminal.
- A terminal app for several servers at once, a web app for phones, and SSH for machines without either.
- Email and other chats in a channel, with connectors.
- Bots, and plugins that add commands.
- Themes, also your own.

Send `/help` for every command.
