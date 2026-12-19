// A new server takes over everything from another one, once: what its /export gives. The client of who sets this server up carries
// it here, so the two servers don't have to reach each other. It's put together next to the (empty) data, checked, and takes its
// place when the server starts again.
import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { type ExportInfo, ExportInfoSchema, type ImportNeeds, type ImportResult } from "@devx/protocol";
import { sha256 } from "./auth.js";
import { FILE_ID_RE, saveUpload, TooLarge } from "./files.js";
import { checkKey, decrypt, devchatSecret, encrypt, keepSecret, secretOf } from "./key.js";
import { schemaVersion, Store } from "./store.js";

export class ImportError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const DB = "devx.sqlite";
const at = (dataDir: string, ...p: string[]) => path.join(dataDir, "import", ...p);

/** Before the database is opened: what was imported takes its place. Can be interrupted, and goes on at the next start. */
export function applyImport(dataDir: string): boolean {
  if (!fs.existsSync(at(dataDir, "ready.json"))) return false;
  const files = at(dataDir, "files");
  if (fs.existsSync(files)) {
    fs.rmSync(path.join(dataDir, "files"), { recursive: true, force: true });
    fs.renameSync(files, path.join(dataDir, "files"));
  }
  if (fs.existsSync(at(dataDir, "db", DB))) {
    for (const end of ["-wal", "-shm", ""]) fs.rmSync(path.join(dataDir, DB + end), { force: true });
    fs.renameSync(at(dataDir, "db", DB), path.join(dataDir, DB));
  }
  fs.rmSync(at(dataDir), { recursive: true, force: true });
  return true;
}

export class Import {
  private info: ExportInfo | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly key: Buffer,
  ) {}

  private started(): ExportInfo {
    if (!this.info) throw new ImportError(409, "The import starts with what there is");
    return this.info;
  }

  private has = (id: string, name: string, size: number) => fs.statSync(at(this.dataDir, "files", id, name), { throwIfNoEntry: false })?.size === size;

  /** What's still needed: after an interruption, files that are here already aren't copied again. */
  begin(sent: unknown): ImportNeeds {
    const parsed = ExportInfoSchema.safeParse(sent);
    if (!parsed.success) throw new ImportError(400, "That isn't what /export gives");
    const info = parsed.data;
    if (info.schema > schemaVersion) throw new ImportError(409, "The old server is newer than this one. Update this one first");
    if (info.files.some((f) => !FILE_ID_RE.test(f.id) || /[\\/]|^\.{0,2}$/.test(f.name))) throw new ImportError(400, "It has a file with an impossible name");
    fs.rmSync(at(this.dataDir, "db"), { recursive: true, force: true });
    this.info = info;
    return { files: info.files.filter((f) => !this.has(f.id, f.name, f.size)).map((f) => f.id) };
  }

  private async save(req: http.IncomingMessage, dir: string, id: string, name: string, size: number): Promise<void> {
    const got = await saveUpload(req, dir, id, name, size).catch((err: unknown) => {
      throw err instanceof TooLarge ? new ImportError(400, `${name} is larger than it was`) : err;
    });
    if (got !== size) throw new ImportError(400, `${name} didn't arrive completely`);
  }

  async saveDb(req: http.IncomingMessage): Promise<void> {
    const { dbSize, dbSha256 } = this.started();
    await this.save(req, at(this.dataDir), "db", DB, dbSize);
    if (sha256(fs.readFileSync(at(this.dataDir, "db", DB))) !== dbSha256) throw new ImportError(400, "The database didn't arrive as it was sent");
  }

  async saveFile(req: http.IncomingMessage, id: string): Promise<void> {
    const f = this.started().files.find((x) => x.id === id);
    if (!f) throw new ImportError(404, "That file isn't part of the import");
    await this.save(req, at(this.dataDir, "files"), id, f.name, f.size);
  }

  /** Checks that all of it is here, and encrypts the secrets with our own key. The next start uses it. */
  finish(address: string | null): ImportResult {
    const ready = at(this.dataDir, "ready.json");
    if (fs.existsSync(ready)) return JSON.parse(fs.readFileSync(ready, "utf8")) as ImportResult;
    const info = this.started();
    const missing = info.files.filter((f) => !this.has(f.id, f.name, f.size));
    if (missing.length) throw new ImportError(409, `${missing.length} files are still missing, like ${missing[0]!.name}`);
    const file = at(this.dataDir, "db", DB);
    if (!fs.existsSync(file)) throw new ImportError(409, "The database is still missing");
    const store = new Store(file);
    let lost: string[];
    try {
      const { db } = store;
      const count = (sql: string) => db.prepare(sql).pluck().get() as number;
      if (db.pragma("integrity_check", { simple: true }) !== "ok") throw new ImportError(400, "The database that arrived is damaged");
      for (const [what, sql] of [["people", "SELECT COUNT(*) FROM users WHERE is_bot = 0"], ["conversations", "SELECT COUNT(*) FROM conversations"], ["messages", "SELECT COUNT(*) FROM messages"]] as const)
        if (count(sql) !== info[what]) throw new ImportError(400, `It has ${count(sql)} ${what} instead of ${info[what]}`);
      lost = db.transaction(() => this.takeOver(store, info, address))();
    } catch (err) {
      store.close();
      fs.rmSync(at(this.dataDir, "db"), { recursive: true, force: true }); // it's copied again
      throw err;
    }
    store.close();
    const result: ImportResult = { people: info.people, conversations: info.conversations, messages: info.messages, files: info.files.length, missing: info.missing, lost };
    fs.writeFileSync(ready, JSON.stringify(result));
    return result;
  }

  /** Returns the secrets that couldn't be read there either. */
  private takeOver(store: Store, info: ExportInfo, address: string | null): string[] {
    const { db } = store;
    const { key } = this;
    const lost: string[] = [];
    const old = info.key ? Buffer.from(info.key, "hex") : null;
    const app = info.app ?? "devchat";
    const again = (what: string, data: Buffer, name: string): Buffer | null => {
      const value = old && decrypt(old, what, data, app);
      if (value === null) lost.push(name);
      return value === null ? null : encrypt(key, what, value);
    };
    for (const name of ["export", "key-check", "env-imported"]) store.setSetting(name, null);
    for (const { name, value } of db.prepare("SELECT name, value FROM settings").all() as { name: string; value: string | Buffer }[]) if (typeof value !== "string") store.setSetting(name, again(`server ${name}`, value, name));
    if (info.hostKey) {
      store.setSetting("ssh-host-key", encrypt(key, "server ssh-host-key", info.hostKey.key));
      store.setSetting("ssh-host-pub", info.hostKey.pub);
    }
    for (const p of db.prepare("SELECT id, name, key_id AS keyId FROM plugins").all() as { id: number; name: string; keyId: string }[]) {
      if (!old) lost.push(`the secret of ${p.name}`);
      else db.prepare("UPDATE plugins SET key_id = ? WHERE id = ?").run(keepSecret(key, info.app ? secretOf(old, p.keyId) : devchatSecret(old, p.keyId)), p.id);
    }
    for (const r of db.prepare("SELECT r.plugin_id AS id, r.repo, r.token FROM plugin_repos r WHERE r.token IS NOT NULL").all() as { id: number; repo: string; token: Buffer }[])
      db.prepare("UPDATE plugin_repos SET token = ? WHERE plugin_id = ?").run(again(`${r.id} token`, r.token, `the token for ${r.repo}`), r.id);
    for (const s of db.prepare("SELECT s.plugin_id AS id, p.name AS plugin, s.name, s.value FROM plugin_settings s JOIN plugins p ON p.id = s.plugin_id").all() as { id: number; plugin: string; name: string; value: Buffer }[]) {
      const shown = `${s.id} ${s.name} shown`;
      const value = again(old && decrypt(old, shown, s.value, app) !== null ? shown : `${s.id} ${s.name}`, s.value, `${s.name} of ${s.plugin}`);
      if (value) db.prepare("UPDATE plugin_settings SET value = ? WHERE plugin_id = ? AND name = ?").run(value, s.id, s.name);
      else db.prepare("DELETE FROM plugin_settings WHERE plugin_id = ? AND name = ?").run(s.id, s.name);
    }
    for (const s of db.prepare("SELECT s.conversation_id AS id, c.name AS channel, s.name, s.value FROM connector_settings s JOIN conversations c ON c.id = s.conversation_id").all() as { id: number; channel: string; name: string; value: Buffer }[]) {
      const value = again(`connector ${s.id} ${s.name}`, s.value, `${s.name} in ${s.channel}`);
      if (value) db.prepare("UPDATE connector_settings SET value = ? WHERE conversation_id = ? AND name = ?").run(value, s.id, s.name);
      else db.prepare("DELETE FROM connector_settings WHERE conversation_id = ? AND name = ?").run(s.id, s.name);
    }
    checkKey(store, key);
    if (address) store.setSetting("public-url", address);
    store.deleteEphemeralDevices();
    return lost;
  }
}
