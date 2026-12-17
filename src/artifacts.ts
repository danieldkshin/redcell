import * as fs from "node:fs";
import * as path from "node:path";
import { sha256 } from "./hash";
import type { Store } from "./store";

export const REDACTION_MARK = "[REDACTED]";
export const DISPLAY_LIMIT = 8192;

/** Exact-string scrub of our own secrets only. Target/challenge data is never touched. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join(REDACTION_MARK);
  return out;
}

export class CapReached extends Error {}

export class ArtifactStore {
  constructor(private dir: string, private store: Store, private secrets: () => string[], private capBytes: number) {
    fs.mkdirSync(path.join(dir, "raw"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, "redacted"), { recursive: true, mode: 0o700 });
  }

  totalBytes(): number {
    return (this.store.db.query("SELECT COALESCE(SUM(size),0) AS s FROM artifacts").get() as { s: number }).s;
  }

  /** Capture bytes produced by the broker. Content-addressed; agents never call this. */
  put(data: Uint8Array | string, meta: { task_id: string; challenge: string; role: string }): string {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const hash = sha256(bytes);
    const known = this.store.db.query("SELECT 1 FROM artifacts WHERE hash=?").get(hash);
    if (known) return hash;
    if (this.totalBytes() + bytes.length > this.capBytes) throw new CapReached(`artifact cap ${this.capBytes} bytes reached`);
    fs.writeFileSync(path.join(this.dir, "raw", hash), bytes, { mode: 0o600 });
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    fs.writeFileSync(path.join(this.dir, "redacted", hash), redact(text, this.secrets()), { mode: 0o600 });
    this.store.db.query("INSERT INTO artifacts(hash,size,ts,task_id,challenge,role) VALUES(?,?,?,?,?,?)")
      .run(hash, bytes.length, this.store.now(), meta.task_id, meta.challenge, meta.role);
    return hash;
  }

  exists(hash: string): boolean {
    return !!this.store.db.query("SELECT 1 FROM artifacts WHERE hash=?").get(hash);
  }

  /** Validators read raw. */
  getRaw(hash: string): Uint8Array {
    if (!/^[0-9a-f]{64}$/.test(hash) || !this.exists(hash)) throw new Error("unknown artifact");
    return fs.readFileSync(path.join(this.dir, "raw", hash));
  }

  /** Roles, checkpoints and the scribe read the redacted copy. Truncation is visible, never silent. */
  getRedacted(hash: string, limit = DISPLAY_LIMIT): { text: string; truncated: boolean; size: number } {
    if (!/^[0-9a-f]{64}$/.test(hash) || !this.exists(hash)) throw new Error("unknown artifact");
    const full = fs.readFileSync(path.join(this.dir, "redacted", hash), "utf8");
    if (full.length <= limit) return { text: full, truncated: false, size: full.length };
    return { text: full.slice(0, limit) + `\n[TRUNCATED for display: ${full.length - limit} more chars retained in the artifact store]`, truncated: true, size: full.length };
  }
}
