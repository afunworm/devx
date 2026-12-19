// Uploaded files: data/files/<random id>/<name>. The id is the capability (browsers have no token).
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type http from "node:http";
import type { Store } from "./store.js";

/** 16 random bytes → 22 url-safe characters. */
export const newFileId = () => randomBytes(16).toString("base64url");
export const FILE_ID_RE = /^[A-Za-z0-9_-]{22}$/;

const TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  yaml: "text/plain; charset=utf-8",
  yml: "text/plain; charset=utf-8",
  conf: "text/plain; charset=utf-8",
  ini: "text/plain; charset=utf-8",
  ps1: "text/plain; charset=utf-8",
  sh: "text/plain; charset=utf-8",
  py: "text/plain; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  sql: "text/plain; charset=utf-8",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  zip: "application/zip",
  gz: "application/gzip",
  tgz: "application/gzip",
  "7z": "application/x-7z-compressed",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Content-Type from the extension. HTML, SVG, JS etc. are never served as themselves (no scripts on this origin). */
export function contentTypeFor(name: string): string {
  const ext = path.extname(name).slice(1).toLowerCase();
  return TYPES[ext] ?? "application/octet-stream";
}

/** Only types that are safe and useful to show in the browser are inline; the rest download. */
const inline = (type: string) => /^(image\/(png|jpeg|gif|webp|avif|bmp|x-icon)|application\/pdf|text\/plain|text\/csv|application\/json|video\/|audio\/)/.test(type);

/** A safe file name: no folders, no control characters, at most 200 characters. */
export function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 200);
  return cleaned || "file";
}

export class TooLarge extends Error {}

/** Streams a request body into data/files/<id>/<name>, enforcing the size limit. */
export async function saveUpload(req: http.IncomingMessage, dir: string, id: string, name: string, maxBytes: number): Promise<number> {
  const folder = path.join(dir, id);
  fs.mkdirSync(folder, { recursive: true });
  const target = path.join(folder, name);
  const temp = target + ".part";
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) cb(new TooLarge());
      else cb(null, chunk);
    },
  });
  try {
    await pipeline(req, counter, fs.createWriteStream(temp));
    fs.renameSync(temp, target);
    return size;
  } catch (err) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw err;
  }
}

/** GET /f/<id>/<name>: serves the file with a useful Content-Type, supporting single byte ranges (video seeking). */
export function serveFile(store: Store, dir: string, id: string, rawName: string, req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (!FILE_ID_RE.test(id)) return false;
  const rec = store.getFile(id);
  let name: string;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return false;
  }
  if (!rec || rec.expired || rec.name !== name) return false;
  const file = path.join(dir, id, rec.name);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  const type = rec.contentType;
  const headers: http.OutgoingHttpHeaders = {
    "content-type": type,
    "content-disposition": `${inline(type) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(rec.name)}`,
    "x-content-type-options": "nosniff",
    "cache-control": "private, max-age=31536000, immutable",
    "accept-ranges": "bytes",
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : stat.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : stat.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, stat.size - 1);
    if (start > end) {
      res.writeHead(416, { "content-range": `bytes */${stat.size}` });
      res.end();
      return true;
    }
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${stat.size}`, "content-length": end - start + 1 });
    if (req.method === "HEAD") res.end();
    else fs.createReadStream(file, { start, end }).pipe(res);
    return true;
  }
  res.writeHead(200, { ...headers, "content-length": stat.size });
  if (req.method === "HEAD") res.end();
  else fs.createReadStream(file).pipe(res);
  return true;
}

export function removeFile(dir: string, id: string): void {
  fs.rmSync(path.join(dir, id), { recursive: true, force: true });
}

/**
 * Retention: deletes files older than `days` from disk and marks them expired (the message stays, its link 404s).
 * Returns the affected message ids.
 */
export function expireFiles(store: Store, dir: string, days: number): number[] {
  if (days <= 0) return [];
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const messageIds: number[] = [];
  for (const f of store.filesOlderThan(cutoff)) {
    removeFile(dir, f.id);
    if (f.messageId) {
      store.markFileExpired(f.id);
      messageIds.push(f.messageId);
    } else store.deleteFileRecord(f.id);
  }
  return messageIds;
}
