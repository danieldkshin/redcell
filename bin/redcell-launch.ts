#!/usr/bin/env bun
// Start the broker and the four Pi roles in the Herdr "Redcell" workspace panes.
// Usage: bun bin/redcell-launch.ts <event> [--dry-run] [--workspace Redcell]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { sandboxUp, proxyUp, sandboxDown, DEFAULT_IMAGE } from "../src/sandbox";
import type { Destination } from "../src/proxy";

const args = process.argv.slice(2);
const event = args.find((a) => !a.startsWith("--"));
const dry = args.includes("--dry-run");
const wsName = args.includes("--workspace") ? args[args.indexOf("--workspace") + 1] : "Redcell";
if (!event || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(event)) { console.error("usage: redcell-launch <event> [--dry-run] [--workspace Redcell]"); process.exit(2); }

const repo = path.join(import.meta.dir, "..");
const home = process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell");
const runDir = path.join(home, event);
// Default: local Strata model (no frontier cyber-safeguard refusals). Override per role via REDCELL_MODEL_*.
const LOCAL = "strata/local";
const MODELS: Record<string, string> = {
  captain: process.env.REDCELL_MODEL_CAPTAIN ?? LOCAL,
  "specialist-1": process.env.REDCELL_MODEL_SPECIALIST ?? LOCAL,
  "specialist-2": process.env.REDCELL_MODEL_SPECIALIST ?? LOCAL,
  scribe: process.env.REDCELL_MODEL_SCRIBE ?? LOCAL,
};
const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

function roleCommand(role: string): string {
  const piDir = path.join(runDir, "pi", role);
  const work = path.join(runDir, "work", role);
  fs.mkdirSync(piDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  // Throwaway Pi home per role: model definitions only (apiKey entries are commands that read the existing token file), no packages, no extensions.
  const models = path.join(os.homedir(), ".pi", "agent", "models.json");
  if (fs.existsSync(models)) fs.copyFileSync(models, path.join(piDir, "models.json"));
  fs.writeFileSync(path.join(piDir, "settings.json"), JSON.stringify({ quietStartup: "header" }));
  fs.writeFileSync(path.join(piDir, "auth.json"), "{}", { mode: 0o600 });
  const env = [
    `REDCELL_ROLE=${role}`, `REDCELL_SOCK=${q(path.join(runDir, "broker.sock"))}`,
    `REDCELL_TOKEN_FILE=${q(path.join(runDir, "tokens", role))}`, `PI_CODING_AGENT_DIR=${q(piDir)}`,
  ].join(" ");
  const names = role.startsWith("specialist") ? "redcell_*,sandbox_exec" : "redcell_*";
  return `cd ${q(work)} && ${env} pi -ne -nc -ns -np --no-session --model ${MODELS[role]} --tools ${q(names)} -e ${q(path.join(repo, "extension", "redcell.ts"))}`;
}

const herdr = (a: string[]) => JSON.parse(execFileSync("herdr", a, { encoding: "utf8" }));
function panes(): Record<string, string> {
  const ws = herdr(["workspace", "list"]).result.workspaces.find((w: any) => w.label === wsName);
  if (!ws) throw new Error(`no Herdr workspace named ${wsName}`);
  const out: Record<string, string> = {};
  for (const p of herdr(["pane", "list"]).result.panes) if (p.workspace_id === ws.workspace_id && p.label) out[p.label] = p.pane_id;
  return out;
}

// Record the real role models in the config so the writeup's AI-orchestration appendix is true.
{
  const cfgFile = path.join(runDir, "config.json");
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const cur = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
  if (!dry && !fs.existsSync(path.join(runDir, "launch.json"))) {
    cur.roles = Object.entries(MODELS).map(([role, model]) => ({ role, model }));
    fs.writeFileSync(cfgFile, JSON.stringify(cur, null, 2), { mode: 0o600 });
  }
}
const brokerCmd = `cd ${q(repo)} && REDCELL_HOME=${q(home)} bun bin/redcell-broker.ts ${event}`;
const feedCmd = `cd ${q(repo)} && REDCELL_HOME=${q(home)} bun bin/redcell-tail.ts ${event}`;
const operatorCmd = [
  `cd ${q(repo)}`,
  `export REDCELL_HOME=${q(home)}`,
  `echo '== operator =='`,
  `echo 'status:   bun bin/redcell-human.ts ${event} status'`,
  `echo 'approve:  bun bin/redcell-human.ts ${event} approve <seq> [reason]'`,
  `echo 'reject:   bun bin/redcell-human.ts ${event} reject <seq> [reason]'`,
  `echo 'promote:  bun bin/redcell-human.ts ${event} promote <finding-id> <reason>'`,
  `echo 'kill:     bun bin/redcell-kill.ts ${event}'`,
  `bash`,
].join(" && ");

if (dry) {
  console.log("DRY RUN (nothing started)\n");
  console.log("broker-log:", brokerCmd);
  console.log("control:", feedCmd);
  console.log("operator:", operatorCmd);
  for (const r of Object.keys(MODELS)) console.log(`${r}: ${roleCommand(r)}`);
  process.exit(0);
}

const p = panes();
for (const need of ["broker-log", "control", "operator", ...Object.keys(MODELS)]) if (!p[need]) throw new Error(`Herdr pane "${need}" not found in ${wsName}`);
const run = (label: string, cmd: string) => { execFileSync("herdr", ["pane", "run", p[label], cmd]); };
// Kill any stale Pi processes from a previous run before starting new ones.
// herdr pane run does not kill old Pi processes — they stay alive and intercept the new command.
{ const r = spawnSync("pgrep", ["-f", runDir], { encoding: "utf8" }); for (const pid of (r.stdout ?? "").trim().split("\n").filter(Boolean)) { try { process.kill(Number(pid), "SIGTERM"); } catch { /* already gone */ } } }
await Bun.sleep(500); // let them exit before starting new ones
run("broker-log", brokerCmd);
const sock = path.join(runDir, "broker.sock");
for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await Bun.sleep(200);
if (!fs.existsSync(sock)) throw new Error("broker did not come up; check the broker-log pane");

// Start sandboxes + proxy before Pi sessions so specialists never hit "No such container".
{
  const cfgFile = path.join(runDir, "config.json");
  const cfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
  const allowlist: Destination[] = Array.isArray(cfg.allowlist) ? cfg.allowlist : [];
  sandboxDown(event); // clean up any stale containers from a previous run
  if (allowlist.length) {
    proxyUp(event, allowlist);
    sandboxUp(event, ["specialist-1", "specialist-2"], DEFAULT_IMAGE, true);
  } else {
    sandboxUp(event, ["specialist-1", "specialist-2"], DEFAULT_IMAGE, false);
  }
  // Wait until both specialist containers are running (up to 15 s).
  for (let i = 0; i < 30; i++) {
    const r = spawnSync("docker", ["ps", "-q", "--filter", `label=redcell=${event}`, "--filter", "name=specialist", "--filter", "status=running"], { encoding: "utf8" });
    if ((r.stdout ?? "").trim().split("\n").filter(Boolean).length >= 2) break;
    await Bun.sleep(500);
  }
  console.log("sandboxes ready");
}

run("control", feedCmd);
run("operator", operatorCmd);
for (const r of Object.keys(MODELS)) run(r, roleCommand(r));
console.log(`launched ${event}. Kill: bun ${path.join(repo, "bin", "redcell-kill.ts")} ${event}`);
console.log(`operator:  bun ${path.join(repo, "bin", "redcell-human.ts")} ${event} status|approve|reject|promote`);
