// /export: hands everything over to a new /dev/x server, once. From then on this server is read-only, also after a restart, so that
// nothing is written here that wouldn't move, and no email is read by two servers.
import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import type { ExportInfo, ExportStatus } from "@devx/protocol";
import { newInviteCode, normalizeInvite, RateLimiter, sha256 } from "./auth.js";
import { decrypt } from "./key.js";
import type { Store } from "./store.js";

/** In the settings table: {code (its hash), to}. It's there = read-only. */
const KEY = "export";
export const EXPORT_PATH = /^\/api\/export(?:\/(db|done|files\/([A-Za-z0-9_-]{22})))?$/;

export class Export {
  private state: { code: string; to: string | null } | null;
  private readonly wrong = new RateLimiter(20, 15 * 60_000);
  private readonly snapshot: string;

  constructor(
    private readonly store: Store,
    private readonly dataDir: string,
    private readonly fileDir: string,
    private readonly version: string,
    private readonly key: Buffer,
  ) {
    this.snapshot = path.join(dataDir, "export.sqlite");
    const saved = store.getSetting(KEY);
    this.state = saved === null ? null : (JSON.parse(saved.toString()) as { code: string; to: string | null });
    if (!this.state) fs.rmSync(this.snapshot, { force: true });
  }

  /** What to tell someone who tries to change something. Null: all is as usual. */
  get closed(): string | null {
    if (!this.state) return null;
    return this.state.to ? `This server has moved to ${this.state.to}. Nothing can be changed here anymore.` : "This server is moving to a new one, so it's read-only. An admin can stop that with /export undo.";
  }

  status(): ExportStatus {
    return { moving: !!this.state, to: this.state?.to ?? null };
  }

  /** Makes it read-only, and returns the code. Again: a new code, the old one is dead. */
  start(): string {
    const code = newInviteCode(5);
    this.save({ code: sha256(normalizeInvite(code)), to: null });
    return code;
  }

  undo(): void {
    this.save(null);
    fs.rmSync(this.snapshot, { force: true });
  }

  private save(state: typeof this.state): void {
    this.store.setSetting(KEY, state && JSON.stringify(state));
    this.state = state;
  }

  /** Is this the code? "blocked": too many wrong ones from there. */
  check(code: string, ip: string): boolean | "blocked" {
    if (this.wrong.blocked(ip)) return "blocked";
    if (this.state && !this.state.to && sha256(normalizeInvite(code)) === this.state.code) return true;
    this.wrong.fail(ip);
    return false;
  }

  /** Takes the snapshot, and says what there is. It has the key to the secrets: the new server encrypts them with its own. */
  info(): ExportInfo {
    const { db } = this.store;
    fs.rmSync(this.snapshot, { force: true });
    fs.mkdirSync(this.dataDir, { recursive: true });
    db.prepare("VACUUM INTO ?").run(this.snapshot);
    fs.chmodSync(this.snapshot, 0o600);
    const count = (sql: string) => db.prepare(sql).pluck().get() as number;
    const files: ExportInfo["files"] = [];
    let missing = 0;
    for (const f of db.prepare("SELECT id, name FROM files WHERE expired = 0").all() as { id: string; name: string }[]) {
      const size = fs.statSync(path.join(this.fileDir, f.id, f.name), { throwIfNoEntry: false })?.size;
      if (size === undefined) missing++;
      else files.push({ id: f.id, name: f.name, size });
    }
    const sealed = this.store.getSetting("ssh-host-key");
    const key = sealed && typeof sealed !== "string" ? decrypt(this.key, "server ssh-host-key", sealed) : null;
    const pub = this.store.getSetting("ssh-host-pub");
    return {
      format: 1,
      app: "devx",
      version: this.version,
      schema: db.pragma("user_version", { simple: true }) as number,
      people: count("SELECT COUNT(*) FROM users WHERE is_bot = 0"),
      conversations: count("SELECT COUNT(*) FROM conversations"),
      messages: count("SELECT COUNT(*) FROM messages"),
      dbSize: fs.statSync(this.snapshot).size,
      dbSha256: sha256(fs.readFileSync(this.snapshot)),
      key: this.key.toString("hex"),
      hostKey: key && pub ? { key, pub: String(pub) } : null,
      files,
      missing,
    };
  }

  /** The snapshot, or a file. False: there's none. */
  serve(fileId: string | undefined, res: http.ServerResponse): boolean {
    const f = fileId === undefined ? null : this.store.getFile(fileId);
    if (fileId !== undefined && (!f || f.expired)) return false;
    const file = f ? path.join(this.fileDir, f.id, f.name) : this.snapshot;
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": stat.size, "cache-control": "no-store" });
    fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
    return true;
  }

  /** All of it arrived there. The code is dead now, and the snapshot gone. */
  done(to: string): void {
    this.save({ code: "", to });
    fs.rmSync(this.snapshot, { force: true });
  }
}
