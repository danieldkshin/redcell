#!/usr/bin/env bun
// Start the broker for one event. Usage: bun bin/redcell-broker.ts <event> [config.json]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
if (!event || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(event)) { console.error("usage: redcell-broker <event> [config.json]  (event: lowercase letters, digits, dashes)"); process.exit(2); }
const home = process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell");
const runDir = path.join(home, event);
fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(runDir, "tokens"), { recursive: true, mode: 0o700 });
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
  verifyLaunchRecord(runDir, srcDir, cfg); // fail closed if pinned code or config changed
  const n = broker.recover();
  if (n) console.error(`[redcell] recovered: ${n} dispatch(es) marked uncertain`);
}
const adminPath = path.join(runDir, "admin.token");
if (!fs.existsSync(adminPath)) fs.writeFileSync(adminPath, randomBytes(24).toString("hex"), { mode: 0o600 });
const chain = store.verifyChain();
if (!chain.ok) { console.error("event chain broken at seq", chain.seq, chain.reason); process.exit(1); }

startServers(broker, { sock: path.join(runDir, "broker.sock"), adminSock: path.join(runDir, "admin.sock"), adminToken: fs.readFileSync(adminPath, "utf8").trim() });
console.error(`[redcell] broker up for ${event}; run dir ${runDir}`);
