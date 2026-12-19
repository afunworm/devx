import { test } from "node:test";
import assert from "node:assert/strict";
import omggif from "omggif";
import { decodeGif, downloadGiphy, gifName, parseGiphy } from "./gif.js";
import { PassThrough } from "node:stream";
import { gifLoop, openImage, pickGif, pickKeys } from "./viewer.js";

/** 4×4: all red, then a green 2×2 in the corner that is cleared again, then one blue dot. */
function sample(): Buffer {
  const buf = new Uint8Array(4096);
  const g = new omggif.GifWriter(buf, 4, 4, { loop: 0, palette: [0xff0000, 0x00ff00, 0x0000ff, 0x000000] });
  g.addFrame(0, 0, 4, 4, new Array(16).fill(0), { delay: 10 });
  g.addFrame(0, 0, 2, 2, new Array(4).fill(1), { delay: 0, disposal: 2 });
  g.addFrame(3, 3, 1, 1, [2], { delay: 20 });
  return Buffer.from(buf.subarray(0, g.end()));
}

test("gif: frames build on each other, with their delays", () => {
  const gif = decodeGif(sample());
  const px = (d: Uint8Array, x: number, y: number) => [...d.slice((y * 4 + x) * 4, (y * 4 + x) * 4 + 4)].join();
  const seen = [...gif.play()].length;
  assert.equal(seen, 3);
  const at: string[][] = [];
  const delays: number[] = [];
  for (const { bitmap, delayMs } of gif.play()) {
    at.push([px(bitmap.data, 0, 0), px(bitmap.data, 3, 3)]);
    delays.push(delayMs);
  }
  assert.deepEqual(at, [["255,0,0,255", "255,0,0,255"], ["0,255,0,255", "255,0,0,255"], ["0,0,0,0", "0,0,255,255"]]);
  assert.deepEqual(delays, [100, 100, 200]);
});

test("gif: huge or broken files are refused before any memory is taken", () => {
  const big = sample();
  big.writeUInt16LE(65535, 6);
  big.writeUInt16LE(65535, 8);
  assert.throws(() => decodeGif(big), /too large/);
  assert.throws(() => decodeGif(Buffer.from("not a gif at all")), /Not a GIF/);
  assert.throws(() => openImage(sample().subarray(0, 30), "x.gif", "blocks", 10, 5));
});

test("gif: plays in a loop in every mode", () => {
  for (const mode of ["blocks", "sixel", "kitty"] as const) {
    const loop = gifLoop(sample(), mode, 10, 5);
    const arts = Array.from({ length: 7 }, () => (loop.next().value as { art: string }).art);
    assert.notEqual(arts[0], arts[1]);
    if (mode !== "kitty") assert.equal(arts[0], arts[3]);
    else for (let i = 1; i < 7; i++) assert.notEqual(/i=(\d)/.exec(arts[i]!)![1], /i=(\d)/.exec(arts[i - 1]!)![1]);
  }
});

test("giphy: links people copy, and nothing but GIPHY", () => {
  const id = "JIX9t2j0ZTN9S";
  for (const l of [`https://giphy.com/gifs/cat-funny-${id}`, `giphy.com/gifs/${id}`, `https://giphy.com/embed/${id}`, `https://media2.giphy.com/media/v1.Y2lkPTc5/${id}/giphy.gif?cid=1&ct=g`, `https://media.giphy.com/media/${id}/giphy.gif`, `https://i.giphy.com/${id}.gif`])
    assert.equal(parseGiphy(l)?.id, id, l);
  assert.equal(parseGiphy(`https://giphy.com/gifs/cat-funny-${id}`)?.name, "cat-funny.gif");
  for (const l of ["https://evil.com/gifs/a-JIX9t2j0ZTN9S", "https://giphy.com.evil.com/gifs/JIX9t2j0ZTN9S", "http://10.88.99.99/media/JIX9t2j0ZTN9S/giphy.gif", "https://giphy.com/gifs/..%2f..%2fx", "https://giphy.com/", "funny cat"]) assert.equal(parseGiphy(l), null, l);
});

test("giphy: falls back to the full size, and refuses anything that isn't a GIF", async () => {
  const urls: string[] = [];
  const serve = (body: Buffer) => (async (u: string) => (urls.push(u), u.includes("downsized") ? new Response("no", { status: 404 }) : new Response(new Uint8Array(body)))) as unknown as typeof fetch;
  assert.deepEqual(await downloadGiphy("abcde", "full", serve(sample())), sample());
  assert.deepEqual(urls, ["https://media.giphy.com/media/abcde/giphy-downsized.gif", "https://media.giphy.com/media/abcde/giphy.gif"]);
  await assert.rejects(downloadGiphy("abcde", "full", serve(Buffer.from("<html>not found</html>"))), /no GIF/);
});

test("gif picker: keys, browsing around the ends, choosing, leaving, and a preview that fails", async () => {
  assert.deepEqual(pickKeys("\x1b[C\x1b[D\x1bOCx\r"), ["next", "prev", "next", "enter"]);
  assert.deepEqual(pickKeys("\x1b"), ["cancel"]);
  assert.deepEqual(pickKeys("\x1b[5~\x1b[?1;2c"), []); // PgUp, a terminal's answer
  const gifs = ["aaaaa", "bbbbb", "ccccc"].map((id) => ({ id, title: `Title ${id}` }));
  const run = async (keys: string[]) => {
    const stdin = new PassThrough();
    let screen = "";
    const stdout = { write: (s: string, cb?: () => void) => ((screen += s), cb?.(), true) };
    const done = pickGif({ gifs, preview: async (id) => (id === "bbbbb" ? Promise.reject(new Error("gone")) : sample()), mode: "blocks", cols: 60, rows: 10 }, stdin as unknown as NodeJS.ReadStream, stdout as unknown as NodeJS.WriteStream);
    for (const k of keys) {
      await new Promise((r) => setTimeout(r, 30));
      stdin.write(k);
    }
    const hit = await done;
    assert.equal(stdin.listenerCount("readable"), 0);
    return { id: hit?.id ?? null, screen };
  };
  assert.equal((await run(["\r"])).id, "aaaaa");
  assert.equal((await run(["\x1b[D", "\r"])).id, "ccccc");
  assert.equal((await run(["\x1b[C\x1b[C\x1b[C\r"])).id, "aaaaa"); // all at once
  assert.equal((await run(["\x1b[C", "\x1b"])).id, null);
  assert.match((await run(["\x1b[C", "q"])).screen, /2\/3 {2}Title bbbbb[^]*gone/);
  assert.equal(gifName("Funny Cat GIF by Señor X!", "abcde"), "Funny-Cat-GIF-by-Senor-X.gif");
  assert.equal(gifName("🐱", "abcde"), "giphy-abcde.gif");
});
