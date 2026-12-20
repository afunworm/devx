// What the email connector says about itself: its settings and commands (CONNECTORS.md). Without any mail code, so the server can
// show it before the connector runs.
import type { Command, Setting } from "devx/connector";
import { guides } from "./guides.js";

export { guides };

const IMAP = ["gmail", "imap"];

export const settings: Setting[] = [
  { name: "provider", about: "where the mailbox is", required: true, choices: ["gmail", "microsoft365", "imap"] },
  { name: "address", about: "the mailbox's address", required: true, example: "support@acme.com" },
  { name: "password", about: "for Gmail an app password, not the normal one", required: true, secret: true, when: { provider: IMAP } },
  { name: "imap-host", about: "server for reading, with :port if it isn't 993", required: true, example: "mail.acme.com", when: { provider: ["imap"] } },
  { name: "smtp-host", about: "server for sending, with :port if it isn't 465", required: true, example: "mail.acme.com", when: { provider: ["imap"] } },
  { name: "login", about: "username, if it isn't the address", example: "support", when: { provider: ["imap"] } },
  { name: "tenant-id", about: "Entra: directory (tenant) ID", required: true, when: { provider: ["microsoft365"] } },
  { name: "client-id", about: "Entra: application (client) ID", required: true, when: { provider: ["microsoft365"] } },
  { name: "client-secret", about: "Entra: the secret's value, not its ID", required: true, secret: true, when: { provider: ["microsoft365"] } },
  { name: "sender-name", about: "the name people outside see", example: "Acme Support", when: { provider: IMAP } },
  { name: "signature", about: "below each email; {user} is who sent it, \\n a new line", example: "Regards, {user}\\nAcme Support" },
  { name: "mark-read", about: "when an email counts as read in the mailbox", choices: ["opened", "answered", "always", "never"], default: "opened" },
  { name: "follow-mailbox", about: "what you do with emails in the mailbox itself also happens here. all: archived, deleted or moved out of the inbox, back in it, read and unread. moved: not whether they're read", choices: ["all", "moved", "no"], default: "all" },
  { name: "days-back", about: "also bring in emails of the last days, up to 30", example: "3" },
  { name: "archive", about: "whether /archive also archives the emails in the mailbox; it does if this isn't set", choices: ["yes", "no"], default: "yes" },
];

export const commands = {
  reply: { where: "thread", sends: true, example: "Thanks, it's on its way", hint: "answer the sender" },
  replyall: { where: "thread", sends: true, example: "Thanks, all", hint: "answer everyone in it" },
  replyfile: { where: "thread", sends: true, file: true, optional: true, example: "Here it is", hint: "with the file you uploaded here" },
  forward: { where: "thread", sends: true, addressed: true, example: "tom@acme.com Can you check this?", hint: "its last email, with attachments" },
  recipients: { where: "thread", optional: true, example: "add tom@acme.com", hint: "who gets the replies: add, cc, remove, set" },
  compose: { where: "channel", sends: true, addressed: true, example: "jane@acme.com Subject | Your text", hint: "write a new email" },
  assign: { where: "thread", example: "@mary", hint: "who takes care of it, or: nobody" },
  pin: { where: "thread", hint: "keep it at the top" },
  unpin: { where: "thread", hint: "no longer at the top" },
  markread: { where: "thread", key: "F5", hint: "mark its emails as read in the mailbox" },
  markunread: { where: "thread", hint: "mark its latest email as unread there" },
  trash: { where: "thread", confirm: true, hint: "move its emails to the trash" },
  spam: { where: "thread", confirm: true, hint: "move its emails to the spam folder" },
} satisfies Record<string, Omit<Command, "run">>;

export const about = "mailboxes: Gmail, Microsoft 365, IMAP";
export const describe = { v: 1, about, settings, guides, opened: true, commands: Object.entries(commands).map(([name, c]) => ({ name, ...c })) };
