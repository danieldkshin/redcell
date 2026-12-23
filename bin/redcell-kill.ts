#!/usr/bin/env bun
// Out-of-band kill. Host-only: never expose to a model. Usage: bun bin/redcell-kill.ts <event>
// Order: kick file (authoritative halt) -> admin socket kill (revoke tokens/halt/record kill/stop containers)
// -> reap role Pi processes + tail + broker, preserving DB/events/artifacts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { request } from "../src/server";
import { readRunLock } from "../src/lock";
import { Store } from "../src/store";

const event = process.argv[2];
if (!event) { console.error("usage: redcell-kill <event>"); process.exit(2); }
const runDir = path.join(process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell"), event);
fs.mkdirSync(runDir, { recursive: true });
fs.writeFileSync(path.join(runDir, "KILL"), new Date().toISOString()); // picked up by the broker even if the socket is unreachable

let report: any = { via: "kill-file" };
try {
  const token = fs.readFileSync(path.join(runDir, "admin.token"), "utf8").trim();
  const r = await request(path.join(runDir, "admin.sock"), { token, op: "kill", args: { by: "redcell-kill" } }, 60_000);
  report = { via: "admin-socket", ...r };
} catch (e: any) {
  report.admin_error = String(e?.message ?? e);
  try {
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=redcell=${event}`], { encoding: "utf8" }).split("\n").filter(Boolean);
    for (const id of ids) execFileSync("docker", ["rm", "-f", id]);
    report.containers_removed = ids;
  } catch (e2: any) { report.docker_error = String(e2?.message ?? e2); }
  // Preserve an authoritative kill record even when the broker/socket is unreachable.
  try {
    const store = new Store(path.join(runDir, "redcell.db"), Date.now, path.join(runDir, "events.jsonl"));
    if (store.getMeta("killed") !== "1") {
      store.tx(() => {
        store.setMeta("halted", "1");
        store.setMeta("killed", "1");
        store.setMeta("revoked", "1");
        store.setMeta("token_hashes", "{}");
        store.append({ role: "broker", model: "broker", challenge: "none", kind: "kill", body: { by: "redcell-kill-fallback", detail: report } });
      });
      report.fallback_kill_recorded = true;
    }
    store.close();
  } catch (e3: any) { report.fallback_record_error = String(e3?.message ?? e3); }
}

const terminated: number[] = [];
const killPid = (pid: number) => { try { process.kill(pid, "SIGTERM"); terminated.push(pid); } catch { /* gone */ } };
// Reap role omp (and legacy Pi) processes whose cwd is under this run dir.
const lsofOut = spawnSync("lsof", ["-c", "pi", "-c", "omp", "-c", "bun", "-d", "cwd"], { encoding: "utf8" }).stdout ?? "";
for (const line of lsofOut.split("\n")) {
  if (line.includes(runDir + "/") || line.includes(runDir + " ")) {
    const pid = Number(line.trim().split(/\s+/)[1]);
    if (pid > 0) killPid(pid);
  }
}
// Reap the live tail watcher for this event.
const tail = spawnSync("pgrep", ["-f", `redcell-tail.ts ${event}`], { encoding: "utf8" });
for (const pid of (tail.stdout ?? "").trim().split("\n").filter(Boolean)) killPid(Number(pid));
// Stop the broker process itself after it has recorded the kill. Lock/sockets are cleaned on exit.
const lock = readRunLock(runDir);
if (lock?.pid) killPid(lock.pid);
if (terminated.length) await Bun.sleep(400);
report.reaped_pids = terminated;
console.log(JSON.stringify(report, null, 2));
