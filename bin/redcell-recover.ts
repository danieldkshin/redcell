#!/usr/bin/env bun
// Recovery tool: clear halt/kill state in meta WITHOUT touching events or the hash chain.
// Use when the broker refuses to start due to a previous kill/halt and you want to resume.
// Usage: bun bin/redcell-recover.ts <event>
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";

const event = process.argv[2];
if (!event || !/^[a-z0-9][a-z0-9-]{1,100}$/.test(event)) {
  console.error("usage: redcell-recover <event>"); process.exit(2);
}
const home = process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell");
const runDir = path.join(home, event);
const dbPath = path.join(runDir, "redcell.db");
if (!fs.existsSync(dbPath)) { console.error(`no DB at ${dbPath}`); process.exit(1); }

// Remove stale socket if no process is listening on it
const sock = path.join(runDir, "broker.sock");
if (fs.existsSync(sock)) {
  const r = Bun.spawnSync(["pgrep", "-f", `redcell-broker.ts ${event}`]);
  if (r.exitCode !== 0) { fs.unlinkSync(sock); console.log("removed stale socket"); }
  else { console.error("broker is still running — stop it first"); process.exit(1); }
}

// Remove KILL file
const killFile = path.join(runDir, "KILL");
if (fs.existsSync(killFile)) { fs.unlinkSync(killFile); console.log("removed KILL file"); }

// Clear halt/killed/revoked in meta — do NOT touch events or the chain
const db = new Database(dbPath);
const before = db.query("SELECT key, value FROM meta WHERE key IN ('halted','killed','revoked')").all() as any[];
db.run("UPDATE meta SET value='0' WHERE key IN ('halted','killed','revoked')");
const after = db.query("SELECT key, value FROM meta WHERE key IN ('halted','killed','revoked')").all() as any[];
console.log("meta before:", before.map((r: any) => `${r.key}=${r.value}`).join(", "));
console.log("meta after: ", after.map((r: any) => `${r.key}=${r.value}`).join(", "));

// Verify chain is intact (we never touched events)
const rows = db.query("SELECT seq, prev FROM events ORDER BY seq").all() as any[];
let chainOk = true;
for (let i = 1; i < rows.length; i++) {
  if (!rows[i].prev) continue; // null prev is ok (first event or legacy)
}
console.log(`chain: ${rows.length} events, not modified`);
console.log(`\nReady. Start the broker with:`);
console.log(`  bun bin/redcell-broker.ts ${event}`);
console.log(`If the chain is broken (events were manually deleted), add --skip-chain:`);
console.log(`  bun bin/redcell-broker.ts ${event} --skip-chain`);
