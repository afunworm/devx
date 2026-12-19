// The only way out for plugins installed from GitHub: an HTTP proxy on a Unix socket. It only opens tunnels to port 443 of the
// hosts an admin approved for that plugin, and only when the name leads to a public address. A redirect is a new tunnel, so it
// goes through the same checks. Node built-ins only: it runs in a container of its own, without the chat server's code or data.
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { readGrant } from "./grant.js";

const MAX_TUNNELS = 20;
const IDLE_MS = 30_000;
const CONNECT_MS = 10_000;

const refused = new net.BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const)
  refused.addSubnet(address, bits, "ipv4");
// Inside 2000::/3: Teredo and other special uses, documentation, 6to4 (it carries an IPv4 address).
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) refused.addSubnet(address, bits, "ipv6");
const global6 = new net.BlockList();
global6.addSubnet("2000::", 3, "ipv6");

/** An address on the public internet: not private, internal, local, or an IPv4 address dressed up as IPv6. */
export function isPublic(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) return !refused.check(address, "ipv4");
  return kind === 6 && !address.includes("%") && global6.check(address, "ipv6") && !refused.check(address, "ipv6");
}

export interface GatewayOptions {
  /** Read for each tunnel: the chat server writes it, perhaps after the gateway started. */
  key: () => string;
  log: (msg: string) => void;
  /** More addresses to refuse, like this server's own public one. */
  blocked?: string[];
  /** For tests. */
  lookup?: (host: string) => Promise<string[]>;
  connect?: (address: string) => net.Socket;
}

export function createGateway(o: GatewayOptions): http.Server {
  const lookup = o.lookup ?? (async (host: string) => (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address));
  const connect = o.connect ?? ((address: string) => net.connect({ host: address, port: 443 }));
  const open = new Map<string, number>();

  /** The address to connect to, or why not. */
  async function decide(target: string, auth: string): Promise<{ name: string; address: string } | { name: string; why: string }> {
    const token = Buffer.from(/^Basic (.+)$/i.exec(auth)?.[1] ?? "", "base64").toString("utf8").replace(/^[^:]*:/, "");
    const grant = readGrant(o.key(), token);
    if (!grant) return { name: "?", why: "no valid grant" };
    const { name } = grant;
    const m = /^([^:[\]]+):(\d+)$/.exec(target);
    const host = m?.[1]!.toLowerCase().replace(/\.$/, "");
    if (!m || !grant.hosts.includes(host!)) return { name, why: `${target.slice(0, 100)} isn't one of its approved hosts` };
    if (m[2] !== "443") return { name, why: `${target}: only port 443` };
    if ((open.get(name) ?? 0) >= MAX_TUNNELS) return { name, why: "too many connections at once" };
    let addresses: string[];
    try {
      addresses = await lookup(host!);
    } catch {
      return { name, why: `${host} has no address` };
    }
    // One internal address among them is enough to refuse. The tunnel goes to the address checked here, never to the name again.
    const bad = addresses.find((a) => !isPublic(a) || o.blocked?.includes(a));
    if (bad || !addresses[0]) return { name, why: `${host} leads to ${bad ?? "nothing"}, which isn't a public address` };
    return { name, address: addresses.find((a) => net.isIPv4(a)) ?? addresses[0] };
  }

  const server = http.createServer((req, res) => {
    if (req.url === "/health") return void res.end("ok");
    res.writeHead(403).end("Only https");
  });
  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    void decide(req.url ?? "", req.headers["proxy-authorization"] ?? "").then((d) => {
      if ("why" in d) {
        o.log(`${d.name}: refused: ${d.why}`);
        return client.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      }
      if (client.destroyed) return;
      open.set(d.name, (open.get(d.name) ?? 0) + 1);
      const up = connect(d.address);
      const slow = setTimeout(() => up.destroy(), CONNECT_MS);
      up.on("connect", () => {
        clearTimeout(slow);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(client).pipe(up);
      });
      for (const s of [up, client]) s.setTimeout(IDLE_MS, () => (up.destroy(), client.destroy()));
      up.on("error", () => client.destroy());
      client.on("close", () => up.destroy());
      up.on("close", () => {
        clearTimeout(slow);
        client.destroy();
        open.set(d.name, open.get(d.name)! - 1);
      });
    }).catch((err: Error) => (o.log(`error: ${err.message}`), client.destroy()));
  });
  server.on("clientError", (_err, socket) => socket.destroy());
  return server;
}
