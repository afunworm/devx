// Runs the chat UI on any terminal streams: the local console (devx), or an SSH channel (SSH-native mode).
import React from "react";
import { render } from "ink";
import { readClipboardImage } from "./clipboard.js";
import { downloadGiphy } from "./gif.js";
import { Hub, type HubOptions } from "./hub.js";
import { detectImageMode, type ImageMode, type ResolvedImageMode, imageModes } from "./images.js";
import { loadConfig, saveConfig } from "./config.js";
import type { Device } from "./panels.js";
import { createNotifier, type NotifyMode } from "./notify.js";
import { App } from "./tui/App.js";

export { SignInFlow, type SignedIn } from "./signin.js";
export interface RunChatOptions {
  /** This server only, with this token (SSH mode). Without it: the servers in the config file, and people can add more. */
  serverUrl?: string;
  token?: string;
  /** Base for file links shown to the user (default: serverUrl). */
  linkBase?: string;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  notifications?: NotifyMode;
  images?: ImageMode;
  /** Terminal name (TERM) when it isn't this process's, e.g. an SSH client's. */
  term?: string;
  /** /upload may read local files. */
  localFiles?: boolean;
  /** /paste may read the local clipboard. */
  clipboard?: boolean;
  /** The user isn't at this machine's desktop: bell instead of desktop toasts. */
  remote?: boolean;
  /** Pass Ink's console patching (off when embedded in the server, so its logs aren't swallowed). */
  patchConsole?: boolean;
  signal?: AbortSignal;
  /** This client's version: offers an update when a server has another one. */
  version?: string;
  /** The server it was downloaded from. */
  downloadedFrom?: string;
  deviceName?: string;
  /** Offered as the first server's address. */
  suggested?: string;
  /** Starts with signing in, to this address if it isn't empty. */
  signIn?: string;
}

export async function runChat(o: RunChatOptions): Promise<{ update: ReturnType<Hub["update"]> }> {
  const stdout = o.stdout ?? process.stdout;
  const stdin = o.stdin ?? process.stdin;
  let alerts: NotifyMode = o.notifications ?? "auto";
  let images: ImageMode = o.images ?? "auto";
  let notify = createNotifier(alerts, stdout, o.remote);
  const resolved = (): ResolvedImageMode => (images === "auto" ? detectImageMode(o.remote ? {} : process.env, o.term ?? process.env.TERM) : images);
  let imageMode = resolved();
  // In /settings. Not where this runs on the server, for someone else's terminal.
  const device: Device = {
    choices: { notifications: ["auto", "bell", "off"], images: imageModes },
    get: (name) => (name === "images" ? images : alerts),
    set: (name, value) => {
      if (name === "images") {
        images = value as ImageMode;
        imageMode = resolved();
      } else notify = createNotifier((alerts = value as NotifyMode), stdout, o.remote);
      saveConfig({ ...loadConfig(), [name]: value });
    },
  };
  const options: HubOptions = {
    only: o.serverUrl ? { serverUrl: o.serverUrl, token: o.token ?? "", linkBase: o.linkBase } : undefined,
    notify: (title, body) => notify(title, body),
    model: { localFiles: o.localFiles ?? true, clipboard: o.clipboard ?? true, readClipboardImage, downloadGiphy: (id) => downloadGiphy(id), version: o.version, downloadedFrom: o.downloadedFrom, ...(o.serverUrl ? {} : { device }) },
    deviceName: o.deviceName,
    suggested: o.suggested,
  };
  const hub = new Hub(options);

  hub.start(o.signIn);
  const app = render(React.createElement(App, { hub, imageMode: () => imageMode }), {
    stdin,
    stdout,
    alternateScreen: true,
    exitOnCtrlC: true,
    interactive: true,
    patchConsole: o.patchConsole ?? true,
  });
  const abort = () => app.unmount();
  o.signal?.addEventListener("abort", abort, { once: true });
  try {
    await app.waitUntilExit();
  } finally {
    o.signal?.removeEventListener("abort", abort);
    hub.close();
  }
  return { update: hub.update() };
}

export { Hub } from "./hub.js";
export { detectImageMode } from "./images.js";
export { Api } from "./api.js";
export { signInPanel } from "./qr.js";
