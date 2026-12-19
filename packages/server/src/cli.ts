#!/usr/bin/env node
// The way back in when no admin can sign in. Everything else about accounts, bots and plugins is in the chat.
// It opens the same SQLite file as the running server (safe: WAL mode).
//   docker exec -it devx_server devx-admin recover mary
import { normalizeUsername } from "@devx/protocol";
import { dbPath, loadConfig } from "./config.js";
import { Store } from "./store.js";

const HELP = `devx-admin recover <username>

Makes them an admin and gives them a new invite code. It signs out their devices and removes their SSH keys.
Everything else is in the chat, for admins: /users help, /bots help, /plugins help.`;

/** What to print, and whether it worked. */
export function recover(store: Store, typed: string | undefined): { ok: boolean; text: string } {
  if (!store.hasPeople()) return { ok: false, text: "Nobody has an account here yet. Add this server in /dev/x: it asks for the setup code, which is in the server's log." };
  const user = typed ? store.getUserByName(normalizeUsername(typed)) : undefined;
  if (!user || user.bot) {
    const names = store.listUsers().filter((u) => !u.bot).map((u) => `${u.username}${u.isAdmin ? " (admin)" : ""}`);
    return { ok: false, text: `${!typed ? "Who? devx-admin recover <username>" : user ? `${user.username} is a bot` : `No user named ${typed}`}\nAccounts: ${names.join(", ")}` };
  }
  store.setAdmin(user.id, true);
  const invite = store.resetUser(user.id);
  return {
    ok: true,
    text: `${user.username} is an admin. Their devices were signed out and their SSH keys removed.

  Invite code:  ${invite}   (works once, for 7 days)

Sign in with /dev/x as ${user.username}, with that code as the password. If it starts with SSO, press Enter first.`,
  };
}

if (import.meta.main ?? /(cli\.js|devx-admin)$/.test(process.argv[1] ?? "")) {
  const [cmd, name] = process.argv.slice(2);
  if (cmd !== "recover") {
    console.log(!cmd || /^(-h|(--)?help)$/.test(cmd) ? HELP : `“${cmd}” is in the chat now.\n\n${HELP}`);
    process.exit(!cmd || /help|-h/.test(cmd) ? 0 : 1);
  }
  const store = new Store(dbPath(loadConfig()));
  const { ok, text } = recover(store, name);
  store.close();
  console.log(text);
  process.exitCode = ok ? 0 : 1;
}
