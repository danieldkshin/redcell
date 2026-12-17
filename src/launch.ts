import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "./config";
import { canonical, sha256 } from "./hash";

const PINNED = ["validators.ts", "validator-worker.ts", "kinds.ts"];

export interface LaunchRecord { started_at: number; event: string; config_sha256: string; pinned: Record<string, string>; allowlist_sha256: string }

function pinnedHashes(srcDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of PINNED) out[f] = sha256(fs.readFileSync(path.join(srcDir, f)));
  return out;
}

/** Written once at launch. Validator code, the kind schema and the config are hash-pinned here. */
export function writeLaunchRecord(runDir: string, srcDir: string, cfg: Config, startedAt: number): LaunchRecord {
  const rec: LaunchRecord = {
    started_at: startedAt, event: cfg.event, config_sha256: sha256(canonical(cfg)),
    pinned: pinnedHashes(srcDir), allowlist_sha256: sha256(canonical([...cfg.allowlist].sort())),
  };
  fs.writeFileSync(path.join(runDir, "launch.json"), JSON.stringify(rec, null, 2), { mode: 0o600 });
  return rec;
}

/** Fail closed: refuse to start if pinned code or config differs from the launch record. */
export function verifyLaunchRecord(runDir: string, srcDir: string, cfg: Config): void {
  const rec = JSON.parse(fs.readFileSync(path.join(runDir, "launch.json"), "utf8")) as LaunchRecord;
  const now = pinnedHashes(srcDir);
  for (const f of PINNED) if (now[f] !== rec.pinned[f]) throw new Error(`launch record mismatch: ${f} changed since launch`);
  if (sha256(canonical(cfg)) !== rec.config_sha256) throw new Error("launch record mismatch: config changed since launch");
}
