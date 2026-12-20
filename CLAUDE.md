# /dev/x — terminal chat over Pangolin

> "Everything is a file — including your coworkers."

**The name is `/dev/x`.** That's what people read everywhere: in the chat, the web app, the docs (README, PLUGINS, CONNECTORS, BOTS), package descriptions and comments. Never "devx" there. `devx` is only for what can't have slashes: the command, package, repo, containers, variables, file names and `devx.internal`. It was called devchat until 2.18 (Dec 2026); version numbers like v2.10 below are devchat's, and 1.0.0 of /dev/x came after them.

A small, self-hosted terminal chat app to replace Mattermost for technical users.
Built for fun and to be "geeky": a TUI client, a tiny server, history, notifications, file links.

## Who I am / context

- I run IT at my company. I self-host **Pangolin (Community Edition, moving to Enterprise Edition)** on a VPS, with **Dokploy** on other VPSes.
- My machines are mostly **Windows** (PowerShell, Windows Terminal). Servers are Linux VPSes.
- I'm retiring **wg-easy** in favor of Pangolin private resources.
- Phones: a web app at `http://devx.internal/webapp`. No phone notifications: an Android APK for them was considered and dropped (Dec 2026), not needed. Never over a public domain or a push service: everything stays inside Pangolin, on `.internal`.

## Network model (important — shapes the architecture)

Pangolin is one-directional:

- **Newt (Site)** = something that can be *reached*. Exposes private resources.
- **Pangolin client / machine client (Olm underneath)** = something that *reaches* resources.
- **Clients cannot reach other clients.** So there is no peer-to-peer between laptops.

Therefore /dev/x is **hub-and-spoke**:

```
[Laptop A: devx TUI] ────┐
[Laptop B: devx TUI] ────┼──> devx.internal (Pangolin private resource)
                         │        └─> devx-server on a VPS running Newt
                         │              └─ SQLite (messages, users, file metadata)
                         │              └─ ./data/files (uploaded files)
```

- Server runs in a container with the fixed IP `10.88.88.88` on the VPS. Pangolin private resource: destination `10.88.88.88`, alias `devx.internal`, TCP 80 + 1122, granted to the users/roles who should chat.
- Only Pangolin-connected, authorized users can reach the server at all. App-level auth is still needed for *identity* (who sent what).
- Aliases don't answer ICMP ping — test with HTTP, not ping.
- Optional later: a Pangolin **private HTTP** resource for a real HTTPS URL (e.g. `https://chat.<domain>`).

## Tech decisions

- **Language: Node.js (current LTS), TypeScript, ESM.** npm workspaces monorepo.
- **TUI:** Ink (React for the terminal) + `ink-text-input`. Keep views as small components.
- **Transport:** WebSocket via `ws` for live messages; plain HTTP (Fastify or `node:http`) for uploads/downloads/history.
- **Storage:** SQLite via `better-sqlite3` (prebuilt binaries for Windows/Linux). Consider built-in `node:sqlite` later if it avoids native deps cleanly.
- **Notifications:** `node-notifier` (Windows toast / notify-send) when running locally; **terminal bell (`\x07`) fallback**, which is the only thing that reaches you over SSH.
- **Clipboard images (later):** a small helper per OS (PowerShell `Get-Clipboard -Format Image` on Windows).
- **Config:** client reads `~/.config/devx/config.json` (Windows: `%APPDATA%\/dev/x\config.json`) with `serverUrl` and `token`.
- **Run modes:** client must work both locally (Windows Terminal) and **over SSH** on a Linux box. Detect SSH via `SSH_CONNECTION`/`SSH_TTY` and skip desktop notifications/clipboard there.

## Repo layout (target)

```
/dev/x/
  package.json              (npm workspaces)
  packages/protocol/        shared message types (TS types + zod schemas)
  packages/server/          http + websocket handlers, sqlite store, CLI (recover)
  packages/web/             web app for phones (/webapp)
  packages/client/          connection, reconnect, catch-up, Ink TUI, bin: /dev/x
  data/                     (gitignored) sqlite db + files
```

## Features — phased

### Accounts & auth

- Real per-user accounts. Admins create users in the chat (`/users create mary`), which shows a one-time **invite code**.
- `devx login` → prompts username + password (or invite code on first login to set a password) → server returns a **device token**.
- Token stored in the client config file (restrict file permissions). Each device gets its own token, listed with name + last used; revocable (`devx devices`, `devx logout`, admin `revoke`).
- Passwords hashed with argon2id (or bcrypt). Tokens stored hashed server-side. Rate-limit login attempts.
- WebSocket + HTTP calls authenticate with `Authorization: Bearer <token>`.
- Later (Phase 4): **SSO via OIDC device-code flow** against my existing identity provider (the one Pangolin uses, likely Pocket ID — verify it supports device authorization). `devx login --sso` shows a URL + code; approve in browser. Also SSH-key identity for SSH-native mode.

### Conversations model

Everything is a **conversation** with members — no special cases:
- `channel` — named, public to all users (`#general`, `#it`).
- `group` — named, private, invite-only. **A 2-person group is how two users get multiple separate chats** (e.g. "bryan+mary: website", "bryan+mary: inventory").
- `dm` — the default unnamed 1:1 between two users (exactly one per pair).
- Tables: `users`, `devices`, `conversations(id, type, name, topic, created_by)`, `members(conversation_id, user_id, last_read_message_id, muted)`, `messages(id, conversation_id, user_id, body, created_at, edited_at)`, `files`.
- Server only sends messages to members; unread = messages after `last_read_message_id`.

### TUI layout

```
┌ Conversations ─────────┬ #it — server stuff ───────────────────────┐
│ # general          (3) │ 10:02 mary  is the camera NVR back up?     │
│ # it                   │ 10:03 bryan yes, via cameras.internal      │
│ @ mary             (1) │ 10:05 mary  📎 screenshot.png (link)       │
│ ◆ mary: website        │                                            │
│ ◆ mary: inventory  (2) │                                            │
├────────────────────────┴────────────────────────────────────────────┤
│ > _                                                                  │
└──────────────────────────────────────────────────────────────────────┘
```

- Sidebar with unread counts; `Ctrl+K` fuzzy switcher; `Alt+↑/↓` next/prev; `Alt+1..9` jump.
- Commands that manage things: `/things` lists, `/things action name` acts (`/channels|groups|threads|users|bots`, with `create` and `delete` meaning the same everywhere; table in `packages/client/src/commands.ts`, which also feeds the suggestions, help and usage). Follow it for new ones. What acts on the open conversation or a message stays one word: `/dm @user`, `/join #channel`, `/leave`, `/invite @user`, `/rename`, `/topic`, `/mute`.
- A command that takes a number shows the numbers while it's typed, after the space too, in the terminal and the web app: next to the messages (`Numbered` and `numbers()` in `model.ts`), or in the suggestions if those aren't on screen.
- Notifications per conversation: all / mentions only / muted.

**Phase 1 (MVP, one weekend)**
- Accounts + `devx login` + device tokens.
- Conversations model in the schema from day one, but UI can start with `#general` + DMs.
- Send/receive live; persist in SQLite; load last N on open.
- Desktop notification on new message (bell over SSH).

**Phase 2**
- Sidebar, multiple channels, private groups (multiple chats between the same people), unread counts, switcher.
- Reconnect with catch-up: client sends last seen message ID per conversation, server replays newer.
- Scrollback (PgUp/PgDn), timestamps, mention highlighting (`@bryan`), per-conversation notify settings.

**Phase 3 — attachments**
- `/upload <path>` → HTTP `POST /upload` (multipart, token auth) → server stores at `data/files/<random-id>/<name>`.
- Server posts a message: `📎 name (size) http://devx.internal/f/<id>/<name>`.
- `GET /f/<id>/<name>` serves with correct `Content-Type` so images/PDFs open in the browser.
- IDs: ≥16 random chars (unguessable; the browser has no token, so the link itself is the capability).
- Size limit (default 50 MB), optional retention/cleanup.
- Render links as OSC 8 hyperlinks (Ctrl+click in Windows Terminal).
- `/paste` uploads an image from the clipboard.

**Phase 4 — geeky extras**
- Inline image thumbnails via Sixel (Windows Terminal ≥ 1.22) / Kitty graphics protocol.
- **SSH-native mode:** server also runs an SSH endpoint (`ssh2` package) so `ssh chat.internal -p 2222` drops you straight into the TUI with no client install. Identity = SSH public key.
- Presence (online/away), typing indicator.
- Search (`/search term`, SQLite FTS5).

## Conventions

- Keep dependencies minimal; prefer Node built-ins.
- Protocol messages are JSON with a `type` field (`msg`, `history`, `join`, `presence`, `error`...). Define them once in `packages/protocol`.
- Server is the source of truth for message IDs and timestamps (UTC).
- Write small tests (`node:test` or Vitest) for store and protocol; manual testing for TUI is fine.
- Scripts must work in PowerShell (no bash-only syntax in package.json scripts).
- Client is installable globally (`npm i -g` from the repo or a tarball) so `devx` works anywhere.

## Deployment notes

- **Chosen: Docker Compose, like App Portal.** `docker-compose.yml` keeps SQLite in the `data` volume and joins nobody else's network; `docker-compose-pangolin.yml` and `docker-compose-dokploy.yml` extend it with the external network `pangolin` or `dokploy-network` (each works alone, because Dokploy takes one file, in its Compose Path; people name the file with `-f`, never with `COMPOSE_FILE`, which Dokploy ignores, so never document a `docker compose` command without `-f`; a new volume or service has to be added there too). One Pangolin private resource (no port in the destination): destination `10.88.88.88` (the container's fixed IP on its own `devx` network; `DEVX_IP` and `DEVX_SUBNET` change it, in all three files), alias `devx.internal`, TCP 80 + 1122 only. The fixed IP exists because the host's port 80 belongs to Pangolin's gerbil; it works because the site connector on docker-services runs on the host (`pangolin-site.service`). SSH mode uses 1122, not 2222: a host-installed Gitea (`/usr/local/bin/gitea`) has 2222. No ports are published on the host. `/` is the install guide (`packages/server/src/welcome.ts`). Admin: in the chat; `devx-admin recover <user>` only for when no admin can sign in. `docker-compose.local.yml` publishes both ports on 127.0.0.1 for local testing.
- Implementation choices made in Phase 1: passwords use Node's built-in scrypt (no native argon2/bcrypt dep); better-sqlite3 is pinned to v12 (v13 segfaults on Node 22.13); the TUI uses its own small line input instead of ink-text-input (which types digits on Alt+1..9).
- All phases built (v1.0.0). Choices made then:
  - Uploads are a raw body (`POST /upload?conversation=&name=`), not multipart: it streams without buffering, and curl works with `--data-binary`.
  - File links are stored relative (`/f/<id>/<name>`) and resolved by each client against its server URL. SSH sessions use the `public-url` setting instead.
  - SSO is brokered by the server: it talks to the IdP; the client only polls `/api/sso/*`. It's tested against a fake IdP only, so check that Pocket ID offers the device authorization grant.
  - SSH-native mode: the server (`ssh2`) runs the client's own Ink UI (`devx/embed`) over the channel, with a temporary device token per session. Unknown keys (and clients without one) get only the sign-in screen (`packages/server/src/signin.ts`: SSO with QR code, or password); a key can be linked there only after the client proved it holds the private half (its signature is checked, then the key is declined so the client tries its others; see `ssh.ts`). Check changes there with real OpenSSH: the `ssh2` client behaves differently. `/ssh` (v2.7) makes a code for that screen: in memory only, one for each person, dead once used, after 10 minutes, or when the device that asked is signed out; only the SSH server can redeem it, and an SSH session can't make one. Port 1122, on the same Pangolin resource as the chat.
  - Image previews are a full-screen `/view` (Ink suspends), not inline thumbnails: images drawn inside Ink's redrawing screen leave artifacts. The client decodes them with pure-JS `pngjs` / `jpeg-js` / `omggif` (GIFs play, `viewer.ts`). While Ink is suspended, never read stdin with a `data` listener: Windows consoles then stop delivering keys to Ink. `/gif` only downloads from GIPHY, because in SSH mode the server does it.
  - The client is distributed as `dist-pack/devx.tgz` (built by `scripts/pack-client.mjs`, with the protocol inlined), served at `/install/devx.tgz`. When serving it, the server writes the `public-url` setting into `dist/defaults.json` (`packages/server/src/tarball.ts`), so `devx login` needs no URL. the setting `login sso` makes SSO the default; clients read it from `/api/info`.
  - Themes (`/theme`, default `matrix`): which one you use is saved on the device, and per user on the server for SSH and the web app. Themes are data in one format, `ThemeSchema` in the protocol (new colors must be optional). The built-in ones are in `packages/client/src/themes.ts`; others are made in the chat (v2.11, `/themes create`) and kept on the server, so a new theme needs no release. The client keeps the colors of the one in use (`themeColors` in its config). Take them from `hub.colors` / `model.colors`, never from a list by name. Components take colors from `useTheme()` / `<Dim>`, never hard-coded ones.
  - Everyone can edit their own text messages (`/edit`); only admins delete (`/delete @user [n]`, then `/delete yes`), and only in conversations they're in. A deleted message becomes a `system` note saying who deleted it, and its file is removed. SSO-created users aren't admins: `/users promote`. Admins manage accounts in the chat with `/users` and `/users …` (HTTP `/api/admin/users`); `devx-admin recover` (v2.3) is the way in when no admin can sign in, and the CLI's only command: don't add others. A server without accounts (v2.3) writes a setup code to its log, kept in memory only; `POST /api/setup` with it makes the first admin. Nothing else may create the first account (SSO neither), or there'd be a server without an admin.
  - `/channels clear` (v2.1) really deletes: messages, files and threads. `clearedTo` on the conversation tells clients to forget what they have, also after they were away. Whatever else keeps messages in a client has to respect it (`forgetCleared`).
  - Bots (v1.9): accounts with `is_bot`, a token and nothing else. One SQL rule, `BOT_SEES` in `store.ts`, decides what a bot may see (live, history, catch-up, search): use it for anything new that returns messages. What it reads in a channel or group (v1.14) is `conversations.bot_mode` (auto, all, mentions), and `syncBots` turns that into `reads_all_from`: every change of members goes through `addMember`, `removeMember` or `deleteUser`, so it stays true. What bots may do is an allowlist (`BOT_MESSAGES`, `BOT_PATHS` in `app.ts`). The library is `devx/bot` (`packages/client/src/bot.ts`), the Claude example `packages/client/examples/claude-bot.mjs` (shipped in the client package). `BOTS.md` is the documentation for bot authors and their AIs, served at `/docs`: keep it true when the protocol or the bot rules change.
  - Threads (v1.10) are conversations of type `group` with a `parent_id` (on the wire `parentId`, `archived`): no new type, because older clients reject a `hello` with an unknown one. Members = followers. `beforePost` in `app.ts` reopens an archived thread and adds who is mentioned: call it before adding any new kind of message.
  - Web app (v1.11, `packages/web`): plain TypeScript, no framework, bundled by esbuild (`build.mjs`, which replaces the few Node modules the shared code imports). It runs the client's `ChatModel` through `devx/web`, so a new command works there by itself: keep `model.ts`, `items.ts`, `choices.ts`, `complete.ts` and `format.ts` free of Node-only code at run time. `ChatModel.looking` = the open conversation is on screen. Sign-in is an HttpOnly cookie (`packages/server/src/webapp.ts`), accepted for changes and the WebSocket only with a matching `Origin`. The page has a strict CSP: no inline scripts or styles, nothing from other servers (GIFs go through `/api/gifs/<id>`). It's plain http, so nothing that needs a secure context works (service worker, clipboard, push).
  - Server settings (v2.4, `/settings`, `packages/server/src/settings.ts`, names in the protocol's `serverSettings`): in the database, not the environment, and changed while the server runs. So read them from `cfg` when they're needed, never copy one at start. Secrets are encrypted with `ENCRYPTION_KEY`, never returned, and typed into the hidden input. A new setting goes there; only what's needed before the chat runs (ports, data folder, plugin runner) is an environment variable.
  - Several servers (v2.0): `Hub` (`packages/client/src/hub.ts`) has a connection and a `ChatModel` for each. A model knows only its own server, so what's typed can't reach another one: keep it that way, and never share drafts, history or plugin state between sessions. SSH mode is a hub with `only` one server, the web app has no hub. Signing in happens in the chat (`signin.ts` has the steps, `tui/SignIn.tsx` shows them); `devx login` is only an old name for it. Logins are in the client config (`servers.ts`): the first one at the top level of the file, where older clients and `devx send` look. Names, view, theme and last server are there too. With several servers, only a newer one offers its client.
  - Synced server list (v2.6, `/servers sync`, `packages/client/src/sync.ts`): addresses and names on one server, never logins. What that server sends is untrusted: it's only offered, with the address, and never renames, adds or removes a server here by itself. Keep it that way, or it could swap one server for another.
  - Formatting (/dev/x 1.1, `packages/client/src/markdown.ts`): for display only, the server keeps and sends what was typed. Bots and `outside` messages (emails, since 1.11.1) get all of it; for people `_` and `#` stay as typed, and `*` only counts around words, so commands aren't changed (the tests list them: add what breaks). Never for `out` or plugin messages, or a channel's `↳` lines (`blocksOf`). An @name in an `outside` message calls nobody, formatted or not. A link shows its real address, only http(s). The web app builds elements, never HTML. What bot authors read about it is "Formatting" in `BOTS.md`.
  - Bots' live output (v1.13): `progress` messages are relayed to the people in the conversation and never stored; a message from the bot replaces them; `writing` marks the answer itself, and `ChatModel.activity` turns that into "thinking…" or "typing…". Anything that streams (thinking, partial answers, steps) goes through it.
  - Connectors (v2.10, `packages/server/src/connectors.ts`): programs that bring email or another chat into a channel. `CONNECTORS.md` is the contract (version 1), served at `/docs/connectors`: only add fields, keep it true (tests run its code and the example). The library is `devx/connector` (`packages/client/src/connector.ts`). Nothing in /dev/x may be about one particular connector, except the code of the built-in one.
    - Built-in (v2.12, `builtin.ts`, `email/`): email comes with /dev/x. The server starts it as a process of its own while it has a channel, with a fresh token over IPC. It uses only the contract, like anyone's: what it needs goes into the contract, never around it. `email/describe.ts` is loaded by the server, so no mail libraries there. Test changes against a real IMAP server too: the command is in `email.test.ts` (`DEVX_TEST_MAIL`).
    - Microsoft 365: permissions are given in Exchange (RBAC for Applications), not in Entra, where they'd be for every mailbox.
    - A connector is a user with `is_connector` (and `is_bot`), whose token works only for `/api/connector*`: no WebSocket. It gets only commands meant for it, never messages people write. Bots never see `outside` messages.
    - One connector per channel (`connector_channels`), settings per channel, encrypted with `ENCRYPTION_KEY`. Threads from outside are normal threads with a row in `connector_threads`.
    - Never twice: messages are idempotent by `ref`; an event that was fetched (`acked`) but not finished comes back with `again`. What someone waits for and was never fetched is deleted.
    - Direct replies (v2.14, since v2.15 `/channels set replies direct`; `plain` in the API and the code; texts come from `repliesText` in the protocol): the client sends them as a run of the connector's `plain` command with `plain: true`, and the server refuses if that's off or not confirmed. A `send` over the WebSocket, an upload or a bot's message never leaves the chat, whatever is on: keep it that way. It's the command's name that is kept (`connector_channels.plain`), so a connector can't point it at another one. `team` marks what stayed here.
    - `outside.details` (v2.16): an email's subject, To, Cc and time, shown above it (`detailLines`). Only in the conversation, not in the channel's `↳` line.
    - Setup guides (/dev/x 1.2, `/connectors setup`): Markdown from the connector (`guides` in its description; email's are in `email/guides.ts`), filled in by `fillGuide`, which only puts plain values into commands that people copy. Keep them in step with the settings and Microsoft's and Google's pages (a test checks names and line lengths). The page is `formatted`, and like every page it only takes the place of the conversation.
    - Where a conversation stands (/dev/x 1.4): `store.lines`, for each person, sent as `lines` by `pushLine` after every `publish` and `pushConversation` of a thread from outside. Clients draw the marks and hide lines (`ChatModel.shown`), the server leaves hidden ones out of history, search and unread counts (`hiddenLine`). The text in the database stays `↳ …`, for older clients. What's read is kept in `connector_seen`, not in `members`: who only looked (`members.passing`) is taken out of the thread when they go on (`close`).
    - One line in the channel for a message with its files: `files` and `of`.
    - Typing (v2.14): only in memory (`typers`, `typingNews`), never an event with an id. Only the server decides whether it would leave (`Connectors.typing`).
    - `outside` (`⇄`, `→`, `✎` after the name) and `out` (sent by a person, with its state) messages mention nobody and can't be edited. Order of commands: built-in, then the connector here, then plugins.
  - Plugins (v1.15, `packages/server/src/plugins.ts`): web services that add slash commands. `PLUGINS.md` is the contract (version 1), served at `/docs/plugins`: within a version only add fields, and keep it true (a test runs its code). Nothing in /dev/x may be about one particular plugin.
    - Secrets are computed from `ENCRYPTION_KEY` and the plugin's `key_id`, never stored; those from another server are kept in `key_id` itself, encrypted (`keepSecret`), and only those plugins also get devchat's names (header, variable). Who is asking comes from the session only (`pluginUser`); `ssoVerified` is stored per device and per SSH key: pass it on wherever one creates the other.
    - What a plugin answers is untrusted: everything goes through `parseDescribe` or `parseAnswer`. Nothing that people wait for (sign-in, `hello`, messages) may wait for a plugin: `GET /api/commands` answers from memory, changes follow as `commands`.
    - A new built-in command or alias goes into `BUILT_IN` (`commands.ts`, a test checks it), so plugins can't have it.
    - `/post` stores an answer as a normal text message with `plugin` set. `withoutMentions` makes its @names harmless in the text itself, because older clients only look at that. An answer with `private: true` (v1.16) can't be posted: the server refuses, and doesn't keep its text.
    - Who may use a command (v1.18, `/plugins access`): `store.mayUse`, checked in `runCommand` and in what `GET /api/commands` lists.
    - Links other than http(s) (v2.1, `/plugins allow-links`): `linkScheme` in the protocol says what can never be allowed; the server filters by the plugin's list, and posted messages carry their allowed addresses in `links`. Clients only make those clickable, never something that merely looks like a link.
    - From GitHub (v1.18): `github.ts` (download, every file checked against the commit), `installed.ts` (manifest, approval, encrypted settings, calls to the runner), `sandbox/` (the runner and the gateway, two containers of their own, Compose profile `plugins`). The runner has `network_mode: none`, which works on every Docker version; plugins get out only through the gateway's socket, with a grant signed by the chat server. Never run plugin code without this isolation, never give /dev/x or the runner the Docker socket. `sandbox/` may only import Node's own modules: its image has nothing else. Its tests need Linux, root and Deno, so they run in the Docker build.
    - Pages (v2.8, `page.ts`, `ChatModel.page`): lists and help go through `show`, which falls back to a note if the person has gone on meanwhile (`stillHere`). A plugin's longer answer gets a page and its note, which `/post` is about. Confirmations, errors and secrets shown once stay notes. The input below a page stays live (v2.9): what's sent closes it, and so does typing `/edit` or `/delete`, whose numbers are next to the messages. While something covers the conversation, nothing in it counts as read (`watched`).
    - `info` (v1.6, `packages/server/src/details.ts`): everything that's managed has `/things info [name]`. The server sends rows of text and times, the client only lays them out (`detailText`), so more can be added without a new client. Keep to what that person may know: `VISIBLE` is the rule for conversations, an admin doesn't learn about private groups they aren't in, and other people's device names are theirs.
    - Keys (v1.7, `/keys`, `packages/client/src/keys.ts`): my key for this channel, then mine for everywhere, then the connector's `key`, then the chat's own (F1 help, F2, F3, F4 and F6 where a connector is, with email's /markread on F5 between them: the user chose these, F10 and F12 with several servers: those two act from any screen, `App.tsx`). One key never sends anything outside: `pressed` decides what only goes into the input, so check it for new commands that need text or send something. Only the person sets their keys; plugins can't suggest any. Connectors can't suggest F1 to F3. F11 isn't available. `a && b` (v1.8): `runChain`, only commands that run with one key, and what leaves the conversation has to be last (`LEAVES`: add new ones). Clearing a key saves `off`, or its default would come back (`Field.none`).
    - What has several settings gets a panel, and `configure` opens it for everything that has a `set` (`resolve`). `configure` is what's shown (v1.9), `set` and `unset` are hidden and stay for one-liners and guides. It works without a name: the open one, the only one, or a choice (`choosePanel`). A new setting goes into a panel, and into /settings. Only actions stay commands.
    - Settings panels (v1.5, `panel.ts` the logic, `panels.ts` what's in them, `tui/PanelView.tsx` and `renderPanel` in the web app draw them): a new setting has to appear there too. What's in `serverSettings`, a connector's `settings` or a plugin's manifest does by itself. It's where the conversation is, like pages: the sidebar, the input and the footer always stay. Typing changes the field it's on; only a `/` goes to the input, and never on a secret, or a password could be sent as a message. Plugins and connectors only describe settings, they never draw anything, so none can fake a password prompt. A plugin's setting is shown only if it was saved while it had `secret: false`.
    - Secrets are typed into a hidden input: `ChatModel.asking`, or a secret field of a panel. Never take one as part of a command.
    - Possible later additions to version 1: `suggests: true` on an action with a `suggest` request; `confirm: {token}` in an answer, sent back by `/thing yes`; `next` in an answer, sent back by `/more`; `blocks` next to `text`.
  - `ENCRYPTION_KEY` (`key.ts`): in the environment only, never in the data folder, the log or an answer. Every secret that has to be read again is encrypted with it, bound to what it's for (`what`). There's no JWT key, because there are no JWTs: tokens are random and stored hashed, so a device can be signed out at once. The server doesn't start without the key, or with another one than its data was saved with.
  - `ALLOW_EXPORT=no` hides and refuses `/export`. It's in the environment on purpose, not in `/settings`: an admin in the chat mustn't be able to turn it on. `/export undo` keeps working, or a server could stay read-only.
  - Moving a server (`/export` in `export.ts`, `import.ts`, the client's `move.ts`): the client of who sets up the new one carries everything, because servers may not reach each other. The old one is read-only from `/export yes` on (`exporting.closed`): anything new that writes has to respect it. A new kind of encrypted value has to be added to `takeOver` in `import.ts`, or it's lost in a move. The import is put together in `data/import`, checked, and swapped in at the next start.
  - The server sends its version in `hello`; a client with another version shows the update command. Bump the version in both `packages/client` and `packages/server` (and the `devx` dependency of `packages/server` and `packages/web`, and `package-lock.json`: check with `npm ci --dry-run`) with every client change, or nobody is told to update. Add each version to `CHANGELOG.md`, in plain words for users (shown at `/changelog`; a test checks it).

- Run server on a VPS that already runs Newt, as a systemd service or pm2 (or a Docker container via Dokploy — but bind/publish only to localhost; access must go through Pangolin, never a public port).
- Create the Pangolin private resource → destination `10.88.88.88`, alias `devx.internal`, TCP 80 + 1122 → grant to my user/role.
- Do NOT expose this as a public resource.

## How I like to work

- Go one step at a time; explain what each step does.
- Ask before big architectural changes.
- Start with Phase 1 and get it running end-to-end locally (server + two clients on localhost) before touching Pangolin.
