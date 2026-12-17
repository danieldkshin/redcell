#!/usr/bin/env bun
// Start the broker for one event. Usage: bun bin/redcell-broker.ts <event> [config.json]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { ArtifactStore } from "../src/artifacts";
import { Broker } from "../src/broker";
import { defaultConfig, mergeConfig } from "../src/config";
import { ConsoleNotifier, DockerExecutor } from "../src/docker";
import { verifyLaunchRecord, writeLaunchRecord } from "../src/launch";
import { startServers } from "../src/server";
import { Recall } from "../src/recall";
import { Store } from "../src/store";

const event = process.argv[2];
const skipChain = process.argv.includes("--skip-chain");
if (!event || !/^[a-z0-9][a-z0-9-]{1,100}$/.test(event)) { console.error("usage: redcell-broker <event> [config.json] [--skip-chain]  (event: lowercase letters, digits, dashes)"); process.exit(2); }
const home = process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell");
const runDir = path.join(home, event);
fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(runDir, "tokens"), { recursive: true, mode: 0o700 });
// Clean up a stale socket left by a crashed broker before binding a new one.
{ const sock = path.join(runDir, "broker.sock"); if (fs.existsSync(sock)) { try { fs.unlinkSync(sock); } catch { /* already gone */ } } }
const srcDir = path.join(import.meta.dir, "..", "src");

const cfgPath = process.argv[3] ?? path.join(runDir, "config.json");
const cfg = mergeConfig(defaultConfig(event), fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {});
const store = new Store(path.join(runDir, "redcell.db"), Date.now, path.join(runDir, "events.jsonl"));
const artifacts = new ArtifactStore(path.join(runDir, "artifacts"), store, () => cfg.secrets, cfg.artifactCapBytes);
const recall = new Recall(cfg.ctfDir, path.join(runDir, "recall.db"));
try { const r = recall.reindex(); console.error(`[redcell] recall index: ${r.indexed} writeups indexed, ${r.skipped} skipped`); } catch (e: any) { console.error("[redcell] recall index unavailable:", e?.message ?? e); }
const broker = new Broker({ store, artifacts, config: cfg, executor: new DockerExecutor(event), notifier: new ConsoleNotifier(), killFile: path.join(runDir, "KILL"), recall });

const fresh = !fs.existsSync(path.join(runDir, "launch.json"));
if (fresh) {
  writeLaunchRecord(runDir, srcDir, cfg, Date.now());
  const tokens = broker.issueTokens();
  for (const [role, t] of Object.entries(tokens)) fs.writeFileSync(path.join(runDir, "tokens", role), t, { mode: 0o600 });
} else {
  // Verify pinned code and config only if Pi role sessions are actively running.
  const anyRoleRunning = cfg.roles.some((r) => {
    const work = path.join(runDir, "work", r.role);
    return spawnSync("pgrep", ["-f", work], { encoding: "utf8" }).status === 0;
  });
  if (anyRoleRunning) verifyLaunchRecord(runDir, srcDir, cfg);
  // Re-issue tokens if they were wiped (e.g. by a recover run) but token files still exist.
  const tokenHashes = JSON.parse((broker as any).d.store.getMeta("token_hashes") ?? "{}");
  if (Object.keys(tokenHashes).length === 0) {
    console.error("[redcell] token_hashes empty — re-issuing tokens");
    const tokens = broker.issueTokens();
    for (const [role, t] of Object.entries(tokens)) fs.writeFileSync(path.join(runDir, "tokens", role), t, { mode: 0o600 });
  }
  const n = broker.recover();
  if (n) console.error(`[redcell] recovered: ${n} dispatch(es) marked uncertain`);
}
const adminPath = path.join(runDir, "admin.token");
if (!fs.existsSync(adminPath)) fs.writeFileSync(adminPath, randomBytes(24).toString("hex"), { mode: 0o600 });
const chain = store.verifyChain();
if (!chain.ok) {
  if (skipChain) { console.error(`[redcell] WARNING: event chain broken at seq ${chain.seq} (${chain.reason}) — skipping check (--skip-chain)`); }
  else { console.error("event chain broken at seq", chain.seq, chain.reason); console.error("tip: run  bun bin/redcell-recover.ts " + event + "  then restart with --skip-chain"); process.exit(1); }
}

startServers(broker, { sock: path.join(runDir, "broker.sock"), adminSock: path.join(runDir, "admin.sock"), adminToken: fs.readFileSync(adminPath, "utf8").trim() });
console.error(`[redcell] broker up for ${event}; run dir ${runDir}`);
