// Signing in to a server from inside the chat: which server, then SSO or a password. Only the steps; tui/SignIn.tsx shows them.
import { EventEmitter } from "node:events";
import { MIN_PASSWORD, normalizeUsername, serverSettings, type ServerSetting, type SettingName, USERNAME_RE, type LoginResponse, type ServerInfo } from "@devx/protocol";
import { Api, type ApiError } from "./api.js";
import { moveServer } from "./move.js";
import { signInPanel } from "./qr.js";
import { insideAddress, serverAddress } from "./servers.js";

type Step = "server" | "code" | "how" | "export" | "ready" | "busy" | "sso" | "username" | "password" | "new" | "again" | "setting";
export type SignedIn = Extract<LoginResponse, { status: "ok" }> & { serverUrl: string };

/** What a new server's admin is asked. The second part only with SSO. */
const ASK: SettingName[] = ["public-url", "upload-limit", "keep-files", "giphy-key", "sso-issuer"];
const ASK_SSO: SettingName[] = ["sso-client-id", "sso-client-secret", "sso-new-accounts", "login"];

export interface SignInOptions {
  /** Offered when no address is given. */
  suggested: string;
  /** Goes straight there. */
  address?: string;
  /** Waits for Enter first: an SSO sign-in shouldn't start because someone is just passing by. */
  wait?: boolean;
  /** Who was signed in there. */
  username?: string;
  deviceName: string;
  /** For tests: between tries while a server is moved. */
  waitMs?: number;
  /** Called with the address before anything is asked. True: no need to sign in, it's taken care of. */
  known?(serverUrl: string): boolean;
  makeApi?(serverUrl: string): Api;
}

export class SignInFlow extends EventEmitter<{ change: []; done: [SignedIn] }> {
  step: Step = "server";
  serverUrl = "";
  error = "";
  private info: ServerInfo | null = null;
  private api!: Api;
  private suggestion: string;
  private username = "";
  private secret = "";
  private chosen = "";
  private sso: Awaited<ReturnType<Api["ssoStart"]>> | null = null;
  /** Setting up a new server: the account is made, and these are still to ask. */
  private made: Extract<LoginResponse, { status: "ok" }> | null = null;
  private questions: SettingName[] = [];
  private current: ServerSetting[] = [];
  private notes: string[] = [];
  /** Taking over another server: its address, how far it is, and what came over. */
  private from = "";
  private moving = "";
  private moved = "";
  /** Counts what was started, so that something given up on can't finish later. */
  private run = 0;

  constructor(private readonly o: SignInOptions) {
    super();
    this.suggestion = o.address ?? o.suggested;
    if (o.address && o.wait) {
      this.serverUrl = serverAddress(o.address);
      this.step = "ready";
    } else if (o.address) void this.reach(o.address);
  }

  private to(step: Step, error = ""): void {
    this.step = step;
    this.error = error;
    this.emit("change");
  }

  cancel(): void {
    this.run++;
  }

  /** Does something slow. Null: it was given up on, or it failed (and `failed` is where that leads). */
  private async during<T>(failed: Step, f: () => Promise<T>): Promise<T | null> {
    const run = ++this.run;
    this.to("busy");
    try {
      const r = await f();
      return run === this.run ? r : null;
    } catch (err) {
      if (run === this.run) this.to(failed, (err as Error).message);
      return null;
    }
  }

  private async reach(typed: string): Promise<void> {
    this.suggestion = typed;
    const info = await this.during("server", async () => {
      this.serverUrl = serverAddress(typed);
      this.api = this.o.makeApi?.(this.serverUrl) ?? new Api(this.serverUrl);
      return this.api.info(6_000);
    });
    if (!info || this.o.known?.(this.serverUrl)) return;
    this.info = info;
    if (info.setup) return this.to("code");
    if (info.sso && info.login === "sso") return this.startSso();
    this.to("username");
  }

  private async startSso(): Promise<void> {
    const sso = await this.during("username", () => this.api.ssoStart(this.o.deviceName));
    if (!sso) return;
    this.sso = sso;
    this.to("sso");
    void this.poll(sso);
  }

  private async poll(sso: Awaited<ReturnType<Api["ssoStart"]>>): Promise<void> {
    const run = this.run;
    const until = Date.now() + sso.expiresIn * 1000;
    let wait = sso.interval;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, wait * 1000));
      if (run !== this.run) return;
      try {
        const r = await this.api.ssoPoll(sso.handle);
        if (run !== this.run) return;
        if (r.status === "ok") return this.finish(r);
        wait = r.interval;
      } catch (err) {
        if (run !== this.run) return;
        if ((err as ApiError).status) return this.to("username", (err as Error).message); // refused; without a status the network was gone
      }
    }
    this.to("ready", "That took too long. Press Enter for a new code.");
  }

  private async configure(r: Extract<LoginResponse, { status: "ok" }>): Promise<void> {
    this.made = r;
    this.secret = this.chosen = "";
    this.api = new Api(this.serverUrl, r.token);
    try {
      this.current = (await this.api.settings()).settings;
    } catch {
      return this.finish(r); // they're in /settings too
    }
    this.questions = [...ASK];
    this.to("setting");
  }

  /** Esc: no more questions. */
  skip(): boolean {
    if (!this.made || this.step !== "setting") return false;
    this.finish(this.made);
    return true;
  }

  private async move(code: string): Promise<void> {
    const progress = (t: string) => {
      this.moving = t;
      this.emit("change");
    };
    const r = await this.during("export", () => moveServer({ from: this.from, code, to: this.serverUrl, setupCode: this.secret, progress, ...(this.o.waitMs === undefined ? {} : { waitMs: this.o.waitMs }) }));
    this.moving = "";
    if (!r) return;
    this.secret = "";
    this.moved = [
      `Everything is here: ${r.people} people, ${r.conversations} conversations, ${r.messages} messages, ${r.files} files.`,
      ...(r.missing ? [`${r.missing} files were gone from the old server already.`] : []),
      ...(r.lost.length ? [`Set these again, they couldn't be read there: ${r.lost.join(", ")}.`] : []),
      "Sign in with the account you had there.",
    ].join("\n");
    const info = await this.during("server", () => this.api.info(6_000));
    if (!info) return;
    this.info = info;
    return info.sso && info.login === "sso" ? this.to("ready") : this.to("username");
  }

  private async answer(text: string): Promise<void> {
    const name = this.questions[0]!;
    if (text) {
      const saved = await this.during("setting", () => this.api.setSetting(name, text));
      if (!saved) return;
      this.notes = name === "login" || ASK_SSO.includes(name) || name === "sso-issuer" ? saved.notes.filter((n) => !/^SSO is off until/.test(n)) : saved.notes;
      if (name === "sso-issuer") this.questions.push(...ASK_SSO);
    } else this.notes = [];
    this.questions.shift();
    if (!this.questions.length) return this.finish(this.made!);
    this.to("setting");
  }

  private finish(r: Extract<LoginResponse, { status: "ok" }>): void {
    this.cancel();
    this.secret = this.chosen = "";
    this.emit("done", { ...r, serverUrl: this.serverUrl });
  }

  async submit(typed: string): Promise<void> {
    const text = typed.trim();
    switch (this.step) {
      case "busy":
        return;
      case "server":
        return this.reach(text || this.suggestion);
      case "ready":
        return this.reach(this.serverUrl);
      case "sso":
        this.run++;
        return this.to("username");
      case "code":
        if (!text) return;
        this.secret = text;
        if (await this.during("code", () => this.api.setup({ code: text }))) this.to("how");
        return;
      case "how":
        if (!text) return this.to("username");
        try {
          this.from = serverAddress(text);
        } catch (err) {
          return this.to("how", (err as Error).message);
        }
        return this.from === this.serverUrl ? this.to("how", "That's this new one. Type the address of the old one.") : this.to("export");
      case "export":
        return text ? this.move(text) : this.to("how");
      case "setting":
        return this.answer(text);
      case "username":
        this.username = text || this.username || this.o.username || "";
        if (!this.info?.setup) return this.to(this.username ? "password" : "username");
        this.username = normalizeUsername(this.username);
        return USERNAME_RE.test(this.username) ? this.to("new") : this.to("username", "2 to 32 characters: a-z, 0-9, and . _ - (not first)");
      case "password": {
        if (!typed && this.info?.sso) return this.startSso();
        if (!typed) return;
        this.secret = typed;
        const r = await this.during("username", () => this.api.login({ username: this.username, secret: typed, deviceName: this.o.deviceName }));
        if (r?.status === "ok") return this.finish(r);
        if (r) this.to("new");
        return;
      }
      case "new":
        if (typed.length < MIN_PASSWORD) return this.to("new", `Too short: at least ${MIN_PASSWORD} characters.`);
        this.chosen = typed;
        return this.to("again");
      case "again": {
        if (typed !== this.chosen) return this.to("new", "They weren't the same. Try again.");
        if (this.info?.setup) {
          const made = await this.during("code", () => this.api.setup({ code: this.secret, account: { username: this.username, password: typed, deviceName: this.o.deviceName }, address: this.serverUrl }));
          return made?.status === "ok" ? this.configure(made) : undefined;
        }
        const r = await this.during("username", () => this.api.login({ username: this.username, secret: this.secret, newPassword: typed, deviceName: this.o.deviceName }));
        if (r?.status === "ok") this.finish(r);
        else if (r) this.to("username", "That didn't work. Try again.");
      }
    }
  }

  /** What the input asks for. */
  get prompt(): { label: string; hidden: boolean; hint: string } {
    const who = this.username || this.o.username;
    switch (this.step) {
      case "server":
        return { label: "Server", hidden: false, hint: `${this.suggestion}   (Enter, or type another address)` };
      case "code":
        return { label: "Setup code", hidden: false, hint: "like ABCD-EFGH-JKLM" };
      case "how":
        return { label: "Import from", hidden: false, hint: "the old server's address   (just Enter: start empty)" };
      case "export":
        return { label: "Its code", hidden: false, hint: "from /export there   (just Enter: back)" };
      case "ready":
        return { label: "Sign in", hidden: false, hint: "press Enter" };
      case "busy":
        return { label: this.moving ? "Importing…" : "Connecting…", hidden: false, hint: "" };
      case "sso":
        return { label: "Waiting for you to approve", hidden: false, hint: "Enter: use a password or invite code instead" };
      case "username":
        return { label: "Username", hidden: false, hint: who ? `${who}   (Enter, or type another)` : "" };
      case "password":
        return { label: "Password", hidden: true, hint: `or your invite code${this.info?.sso ? "; just Enter: use SSO" : ""}` };
      case "new":
        return { label: "New password", hidden: true, hint: `${MIN_PASSWORD} characters or more` };
      case "setting": {
        const name = this.questions[0]!;
        const { secret, example } = serverSettings.find((s) => s.name === name)!;
        const now = this.current.find((s) => s.name === name)?.value;
        return { label: name, hidden: !!secret, hint: now ? `${now}   (Enter keeps it)` : `${example && `like ${example}   `}(Enter: none)` };
      }
      case "again":
        return { label: "Once more", hidden: true, hint: "the same password" };
    }
  }

  /** What the screen says. Lines may have terminal styles. */
  lines(cols: number, rows: number): string[] {
    const { step } = this;
    const at = this.serverUrl;
    const asked = step === "setting" ? serverSettings.find((s) => s.name === this.questions[0])! : null;
    const out = asked
      ? [`You're the admin of ${at}. A few settings:`, "", `${asked.name}: ${asked.about}`, "", "Enter: next. Esc: skip the rest. Later: /settings in the chat.", ...this.notes.flatMap((n) => ["", n])]
      : this.moving
        ? [`Importing ${this.from} into ${at}`, "", this.moving, "", "Leave this open. If it stops, do it again: what's there already isn't copied twice."]
        : this.moved && (step === "ready" || step === "username" || step === "password")
        ? this.moved.split("\n")
      : this.info?.setup && step !== "server"
        ? [
            `${at} is new: nobody has an account there yet.`,
            "",
            ...(step === "code"
              ? ["To make you its admin, it needs the setup code from its log:", "", "  docker logs devx_server", "  (in Dokploy: the app's Logs tab)"]
              : step === "how"
                ? ["The code is right.", "", "Moving from devchat, or from another /dev/x server? Type its address: everything comes over.", "Accounts, messages, files, settings, bots, plugins and connectors.", "", "Nothing to bring? Just press Enter."]
              : step === "export"
                ? [`In the chat on ${this.from}, an admin sends:`, "", "  /export yes", "", "It shows a code. From then on that server is read-only, so nothing gets lost."]
              : step === "username"
                ? ["Choose your username. You'll be the admin."]
                : [`Choose a password for ${this.username}.`]),
          ]
        : step === "server"
        ? ["Add a server", "", "Its address, like devx.internal or https://chat.example.com"]
        : step === "ready"
          ? [`You're signed out of ${at}`]
          : step === "sso" && this.sso
            ? signInPanel(this.sso, cols, rows - 4).split("\n")
            : step === "new" || step === "again"
              ? ["Your invite code is right. Choose a password."]
              : [`Sign in to ${at}`, ...(step === "username" ? ["", "First time? Your invite code is your password."] : [])];
    if (at.startsWith("http://") && !insideAddress(new URL(at).hostname) && ["code", "username", "password", "new", "again", "sso"].includes(step))
      out.push("", "⚠ This address is public and not encrypted (http): others on the way can read your password and messages.");
    if (this.error) out.push("", `✗ ${this.error}`);
    return out;
  }
}
