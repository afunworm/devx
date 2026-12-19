// First sign-in inside an SSH window, for people whose SSH key isn't on an account yet: SSO (QR code, link) or
// username + password / invite code. It goes through the same HTTP API as the client, so the same limits apply.
import type { ServerChannel } from "ssh2";
import { MIN_PASSWORD, USERNAME_RE, type LoginResponse } from "@devx/protocol";

type Embed = typeof import("devx/embed");

/** Keys typed into a channel, one at a time, until `detach` hands the channel over to the chat. */
class Keys {
  private queue: string[] = [];
  private waiting: ((k: string | null) => void) | null = null;
  private pending: Promise<string | null> | null = null;
  private closed = false;
  private readonly onData = (d: Buffer) => {
    // Arrow keys and other escape sequences aren't text.
    for (const ch of d.toString("utf8").replace(/\x1b(\[[0-9;?]*[ -/]*[@-~]|O.|)/g, "")) this.push(ch);
  };
  private readonly onClose = () => {
    this.closed = true;
    this.waiting?.(null);
  };

  constructor(private readonly channel: ServerChannel) {
    channel.on("data", this.onData);
    channel.on("close", this.onClose);
    channel.on("end", this.onClose);
  }

  private push(ch: string) {
    if (this.waiting) this.waiting(ch);
    else if (this.queue.length < 4096) this.queue.push(ch);
  }

  /** The next key; null when the connection closed or on Ctrl+C / Ctrl+D. Asking again before it came returns the same promise. */
  next(): Promise<string | null> {
    this.pending ??= new Promise<string | null>((resolve) => {
      const done = (k: string | null) => {
        this.waiting = null;
        this.pending = null;
        resolve(k === "\x03" || k === "\x04" ? null : k);
      };
      if (this.queue.length) done(this.queue.shift()!);
      else if (this.closed) done(null);
      else this.waiting = done;
    });
    const p = this.pending;
    if (!this.waiting) this.pending = null;
    return p;
  }

  async line(prompt: string, hidden = false): Promise<string | null> {
    this.channel.write(prompt);
    let s = "";
    for (;;) {
      const k = await this.next();
      if (k === null) return null;
      if (k === "\r" || k === "\n") {
        this.channel.write("\r\n");
        return s;
      }
      if (k === "\x7f" || k === "\b") {
        if (s && !hidden) this.channel.write("\b \b");
        s = [...s].slice(0, -1).join("");
      } else if (k >= " " && s.length < 256) {
        s += k;
        if (!hidden) this.channel.write(k);
      }
    }
  }

  detach() {
    this.channel.off("data", this.onData);
    this.channel.off("close", this.onClose);
    this.channel.off("end", this.onClose);
    this.channel.pause();
  }
}

export interface SignInOptions {
  channel: ServerChannel;
  embed: Embed;
  serverUrl: string;
  size: { cols: number; rows: number };
  /** The name given to ssh (`ssh name@host`), offered as the username. */
  sshUser: string;
  deviceName: string;
  /** Fingerprint of the key this connection proved to own, if any: it can be linked to the account. */
  fingerprint: string | null;
  /** Sent with every API call. */
  headers: Record<string, string>;
}

/** Linux and macOS: creates a key where ssh looks for it, without questions (it still asks before replacing one). */
export const KEYGEN = `ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519`;

/** Returns the device token of the account signed in to, and whether to link the key; null if they gave up. */
export async function signIn(o: SignInOptions): Promise<{ token: string; linkKey: boolean } | null> {
  const { channel } = o;
  const say = (s: string) => channel.writable && channel.write(s.replace(/\r?\n/g, "\r\n") + "\r\n");
  const keys = new Keys(channel);
  const api = new o.embed.Api(o.serverUrl, undefined, o.headers);
  try {
    const title = "\x1b[2J\x1b[H\x1b[1m/dev/x\x1b[0m  ";
    say(`${title}${o.fingerprint ? "This SSH key isn't linked to an account yet. Sign in:" : "Sign in. (With an SSH key on this machine, once is enough: ssh-keygen -t ed25519)"}`);
    const info = await api.info();
    if (info.setup) {
      say("\nThis server is new: nobody has an account yet. Set it up with /dev/x or the web app first.\nThe setup code is in the server's log.\n\n  Enter  close");
      await keys.next();
      return null;
    }
    const quick = await withCode(info.sso);
    if (quick === "quit") return null;
    if (quick) return { token: quick.token, linkKey: false }; // just this once: that's what the code is for
    const done = (info.sso ? await sso() : null) ?? (await password(info.sso));
    if (!done) return null;
    say(`\n\x1b[1mSigned in as ${done.user.username}.\x1b[0m`);
    if (!o.fingerprint) return { token: done.token, linkKey: false };
    say(`\nLet this machine's SSH key straight in next time?\n  Enter  no, just this once (shared servers: others there may be able to use the key)\n  y      yes, link it to ${done.user.username} (your own machines)`);
    const k = await keys.next();
    if (k === null) {
      await new o.embed.Api(o.serverUrl, done.token).logout().catch(() => {});
      return null;
    }
    return { token: done.token, linkKey: k.toLowerCase() === "y" };
  } catch (err) {
    say(`\n${(err as Error).message}`);
    return null;
  } finally {
    keys.detach();
  }

  type Ok = Extract<LoginResponse, { status: "ok" }>;

  /** A code from /ssh. Null: they'd rather sign in the usual way. */
  async function withCode(hasSso: boolean): Promise<Ok | "quit" | null> {
    say(`\nQuickest: send /ssh in the chat, for example in the web app on your phone. It shows a code.\nNo code? Just press Enter for ${hasSso ? "SSO with a QR code, or a password" : "your username and password"}.\n`);
    for (let tries = 0; tries < 5; tries++) {
      const typed = await keys.line("Code: ");
      if (typed === null) return "quit";
      if (!typed.trim()) return null;
      if (typed.replace(/[^a-z0-9]/gi, "").length !== 8) {
        say("A code is 8 letters and digits, like ABCD-EFGH.");
        continue;
      }
      try {
        const r = await api.useSshCode(typed);
        if (r.status === "ok") return r;
      } catch (err) {
        say((err as Error).message);
      }
    }
    return "quit";
  }

  /** null = use a password instead. Throws when they gave up or it failed for good. */
  async function sso(): Promise<Ok | null> {
    let start;
    try {
      start = await api.ssoStart(o.deviceName);
    } catch (err) {
      say((err as Error).message);
      return null;
    }
    say(o.embed.signInPanel(start, o.size.cols, o.size.rows - 2));
    channel.write("Waiting for you to approve…  (p = password or invite code, Ctrl+C = quit)");
    const deadline = Date.now() + start.expiresIn * 1000;
    let interval = start.interval;
    while (Date.now() < deadline) {
      let timer: NodeJS.Timeout | undefined;
      const k = await Promise.race([keys.next(), new Promise<"tick">((r) => (timer = setTimeout(() => r("tick"), interval * 1000)))]);
      clearTimeout(timer);
      if (k === null) throw new Error("");
      if (k.toLowerCase() === "p") {
        say("\n");
        return null;
      }
      if (k !== "tick") continue;
      const r = await api.ssoPoll(start.handle);
      if (r.status === "ok") return say(""), r;
      interval = r.interval;
    }
    throw new Error("That took too long. Connect again for a new code.");
  }

  async function password(hasSso: boolean): Promise<Ok | null> {
    if (!hasSso) say("First time? Use your invite code as the password.");
    const suggested = USERNAME_RE.test(o.sshUser.toLowerCase()) ? o.sshUser.toLowerCase() : "";
    for (let tries = 0; tries < 3; tries++) {
      const typed = await keys.line(`Username${suggested ? ` [${suggested}]` : ""}: `);
      if (typed === null) return null;
      const username = typed.trim() || suggested;
      if (!username) continue;
      const secret = await keys.line("Password or invite code: ", true);
      if (secret === null) return null;
      if (!secret) continue;
      try {
        let res = await api.login({ username, secret, deviceName: o.deviceName });
        if (res.status === "set-password") {
          say("Invite code accepted. Choose your password.");
          let pw: string | null;
          for (;;) {
            pw = await keys.line(`New password (${MIN_PASSWORD}+ characters): `, true);
            if (pw === null) return null;
            if (pw.length < MIN_PASSWORD) say("Too short.");
            else {
              const again = await keys.line("Again: ", true);
              if (again === null) return null;
              if (again === pw) break;
              say("Didn't match, try again.");
            }
          }
          res = await api.login({ username, secret, newPassword: pw, deviceName: o.deviceName });
        }
        if (res.status === "ok") return res;
      } catch (err) {
        say((err as Error).message);
      }
    }
    return null;
  }
}
