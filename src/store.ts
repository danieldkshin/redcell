import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { canonical, sha256 } from "./hash";
import { SCHEMA_VERSION } from "./kinds";

export interface EventRow {
  seq: number; v: number; ts: number; prev: string; hash: string;
  role: string; model: string; challenge: string; kind: string; body: string;
}
export interface NewEvent { role: string; model: string; challenge: string; kind: string; body: Record<string, unknown> }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY, v INTEGER NOT NULL, ts INTEGER NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL,
  role TEXT NOT NULL, model TEXT NOT NULL, challenge TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(
  task_id TEXT PRIMARY KEY, challenge TEXT NOT NULL, goal TEXT NOT NULL, assignee TEXT NOT NULL,
  state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, trips INTEGER NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS leases(
  task_id TEXT PRIMARY KEY, role TEXT NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS findings(
  id INTEGER PRIMARY KEY, challenge TEXT NOT NULL, state TEXT NOT NULL, role TEXT NOT NULL, claim TEXT NOT NULL, evidence TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals(
  seq INTEGER PRIMARY KEY, role TEXT NOT NULL, task_id TEXT NOT NULL, request_hash TEXT NOT NULL, action TEXT NOT NULL,
  state TEXT NOT NULL, expires_at INTEGER NOT NULL, kind TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS artifacts(
  hash TEXT PRIMARY KEY, size INTEGER NOT NULL, ts INTEGER NOT NULL, task_id TEXT NOT NULL, challenge TEXT NOT NULL, role TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS dispatches(
  dispatch_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS task_evidence(task_id TEXT NOT NULL, artifact TEXT NOT NULL, PRIMARY KEY(task_id, artifact));
CREATE TABLE IF NOT EXISTS request_counts(task_id TEXT NOT NULL, request_hash TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(task_id, request_hash));
CREATE TABLE IF NOT EXISTS msg_log(ts INTEGER NOT NULL, role TEXT NOT NULL);
`;

export class Store {
  db: Database;
  constructor(public path: string, public now: () => number = Date.now, public jsonlPath?: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec(SCHEMA);
    // Additive finding epistemics metadata (migrate old DBs in place).
    const cols = new Set((this.db.query("PRAGMA table_info(findings)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of [["confidence", "TEXT"], ["counterevidence", "TEXT"], ["severity_change_conditions", "TEXT"], ["confidence_rationale", "TEXT"]] as const) {
      if (!cols.has(name)) this.db.exec(`ALTER TABLE findings ADD COLUMN ${name} ${type}`);
    }
  }

  getMeta(key: string): string | null {
    const r = this.db.query("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | null;
    return r ? r.value : null;
  }
  setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }
  deleteMeta(key: string): void {
    this.db.query("DELETE FROM meta WHERE key=?").run(key);
  }

  /** Append one event. Must run inside a transaction when combined with state updates. */
  append(e: NewEvent): number {
    const last = this.db.query("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get() as { seq: number; hash: string } | null;
    const seq = (last?.seq ?? 0) + 1;
    const prev = last?.hash ?? "genesis";
    const ts = this.now();
    const hash = sha256(canonical({ v: SCHEMA_VERSION, seq, ts, prev, role: e.role, model: e.model, challenge: e.challenge, kind: e.kind, body: e.body }));
    const body = canonical(e.body);
    this.db.query("INSERT INTO events(seq,v,ts,prev,hash,role,model,challenge,kind,body) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(seq, SCHEMA_VERSION, ts, prev, hash, e.role, e.model, e.challenge, e.kind, body);
    if (this.jsonlPath) this.pendingJsonl.push({ seq, v: SCHEMA_VERSION, ts, prev, hash, role: e.role, model: e.model, challenge: e.challenge, kind: e.kind, body: e.body });
    return seq;
  }
  private pendingJsonl: unknown[] = [];

  /** Atomic unit: state updates + events. Flushes the derived JSONL after commit. */
  tx<T>(fn: () => T): T {
    this.pendingJsonl = [];
    let r: T;
    try { r = this.db.transaction(fn)(); } catch (e) { this.pendingJsonl = []; throw e; }
    this.flushJsonl();
    return r;
  }
  flushJsonl(): void {
    if (!this.jsonlPath || this.pendingJsonl.length === 0) { this.pendingJsonl = []; return; }
    try { fs.appendFileSync(this.jsonlPath, this.pendingJsonl.map((x) => JSON.stringify(x)).join("\n") + "\n"); } catch { /* derived file; DB is authoritative */ }
    this.pendingJsonl = [];
  }

  events(from = 1, to = Number.MAX_SAFE_INTEGER): EventRow[] {
    return this.db.query("SELECT * FROM events WHERE seq BETWEEN ? AND ? ORDER BY seq").all(from, to) as EventRow[];
  }
  lastSeq(): number {
    return (this.db.query("SELECT COALESCE(MAX(seq),0) AS s FROM events").get() as { s: number }).s;
  }

  /** Recompute the whole hash chain. Returns the first bad seq, or null when intact. */
  verifyChain(): { ok: true } | { ok: false; seq: number; reason: string } {
    let prev = "genesis";
    for (const e of this.events()) {
      if (e.prev !== prev) return { ok: false, seq: e.seq, reason: "prev mismatch" };
      const h = sha256(canonical({ v: e.v, seq: e.seq, ts: e.ts, prev: e.prev, role: e.role, model: e.model, challenge: e.challenge, kind: e.kind, body: JSON.parse(e.body) }));
      if (h !== e.hash) return { ok: false, seq: e.seq, reason: "hash mismatch" };
      prev = e.hash;
    }
    return { ok: true };
  }

  /** Rebuild the JSONL export from the authoritative DB. */
  exportJsonl(outPath: string): number {
    const rows = this.events();
    fs.writeFileSync(outPath, rows.map((e) => JSON.stringify({ ...e, body: JSON.parse(e.body) })).join("\n") + (rows.length ? "\n" : ""));
    return rows.length;
  }

  close(): void { this.db.close(); }
}
