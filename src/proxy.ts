// CONNECT-only egress proxy. TLS is end-to-end; this admits host:port, not URL paths.
import * as net from "node:net";
import { lookup } from "node:dns/promises";

export interface Destination { host: string; port: number }

/** Allowlist match: exact hostname or a single-level-scoped wildcard `*.example.com`. */
export function hostMatches(pattern: string, host: string): boolean {
  const p = String(pattern ?? "").toLowerCase();
  const h = String(host ?? "").toLowerCase();
  if (p === h) return true;
  if (!p.startsWith("*.")) return false;
  const suffix = p.slice(1);
  return h.length > suffix.length && h.endsWith(suffix);
}
export interface ProxyOptions {
  allowlist: Destination[];
  resolve?: (host: string) => Promise<string[]>;
  // Injection for local tests only. Production entry never accepts a policy override.
  addressAllowed?: (address: string) => boolean;
  connect?: (port: number, host: string) => net.Socket;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxConnections?: number;
}

/** Public IPv4 only in v1; reject IPv6 (including IPv4-mapped) rather than risk bypasses. */
export function publicAddress(address: string): boolean {
  if (net.isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 192 && b === 0) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
}

export function parseConnect(header: string): Destination {
  const lines = header.split("\r\n");
  const match = /^CONNECT ([a-zA-Z0-9.-]+):(\d{1,5}) HTTP\/1\.[01]$/.exec(lines[0]);
  if (!match) throw new Error("malformed or unsupported request");
  const host = match[1].toLowerCase();
  const port = Number(match[2]);
  if (!port || port > 65535 || host.endsWith(".") || host.includes("..") ||
      !host.split(".").every((l) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l))) throw new Error("bad authority");
  for (const line of lines.slice(1)) {
    if (!line) continue;
    if (!/^[A-Za-z0-9-]+:[^\r\n]*$/.test(line)) throw new Error("malformed header");
    if (/^(content-length|transfer-encoding):/i.test(line)) throw new Error("CONNECT body not supported");
    if (/^host:/i.test(line) && line.slice(5).trim().toLowerCase() !== `${host}:${port}`) throw new Error("Host mismatch");
  }
  return { host, port };
}

/** Resolve exactly once and dial the checked IP, never resolve again at connect time. */
export async function admit(destination: Destination, opts: ProxyOptions): Promise<string> {
  if (!opts.allowlist.some((d) => d.port === destination.port && hostMatches(d.host, destination.host))) throw new Error("destination denied");
  const resolver = opts.resolve ?? (async (host: string) => (await lookup(host, { all: true, family: 4 })).map((a) => a.address));
  const addresses = await resolver(destination.host);
  const allowed = opts.addressAllowed ?? publicAddress;
  if (!addresses.length || addresses.some((a) => !allowed(a))) throw new Error("non-public address denied");
  return addresses[0];
}

export function createProxy(opts: ProxyOptions): net.Server {
  let active = 0;
  return net.createServer((client) => {
    if (++active > (opts.maxConnections ?? 32)) { active--; client.destroy(); return; }
    let upstream: net.Socket | undefined;
    let buffer = Buffer.alloc(0);
    let headerDone = false;
    let closed = false;
    const deadline = setTimeout(() => fail(408), opts.headerTimeoutMs ?? 10_000);
    const cleanup = () => { if (closed) return; closed = true; clearTimeout(deadline); upstream?.destroy(); active--; };
    function fail(code: number) {
      if (!client.destroyed) client.end(`HTTP/1.1 ${code} Denied\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      cleanup();
    }
    client.on("error", cleanup); client.on("close", cleanup);
    client.on("data", onData);
    async function onData(data: Buffer) {
      if (headerDone) return;
      buffer = Buffer.concat([buffer, data]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) { if (buffer.length > 8192) fail(431); return; }
      headerDone = true; client.pause(); client.removeListener("data", onData);
      if (end > 8192) { fail(431); return; }
      let d: Destination;
      try { d = parseConnect(buffer.subarray(0, end).toString("ascii")); } catch { fail(400); return; }
      let address: string;
      try { address = await admit(d, opts); } catch { fail(403); return; }
      if (closed) return;
      const tail = buffer.subarray(end + 4);
      const dial = opts.connect ?? ((port: number, host: string) => net.createConnection({ host, port }));
      upstream = dial(d.port, address);
      upstream.on("error", () => fail(502));
      upstream.on("close", () => client.destroy());
      upstream.once("connect", () => {
        if (closed) { upstream?.destroy(); return; }
        clearTimeout(deadline);
        const timeout = opts.idleTimeoutMs ?? 120_000;
        client.setTimeout(timeout, () => client.destroy()); upstream!.setTimeout(timeout, () => upstream!.destroy());
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (tail.length) upstream!.write(tail);
        client.pipe(upstream!); upstream!.pipe(client); client.resume();
      });
    }
  });
}
