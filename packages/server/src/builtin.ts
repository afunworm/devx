// Connectors that come with /dev/x. Each is a program of its own that uses /dev/x only through CONNECTORS.md, like any other
// connector. The difference is that the server starts it, and stops it, so nobody has to run it or give it a token.
import { type ChildProcess, fork } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe as email } from "./email/describe.js";

const BUILTIN: Record<string, { describe: unknown; main: string }> = {
  email: { describe: email, main: "./email/main.js" },
};
const FIRST_RESTART_MS = 2_000;
const MAX_RESTART_MS = 5 * 60_000;
/** It ran this long: whatever was wrong before is over. */
const STABLE_MS = 10 * 60_000;
/** Nothing of the server's own: no tokens, no data folder. */
const ENV = ["PATH", "Path", "SystemRoot", "TZ", "LANG", "NODE_ENV", "NODE_EXTRA_CA_CERTS"];

export class Builtin {
  private readonly children = new Map<string, { child: ChildProcess | null; timer?: NodeJS.Timeout; stopped: boolean }>();

  constructor(
    private readonly log: (text: string) => void,
    /** Where the server listens, for programs on this machine. */
    private readonly serverUrl: () => string,
  ) {}

  names = (): string[] => Object.keys(BUILTIN);
  describe = (name: string): unknown => (Object.hasOwn(BUILTIN, name) ? BUILTIN[name]!.describe : null);
  running = (name: string): boolean => this.children.has(name);

  start(name: string, token: string): void {
    const state: { child: ChildProcess | null; timer?: NodeJS.Timeout; stopped: boolean } = { child: null, stopped: false };
    this.children.set(name, state);
    let wait = FIRST_RESTART_MS;
    const run = () => {
      const started = Date.now();
      const child = fork(fileURLToPath(new URL(BUILTIN[name]!.main, import.meta.url)), [], {
        env: Object.fromEntries(ENV.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]]))),
        execArgv: [],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      state.child = child;
      for (const out of [child.stdout!, child.stderr!]) createInterface({ input: out }).on("line", (l) => this.log(`${name}: ${l}`));
      child.on("error", (err) => this.log(`${name}: ${err.message}`));
      child.send({ token, serverUrl: this.serverUrl() }, () => {}); // not in its environment, where others could read it
      child.on("close", (code) => {
        if (state.stopped) return;
        if (Date.now() - started > STABLE_MS) wait = FIRST_RESTART_MS;
        this.log(`${name}: ended (${code}). Starting again in ${wait / 1000} s`);
        state.timer = setTimeout(run, wait);
        wait = Math.min(wait * 2, MAX_RESTART_MS);
      });
    };
    run();
  }

  stop(name: string): void {
    const state = this.children.get(name);
    if (!state) return;
    this.children.delete(name);
    state.stopped = true;
    clearTimeout(state.timer);
    const { child } = state;
    if (!child || child.exitCode !== null) return;
    // It may be sending something: give it the time to say whether that worked.
    if (child.connected) child.disconnect();
    setTimeout(() => child.kill("SIGKILL"), 8_000).unref();
  }

  /** The server stops: what it's doing is marked as unfinished, and the next start says so. */
  close(): void {
    for (const [name, { child }] of [...this.children]) {
      this.stop(name);
      child?.kill();
    }
  }
}
