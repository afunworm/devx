// Runs plugins installed from GitHub, each as a Deno process of its own that may do nothing but answer on its port and reach
// its approved hosts through the gateway. It runs in a container without any network: the chat server and the gateway are only
// there as Unix sockets. It keeps nothing: the chat server sends a plugin's code and settings whenever they're missing here.
// Node built-ins only.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

const MB = 1024 * 1024;
/** Of the container's memory: for this program. */
export const OWN_MB = 64;
const FIRST = 20_000; // of the ports, and of the Linux users
const MAX_LOAD_BYTES = 16 * MB;

/** What the chat server sends for a plugin. */
export interface Load {
  rev: string;
  name: string;
  main: string;
  /** Path → base64. */
  files: Record<string, string>;
  env: Record<string, string>;
  hosts: string[];
  grant: string;
}

export interface RunnerOptions {
  /** Where plugins' code goes. Emptied at the start. */
  dir: string;
  deno: string;
  gatewaySocket: string;
  totalMb: number;
  eachMb: number;
  log: (msg: string) => void;
  startMs?: number;
  /** The first port and user id: two runners on one computer (tests) mustn't share them. */
  first?: number;
  idleMs?: number;
  /** Why plugins can't run here; null: they can. For tests: the default is `whyNot`. */
  check?: () => string | null;
}

/** Why a call failed here, rather than in the plugin. Sent as the header "x-runner". */
export type Trouble = "load" | "refused" | "full" | "memory" | "crashed" | "timeout";

class RunnerError extends Error {
  constructor(
    readonly kind: Trouble,
    message: string,
  ) {
    super(message);
  }
}

interface Proc {
  child: ChildProcess;
  at: number;
  ready: Promise<void>;
  gone: Promise<void>;
  /** Why we stopped it. */
  why: RunnerError | null;
}

interface Loaded extends Load {
  id: string;
  slot: number;
  dir: string;
  proc: Proc | null;
  starting: Promise<Proc> | null;
  active: number;
  used: number;
  lines: string[];
  logged: { at: number; n: number };
}

/** Plugins only run where they can't reach anything. This looks at what is, not at Docker's version or settings. */
export function whyNot(deno: string): string | null {
  if (process.platform !== "linux") return "plugins from GitHub only run on Linux";
  const nets = Object.keys(os.networkInterfaces()).filter((n) => n !== "lo");
  const routes = fs.readFileSync("/proc/net/route", "utf8").trim().split("\n").slice(1).map((l) => l.split("\t")[0]);
  const outside = [...new Set([...nets, ...routes])];
  if (outside.length) return `the runner has a network (${outside.join(", ")}), so plugins could reach other machines. It must run with network_mode: none`;
  if (process.getuid!() !== 0) return "the runner must start as root: it gives each plugin a Linux user of its own";
  const caps = BigInt("0x" + /^CapEff:\s*([0-9a-f]+)/m.exec(fs.readFileSync("/proc/self/status", "utf8"))![1]);
  const [NET_ADMIN, SYS_PTRACE, SYS_ADMIN] = [12n, 19n, 21n];
  if ([NET_ADMIN, SYS_PTRACE, SYS_ADMIN].some((c) => caps & (1n << c))) return "the runner has too many rights. It must not run as a privileged container";
  for (const s of ["/var/run/docker.sock", "/run/docker.sock"]) if (fs.existsSync(s)) return "the runner can reach the Docker socket, which amounts to root on the host";
  if (spawnSync(deno, ["--version"], { env: { DENO_NO_UPDATE_CHECK: "1" } }).status !== 0) return "Deno doesn't start here";
  return null;
}

const clean = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 300);
/** Deletes a plugin's folder. Its cache belongs to its own user: take that back first, since we don't have the right to ignore permissions. */
function wipe(dir: string): void {
  const take = (f: string) => {
    fs.lchownSync(f, 0, 0);
    fs.chmodSync(f, 0o700);
    for (const e of fs.readdirSync(f, { withFileTypes: true })) if (e.isDirectory()) take(path.join(f, e.name));
  };
  take(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

const safePath = (p: string) => p.length < 300 && !/[\x00-\x1f\\]/.test(p) && p.split("/").every((s) => s && s !== "." && s !== "..");

export class Runner {
  readonly server: http.Server;
  private readonly plugins = new Map<string, Loaded>();
  /** Plugins' fetch can only use a TCP proxy: this hands it on to the gateway's socket. */
  private readonly relay: net.Server;
  private readonly watch: NodeJS.Timeout;
  private turn: Promise<void> = Promise.resolve();
  private problem: string | null;
  /** Why plugins can't run here; null: they can. */
  get refuses(): string | null {
    return this.problem;
  }

  private get first() {
    return this.o.first ?? FIRST;
  }

  constructor(private readonly o: RunnerOptions) {
    this.problem = (o.check ?? (() => whyNot(o.deno)))();
    if (!this.problem) {
      fs.mkdirSync(o.dir, { recursive: true });
      for (const f of fs.readdirSync(o.dir)) wipe(path.join(o.dir, f));
    }
    this.relay = net.createServer((c) => {
      const up = net.connect(o.gatewaySocket);
      for (const [a, b] of [[c, up], [up, c]] as const) a.on("error", () => b.destroy()).on("close", () => b.destroy());
      c.pipe(up).pipe(c);
    });
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.watch = setInterval(() => this.look(), 200);
  }

  async listen(socket: string): Promise<void> {
    await new Promise<void>((r) => this.relay.listen(0, "127.0.0.1", r));
    if (process.platform !== "win32") fs.rmSync(socket, { force: true });
    await new Promise<void>((resolve, reject) => this.server.once("error", reject).listen(socket, resolve));
    if (process.platform !== "win32") fs.chmodSync(socket, 0o666); // who may come near it is up to its folder
  }

  async close(): Promise<void> {
    clearInterval(this.watch);
    this.relay.close();
    this.server.closeAllConnections();
    this.server.close();
    await Promise.all([...this.plugins.values()].map((p) => this.stop(p, null)));
  }

  // ----------------------------------------------------------- requests

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://runner");
    const m = /^\/plugins\/(\d+)(\/call)?$/.exec(url.pathname);
    try {
      if (url.pathname === "/health") {
        res.setHeader("content-type", "application/json");
        return void res.end(JSON.stringify({ ok: !this.problem, problem: this.problem, gateway: this.problem ? false : await this.gatewayUp() }));
      }
      if (this.problem) throw new RunnerError("refused", this.problem);
      if (m && !m[2] && req.method === "PUT") {
        await this.load(m[1]!, JSON.parse((await read(req)).toString("utf8")) as Load);
        return void res.writeHead(204).end();
      }
      if (m && !m[2] && req.method === "DELETE") {
        await this.unload(m[1]!);
        return void res.writeHead(204).end();
      }
      if (m?.[2] && req.method === "POST") return await this.call(m[1]!, url.searchParams.get("rev")!, Number(url.searchParams.get("ms")), await read(req), req.headers, res);
      res.writeHead(404).end();
    } catch (err) {
      const kind = err instanceof RunnerError ? err.kind : "crashed";
      if (!(err instanceof RunnerError)) this.o.log(`error: ${(err as Error).stack ?? err}`);
      if (res.headersSent) return void res.destroy();
      res.writeHead(500, { "x-runner": kind, "content-type": "text/plain; charset=utf-8" }).end((err as Error).message);
    }
  }

  private gatewayUp(): Promise<boolean> {
    return new Promise((r) => {
      const req = http.get({ socketPath: this.o.gatewaySocket, path: "/health", timeout: 1_000 }, (res) => (res.resume(), r(res.statusCode === 200)));
      req.on("timeout", () => req.destroy()).on("error", () => r(false));
    });
  }

  private async load(id: string, l: Load): Promise<void> {
    if (![l.main, ...Object.keys(l.files)].every(safePath) || !Object.hasOwn(l.files, l.main)) throw new Error("bad path");
    await this.unload(id);
    const taken = new Set([...this.plugins.values()].map((p) => p.slot));
    let slot = 0;
    while (taken.has(slot)) slot++;
    const dir = path.join(this.o.dir, id);
    const p: Loaded = { ...l, files: {}, id, slot, dir, proc: null, starting: null, active: 0, used: Date.now(), lines: [], logged: { at: 0, n: 0 } };
    this.plugins.set(id, p);
    // Its own user can read its code, and nobody else's can. Only Deno's cache can be written.
    // This order: in the container, root has no right to change what belongs to someone else.
    const own = (f: string, mode: number, uid = 0) => (fs.chmodSync(f, mode), fs.chownSync(f, uid, this.first + slot));
    fs.mkdirSync(dir);
    for (const [name, data] of Object.entries(l.files)) {
      const file = path.join(dir, "code", name);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
      fs.writeFileSync(file, Buffer.from(data, "base64"), { mode: 0o644 });
    }
    fs.mkdirSync(path.join(dir, "cache"));
    own(path.join(dir, "cache"), 0o700, this.first + slot);
    own(dir, 0o750);
    this.o.log(`${l.name}: loaded`);
  }

  private async unload(id: string): Promise<void> {
    const p = this.plugins.get(id);
    if (!p) return;
    this.plugins.delete(id);
    await this.stop(p, new RunnerError("crashed", "it was changed or removed while it was answering"));
    wipe(p.dir);
  }

  /** One request to a plugin, once. Passes on its status and body, nothing else. */
  private async call(id: string, rev: string, ms: number, body: Buffer, headers: http.IncomingHttpHeaders, res: http.ServerResponse): Promise<void> {
    const p = this.plugins.get(id);
    if (!p || p.rev !== rev) throw new RunnerError("load", "not loaded");
    p.active++;
    p.used = Date.now();
    let proc: Proc | null = null;
    try {
      proc = await (p.starting ??= this.start(p).finally(() => (p.starting = null)));
      await this.forward(p, proc, ms, body, headers, res);
    } catch (err) {
      if (err instanceof RunnerError && err.kind === "timeout") void this.unstick(p, proc!);
      throw err;
    } finally {
      p.active--;
      p.used = Date.now();
    }
  }

  private forward(p: Loaded, proc: Proc, ms: number, body: Buffer, headers: http.IncomingHttpHeaders, res: http.ServerResponse): Promise<void> {
    return new Promise((resolve, reject) => {
      const fail = (err: Error) => {
        clearTimeout(timer);
        req.destroy();
        // It may have been stopped just now: that's the reason then, once it's really gone.
        if (err instanceof RunnerError) return reject(err);
        void Promise.race([proc.gone, new Promise((r) => setTimeout(r, 300))]).then(() => reject(proc.why ?? new RunnerError("crashed", `the connection broke (${(err as NodeJS.ErrnoException).code ?? err.message})${p.proc === proc ? "" : `: it stopped. ${p.lines.at(-1) ?? ""}`}`)));
      };
      const req = http.request(
        { host: "127.0.0.1", port: this.first + p.slot, method: "POST", agent: false, headers: { "content-type": "application/json; charset=utf-8", "content-length": body.length, "devx-signature": headers["devx-signature"] ?? "", ...(headers["devchat-signature"] ? { "devchat-signature": headers["devchat-signature"] } : {}), "user-agent": "devx" } },
        (up) => {
          up.on("error", fail);
          up.on("end", () => (clearTimeout(timer), resolve()));
          res.writeHead(up.statusCode ?? 502);
          up.pipe(res);
          res.on("close", () => up.destroyed || (clearTimeout(timer), up.destroy(), resolve()));
        },
      );
      const timer = setTimeout(() => fail(new RunnerError("timeout", `no answer within ${ms / 1000} seconds`)), ms);
      req.on("error", fail);
      req.end(body);
    });
  }

  /** After a timeout: if it doesn't answer anything at all anymore (an endless loop), it's stopped. */
  private async unstick(p: Loaded, proc: Proc): Promise<void> {
    const alive = await new Promise<boolean>((r) => {
      const req = http.get({ host: "127.0.0.1", port: this.first + p.slot, agent: false, timeout: 2_000 }, (res) => (res.destroy(), r(true)));
      req.on("timeout", () => req.destroy()).on("error", () => r(false));
    });
    if (!alive && p.proc === proc) {
      this.o.log(`${p.name}: stopped: it hangs`);
      await this.stop(p, new RunnerError("timeout", "it was stopped because it hung"));
    }
  }

  // ---------------------------------------------------------- processes

  private async start(p: Loaded): Promise<Proc> {
    if (p.proc) {
      await p.proc.ready;
      return p.proc;
    }
    // Once more, in case someone changed the container since.
    this.problem = this.o.check ? this.o.check() : Object.keys(os.networkInterfaces()).some((n) => n !== "lo") ? whyNot(this.o.deno) : null;
    if (this.problem) throw new RunnerError("refused", this.problem);
    // One at a time, so that two don't count on the same room.
    const turn = this.turn;
    let next!: () => void;
    this.turn = new Promise((r) => (next = r));
    await turn;
    let proc: Proc;
    try {
      await this.makeRoom();
      proc = this.launch(p);
    } finally {
      next();
    }
    await proc.ready;
    return proc;
  }

  private launch(p: Loaded): Proc {
    const port = this.first + p.slot;
    const proxy = `http://x:${p.grant}@127.0.0.1:${(this.relay.address() as net.AddressInfo).port}`;
    const names = [...Object.keys(p.env), "PORT"];
    const args = [
      "run", "--no-prompt", "--no-remote", "--no-npm", "--no-config", "--no-lock", `--v8-flags=--max-old-space-size=${this.o.eachMb}`,
      // Any other variable is undefined, like where it isn't set: libraries look for NODE_ENV and the like.
      `--allow-env=${names.join(",")}`, "--ignore-env",
      `--allow-net=${[`0.0.0.0:${port}`, `[::]:${port}`, `127.0.0.1:${port}`, `localhost:${port}`, ...p.hosts.map((h) => `${h}:443`)].join(",")}`,
      path.join(p.dir, "code", p.main),
    ];
    // If the container's memory runs out all at once, Linux must stop a plugin and not us.
    const child = spawn("/bin/sh", ["-c", 'echo 1000 2>/dev/null >/proc/self/oom_score_adj; ulimit -c 0; ulimit -n 256; exec "$@"', "sh", this.o.deno, ...args], {
      cwd: path.join(p.dir, "code"),
      uid: port,
      gid: port,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...p.env, PORT: String(port), HTTP_PROXY: proxy, HTTPS_PROXY: proxy, DENO_DIR: path.join(p.dir, "cache"), DENO_NO_UPDATE_CHECK: "1", NO_COLOR: "1", HOME: path.join(p.dir, "cache") },
    });
    p.lines = [];
    for (const s of [child.stdout!, child.stderr!]) {
      let rest = "";
      s.setEncoding("utf8").on("data", (d: string) => {
        const lines = (rest + d).split("\n");
        rest = lines.pop()!.slice(-1000);
        for (const l of lines) this.note(p, l);
      });
    }
    const proc: Proc = { child, at: Date.now(), ready: Promise.resolve(), gone: Promise.resolve(), why: null };
    let gone = false;
    proc.gone = new Promise<void>((r) => {
      const end = () => {
        gone = true;
        if (p.proc === proc) p.proc = null;
        r();
      };
      child.once("close", end).once("error", (err) => (this.note(p, err.message), end()));
    });
    const until = Date.now() + (this.o.startMs ?? 10_000);
    proc.ready = (async () => {
      while (!(await opens(port))) {
        if (gone) throw proc.why ?? new RunnerError("crashed", `it stopped while starting. ${p.lines.slice(Math.max(0, p.lines.findIndex((l) => /error/i.test(l)))).slice(0, 3).join(" ")}`.trim());
        if (Date.now() > until) {
          await this.stop(p, null);
          throw new RunnerError("crashed", "it doesn't listen on the port in PORT");
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
    p.proc = proc;
    return proc;
  }

  private async stop(p: Loaded, why: RunnerError | null): Promise<void> {
    const { proc } = p;
    if (!proc) return;
    proc.why ??= why;
    proc.child.kill("SIGKILL");
    await proc.gone;
  }

  /** Its own lines, in our log: at most 30 a minute. */
  private note(p: Loaded, line: string): void {
    const text = clean(line);
    if (!text) return;
    p.lines = [...p.lines, text].slice(-20);
    if (Date.now() - p.logged.at > 60_000) p.logged = { at: Date.now(), n: 0 };
    if (p.logged.n++ < 30) this.o.log(`${p.name}| ${text}`);
  }

  // ------------------------------------------------------------- memory

  private used(p: Loaded): number {
    try {
      const s = fs.readFileSync(`/proc/${p.proc!.child.pid}/status`, "utf8");
      return (["RssAnon", "RssShmem"].reduce((n, k) => n + Number(new RegExp(`^${k}:\\s*(\\d+)`, "m").exec(s)?.[1] ?? 0), 0) * 1024) / MB;
    } catch {
      return 0;
    }
  }
  private running = () => [...this.plugins.values()].filter((p) => p.proc);
  private readonly budget = () => this.o.totalMb - OWN_MB;

  /** Room for one more at its limit. Those nobody is using stop first, the longest unused one before the others. */
  private async makeRoom(): Promise<void> {
    for (;;) {
      // One that just started hasn't taken its memory yet.
      const used = this.running().reduce((n, p) => n + (Date.now() - p.proc!.at < 3_000 ? Math.max(this.o.eachMb, this.used(p)) : this.used(p)), 0);
      if (used + this.o.eachMb <= this.budget()) return;
      const idle = this.running().filter((p) => !p.active).sort((a, b) => a.used - b.used)[0];
      if (!idle) throw new RunnerError("full", "the memory for plugins is used up");
      await this.stop(idle, null);
    }
  }

  private look(): void {
    const all = this.running().map((p) => ({ p, mb: this.used(p) }));
    const total = all.reduce((n, x) => n + x.mb, 0);
    const over = all.filter((x) => x.mb > this.o.eachMb);
    if (!over.length && total > this.budget()) over.push(all.sort((a, b) => b.mb - a.mb)[0]!);
    for (const { p, mb } of over) {
      if (p.proc!.why) continue;
      this.o.log(`${p.name}: stopped: it used ${Math.round(mb)} MB`);
      void this.stop(p, mb > this.o.eachMb ? new RunnerError("memory", `it used more than ${this.o.eachMb} MB of memory`) : new RunnerError("full", "the memory for plugins is used up"));
    }
    for (const { p } of all) if (!p.active && !p.starting && Date.now() - p.used > (this.o.idleMs ?? 5 * 60_000)) void this.stop(p, null);
  }
}

const opens = (port: number) =>
  new Promise<boolean>((r) => {
    const s = net.connect(port, "127.0.0.1", () => (s.destroy(), r(true)));
    s.on("error", () => r(false));
  });

async function read(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    if ((size += (c as Buffer).length) > MAX_LOAD_BYTES) throw new Error("too long");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}
