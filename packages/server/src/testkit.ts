// Shared helpers for the server tests.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { parseServerMessage, type ServerMessage } from "@devx/protocol";
import { createApp, type AppConfig } from "./app.js";
import type { PluginLimits } from "./plugins.js";
import { keyFrom } from "./key.js";
import { Store } from "./store.js";

export async function start(over: Partial<AppConfig> = {}, fetchImpl?: typeof fetch, opts: { log?: (m: string) => void; pluginLimits?: PluginLimits; connectorRunMs?: number; connectorTypingMs?: number; restart?: () => void } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "devx-test-"));
  const store = new Store(":memory:");
  const key = keyFrom("for the tests only, 32 characters or more");
  const cfg: AppConfig = { dataDir, key, maxUploadBytes: 1024 * 1024, fileRetentionDays: 0, sshPort: 0, allowExport: true, oidc: null, defaultLogin: "password", giphyApiKey: null, pluginRunner: null, publicUrl: null, clientTarball: path.join(dataDir, "none.tgz"), webDir: path.join(dataDir, "web"), version: "test", ...over };
  const app = createApp(store, cfg, { log: () => {}, fetch: fetchImpl, ...opts });
  // Windows may hand out any port from 1024 up, and fetch refuses some of those ("bad port", e.g. 6667, the highest is 10080).
  for (;;) {
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    if ((app.server.address() as AddressInfo).port > 10080) break;
    await new Promise((r) => app.server.close(r));
  }
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const stop = async () => {
    await app.close();
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { store, app, base, dataDir, key, stop };
}

export async function call(base: string, method: string, p: string, body?: unknown, token?: string) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

/** Opens a socket and collects server messages; `next(type)` waits for the next one of that type. */
export function connect(base: string, token: string) {
  const ws = new WebSocket(base.replace("http", "ws") + "/ws", { headers: { authorization: `Bearer ${token}` } });
  const queue: ServerMessage[] = [];
  const waiters: { type: string; resolve: (m: ServerMessage) => void }[] = [];
  ws.on("message", (d) => {
    const m = parseServerMessage(d.toString())!;
    assert.ok(m, `unparseable server message ${d}`);
    const i = waiters.findIndex((w) => w.type === m.type);
    if (i >= 0) waiters.splice(i, 1)[0]!.resolve(m);
    else queue.push(m);
  });
  const next = <T extends ServerMessage["type"]>(type: T, ms = 2000) =>
    new Promise<Extract<ServerMessage, { type: T }>>((resolve, reject) => {
      const i = queue.findIndex((m) => m.type === type);
      if (i >= 0) return resolve(queue.splice(i, 1)[0] as any);
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), ms);
      waiters.push({ type, resolve: (m) => (clearTimeout(t), resolve(m as any)) });
    });
  const drain = () => queue.splice(0);
  return { ws, next, drain, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

