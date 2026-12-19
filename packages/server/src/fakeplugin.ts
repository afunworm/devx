// A fake plugin for the tests, whose answers each test sets.
import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export const THINGS = [{ name: "dice", about: "kinds of dice", list: true, actions: [{ name: "roll", example: "2d6", optional: true, hint: "roll" }] }];
type Got = { type: string; user: any; thing?: string; action?: string | null; text?: string; id: string; time: number; v: number };

export async function fakePlugin() {
  const p = {
    secret: "",
    got: [] as Got[],
    signatures: [] as boolean[],
    things: THINGS as unknown,
    run: (_r: Got, res: http.ServerResponse): unknown => (void res, { v: 1, text: "7" }),
    describe: null as null | ((res: http.ServerResponse) => void),
    url: "",
    stop: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const ok = req.headers["devx-signature"] === "v1=" + createHmac("sha256", p.secret).update(raw).digest("hex");
      p.signatures.push(ok);
      if (!ok) return void res.writeHead(401).end("{}");
      const body = JSON.parse(raw.toString("utf8")) as Got;
      p.got.push(body);
      if (body.type === "describe") return p.describe ? p.describe(res) : void res.end(JSON.stringify({ v: 1, things: p.things }));
      const answer = p.run(body, res);
      if (answer !== undefined) res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  p.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/devx`;
  return p;
}
