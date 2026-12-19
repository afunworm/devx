// The SSO sign-in as shown in a terminal: a QR code to scan with a phone, with the short address and code next to it.
import qrcode from "qrcode-generator";
import { displayWidth, osc8 } from "./format.js";

const QUIET = 2; // light modules around the code

/** Half-block rows (two modules per character), black on white whatever the terminal's colors are. */
export function qrRows(text: string): string[] {
  const qr = qrcode(0, "L");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
  const rows: string[] = [];
  for (let r = -QUIET; r < n + QUIET; r += 2) {
    let line = "";
    for (let c = -QUIET; c < n + QUIET; c++) line += [" ", "▄", "▀", "█"][(dark(r, c) ? 2 : 0) + (dark(r + 1, c) ? 1 : 0)];
    rows.push(line);
  }
  return rows;
}

/** What to show for a device-code sign-in. Beside each other if it fits, else below; no QR code if the terminal is too small. */
export function signInPanel(o: { verificationUri: string; verificationUriComplete: string | null; userCode: string }, cols: number, rows: number): string {
  const full = o.verificationUriComplete ?? o.verificationUri;
  // The short address is easy to type on a phone; as a link it opens the full one, code included.
  const text = ["Scan this with your phone, or open", "this address on any device:", "", o.verificationUri, "", `and enter the code:  ${o.userCode}`];
  const styled = text.map((l) => (l === o.verificationUri ? osc8(full, `\x1b[1m${l}\x1b[0m`) : l.replace(o.userCode, `\x1b[1m${o.userCode}\x1b[0m`)));
  const qr = qrRows(full);
  const w = qr[0]!.length;
  const textW = Math.max(...text.map(displayWidth));
  const paint = (l: string) => `\x1b[30;107m${l}\x1b[0m`;
  if (cols >= w + 3 + textW && rows >= qr.length + 2) {
    const top = Math.floor((qr.length - text.length) / 2);
    return qr.map((l, i) => paint(l) + (styled[i - top] ? `   ${styled[i - top]}` : "")).join("\n");
  }
  if (cols >= w && rows >= qr.length + text.length + 3) return [...qr.map(paint), "", ...styled].join("\n");
  return ["Open this address on any device:", ...styled.slice(2)].join("\n");
}
