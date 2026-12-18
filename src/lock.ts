// Single-writer run lock and stale-run detection for a redcell run directory.
import * as fs from "node:fs";
import * as path from "node:path";

export interface RunLock { pid: number; run_id: string; started_at: number }

export function lockPath(runDir: string): string {
  return path.join(runDir, "broker.lock");
}

export function readRunLock(runDir: string): RunLock | null {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath(runDir), "utf8"));
    if (typeof raw?.pid === "number" && typeof raw?.run_id === "string") return raw as RunLock;
  } catch { /* missing or corrupt lock */ }
  return null;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e: any) { return e?.code === "EPERM"; }
}

/** True when a lock exists and its recorded process is still alive. */
export function hasLiveBroker(runDir: string): boolean {
  const l = readRunLock(runDir);
  return !!l && isPidAlive(l.pid);
}

/** Acquire the single-writer lock for a run dir. A stale (dead) lock is replaced and reported. */
export function acquireRunLock(runDir: string, runId: string): { stale: boolean; release: () => void } {
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const lp = lockPath(runDir);
  let stale = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lp, "wx", 0o600);
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, run_id: runId, started_at: Date.now() } satisfies RunLock)); }
      finally { fs.closeSync(fd); }
      return {
        stale,
        release() {
          const cur = readRunLock(runDir);
          if (cur && cur.run_id === runId && cur.pid === process.pid) {
            try { fs.unlinkSync(lp); } catch { /* already gone */ }
          }
        },
      };
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      const cur = readRunLock(runDir);
      if (cur && isPidAlive(cur.pid)) throw new Error(`broker already running for ${runDir} (pid ${cur.pid})`);
      stale = true;
      try { fs.unlinkSync(lp); } catch { /* raced */ }
    }
  }
  throw new Error(`could not acquire broker lock for ${runDir}`);
}
