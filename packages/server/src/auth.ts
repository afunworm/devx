// Password hashing, tokens, invite codes and login rate limiting.
// Passwords use scrypt (memory-hard, built into Node) so the server has no extra native dependency.
import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };

function scryptAsync(password: string, salt: Buffer, N: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, keylen, { N, r, p, maxmem: SCRYPT.maxmem }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** Returns `scrypt$N$r$p$<salt b64>$<hash b64>`. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, saltB64, hashB64] = stored.split("$");
  if (alg !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const key = await scryptAsync(password, Buffer.from(saltB64, "base64"), Number(n), Number(r), Number(p), expected.length);
  return timingSafeEqual(key, expected);
}

/** SHA-256, hex. Tokens and invite codes are random and long, so a fast hash is enough. */
export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A device token, e.g. `dct_3q2…` (32 random bytes). Shown once; only its hash is stored. */
export function newToken(): string {
  return "dct_" + randomBytes(32).toString("base64url");
}

/** A bot's token, e.g. `bot_5f0c…` (20 random bytes). Only letters, digits and _, so a double click selects it all. */
export function newBotToken(): string {
  return "bot_" + randomBytes(20).toString("hex");
}

/** A connector's token, e.g. `con_5f0c…`. */
export function newConnectorToken(): string {
  return "con_" + randomBytes(20).toString("hex");
}

// Crockford base32 without I, L, O, U: easy to read out loud or type.
const INVITE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A one-time invite code like `7QX4-K2MP-9PDH` (60 bits). */
export function newInviteCode(length = 3): string {
  const groups: string[] = [];
  for (let g = 0; g < length; g++) {
    let s = "";
    for (let i = 0; i < 4; i++) s += INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)];
    groups.push(s);
  }
  return groups.join("-");
}

/** Invite codes compare without case, spaces or dashes. */
export function normalizeInvite(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "");
}

/**
 * Counts failed logins per key (e.g. `ip|username` and `ip`) in a sliding window.
 * In memory: a restart clears it, which is fine for a small team server.
 */
export class RateLimiter {
  private failures = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  private recent(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  blocked(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length >= this.max;
  }

  fail(key: string, now = Date.now()): void {
    const list = this.recent(key, now);
    list.push(now);
    this.failures.set(key, list);
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}
