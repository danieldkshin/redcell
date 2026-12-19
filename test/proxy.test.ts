import { hostMatches } from "../src/proxy";
import { expect, test } from "bun:test";
import * as net from "node:net";
import { admit, createProxy, parseConnect, publicAddress } from "../src/proxy";

const dest = { host: "allowed.example", port: 443 };

test("authority parser rejects malformed methods, ports, Host mismatch and CONNECT bodies", () => {
  expect(parseConnect("CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443")).toEqual(dest);
  for (const h of ["GET https://allowed.example/ HTTP/1.1", "CONNECT allowed.example:0 HTTP/1.1", "CONNECT allowed.example:65536 HTTP/1.1", "CONNECT allowed.example.:443 HTTP/1.1", "CONNECT user@allowed.example:443 HTTP/1.1", "CONNECT allowed.example:443 HTTP/1.1\r\nHost: evil.example:443", "CONNECT allowed.example:443 HTTP/1.1\r\nContent-Length: 10"]) expect(() => parseConnect(h)).toThrow();
});

test("non-public and reserved addresses fail closed, including mapped IPv6", () => {
  for (const ip of ["0.1.2.3", "10.1.2.3", "127.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "192.0.2.4", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.1.1.1", "255.255.255.255", "::1", "::ffff:127.0.0.1", "bad"]) expect(publicAddress(ip)).toBe(false);
  expect(publicAddress("8.8.8.8")).toBe(true);
});

test("exact host/port only; DNS results all checked and only one resolution", async () => {
  let calls = 0;
  const opts = { allowlist: [dest], resolve: async () => { calls++; return ["8.8.8.8"]; } };
  expect(await admit(dest, opts)).toBe("8.8.8.8"); expect(calls).toBe(1);
  await expect(admit({ host: "other.example", port: 443 }, opts)).rejects.toThrow();
  await expect(admit({ host: dest.host, port: 80 }, opts)).rejects.toThrow();
  for (const ips of [[], ["127.0.0.1"], ["8.8.8.8", "10.0.0.1"]]) await expect(admit(dest, { ...opts, resolve: async () => ips })).rejects.toThrow();
});

function listen(s: net.Server): Promise<number> {
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as net.AddressInfo).port)));
}
function wire(port: number, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection({ host: "127.0.0.1", port }); let result = "";
    c.setTimeout(2000, () => { c.destroy(); reject(new Error("timeout")); });
    c.on("connect", () => c.write(input));
    c.on("data", (d) => { result += d.toString(); if (result.includes("ECHO:hello") || /HTTP\/1.1 (400|403|431)/.test(result)) { c.destroy(); resolve(result); } });
    c.on("error", reject);
  });
}

test("tunnel carries data to checked IP and rejects an unapproved destination", async () => {
  const echo = net.createServer((c) => c.on("data", (d) => c.write("ECHO:" + d))); const ep = await listen(echo);
  const addresses: string[] = [];
  const proxy = createProxy({ allowlist: [dest], resolve: async () => ["8.8.8.8"], connect: (_p, ip) => { addresses.push(ip); return net.createConnection({ host: "127.0.0.1", port: ep }); } });
  const pp = await listen(proxy);
  expect(await wire(pp, "CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\nhello")).toContain("ECHO:hello");
  expect(addresses).toEqual(["8.8.8.8"]);
  expect(await wire(pp, "CONNECT evil.example:443 HTTP/1.1\r\n\r\n")).toContain("403");
  expect(await wire(pp, "GET / HTTP/1.1\r\n\r\n")).toContain("400");
  proxy.close(); echo.close();
});

test("hostMatches supports scoped wildcard allowlists", () => {
  expect(hostMatches("*.gx.holidayhackchallenge.com", "coldtrail-abc.gx.holidayhackchallenge.com")).toBe(true);
  expect(hostMatches("*.gx.holidayhackchallenge.com", "gx.holidayhackchallenge.com")).toBe(false);
  expect(hostMatches("*.gx.holidayhackchallenge.com", "evil.example.com")).toBe(false);
  expect(hostMatches("gatexor.2026.holidayhackchallenge.com", "gatexor.2026.holidayhackchallenge.com")).toBe(true);
});
