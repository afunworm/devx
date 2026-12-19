// GIFs: decoding frame by frame for /view, and GIPHY links for /gif.
import omggif from "omggif";
import type { Bitmap } from "./images.js";

const MAX_PIXELS = 16_000_000;
const MAX_GIF_BYTES = 20 * 1024 * 1024;

export const isGif = (buf: Buffer): boolean => buf.length > 13 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6));

export interface GifFrames {
  count: number;
  /** Plays the GIF once: each whole picture, and how long to show it. The bitmap is reused for the next frame. */
  play(): Generator<{ bitmap: Bitmap; delayMs: number }>;
}

export function decodeGif(buf: Buffer): GifFrames {
  if (!isGif(buf)) throw new Error("Not a GIF");
  // The size is checked before anything is allocated for it.
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height || width * height > MAX_PIXELS) throw new Error("This GIF is too large to show");
  const gif = new omggif.GifReader(buf);
  const count = gif.numFrames();
  if (!count) throw new Error("This GIF has no pictures");
  return {
    count,
    *play() {
      const data = new Uint8Array(width * height * 4);
      const bitmap = { width, height, data };
      for (let i = 0; i < count; i++) {
        const f = gif.frameInfo(i);
        if (f.x + f.width > width || f.y + f.height > height) throw new Error("This GIF is damaged");
        const before = f.disposal === 3 ? data.slice() : null;
        gif.decodeAndBlitFrameRGBA(i, data);
        // Like browsers: "as fast as possible" means 100 ms.
        yield { bitmap, delayMs: f.delay <= 1 ? 100 : f.delay * 10 };
        if (before) data.set(before);
        else if (f.disposal === 2) for (let y = f.y; y < f.y + f.height; y++) data.fill(0, (y * width + f.x) * 4, (y * width + f.x + f.width) * 4);
      }
    },
  };
}

/** The copy to send (under 2 MB if there is one), or a small one to preview. */
export async function downloadGiphy(id: string, size: "full" | "preview" = "full", fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  if (!/^[A-Za-z0-9]{5,40}$/.test(id)) throw new Error("Not a GIPHY id");
  for (const file of [...(size === "preview" ? ["200w.gif"] : []), "giphy-downsized.gif", "giphy.gif"]) {
    const res = await fetchImpl(`https://media.giphy.com/media/${id}/${file}`, { signal: AbortSignal.timeout(30_000), redirect: "error" }).catch((err: Error & { cause?: { code?: string } }) => {
      throw new Error(`Can't reach GIPHY (${err.cause?.code ?? err.message})`);
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      continue;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      if ((size += c.length) > MAX_GIF_BYTES) throw new Error("That GIF is too large");
      chunks.push(c);
    }
    const buf = Buffer.concat(chunks);
    if (isGif(buf)) return buf;
  }
  throw new Error("GIPHY has no GIF at that link");
}

export { gifName, parseGiphy } from "./giphy.js";
