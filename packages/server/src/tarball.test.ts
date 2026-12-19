import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withServerUrl } from "./tarball.js";
import { call, start } from "./testkit.js";

test("client package: the server's address is written into defaults.json, the rest is untouched", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "devx-tar-"));
  try {
    const dist = path.join(dir, "package", "dist");
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, "a.js"), "x".repeat(1500));
    fs.writeFileSync(path.join(dist, "defaults.json"), "{}".padEnd(512));
    fs.writeFileSync(path.join(dist, "z.js"), "last");
    // Relative names with cwd: GNU tar reads "C:" in a path as a host name.
    execFileSync("tar", ["-czf", "c.tgz", "package"], { cwd: dir });
    const { base, stop } = await start({ clientTarball: path.join(dir, "c.tgz"), publicUrl: "https://chat.example.com" });
    try {
      fs.writeFileSync(path.join(dir, "got.tgz"), Buffer.from(await (await fetch(`${base}/install/devx.tgz`)).arrayBuffer()));
    } finally {
      await stop();
    }
    fs.mkdirSync(path.join(dir, "out"));
    execFileSync("tar", ["-xzf", "../got.tgz"], { cwd: path.join(dir, "out") });
    const read = (f: string) => fs.readFileSync(path.join(dir, "out", "package", "dist", f), "utf8");
    assert.deepEqual(JSON.parse(read("defaults.json")), { serverUrl: "https://chat.example.com" });
    assert.equal(read("a.js"), "x".repeat(1500));
    assert.equal(read("z.js"), "last");
    const orig = fs.readFileSync(path.join(dir, "c.tgz"));
    assert.equal(withServerUrl(orig, "http://" + "x".repeat(600)), orig);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("login: sso only counts when SSO is configured", async () => {
  const oidc = { issuer: "https://id.example.com", clientId: "x", clientSecret: null, usernameClaim: "preferred_username", autoCreate: false };
  for (const [over, want] of [[{ defaultLogin: "sso" }, "password"], [{ defaultLogin: "sso", oidc }, "sso"], [{ oidc }, "password"]] as const) {
    const { base, stop } = await start(over);
    try {
      assert.equal((await call(base, "GET", "/api/info")).body.login, want);
    } finally {
      await stop();
    }
  }
});
