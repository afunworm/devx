// GIF search for /gif. The server asks GIPHY, so the API key stays here and GIPHY doesn't see who searched.
import type { GifHit } from "@devx/protocol";

/** Free keys get 100 searches an hour: the same words aren't asked again for a while. */
const KEEP_MS = 60 * 60_000;
const MAX_KEPT = 200;

export class GiphyError extends Error {}

export class GiphySearch {
  private readonly kept = new Map<string, { at: number; gifs: GifHit[] }>();

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async search(words: string): Promise<GifHit[]> {
    const q = words.trim().replace(/\s+/g, " ").toLowerCase().slice(0, 50); // GIPHY's limit
    const had = this.kept.get(q);
    if (had && Date.now() - had.at < KEEP_MS) return had.gifs;
    let res: Response;
    try {
      res = await this.fetchImpl(`https://api.giphy.com/v1/gifs/search?${new URLSearchParams({ api_key: this.apiKey, q, limit: "25", rating: "pg" })}`, { signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      throw new GiphyError(`The server can't reach GIPHY (${(err as { cause?: { code?: string } }).cause?.code ?? (err as Error).name})`); // never the URL: it has the key
    }
    if (res.status === 429) throw new GiphyError("GIPHY's hourly search limit is used up. Try again later, or paste a link: /gif <GIPHY link>");
    if (res.status === 401 || res.status === 403) throw new GiphyError("GIPHY refused the server's API key (an admin can change it: /settings set giphy-key)");
    if (!res.ok) throw new GiphyError(`GIPHY answered with an error (${res.status})`);
    const body = (await res.json().catch(() => null)) as { data?: { id?: unknown; title?: unknown }[] } | null;
    const gifs = (Array.isArray(body?.data) ? body.data : [])
      .filter((g): g is { id: string; title?: unknown } => typeof g.id === "string" && /^[A-Za-z0-9]{5,40}$/.test(g.id))
      .map((g) => ({ id: g.id, title: typeof g.title === "string" && g.title ? g.title.slice(0, 200) : "GIF" }));
    this.kept.delete(q);
    this.kept.set(q, { at: Date.now(), gifs });
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
    return gifs;
  }
}
