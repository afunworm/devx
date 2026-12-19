// Gets a plugin's code from GitHub: one exact commit, checked file by file against what GitHub says is in it.
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

const API = "https://api.github.com";
const TIMEOUT_MS = 20_000;
export const MAX_FILES = 200;
export const MAX_BYTES = 5 * 1024 * 1024;

/** For the admin who asked. */
export class GithubError extends Error {
  /** GitHub doesn't have it, or doesn't show it to us. */
  notFound = false;
}

export interface Commit {
  sha: string;
  date: string;
  message: string;
}
export interface Changes {
  total: number;
  commits: { sha: string; message: string }[];
  files: string[];
  fileCount: number;
  /** The new commit doesn't follow from the old one. */
  rewritten: boolean;
}
export type Files = Record<string, Buffer>;

/** "https://github.com/someone/weather", or with "/tree/branch". Null: not a repository's address. */
export function parseRepo(typed: string): { repo: string; ref: string | null } | null {
  const m = /^(?:https:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:\/tree\/([A-Za-z0-9._/-]{1,200}?))?\/?$/.exec(typed.trim());
  if (!m || /^\.+$/.test(m[2]!) || m[3]?.split("/").some((s) => !s || /^\.+$/.test(s))) return null;
  return { repo: `${m[1]}/${m[2]}`, ref: m[3] ?? null };
}

export class Github {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async get(path: string, token: string | null, max: number): Promise<Buffer> {
    let res: Response;
    let body: Buffer;
    try {
      // fetch leaves the token out when it's redirected to another host.
      res = await this.fetchImpl(API + path, {
        headers: { accept: "application/vnd.github+json", "user-agent": "devx", "x-github-api-version": "2022-11-28", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (res.body)
        for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
          if ((size += c.length) > max) throw new GithubError("That repository is too big for a plugin");
          chunks.push(c);
        }
      body = Buffer.concat(chunks);
    } catch (err) {
      if (err instanceof GithubError) throw err;
      throw new GithubError("GitHub can't be reached right now. Installed plugins keep working.");
    }
    if (res.ok) return body;
    if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
      const at = Number(res.headers.get("x-ratelimit-reset"));
      throw new GithubError(`GitHub doesn't accept more requests from this server for now${at ? ` (until ${new Date(at * 1000).toISOString().slice(11, 16)} UTC)` : ""}. Installed plugins keep working.`);
    }
    if (res.status >= 500) throw new GithubError(`GitHub has a problem right now (HTTP ${res.status}). Installed plugins keep working.`);
    if (res.status === 401) throw new GithubError("GitHub doesn't accept the token. It may have expired");
    const err = new GithubError(`GitHub answered HTTP ${res.status}`);
    err.notFound = [403, 404, 409, 422].includes(res.status);
    throw err;
  }

  private async json(path: string, token: string | null, missing?: string): Promise<any> {
    try {
      return JSON.parse((await this.get(path, token, 8 * 1024 * 1024)).toString("utf8"));
    } catch (err) {
      if (err instanceof SyntaxError) throw new GithubError("GitHub's answer makes no sense");
      if (missing && err instanceof GithubError && err.notFound) throw new GithubError(missing);
      throw err;
    }
  }

  /** The repository and the latest commit of its branch (null: its main branch). */
  async look(repo: string, ref: string | null, token: string | null): Promise<{ id: number; private: boolean; commit: Commit }> {
    const r = await this.json(`/repos/${repo}`, token, token ? `The token can't read github.com/${repo}` : `There's no public repository github.com/${repo}. If it's private: /plugins install github.com/${repo} private`);
    const branch = ref ?? String(r.default_branch);
    const c = await this.json(`/repos/${repo}/commits/${encodeURIComponent(branch)}`, token, `github.com/${repo} has no branch or commit ${branch}`);
    if (typeof r.id !== "number" || !/^[0-9a-f]{40}$/.test(c.sha)) throw new GithubError("GitHub's answer makes no sense");
    return { id: r.id, private: r.private === true, commit: { sha: c.sha, date: String(c.commit?.committer?.date ?? ""), message: String(c.commit?.message ?? "").split("\n")[0]! } };
  }

  /** Every file of a commit. */
  async files(repo: string, sha: string, token: string | null): Promise<Files> {
    const { tree, truncated } = (await this.json(`/repos/${repo}/git/trees/${sha}?recursive=1`, token)) as { tree: { path: string; mode: string; type: string; sha: string; size?: number }[]; truncated: boolean };
    const entries = tree.filter((e) => e.type !== "tree");
    if (truncated || entries.length > MAX_FILES) throw new GithubError(`That repository has too many files for a plugin (at most ${MAX_FILES})`);
    const odd = entries.find((e) => e.type !== "blob" || !["100644", "100755"].includes(e.mode));
    if (odd) throw new GithubError(`Plugins can't have links or submodules: ${odd.path.replace(/[^\x20-\x7e]/g, "?").slice(0, 100)}`);
    if (entries.reduce((n, e) => n + (e.size ?? 0), 0) > MAX_BYTES) throw new GithubError(`That repository is too big for a plugin (at most ${MAX_BYTES / 1024 / 1024} MB)`);
    if (entries.some((e) => e.path.length > 250 || /[\x00-\x1f\x7f\\]/.test(e.path) || e.path.split("/").some((s) => !s || s === "." || s === ".."))) throw new GithubError("That repository has a file with a name that can't be used");
    const archive = await this.get(`/repos/${repo}/tarball/${sha}`, token, 2 * MAX_BYTES);
    let found: Map<string, Buffer>;
    try {
      found = untar(gunzipSync(archive, { maxOutputLength: 4 * MAX_BYTES }));
    } catch {
      throw new GithubError("The download from GitHub is damaged. Try again");
    }
    // Git names a file's content by its hash, so this proves that it's that commit, and that we read the archive right.
    const files: Files = Object.create(null);
    for (const e of entries) {
      const data = found.get(e.path);
      if (!data || createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex") !== e.sha)
        throw new GithubError(`The download doesn't match the commit: ${e.path}. A .gitattributes with export-ignore or export-subst does that: remove it`);
      files[e.path] = data;
    }
    return files;
  }

  /** What's between two commits. Null: GitHub doesn't have the old one anymore. */
  async changes(repo: string, from: string, to: string, token: string | null): Promise<Changes | null> {
    try {
      const c = await this.json(`/repos/${repo}/compare/${from}...${to}`, token);
      const files = (c.files ?? []) as { filename: string }[];
      return {
        total: Number(c.total_commits),
        commits: (c.commits as { sha: string; commit: { message: string } }[]).map((x) => ({ sha: x.sha, message: String(x.commit.message).split("\n")[0]! })).reverse(),
        files: files.map((f) => f.filename),
        fileCount: files.length,
        rewritten: c.status !== "ahead",
      };
    } catch (err) {
      if (err instanceof GithubError && err.notFound) return null;
      throw err;
    }
  }
}

/** The plain files in a tar archive from GitHub, without its top folder. */
export function untar(tar: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const str = (at: number, len: number) => tar.toString("utf8", at, at + len).replace(/\0[\s\S]*$/, "");
  let long: string | null = null;
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const size = parseInt(str(at + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(tar[at + 156]!);
    const start = at + 512;
    if (!Number.isInteger(size) || size < 0 || start + size > tar.length) throw new Error("damaged archive");
    if (type === "x") {
      // "29 path=some/long/name\n", counted in bytes
      for (let p = start; p < start + size; ) {
        const space = tar.indexOf(" ", p);
        const len = Number(tar.toString("latin1", p, space));
        if (!(len > 0)) throw new Error("damaged archive");
        const field = tar.toString("utf8", space + 1, p + len - 1);
        if (field.startsWith("path=")) long = field.slice(5);
        p += len;
      }
    } else if (type !== "g") {
      const prefix = str(at + 345, 155);
      const name = long ?? (prefix ? `${prefix}/${str(at, 100)}` : str(at, 100));
      long = null;
      if (type === "0" || type === "\0") files.set(name.slice(name.indexOf("/") + 1), Buffer.from(tar.subarray(start, start + size)));
    }
    at = start + Math.ceil(size / 512) * 512;
  }
  return files;
}
