// Image previews in the terminal: Sixel (Windows Terminal ≥ 1.22, foot, WezTerm, xterm -ti vt340),
// the Kitty graphics protocol (kitty, Ghostty, WezTerm), iTerm2 inline images, or colored half-blocks (anywhere with truecolor).
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import { decodeGif, isGif } from "./gif.js";

/** Content types /view can show. */
export { VIEWABLE } from "./format.js";

export const imageModes = ["auto", "sixel", "kitty", "iterm", "blocks", "off"] as const;
export type ImageMode = (typeof imageModes)[number];
export type ResolvedImageMode = Exclude<ImageMode, "auto">;

export interface Bitmap {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel */
  data: Uint8Array;
}

/** Picks a protocol from the environment (or a terminal name, for SSH sessions). */
export function detectImageMode(env: NodeJS.ProcessEnv = process.env, term = env.TERM ?? ""): ResolvedImageMode {
  const prog = env.TERM_PROGRAM ?? "";
  if (env.KITTY_WINDOW_ID || /kitty|ghostty/i.test(term) || /ghostty/i.test(prog)) return "kitty";
  if (/iTerm/i.test(prog) || env.LC_TERMINAL === "iTerm2") return "iterm";
  if (/WezTerm/i.test(prog)) return "kitty";
  if (env.WT_SESSION || /foot|mlterm|contour/i.test(term)) return "sixel";
  return "blocks";
}

export function decodeImage(buf: Buffer): Bitmap {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 100, maxMemoryUsageInMB: 512 });
    return { width: img.width, height: img.height, data: img.data };
  }
  if (isGif(buf)) for (const { bitmap } of decodeGif(buf).play()) return bitmap;
  throw new Error("Only PNG, JPEG and GIF can be shown in the terminal (open the link for others)");
}

/** Box-filter downscale to fit within maxW × maxH (never upscales). */
export function fit(src: Bitmap, maxW: number, maxH: number): Bitmap {
  const scale = Math.min(1, maxW / src.width, maxH / src.height);
  const w = Math.max(1, Math.round(src.width * scale));
  const h = Math.max(1, Math.round(src.height * scale));
  if (w === src.width && h === src.height) return src;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * src.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * src.height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * src.width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * src.width) / w));
      let r = 0,
        g = 0,
        b = 0,
        a = 0,
        n = 0;
      for (let yy = y0; yy < y1; yy++)
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * src.width + xx) * 4;
          r += src.data[i]!;
          g += src.data[i + 1]!;
          b += src.data[i + 2]!;
          a += src.data[i + 3]!;
          n++;
        }
      const o = (y * w + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = a / n;
    }
  }
  return { width: w, height: h, data: out };
}

/** Blends transparent pixels onto a dark background. */
function flatten(px: Uint8Array, i: number): [number, number, number] {
  const a = px[i + 3]! / 255;
  const bg = 24;
  return [px[i]! * a + bg * (1 - a), px[i + 1]! * a + bg * (1 - a), px[i + 2]! * a + bg * (1 - a)];
}

// ------------------------------------------------------------------- sixel

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v / 16 - 0.5) * 48);

/** Sixel with a 6×6×6 color cube and ordered dithering. */
export function encodeSixel(img: Bitmap): string {
  const { width: w, height: h, data } = img;
  const idx = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = flatten(data, (y * w + x) * 4);
      const d = BAYER[(y & 3) * 4 + (x & 3)]!;
      const q = (v: number) => Math.max(0, Math.min(5, Math.round(((v + d) / 255) * 5)));
      idx[y * w + x] = q(r) * 36 + q(g) * 6 + q(b);
    }
  let out = `\x1bP0;1;0q"1;1;${w};${h}`;
  for (let c = 0; c < 216; c++) {
    const r = Math.floor(c / 36),
      g = Math.floor(c / 6) % 6,
      b = c % 6;
    out += `#${c};2;${r * 20};${g * 20};${b * 20}`;
  }
  for (let band = 0; band < h; band += 6) {
    const used = new Set<number>();
    for (let y = band; y < Math.min(band + 6, h); y++) for (let x = 0; x < w; x++) used.add(idx[y * w + x]!);
    const lines: string[] = [];
    for (const c of used) {
      let line = `#${c}`;
      let run = "",
        runLen = 0;
      const flush = () => {
        if (runLen > 3) line += `!${runLen}${run}`;
        else line += run.repeat(runLen);
      };
      for (let x = 0; x < w; x++) {
        let bits = 0;
        for (let k = 0; k < 6; k++) {
          const y = band + k;
          if (y < h && idx[y * w + x] === c) bits |= 1 << k;
        }
        const ch = String.fromCharCode(63 + bits);
        if (ch === run) runLen++;
        else {
          flush();
          run = ch;
          runLen = 1;
        }
      }
      flush();
      lines.push(line);
    }
    out += lines.join("$") + "-";
  }
  return out + "\x1b\\";
}

// ------------------------------------------------------------------- kitty

/** Kitty graphics protocol: raw RGBA in 4 KB base64 chunks. */
export function encodeKitty(img: Bitmap, id = 0): string {
  const b64 = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength).toString("base64");
  let out = "";
  for (let i = 0; i < b64.length; i += 4096) {
    const chunk = b64.slice(i, i + 4096);
    const more = i + 4096 < b64.length ? 1 : 0;
    out += i === 0 ? `\x1b_Ga=T,f=32,q=2,${id ? `i=${id},` : ""}s=${img.width},v=${img.height},m=${more};${chunk}\x1b\\` : `\x1b_Gm=${more};${chunk}\x1b\\`;
  }
  return out;
}

export const KITTY_CLEAR = "\x1b_Ga=d\x1b\\";

/** iTerm2: the original file, scaled by the terminal. */
export function encodeIterm(file: Buffer, cols: number): string {
  return `\x1b]1337;File=inline=1;size=${file.length};width=${cols};preserveAspectRatio=1:${file.toString("base64")}\x07`;
}

// ------------------------------------------------------------------ blocks

/** Two pixels per cell with ▀ (foreground = top, background = bottom), 24-bit color. */
export function encodeBlocks(img: Bitmap): string {
  const { width: w, height: h, data } = img;
  const lines: string[] = [];
  for (let y = 0; y < h; y += 2) {
    let line = "";
    for (let x = 0; x < w; x++) {
      const [r1, g1, b1] = flatten(data, (y * w + x) * 4);
      const [r2, g2, b2] = y + 1 < h ? flatten(data, ((y + 1) * w + x) * 4) : [0, 0, 0];
      line += `\x1b[38;2;${r1 | 0};${g1 | 0};${b1 | 0}m\x1b[48;2;${r2 | 0};${g2 | 0};${b2 | 0}m▀`;
    }
    lines.push(line + "\x1b[0m");
  }
  return lines.join("\r\n");
}

/**
 * Renders an image file for the terminal, fitted to cols × rows character cells.
 * Cell size is assumed to be ~10×20 px for pixel protocols.
 */
export function renderImage(file: Buffer, mode: ResolvedImageMode, cols: number, rows: number): string {
  if (mode === "off") throw new Error("Image previews are off (devx images auto)");
  if (mode === "iterm") return encodeIterm(file, cols);
  return renderBitmap(decodeImage(file), mode, cols, rows);
}

export function renderBitmap(bmp: Bitmap, mode: "sixel" | "kitty" | "blocks", cols: number, rows: number, kittyId = 0): string {
  if (mode === "blocks") return encodeBlocks(fit(bmp, cols, rows * 2));
  const px = fit(bmp, cols * 10, rows * 20);
  return mode === "kitty" ? encodeKitty(px, kittyId) : encodeSixel(px);
}
