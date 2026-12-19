// The full-screen /view: one picture, or a GIF that plays until a key is pressed. Ink is suspended meanwhile.
import type { GifHit } from "@devx/protocol";
import { decodeGif, isGif } from "./gif.js";
import { KITTY_CLEAR, renderBitmap, renderImage, type ResolvedImageMode } from "./images.js";

const MIN_FRAME_MS = 60;
/** Encoded frames are kept for the next rounds, up to this much text. */
const MAX_CACHE = 64 * 1024 * 1024;

/**
 * Resolves at the next key. It reads the way Ink does ("readable", not "data"): after a "data" listener, Windows consoles
 * never deliver another key to Ink. Raw mode stays on for the same reason; Ink takes it over again.
 */
export function anyKey(stdin: NodeJS.ReadStream): Promise<void> {
  return new Promise((resolve) => {
    if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    stdin.ref?.();
    const done = () => {
      stdin.off("readable", onReadable);
      stdin.off("close", done);
      resolve();
    };
    const onReadable = () => {
      let got = false;
      while (stdin.read() !== null) got = true;
      if (got) done();
    };
    stdin.on("readable", onReadable);
    stdin.on("close", done);
  });
}

/** Encoded frames, over and over. */
export function* gifLoop(file: Buffer, mode: Exclude<ResolvedImageMode, "off" | "iterm">, cols: number, rows: number): Generator<{ art: string; delayMs: number }> {
  const gif = decodeGif(file);
  const cache: { art: string; delayMs: number }[] = [];
  let size = 0;
  let id = 0;
  for (;;) {
    if (cache.length === gif.count) yield* cache;
    else {
      cache.length = size = 0;
      for (const { bitmap, delayMs } of gif.play()) {
        // Kitty: two pictures take turns, and the old one goes only once the new one is there (no flicker).
        id = 1 + (id % 2);
        const art = renderBitmap(bitmap, mode, cols, rows, id) + (mode === "kitty" ? `\x1b_Ga=d,d=I,i=${3 - id},q=2\x1b\\` : "");
        const frame = { art, delayMs: Math.max(MIN_FRAME_MS, delayMs) };
        // With an odd number of kitty frames the ids wouldn't alternate from the last to the first.
        if (size < MAX_CACHE && (mode !== "kitty" || gif.count % 2 === 0)) cache.push(frame);
        size += art.length;
        yield frame;
      }
      if (gif.count === 1) return;
    }
  }
}

type Frame = { art: string; delayMs: number };

function prepare(file: Buffer, mode: ResolvedImageMode, cols: number, rows: number): { first: Frame; frames: Generator<Frame> | null } {
  const animated = isGif(file) && mode !== "iterm" && mode !== "off"; // iTerm plays GIFs itself
  const frames = animated ? gifLoop(file, mode, cols, rows) : null;
  return { frames, first: frames ? (frames.next().value as Frame) : { art: renderImage(file, mode, cols, rows), delayMs: 0 } };
}

/** Draws the rest of a GIF, over and over, until `stop`. */
async function animate(frames: Generator<Frame> | null, delayMs: number, stdout: NodeJS.WriteStream, stop: Promise<unknown>): Promise<void> {
  let open = true;
  const stopped = stop.then(() => void (open = false));
  while (frames && open) {
    const started = Date.now();
    let next;
    try {
      next = frames.next();
    } catch {
      break; // damaged further on: stay on the last good picture
    }
    if (next.done) break;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([stopped, new Promise((r) => (timer = setTimeout(r, Math.max(5, delayMs - (Date.now() - started)))))]);
    clearTimeout(timer);
    if (!open) break;
    // Waits until the terminal took it, so a slow connection gets fewer frames instead of a growing backlog.
    const { art } = next.value;
    await Promise.race([stopped, new Promise<void>((r) => stdout.write(`\x1b[?2026h\x1b[H${art}\x1b[?2026l`, () => r()))]);
    delayMs = next.value.delayMs;
  }
  await stopped;
}

const plain = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, "");

/** Prepares everything that can fail, so errors show in the chat; the returned function does the showing. */
export function openImage(file: Buffer, name: string, mode: ResolvedImageMode, cols: number, rows: number): (stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream) => Promise<void> {
  const hint = `\x1b[${rows + 2};1H\x1b[0m ${plain(name)} — press any key to go back `;
  const { first, frames } = prepare(file, mode, cols, rows);
  return async (stdin, stdout) => {
    const key = anyKey(stdin);
    stdout.write("\x1b[2J\x1b[H" + first.art + hint);
    await animate(frames, first.delayMs, stdout, key);
    if (mode === "kitty") stdout.write(KITTY_CLEAR);
    stdout.write("\x1b[0m\x1b[2J\x1b[H");
  };
}

export interface PickOptions {
  gifs: GifHit[];
  /** The small copy to show. */
  preview: (id: string) => Promise<Buffer>;
  mode: ResolvedImageMode;
  cols: number;
  rows: number;
}

/** Browse search results one at a time, playing: ←/→, Enter takes it, Esc or q leaves. */
export async function pickGif(o: PickOptions, stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream): Promise<GifHit | null> {
  const cache = new Map<number, Promise<ReturnType<typeof prepare>>>();
  const load = (i: number) => {
    let p = cache.get(i);
    if (!p) {
      p = o.preview(o.gifs[i]!.id).then((f) => prepare(f, o.mode, o.cols, o.rows));
      p.catch(() => {}); // shown when its turn comes
      cache.set(i, p);
      if (cache.size > 6) cache.delete(cache.keys().next().value!);
    }
    return p;
  };
  const keys = readKeys(stdin);
  let at = 0;
  try {
    for (;;) {
      const hit = o.gifs[at]!;
      const key = keys.next();
      if (o.mode === "kitty") stdout.write(KITTY_CLEAR);
      const title = plain(hit.title).slice(0, Math.max(10, o.cols - 12));
      const help = "←/→ browse · Enter send · Esc cancel · Powered By GIPHY";
      stdout.write(`\x1b[0m\x1b[2J\x1b[${o.rows + 1};1H ${at + 1}/${o.gifs.length}  ${title}\x1b[${o.rows + 2};1H ${help.slice(0, o.cols)}\x1b[H`);
      if (o.mode === "off") stdout.write(" (image previews are off)");
      else {
        stdout.write(" Loading…");
        const got = await Promise.race([key, load(at).catch((err: Error) => err)]);
        if (got instanceof Error) stdout.write(`\x1b[H\x1b[2K ${plain(got.message)}`);
        else if (typeof got === "object" && got) {
          if (at + 1 < o.gifs.length) void load(at + 1);
          stdout.write("\x1b[H\x1b[2K" + got.first.art);
          await animate(got.frames, got.first.delayMs, stdout, key);
        }
      }
      // Frames already started are not replayable from the start: prepare again when coming back.
      cache.delete(at);
      const k = await key;
      if (k === "enter") return hit;
      if (k === null || k === "cancel") return null;
      at = (at + (k === "prev" ? -1 : 1) + o.gifs.length) % o.gifs.length;
    }
  } finally {
    keys.close();
    if (o.mode === "kitty") stdout.write(KITTY_CLEAR);
    stdout.write("\x1b[0m\x1b[2J\x1b[H");
  }
}

type PickKey = "enter" | "cancel" | "next" | "prev";

/** What the picker's keys mean; unknown ones do nothing. */
export function pickKeys(chunk: string): PickKey[] {
  const out: PickKey[] = [];
  for (const [k] of chunk.matchAll(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O.)|[^]/g)) {
    if (/^\x1b(\[|O)[CB]$/.test(k) || /^[ nljd]$/.test(k) || k === "\t") out.push("next");
    else if (/^\x1b(\[|O)[DA]$/.test(k) || /^[phka]$/.test(k)) out.push("prev");
    else if (k === "\r" || k === "\n") out.push("enter");
    else if (k === "\x1b" || k === "q" || k === "\x03") out.push("cancel");
  }
  return out;
}

/** Like anyKey, for several keys in a row. `next()` gives null once the terminal is gone. */
function readKeys(stdin: NodeJS.ReadStream) {
  if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(true);
  stdin.ref?.();
  const queue: (PickKey | null)[] = [];
  let waiting: ((k: PickKey | null) => void) | null = null;
  const push = (k: PickKey | null) => {
    if (waiting) {
      waiting(k);
      waiting = null;
    } else queue.push(k);
  };
  const onReadable = () => {
    let chunk: string | Buffer | null;
    while ((chunk = stdin.read() as string | Buffer | null) !== null) for (const k of pickKeys(chunk.toString())) push(k);
  };
  const onClose = () => push(null);
  stdin.on("readable", onReadable);
  stdin.on("close", onClose);
  return {
    next: () => new Promise<PickKey | null>((r) => (queue.length ? r(queue.shift()!) : (waiting = r))),
    close() {
      stdin.off("readable", onReadable);
      stdin.off("close", onClose);
    },
  };
}
