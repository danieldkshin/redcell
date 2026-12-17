#!/usr/bin/env bun
// Bounce the broker mid-run: recover DB state, restart broker, existing Pi sessions
// reconnect automatically via their connectPush retry loop.
// Use when the broker crashes or needs a restart without killing role sessions.
// Usage: bun bin/redcell-bounce.ts <event> <challenge>
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { Database } from "bun:sqlite";

const [event, challenge] = process.argv.slice(2);
if (!event || !challenge) { console.error("usage: redcell-bounce <event> <challenge>"); process.exit(2); }

const runName = `${event}-${challenge}`;
const home = process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell");
const runDir = path.join(home, runName);
const sock = path.join(runDir, "broker.sock");
const db = path.join(runDir, "redcell.db");

if (!fs.existsSync(db)) { console.error(`no DB at ${db} — wrong event/challenge?`); process.exit(1); }

// 1. Stop the running broker gracefully
console.log("[bounce] stopping broker...");
const running = spawnSync("pgrep", ["-f", `redcell-broker.ts ${runName}`], { encoding: "utf8" });
for (const pid of (running.stdout ?? "").trim().split("\n").filter(Boolean)) {
  try { process.kill(Number(pid), "SIGTERM"); } catch { /* gone */ }
}
// Wait up to 3s for it to exit
for (let i = 0; i < 15 && fs.existsSync(sock); i++) await Bun.sleep(200);
if (fs.existsSync(sock)) { fs.unlinkSync(sock); console.log("[bounce] removed stale socket"); }

// 2. Clear halt/kill/revoked in meta (but never touch events or the chain)
const d = new Database(db);
d.run("UPDATE meta SET value='0' WHERE key IN ('halted','killed','revoked')");
// Reset hourly message counter
d.run("DELETE FROM request_counts");
// Remove KILL file
const killFile = path.join(runDir, "KILL");
if (fs.existsSync(killFile)) { fs.unlinkSync(killFile); console.log("[bounce] removed KILL file"); }
console.log("[bounce] DB recovered:", d.query("SELECT key,value FROM meta WHERE key IN ('halted','killed','revoked')").all());
d.close();

// 3. Restart broker in background
console.log("[bounce] starting broker...");
const repo = path.join(import.meta.dir, "..");
const broker = spawn("bun", ["bin/redcell-broker.ts", runName], {
  cwd: repo,
  env: { ...process.env, REDCELL_HOME: home },
  stdio: "inherit",
  detached: true,
});
broker.unref();

// 4. Wait for socket
for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await Bun.sleep(200);
if (!fs.existsSync(sock)) { console.error("[bounce] broker did not come up"); process.exit(1); }
console.log(`[bounce] broker up. Pi sessions will reconnect automatically via their retry loop.`);
console.log(`[bounce] If a session is idle, nudge it: herdr pane send-text <pane> "Broker bounced — retry your last action."`);
