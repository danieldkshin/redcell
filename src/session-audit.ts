// Read-only post-run/post-kill audit helpers for archived runs.
// Operates directly on the run dir or its `_versions/<ts>` archive without needing a live broker.
import * as fs from "node:fs";
import * as path from "node:path";
import { Store } from "./store";

export interface RunProvenance { runDir: string; runId?: string; archive?: string; events: number; artifacts: number }

export function resolveLatestRunDir(runDir: string): { dir: string; archive?: string } {
  const versions = path.join(runDir, "_versions");
  if (!fs.existsSync(path.join(runDir, "redcell.db")) && fs.existsSync(versions)) {
    const dirs = fs.readdirSync(versions, { withFileTypes: true }).filter((d) => d.isDirectory()).sort((a, b) => b.name.localeCompare(a.name));
    for (const d of dirs) {
      const dir = path.join(versions, d.name);
      if (fs.existsSync(path.join(dir, "redcell.db"))) return { dir, archive: d.name };
    }
  }
  return { dir: runDir };
}

export function inspectRun(runDir: string): RunProvenance {
  const { dir, archive } = resolveLatestRunDir(runDir);
  const dbPath = path.join(dir, "redcell.db");
  if (!fs.existsSync(dbPath)) return { runDir: dir, archive, events: 0, artifacts: 0 };
  const store = new Store(dbPath);
  try {
    return {
      runDir: dir,
      archive,
      runId: store.getMeta("run_id") ?? undefined,
      events: store.lastSeq(),
      artifacts: (store.db.query("SELECT COUNT(*) AS n FROM artifacts").get() as { n: number }).n,
    };
  } finally { store.close(); }
}
