// The live connection: reconnects by itself, and checks itself when the phone wakes up.
import { parseServerMessage, type ClientMessage, type ServerMessage } from "@devx/protocol";
import type { Api, ApiError, ConnState } from "devx/web";

const PONG_MS = 4_000;
const CONNECT_MS = 10_000;

export class Socket {
  private ws: WebSocket | null = null;
  private retry = 0;
  private timer = 0;
  private pong = 0;
  private stopped = false;

  constructor(
    private readonly api: Api,
    private readonly onMessage: (m: ServerMessage) => void,
    private readonly onState: (s: ConnState, detail?: string) => void,
  ) {}

  open(): void {
    clearTimeout(this.timer);
    this.drop();
    if (this.stopped) return;
    this.onState("connecting");
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    this.ws = ws;
    let opened = false;
    const giveUp = setTimeout(() => !opened && ws === this.ws && this.lost(false), CONNECT_MS);
    ws.onopen = () => {
      opened = true;
      this.retry = 0;
      this.onState("online");
    };
    ws.onmessage = (e) => {
      clearTimeout(this.pong);
      const m = parseServerMessage(String(e.data));
      if (m) this.onMessage(m);
    };
    ws.onclose = (e) => {
      clearTimeout(giveUp);
      if (ws !== this.ws) return;
      if (e.code === 4001) return this.signedOut();
      this.lost(opened);
    };
  }

  private drop() {
    clearTimeout(this.pong);
    const old = this.ws;
    this.ws = null;
    old?.close();
  }

  private signedOut() {
    this.stopped = true;
    this.drop();
    this.onState("signed-out");
  }

  private lost(wasOpen: boolean) {
    this.drop();
    const delay = Math.min(15_000, 1000 * 2 ** this.retry++);
    this.onState("offline", "is Pangolin connected? Trying again…");
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.open(), delay);
    // A browser doesn't say why a WebSocket was refused: ask whether we're still signed in.
    if (!wasOpen) this.api.me().catch((err: ApiError) => err.status === 401 && this.signedOut());
  }

  /** The app is on screen again, or the network is back: a phone may have cut the connection without telling. */
  wake(): void {
    if (this.stopped) return;
    if (this.ws?.readyState === WebSocket.CONNECTING) return;
    if (!this.send({ type: "ping" })) {
      this.retry = 0;
      return this.open();
    }
    clearTimeout(this.pong);
    this.pong = window.setTimeout(() => this.open(), PONG_MS);
  }

  send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }
}
