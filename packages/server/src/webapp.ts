// The web app for phones (/webapp): its files, and the cookie that keeps a browser signed in.
import { createHash } from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { baseFrom } from "./welcome.js";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

const COOKIE = "devx_session";
/** Browsers keep cookies for at most 400 days. */
const COOKIE_DAYS = 400;

/** Sent by the web app when it signs in: the token then goes into the cookie, where no script can read it. */
export const WEB_HEADER = "x-devx-web";

export const cookieToken = (req: http.IncomingMessage): string | null => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? "")?.[1] ?? null;

/** "" signs out. No Secure flag: inside Pangolin this is plain http, and browsers would drop the cookie. */
export const sessionCookie = (token: string): string => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? COOKIE_DAYS * 86_400 : 0}`;

/** The request comes from a page of this server. Browsers always send Origin with what changes something, and with WebSockets. */
export function sameOrigin(req: http.IncomingMessage): boolean {
  try {
    return new URL(req.headers.origin ?? "").host === req.headers.host;
  } catch {
    return false;
  }
}

/** Serves the files built by packages/web. They are read once, and addressed with a hash so that browsers can keep them. */
export class WebFiles {
  private files: Map<string, { type: string; body: Buffer; gzip: Buffer | null }> | null = null;
  private hash = "";

  constructor(
    private readonly dir: string,
    private readonly version: string,
  ) {}

  private load() {
    const files = new Map<string, { type: string; body: Buffer; gzip: Buffer | null }>();
    const hash = createHash("sha256").update(this.version);
    for (const name of fs.existsSync(this.dir) ? fs.readdirSync(this.dir).sort() : []) {
      const type = TYPES[path.extname(name)];
      if (!type) continue;
      const body = fs.readFileSync(path.join(this.dir, name));
      hash.update(body);
      files.set(name, { type, body, gzip: type === "image/png" ? null : zlib.gzipSync(body) });
    }
    this.hash = hash.digest("base64url").slice(0, 12);
    const index = files.get("index.html");
    if (index) {
      index.body = Buffer.from(index.body.toString("utf8").replaceAll("{{HASH}}", this.hash).replaceAll("{{VERSION}}", this.version));
      index.gzip = zlib.gzipSync(index.body);
    }
    return (this.files = files);
  }

  /** Returns false if there's no such file. */
  serve(name: string, req: http.IncomingMessage, res: http.ServerResponse, hash: string | null): boolean {
    const f = (this.files ?? this.load()).get(name || "index.html");
    if (!f) return false;
    const gzip = f.gzip && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    const body = gzip ? f.gzip! : f.body;
    res.writeHead(200, {
      "content-type": f.type,
      "content-length": body.length,
      ...(gzip ? { "content-encoding": "gzip" } : {}),
      vary: "Accept-Encoding",
      "cache-control": hash === this.hash ? "private, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      // Only this server's own files and data: an injected script couldn't run, or send anything elsewhere.
      "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self'; manifest-src 'self'; connect-src 'self' ${baseFrom(req.headers.host).replace("http", "ws")}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }
}
