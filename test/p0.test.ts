import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { clientAttestation } from "../src/attest";
import { canonical } from "../src/hash";
import { defaultConfig, mergeConfig } from "../src/config";
import { readLaunchRecord, verifyLaunchRecord, writeLaunchRecord } from "../src/launch";
import { acquireRunLock, readRunLock } from "../src/lock";
import { resolveLatestRunDir, inspectRun } from "../src/session-audit";
import { goodWriteup, harness } from "./helpers";

test("fail-closed attestation: valid token without pinned extension manifest is refused", async () => {
  const h = harness();
  expect(await h.code(h.broker.handle("nope", "ping"))).toBe("unauthorized");
  expect(await h.code(h.broker.handle(h.tokens["captain"], "ping"))).toBe("attestation_required");
  expect(await h.code(h.broker.handle(h.tokens["captain"], "ping", {}, { ...h.client("captain"), run_id: "wrong" }))).toBe("run_mismatch");
  expect(await h.code(h.broker.handle(h.tokens["captain"], "ping", {}, { ...h.client("captain"), tools: ["redcell_status"] }))).toBe("tool_manifest_mismatch");
  expect(await h.code(h.broker.handle(h.tokens["captain"], "ping", {}, h.client("specialist-1")))).toBe("attestation_mismatch");
  expect(await h.code(h.call("captain", "ping"))).toBe("ok");
});

test("run identity: broker run id persists and mismatched broker is refused on the same DB", async () => {
  const h = harness();
  expect(h.broker.runId).toMatch(/^[0-9a-f-]{36}$/);
  expect(h.store.getMeta("run_id")).toBe(h.broker.runId);
  expect(() => new (h.broker.constructor as any)({ ...(h.broker as any).d, runId: "different-run" })).toThrow(/run id/);
});

test("single-writer run lock refuses duplicate live broker and replaces stale locks", () => {
  const dir = fs.mkdtempSync("/tmp/rc-lock-");
  const lock = acquireRunLock(dir, "run-1");
  expect(readRunLock(dir)?.pid).toBe(process.pid);
  expect(() => acquireRunLock(dir, "run-2")).toThrow(/already running/);
  lock.release();
  expect(readRunLock(dir)).toBeNull();
  // stale lock from a dead pid is detected and replaced
  fs.writeFileSync(path.join(dir, "broker.lock"), JSON.stringify({ pid: 999999, run_id: "old", started_at: 1 }));
  const lock2 = acquireRunLock(dir, "run-3");
  expect(lock2.stale).toBe(true);
  expect(readRunLock(dir)?.run_id).toBe("run-3");
  lock2.release();
  fs.rmSync(dir, { recursive: true });
});

test("kill is idempotent: repeated adminKill records one kill event and preserves data", async () => {
  const h = harness();
  await h.assign();
  const a = h.artifacts.put("evidence", { task_id: "T1", challenge: "c1", role: "specialist-1" });
  const r1 = await h.broker.adminKill("op");
  const r2 = await h.broker.adminKill("op");
  expect(r1.stopped).toEqual(["c1"]);
  expect(r2.stopped).toEqual(["c1"]);
  expect(h.store.events().filter((e) => e.kind === "kill").length).toBe(1);
  expect(h.artifacts.exists(a)).toBe(true);
  expect(h.store.verifyChain()).toEqual({ ok: true });
});

test("checkpoint carries run/brief version, provenance, approvals expiry, assets and rate-limit state", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  const h = harness({
    ctfDir: dir, event: "hh-test", taskDescription: "Current brief",
    briefVersion: 3, briefRunId: "run-3", briefHistory: [{ run_id: "run-old", text: "Old RESUME NOTES", archived_at: 1 }],
  });
  await h.assign("specialist-1", "web-1");
  const a = h.artifacts.put("uid=0(root)", { task_id: "T1", challenge: "web-1", role: "specialist-1" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "validator claim", evidence: [a] } });
  await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: a, pattern: "uid=0" } });
  h.executor.respond = () => ({ stdout: "HTTP 429 SLOW DOWN", stderr: "", exit: 0, timedOut: false });
  await h.call("specialist-1", "exec", { command: "curl u" });
  await h.call("specialist-1", "save_asset", { challenge: "web-1", filename: "app.js", data: "console.log(1)" });
  const req = await h.call("specialist-1", "post", { kind: "approval-request", body: { action: "exec_out_of_scope", request_hash: "a".repeat(64), reason: "need host" } });
  const cp = (await h.call("captain", "checkpoint")).text as string;
  expect(cp).toContain(`Run: ${h.broker.runId}`);
  expect(cp).toContain("brief v3");
  expect(cp).toContain("Prior operator briefs (HISTORICAL");
  expect(cp).toContain("Old RESUME NOTES");
  expect(cp).toContain("verified_by=validator:output_match");
  expect(cp).toContain("Pending approvals");
  expect(cp).toContain("expires in");
  expect(cp).toContain("Saved assets");
  expect(cp).toContain("app.js");
  expect(cp).toContain("Observed target rate limits");
  expect(cp).toContain("429");
  expect(req.state).toBe("requested");
  fs.rmSync(dir, { recursive: true });
});

test("human-promoted findings are labelled as provenance in checkpoint and report", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  const h = harness({ ctfDir: dir, event: "hh-test" });
  await h.assign("specialist-1", "web-1");
  const a = h.artifacts.put("evidence", { task_id: "T1", challenge: "web-1", role: "specialist-1" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "human checked", evidence: [a] } });
  h.broker.adminPromote(f.finding_id, "checked by operator");
  const cp = (await h.call("captain", "checkpoint")).text as string;
  expect(cp).toContain("verified_by=human:human (promoted)");
  await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
  const w = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(a) });
  const wt = fs.readFileSync(path.join(dir, w.path), "utf8");
  expect(wt).toContain("solved, human-promoted (not validator-verified)");
  expect(w.verified_by_validator).toBe(false);
  const summary = `## Overview\nThe shop had one promoted finding.\n\n## Key findings\n- A finding was promoted by a human. [challenge:web-1]\n\n## Recommendations\n- Review the finding.\n`;
  const r = await h.call("scribe", "write_report", { markdown: summary });
  const rt = fs.readFileSync(path.join(dir, r.path), "utf8");
  expect(rt).toContain("solved, human-promoted (not validator-verified)");
  expect(rt).toContain("human_promoted_challenges: 1/1");
  fs.rmSync(dir, { recursive: true });
});

test("scribe must page history to completion before writing a writeup", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  const h = harness({ ctfDir: dir, event: "hh-test" });
  await h.assign("specialist-1", "web-1");
  const r = await h.call("specialist-1", "exec", { command: "id" });
  expect(await h.code(h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact) }))).toBe("history_incomplete");
  const first = await h.call("scribe", "history", { challenge: "web-1", limit: 1 });
  expect(first.more).toBe(true);
  expect(await h.code(h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact) }))).toBe("history_incomplete");
  await h.call("scribe", "history", { challenge: "web-1", from_seq: first.events[0].seq, limit: 1 });
  // page until final page
  let last = first.events[0].seq;
  for (;;) {
    const page = await h.call("scribe", "history", { challenge: "web-1", from_seq: last, limit: 200 });
    if (!page.events.length) break;
    last = page.events[page.events.length - 1].seq;
    if (!page.more) break;
  }
  const ok = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact, { tldr: "Not solved: unverified only." }) });
  expect(ok.verified).toBe(false);
  fs.rmSync(dir, { recursive: true });
});

test("captain_down escalates pending approvals to the human channel", async () => {
  const h = harness({ captainSilenceMs: 1000, leaseMs: 100_000, approvalTtlMs: 100_000 });
  await h.assign("specialist-1", "web-1");
  const req = await h.call("specialist-1", "post", { kind: "approval-request", body: { action: "exec_out_of_scope", request_hash: "a".repeat(64), reason: "x" } });
  expect(req.state).toBe("requested");
  h.clock.t += 2000;
  await h.call("specialist-1", "ping"); // keeps lease active
  h.broker.tick();
  expect(h.notifier.msgs.some((m) => m.includes("approval escalation"))).toBe(true);
});

test("URL tokens/dna are auto-added to config secrets for runtime redaction", () => {
  const cfg = mergeConfig(defaultConfig("x"), { taskDescription: "URL: https://t/?tokens=SECRETTOKEN123&dna=DNAVALUE456&x=1" });
  expect(cfg.secrets).toContain("SECRETTOKEN123");
  expect(cfg.secrets).toContain("DNAVALUE456");
});

test("launch record carries run id, roles and extension pin; changed extension is refused", () => {
  const dir = fs.mkdtempSync("/tmp/rc-launch-");
  const repo = path.join(dir, "repo");
  const src = path.join(repo, "src");
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(path.join(repo, "extension"), { recursive: true });
  for (const f of ["validators.ts", "validator-worker.ts", "kinds.ts"]) fs.copyFileSync(path.join(import.meta.dir, "..", "src", f), path.join(src, f));
  fs.writeFileSync(path.join(repo, "extension", "redcell.ts"), "export default function(){}");
  const cfg = { ...defaultConfig("x"), runId: "run-xyz" };
  writeLaunchRecord(dir, src, cfg, 1, "run-xyz");
  expect(readLaunchRecord(dir)?.run_id).toBe("run-xyz");
  expect(readLaunchRecord(dir)?.roles.length).toBe(4);
  verifyLaunchRecord(dir, src, cfg);
  fs.appendFileSync(path.join(repo, "extension", "redcell.ts"), "\n// changed");
  expect(() => verifyLaunchRecord(dir, src, cfg)).toThrow(/extension\/redcell.ts changed/);
  fs.rmSync(dir, { recursive: true });
});

test("post-run audit resolves archived run dirs without a live broker", () => {
  const runDir = fs.mkdtempSync("/tmp/rc-audit-");
  const h = harness();
  // copy a run-like archive based on harness store
  const vdir = path.join(runDir, "_versions", "2026-01-01T00-00-00");
  fs.mkdirSync(path.join(vdir, "artifacts"), { recursive: true });
  fs.copyFileSync(path.join(h.dir, "t.db"), path.join(vdir, "redcell.db"));
  const resolved = resolveLatestRunDir(runDir);
  expect(resolved.archive).toBe("2026-01-01T00-00-00");
  const info = inspectRun(runDir);
  expect(info.archive).toBe("2026-01-01T00-00-00");
  fs.rmSync(runDir, { recursive: true });
  fs.rmSync(h.dir, { recursive: true });
});
