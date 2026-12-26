import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { ArtifactStore, CapReached } from "./artifacts";
import { checkAttestation } from "./attest";
import { buildCheckpoint, buildHistory } from "./checkpoint";
import { hostMatches } from "./proxy";
import type { Recall } from "./recall";
import { redact as redactSecrets } from "./artifacts";
import { buildAppendices, computeChallengeTiming, lintWriteup } from "./report";
import { challengeWriteups, lintSummary, saveSummary, writeReport } from "./stitch";
import { MAX_WRITEUP_BYTES, WriteupError, slug, writeWriteup, writeReplay, saveAsset } from "./writeup";
import { isPlaceholderGoalText, type Config } from "./config";
import { canonical, sha256 } from "./hash";
import { checkBody, KINDS, NEEDS_LEASE, ROLE_KINDS, roleClass } from "./kinds";
import type { Store } from "./store";
import { BrokerError, type Executor, type Notifier, type Submitter } from "./types";
import { runValidator, VALIDATOR_NAMES } from "./validators";

interface Identity { role: string; model: string }
const BROKER: Identity = { role: "broker", model: "broker" };

export interface BrokerDeps {
  store: Store;
  artifacts: ArtifactStore;
  config: Config;
  executor: Executor;
  notifier: Notifier;
  submitter?: Submitter;
  now?: () => number;
  /** If this file exists the team is killed (out-of-band kill when the broker is unreachable). */
  killFile?: string;
  recall?: Recall;
  /** Run identity/epoch for attestation and provenance. Stored in DB meta. */
  runId?: string;
  /** Mutable harness hash for this run. Stored in DB meta. */
  harnessVersion?: string;
}

export class Broker {
  private tokens = new Map<string, Identity>(); // sha256(token) -> identity
  private now: () => number;
  private captainDown = false;
  private captainLastSeen: number;
  private startedAt: number;
  private subs = new Map<string, Set<(m: { text: string; seq?: number; topic: string }) => void>>();
  readonly runId: string;
  readonly harnessVersion?: string;
  private escalatedApprovals = false;
  private lastHeartbeatAt = 0;

  constructor(private d: BrokerDeps) {
    this.now = d.now ?? d.store.now;
    const savedRun = d.store.getMeta("run_id");
    if (savedRun && d.runId && savedRun !== d.runId) throw new BrokerError("run_mismatch", `broker run id ${d.runId} does not match existing run ${savedRun}`);
    this.runId = d.runId ?? savedRun ?? randomUUID();
    if (!savedRun) d.store.setMeta("run_id", this.runId);
    const savedHarness = d.store.getMeta("harness_version");
    if (savedHarness && d.harnessVersion && savedHarness !== d.harnessVersion) throw new BrokerError("harness_mismatch", `broker harness version ${d.harnessVersion} does not match existing run ${savedHarness}`);
    this.harnessVersion = d.harnessVersion ?? savedHarness ?? d.config.harnessVersion;
    if (this.harnessVersion && !savedHarness) d.store.setMeta("harness_version", this.harnessVersion);
    this.startedAt = Number(d.store.getMeta("started_at") ?? this.now());
    if (!d.store.getMeta("started_at")) d.store.setMeta("started_at", String(this.startedAt));
    this.lastHeartbeatAt = this.startedAt;
    this.captainLastSeen = this.now();
    const saved = d.store.getMeta("token_hashes");
    if (saved && d.store.getMeta("revoked") !== "1") {
      for (const [h, id] of Object.entries(JSON.parse(saved) as Record<string, Identity>)) this.tokens.set(h, id);
    }
  }

  /** Soft budget warning (80% of a configured budget): emit once per run and notify the operator. */
  private warnBudgetOnce(kind: string, fraction: number, used: number, cap: number, unit: string): void {
    if (fraction < 0.8 || fraction >= 1) return;
    const key = `budget_warned:${kind}`;
    if (this.d.store.getMeta(key) === "1") return;
    this.d.store.setMeta(key, "1");
    const msg = `budget warning: ${kind} at ${(fraction * 100).toFixed(0)}% (${used}/${cap} ${unit})`;
    try { this.d.store.tx(() => this.emit(BROKER, "none", "state_change", { what: "budget_warning", detail: msg })); } catch { /* best effort */ }
    this.d.notifier.notify("redcell budget warning", msg);
  }

  // ---------- push to role extensions (broker-generated text only) ----------
  subscribe(role: string, fn: (m: { text: string; seq?: number; topic: string }) => void): () => void {
    // Replace: clear stale callbacks from dead connections before registering the new one.
    // Without this, broker restarts + connectPush retries accumulate subscribers and every
    // push fires N times (once per stale + current connection).
    this.subs.set(role, new Set([fn]));
    return () => this.subs.get(role)?.delete(fn);
  }
  /** Return a replay push if this role has an active lease it may have missed. */
  pendingLease(role: string): { text: string; topic: string } | null {
    if (this.isHalted()) return null;
    const row = this.d.store.db.query(
      "SELECT t.task_id, t.challenge, t.goal FROM leases l JOIN tasks t ON t.task_id=l.task_id WHERE l.role=? AND l.state='active' LIMIT 1"
    ).get(role) as { task_id: string; challenge: string; goal: string } | null;
    if (!row) return null;
    return { topic: "task", text: `New task ${row.task_id} for challenge "${row.challenge}" from the captain. Goal (captain's words): ${String(row.goal).slice(0, 400)}. Fetch redcell_checkpoint, then work it.` };
  }
  private push(to: string[] | "all", topic: string, text: string, seq?: number): void {
    const roles = to === "all" ? this.d.config.roles.map((r) => r.role) : to;
    for (const r of new Set(roles)) for (const fn of this.subs.get(r) ?? []) { try { fn({ topic, text, seq }); } catch { /* subscriber gone */ } }
  }
  private attest(id: Identity, client: unknown): void {
    const err = checkAttestation(id.role, this.runId, client);
    if (err) throw new BrokerError(err.code, err.message);
  }
  /** Authenticate a token + extension manifest for the subscribe channel (no rate-limit accounting). */
  authRole(token: unknown, client?: unknown): Identity {
    if (this.isHalted()) throw new BrokerError("halted", "team is halted");
    const id = this.auth(token);
    this.attest(id, client);
    return id;
  }

  // ---------- identity ----------
  /** Issue fresh per-role tokens. Plaintext is returned once to the launcher; only hashes persist. */
  issueTokens(): Record<string, string> {
    const out: Record<string, string> = {};
    const hashes: Record<string, Identity> = {};
    this.tokens.clear();
    for (const r of this.d.config.roles) {
      const t = randomBytes(24).toString("hex");
      out[r.role] = t;
      hashes[sha256(t)] = { role: r.role, model: r.model };
      this.tokens.set(sha256(t), { role: r.role, model: r.model });
    }
    this.d.store.setMeta("token_hashes", JSON.stringify(hashes));
    this.d.store.setMeta("revoked", "0");
    return out;
  }
  private auth(token: unknown): Identity {
    if (typeof token !== "string") throw new BrokerError("unauthorized", "missing token");
    const id = this.tokens.get(sha256(token));
    if (!id) throw new BrokerError("unauthorized", "bad token");
    return id;
  }

  // ---------- state helpers ----------
  isHalted(): boolean { return this.d.store.getMeta("halted") === "1"; }
  private emit(id: Identity, challenge: string, kind: string, body: Record<string, unknown>): number {
    const err = checkBody(kind, body);
    if (err) throw new BrokerError("bad_event", `${kind}: ${err}`);
    return this.d.store.append({ role: id.role, model: id.model, challenge, kind, body });
  }
  private q<T>(sql: string, ...p: any[]): T | null { return this.d.store.db.query(sql).get(...p) as T | null; }
  private all<T>(sql: string, ...p: any[]): T[] { return this.d.store.db.query(sql).all(...p) as T[]; }
  private run(sql: string, ...p: any[]): void { this.d.store.db.query(sql).run(...p); }
  private nextId(prefix: string): string {
    const n = Number(this.d.store.getMeta("counter_" + prefix) ?? 0) + 1;
    this.d.store.setMeta("counter_" + prefix, String(n));
    return `${prefix}${n}`;
  }

  /** Pin every task/record to the configured challenge slug; URL query names must not mint new challenges. */
  private checkChallenge(challenge: string): void {
    const want = this.d.config.challenge?.trim();
    if (!want) return;
    let got: string, wantSlug: string;
    try { got = slug(challenge); wantSlug = slug(want); } catch { throw new BrokerError("challenge_mismatch", `invalid challenge slug "${challenge}"`); }
    if (got !== wantSlug) throw new BrokerError("challenge_mismatch", `challenge "${challenge}" does not match configured challenge "${want}"`);
  }

  private artifactMatches(hash: string, pattern: string, mode: "substring" | "regex" = "substring"): boolean {
    if (!pattern) return false;
    try {
      const text = new TextDecoder().decode(this.d.artifacts.getRaw(hash));
      return mode === "regex" ? new RegExp(pattern).test(text) : text.includes(pattern);
    } catch { return false; }
  }

  /** Goal-pattern match that rejects placeholder hits such as the literal `ehe{...}` in recon output. */
  private artifactMatchesGoal(hash: string, pattern: string, mode: "substring" | "regex" = "substring"): boolean {
    if (!pattern) return false;
    let text: string;
    try { text = new TextDecoder().decode(this.d.artifacts.getRaw(hash)); } catch { return false; }
    if (mode !== "regex") return text.includes(pattern) && !isPlaceholderGoalText(pattern);
    try {
      const re = new RegExp(pattern, "g");
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (!isPlaceholderGoalText(m[0])) return true;
        if (m.index === re.lastIndex) re.lastIndex++;
      }
    } catch { /* invalid regex */ }
    return false;
  }

  /** Challenge completion is a goal-level check, separate from sub-claim evidence validation. */
  private challengeGoalStatus(challenge: string): { verified: boolean; verifiedByValidator: boolean } {
    const rows = this.all<{ id: number; evidence: string }>("SELECT id, evidence FROM findings WHERE challenge=? AND state='verified'", challenge);
    if (!rows.length) return { verified: false, verifiedByValidator: false };
    const validations = this.d.store.events().filter((e) => e.challenge === challenge && e.kind === "validation").map((e) => ({ ...e, b: JSON.parse(e.body) as any }));
    const pattern = this.d.config.goalPattern?.trim() ?? "";
    const mode = this.d.config.goalPatternMode ?? "substring";
    const reject = this.d.config.goalRejectPattern?.trim() ?? "";
    let human = false;
    let validator = false;
    for (const row of rows) {
      const passes = validations.filter((e) => Number(e.b.finding_id) === row.id && e.b.result === "pass");
      if (!passes.length) continue;
      let evidence: string[] = [];
      try { evidence = JSON.parse(row.evidence); } catch { /* */ }
      if (reject && evidence.some((h) => this.artifactMatches(h, reject, mode))) continue; // contradictory/failed evidence blocks completion
      if (passes.some((e) => e.role === "human")) { human = true; continue; }
      if (!pattern) { validator = true; continue; }
      const matched = passes.some((e) => {
        const receiptHash = String(e.b.receipt?.artifact_sha256 ?? "");
        const paramsHash = String(e.b.receipt?.params?.artifact ?? "");
        return (!!receiptHash && this.artifactMatchesGoal(receiptHash, pattern, mode)) || (!!paramsHash && this.artifactMatchesGoal(paramsHash, pattern, mode));
      });
      if (matched) validator = true;
    }
    return { verified: human || validator, verifiedByValidator: validator };
  }

  halt(reason: string): void {
    if (this.isHalted()) return;
    this.d.store.tx(() => {
      this.d.store.setMeta("halted", "1");
      this.emit(BROKER, "none", "halt", { reason });
    });
    this.push("all", "halt", `redcell HALTED: ${reason}. Stop work; do not issue further requests.`);
    this.d.notifier.notify("redcell halted", reason);
  }

  // ---------- gate in front of every role request ----------
  private gate(token: unknown, client?: unknown): Identity {
    if (this.d.killFile && fs.existsSync(this.d.killFile) && this.d.store.getMeta("killed") !== "1") {
      this.d.store.tx(() => { this.d.store.setMeta("halted", "1"); this.d.store.setMeta("killed", "1"); this.d.store.setMeta("revoked", "1"); this.tokens.clear(); this.d.store.setMeta("token_hashes", "{}"); this.emit(BROKER, "none", "kill", { by: "kill-file" }); });
    }
    if (this.isHalted()) throw new BrokerError("halted", "team is halted");
    const id = this.auth(token);
    this.attest(id, client);
    const now = this.now();
    // wall-clock budget (0 = unlimited)
    if (this.d.config.budgetWallMs > 0) {
      const used = now - this.startedAt;
      if (used >= this.d.config.budgetWallMs) { this.halt("wall-clock budget exhausted"); throw new BrokerError("halted", "budget exhausted"); }
      this.warnBudgetOnce("wall_ms", used / this.d.config.budgetWallMs, used, this.d.config.budgetWallMs, "ms");
    }
    // rate and hourly budget (0 = unlimited)
    this.run("DELETE FROM msg_log WHERE ts < ?", now - 3_600_000);
    if (this.d.config.roleRatePerMin > 0) {
      const perMin = (this.q<{ n: number }>("SELECT COUNT(*) AS n FROM msg_log WHERE role=? AND ts >= ?", id.role, now - 60_000))!.n;
      if (perMin >= this.d.config.roleRatePerMin) throw new BrokerError("rate_limited", `role rate cap ${this.d.config.roleRatePerMin}/min`);
    }
    if (this.d.config.budgetMsgsPerHour > 0) {
      const perHour = (this.q<{ n: number }>("SELECT COUNT(*) AS n FROM msg_log"))!.n;
      if (perHour >= this.d.config.budgetMsgsPerHour) { this.halt("hourly message budget exhausted"); throw new BrokerError("halted", "budget exhausted"); }
      this.warnBudgetOnce("msgs_per_hour", perHour / this.d.config.budgetMsgsPerHour, perHour, this.d.config.budgetMsgsPerHour, "messages");
    }
    this.run("INSERT INTO msg_log(ts, role) VALUES(?,?)", now, id.role);
    if (id.role === "captain") {
      this.captainLastSeen = now;
      if (this.captainDown) { this.captainDown = false; this.d.store.tx(() => this.emit(BROKER, "none", "state_change", { what: "captain_back" })); }
    }
    // any event from a lease holder renews that holder's leases
    this.run("UPDATE leases SET expires_at=? WHERE role=? AND state='active'", now + this.d.config.leaseMs, id.role);
    return id;
  }

  private leaseFor(id: Identity, taskId?: string): { task_id: string; challenge: string } {
    const rows = this.all<{ task_id: string; challenge: string }>(
      "SELECT l.task_id, t.challenge FROM leases l JOIN tasks t ON t.task_id=l.task_id WHERE l.role=? AND l.state='active'", id.role);
    if (taskId) {
      const r = rows.find((x) => x.task_id === taskId);
      if (!r) throw new BrokerError("no_lease", `no active lease on ${taskId}`);
      return r;
    }
    if (rows.length === 0) throw new BrokerError("no_lease", "no active lease");
    if (rows.length > 1) throw new BrokerError("ambiguous_lease", "several leases: pass task_id");
    return rows[0];
  }

  // ---------- role operations ----------
  async handle(token: unknown, op: string, args: any = {}, client?: unknown): Promise<any> {
    const id = this.gate(token, client);
    switch (op) {
      case "ping": return { role: id.role, halted: false, captain_down: this.captainDown };
      case "post": return this.post(id, args);
      case "complete_task": return this.completeTask(id, args);
      case "abandon_task": return this.abandonTask(id, args);
      case "exec": return this.exec(id, args);
      case "submit": return this.submit(id, args);
      case "validate": return this.validate(id, args);
      case "artifact.get": return this.d.artifacts.getRedacted(String(args.hash), args.limit);
      case "status": return this.roleStatus(id);
      case "checkpoint": return this.checkpoint(id, args);
      case "history": return this.history(id, args);
      case "recall": return this.recall(id, args);
      case "write_writeup": return this.writeWriteupOp(id, args);
      case "write_replay": return this.writeReplayOp(id, args);
      case "save_asset": return this.saveAssetOp(id, args);
      case "write_report": return this.writeReportOp(id, args);
      default: throw new BrokerError("bad_op", `unknown op ${op}`);
    }
  }

  private checkpoint(id: Identity, args: { challenge?: string }) {
    let specialistChallenge: string | undefined;
    if (args.challenge && roleClass(id.role) === "specialist") {
      // Specialists may read-only inspect a challenge they were assigned even after their lease is released.
      const assigned = this.q("SELECT 1 FROM tasks WHERE assignee=? AND challenge=? LIMIT 1", id.role, String(args.challenge));
      if (!assigned) this.leaseFor(id);
      specialistChallenge = String(args.challenge);
    }
    const hasProxy = Array.isArray(this.d.config.allowlist) && this.d.config.allowlist.length > 0;
    const allowlistHosts = hasProxy
      ? (this.d.config.allowlist as any[]).map((x: any) => typeof x === "string" ? x : `${x.host}:${x.port}`)
      : [];
    return { text: buildCheckpoint(this.d.store, id.role, this.now(), {
      challenge: roleClass(id.role) === "specialist" ? specialistChallenge : args.challenge,
      taskDescription: this.d.config.taskDescription ?? "",
      hasProxy,
      allowlist: allowlistHosts,
      runId: this.runId,
      harnessVersion: this.harnessVersion ?? this.d.config.harnessVersion,
      briefVersion: this.d.config.briefVersion,
      briefRunId: this.d.config.briefRunId,
      briefHistory: this.d.config.briefHistory,
    }) };
  }

  private history(id: Identity, args: { challenge?: string; from_seq?: number; limit?: number }) {
    const cls = roleClass(id.role);
    let challenge = String(args.challenge ?? "");
    if (cls === "specialist") challenge = this.leaseFor(id).challenge; // own challenge only
    if (!challenge) throw new BrokerError("bad_args", "challenge required");
    const out = buildHistory(this.d.store, challenge, Number(args.from_seq ?? 0), Number(args.limit ?? 100));
    // Scribe paging guardrail: only record completion when the final page was reached.
    if (cls === "scribe" && !out.more && out.events.length > 0) {
      const tail = Math.max(...out.events.map((e: any) => Number(e.seq) || 0));
      const prev = Number(this.d.store.getMeta(`history_done:${challenge}`) ?? 0);
      this.d.store.setMeta(`history_done:${challenge}`, String(Math.max(prev, tail)));
    }
    return out;
  }

  private recall(id: Identity, args: { query?: string; k?: number }) {
    if (!this.d.recall) throw new BrokerError("no_recall", "recall index is not configured");
    const hits = this.d.recall.search(String(args.query ?? ""), Number(args.k ?? 5));
    this.d.store.tx(() => this.emit(id, "none", "note", { text: `recall query: ${String(args.query ?? "").slice(0, 120)} (${hits.length} hits)` }));
    return { hits };
  }

  /** Scribe only. Content is a draft; the broker stamps status, verified flag and provenance. */
  private writeWriteupOp(id: Identity, args: { challenge?: string; markdown?: string }) {
    if (roleClass(id.role) !== "scribe") throw new BrokerError("forbidden", "only the scribe writes writeups");
    const challenge = String(args.challenge ?? "");
    if (!challenge || typeof args.markdown !== "string") throw new BrokerError("bad_args", "challenge and markdown required");
    this.checkChallenge(challenge);
    const known = this.q("SELECT 1 FROM events WHERE challenge=? LIMIT 1", challenge);
    if (!known) throw new BrokerError("bad_ref", "unknown challenge");
    const challengeTail = this.q<{ s: number }>("SELECT COALESCE(MAX(seq),0) AS s FROM events WHERE challenge=?", challenge)!.s;
    const historyDone = Number(this.d.store.getMeta(`history_done:${challenge}`) ?? 0);
    if (historyDone < challengeTail) throw new BrokerError("history_incomplete", `read the full history before writing: call redcell_history(challenge="${challenge}") through its final page first`);
    const goal = this.challengeGoalStatus(challenge);
    const verified = goal.verified;
    const verifiedByValidator = goal.verifiedByValidator;
    const rows = this.d.store.events().filter((e) => e.challenge === challenge);
    const jsonl = rows.map((e) => JSON.stringify({ seq: e.seq, ts: e.ts, role: e.role, kind: e.kind, body: JSON.parse(e.body) })).join("\n") + "\n";
    if (Buffer.byteLength(args.markdown) > MAX_WRITEUP_BYTES) throw new BrokerError("too_large", `writeup over ${MAX_WRITEUP_BYTES} bytes`);
    const issues = lintWriteup(args.markdown, {
      challenge, hasVerified: verified,
      resolveArtifact: (prefix) => (this.q<{ n: number }>("SELECT COUNT(*) AS n FROM artifacts WHERE challenge=? AND hash LIKE ?", challenge, prefix + "%"))!.n,
    });
    if (issues.length) throw new BrokerError("bad_writeup", "fix these and resubmit: " + issues.join("; "));
    try {
      const timing = computeChallengeTiming(this.d.store, challenge, { firstStartedAt: this.d.config.firstLaunchedAt });
      const r = writeWriteup({ ctfDir: this.d.config.ctfDir, event: this.d.config.event, challenge, markdown: args.markdown, secrets: this.d.config.secrets, verified, verifiedByValidator, now: new Date(this.now()), eventsJsonl: jsonl, appendices: buildAppendices(this.d.store, this.d.config, challenge), timing, runId: this.runId, harnessVersion: this.harnessVersion ?? this.d.config.harnessVersion });
      this.d.store.tx(() => {
        this.emit(BROKER, challenge, "state_change", { what: "writeup_written", detail: r.path });
        this.d.store.setMeta(`history_done:${challenge}`, String(this.d.store.lastSeq()));
      });
      this.d.recall?.reindex();
      return { ...r, verified, verified_by_validator: verifiedByValidator, status: "auto-draft" };
    } catch (e: any) {
      if (e instanceof WriteupError) throw new BrokerError(e.code, e.message);
      throw e;
    }
  }

  private writeReplayOp(id: Identity, args: { challenge?: string; script?: string }) {
    if (roleClass(id.role) !== "scribe") throw new BrokerError("forbidden", "only the scribe writes replay scripts");
    const challenge = String(args.challenge ?? "");
    if (!challenge || typeof args.script !== "string") throw new BrokerError("bad_args", "challenge and script required");
    this.checkChallenge(challenge);
    const known = this.q("SELECT 1 FROM events WHERE challenge=? LIMIT 1", challenge);
    if (!known) throw new BrokerError("bad_ref", "unknown challenge");
    try {
      const r = writeReplay(this.d.config.ctfDir, this.d.config.event, challenge, args.script, this.d.config.secrets);
      this.d.store.tx(() => this.emit(BROKER, challenge, "state_change", { what: "replay_written", detail: r.path }));
      return r;
    } catch (e: any) {
      if (e instanceof WriteupError) throw new BrokerError(e.code, e.message);
      throw e;
    }
  }

  private saveAssetOp(id: Identity, args: { challenge?: string; filename?: string; data?: string }) {
    // Both scribe and specialist may save assets.
    const cls = roleClass(id.role);
    if (cls !== "scribe" && cls !== "specialist") throw new BrokerError("forbidden", "only scribe or specialist may save assets");
    const challenge = String(args.challenge ?? "");
    const filename = String(args.filename ?? "");
    if (!challenge || !filename || typeof args.data !== "string") throw new BrokerError("bad_args", "challenge, filename and data required");
    this.checkChallenge(challenge);
    const known = this.q("SELECT 1 FROM events WHERE challenge=? LIMIT 1", challenge);
    if (!known) throw new BrokerError("bad_ref", "unknown challenge");
    try {
      const r = saveAsset(this.d.config.ctfDir, this.d.config.event, challenge, filename, args.data, this.d.config.secrets);
      this.d.store.tx(() => this.emit(BROKER, challenge, "state_change", { what: "asset_saved", detail: r.path }));
      return r;
    } catch (e: any) {
      if (e instanceof WriteupError) throw new BrokerError(e.code, e.message);
      throw e;
    }
  }

  /** Scribe only: saves the executive-summary prose (linted) and rebuilds the stitched report. */
  private writeReportOp(id: Identity, args: { markdown?: string }) {
    if (roleClass(id.role) !== "scribe") throw new BrokerError("forbidden", "only the scribe writes the report summary");
    if (typeof args.markdown !== "string") throw new BrokerError("bad_args", "markdown required");
    if (Buffer.byteLength(args.markdown) > 200_000) throw new BrokerError("too_large", "summary over 200000 bytes");
    const ws = challengeWriteups(this.d.config.ctfDir, this.d.config.event);
    const issues = lintSummary(args.markdown, new Set(ws.map((w) => w.slug)), new Set(ws.filter((w) => w.verified).map((w) => w.slug)));
    if (issues.length) throw new BrokerError("bad_summary", "fix these and resubmit: " + issues.join("; "));
    try {
      const now = new Date(this.now());
      saveSummary(this.d.config.ctfDir, this.d.config.event, redactSecrets(args.markdown, this.d.config.secrets), now);
      const r = writeReport({ ctfDir: this.d.config.ctfDir, event: this.d.config.event, store: this.d.store, config: this.d.config, now, chapterPath: this.d.config.chapterPath });
      this.d.store.tx(() => this.emit(BROKER, "none", "state_change", { what: "report_written", detail: r.path }));
      return r;
    } catch (e: any) {
      if (e instanceof WriteupError) throw new BrokerError(e.code, e.message);
      throw new BrokerError("write_failed", String(e?.message ?? e));
    }
  }

  private roleStatus(id: Identity) {
    return {
      role: id.role,
      leases: this.all("SELECT l.task_id, l.expires_at, t.challenge, t.goal FROM leases l JOIN tasks t ON t.task_id=l.task_id WHERE l.role=? AND l.state='active'", id.role),
      open_tasks: id.role === "captain" ? this.all("SELECT task_id, challenge, goal, state, trips FROM tasks WHERE state IN ('open','leased')") : undefined,
    };
  }

  private post(id: Identity, args: { kind?: string; body?: any; task_id?: string }) {
    const kind = String(args.kind);
    if (KINDS[kind]?.broker) throw new BrokerError("forbidden_kind", `${kind} is broker-only`);
    if (!KINDS[kind]) throw new BrokerError("bad_kind", `unknown kind ${kind}`);
    if (!(ROLE_KINDS[roleClass(id.role)] ?? []).includes(kind)) throw new BrokerError("forbidden_kind", `${id.role} may not post ${kind}`);
    const body = { ...(args.body ?? {}) } as Record<string, any>;

    let challenge = "none";
    let lease: { task_id: string; challenge: string } | null = null;
    if (NEEDS_LEASE.has(kind)) { lease = this.leaseFor(id, args.task_id); challenge = lease.challenge; }
    else if (typeof body.challenge === "string") challenge = body.challenge;
    if (challenge !== "none" && challenge !== "") this.checkChallenge(challenge);

    switch (kind) {
      case "task": return this.postTask(id, body);
      case "finding": {
        if (!Array.isArray(body.evidence) || body.evidence.length === 0) throw new BrokerError("evidence_required", "finding needs at least one artifact hash");
        for (const h of body.evidence) if (typeof h !== "string" || !this.d.artifacts.exists(h)) throw new BrokerError("evidence_unknown", `unknown artifact ${String(h)}`);
        const err = checkBody(kind, body); if (err) throw new BrokerError("bad_event", err);
        if (body.confidence !== undefined && !["low", "medium", "high"].includes(String(body.confidence))) throw new BrokerError("bad_confidence", "confidence must be low, medium or high");
        if (body.confidence !== undefined && body.confidence !== "high" && !String(body.confidence_rationale ?? "").trim()) throw new BrokerError("confidence_rationale_required", "confidence_rationale is required when confidence is not high");
        const norm = (v: unknown) => String(v).toLowerCase().replace(/\s+/g, " ").trim();
        const evKey = JSON.stringify([...body.evidence].sort());
        const existing = this.all<{ id: number; state: string; claim: string; evidence: string }>("SELECT id, state, claim, evidence FROM findings WHERE challenge=?", challenge)
          .find((f) => f.state !== "rejected" && f.state !== "duplicate" && (JSON.stringify([...(JSON.parse(f.evidence) as string[])].sort()) === evKey || norm(f.claim) === norm(body.claim)));
        if (existing) {
          this.d.store.tx(() => { this.emit(BROKER, challenge, "state_change", { what: "duplicate_finding_suppressed", detail: `existing:${existing.id}` }); });
          return { seq: this.d.store.lastSeq(), finding_id: existing.id, state: existing.state, duplicate: true, duplicate_of: existing.id };
        }
        return this.d.store.tx(() => {
          const seq = this.emit(id, challenge, kind, body);
          this.run("INSERT INTO findings(id,challenge,state,role,claim,evidence,confidence,counterevidence,severity_change_conditions,confidence_rationale) VALUES(?,?,?,?,?,?,?,?,?,?)",
            seq, challenge, "unverified", id.role, body.claim, JSON.stringify(body.evidence),
            body.confidence ?? null, body.counterevidence ?? null, body.severity_change_conditions ?? null, body.confidence_rationale ?? null);
          this.push(["captain"], "finding", `${id.role} posted unverified finding #${seq} on "${challenge}". Validate it with redcell_validate or reject it.`, seq);
          return { seq, finding_id: seq, state: "unverified" };
        });
      }
      case "flag-candidate": {
        if (!this.d.artifacts.exists(String(body.value_ref))) throw new BrokerError("evidence_unknown", "value_ref must be a saved artifact");
        return this.d.store.tx(() => ({ seq: this.emit(id, challenge, kind, body) }));
      }
      case "approval-request": return this.postApproval(id, challenge, lease!.task_id, body);
      case "decision": return this.postDecision(id, body);
      default: {
        const err = checkBody(kind, body); if (err) throw new BrokerError("bad_event", err);
        return this.d.store.tx(() => {
          const seq = this.emit(id, challenge, kind, body);
          if (kind === "escalation") {
            const note = `${id.role} escalation [${String(body.kind)}]: ${String(body.reason).slice(0, 400)}`;
            this.push(["captain"], "escalation", note, seq);
            this.d.notifier.notify("redcell escalation", note);
          }
          return { seq };
        });
      }
    }
  }

  private postTask(id: Identity, body: Record<string, any>) {
    if (this.isCaptainDown()) throw new BrokerError("captain_down", "no new assignments while the captain is down");
    const assignee = String(body.assignee);
    if (!this.d.config.roles.some((r) => r.role === assignee) || roleClass(assignee) !== "specialist") throw new BrokerError("bad_assignee", "assignee must be a specialist role");
    delete body.task_id; delete body.state;
    const err = checkBody("task", body); if (err) throw new BrokerError("bad_event", err);
    return this.d.store.tx(() => {
      const task_id = this.nextId("T");
      const seq = this.emit(id, body.challenge, "task", { ...body, task_id, state: "leased" });
      const expires_at = this.now() + this.d.config.leaseMs;
      this.run("INSERT INTO tasks(task_id,challenge,goal,assignee,state,created_seq) VALUES(?,?,?,?,?,?)", task_id, body.challenge, body.goal, assignee, "leased", seq);
      this.run("INSERT INTO leases(task_id,role,expires_at,state) VALUES(?,?,?,'active')", task_id, assignee, expires_at);
      this.emit(BROKER, body.challenge, "lease", { task_id, role: assignee, state: "active", expires_at });
      this.push([assignee], "task", `New task ${task_id} for challenge "${body.challenge}" from the captain. Goal (captain's words): ${String(body.goal).slice(0, 400)}. Fetch redcell_checkpoint, then work it.`, seq);
      return { seq, task_id, assignee, expires_at };
    });
  }

  private isCaptainDown(): boolean { return this.captainDown; }

  private redactApprovalBody(body: Record<string, any>): Record<string, any> {
    const secretKey = /secret|token|password|passwd|api[_-]?key|authorization|cookie|credential/i;
    const walk = (v: any): any => {
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, secretKey.test(k) ? "***REDACTED***" : walk(x)]));
      return v;
    };
    return walk(body);
  }
  private postApproval(id: Identity, challenge: string, taskId: string, body: Record<string, any>) {
    body = this.redactApprovalBody(body);
    const action = String(body.action);
    if (action !== "exec_out_of_scope" && action !== "submit") throw new BrokerError("bad_action", "action must be exec_out_of_scope or submit");
    if (!/^[0-9a-f]{64}$/.test(String(body.request_hash))) throw new BrokerError("bad_hash", "request_hash must be 64 hex chars");
    const err = checkBody("approval-request", body); if (err) throw new BrokerError("bad_event", err);
    return this.d.store.tx(() => {
      const seq = this.emit(id, challenge, "approval-request", body);
      this.run("INSERT INTO approvals(seq,role,task_id,request_hash,action,state,expires_at,kind) VALUES(?,?,?,?,?,?,?,?)",
        seq, id.role, taskId, body.request_hash, action, "requested", this.now() + this.d.config.approvalTtlMs, action);
      this.push(["captain"], "approval", `${id.role} requests approval #${seq} (${action}) on "${challenge}". Read it with redcell_history and decide.`, seq);
      return { seq, state: "requested" };
    });
  }

  private postDecision(id: Identity, body: Record<string, any>) {
    const err = checkBody("decision", body); if (err) throw new BrokerError("bad_event", err);
    const ref = body.ref as number;
    const ruling = String(body.ruling);
    const appr = this.q<any>("SELECT * FROM approvals WHERE seq=?", ref);
    if (appr) {
      if (appr.state !== "requested") throw new BrokerError("bad_state", `approval is ${appr.state}`);
      if (appr.expires_at <= this.now()) throw new BrokerError("expired", "approval request expired");
      if (ruling !== "approve" && ruling !== "reject") throw new BrokerError("bad_ruling", "approve or reject");
      if (ruling === "approve") {
        const who = appr.action === "submit" ? this.d.config.approver.submission : this.d.config.approver.outsideScope;
        if (who === "human") throw new BrokerError("human_required", "this approval needs the human (admin channel)");
      }
      return this.decideApproval(id, appr, ruling === "approve" ? "approved" : "rejected", body.reason, body);
    }
    const f = this.q<any>("SELECT * FROM findings WHERE id=?", ref);
    if (f) {
      if (f.state !== "unverified") throw new BrokerError("bad_state", `finding is ${f.state}`);
      if (ruling !== "reject" && ruling !== "duplicate") throw new BrokerError("bad_ruling", "captain may only reject or mark duplicate; verification needs a validator");
      return this.d.store.tx(() => {
        const seq = this.emit(id, f.challenge, "decision", body);
        this.run("UPDATE findings SET state=? WHERE id=?", ruling === "reject" ? "rejected" : "duplicate", ref);
        return { seq, finding_state: ruling === "reject" ? "rejected" : "duplicate" };
      });
    }
    throw new BrokerError("bad_ref", "ref is neither a pending approval nor an unverified finding");
  }

  private decideApproval(id: Identity, appr: any, state: "approved" | "rejected", reason: string, body: any) {
    return this.d.store.tx(() => {
      const seq = this.emit(id, "none", "decision", body);
      this.run("UPDATE approvals SET state=? WHERE seq=?", state, appr.seq);
      this.emit(BROKER, "none", "approval_state", { approval_seq: appr.seq, state, reason: reason ?? "" });
      this.push([appr.role], "approval", `Your approval request #${appr.seq} was ${state}.`, seq);
      return { seq, approval_state: state };
    });
  }

  /** Human approval through the admin channel (used when config says approver = human). */
  adminDecideApproval(approvalSeq: number, approve: boolean, reason = "human"): any {
    const appr = this.q<any>("SELECT * FROM approvals WHERE seq=?", approvalSeq);
    if (!appr) throw new BrokerError("bad_ref", "no such approval");
    if (appr.state !== "requested") throw new BrokerError("bad_state", `approval is ${appr.state}`);
    if (appr.expires_at <= this.now()) throw new BrokerError("expired", "approval request expired");
    return this.decideApproval({ role: "human", model: "human" }, appr, approve ? "approved" : "rejected", reason, { ref: approvalSeq, ruling: approve ? "approve" : "reject", reason });
  }

  private completeTask(id: Identity, args: any) {
    if (roleClass(id.role) !== "specialist") throw new BrokerError("forbidden", "specialists complete tasks");
    const l = this.leaseFor(id, args.task_id);
    return this.d.store.tx(() => {
      this.run("UPDATE tasks SET state='done' WHERE task_id=?", l.task_id);
      this.run("UPDATE leases SET state='released' WHERE task_id=?", l.task_id);
      this.emit(BROKER, l.challenge, "task_state", { task_id: l.task_id, state: "done", reason: String(args.summary ?? "") });
      this.emit(BROKER, l.challenge, "lease", { task_id: l.task_id, role: id.role, state: "released", reason: "completed" });
      // Auto-notify scribe so it starts writing without a manual nudge.
      this.push(["scribe"], "challenge_complete",
        `Task ${l.task_id} on "${l.challenge}" is done. Write the writeup and replay script now: redcell_history(challenge="${l.challenge}") → redcell_write_writeup → redcell_write_replay.`);
      return { task_id: l.task_id, state: "done" };
    });
  }

  private abandonTask(id: Identity, args: any) {
    if (id.role !== "captain") throw new BrokerError("forbidden", "only the captain abandons tasks");
    const t = this.q<any>("SELECT * FROM tasks WHERE task_id=?", String(args.task_id));
    if (!t) throw new BrokerError("bad_ref", "no such task");
    return this.d.store.tx(() => {
      this.run("UPDATE tasks SET state='abandoned' WHERE task_id=?", t.task_id);
      this.run("UPDATE leases SET state='released' WHERE task_id=?", t.task_id);
      this.emit(BROKER, t.challenge, "task_state", { task_id: t.task_id, state: "abandoned", reason: String(args.reason ?? "") });
      return { task_id: t.task_id, state: "abandoned" };
    });
  }

  // ---------- admission: exec ----------
  private inScope(targets: string[]): boolean {
    // allowlist entries can be plain hostname strings OR Destination objects {host, port}; `*.example.com` matches subdomains.
    const allow = this.d.config.allowlist.map((x: any) =>
      String(typeof x === "string" ? x : x?.host ?? "").toLowerCase()
    );
    return targets.every((t) => allow.some((p) => hostMatches(p, t)));
  }

  private tripBreaker(t: { task_id: string; challenge: string; assignee?: string }, breaker: string, detail: string): never {
    const trips = this.d.store.tx(() => {
      this.run("UPDATE tasks SET trips=trips+1, state='open' WHERE task_id=?", t.task_id);
      this.run("UPDATE leases SET state='frozen' WHERE task_id=?", t.task_id);
      const n = (this.q<{ trips: number }>("SELECT trips FROM tasks WHERE task_id=?", t.task_id))!.trips;
      this.emit(BROKER, t.challenge, "breaker", { task_id: t.task_id, breaker, trips: n, detail });
      if (n >= 2 || breaker === "candidate_cap") this.emit(BROKER, t.challenge, "escalate", { task_id: t.task_id, reason: breaker === "candidate_cap" ? detail : `second breaker trip (${breaker})` });
      return n;
    });
    let hintNote = "";
    try {
      const goal = (this.q<{ goal: string }>("SELECT goal FROM tasks WHERE task_id=?", t.task_id))?.goal ?? "";
      const hits = this.d.recall?.search(`${goal} ${t.challenge}`, 3) ?? [];
      if (hits.length) {
        this.d.store.setMeta(`hints:${t.task_id}`, JSON.stringify(hits));
        hintNote = ` Past-CTF hints (not evidence) were attached to your checkpoint: ${hits.map((h) => h.challenge).join("; ")}.`;
      }
    } catch { /* recall is optional */ }
    this.push(["captain"], "breaker", `Breaker "${breaker}" tripped on ${t.task_id} (trip ${trips}). The task is back with you: change approach or abandon it.${hintNote}`);
    if (trips >= 2 || breaker === "candidate_cap") this.d.notifier.notify("redcell escalation", `task ${t.task_id}: ${breaker}: ${detail}`);
    throw new BrokerError("breaker_tripped", `${breaker}: ${detail}. Task returned to the captain.`);
  }

  private async exec(id: Identity, args: { task_id?: string; command?: string; targets?: string[]; timeout_ms?: number }) {
    if (roleClass(id.role) !== "specialist") throw new BrokerError("forbidden", "only specialists execute");
    if (typeof args.command !== "string" || !args.command) throw new BrokerError("bad_args", "command required");
    const lease = this.leaseFor(id, args.task_id);
    const targets = [...(args.targets ?? [])].map(String).sort();
    const request_hash = sha256(canonical({ task_id: lease.task_id, command: args.command, targets }));
    const task = this.q<any>("SELECT * FROM tasks WHERE task_id=?", lease.task_id)!;
    const cfg = this.d.config;

    if (cfg.attemptCap > 0 && task.attempts >= cfg.attemptCap) this.tripBreaker({ ...task }, "attempt_cap", `${task.attempts} attempts reached cap ${cfg.attemptCap}`);
    const rc = this.q<{ n: number }>("SELECT n FROM request_counts WHERE task_id=? AND request_hash=?", task.task_id, request_hash)?.n ?? 0;
    if (cfg.repeatCap > 0 && rc >= cfg.repeatCap) this.tripBreaker({ ...task }, "repeat", `same request ${rc}x without new evidence`);

    const outOfScope = targets.length > 0 && !this.inScope(targets);
    let approvalSeq: number | null = null;
    if (outOfScope) {
      const a = this.q<any>("SELECT seq FROM approvals WHERE role=? AND request_hash=? AND action='exec_out_of_scope' AND state='approved' AND expires_at>? ORDER BY seq LIMIT 1", id.role, request_hash, this.now());
      if (!a) throw new BrokerError("approval_required", `targets outside the allowlist; post an approval-request with request_hash ${request_hash}`);
      approvalSeq = a.seq;
    }

    const timeout = Math.min(Math.max(args.timeout_ms ?? cfg.commandDefaultMs, 1000), cfg.commandMaxMs);
    const dispatch_id = this.nextId("D");
    // write-ahead: the dispatch is durable before anything runs
    this.d.store.tx(() => {
      this.run("UPDATE tasks SET attempts=attempts+1 WHERE task_id=?", task.task_id);
      this.run("INSERT INTO request_counts(task_id,request_hash,n) VALUES(?,?,1) ON CONFLICT(task_id,request_hash) DO UPDATE SET n=n+1", task.task_id, request_hash);
      if (approvalSeq !== null) {
        this.run("UPDATE approvals SET state='consumed' WHERE seq=?", approvalSeq);
        this.emit(BROKER, task.challenge, "approval_state", { approval_seq: approvalSeq, state: "consumed" });
      }
      const seq = this.emit(BROKER, task.challenge, "dispatch", { dispatch_id, task_id: task.task_id, request_hash, command: args.command!, targets, kind: "exec" });
      this.run("INSERT INTO dispatches(dispatch_id,task_id,request_hash,state,seq) VALUES(?,?,?,?,?)", dispatch_id, task.task_id, request_hash, "dispatched", seq);
    });

    let res;
    try {
      res = await this.d.executor.run(id.role, args.command, timeout);
    } catch (e: any) {
      this.markUncertain(dispatch_id, task, request_hash, String(e?.message ?? e));
      throw new BrokerError("exec_uncertain", "execution outcome unknown; captain must reconcile");
    }
    return this.finishDispatch(id, task, dispatch_id, request_hash, args.command, `${res.stdout}${res.stderr ? "\n[stderr]\n" + res.stderr : ""}`, res.timedOut ? 124 : res.exit);
  }

  private finishDispatch(id: Identity, task: any, dispatch_id: string, request_hash: string, command: string, output: string, exit: number) {
    let hash: string;
    try { hash = this.d.artifacts.put(output, { task_id: task.task_id, challenge: task.challenge, role: id.role }); }
    catch (e) {
      if (e instanceof CapReached) {
        this.d.store.tx(() => this.emit(BROKER, task.challenge, "cap_hit", { what: "artifact_bytes", detail: e.message }));
        this.markUncertain(dispatch_id, task, request_hash, "artifact cap reached; output not captured");
        throw new BrokerError("cap_reached", e.message);
      }
      throw e;
    }
    const cap = Number(this.d.config.candidateCap ?? 0);
    let capHit = "";
    const result = this.d.store.tx(() => {
      this.run("UPDATE dispatches SET state='completed' WHERE dispatch_id=?", dispatch_id);
      const seq = this.emit(BROKER, task.challenge, "attempt", { task_id: task.task_id, dispatch_id, request_hash, state: "completed", command, result_artifact: hash, exit });
      const fresh = !this.q("SELECT 1 FROM task_evidence WHERE task_id=? AND artifact=?", task.task_id, hash);
      if (fresh) {
        this.run("INSERT INTO task_evidence(task_id,artifact) VALUES(?,?)", task.task_id, hash);
        this.run("DELETE FROM request_counts WHERE task_id=?", task.task_id); // new evidence resets the repeat counter
      }
      const rl = /\b429\b|slow down|rate[ -]?limit/i.exec(output);
      if (rl) this.emit(BROKER, task.challenge, "state_change", { what: "rate_limit_observed", detail: output.slice(Math.max(0, rl.index - 60), rl.index + 120).replace(/\s+/g, " ") });
      if (cap > 0 && /\bINVALID CODE\b|"action"\s*:\s*"deny"|HTTP\/\d(?:\.\d)?\s+403\b/i.test(output)) {
        const key = `candidate_failures:${task.task_id}`;
        const n = Number(this.d.store.getMeta(key) ?? 0) + 1;
        this.d.store.setMeta(key, String(n));
        if (n >= cap) capHit = `${n} failed/denied candidate attempts reached cap ${cap}`;
      }
      const shown = this.d.artifacts.getRedacted(hash);
      return { attempt_seq: seq, artifact: hash, exit, new_evidence: fresh, output: shown.text, truncated: shown.truncated };
    });
    if (capHit) this.tripBreaker({ task_id: task.task_id, challenge: task.challenge, assignee: task.assignee }, "candidate_cap", capHit);
    return result;
  }

  private markUncertain(dispatch_id: string, task: any, request_hash: string, note: string) {
    this.d.store.tx(() => {
      this.run("UPDATE dispatches SET state='uncertain' WHERE dispatch_id=?", dispatch_id);
      this.emit(BROKER, task.challenge, "attempt", { task_id: task.task_id, dispatch_id, request_hash, state: "uncertain", note });
    });
  }

  // ---------- submissions (always need an approved request) ----------
  private async submit(id: Identity, args: { task_id?: string; value_ref?: string }) {
    if (roleClass(id.role) !== "specialist") throw new BrokerError("forbidden", "only specialists submit");
    if (!this.d.submitter) throw new BrokerError("no_submitter", "no submitter configured for this event");
    const lease = this.leaseFor(id, args.task_id);
    const value_ref = String(args.value_ref);
    if (!this.d.artifacts.exists(value_ref)) throw new BrokerError("evidence_unknown", "value_ref must be a saved artifact");
    const task = this.q<any>("SELECT * FROM tasks WHERE task_id=?", lease.task_id)!;
    const request_hash = sha256(canonical({ task_id: task.task_id, value_ref, kind: "submit" }));
    const a = this.q<any>("SELECT seq FROM approvals WHERE role=? AND request_hash=? AND action='submit' AND state='approved' AND expires_at>? ORDER BY seq LIMIT 1", id.role, request_hash, this.now());
    if (!a) throw new BrokerError("approval_required", `submissions always need approval; post an approval-request (action submit) with request_hash ${request_hash}`);
    const value = new TextDecoder().decode(this.d.artifacts.getRaw(value_ref)).trim();
    const dispatch_id = this.nextId("D");
    this.d.store.tx(() => {
      this.run("UPDATE approvals SET state='consumed' WHERE seq=?", a.seq);
      this.emit(BROKER, task.challenge, "approval_state", { approval_seq: a.seq, state: "consumed" });
      const seq = this.emit(BROKER, task.challenge, "dispatch", { dispatch_id, task_id: task.task_id, request_hash, command: "submit " + value_ref, kind: "submit" });
      this.run("INSERT INTO dispatches(dispatch_id,task_id,request_hash,state,seq) VALUES(?,?,?,?,?)", dispatch_id, task.task_id, request_hash, "dispatched", seq);
    });
    let response: string;
    try { response = await this.d.submitter.submit(value); }
    catch (e: any) { this.markUncertain(dispatch_id, task, request_hash, String(e?.message ?? e)); throw new BrokerError("exec_uncertain", "submission outcome unknown; captain must reconcile"); }
    return this.finishDispatch(id, task, dispatch_id, request_hash, "submit " + value_ref, response, 0);
  }

  // ---------- validation: the only path to `verified` ----------
  private async validate(id: Identity, args: { finding_id?: number; validator?: string; params?: Record<string, any> }) {
    if (roleClass(id.role) === "scribe") throw new BrokerError("forbidden", "scribe cannot validate");
    const f = this.q<any>("SELECT * FROM findings WHERE id=?", Number(args.finding_id));
    if (!f) throw new BrokerError("bad_ref", "no such finding");
    if (f.state !== "unverified") throw new BrokerError("bad_state", `finding is ${f.state}`);
    const name = String(args.validator);
    const params = { ...(args.params ?? {}) };
    if (!(VALIDATOR_NAMES as readonly string[]).includes(name)) {
      return this.recordValidation(f, name, "inconclusive", { validator: name, error: "no core validator with that name" });
    }
    const evidence = JSON.parse(f.evidence) as string[];
    if (typeof params.artifact !== "string" || !evidence.includes(params.artifact)) {
      const attempted = typeof params.artifact === "string" ? params.artifact : null;
      const allowed = evidence.join(", ");
      return this.recordValidation(f, name, "inconclusive", {
        validator: name,
        error: `validator artifact must be one of the finding's evidence artifacts (passed ${attempted ?? "none"}; allowed: ${allowed})`,
        attempted_artifact: attempted,
        allowed_evidence: evidence,
      });
    }
    if (name === "submission_result") params.accept = this.d.config.submissionAccept; // event-level literal, never role-chosen
    const r = await runValidator(name, params, { artifacts: this.d.artifacts, timeoutMs: this.d.config.validatorTimeoutMs });
    return this.recordValidation(f, name, r.result, r.receipt);
  }

  private recordValidation(f: any, validator: string, result: "pass" | "fail" | "inconclusive", receipt: Record<string, unknown>) {
    return this.d.store.tx(() => {
      const seq = this.emit(BROKER, f.challenge, "validation", { finding_id: f.id, validator, result, receipt });
      if (result === "pass") {
        this.run("UPDATE findings SET state='verified' WHERE id=? AND state='unverified'", f.id);
        const goal = this.challengeGoalStatus(f.challenge);
        if (goal.verified && !this.d.store.getMeta(`goal_verified:${f.challenge}`)) {
          this.d.store.setMeta(`goal_verified:${f.challenge}`, String(seq));
          this.emit(BROKER, f.challenge, "state_change", { what: "goal_verified", detail: `finding:${f.id}` });
          // Goal reached: stop other active branches on this challenge so parallel work does not keep burning attempts.
          const ownerTasks = new Set(this.all<{ task_id: string }>("SELECT l.task_id FROM leases l JOIN tasks t ON t.task_id=l.task_id WHERE l.state='active' AND t.challenge=? AND l.role=?", f.challenge, f.role).map((x) => x.task_id));
          for (const l of this.all<{ task_id: string; role: string }>("SELECT l.task_id, l.role FROM leases l JOIN tasks t ON t.task_id=l.task_id WHERE l.state='active' AND t.challenge=?", f.challenge)) {
            if (ownerTasks.has(l.task_id)) continue;
            this.run("UPDATE tasks SET state='abandoned' WHERE task_id=?", l.task_id);
            this.run("UPDATE leases SET state='released' WHERE task_id=?", l.task_id);
            this.emit(BROKER, f.challenge, "task_state", { task_id: l.task_id, state: "abandoned", reason: `goal_verified: stopped remaining branch after finding #${f.id}` });
            this.emit(BROKER, f.challenge, "lease", { task_id: l.task_id, role: l.role, state: "released", reason: "goal_verified" });
            this.push([l.role], "goal", `Goal verified on "${f.challenge}" (finding #${f.id}); your task ${l.task_id} was stopped automatically. Do not continue target work; post one short handoff note with artifacts/keys/next step if unfinished, then stop.`, seq);
          }
          this.push(["captain", "specialist-1", "specialist-2", "scribe"], "goal", `Goal verified on "${f.challenge}" (finding #${f.id}). Stop further target work; finish the canonical writeup/replay/report.`, seq);
        }
      }
      this.push([f.role, "captain"], "validation", `Validator ${validator} on finding #${f.id}: ${result}.`, seq);
      return { seq, result, finding_state: result === "pass" ? "verified" : "unverified" };
    });
  }

  /** A human may promote an unverified finding. Recorded as a validation by the human, never by a role. */
  adminPromote(findingId: number, reason: string): any {
    const f = this.q<any>("SELECT * FROM findings WHERE id=?", findingId);
    if (!f || f.state !== "unverified") throw new BrokerError("bad_state", "finding missing or not unverified");
    const out = this.d.store.tx(() => {
      const seq = this.emit({ role: "human", model: "human" }, f.challenge, "validation", { finding_id: f.id, validator: "human", result: "pass", receipt: { reason } } as any);
      this.run("UPDATE findings SET state='verified' WHERE id=?", f.id);
      if (!this.d.store.getMeta(`goal_verified:${f.challenge}`)) {
        this.d.store.setMeta(`goal_verified:${f.challenge}`, String(seq));
        this.emit(BROKER, f.challenge, "state_change", { what: "goal_verified", detail: `human-finding:${f.id}` });
      }
      return { seq, finding_state: "verified" as const };
    });
    this.push(["scribe", "captain"], "goal", `Human promoted finding #${f.id} on "${f.challenge}". If an existing writeup/report predates this validation, re-read history and rewrite it.`, out.seq);
    return out;
  }

  /** Operator rollback for an incorrect goal_verified latch (e.g. a placeholder match). Auditable. */
  adminUnverifyGoal(reason: string): any {
    const challenge = this.d.config.challenge?.trim();
    if (!challenge) throw new BrokerError("bad_args", "config.challenge is not set");
    const key = `goal_verified:${challenge}`;
    const prev = this.d.store.getMeta(key);
    const seq = this.d.store.tx(() => {
      this.d.store.deleteMeta(key);
      return this.emit({ role: "human", model: "human" }, challenge, "state_change", { what: "goal_unverified", detail: `operator rollback: ${String(reason || "operator")} (previous_seq=${prev ?? "none"})` } as any);
    });
    this.push(["captain", "scribe", "specialist-1", "specialist-2"], "goal", `Operator cleared goal_verified for "${challenge}" (${String(reason || "operator rollback")}). The challenge is OPEN again: continue target work; do not rely on earlier writes that claimed it was solved.`, seq);
    return { seq, goal_verified: false, previous_seq: prev };
  }

  // ---------- time-driven duties ----------
  tick(): void {
    if (this.isHalted()) return;
    const now = this.now();
    this.d.store.tx(() => {
      const hb = Number(this.d.config.heartbeatMs ?? 0);
      if (hb > 0 && now - this.lastHeartbeatAt >= hb) {
        this.lastHeartbeatAt = now;
        const summary = {
          elapsed_ms: now - this.startedAt,
          last_seq: this.d.store.lastSeq(),
          tasks_active: this.q<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE state='leased'")?.n ?? 0,
          findings_verified: this.q<{ n: number }>("SELECT COUNT(*) AS n FROM findings WHERE state='verified'")?.n ?? 0,
          findings_unverified: this.q<{ n: number }>("SELECT COUNT(*) AS n FROM findings WHERE state='unverified'")?.n ?? 0,
          escalations: this.q<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE kind IN ('escalation','escalate')")?.n ?? 0,
          last_finding: (() => { const f = this.q<{ id: number; state: string }>("SELECT id, state FROM findings ORDER BY id DESC LIMIT 1"); return f ? `${f.id}:${f.state}` : null; })(),
          attempts_total: this.q<{ n: number }>("SELECT COALESCE(SUM(attempts),0) AS n FROM tasks")?.n ?? 0,
        };
        this.emit(BROKER, "none", "state_change", { what: "heartbeat", detail: JSON.stringify(summary) });
      }
      for (const l of this.all<any>("SELECT l.task_id, l.role, t.challenge FROM leases l JOIN tasks t ON t.task_id=l.task_id WHERE l.state='active' AND l.expires_at<=?", now)) {
        this.run("UPDATE leases SET state='lapsed' WHERE task_id=?", l.task_id);
        this.run("UPDATE tasks SET state='open' WHERE task_id=?", l.task_id);
        this.emit(BROKER, l.challenge, "lease", { task_id: l.task_id, role: l.role, state: "lapsed", reason: "lease expired" });
        this.emit(BROKER, l.challenge, "task_state", { task_id: l.task_id, state: "open", reason: "lease lapsed; returned to captain" });
        this.push(["captain", l.role], "lease", `Lease on ${l.task_id} lapsed; the task is back with the captain.`);
      }
      for (const a of this.all<any>("SELECT seq FROM approvals WHERE state IN ('requested','approved') AND expires_at<=?", now)) {
        this.run("UPDATE approvals SET state='expired' WHERE seq=?", a.seq);
        this.emit(BROKER, "none", "approval_state", { approval_seq: a.seq, state: "expired" });
      }
    });
    if (this.d.config.budgetWallMs > 0 && now - this.startedAt >= this.d.config.budgetWallMs) return this.halt("wall-clock budget exhausted");
    if (!this.captainDown && now - this.captainLastSeen > this.d.config.captainSilenceMs) {
      this.captainDown = true;
      this.d.store.tx(() => this.emit(BROKER, "none", "state_change", { what: "captain_down", detail: "no captain message for " + this.d.config.captainSilenceMs + " ms" }));
      this.push(["specialist-1", "specialist-2", "scribe"], "captain_down", "The captain has been silent; no new assignments or approvals. Finish current work; the team halts when leases end.");
      this.d.notifier.notify("redcell: captain down", "No new assignments or approvals; the team halts when active leases end.");
      this.escalatedApprovals = false;
    }
    if (this.captainDown) {
      const pending = (this.q<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE state='requested'"))!.n;
      if (pending > 0 && !this.escalatedApprovals) {
        this.escalatedApprovals = true;
        this.d.notifier.notify("redcell approval escalation", `${pending} pending approval request(s) while captain is down; decide via the admin channel`);
      }
      const active = (this.q<{ n: number }>("SELECT COUNT(*) AS n FROM leases WHERE state='active'"))!.n;
      if (active === 0) this.halt("captain down and no active leases");
    }
  }

  /** On restart: dispatches with no recorded result become `uncertain`; they are never auto-retried. */
  recover(): number {
    const rows = this.all<any>("SELECT d.dispatch_id, d.task_id, d.request_hash, t.challenge FROM dispatches d JOIN tasks t ON t.task_id=d.task_id WHERE d.state='dispatched'");
    for (const r of rows) this.markUncertain(r.dispatch_id, { task_id: r.task_id, challenge: r.challenge }, r.request_hash, "broker restarted before the result was recorded");
    return rows.length;
  }

  // ---------- out-of-band kill ----------
  async adminKill(by = "operator"): Promise<{ stopped: string[]; failed: string[] }> {
    const alreadyKilled = this.d.store.getMeta("killed") === "1";
    this.push("all", "kill", "redcell KILLED by the operator. Stop immediately.");
    if (!alreadyKilled) {
      this.d.store.tx(() => {
        this.d.store.setMeta("halted", "1");
        this.d.store.setMeta("killed", "1");
        this.d.store.setMeta("revoked", "1");
        this.tokens.clear();
        this.d.store.setMeta("token_hashes", "{}");
      });
    }
    let result = { stopped: [] as string[], failed: [] as string[] };
    try { result = await this.d.executor.killAll(); } catch (e: any) { result.failed.push(String(e?.message ?? e)); }
    if (!alreadyKilled) this.d.store.tx(() => this.emit(BROKER, "none", "kill", { by, detail: result }));
    return result;
  }

  /** Human/operator goal confirmation: first-class event for cases where the regex missed a real completion sentinel. */
  adminConfirmGoal(reason: string): any {
    const challenge = this.d.config.challenge?.trim();
    if (!challenge) throw new BrokerError("bad_args", "config.challenge is not set");
    const finding = this.q<{ id: number }>("SELECT id FROM findings WHERE challenge=? AND state='verified' ORDER BY id DESC LIMIT 1", challenge);
    if (!finding) throw new BrokerError("bad_ref", `no verified finding on ${challenge} to confirm`);
    const seq = this.d.store.tx(() => {
      const s = this.emit({ role: "human", model: "human" }, challenge, "validation", { finding_id: finding.id, validator: "human", result: "pass", receipt: { reason: String(reason || "human confirmed goal") } } as any);
      const key = `goal_verified:${challenge}`;
      if (!this.d.store.getMeta(key)) {
        this.d.store.setMeta(key, String(s));
        this.emit(BROKER, challenge, "state_change", { what: "goal_verified", detail: `human-confirmed:${finding.id}` });
      }
      return s;
    });
    this.push(["scribe", "captain"], "goal", `Human confirmed goal for "${challenge}" on finding #${finding.id}: ${String(reason || "operator check confirmed")}. Regenerate/verify writeup and report.`, seq);
    return { seq, finding_id: finding.id, goal_verified: true };
  }

  adminNote(text: string): any {
    const clean = String(text ?? "").trim();
    if (!clean) throw new BrokerError("bad_args", "note text required");
    const seq = this.d.store.tx(() => this.emit({ role: "human", model: "human" }, "none", "note", { text: clean.slice(0, 4000) }));
    return { seq, logged: true };
  }

  /** Compact operator progress snapshot for the ~30s user status cadence. */
  adminProgress() {
    const events = this.d.store.events();
    const hb = events.filter((e) => e.kind === "state_change" && JSON.parse(e.body).what === "heartbeat");
    const escalations = events.filter((e) => e.kind === "escalation" || e.kind === "escalate").map((e) => ({ seq: e.seq, ts: e.ts, role: e.role, body: JSON.parse(e.body) as any }));
    const verified = this.q<{ n: number }>("SELECT COUNT(*) AS n FROM findings WHERE state='verified'")?.n ?? 0;
    const unverified = this.q<{ n: number }>("SELECT COUNT(*) AS n FROM findings WHERE state='unverified'")?.n ?? 0;
    const tasks = this.all<any>("SELECT task_id, challenge, state, attempts, trips, assignee FROM tasks");
    const active = tasks.filter((t) => t.state === "leased").length;
    const next_action = this.isHalted() ? "stopped" : this.captainDown ? "captain_down: decide approvals or halt" : active > 0 ? "team active; continue monitoring" : "no active leases; captain plan/writeup";
    return {
      run_id: this.runId,
      harness_version: this.harnessVersion ?? this.d.store.getMeta("harness_version") ?? undefined,
      started_at: this.startedAt,
      elapsed_ms: this.now() - this.startedAt,
      last_seq: this.d.store.lastSeq(),
      halted: this.isHalted(),
      killed: this.d.store.getMeta("killed") === "1",
      captain_down: this.captainDown,
      tasks,
      tasks_active: active,
      findings: { verified, unverified, total: verified + unverified },
      approvals_pending: this.q<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE state='requested'")?.n ?? 0,
      escalations: { count: escalations.length, recent: escalations.slice(-5) },
      operator_interventions: events.filter((e) => e.role === "human").length,
      last_heartbeat: hb.length ? JSON.parse(hb[hb.length - 1].body).detail : null,
      next_action,
      recent_events: events.slice(-8).map((e) => ({ seq: e.seq, ts: e.ts, role: e.role, kind: e.kind, body: JSON.parse(e.body) as any })),
    };
  }

  adminStatus() {
    const events = this.d.store.events();
    return {
      run_id: this.runId,
      harness_version: this.harnessVersion ?? this.d.store.getMeta("harness_version") ?? undefined,
      started_at: this.startedAt,
      elapsed_ms: this.now() - this.startedAt,
      halted: this.isHalted(), killed: this.d.store.getMeta("killed") === "1", captain_down: this.captainDown,
      last_seq: this.d.store.lastSeq(),
      tasks: this.all("SELECT task_id, challenge, state, attempts, trips, assignee FROM tasks"),
      leases: this.all("SELECT task_id, role, state, expires_at FROM leases"),
      findings: this.all("SELECT id, challenge, state, role FROM findings"),
      approvals: this.all("SELECT seq, role, action, state FROM approvals"),
      escalations: events.filter((e) => e.kind === "escalation" || e.kind === "escalate").length,
      operator_interventions: events.filter((e) => e.role === "human").length,
      artifact_bytes: this.d.artifacts.totalBytes(),
    };
  }
}
