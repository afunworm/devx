// What a plugin may reach, signed by the chat server. The gateway checks it, so the runner can't widen it.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface Grant {
  name: string;
  hosts: string[];
}

const mac = (key: string, payload: string) => createHmac("sha256", key).update(payload).digest();

export function makeGrant(key: string, grant: Grant): string {
  const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return `${payload}.${mac(key, payload).toString("base64url")}`;
}

/** Null: not one of ours. */
export function readGrant(key: string, text: string): Grant | null {
  const [payload = "", sig = ""] = text.split(".");
  const want = mac(key, payload);
  const got = Buffer.from(sig, "base64url");
  if (!key || got.length !== want.length || !timingSafeEqual(got, want)) return null;
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Grant;
}
