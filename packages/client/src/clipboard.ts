// Reads an image from the system clipboard as PNG (for /paste). Not available over SSH.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function run(cmd: string, args: string[], opts: { encoding?: "buffer" } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { encoding: "buffer", maxBuffer: 200 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
  );
}

/** PNG bytes of the clipboard image, or null if the clipboard holds no image. */
export async function readClipboardImage(): Promise<Buffer | null> {
  if (process.platform === "win32") {
    // Windows PowerShell 5.1 ships with every Windows; the clipboard needs an STA thread.
    const file = path.join(os.tmpdir(), `devx-paste-${process.pid}-${Date.now()}.png`);
    const script =
      "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;" +
      "$i=[System.Windows.Forms.Clipboard]::GetImage();" +
      `if($i){$i.Save('${file.replace(/'/g, "''")}',[System.Drawing.Imaging.ImageFormat]::Png);'ok'}else{'none'}`;
    const out = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script])).toString().trim();
    if (out !== "ok") return null;
    try {
      return fs.readFileSync(file);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
  if (process.platform === "darwin") {
    const file = path.join(os.tmpdir(), `devx-paste-${process.pid}-${Date.now()}.png`);
    const script = `try
  set png to the clipboard as «class PNGf»
  set f to open for access POSIX file "${file}" with write permission
  write png to f
  close access f
  return "ok"
on error
  return "none"
end try`;
    const out = (await run("osascript", ["-e", script])).toString().trim();
    if (out !== "ok") return null;
    try {
      return fs.readFileSync(file);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
  // Linux: Wayland first, then X11.
  for (const [cmd, args] of [
    ["wl-paste", ["--no-newline", "--type", "image/png"]],
    ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]],
  ] as const) {
    try {
      const buf = await run(cmd, [...args]);
      if (buf.length > 8 && buf[0] === 0x89) return buf;
    } catch {
      /* try the next one */
    }
  }
  return null;
}
