import { test } from "node:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { decodeImage, detectImageMode, encodeBlocks, encodeKitty, encodeSixel, fit, renderImage } from "./images.js";

function samplePng(w = 40, h = 30): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      png.data[i] = (x * 255) / w;
      png.data[i + 1] = (y * 255) / h;
      png.data[i + 2] = 128;
      png.data[i + 3] = 255;
    }
  return PNG.sync.write(png);
}

test("decodes and fits PNGs", () => {
  const bmp = decodeImage(samplePng());
  assert.deepEqual([bmp.width, bmp.height], [40, 30]);
  const small = fit(bmp, 20, 100);
  assert.deepEqual([small.width, small.height], [20, 15]);
  assert.equal(fit(bmp, 100, 100), bmp); // never upscales
  assert.throws(() => decodeImage(Buffer.from("RIFF....WEBP")), /Only PNG, JPEG and GIF/);
});

test("encoders produce well-formed sequences", () => {
  const bmp = decodeImage(samplePng(12, 12));
  const six = encodeSixel(bmp);
  assert.ok(six.startsWith('\x1bP0;1;0q"1;1;12;12'));
  assert.ok(six.endsWith("\x1b\\"));
  assert.equal(six.split("-").length - 1, 2); // 12 rows = 2 sixel bands
  const kitty = encodeKitty(bmp);
  assert.match(kitty, /^\x1b_Ga=T,f=32,q=2,s=12,v=12,m=0;/);
  const blocks = encodeBlocks(bmp);
  assert.equal(blocks.split("\r\n").length, 6); // 2 pixels per row
  assert.match(renderImage(samplePng(), "iterm", 20, 10), /^\x1b\]1337;File=inline=1;/);
});

test("detects the terminal", () => {
  assert.equal(detectImageMode({ WT_SESSION: "x" }), "sixel");
  assert.equal(detectImageMode({ KITTY_WINDOW_ID: "1" }), "kitty");
  assert.equal(detectImageMode({ TERM_PROGRAM: "iTerm.app" }), "iterm");
  assert.equal(detectImageMode({}, "xterm-kitty"), "kitty");
  assert.equal(detectImageMode({}, "xterm-256color"), "blocks");
});
