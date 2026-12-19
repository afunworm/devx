// The client package as downloaded: the same for everyone except dist/defaults.json, which gets this server's address,
// so it's offered as the first server. pack-client.mjs makes that file exactly one tar block (512 bytes, padded with spaces),
// so replacing its content leaves the tar headers (size, checksum) valid.
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;
const NAME = "package/dist/defaults.json";

export function withServerUrl(tgz: Buffer, serverUrl: string): Buffer {
  const content = Buffer.from(JSON.stringify({ serverUrl }));
  if (content.length > BLOCK) return tgz;
  const tar = gunzipSync(tgz);
  for (let at = 0; at + BLOCK <= tar.length; ) {
    const name = tar.toString("utf8", at, at + 100).replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(tar.toString("ascii", at + 124, at + 136), 8) || 0;
    if (name === NAME && size === BLOCK) {
      tar.fill(" ", at + BLOCK, at + 2 * BLOCK);
      content.copy(tar, at + BLOCK);
      return gzipSync(tar);
    }
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  return tgz;
}
