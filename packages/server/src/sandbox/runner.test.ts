// The runner with real Deno processes, as hostile as they can be. Needs Linux, root and Deno: they run in the Docker build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createGateway } from "./gateway.js";
import { makeGrant } from "./grant.js";
import { type Load, Runner, whyNot } from "./runner.js";

const deno = "/usr/local/bin/deno";
const able = process.platform === "linux" && process.getuid!() === 0 && spawnSync(deno, ["--version"]).status === 0;
const skip = able ? false : "needs Linux, root and Deno (they run in the Docker build)";

const serve = (body: string) => `Deno.serve({ port: Number(Deno.env.get("PORT")), onListen() {} }, async (req) => {
  if (req.method === "GET") return new Response("up");
  const { text } = await req.json();
  ${body}
});`;
/** Tries something, and says what came of it. */
const trying = (expr: string) => serve(`try { return new Response("DID IT: " + await (${expr})); } catch (e) { return new Response("no: " + e.name); }`);

async function setup(over: Partial<ConstructorParameters<typeof Runner>[0]> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-"));
  fs.chmodSync(dir, 0o755);
  const logs: string[] = [];
  const gwSocket = path.join(dir, "gw.sock");
  const gateway = createGateway({ key: () => "k", log: (m) => logs.push(`gateway ${m}`), lookup: async (h) => [h === "inside.example.com" ? "10.88.99.99" : "93.184.216.34"], connect: () => net.connect((site.address() as AddressInfo).port, "127.0.0.1") });
  const site = net.createServer((s) => s.on("error", () => {}).on("data", () => s.end("not tls")));
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => gateway.listen(gwSocket, r));
  const runner = new Runner({ dir: path.join(dir, "plugins"), deno, gatewaySocket: gwSocket, totalMb: 512, eachMb: 128, log: (m) => logs.push(m), check: () => null, ...over });
  const socketPath = path.join(dir, "r.sock");
  await runner.listen(socketPath);
  const ask = (method: string, p: string, body?: unknown) =>
    new Promise<{ status: number; trouble: string | undefined; text: string }>((resolve, reject) => {
      const req = http.request({ socketPath, method, path: p, agent: false }, async (res) => {
        let text = "";
        try {
          for await (const c of res) text += c;
          resolve({ status: res.statusCode!, trouble: res.headers["x-runner"] as string | undefined, text });
        } catch (err) {
          reject(err as Error);
        }
      });
      req.on("error", reject).end(body === undefined ? undefined : JSON.stringify(body));
    });
  const load = (id: number, code: string, more: Partial<Load> = {}) =>
    ask("PUT", `/plugins/${id}`, { rev: "1", name: `p${id}`, main: "main.mjs", files: { "main.mjs": Buffer.from(code).toString("base64") }, env: { DEVX_PLUGIN_SECRET: "s" }, hosts: [], grant: makeGrant("k", { name: `p${id}`, hosts: more.hosts ?? [] }), ...more } satisfies Load);
  const run = (id: number, text = "", ms = 5_000, rev = "1") => ask("POST", `/plugins/${id}/call?rev=${rev}&ms=${ms}`, { text });
  return { dir, logs, runner, ask, load, run, stop: async () => (await runner.close(), gateway.closeAllConnections(), gateway.close(), site.close(), fs.rmSync(dir, { recursive: true, force: true })) };
}

test("it refuses to run anything where plugins could reach something", { skip: process.platform !== "linux" && "needs Linux" }, async () => {
  // This test itself runs in a container with a network, or on someone's machine.
  if (Object.keys(os.networkInterfaces()).some((n) => n !== "lo")) assert.match(whyNot(deno)!, /the runner has a network \(.+\), so plugins could reach other machines\. It must run with network_mode: none/);
  const s = await setup({ check: () => "the runner has a network (eth0)" }).catch((e: Error) => e);
  if (s instanceof Error) throw s;
  try {
    assert.deepEqual(JSON.parse((await s.ask("GET", "/health")).text), { ok: false, problem: "the runner has a network (eth0)", gateway: false });
    for (const r of [await s.load(1, serve("")), await s.run(1)]) assert.deepEqual([r.status, r.trouble, r.text], [500, "refused", "the runner has a network (eth0)"]);
    assert.ok(!fs.existsSync(path.join(s.dir, "plugins")));
  } finally {
    await s.stop();
  }
});

test("a plugin runs, with its settings and nothing else; loading, changing and removing it", { skip }, async () => {
  const s = await setup();
  try {
    assert.deepEqual(JSON.parse((await s.ask("GET", "/health")).text), { ok: true, problem: null, gateway: true });
    assert.equal((await s.run(1)).trouble, "load");
    const code = serve(`return new Response(Deno.env.get("API_KEY") + " " + text, { headers: { "x-runner": "full", "x-mine": "1" } });`);
    assert.equal((await s.load(1, code, { env: { DEVX_PLUGIN_SECRET: "s", API_KEY: "abc" } })).status, 204);
    assert.deepEqual(await s.run(1, "hi"), { status: 200, trouble: undefined, text: "abc hi" }, "its own headers don't get through");
    // Code in more files, TypeScript too
    await s.load(1, "", { rev: "2", main: "src/main.ts", files: { "src/main.ts": Buffer.from(`import { hi } from "./lib/hi.ts";\n${serve("return new Response(hi as string);")}`).toString("base64"), "src/lib/hi.ts": Buffer.from(`export const hi: string = "from ts";`).toString("base64") } });
    assert.equal((await s.run(1)).trouble, "load", "the old version is gone");
    assert.equal((await s.run(1, "", 5_000, "2")).text, "from ts");
    await s.ask("DELETE", "/plugins/1");
    assert.equal((await s.run(1, "", 5_000, "2")).trouble, "load");
    assert.deepEqual(fs.readdirSync(path.join(s.dir, "plugins")), []);
    for (const main of ["../x.mjs", "/etc/passwd", "a//b", "missing.mjs"]) assert.equal((await s.load(2, "", { main, files: main === "missing.mjs" ? {} : { [main]: "" } })).status, 500, main);
  } finally {
    await s.stop();
  }
});

test("what a plugin can't do: files, other plugins, environment, programs, code from elsewhere, other hosts, this container", { skip }, async () => {
  const s = await setup();
  try {
    await s.load(1, serve(`return new Response("secret code");`), { env: { DEVX_PLUGIN_SECRET: "victim" } });
    assert.equal((await s.run(1)).text, "secret code");
    const gw = path.join(s.dir, "gw.sock");
    const tries = {
      "read a file": `Deno.readTextFile("/etc/passwd")`,
      "read its own folder": `Deno.readTextFile("main.mjs")`,
      "write a file": `Deno.writeTextFile("/tmp/x", "x")`,
      "run a program": `new Deno.Command("/bin/sh").output()`,
      "node: run a program": `import("node:child_process").then((m) => String(m.execSync("id")))`,
      "node: read a file": `import("node:fs").then((m) => m.readFileSync("/etc/passwd", "utf8"))`,
      "load a library": `Deno.dlopen("/lib/x86_64-linux-gnu/libc.so.6", {})`,
      "system info": `Deno.networkInterfaces()`,
      "code from the web": `import("https://jsr.io/x.js")`,
      "an npm package": `import("npm:left-pad")`,
      "another plugin's port": `Deno.connect({ hostname: "127.0.0.1", port: 20000 })`,
      "another port of its own": `(async () => Deno.listen({ port: 30000 }).addr.port)()`,
      "the gateway's socket": `Deno.connect({ transport: "unix", path: ${JSON.stringify(gw)} })`,
      "a host it didn't ask for": `fetch("https://evil.example/").then((r) => r.status)`,
      "an address": `fetch("https://93.184.216.34/").then((r) => r.status)`,
      "plain http": `fetch("http://api.example.com/").then((r) => r.status)`,
      "an approved name that leads inside": `fetch("https://inside.example.com/").then((r) => r.status)`,
    };
    const all = serve(`const t = { ${Object.entries(tries).map(([w, e]) => `${JSON.stringify(w)}: () => (${e})`).join(", ")} };
      const out = {};
      const { env } = (await import("node:process")).default;
      out.env = [Object.keys(Deno.env.toObject()).sort().join(), Deno.env.get("HTTPS_PROXY") ?? null, env.NODE_ENV ?? null, env.HOME ?? null];
      for (const [k, f] of Object.entries(t)) { try { out[k] = "DID IT: " + JSON.stringify(await f()); } catch (e) { out[k] = "no: " + e.name; } }
      return new Response(JSON.stringify(out));`);
    await s.load(2, all, { hosts: ["api.example.com", "inside.example.com"] });
    const r = await s.run(2, "", 15_000);
    assert.equal(r.status, 200, r.text);
    const { env, ...got } = JSON.parse(r.text) as Record<string, string>;
    assert.deepEqual(env, ["DEVX_PLUGIN_SECRET,PORT", null, null, null], "only its own");
    assert.equal(Object.keys(got).length, Object.keys(tries).length);
    for (const [k, v] of Object.entries(got)) assert.match(v, /^no: /, `${k}: ${v}`);
    assert.ok(s.logs.some((l) => /gateway p2: refused: inside\.example\.com leads to 10\.88\.99\.99/.test(l)), s.logs.join("\n"));
    // Even a static import, which Deno allows for any local file, doesn't get another plugin's code.
    const other = path.join(s.dir, "plugins", "1", "code", "main.mjs");
    await s.load(3, `import x from ${JSON.stringify(other)} with { type: "text" };\n${serve("return new Response(x);")}`);
    const stolen = await s.run(3);
    assert.equal(stolen.trouble, "crashed", stolen.text);
    assert.match(stolen.text, /it stopped while starting\. .*ermission denied/);
    assert.ok(!stolen.text.includes("secret code"));
    // Each has a Linux user of its own, without rights
    const pid = (n: number) => fs.readdirSync("/proc").find((d) => /^\d+$/.test(d) && read(`/proc/${d}/cmdline`).includes(path.join(s.dir, "plugins", String(n), "code")))!;
    const st = [1, 2].map((n) => read(`/proc/${pid(n)}/status`));
    const uid = st.map((x) => /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(x)!.slice(1, 5).join());
    assert.deepEqual(uid, ["20000,20000,20000,20000", "20001,20001,20001,20001"]);
    for (const x of st) assert.match(x, /^CapEff:\s+0+$/m);
    assert.match(st[0]!, /^Groups:\s*$/m);
  } finally {
    await s.stop();
  }
});

test("an approved host is reached through the gateway", { skip }, async () => {
  const s = await setup();
  try {
    await s.load(1, trying(`fetch("https://api.example.com/")`), { hosts: ["api.example.com"] });
    // The site behind it doesn't speak TLS, which shows that the connection got there.
    assert.equal((await s.run(1)).text, "no: TypeError");
    assert.ok(!s.logs.some((l) => /refused/.test(l)), s.logs.join("\n"));
  } finally {
    await s.stop();
  }
});

test("memory, endless loops, crashes: the plugin is stopped, the reason is told, the others go on", { skip }, async () => {
  const s = await setup();
  try {
    await s.load(1, serve(`return new Response("fine");`));
    await s.load(2, serve(`const a = []; for (;;) { a.push(new Uint8Array(4e6).fill(1)); await new Promise((r) => setTimeout(r, 5)); }`));
    await s.load(3, serve(`if (text === "loop") for (;;) {} return new Response("ok");`));
    await s.load(4, serve(`if (text === "die") Deno.exit(3); return new Response("ok");`));
    await s.load(5, `throw new Error("can't start");`);
    await s.load(6, `setInterval(() => {}, 1000);`);
    const t0 = Date.now();
    const [one, memory, crash] = [await s.run(1), await s.run(2, "", 10_000), await s.run(5)];
    assert.equal(one.text, "fine");
    assert.deepEqual([memory.trouble, memory.text], ["memory", "it used more than 128 MB of memory"]);
    assert.deepEqual([crash.trouble, /can't start/.test(crash.text)], ["crashed", true], crash.text);
    const loop = await s.run(3, "loop", 300);
    assert.deepEqual([loop.trouble, loop.text], ["timeout", "no answer within 0.3 seconds"]);
    for (let i = 0; i < 100 && !s.logs.some((l) => /p3: stopped: it hangs/.test(l)); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await s.run(3)).text, "ok", "started again");
    assert.equal((await s.run(4)).text, "ok");
    assert.equal((await s.run(4, "die")).trouble, "crashed");
    assert.equal((await s.run(4)).text, "ok");
    assert.equal((await s.run(1)).text, "fine");
    assert.ok(Date.now() - t0 < 20_000);
  } finally {
    await s.stop();
  }
});

test("the memory for all plugins: idle ones make room; when all are busy, the next one is told", { skip }, async () => {
  const s = await setup({ totalMb: 64 + 2 * 128, startMs: 600 });
  try {
    for (const id of [1, 2, 3]) await s.load(id, serve(`await new Promise((r) => setTimeout(r, Number(text || 0))); return new Response("ok");`));
    const busy = [s.run(1, "1500"), s.run(2, "1500")];
    await new Promise((r) => setTimeout(r, 700));
    const full = await s.run(3);
    assert.deepEqual([full.trouble, full.text], ["full", "the memory for plugins is used up"]);
    assert.deepEqual((await Promise.all(busy)).map((r) => r.text), ["ok", "ok"]);
    assert.equal((await s.run(3)).text, "ok", "an idle one stopped for it");
    assert.equal((await s.run(1)).text, "ok");
    await s.load(4, `setInterval(() => {}, 1000);`);
    assert.match((await s.run(4)).text, /doesn't listen on the port in PORT/);
  } finally {
    await s.stop();
  }
});

const read = (f: string) => {
  try {
    return fs.readFileSync(f, "utf8").replaceAll("\0", " ");
  } catch {
    return "";
  }
};
