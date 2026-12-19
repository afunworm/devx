// Bundles the web app into dist/, which the server serves at /webapp. Works in PowerShell and sh.
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const here = import.meta.dirname;
const dist = path.join(here, "dist");
const shim = (name) => path.join(here, "src", "shims", name);
fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(here, "static"), dist, { recursive: true });
await build({
  entryPoints: [path.join(here, "src", "main.ts")],
  outfile: path.join(dist, "app.js"),
  bundle: true,
  minify: true,
  format: "iife",
  target: ["safari16", "chrome109", "firefox115"],
  legalComments: "none",
  // The chat logic is shared with the terminal client. The browser never runs the parts that need these.
  alias: { "node:events": shim("events.ts"), "node:fs": shim("empty.ts"), "node:os": shim("empty.ts"), "node:path": shim("empty.ts"), "node:stream": shim("empty.ts") },
  logLevel: "warning",
});
console.log(`packages/web/dist/app.js (${(fs.statSync(path.join(dist, "app.js")).size / 1024).toFixed(0)} KB)`);
