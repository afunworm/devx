// ENCRYPTION_KEY: what secrets in the database are encrypted with, and plugins' secrets are computed from. It's only in the
// environment, so a copy of the database or the data folder has no secrets in it.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import type { Store } from "./store.js";

const MIN_KEY = 32;
/** In the settings table: something encrypted, to notice that the key is another one. */
const CHECK = "key-check";
/** A plugin's secret that isn't computed from our key, but came with it from another server: kept, encrypted. */
const KEPT = "kept:";

/** Throws with what to do. */
export function keyFrom(text: string | undefined): Buffer {
  const t = text?.trim() ?? "";
  if (t.length < MIN_KEY)
    throw new Error(`ENCRYPTION_KEY ${t ? `is too short: it needs ${MIN_KEY} characters or more` : "isn't set"}. Put a long random text in the environment (in Dokploy: the app's Environment tab), for example from your password manager, and keep a copy of it: without it, saved secrets can't be read`);
  return createHash("sha256").update(t).digest();
}

export const keyFor = (key: Buffer, what: string, app = "devx"): Buffer => createHmac("sha256", key).update(`${app} ${what}`).digest();

/** AES-256-GCM. `what` is bound to it, so a value can't be moved to another plugin or setting in the database. */
export function encrypt(key: Buffer, what: string, value: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFor(key, "settings"), iv).setAAD(Buffer.from(what));
  return Buffer.concat([iv, c.update(value, "utf8"), c.final(), c.getAuthTag()]);
}
/** Null: it can't be read, for example because it was encrypted with another key. */
export function decrypt(key: Buffer, what: string, data: Buffer, app?: string): string | null {
  try {
    const d = createDecipheriv("aes-256-gcm", keyFor(key, "settings", app), data.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(what)).setAuthTag(data.subarray(-16));
    return Buffer.concat([d.update(data.subarray(12, -16)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export const newKeyId = (): string => randomBytes(16).toString("hex");
const computed = (key: Buffer, keyId: string) => createHmac("sha256", key).update(keyId).digest("hex");
/** A plugin's secret. A new key id makes a new one. */
export const secretOf = (key: Buffer, keyId: string): string => (isKept(keyId) && decrypt(key, "plugin secret", Buffer.from(keyId.slice(KEPT.length), "base64"))) || `dxp_${computed(key, keyId)}`;
/** How devchat computed them. */
export const devchatSecret = (key: Buffer, keyId: string): string => `dcp_${computed(key, keyId)}`;
/** A key id for a secret that has to stay as it is. */
export const keepSecret = (key: Buffer, secret: string): string => KEPT + encrypt(key, "plugin secret", secret).toString("base64");
/** It came from another server. Such a plugin may only know the names that devchat used, so it gets those too. */
export const isKept = (keyId: string): boolean => keyId.startsWith(KEPT);

/** Is it the key this database was used with? `reset`: use it from now on anyway. */
export function checkKey(store: Pick<Store, "getSetting" | "setSetting">, key: Buffer, reset = false): boolean {
  const saved = store.getSetting(CHECK);
  if (saved && typeof saved !== "string" && decrypt(key, CHECK, saved) !== null) return true;
  if (saved && !reset) return false;
  store.setSetting(CHECK, encrypt(key, CHECK, "ok"));
  return true;
}
