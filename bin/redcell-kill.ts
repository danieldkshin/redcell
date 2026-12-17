#!/usr/bin/env bun
// Out-of-band kill. Host-only: never expose to a model. Usage: bun bin/redcell-kill.ts <event>
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { request } from "../src/server";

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
  // fall back to stopping containers directly
  try {
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=redcell=${event}`], { encoding: "utf8" }).split("\n").filter(Boolean);
    for (const id of ids) execFileSync("docker", ["rm", "-f", id]);
    report.containers_removed = ids;
  } catch (e2: any) { report.docker_error = String(e2?.message ?? e2); }
}
console.log(JSON.stringify(report, null, 2));
