// The live WebSocket connection, with automatic reconnect (1s, 2s, 4s … up to 30s).
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { parseServerMessage, type ClientMessage, type ServerMessage } from "@devx/protocol";

export type ConnState = "connecting" | "online" | "offline" | "signed-out";

export interface ConnectionEvents {
  state: [ConnState, string?];
  message: [ServerMessage];
}

export class Connection extends EventEmitter<ConnectionEvents> {
  private ws: WebSocket | null = null;
  private retry = 0;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  state: ConnState = "connecting";

  constructor(
    private readonly serverUrl: string,
    private readonly token: string,
  ) {
    super();
  }

  start(): void {
    this.closed = false;
    this.open();
  }

  private setState(s: ConnState, detail?: string) {
    this.state = s;
    this.emit("state", s, detail);
  }

  private open() {
    const url = new URL("/ws", this.serverUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.setState("connecting");
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.token}` }, handshakeTimeout: 10_000 });
    this.ws = ws;

    ws.on("open", () => {
      this.retry = 0;
      this.setState("online");
    });
    ws.on("message", (data) => {
      const msg = parseServerMessage(data.toString());
      if (msg) this.emit("message", msg);
    });
    ws.on("unexpected-response", (_req, res) => {
      if (res.statusCode === 401) {
        this.closed = true;
        this.setState("signed-out", "This device was signed out");
      }
      ws.terminate();
    });
    ws.on("error", () => {
      /* 'close' follows and schedules the retry */
    });
    ws.on("close", (code) => {
      this.ws = null;
      if (code === 4001) {
        this.closed = true;
        this.setState("signed-out", "This device was signed out");
      }
      if (this.closed) return;
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++);
      this.setState("offline", `reconnecting in ${Math.round(delay / 1000)}s`);
      this.timer = setTimeout(() => this.open(), delay);
    });
  }

  /** Sends if online; returns false otherwise. */
  send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
  }
}
