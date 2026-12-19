// Carries everything from an old server to a new one that's being set up, through this computer: it reaches both. One thing after
// the other, so nothing large is kept here. Can be tried again: files that are there already are skipped.
import type { ExportInfo, ImportNeeds, ImportResult, ServerInfo } from "@devx/protocol";

const AT_ONCE = 4;
const TRIES = 3;

export interface Move {
  from: string;
  /** From /export there. */
  code: string;
  to: string;
  setupCode: string;
  progress(text: string): void;
  /** Between tries, and while the new server starts again. */
  waitMs?: number;
}

const mb = (n: number) => (n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(n < 100 * 1024 * 1024 ? 1 : 0)} MB`);
/** The server said no: trying again won't help. */
class Refused extends Error {}

export async function moveServer(o: Move): Promise<ImportResult> {
  const pause = (ms = o.waitMs ?? 2_000) => new Promise((r) => setTimeout(r, ms));
  const call = async (base: string, path: string, init: RequestInit & { duplex?: "half" } = {}): Promise<Response> => {
    const res = await fetch(new URL(path, base), { redirect: "manual", ...init }).catch((err: Error) => {
      throw new Error(`Can't reach ${base} (${(err as { cause?: { code?: string } }).cause?.code ?? err.message}). Are you connected to Pangolin?`);
    });
    if (res.ok) return res;
    const { error } = (await res.json().catch(() => ({}))) as { error?: string };
    if (base === o.from && path === "/api/export" && (res.status === 404 || /token/.test(error ?? ""))) throw new Refused(`${base} is too old for that. Update it first: it needs devchat 2.18`);
    if (!error && res.status >= 300 && res.status < 400) throw new Refused(`${base} sends us somewhere else. Use its address inside Pangolin`);
    const text = error ?? `HTTP ${res.status}`;
    throw res.status >= 400 && res.status < 500 ? new Refused(text) : new Error(text);
  };
  const again = async <T>(f: () => Promise<T>): Promise<T> => {
    for (let n = 1; ; n++)
      try {
        return await f();
      } catch (err) {
        if (err instanceof Refused || n === TRIES) throw err;
        await pause();
      }
  };
  const theirs = { "x-export-code": o.code };
  const ours = { "x-setup-code": o.setupCode };
  const json = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
  const carry = (path: string) =>
    again(async () => {
      const got = await call(o.from, `/api/export/${path}`, { headers: theirs });
      await call(o.to, `/api/import/${path}`, { method: "PUT", headers: { ...ours, "content-length": got.headers.get("content-length") ?? "" }, body: got.body, duplex: "half" });
    });

  o.progress("Looking at what there is…");
  const info = (await (await again(() => call(o.from, "/api/export", { headers: theirs }))).json()) as ExportInfo;
  const { files } = (await (await again(() => call(o.to, "/api/import", { ...json(info), headers: ours }))).json()) as ImportNeeds;
  o.progress(`Copying ${info.messages} messages (${mb(info.dbSize)})…`);
  await carry("db");

  const left = info.files.filter((f) => files.includes(f.id));
  const total = left.reduce((n, f) => n + f.size, 0);
  let count = 0;
  let size = 0;
  const queue = [...left];
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        try {
          await carry(`files/${f.id}`);
        } catch (err) {
          queue.length = 0; // the others stop too
          throw err;
        }
        o.progress(`Copying files: ${++count} of ${left.length} (${mb((size += f.size))} of ${mb(total)})…`);
      }
    }),
  );

  o.progress("Checking that everything arrived…");
  const result = (await (await again(() => call(o.to, "/api/import/finish", { ...json({ address: o.to }), headers: ours }))).json()) as ImportResult;
  // From here on it has worked. The old one only says where to go now.
  await call(o.from, "/api/export/done", { ...json({ to: o.to }), headers: theirs }).catch(() => {});
  o.progress("Everything is there. The new server is starting again…");
  for (let n = 0; n < 60; n++) {
    await pause();
    const now = (await call(o.to, "/api/info").then((r) => r.json(), () => null)) as ServerInfo | null;
    if (now && !now.setup) return result;
  }
  throw new Error("Everything was copied, but the new server hasn't started again. Start it, then sign in with the account you had.");
}
