import { expect, test } from "bun:test";
import * as path from "node:path";
import { CHECKPOINT_CAP_CHARS } from "../src/checkpoint";
import { request, startServers } from "../src/server";
import { harness } from "./helpers";
import { clientAttestation } from "../src/attest";

test("checkpoint separates verified from unverified, is deterministic, and scopes specialists to their challenge", async () => {
  const h = harness();
  await h.assign("specialist-1", "web-1");
  await h.assign("specialist-2", "crypto-2");
  const a1 = h.artifacts.put("uid=0(root) pwned", { task_id: "T1", challenge: "web-1", role: "specialist-1" });
  const a2 = h.artifacts.put("other challenge secret evidence", { task_id: "T2", challenge: "crypto-2", role: "specialist-2" });
  const f1 = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "rce on web-1", evidence: [a1] } });
  await h.call("specialist-2", "post", { kind: "finding", body: { claim: "weak key on crypto-2", evidence: [a2] } });
  await h.call("captain", "validate", { finding_id: f1.finding_id, validator: "output_match", params: { artifact: a1, pattern: "uid=0(root)" } });
  const sect = (t: string, name: string) => { const i = t.indexOf("## " + name); const j = t.indexOf("\n## ", i + 3); return t.slice(i, j < 0 ? undefined : j); };
  const cp1 = (await h.call("specialist-1", "checkpoint")).text;
  expect(cp1).toContain("## Verified findings");
  expect(sect(cp1, "Verified findings")).toContain("rce on web-1");
  expect(cp1).not.toContain("weak key on crypto-2"); // other challenge is not visible to specialist-1
  const cap = (await h.call("captain", "checkpoint")).text;
  expect(cap).toContain("weak key on crypto-2");
  expect(sect(cap, "UNVERIFIED findings")).toContain("weak key on crypto-2");
  expect(sect(cap, "Verified findings")).not.toContain("weak key");
  expect((await h.call("captain", "checkpoint")).text).toBe(cap); // deterministic when nothing changed
});

test("checkpoint is size-capped with a visible truncation marker", async () => {
  const h = harness();
  await h.assign();
  for (let i = 0; i < 300; i++) await h.store.tx(() => h.store.append({ role: "specialist-1", model: "m", challenge: "c1", kind: "note", body: { text: "x".repeat(200) + i } }));
  const cp = (await h.call("specialist-1", "checkpoint")).text as string;
  expect(cp.length).toBeLessThanOrEqual(CHECKPOINT_CAP_CHARS + 200);
  const many = h.store.events().length;
  expect(many).toBeGreaterThan(300);
  expect(cp).toContain("Last 20 events"); // bounded by N, not by log size
});

test("history is limited to a specialist's own challenge; the scribe can read any challenge", async () => {
  const h = harness();
  await h.assign("specialist-1", "web-1");
  await h.call("specialist-1", "post", { kind: "observation", body: { text: "seen login form" } });
  const own = await h.call("specialist-1", "history", { challenge: "somewhere-else" });
  expect(own.events.every((e: any) => e.kind !== "x")).toBe(true);
  expect(JSON.stringify(own)).toContain("seen login form"); // forced to own challenge, argument ignored
  const sc = await h.call("scribe", "history", { challenge: "web-1" });
  expect(JSON.stringify(sc)).toContain("seen login form");
});

test("broker pushes broker-generated notices to the right roles and to everyone on kill", async () => {
  const h = harness();
  const got: Record<string, string[]> = { captain: [], "specialist-1": [], "specialist-2": [] };
  for (const r of Object.keys(got)) h.broker.subscribe(r, (m) => got[r].push(m.topic));
  await h.assign("specialist-1", "web-1");
  expect(got["specialist-1"]).toContain("task");
  expect(got["specialist-2"]).not.toContain("task");
  const a = h.artifacts.put("evidence text", { task_id: "T1", challenge: "web-1", role: "specialist-1" });
  await h.call("specialist-1", "post", { kind: "finding", body: { claim: "c", evidence: [a] } });
  expect(got["captain"]).toContain("finding");
  await h.broker.adminKill("t");
  expect(got["specialist-2"]).toContain("kill");
});

test("subscribe over the socket delivers pushes to the extension", async () => {
  const h = harness();
  const sock = path.join(h.dir, "b.sock");
  const srv = startServers(h.broker, { sock, adminSock: path.join(h.dir, "a.sock"), adminToken: "x", tickMs: 60_000 });
  await Bun.sleep(50);
  const net = await import("node:net");
  const c = net.createConnection(sock);
  const lines: string[] = [];
  c.on("data", (d) => lines.push(...d.toString().split("\n").filter(Boolean)));
  c.write(JSON.stringify({ id: 1, token: h.tokens["specialist-1"], op: "subscribe", client: clientAttestation("specialist-1", h.broker.runId) }) + "\n");
  await Bun.sleep(100);
  await request(sock, { id: 2, token: h.tokens["captain"], op: "post", args: { kind: "task", body: { goal: "find it", assignee: "specialist-1", challenge: "web-1" } }, client: clientAttestation("captain", h.broker.runId) });
  await Bun.sleep(100);
  expect(lines.some((l) => l.includes('"push"') && l.includes("New task T1"))).toBe(true);
  c.destroy(); srv.close();
});

test("specialists can read-only inspect their assigned challenge after a lease is released", async () => {
  const h = harness();
  await h.assign("specialist-1", "web-1");
  const a = h.artifacts.put("uid=0(root) pwned", { task_id: "T1", challenge: "web-1", role: "specialist-1" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "rce on web-1", evidence: [a] } });
  await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: a, pattern: "uid=0(root)" } });
  await h.call("specialist-1", "complete_task", {});
  const cp = (await h.call("specialist-1", "checkpoint", { challenge: "web-1" })).text as string;
  expect(cp).toContain("## Verified findings");
  expect(cp).toContain("rce on web-1");
  const fallback = (await h.call("specialist-1", "checkpoint")).text as string;
  expect(fallback).toContain("rce on web-1");
  await expect(h.call("specialist-1", "checkpoint", { challenge: "other-challenge" })).rejects.toThrow();
});
