import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startServers, request } from "../src/server";
import { defaultConfig } from "../src/config";
import { verifyLaunchRecord, writeLaunchRecord } from "../src/launch";
import { harness } from "./helpers";
import { clientAttestation } from "../src/attest";

test("socket round trip with per-role tokens; admin socket needs the operator token", async () => {
  const h = harness();
  const sock = path.join(h.dir, "b.sock"), asock = path.join(h.dir, "a.sock");
  const srv = startServers(h.broker, { sock, adminSock: asock, adminToken: "admin-secret", tickMs: 60_000 });
  await Bun.sleep(50);
  expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
  const cin = clientAttestation("captain", h.broker.runId);
  const cout = clientAttestation("specialist-2", h.broker.runId);
  const ok = await request(sock, { id: 1, token: h.tokens["captain"], op: "ping", client: cin });
  expect(ok.ok).toBe(true);
  expect(ok.result.role).toBe("captain");
  const bad = await request(sock, { id: 2, token: "wrong", op: "ping" });
  expect(bad.error.code).toBe("unauthorized");
  // A4: one role's token never acts as another role
  const cross = await request(sock, { id: 3, token: h.tokens["specialist-2"], op: "post", args: { kind: "task", body: { goal: "g", assignee: "specialist-1", challenge: "c" } }, client: cout });
  expect(cross.error.code).toBe("forbidden_kind");
  expect((await request(asock, { token: "no", op: "status" })).error.code).toBe("unauthorized");
  expect((await request(asock, { token: "admin-secret", op: "status" })).ok).toBe(true);
  // a role token is not an admin token
  expect((await request(asock, { token: h.tokens["captain"], op: "kill" })).error.code).toBe("unauthorized");
  const k = await request(asock, { token: "admin-secret", op: "kill", args: {} });
  expect(k.ok).toBe(true);
  expect((await request(sock, { id: 4, token: h.tokens["captain"], op: "ping", client: cin })).error.code).toBe("halted");
  srv.close();
});

test("kill file stops the team even when the admin socket is unreachable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const h = harness();
  (h.broker as any).d.killFile = path.join(dir, "KILL");
  await h.call("captain", "ping");
  fs.writeFileSync(path.join(dir, "KILL"), "x");
  expect(await h.code(h.call("captain", "ping"))).toBe("halted");
  expect(h.store.events().some((e) => e.kind === "kill")).toBe(true);
});

test("launch record pins validators and config; a changed validator is refused", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const src = path.join(dir, "src");
  fs.mkdirSync(src);
  for (const f of ["validators.ts", "validator-worker.ts", "kinds.ts"]) fs.copyFileSync(path.join(import.meta.dir, "..", "src", f), path.join(src, f));
  const cfg = defaultConfig("x");
  writeLaunchRecord(dir, src, cfg, 1);
  verifyLaunchRecord(dir, src, cfg);
  expect(() => verifyLaunchRecord(dir, src, { ...cfg, allowlist: ["evil"] })).toThrow(/config changed/);
  fs.appendFileSync(path.join(src, "validators.ts"), "\n// tampered");
  expect(() => verifyLaunchRecord(dir, src, cfg)).toThrow(/validators.ts changed/);
});
