// New-message alerts: a desktop toast when running locally, the terminal bell over SSH (or as a fallback).
import { isSSH, type ClientConfig } from "./config.js";

type NotifierLib = {
  notify(opts: { title: string; message: string; sound?: boolean; wait?: boolean; appID?: string }, cb?: (err: unknown) => void): void;
};
let lib: NotifierLib | null | undefined;

async function loadLib(): Promise<NotifierLib | null> {
  if (lib !== undefined) return lib;
  try {
    lib = ((await import("node-notifier")) as unknown as { default: NotifierLib }).default;
  } catch {
    lib = null;
  }
  return lib;
}

export type NotifyMode = NonNullable<ClientConfig["notifications"]>;

/**
 * Returns a notify(title, body) function.
 * `bellOut` is where the bell goes (the terminal; an SSH channel in SSH-native mode).
 * `remote` = the user's screen isn't this machine's desktop: bell only.
 */
export function createNotifier(mode: NotifyMode, bellOut: { write(s: string): unknown } = process.stdout, remote = isSSH()) {
  const bell = () => void bellOut.write("\x07");
  return (title: string, message: string): void => {
    if (mode === "off") return;
    if (mode === "bell" || remote) return bell();
    void loadLib().then((n) => {
      if (!n) return bell();
      n.notify({ title, message: message.length > 200 ? message.slice(0, 199) + "…" : message, sound: true, wait: false, appID: "/dev/x" }, (err) => {
        if (err) bell();
      });
    });
  };
}
