// Every server at once: a connection and a ChatModel for each. The models know nothing of each other, so whatever is typed
// (commands, plugins, /post, admin things) only ever reaches the server whose conversation is open.
import { EventEmitter } from "node:events";
import type { Conversation, SavedServer } from "@devx/protocol";
import { Api } from "./api.js";
import { loadConfig, saveConfig, type ClientConfig } from "./config.js";
import { Connection } from "./connection.js";
import { ChatModel, clientText, type ModelDeps, type ServerBook } from "./model.js";
import { people } from "./people.js";
import { findServer, hostOf, knownServers, nameOf, putLogin, removeServer, renameServer, serverAddress } from "./servers.js";
import { SignInFlow, type SignedIn } from "./signin.js";
import { cleanList, described, localList, merge, type SyncState } from "./sync.js";
import { ThemeSchema, type Theme } from "@devx/protocol";
import { DEFAULT_THEME, isTheme, THEMES } from "./themes.js";

export interface Session {
  serverUrl: string;
  name: string;
  username?: string;
  /** Null: signed out. */
  chat: { api: Api; model: ChatModel; conn: Connection; linkBase: string } | null;
  /** What's in the input there, and what ↑ brings back: none of it may end up on another server. */
  draft: string;
  sent: string[];
}

export interface HubOptions {
  /** SSH mode: this server and no other. Nothing is read from or written to the config file. */
  only?: { serverUrl: string; token: string; linkBase?: string };
  notify: ModelDeps["notify"];
  model: Pick<ModelDeps, "localFiles" | "clipboard" | "readClipboardImage" | "downloadGiphy" | "version" | "downloadedFrom" | "device">;
  deviceName?: string;
  /** Offered as the first server's address. */
  suggested?: string;
}

const unreadIn = (s: Session): number => s.chat?.model.convs.reduce((n, c) => n + (c.notify === "mute" ? 0 : c.unread), 0) ?? 0;

export class Hub extends EventEmitter<{ change: []; quit: [] }> {
  sessions: Session[] = [];
  active: Session | null = null;
  /** The sidebar shows every server, or the open one. */
  all = true;
  theme: string | undefined;
  /** Of a theme that isn't built in (see ClientConfig). */
  private themeColors: ClientConfig["themeColors"];
  /** On screen instead of a conversation. */
  signIn: SignInFlow | null = null;
  private closed = false;
  /** Servers that /servers yes adds, from the list on `home`. */
  private offered: { home: string; servers: SavedServer[] } | null = null;
  /** Just signed in to: does it keep a list for this new computer? */
  private fresh: string | null = null;
  private syncing: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: HubOptions) {
    super();
  }

  readonly unread = unreadIn;
  get several(): boolean {
    return this.sessions.length > 1;
  }
  /** Those in the sidebar. */
  get shown(): Session[] {
    return this.all ? this.sessions : this.sessions.filter((s) => s === this.active);
  }

  /** `signIn`: opens that screen, with this address if it isn't empty. */
  start(signIn?: string): void {
    const { only } = this.o;
    if (only) {
      this.active = this.add(only.serverUrl);
      return this.connect(this.active, only.token, only.linkBase);
    }
    const cfg = loadConfig();
    this.all = cfg.allServers ?? true;
    const colors = ThemeSchema.safeParse(cfg.themeColors?.theme);
    this.themeColors = colors.success ? { from: cfg.themeColors!.from, theme: colors.data } : undefined;
    this.theme = cfg.theme && (this.themeColors || isTheme(cfg.theme)) ? cfg.theme : undefined;
    const logins = knownServers(cfg);
    for (const l of logins) this.add(l.serverUrl, l.username);
    this.active = this.sessions.find((s) => s.serverUrl === cfg.lastServer) ?? this.sessions[0] ?? null;
    logins.forEach((l, i) => l.token && this.connect(this.sessions[i]!, l.token));
    if (signIn !== undefined || !this.active) this.openSignIn(signIn);
    else if (!this.active.chat) this.openSignIn(this.active.serverUrl, true);
  }

  close(): void {
    this.closed = true;
    this.signIn?.cancel();
    for (const s of this.sessions) s.chat?.conn.close();
  }

  private save(change: (cfg: ClientConfig) => ClientConfig): void {
    if (!this.o.only) saveConfig(change(loadConfig()));
  }
  private changed = () => void (this.closed || this.emit("change"));

  private add(serverUrl: string, username?: string): Session {
    const s: Session = { serverUrl: new URL(serverUrl).origin, name: this.o.only ? hostOf(serverUrl) : nameOf(loadConfig(), serverUrl), username, chat: null, draft: "", sent: [] };
    this.sessions.push(s);
    return s;
  }

  private connect(s: Session, token: string, linkBase = s.serverUrl): void {
    s.chat?.conn.close();
    const api = new Api(s.serverUrl, token);
    const conn = new Connection(s.serverUrl, token);
    const model = new ChatModel({
      ...this.o.model,
      api,
      serverUrl: s.serverUrl,
      send: (m) => conn.send(m),
      notify: (title, body) => this.o.notify(this.several ? `${s.name} · ${title}` : title, body),
      servers: this.o.only ? undefined : this.book,
      setTheme: this.o.only ? undefined : (name, colors) => this.setTheme(name, colors, s.serverUrl),
    });
    model.looking = s === this.active && !this.signIn;
    s.chat = { api, model, conn, linkBase };
    conn.on("message", (m) => {
      model.handleServer(m);
      if (m.type === "hello") s.username = m.user.username;
      if (this.o.only) return;
      if (m.type === "hello") void this.look(s);
      // Before there was more than one, the theme was kept on the server: the open one's is where this device starts.
      if (!this.theme && m.type === "hello" && s === this.active) this.setTheme(model.theme, model.colors, s.serverUrl);
      else if (this.theme) model.theme = this.theme;
      // Its maker changed it. If it was deleted there, this device keeps it.
      const now = (m.type === "hello" || m.type === "themes") && this.themeColors?.from === s.serverUrl ? model.themes.find((t) => t.name === this.theme)?.theme : undefined;
      if (now && JSON.stringify(now) !== JSON.stringify(this.themeColors!.theme)) this.setTheme(this.theme!, now, s.serverUrl);
    });
    conn.on("state", (state, detail) => {
      if (state === "signed-out" && !this.o.only && s.chat?.conn === conn) {
        s.chat = null;
        if (s === this.active && !this.signIn) this.openSignIn(s.serverUrl, true);
        return this.changed();
      }
      model.setConn(state, detail);
    });
    model.on("change", this.changed);
    model.on("quit", () => this.emit("quit"));
    conn.start();
  }

  /** For the screen: this device's theme, or in SSH mode the person's. */
  get colors(): Theme {
    if (this.theme) return this.themeColors?.theme ?? THEMES[this.theme] ?? THEMES[DEFAULT_THEME]!;
    return this.active?.chat?.model.colors ?? THEMES[DEFAULT_THEME]!;
  }

  /** `from`: the server that says what it looks like. */
  setTheme(name: string, colors: Theme, from: string): void {
    this.theme = name;
    this.themeColors = colors === THEMES[name] ? undefined : { from, theme: colors };
    for (const s of this.sessions) if (s.chat) s.chat.model.theme = name;
    this.save((c) => ({ ...c, theme: name, themeColors: this.themeColors }));
    this.changed();
  }

  // ------------------------------------------------------------- where you are

  /** Goes to a server, and there to a conversation. */
  activate(s: Session, conversationId?: number): void {
    const was = this.active;
    this.closeSignIn();
    if (was !== s) {
      was?.chat?.model.cancelAsking();
      was?.chat?.model.setLooking(false);
      this.active = s;
      this.save((c) => ({ ...c, lastServer: s.serverUrl }));
    }
    if (!s.chat) this.openSignIn(s.serverUrl, true);
    else {
      if (conversationId !== undefined) s.chat.model.open(conversationId);
      s.chat.model.setLooking(true);
    }
    this.changed();
  }

  /** /servers next, usually on F10. */
  next(step = 1): void {
    if (!this.sessions.length) return;
    const at = this.active ? this.sessions.indexOf(this.active) : -1;
    if (this.several || this.signIn) this.activate(this.sessions[(at + step + this.sessions.length) % this.sessions.length]!);
  }

  /** /servers all, usually on F12. */
  toggleAll(): void {
    if (this.o.only) return;
    this.all = !this.all;
    this.save((c) => ({ ...c, allServers: this.all }));
    this.changed();
  }

  /** The conversations in the sidebar, in its order: their numbers are for Alt+1…9. */
  order(): { session: Session; c: Conversation }[] {
    return this.shown.flatMap((session) => (session.chat?.model.convs ?? []).map((c) => ({ session, c })));
  }
  /** Tab. */
  cycle(step: number): void {
    const list = this.order();
    if (!list.length) return;
    const at = list.findIndex((x) => x.session === this.active && x.c.id === this.active.chat?.model.current);
    this.goTo(at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length);
  }
  /**
   * Tab where people are in view: also goes to the ones you have no private chat with yet. Those are only returned, to be picked
   * with Enter: opening a chat makes it, and nobody should get an empty one because someone pressed Tab.
   */
  cycleAll(step: number, from: { session: Session; name: string } | null): { session: Session; name: string } | null {
    const ring = this.shown.flatMap((session): { session: Session; id?: number; name?: string }[] => {
      const model = session.chat?.model;
      return model ? [...model.convs.map((c) => ({ session, id: c.id })), ...people(model).filter((p) => !p.dm).map((p) => ({ session, name: p.name }))] : [];
    });
    if (!ring.length) return null;
    const at = ring.findIndex((x) => (from ? x.session === from.session && x.name === from.name : x.session === this.active && x.id !== undefined && x.id === this.active.chat?.model.current));
    const x = ring[at < 0 ? (step > 0 ? 0 : ring.length - 1) : (at + step + ring.length) % ring.length]!;
    if (x.name !== undefined) return { session: x.session, name: x.name };
    this.activate(x.session, x.id);
    return null;
  }
  goTo(index: number): void {
    const x = this.order()[index];
    if (x) this.activate(x.session, x.c.id);
  }

  setAway(away: boolean): void {
    for (const s of this.sessions) s.chat?.model.setAway(away);
  }

  /** This client, for the line at the bottom: "v1.7.0 from devx.internal". Empty over SSH, where it's the server's. */
  get client(): string {
    return this.o.model.version ? `v${clientText(this.o.model)}` : "";
  }

  /** The newest client that one of the servers offers. */
  update(): { from: string; to: string; serverUrl: string } | null {
    const all = this.sessions.flatMap((s) => (s.chat?.model.update ? [{ ...s.chat.model.update, serverUrl: s.serverUrl }] : []));
    return all.sort((a, b) => b.to.localeCompare(a.to, "en", { numeric: true }))[0] ?? null;
  }

  // ------------------------------------------------------------------ signing in

  private closeSignIn(): void {
    this.signIn?.cancel();
    this.signIn = null;
  }

  /** No address: asks for one. `wait`: only after Enter. */
  openSignIn(address = "", wait = false, again = false): void {
    this.closeSignIn();
    this.active?.chat?.model.cancelAsking();
    const has = (url: string) => this.sessions.find((s) => s.serverUrl === url);
    const there = address ? has(new URL(serverAddress(address)).origin) : undefined;
    if (there?.chat && !again) return this.activate(there);
    const flow = new SignInFlow({
      suggested: this.sessions.length ? "" : (this.o.suggested ?? ""),
      address: address || undefined,
      wait,
      username: there?.username,
      deviceName: this.o.deviceName ?? "terminal",
      // Adding one you're signed in to just goes there.
      known: (url) => {
        const s = has(url);
        if (!s?.chat || again) return false;
        this.activate(s);
        return true;
      },
    });
    flow.on("change", this.changed);
    flow.on("done", (r) => this.signedIn(r));
    this.signIn = flow;
    this.active?.chat?.model.setLooking(false);
    this.changed();
  }

  /** Esc. Goes back to where you were, or to a server you're signed in to. */
  cancelSignIn(): void {
    const s = this.active?.chat ? this.active : this.sessions.find((x) => x.chat);
    if (!s) return; // there's nowhere else
    this.activate(s);
  }

  private signedIn(r: SignedIn): void {
    const url = new URL(r.serverUrl).origin;
    const old = knownServers(loadConfig()).find((s) => new URL(s.serverUrl).origin === url)?.token;
    this.save((c) => putLogin(c, { serverUrl: url, token: r.token, username: r.user.username, deviceId: r.deviceId }));
    const s = this.sessions.find((x) => x.serverUrl === url) ?? this.add(url);
    s.username = r.user.username;
    this.closeSignIn();
    this.fresh = url;
    this.connect(s, r.token);
    this.activate(s);
    void this.sync().catch(() => {}); // it's in the list now
    // This device's login before this one mustn't linger in the device list.
    if (old) void new Api(url, old).logout().catch(() => {});
  }

  // --------------------------------------------------------------- /servers sync

  /** A server just connected. */
  private async look(s: Session): Promise<void> {
    const { sync } = loadConfig();
    const fresh = this.fresh === s.serverUrl;
    if (fresh) this.fresh = null;
    const model = s.chat?.model;
    try {
      if (sync?.serverUrl === s.serverUrl) {
        const r = await this.sync();
        if (r === "gone") model?.say(`Your list of servers on ${s.name} was deleted, so it isn't synced anymore. This computer keeps its own.`);
        else if (r?.offer.length) model?.say(this.offerText(s.serverUrl, r.offer));
      } else if (fresh && !sync) {
        const { servers } = await s.chat!.api.savedServers();
        const here = localList(loadConfig(), s.serverUrl);
        const offer = cleanList(servers).filter((x) => x.serverUrl !== s.serverUrl && !here.some((l) => l.serverUrl === x.serverUrl));
        if (offer.length) model?.say(this.offerText(s.serverUrl, offer));
      }
    } catch {
      /* unreachable, or too old: the next time */
    }
  }

  private offerText(home: string, servers: SavedServer[]): string {
    this.offered = { home, servers };
    const one = servers.length === 1;
    return [
      `Your list on ${nameOf(loadConfig(), home)} has ${one ? "a server" : `${servers.length} servers`} that this computer doesn't:`,
      ...servers.map((s) => `  ${described(s)}`),
      `Add ${one ? "it" : "them"}: /servers yes. You sign in to each once.`,
    ].join("\n");
  }

  private takeOffered(): string {
    const { offered } = this;
    this.offered = null;
    if (!offered) return "Nothing to confirm. See /servers help";
    const added: string[] = [];
    this.save((c) => {
      for (const s of offered.servers) {
        if (knownServers(c).some((k) => new URL(k.serverUrl).origin === s.serverUrl)) continue;
        c = putLogin(c, { serverUrl: s.serverUrl });
        try {
          if (s.name) c = renameServer(c, s.serverUrl, s.name);
        } catch {
          /* another one is called that here */
        }
        added.push(s.serverUrl);
      }
      // They're on both sides from this moment, so removing one right away counts as that.
      const sync = c.sync ?? { serverUrl: offered.home, known: [], apart: [] };
      if (sync.serverUrl !== offered.home) return c;
      const known = [...sync.known.filter((k) => !added.includes(k.serverUrl)), ...localList(c, offered.home).filter((l) => added.includes(l.serverUrl))];
      return { ...c, sync: { ...sync, known, apart: sync.apart.filter((u) => !added.includes(u)) } };
    });
    for (const url of added) if (!this.sessions.some((x) => x.serverUrl === url)) this.add(url);
    void this.sync().catch(() => {});
    this.changed();
    return `Added ${added.map((u) => nameOf(loadConfig(), u)).join(", ") || "nothing new"}. /servers next goes to the next one, to sign in. From now on this computer's list is synced with ${nameOf(loadConfig(), offered.home)} too.`;
  }

  /** One at a time. Null: it's off, or that server isn't connected. "gone": the list was deleted there. */
  private sync(first = false): Promise<{ offer: SavedServer[]; list: SavedServer[] } | "gone" | null> {
    const run = async () => {
      if (this.closed) return null;
      const state = loadConfig().sync;
      const api = this.sessions.find((s) => s.serverUrl === state?.serverUrl)?.chat?.api;
      if (!state || !api) return null;
      const { servers } = await api.savedServers();
      const same = (a: SyncState | undefined) => a?.serverUrl === state.serverUrl;
      if (this.closed) return null;
      if (!servers && !first) {
        this.save((c) => (same(c.sync) ? { ...c, sync: undefined } : c));
        return "gone" as const;
      }
      const r = merge(localList(loadConfig(), state.serverUrl), cleanList(servers), state);
      if (r.push || !servers) await api.saveServers(r.list);
      if (this.closed) return null; // the next start finds the same
      this.save((c) => (same(c.sync) ? { ...c, sync: r.state } : c));
      return r;
    };
    const next = this.syncing.then(run, run);
    this.syncing = next.catch(() => {});
    return next;
  }

  private async syncCommand(typed: string): Promise<string> {
    const { sync } = loadConfig();
    const called = (url: string) => nameOf(loadConfig(), url);
    const what = typed.toLowerCase();
    if (what === "off" || what === "delete") {
      if (!sync) return "Your list of servers isn't synced.";
      if (what === "delete") {
        const api = this.sessions.find((s) => s.serverUrl === sync.serverUrl)?.chat?.api;
        if (!api) throw new Error(`Sign in to ${called(sync.serverUrl)} first: the list is there.`);
        await api.saveServers(null);
      }
      this.save((c) => ({ ...c, sync: undefined }));
      return what === "delete" ? `Deleted the list on ${called(sync.serverUrl)}. This computer keeps its servers.` : `This computer's list isn't synced anymore. The one on ${called(sync.serverUrl)} stays, for your other computers. Delete it: /servers sync ${called(sync.serverUrl)}, then /servers sync delete`;
    }
    if (!typed) {
      if (!sync) return "Your list of servers is only on this computer. /servers sync name keeps it on one of your servers: sign in there on a new computer, and it offers the others. Only addresses and names, never your logins. Whoever runs that server can see them.";
    } else {
      const home = this.find(typed);
      if (!home.chat) throw new Error(`Sign in to ${home.name} first`);
      if (sync && sync.serverUrl !== home.serverUrl) throw new Error(`The list is on ${called(sync.serverUrl)}. First: /servers sync delete, or /servers sync off to leave it there`);
      await home.chat.api.savedServers().catch((err: { status?: number }) => {
        throw err.status === 404 ? new Error(`${home.name} is too old for that: it needs /dev/x 1.0`) : err;
      });
      if (!sync) this.save((c) => ({ ...c, sync: { serverUrl: home.serverUrl, known: [], apart: [] } }));
    }
    const r = await this.sync(!sync);
    const state = loadConfig().sync;
    if (r === "gone") return "The list was deleted from another computer, so it isn't synced anymore.";
    if (!r || !state) return `The list is on ${called(sync!.serverUrl)}, which isn't connected now.`;
    const here = localList(loadConfig(), state.serverUrl);
    const missing = r.list.filter((s) => !here.some((l) => l.serverUrl === s.serverUrl));
    const only = here.filter((l) => !r.list.some((s) => s.serverUrl === l.serverUrl));
    return [
      `Your list of servers is kept on ${called(state.serverUrl)}: ${r.list.length ? r.list.map((s) => s.name ?? hostOf(s.serverUrl)).join(", ") : "no others yet"}.`,
      ...(!sync ? ["On a new computer, sign in there first: it offers the others. Only addresses and names are kept, never your logins. Whoever runs that server can see them."] : []),
      ...(only.length ? [`Only on this computer, because it was removed on another: ${only.map(described).join(", ")}`] : []),
      ...(missing.length ? [this.offerText(state.serverUrl, missing)] : []),
    ].join("\n");
  }

  // -------------------------------------------------------------------- /servers

  private find(name: string): Session {
    const url = new URL(findServer(loadConfig(), name).serverUrl).origin;
    return this.sessions.find((s) => s.serverUrl === url) ?? this.add(url);
  }

  private readonly book: ServerBook = {
    list: () =>
      this.sessions.map((s) => ({ name: s.name, host: hostOf(s.serverUrl), username: s.username, signedIn: !!s.chat, online: s.chat?.conn.state === "online", current: s === this.active, unread: unreadIn(s), version: s.chat?.model.serverVersion })),
    info: (name) => {
      const s = name ? this.find(name) : this.active!;
      return { name: s.name, serverUrl: s.serverUrl, username: s.username, api: s.chat?.api ?? null, state: s.chat?.conn.state ?? "signed out" };
    },
    open: (name) => this.activate(this.find(name)),
    next: () => this.next(),
    toggleAll: () => this.toggleAll(),
    add: (address) => this.openSignIn(address),
    login: (name) => this.openSignIn(name ? this.find(name).serverUrl : this.active!.serverUrl, false, true),
    rename: (name, to) => {
      const s = this.find(name);
      this.save((c) => renameServer(c, s.serverUrl, to));
      s.name = nameOf(loadConfig(), s.serverUrl);
      void this.sync().catch(() => {});
      this.changed();
      return `${hostOf(s.serverUrl)} is now called ${s.name}.`;
    },
    remove: async (name) => {
      const s = this.find(name);
      const keeps = loadConfig().sync?.serverUrl === s.serverUrl;
      const said = (await removeServer(s.serverUrl)) + (keeps ? " Your list of servers isn't synced from here anymore." : "");
      if (keeps) this.save((c) => ({ ...c, sync: undefined }));
      else void this.sync().catch(() => {});
      s.chat?.conn.close();
      s.chat = null;
      this.sessions = this.sessions.filter((x) => x !== s);
      if (s === this.active) {
        const next = this.sessions.find((x) => x.chat) ?? this.sessions[0];
        this.active = null;
        if (next) {
          this.activate(next);
          next.chat?.model.say(said); // the one it was typed in is gone
        } else this.openSignIn();
      }
      this.changed();
      return said;
    },
    sync: (name) => this.syncCommand(name),
    yes: () => this.takeOffered(),
  };
}

