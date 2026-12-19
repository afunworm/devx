// SSH-native mode: `ssh -p 1122 devx.internal` opens the chat with nothing installed.
// Identity = the SSH public key (added with `devx keys add`, or at the first sign-in here).
// A connection without a known key gets the sign-in screen (signin.ts) and nothing else until it has signed in.
// Each session gets a short-lived device token and runs the same UI as the client, over the SSH channel.
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import ssh2 from "ssh2";
import type { PublicKeyAuthContext, ServerChannel } from "ssh2";
import type { SshKey } from "@devx/protocol";
import { decrypt, encrypt } from "./key.js";
import { signIn } from "./signin.js";
import { fingerprintOf } from "./sshkeys.js";
import { StoreError, type Store, type UserRecord } from "./store.js";

/** Connections that may sit at the sign-in screen at once, and for how long. */
const MAX_SIGN_INS = 20;
const SIGN_IN_MS = 16 * 60_000;
const METHODS: ("publickey" | "keyboard-interactive")[] = ["publickey", "keyboard-interactive"];

export interface SshOptions {
  store: Store;
  port: number;
  host: string;
  key: Buffer;
  /** Where the chat UI connects (this server, over loopback). */
  serverUrl: string;
  /** What users' browsers can reach, for file links. */
  linkBase: string | (() => string);
  log: (m: string) => void;
  keyAdded?: (userId: number, key: SshKey) => void;
  /** See App.headersFor. */
  headersFor?: (ip: string) => Record<string, string>;
}

/** It can change while the server runs (/settings). */
const linkBase = (o: SshOptions): string => (typeof o.linkBase === "string" ? o.linkBase : o.linkBase());

/** Loads the host key, creating it on first start (keep it: clients remember it). */
function hostKey(store: Store, key: Buffer, log: (m: string) => void): string {
  const saved = store.getSetting("ssh-host-key");
  const known = saved && typeof saved !== "string" ? decrypt(key, "server ssh-host-key", saved) : null;
  if (known) return known;
  const { private: priv, public: pub } = ssh2.utils.generateKeyPairSync("ed25519", { comment: "devx host key" });
  store.setSetting("ssh-host-key", encrypt(key, "server ssh-host-key", priv));
  store.setSetting("ssh-host-pub", pub);
  log("ssh: created the host key");
  return priv;
}

/** The pieces of a TTY that Ink needs, backed by an SSH channel. */
function terminalFor(channel: ServerChannel, size: { cols: number; rows: number }) {
  // No kernel pty here, so do its output job: \n → \r\n.
  const stdout = new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      const s = chunk.toString().replace(/\r?\n/g, "\r\n");
      if (!channel.writable) return cb();
      // Done once the client has room for it, so a GIF can't pile up; or when the connection closes.
      const done = () => {
        channel.off("close", done);
        cb();
      };
      channel.once("close", done);
      channel.write(s, done);
    },
  }) as Writable & { isTTY: boolean; columns: number; rows: number; getColorDepth(): number; hasColors(): boolean };
  stdout.setMaxListeners(50);
  channel.setMaxListeners(50);
  stdout.isTTY = true;
  stdout.columns = size.cols;
  stdout.rows = size.rows;
  stdout.getColorDepth = () => 24;
  stdout.hasColors = () => true;

  const stdin = channel as unknown as NodeJS.ReadStream & EventEmitter;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });

  const resize = (cols: number, rows: number) => {
    stdout.columns = cols;
    stdout.rows = rows;
    stdout.emit("resize");
  };
  return { stdin, stdout: stdout as unknown as NodeJS.WriteStream, resize };
}

export async function startSsh(o: SshOptions): Promise<{ port: number; close(): void }> {
  // Ink colors: this process's own stdout may not be a terminal (Docker), but SSH clients are.
  process.env.FORCE_COLOR ??= "3";
  const embed = await import("devx/embed");
  const { runChat } = embed;
  let signingIn = 0;

  /** The signature proves the client holds the private key. */
  const verified = (algo: string, publicKey: string, ctx: PublicKeyAuthContext): boolean => {
    const parsed = ssh2.utils.parseKey(`${algo} ${publicKey}`);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    return !!key && !(key instanceof Error) && key.verify(ctx.blob!, ctx.signature!, ctx.hashAlgo) === true;
  };

  const server = new ssh2.Server({ hostKeys: [hostKey(o.store, o.key, o.log)], ident: "devx" }, (conn, info) => {
    let user: UserRecord | null = null;
    /** Whether the sessions of this connection began with SSO: now, or when the key was added. */
    let ssoVerified = false;
    let keyId = 0;
    const from = info.ip;

    let sshUser = "";
    /** An unknown key whose private half the client proved to hold. */
    let newKey: { algo: string; publicKey: string; fingerprint: string } | null = null;

    // The client offers its keys one by one; a known one signs in. The first unknown one is asked to sign, to prove that
    // the client holds its private half, and is then turned down so that the client goes on to its other keys. Out of
    // keys, clients try keyboard-interactive: that lets them in without questions, but to the sign-in screen only.
    conn.on("authentication", (ctx) => {
      sshUser = ctx.username;
      if (ctx.method === "keyboard-interactive") return ctx.accept();
      if (ctx.method !== "publickey") return ctx.reject(METHODS);
      const fingerprint = fingerprintOf(ctx.key.data);
      const found = o.store.findSshKey(fingerprint);
      if (!found) {
        if (newKey) return ctx.reject(METHODS);
        if (!ctx.signature) return ctx.accept(); // "would this key do?" Yes: now the client signs
        const publicKey = ctx.key.data.toString("base64");
        if (verified(ctx.key.algo, publicKey, ctx)) newKey = { algo: ctx.key.algo, publicKey, fingerprint };
        return ctx.reject(METHODS);
      }
      if (found.algo !== ctx.key.algo) return ctx.reject(METHODS);
      if (ctx.signature) {
        if (!verified(found.algo, found.publicKey, ctx)) return ctx.reject(METHODS);
        user = found.user;
        keyId = found.keyId;
        ssoVerified = found.ssoVerified;
      }
      // Without a signature the client is only asking whether the key would do: say yes.
      ctx.accept();
    });

    conn.on("ready", () => {
      let signInOver = () => {};
      if (user) {
        o.store.touchSshKey(keyId);
        o.log(`ssh: ${user.username} connected from ${from}`);
      } else {
        if (signingIn >= MAX_SIGN_INS) {
          o.log(`ssh: too many sign-ins in progress, refused ${from}`);
          return conn.end();
        }
        signingIn++;
        const timer = setTimeout(() => conn.end(), SIGN_IN_MS);
        signInOver = () => {
          signInOver = () => {};
          clearTimeout(timer);
          signingIn--;
        };
        conn.on("close", () => signInOver());
        o.log(`ssh: sign-in screen for ${from}${newKey ? ` (${newKey.fingerprint})` : " (no key)"}`);
      }

      /** The sign-in screen. Returns the account, or null if they gave up. */
      const firstSignIn = async (channel: ServerChannel, size: { cols: number; rows: number }): Promise<UserRecord | null> => {
        const r = await signIn({ channel, embed, headers: o.headersFor?.(from) ?? {}, serverUrl: o.serverUrl, size, sshUser, deviceName: `ssh ${from}`, fingerprint: newKey?.fingerprint ?? null });
        const auth = r && o.store.authenticate(r.token);
        if (!r || !auth) return null;
        ssoVerified = auth.ssoVerified;
        o.store.deleteDevice(auth.deviceId); // the session below gets its own, temporary one
        if (r.linkKey && newKey) {
          try {
            const key = o.store.addSshKey(auth.user.id, { ...newKey, name: `${sshUser || "ssh"} from ${from}`.slice(0, 100) }, auth.ssoVerified);
            o.log(`ssh: key linked: ${auth.user.username} ${key.fingerprint}`);
            o.keyAdded?.(auth.user.id, key);
          } catch (err) {
            if (!(err instanceof StoreError)) throw err;
            o.log(`ssh: key not linked for ${auth.user.username}: ${err.message}`);
          }
        }
        signInOver();
        o.log(`ssh: ${auth.user.username} signed in from ${from}`);
        return o.store.getUserById(auth.user.id);
      };

      conn.on("session", (acceptSession) => {
        const session = acceptSession();
        let pty: { cols: number; rows: number; term: string } | null = null;
        let resize: ((c: number, r: number) => void) | null = null;

        session.on("pty", (accept, _reject, i) => {
          pty = { cols: i.cols || 80, rows: i.rows || 24, term: i.term || "xterm-256color" };
          accept?.();
        });
        session.on("window-change", (accept, _reject, i) => {
          if (pty) {
            pty.cols = i.cols;
            pty.rows = i.rows;
          }
          resize?.(i.cols, i.rows);
          accept?.();
        });
        session.on("env", (accept) => accept?.());
        session.on("exec", (accept) => {
          const ch = accept();
          ch.write("/dev/x over SSH is interactive. Connect without a command: ssh -t -p <port> <host>\r\n");
          ch.exit(1);
          ch.end();
        });
        session.on("shell", (accept) => {
          const channel = accept();
          if (!pty) {
            channel.write("/dev/x needs a terminal. Use: ssh -t -p <port> <host>\r\n");
            channel.exit(1);
            channel.end();
            return;
          }
          void open(channel, pty).catch((err: unknown) => {
            o.log(`ssh: error for ${from}: ${(err as Error).stack ?? err}`);
            conn.end();
          });
        });

        const open = async (channel: ServerChannel, size: { cols: number; rows: number; term: string }) => {
          const me = user ?? (await firstSignIn(channel, size));
          if (!me) {
            if (channel.writable) {
              channel.write("\r\nbye 👋\r\n");
              channel.exit(1);
              channel.end();
            }
            return;
          }
          user = me;
          const term = terminalFor(channel, size);
          resize = term.resize;
          // A device token just for this session, deleted when it ends.
          const { token, deviceId } = o.store.createDevice(me.id, `ssh ${from}`, { ephemeral: true, ssoVerified });
          const ac = new AbortController();
          channel.on("close", () => ac.abort());
          if (channel.destroyed) ac.abort();
          runChat({
            serverUrl: o.serverUrl,
            token,
            linkBase: linkBase(o),
            stdin: term.stdin,
            stdout: term.stdout,
            notifications: "bell",
            images: "auto",
            term: size.term,
            localFiles: false,
            clipboard: false,
            remote: true,
            patchConsole: false,
            signal: ac.signal,
          })
            .catch((err: unknown) => o.log(`ssh: session error for ${me.username}: ${(err as Error).stack ?? err}`))
            .finally(() => {
              o.store.deleteDevice(deviceId);
              if (channel.writable) {
                channel.write("\x1b[?25h\r\nbye 👋\r\n");
                channel.exit(0);
                channel.end();
              }
            });
        };
      });
    });

    conn.on("error", (err) => o.log(`ssh: connection error from ${from}: ${err.message}`));
    conn.on("close", () => {
      if (user) o.log(`ssh: ${user.username} disconnected`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return { port: (server.address() as { port: number }).port, close: () => server.close() };
}
