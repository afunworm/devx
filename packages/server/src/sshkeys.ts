// Parsing OpenSSH public keys ("ssh-ed25519 AAAA… comment") for SSH-native mode.
import { createHash } from "node:crypto";
import ssh2 from "ssh2";

export interface ParsedPublicKey {
  algo: string;
  /** base64 key blob */
  publicKey: string;
  /** SHA256:… like `ssh-keygen -lf` */
  fingerprint: string;
  comment: string;
}

export function fingerprintOf(blob: Buffer): string {
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

/** Parses one public key line; throws with a readable message if it isn't one. */
export function parsePublicKey(line: string): ParsedPublicKey {
  const text = line.trim();
  if (/PRIVATE KEY/.test(text)) throw new Error("That's a private key. Use the .pub file.");
  const parsed = ssh2.utils.parseKey(text);
  if (parsed instanceof Error) throw new Error(`Not an SSH public key: ${parsed.message}`);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key || key.isPrivateKey()) throw new Error("Not an SSH public key");
  const blob = key.getPublicSSH();
  return { algo: key.type, publicKey: blob.toString("base64"), fingerprint: fingerprintOf(blob), comment: text.split(/\s+/).slice(2).join(" ") };
}
