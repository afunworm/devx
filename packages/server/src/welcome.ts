// The page at / (and /install): how to install and use /dev/x. HTML for browsers, plain text for curl.

import { KEYGEN } from "./signin.js";

export interface WelcomeInfo {
  /** Address the visitor used, e.g. http://devx.internal */
  base: string;
  version: string;
  sshPort: number;
  sso: boolean;
  /** Signing in starts with SSO. */
  ssoDefault: boolean;
  /** Nobody has an account yet. */
  setup?: boolean;
}

interface Section {
  title: string;
  note?: string;
  /** [command, what it does] */
  commands: [string, string?][];
}

/** Some Windows PCs don't have npm's folder in the user's PATH. Works in this window too, and does nothing if it's there. */
export const WINDOWS_PATH_FIX =
  '$n="$env:APPDATA\\npm"; $p=[Environment]::GetEnvironmentVariable("Path","User"); ' +
  'if (($p -split ";") -notcontains $n) { [Environment]::SetEnvironmentVariable("Path","$p;$n","User") }; $env:Path+=";$n"';

const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;

/** The Host header ends up in commands people paste into a shell, so anything but a plain host is ignored. */
export function baseFrom(host: string | undefined): string {
  return `http://${host && HOST_RE.test(host) ? host : "devx.internal"}`;
}

export function sections({ base, sshPort, sso, ssoDefault, setup }: WelcomeInfo): Section[] {
  const host = new URL(base).hostname;
  const tgz = `${base}/install/devx.tgz`;
  const signIn: [string, string?][] = [
    [
      "devx",
      `open the chat. The first time, press Enter for this server, then ${ssoDefault ? "sign in with SSO: scan the code or open its link (or press Enter to use a password or invite code)" : `your username. Your invite code is your first password${sso ? "; press Enter instead of a password to use SSO" : ""}`}`,
    ],
  ];
  return [
    ...(setup
      ? [
          {
            title: "This server is new",
            note: "Nobody has an account yet. Open the web app below, or install /dev/x and add this server: it asks for the setup code and makes you the admin. The code is in the server's log.",
            commands: [["docker logs devx_server", "shows the setup code (in Dokploy: the app's Logs tab)"]] as [string, string][],
          },
        ]
      : []),
    {
      title: "Install on Windows",
      note: "Needs Node.js 22 or newer. Run these in PowerShell.",
      commands: [
        ["winget install OpenJS.NodeJS.LTS", "only if you don't have Node.js; then open a new terminal"],
        ["Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned", "once per person: lets PowerShell run npm and devx (otherwise: \"running scripts is disabled on this system\")"],
        [`npm i -g ${tgz}`, "install; run it again to update"],
        [WINDOWS_PATH_FIX, "only if devx is \"not recognized\" after installing: adds npm's folder to your PATH. Run it as yourself, not as administrator"],
        ...signIn,
      ],
    },
    {
      title: "Install on Linux",
      note: "Needs Node.js 22 or newer. The apt steps are for Ubuntu and Debian.",
      commands: [
        ["curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -", "only if you don't have Node.js 22+ (check with: node -v)"],
        ["sudo apt install -y nodejs", "then install Node.js"],
        [`sudo npm i -g ${tgz}`, "install; run it again to update (no sudo if you use nvm)"],
        ["sudo apt install -y libnotify-bin xclip", "optional, on a desktop: pop-up notifications and /paste (on Wayland: wl-clipboard instead of xclip)"],
        ...signIn,
      ],
    },
    {
      title: "On your phone",
      note: "Install the Pangolin app and connect. Then open this address in the phone's browser and sign in. Your browser's menu can add it to the home screen.",
      commands: [[`${base}/webapp`, "the same chat, made for a small screen. Works on a computer too"]],
    },
    ...(sshPort
      ? [
          {
            title: "Chat from a machine without /dev/x (SSH)",
            note:
              "For a server or a borrowed machine: it only needs ssh and Pangolin, no Node.js and no browser. " +
              "Quickest: send /ssh in the chat, for example in the web app on your phone, and type the code it shows. Or sign in with SSO " +
              "(scan the QR code) or your password, and link that machine's SSH key to your account to go straight in next time.",
            commands: [
              [`ssh -p ${sshPort} ${host}`, "open the chat"],
              [`${KEYGEN} && ssh -p ${sshPort} ${host}`, "Linux, macOS: no SSH key on that machine yet? This creates one and connects"],
              ["ssh-keygen -t ed25519", "Windows: the same, press Enter at each question, then connect as above. Without a key, you sign in every time"],
            ] as [string, string][],
          },
        ]
      : []),
    {
      title: "In the chat",
      commands: [
        ["/help", "every command and key"],
        ["/dm @user", "message someone privately"],
        ["/channels", "list them; /channels create #name makes one, /join #name joins one"],
        ["/groups create <name> @user", "private group"],
        ["/threads create <name>", "in a channel: a thread with its own messages; /threads lists them, /threads archive when it's done"],
        ["/upload <path>", "send a file; /paste sends the image on your clipboard"],
        ["/gif <words>", "find and send a GIF (a GIPHY link works too); /view plays it"],
        ["/users", "everyone, and who's online"],
        ["/search <words>", "search your conversations"],
        ["/edit", "fix your last message; /edit 3 an older one (the numbers show while you type)"],
        ["/delete 3 4", "admins: delete messages; the numbers show while you type"],
        ["/theme", "pick a color theme"],
        ["/ssh", "a code to sign in on a machine without /dev/x"],
        ["/changelog", "what changed in each version"],
        ["/servers add", "in the installed client: sign in to another /dev/x server too. F10 goes to the next one, F12 shows all or one in the sidebar"],
        ["/keys configure", "put any command on F1 to F12"],
        ["/bots", "list them; /bots help shows what else you can do"],
        ["Ctrl+K", "jump to any conversation or person; Ctrl+P picks a person in the sidebar"],
      ],
    },
    {
      title: "From scripts",
      commands: [
        ['echo "backup done" | devx send "#general"', "post a message"],
        ['devx upload report.pdf "@user"', "post a file"],
      ],
    },
    {
      title: "Connect a bot (admin)",
      note:
        "A bot is a small program that answers in the chat, for example with an AI. Run it on any machine with Node.js 22+ and Pangolin; it needs no open port. " +
        "In channels and groups it only gets the messages that mention it. The example answers with Claude, so what it's asked is sent to Anthropic.",
      commands: [
        ["/bots create helper", "in the chat: creates the bot and shows its token once"],
        [`${base}/docs`, "instructions for your own AI agent or program, in any language: send it this address. Or run the Claude example:"],
        ["npm init -y", "on the bot's machine, in a new empty folder"],
        [`npm i ${tgz} @anthropic-ai/sdk`],
        ["cp node_modules/devx/examples/claude-bot.mjs .", "the example: change it as you like"],
        ["DEVX_TOKEN=<the bot's token>", "put this line in a file named .env in that folder"],
        ["ANTHROPIC_API_KEY=<your key>", "and this one, from platform.claude.com"],
        ["node --env-file=.env claude-bot.mjs", "start it, then write it in the chat: /dm @helper, or /invite @helper and @helper hello"],
      ],
    },
    {
      title: "Admin",
      note: "In the chat. /users help, /bots help and /plugins help show the rest.",
      commands: [
        ["/users create mary", "new account; shows the invite code to give them"],
        ["/users reset mary", "forgotten password or lost laptop: cuts off all access, and shows a new invite code"],
        ["/users promote mary", "make them an admin too"],
        ["/settings", "upload limit, GIF search, SSO…"],
        ["docker exec -it devx_server devx-admin recover <username>", "on the server, only when no admin can sign in: makes them an admin with a new invite code"],
      ],
    },
    {
      title: "Set up SSO (admin)",
      note:
        "Create an OIDC client in your identity provider (e.g. Pocket ID). /dev/x has no callback URL: it uses the device code flow, " +
        "where you approve a code in the browser. Then, in the chat:",
      commands: [
        ["/settings set sso-issuer https://id.example.com", "your identity provider's address"],
        ["/settings set sso-client-id <client id>"],
        ["/settings set sso-client-secret", "leave out if it's a public client; it's asked for, hidden"],
        ["/settings set login sso", "optional: signing in starts with SSO"],
        ["/settings set sso-new-accounts yes", "optional: create an account at first SSO login. Otherwise add the user first, with the same username"],
      ],
    },
  ];
}

export function welcomeText(info: WelcomeInfo): string {
  const out = [`/dev/x ${info.version}: "everything is a file, including your coworkers"`];
  for (const s of sections(info)) {
    out.push("", s.title.toUpperCase());
    if (s.note) out.push(s.note);
    for (const [cmd, what] of s.commands) out.push(`  ${cmd}`, ...(what ? [`      ${what}`] : []));
  }
  out.push("", `What changed in each version: ${info.base}/changelog`, `Connect a bot or AI agent: ${info.base}/docs`, `Add slash commands with a plugin: ${info.base}/docs/plugins`, `Bring in email or another chat with a connector: ${info.base}/docs/connectors`);
  return out.join("\n") + "\n";
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; background: #101418; color: #d6dde4; font: 15px/1.55 "Cascadia Mono", Consolas, ui-monospace, Menlo, monospace; }
main { max-width: 820px; margin: 0 auto; padding: 48px 20px 64px; }
h1 { margin: 0; font-size: 30px; color: #7ee0a1; }
h2 { margin: 40px 0 4px; font-size: 17px; color: #7cc7ff; }
p { margin: 4px 0; color: #9aa7b3; }
ul { list-style: none; margin: 12px 0 0; padding: 0; }
li { margin: 0 0 14px; }
.cmd { display: flex; align-items: center; gap: 10px; background: #1a2027; border: 1px solid #2a333d; border-radius: 6px; padding: 8px 8px 8px 12px; }
code { flex: 1; min-width: 0; font: inherit; color: #f1f5f8; overflow-wrap: anywhere; }
button { font: inherit; font-size: 13px; color: #d6dde4; background: #2a333d; border: 0; border-radius: 4px; padding: 4px 10px; cursor: pointer; }
button:hover { background: #384450; }
button:focus-visible { outline: 2px solid #7cc7ff; }
a { color: #7cc7ff; }
pre { margin: 10px 0; padding: 10px 12px; overflow-x: auto; background: #1a2027; border: 1px solid #2a333d; border-radius: 6px; color: #f1f5f8; font: inherit; font-size: 14px; }
.log { list-style: disc; padding-left: 22px; }
.log code, p code { color: #7ee0a1; }
small { display: block; margin: 4px 0 0 13px; font-size: 13px; color: #9aa7b3; }
</style>
`;

export function welcomeHtml(info: WelcomeInfo): string {
  const body = sections(info)
    .map(
      (s) =>
        `<section><h2>${esc(s.title)}</h2>${s.note ? `<p>${esc(s.note)}</p>` : ""}<ul>` +
        s.commands
          .map(([cmd, what]) => `<li><div class="cmd"><code>${esc(cmd)}</code><button type="button">copy</button></div>${what ? `<small>${esc(what)}</small>` : ""}</li>`)
          .join("") +
        `</ul></section>`,
    )
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>/dev/x</title>
${STYLE}</head>
<body>
<main>
<h1>/dev/x</h1>
<p>Everything is a file, including your coworkers. Version ${esc(info.version)} · <a href="/webapp">Open the chat in this browser</a> · <a href="/changelog">What changed</a> · <a href="/docs">Bot docs</a> · <a href="/docs/plugins">Plugin docs</a> · <a href="/docs/connectors">Connector docs</a></p>
${body}
</main>
<script>
// navigator.clipboard only exists on https, and this page is plain http inside Pangolin.
for (const b of document.querySelectorAll("button")) b.onclick = () => {
  const r = document.createRange();
  r.selectNodeContents(b.previousElementSibling);
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(r);
  const ok = document.execCommand("copy");
  if (ok) s.removeAllRanges();
  b.textContent = ok ? "copied" : "press Ctrl+C";
  setTimeout(() => (b.textContent = "copy"), 1500);
};
</script>
</body>
</html>
`;
}

/** BOTS.md with this server's address filled in. */
export const docsText = (markdown: string, base: string): string => markdown.replaceAll("{{BASE}}", base).replaceAll("{{WS}}", base.replace(/^http/, "ws"));

/** Our own Markdown files as pages. They only use headings, lists, paragraphs, `code`, **bold** and ``` blocks, so that's all this knows. */
function markdownHtml(markdown: string, title: string, top = ""): string {
  const inline = (t: string) => esc(t)
      .split(/(`[^`]+`)/)
      .map((p, i) => (i % 2 ? `<code>${p.slice(1, -1)}</code>` : p))
      .join("")
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  const out: string[] = [];
  let list = false;
  let code: string[] | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith("```")) {
      if (list) out.push("</ul>");
      list = false;
      if (code) out.push(`<pre>${esc(code.join("\n"))}</pre>`);
      code = code ? null : [];
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    const item = line.startsWith("- ");
    if (item !== list && (item || line.trim())) {
      out.push(item ? '<ul class="log">' : "</ul>");
      list = item;
    }
    if (item) out.push(`<li>${inline(line.slice(2))}</li>`);
    else if (line.startsWith("### ")) out.push(`<h3>${inline(line.slice(4))}</h3>`);
    else if (line.startsWith("## ")) out.push(`<h2>${inline(line.slice(3))}</h2>`);
    else if (line.startsWith("# ")) out.push(`<h1>${inline(line.slice(2))}</h1>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push("</ul>");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
${STYLE}</head>
<body>
<main>
<p><a href="/">/dev/x</a></p>
${top}${out.join("\n")}
</main>
</body>
</html>
`;
}

export const changelogHtml = (markdown: string): string => markdownHtml(markdown, "/dev/x changelog");

const docsPath = (about: string) => (about === "bots" ? "/docs.md" : `/docs/${about}.md`);

/** The docs for bots, plugins or connectors, with a button that copies them as text: an AI outside Pangolin can't open this page. */
export const docsHtml = (markdown: string, about: "bots" | "plugins" | "connectors" = "bots"): string =>
  markdownHtml(
    markdown,
    `/dev/x for ${about}`,
    `<p>Give an AI this page's address, or <button type="button" id="copy">copy it all as text</button> if it can't reach this server. Plain text: <a href="${docsPath(about)}">${docsPath(about)}</a></p>
<textarea id="text" readonly hidden>${esc(markdown)}</textarea>
<script>
document.getElementById("copy").onclick = (e) => {
  const t = document.getElementById("text");
  t.hidden = false;
  t.select();
  const ok = document.execCommand("copy");
  t.hidden = ok;
  e.target.textContent = ok ? "copied" : "press Ctrl+C";
};
</script>
`,
  );
