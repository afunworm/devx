# /dev/x

> "Everything is a file — including your coworkers."

A small, self-hosted terminal chat for technical people: a TUI client (`devx`), a tiny server
(HTTP + WebSocket + SQLite), and an SSH door for machines without the client. Reached only through Pangolin.

```
packages/protocol   shared message types + zod schemas
packages/server     HTTP/WebSocket/SSH server, SQLite store, devx-admin recover
packages/client     /dev/x: login, Ink TUI, uploads, notifications, image previews
packages/web        the web app for phones, served at /webapp (uses the client's chat logic)
scripts/            pack-client.mjs (builds the installable client tarball)
```

## What it does

- **Accounts:** invite codes → passwords (scrypt), one revocable token per device, login rate limiting, optional **SSO** (OIDC device-code flow, e.g. Pocket ID).
- **Conversations:** `#channels` (public, `/channels create`, `/join`), private **groups** (`/groups create website @mary` — as many as you like between the same people), and **dms**. Invite, leave, rename, topics.
- **TUI:** sidebar with unread counts and presence, `Ctrl+K` fuzzy switcher, scrollback, day separators, a "new" divider, @mention highlighting, typing indicator, clickable links (OSC 8).
- **Reliable:** reconnects on its own and catches up on what it missed.
- **Notifications** per conversation (all / mentions / mute): desktop toast locally, terminal bell over SSH.
- **Files:** `/upload <path>`, `/paste` (clipboard image), links that open in the browser, `/view` previews images right in the terminal (Sixel, Kitty, iTerm2 or colored blocks).
- **Search:** `/search words` (SQLite FTS5) across your conversations.
- **On phones:** `http://devx.internal/webapp` in the browser, with Pangolin connected. The TUI's look and commands, one panel at a time, with photos from the camera.
- **SSH-native mode:** `ssh -p 1122 devx.internal` opens the chat with nothing installed; your SSH key is your identity.
- **Scriptable:** `echo "backup done" | devx send "#it"`, `devx upload report.pdf @mary`.

## Deploy the server (Docker Compose, like App Portal)

The container publishes **no ports** on the host: people only reach it through Pangolin private resources. Everything (SQLite, files) lives in the `data` volume.

It needs one thing from you: **`ENCRYPTION_KEY`**, 32 or more random characters, for example from your password manager. In Dokploy it goes in the app's Environment tab. Secrets in the database are encrypted with it. Keep a copy: without it they have to be set again.

```bash
git clone <repo> devx && cd devx
cp .env.example .env       # then put your own ENCRYPTION_KEY in it
docker compose -f docker-compose-pangolin.yml up -d --build  # which file: see below. The build also runs the test suite
docker logs devx_server    # shows the setup code (in Dokploy: the app's Logs tab)
```

Then [install the client](http://devx.internal) and add this server, or open `/webapp`. It sees that nobody has an account yet, and asks for
the setup code, and whether to [bring over another server](#moving-from-devchat). If not, a username and a password: that's the first admin. Then come a few settings; Enter skips each. The code is there so that whoever comes first can't take the server.
It changes at each restart, and is gone once there's an account.

Which Compose file:

| File | Network it joins besides its own |
|---|---|
| `docker-compose.yml` | none |
| `docker-compose-pangolin.yml` | `pangolin` |
| `docker-compose-dokploy.yml` | `dokploy-network`, the one Dokploy creates |

The last two let the chat server reach containers there by name, like a plugin. They include the first one, so use only one of them,
and always the same:

- **By hand:** name it in every command, with `-f docker-compose-pangolin.yml`.
- **In Dokploy:** set the app's Compose Path to `./docker-compose-dokploy.yml`. The app has to come from the Git repository, not from a pasted file.

Changing the file keeps the data, as long as the project name stays the same.

In Pangolin, on the site whose connector runs on this server, create **one private resource** (never a public one):

| Field | Value |
|---|---|
| Destination | `10.88.88.88` (the container's fixed IP; another one: `DEVX_IP` and `DEVX_SUBNET` in the environment) |
| Alias | `devx.internal` |
| TCP ports | `80` and `1122` only |
| UDP | blocked |

Grant it to the users/roles who chat. The connector must run on the host itself (not in a container), so it can reach that IP.
Check from a connected machine with HTTP (aliases don't answer ping): `curl http://devx.internal/health`.
Opening http://devx.internal in a browser shows the install steps.

### Settings

Admins change these in the chat, for that server only. They work at once, without a restart. `/settings server` shows them in a panel, `/settings set upload-limit 100`
changes one directly, `/settings unset upload-limit` goes back to the default. Setting up a new server asks for the most important ones.

| Setting | Default | |
|---|---|---|
| `public-url` | where the first admin signed in | the address people use: file links in SSH sessions, and the default server of the client downloaded from here |
| `upload-limit` | 50 | in MB |
| `keep-files` | forever | delete uploads after this many days |
| `giphy-key` | — | search GIFs with `/gif`; free at https://developers.giphy.com |
| `sso-issuer`, `sso-client-id` | — | turn on SSO; the provider must support the device authorization grant |
| `sso-client-secret` | — | if the provider's client isn't public |
| `sso-username-claim` | `preferred_username` | which claim matches a /dev/x username |
| `sso-new-accounts` | no | create unknown SSO users instead of refusing them |
| `login` | `password` | what signing in starts with: `sso` or `password`. People can use the other by pressing Enter |

`giphy-key` and `sso-client-secret` are asked for with a hidden input, stored encrypted with `ENCRYPTION_KEY`, and never shown again.

What the server needs before the chat runs stays in the environment (`.env`, or Dokploy's): `ENCRYPTION_KEY`, `SSH_PORT` (1122, `0` turns SSH-native mode off), `ALLOW_EXPORT` (`no` hides `/export` and refuses it), `TZ` (UTC, for
timestamps in SSH sessions) and the plugin runner's (see `.env.example`).

To set up SSO, create an OIDC client in your provider. There is **no callback URL**: /dev/x uses the device code flow
(if the provider's form insists on one, any URL will do; it's never used).

SSO links an SSO account to the /dev/x user with the same username the first time, and by subject after that.

### Admin

Everything is in the chat, for admins: `/users help`, `/bots help` and `/plugins help`.

Only when no admin can sign in (a lost password, SSO that doesn't work), on the server:

```
docker exec -it devx_server devx-admin recover <username>
```

It makes them an admin with a new invite code, signs out their devices and removes their SSH keys. Locally: `npm run admin -w server -- recover <username>`.

### Moving from devchat

Everything comes over, once: accounts, passwords, messages, files, settings, bots, plugins, connectors and the SSH host key. The same works from one /dev/x server to another.

1. Update the old server to devchat 2.18 or newer, and start the new one. To run both on the same machine, give /dev/x another address than devchat's `10.88.88.88`: `DEVX_IP=10.88.99.99` and `DEVX_SUBNET=10.88.99.0/24` in its environment. It needs its own resource in Pangolin.
2. In the old chat, an admin sends `/export yes`. It shows a code. From then on that server is read-only.
3. On your computer: `devx`, then the new server's address, its setup code, the old server's address, and the code from step 2.

Your computer carries everything from one to the other, so the servers don't have to reach each other. It checks that all of it arrived, and encrypts the secrets with the new key. If it stops halfway, do step 3 again: files that are there already are skipped.

After that:

- Everyone installs the new client and signs in as before. If there's an SSO client in your provider, it keeps working.
- Plugins need nothing, if the new server can reach them. Until their secret is renewed they also get the names devchat used (`Devchat-Signature`).
- Bots and connectors that run as programs of their own keep their tokens. They only need the new address.
- The old server stays as it was, read-only. Delete it when you're sure. `/export undo` there turns it back on, but what's written then stays there.

### Backups

Copy the `devx_data` volume (`devx.sqlite` + `-wal`/`-shm`, `files/`). Keep `ENCRYPTION_KEY` in another place: then whoever gets a backup has the messages and files, but none of the secrets.
The messages and files themselves aren't encrypted.

If the key is lost, put a new one in the environment and set `ENCRYPTION_KEY_RESET=yes` for one start. Then every plugin needs a new secret, and the keys in `/settings` and `/connectors` have to be set again.

## Install the client

Any machine with Node.js 22+ that's on Pangolin:

```powershell
npm i -g http://devx.internal/install/devx.tgz
devx
```

The first time it asks for the server (filled in: press Enter), then SSO, or your username and invite code. More servers: `/servers add` in the chat.

On Windows, if PowerShell says "running scripts is disabled on this system", run this once, then try again:
`Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned`

If `devx` is "not recognized" after installing, npm's folder isn't in the PATH: the install page has a command that adds it.

On Linux, use `sudo npm i -g …` unless Node.js came from nvm. Optional on a desktop: `libnotify-bin` (notifications) and
`xclip` or `wl-clipboard` (`/paste`).

(http://devx.internal shows these steps, with copy buttons. Updating = the same `npm i -g` again; the chat tells you when the server has another version.)

```
devx                            open the chat
devx servers [open <name> | add [address] | remove <name> | first <name>]
devx whoami · logout                     (these are for the first server, or: devx --server <name> …)
devx devices · devices revoke <id>
devx keys · keys add [file.pub | "key"] · keys remove <id>
devx send <#chan|@user|group> [text]     (text from stdin if omitted)
devx upload <file> <#chan|@user|group>
devx notify auto|bell|off
devx images auto|sixel|kitty|iterm|blocks|off
devx test-notify
```

Config: `%APPDATA%\devx\config.json` (Windows) or `~/.config/devx/config.json`.

### No client? SSH in

The machine you connect from needs only `ssh` and Pangolin: no Node.js, no browser.

```bash
ssh -p 1122 devx.internal
```

**Quickest:** send `/ssh` in the chat, for example in the web app on your phone. It shows this command and a code to type there. The code works once, for
10 minutes, over SSH only. Nothing is linked, and the machine is signed out when you disconnect.

**Without a code:** press Enter, and you get a QR code (and a link) to sign in with SSO on your phone or any other device, or you type your username and
password / invite code. Then it asks whether to link that machine's SSH key to your account: with a linked key you go straight in next
time. Don't link it on a shared server, where others may be able to use the key. Without a key you sign in
every time. Keys can also be added from elsewhere: `devx keys add "<key>"`.

### In the chat

| Keys | |
|---|---|
| Enter | send (pasted multi-line text stays multi-line) |
| Ctrl+K | fuzzy switcher: conversations, people (start a dm), channels (join) |
| Tab | complete a `/command`, `@name` or `#channel` (↑/↓ picks, Esc closes the list); otherwise the next conversation |
| Alt+↑/↓, Shift+Tab | previous / next conversation, then the people you haven't written with yet: Enter opens that chat |
| Alt+1..9 | jump to conversation N |
| Ctrl+P | people in the sidebar: ↑/↓, Tab or a letter, Enter opens a dm |
| F10, F12 | with several servers: the next one; all of them or one in the sidebar |
| F1 to F12 | F1 is help, the others can have any command: `/keys configure` |
| PgUp / PgDn | scroll back / forward |
| Esc | close a list or answer that has its own screen; otherwise back to the latest; once there, hide notes (questions, errors, plugins' answers: the text only you see) |
| Esc twice | clear the input (↑ brings the text back) |
| ↑ / ↓ | recall what you sent |
| Ctrl+U / Ctrl+W, Ctrl+A / Ctrl+E | clear line / delete word, start / end |

Lists and help open on their own screen. You can type below it, and it stays until you send something or press Esc; PgUp/PgDn scroll it.

`/things` lists, `/things action name` does something with one: `/channels create #it`. Add `help` to see what's possible: `/bots help`. The older forms (`/create`, `/new`, `/thread`, `/archive`, `/people`, `/user`, `/bot`) still work.

| Command | |
|---|---|
| `/dm @user` | open (or start) a dm |
| `/groups`, `/groups create <name> @a @b` | your private groups; a new one |
| `/channels`, `/channels create #name`, `/channels join #name` (or `/join #name`) | list them; new public channel; join one |
| `/threads`, `/threads create <name>`, `/threads open <name>`, `/threads archive` | in a channel or group: list its threads, archived ones too; start one; open one; archive the open one (writing in it reopens it). A thread is only in the sidebar of who started it, opened it or was mentioned in it |
| `/edit`, `/edit <n>`, `/edit <new text>` | fix your last message, or number n: it goes back in the input. The numbers show next to your messages while you type `/edit` |
| `/delete <n> …`, `/delete @user [n] …` | admins: delete message n, or several (`1 2 3` or `1,2,3`), or someone's latest (nth latest), after a confirmation. The numbers show while you type it. Its file goes too, and a note says who deleted it |
| `/users`, `/who` | everyone / the members here, and who's online |
| `-y` in a command that asks first | don't ask: `/delete -y 1 2 3`, `/bots delete -y helper`. Not for plugins from GitHub, where you have to see what they ask for |
| `/users create\|reset\|signout\|promote\|demote\|delete <name>` | admins: manage accounts, and `/users` shows their details (the last admin can't be demoted or deleted) |
| `/servers`, `/servers add\|open\|next\|all\|rename\|login\|sync\|remove …` | your servers, see [Several servers](#several-servers) |
| `/ssh` | a code to sign in on a machine without /dev/x, over SSH |
| `/changelog` | what changed in each version, on a page of its own: ↑/↓ and PgUp/PgDn scroll, Esc goes back |
| `/theme`, `/theme <name>` | color themes: `matrix` (default), `amber`, `cyberpunk`, `nord`, `contrast`, `contrast-light` (high contrast), `dracula`, `gruvbox`, `tokyo`, `synthwave`, `mono`, `classic`; saved on this device (with your account over SSH and in the web app) |
| `/themes create sunset amber title=#ff8800` | your own theme, from another one. `/themes set\|colors\|delete sunset` change it, show its colors, delete it. Everyone on the server can use it |
| `/invite @user`, `/leave`, `/rename <name>`, `/topic <text>`, `/who` | manage the conversation |
| `/mute`, `/notify all\|mentions\|mute` | notifications for this conversation |
| `/upload <path>`, `/paste`, `/view [n]` | files; show the nth latest image (GIFs play) |
| `/gif <words>`, `/gif <GIPHY link>` | find and send a GIF (searching needs an admin to `/settings set giphy-key`; free at https://developers.giphy.com) |
| `/bots`, `/bots remove <name>` | bots: list them, take one out of this conversation. Admins: `/bots create\|token\|delete <name>` |
| `/channels clear #name` | admins: delete everything in a channel, for everyone: messages, files and threads. Nothing stays in their place. It says how much that is and asks first; there's no undo |
| `/settings` | a panel with everything you can change: theme, notifications, this channel; for admins also the server, connectors and plugins. ↑↓ move, Space or ←→ choose, Enter types, Ctrl+S saves all of it, Tab shows how to set it up, Esc goes back |
| `/channels info [#name]`, `/groups`, `/threads`, `/users`, `/bots`, `/servers info [name]` | all there is to know about one: people, messages, files, bots, dates, for servers also version, SSH fingerprint and uploads. Without a name: the open one. Admins also: `/plugins info name`, `/connectors info [name]`, and more about people and servers |
| `/keys configure`, `/keys` | what F1 to F12 do (not F11, which terminals take themselves): any command, everywhere or only in one channel. Kept on the server with your account. F1 is help; in channels with a connector F2 is `/open 1`, F3 `/previous`, F4 `/next` and F6 `/archive next`, and with email F5 `/markread`. With several servers F10 is `/servers next` and F12 `/servers all`. Del clears one, also a default; Del once more brings the default back. Several on one key: `/markread && /archive next` does one after the other, and stops if one doesn't work. In the web app they're also buttons |
| `/channels configure [#name]`, `/groups`, `/threads` | the same for that one, or the open one: name, notifications, topic, what bots read, how replies to people outside work, its connector. Admins, in one line: `/channels set bots all\|mentions\|auto`, `/channels set replies direct\|command` |
| `/users\|bots\|connectors\|plugins configure [name]` | admins: who's an admin, what bots read, and the settings of a connector or plugin. Without a name it asks which |
| `/post` | share the last plugin answer you got here with everyone in the conversation |
| `/open`, `/open 3`, `/open name` | open a conversation that came in from outside (see [Connectors](#connectors)), or a thread by name. The numbers show while you type it: next to the messages, or as a list if you're in a thread |
| `/team text` | in a conversation with someone outside: only for the people here |
| `/connectors`, `/connectors create\|attach\|set\|unset\|detach\|renew-token\|delete …` | admins: connectors, their channels and settings |
| `/plugins`, `/plugins connect\|install\|update\|rollback\|set\|access\|refresh\|rename\|off\|on\|renew-secret\|delete …` | admins: plugins, whether each one answers, and who can use them |
| `/search <words>`, `/search here <words>` | full-text search. ↑/↓ and Enter open a result at that message, Esc goes back to the results, and once more to where you were |
| `/clear`, `/help`, `/quit` | |
| `//text` | send a message that starts with `/` |

### Formatting

Markdown works in messages, in the terminal and the web app: `**bold**`, `*italic*`, `` `code` ``, code blocks between lines of three backticks, lists, quotes, tables and `[text](https://…)`. A link always shows where it really goes.

- **Put commands and paths in backticks.** Nothing in there is changed.
- **`_` and `#` stay as typed** in people's messages, so `__init__.py` and `# restart nginx` are safe. Bots can use them too.
- **Only the display changes.** The message is kept as it was sent: `/edit`, search and copying in the web app have the original.
- Several lines: paste them, or Shift+Enter in the web app. A table that doesn't fit the window is shown as a few lines for each row.
- Emails, plugins' answers and replies that leave the chat aren't formatted.

## Bots

A bot is an account for a program. An admin creates one with `/bots create helper`, which shows its token once. Anyone can then
write it (`/dm @helper`) or bring it into a channel or group (`/invite @helper`).

- **What it sees:** every message in a dm. In a channel or group only messages that mention it, from the moment it joined;
  While only one person is in there, it gets everything, so you don't have to mention it. Admins can change that with
  `/channels set bots all`, `mentions` or `auto` (`/groups set …` in a group); notes and the header tell everyone. In a thread it was mentioned in or invited to, it gets every message. The server enforces this,
  for live messages, history and search alike.
- **What it can't do:** sign in with a password, SSO or an SSH key, be an admin, start or change conversations, or see messages from other
  bots (so two can't answer each other forever). It can post 30 messages, edits or files a minute.
- **Where it runs:** any machine with Node.js 22+ that reaches the server through Pangolin. It connects out, so no open port.
- **An AI in the cloud gets what the bot gets.** That's why mentions-only is the default.

```powershell
npm init -y                # in a new, empty folder
npm i http://devx.internal/install/devx.tgz @anthropic-ai/sdk
cp node_modules/devx/examples/claude-bot.mjs .
# .env: DEVX_TOKEN=bot_…  and  ANTHROPIC_API_KEY=…  (or run `ant auth login` there instead of using a key)
node --env-file=.env claude-bot.mjs
```

Your own, in any language: [BOTS.md](BOTS.md) has the Node.js library, the HTTP API and the WebSocket messages. The server shows it at
http://devx.internal/docs (`/docs.md` as text): send that address to an AI agent and it can connect itself.

## Several servers

The installed client can be on several /dev/x servers at once, for example one at work and one at home. They don't have to know
of each other: each has its own accounts, and can have a private address or a public one (use `https` for those).

- **`/servers add`** asks for the address and signs you in, without leaving the chat. `/servers rename chat.example.com home` gives it a short name.
- **A public address must lead straight to /dev/x.** The client can't pass a sign-in page in front of it, like Pangolin's for public resources: turn that off for the address, or use the private one. Without it, /dev/x's own sign-in is all that protects the server.
- **A new computer:** `/servers sync home` keeps your list on one of your servers. Sign in there first on the new computer: it shows the others with their addresses, and `/servers yes` adds them. You sign in to each once.
  Only addresses and names are kept, never logins, but whoever runs that server can see them. Nothing changes by itself on your other computers: new servers are offered, and what you remove on one stays on the others. `/servers sync off` stops it here, `/servers sync delete` deletes the list.
- **All are connected all the time.** Unread counts and notifications come from each, with its name. If one is down, the others go on.
- **F12** (`/servers all`) switches between all servers in the sidebar and only the open one. **F10** (`/servers next`) goes to the next server. Tab, Alt+↑/↓, Alt+1..9 and Ctrl+K work across all that are shown. The chat remembers both.
- **One client for all of them.** The line at the bottom and `/servers` say which version it is and which server it was downloaded from. It can be updated from any of them.
- **The input says where you are**: `home > `, with a color for each server. What you type, commands, plugins and `/post` only ever go to that one. An unfinished message stays with its server.
- The theme belongs to this device, not to a server.
- Over SSH and in the web app there is one server: the one you connected to.

## Connectors

A connector brings conversations from elsewhere into a channel, like a mailbox or another chat. Each conversation is a thread there. One connector can
have many channels, each with its own settings. **Email comes with /dev/x** (see [Email](#email)); others are programs with a token of their own that
connect to the server, so nothing has to reach them:

```
/connectors create helpdesk
/connectors attach helpdesk #support
/connectors set #support host=desk.acme.com
/connectors set #support password
/connectors
```

- **What you write stays in the chat.** Only the connector's own commands, like `/reply`, send something out, and the line at the bottom says to whom.
- **For live chat, replies can be direct**: what you type in a conversation goes to the person outside, without a command. Where the connector can do that, an admin sends `/channels set replies direct` in the channel (`command`: as before). Then the input always shows who gets it, you confirm it once, and `/team text` is for the people here only.
- **The connector gets its commands and nothing else.** Bots don't see what comes from outside.
- **Nothing is sent twice.** If the connector stops halfway, the message says so, and somebody has to check.

[CONNECTORS.md](CONNECTORS.md) is what somebody, or an AI, needs to write one. The server shows it at `/docs/connectors`.
`packages/client/examples/form-connector.mjs` is an example that runs: a contact form.

## Email

Gmail, Microsoft 365, or any mailbox with IMAP and SMTP, one for each channel. There's nothing to install or run: attaching it to a channel starts it. As
a chat admin, in a channel or private group that's for this mailbox (everyone who can read the channel can read its emails and answer them):

```
/connectors attach email #support
/connectors set #support provider=gmail address=support@acme.com
/connectors set #support password
/connectors
```

**`/connectors configure #support` opens a panel with all its settings**, and Tab there shows the steps. **`/connectors setup #support` shows all the steps in the chat**, for your provider and with your values filled in: what to click, what to
copy, and what to do when something doesn't work. The page takes the place of the conversation, comes back after each command, and says at the top whether it
works. In the web app every command has a copy button.

`/connectors` shows what's still missing, and what's wrong. Every new email in the inbox comes in, read or
not, but not the old ones, unless you set `days-back`.
Above each email you see its subject, the sender with their address, when it came in, and who it went to.

**The channel is the list of what's still to do.** Each conversation has one line, at the place of its latest news:

| | |
|---|---|
| `●` | you haven't read it yet. Everyone has their own |
| `↳` | you've read it, but nobody has done anything |
| `↩ mary` | Mary answered. When they write back, it's `●` again |
| `→ bryan` | it's assigned to Bryan |

`/archive`, `/trash` and `/spam` take the line away, for everyone. Nothing is deleted: `/threads` lists it under "Archived", `/search` finds it, and
it's back when they write again. An email that you only read also leaves your sidebar when you go on. It stays there if you wrote in it, or if it's
assigned to you.

| | |
|---|---|
| `/open` | the newest conversation |
| `/next` | the next one you haven't read: pinned ones first, then the newest. Skips what's answered, archived or assigned to someone else |
| `/previous`, `/prev` | back to the one you had open before, and further back each time. Also one you've just archived |
| `/reply text`, `/replyall text` | answer the sender, or everyone. The line at the bottom shows the addresses |
| `/upload`, then `/replyfile text` | answer with the file you uploaded last in this thread |
| `/forward tom@acme.com Text` | pass on the last email that came in, as it was, with its attachments. Text is optional, more addresses with commas. An answer to it comes into the same thread, and `/reply` then goes to who wrote it |
| `/recipients` | who gets the replies. `/recipients add\|cc\|remove tom@acme.com` changes it for `/reply` and `/replyall`, `set` makes it only them, `reset` undoes it. Until the next email comes in: then it's from that one |
| `/compose jane@acme.com Subject \| Text` | a new email, in the channel. More addresses with commas |
| `/assign @mary`, `/pin`, `/unpin` | only in the chat |
| `/markread`, `/markunread` | in the mailbox: its emails as read, or the latest one as unread, for you here too |
| `/archive` | done with it: moves its emails out of the inbox, to the mailbox's archive, and archives the thread. A new email reopens it |
| `/archive next` | the same, and opens the next one you haven't read |
| `/trash`, `/spam` | move its emails there and archive the thread |

Optional settings:

- `mark-read`: when a conversation counts as read in the mailbox. `opened`: once somebody opens it here, which is what new channels start with.
  `answered`: once it's answered from the chat. `always`: each email as soon as it's in the channel. `never`: that's also what it does if it isn't set.
- `days-back=3`: also brings in the emails of the last 3 days, up to 30. You can set it at any time.
- `signature`, like `Regards, {user}\nAcme`, and `sender-name` (not for Microsoft 365, which uses the mailbox's own).
- `archive=no`: `/archive` is only about the thread, and leaves the emails in the inbox.

Answers from Outlook or a phone show up in the thread as well.

### Gmail

1. Turn on [2-step verification](https://myaccount.google.com/signinoptions/twosv) for the Google account of the mailbox.
2. Make an [app password](https://myaccount.google.com/apppasswords). That's what `/connectors set #support password` asks for. In Google Workspace, an
   administrator may have turned these off.

### Microsoft 365

Passwords don't work for this anymore, so /dev/x signs in as an app that may only open the mailboxes you allow.

1. [Entra](https://entra.microsoft.com) → App registrations → New registration. A name is enough. Copy the **tenant ID** and the **client ID**.
2. Certificates & secrets → New client secret. Copy its **Value**. It expires after 24 months at most: `/connectors` then says so.
3. **Don't add mail permissions in Entra**: those are for every mailbox of the company. Give them in Exchange Online, only for this mailbox
   (PowerShell, as an Exchange administrator):

   ```powershell
   Install-Module ExchangeOnlineManagement -Scope CurrentUser
   Connect-ExchangeOnline
   # The object ID is the one under Enterprise applications, not the one under App registrations
   New-ServicePrincipal -AppId "<client ID>" -ObjectId "<object ID>" -DisplayName "/dev/x"
   New-ManagementScope -Name "/dev/x mailboxes" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'support@acme.com'"
   New-ManagementRoleAssignment -App "<client ID>" -Role "Application Mail.ReadWrite" -CustomResourceScope "/dev/x mailboxes"
   New-ManagementRoleAssignment -App "<client ID>" -Role "Application Mail.Send" -CustomResourceScope "/dev/x mailboxes"
   Test-ServicePrincipalAuthorization -Identity "<client ID>" -Resource "support@acme.com"
   ```

   It can take up to 2 hours to work. For a second mailbox, change the filter: `Set-ManagementScope "/dev/x mailboxes" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'support@acme.com' -or PrimarySmtpAddress -eq 'sales@acme.com'"`.
4. In the chat:

   ```
   /connectors set #support provider=microsoft365 address=support@acme.com
   /connectors set #support tenant-id=<tenant ID> client-id=<client ID>
   /connectors set #support client-secret
   ```

### Other mailboxes

`provider=imap address=… imap-host=mail.acme.com smtp-host=mail.acme.com`, then `password`. With `:143` or `:587` after the host it uses STARTTLS, and
`login` is the username if it isn't the address. It never sends a password without encryption.

## Plugins

A plugin is a web service that adds slash commands, in any language. The server calls it; clients never do. An admin adds one with
`/plugins connect dice http://dice:8080/`, which shows its secret once, and says when the plugin answers.

- **It gets only the command** and who typed it: username, and the SSO issuer and subject if the account has them. What that person may do is up to the plugin.
- **Answers are private.** Only who asked sees them, and they aren't stored. A longer one opens on its own screen; Esc goes back to the chat, where it's a note. `/post` shares the last one on purpose, marked with the plugin's name, unless the plugin marked it as private.
- **Other links than http(s)**, like `rustdesk://`, work only where an admin allowed them: `/plugins allow-links portal rustdesk`. People see the full address. [Not every terminal can open them](PLUGINS.md#links).
- **Admins decide who can use what:** `/plugins access /dice @mary @tom`, or `admins`, or `everyone`. The server enforces it.
- **A plugin that's slow or down** delays nothing else. Its commands say that it isn't answering.
- **The address** must be one the server's container can open: a container name on a shared Docker network, or https. Not a Pangolin `.internal` name.

[PLUGINS.md](PLUGINS.md) has the whole contract, a complete plugin and how to test it, for people and AIs. The server shows it at
http://devx.internal/docs/plugins (`/docs/plugins.md` as text). `packages/client/examples/dice-plugin.mjs` is an example.

### Plugins from GitHub

`/plugins install https://github.com/someone/weather` runs a plugin here, without a container of your own for it. Turn it on first: put
`COMPOSE_PROFILES=plugins` in `.env` (in Dokploy: the app's environment) and deploy again. That starts two more containers: a runner without any network, and a gateway through
which a plugin reaches the hosts you approved for it, on port 443. Put the server's own public IP in `PLUGIN_BLOCK_IPS`.
To turn it off, take that line out and run
`docker rm -f devx_plugin_runner devx_plugin_gateway`.

- **You approve first.** The chat shows the repository, the exact commit, its web addresses, its settings, and whether it wants to know people's SSO identity. Then `/plugins yes`.
- **Nothing updates by itself.** `/plugins update weather` shows what changed and warns when it asks for more. `/plugins rollback weather` goes back.
- **Settings** like API keys: `/plugins configure weather` opens a panel with them, `/plugins set weather API_KEY` asks for one with a hidden input. They're stored encrypted with `ENCRYPTION_KEY` and given to that plugin only. Secrets are never shown again.
- **Private repositories:** add `private` after the address; it asks for a token that can read it.
- **Each plugin** is a process of its own, without files, with a memory limit. Still, only install code you trust: it can send what people type in its commands, and its settings, to the hosts you approved.

`packages/client/examples/github-plugin/` is an example: put its two files in a repository.

## Develop

```powershell
npm install
npm run build
npm test                                # protocol, store, HTTP/WS end-to-end, SSO (fake IdP), SSH, TUI model
npm run server                          # http://127.0.0.1:8080 + ssh :1122, data in .\data; shows the setup code
$env:DEVX_CONFIG = "$PWD\data\bryan.json"; npm run devx   # add http://127.0.0.1:8080, with the setup code the server shows
npm run pack:client                     # dist-pack/devx.tgz (the server serves it at /install/devx.tgz)
```

Both read `ENCRYPTION_KEY` from `.env`. Local Docker without Pangolin:
`docker compose -f docker-compose.yml -f docker-compose.local.yml up --build` (on 127.0.0.1:8080 and :1122).
