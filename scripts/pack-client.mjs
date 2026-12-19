// Builds dist-pack/devx.tgz: the client as one installable package (the shared protocol bundled inside),
// so any machine can run: npm i -g http://devx.internal/install/devx.tgz
// Run after `npm run build`. Works in PowerShell and sh.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, "dist-pack");
const stage = path.join(out, "stage");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });

const noTests = (src) => !/\.test\.(js|d\.ts|js\.map|d\.ts\.map)$/.test(src);
const client = path.join(root, "packages", "client");
const protocol = path.join(root, "packages", "protocol");
for (const dir of [client, protocol]) if (!fs.existsSync(path.join(dir, "dist"))) throw new Error(`${dir}/dist missing: run npm run build first`);

fs.cpSync(path.join(client, "dist"), path.join(stage, "dist"), { recursive: true, filter: noTests });
fs.cpSync(path.join(client, "examples"), path.join(stage, "examples"), { recursive: true });
// The shared protocol goes inside as dist/protocol; imports of "@devx/protocol" become relative paths.
fs.cpSync(path.join(protocol, "dist"), path.join(stage, "dist", "protocol"), { recursive: true, filter: noTests });
const protoPkg = JSON.parse(fs.readFileSync(path.join(protocol, "package.json"), "utf8"));
const rewrite = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "protocol" || dir !== path.join(stage, "dist")) rewrite(p);
      continue;
    }
    if (!/\.(js|d\.ts)$/.test(e.name)) continue;
    let rel = path.relative(dir, path.join(stage, "dist", "protocol", "index.js")).replace(/\\/g, "/");
    if (!rel.startsWith(".")) rel = "./" + rel;
    const src = fs.readFileSync(p, "utf8");
    const out = src.replace(/(["'])@devx\/protocol\1/g, `$1${rel}$1`);
    if (out !== src) fs.writeFileSync(p, out);
  }
};
rewrite(path.join(stage, "dist"));
// Filled in by the server when it serves the package (packages/server/src/tarball.ts): keep it exactly 512 bytes.
fs.writeFileSync(path.join(stage, "dist", "defaults.json"), "{}".padEnd(512));

const pkg = JSON.parse(fs.readFileSync(path.join(client, "package.json"), "utf8"));
const manifest = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  type: "module",
  bin: pkg.bin,
  exports: pkg.exports,
  engines: pkg.engines,
  files: ["dist", "examples"],
  // the protocol travels inside dist/protocol; its own dependency (zod) becomes ours
  dependencies: { ...Object.fromEntries(Object.entries(pkg.dependencies).filter(([k]) => k !== "@devx/protocol")), zod: protoPkg.dependencies.zod },
  license: "UNLICENSED",
};
fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(manifest, null, 2));
fs.writeFileSync(path.join(stage, "README.md"), "# /dev/x client\n\nRun `devx`. See `devx --help`.\n");

const file = execSync("npm pack --silent", { cwd: stage, encoding: "utf8" }).trim().split(/\r?\n/).pop();
fs.renameSync(path.join(stage, file), path.join(out, "devx.tgz"));
fs.rmSync(stage, { recursive: true, force: true });
console.log(`dist-pack/devx.tgz (/dev/x ${pkg.version}, ${(fs.statSync(path.join(out, "devx.tgz")).size / 1024).toFixed(0)} KB)`);
