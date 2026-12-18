#!/usr/bin/env bun
// Start the broker and the four Pi roles in the Herdr "Redcell" workspace panes.
// Usage: bun bin/redcell-launch.ts <event> <challenge> [--dry-run] [--workspace Redcell] [--keep-operator]
// Each challenge gets a fresh isolated run dir: ~/.redcell/<event>-<challenge>/
// Broker-managed role sessions are fresh and run-scoped under the run dir; standing
// operator-managed team sessions live in ~/Documents/redcell/sessions/<role>/.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sandboxUp, proxyUp, sandboxDown, DEFAULT_IMAGE } from "../src/sandbox";
import type { Destination } from "../src/proxy";
import { defaultConfig, mergeConfig, preflightBriefIssues } from "../src/config";
import { readLaunchRecord } from "../src/launch";
import { hasLiveBroker } from "../src/lock";
import { harnessVersion } from "../src/harness";

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith("--"));
const dry = args.includes("--dry-run");
const keepOperator = args.includes("--keep-operator") || process.env.REDCELL_KEEP_OPERATOR === "1";
const wsName = args.includes("--workspace") ? args[args.indexOf("--workspace") + 1] : "Redcell";
const event = positional[0];
const challenge = positional[1];
if (!event || !/^[a-z0-9][a-z0-9-]{1,100}$/.test(event)) { console.error("usage: redcell-launch <event> <challenge> [--dry-run] [--workspace Redcell] [--keep-operator]"); process.exit(2); }
if (!challenge || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(challenge)) { console.error("usage: redcell-launch <event> <challenge> [--dry-run] [--workspace Redcell] [--keep-operator]"); process.exit(2); }

const runName = `${event}-${challenge}`;
const repo = path.join(import.meta.dir, "..");
const home = process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell");
const runDir = path.join(home, runName);
const LOCAL = "strata/local";
const MODELS: Record<string, string> = {
  captain: process.env.REDCELL_MODEL_CAPTAIN ?? LOCAL,
  "specialist-1": process.env.REDCELL_MODEL_SPECIALIST ?? LOCAL,
  "specialist-2": process.env.REDCELL_MODEL_SPECIALIST ?? LOCAL,
  scribe: process.env.REDCELL_MODEL_SCRIBE ?? LOCAL,
};
const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
let runId = "dry-run";

function roleCommand(role: string): string {
  const piDir = path.join(runDir, "pi", role);
  const work = path.join(runDir, "work", role);
  fs.mkdirSync(piDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  // Throwaway Pi home per role: model definitions only, no packages, no AGENTS.md.
  const models = path.join(os.homedir(), ".pi", "agent", "models.json");
  if (fs.existsSync(models)) fs.copyFileSync(models, path.join(piDir, "models.json"));
  const statusbarSrc = path.join(os.homedir(), ".pi", "agent", "extensions", "statusbar.ts");
  const statusbarDst = path.join(piDir, "statusbar.ts");
  if (fs.existsSync(statusbarSrc)) fs.copyFileSync(statusbarSrc, statusbarDst);
  fs.writeFileSync(path.join(piDir, "settings.json"), JSON.stringify({ quietStartup: "header" }));
  fs.writeFileSync(path.join(piDir, "auth.json"), "{}", { mode: 0o600 });
  const env = [
    `REDCELL_ROLE=${role}`, `REDCELL_RUN_ID=${q(runId)}`, `REDCELL_SOCK=${q(path.join(runDir, "broker.sock"))}`,
    `REDCELL_TOKEN_FILE=${q(path.join(runDir, "tokens", role))}`, `PI_CODING_AGENT_DIR=${q(piDir)}`,
  ].join(" ");
  const names = role.startsWith("specialist") ? "redcell_*,sandbox_exec" : "redcell_*";
  const statusbarFlag = fs.existsSync(statusbarDst) ? ` -e ${q(statusbarDst)}` : "";
  // Fresh per-run role sessions: context is rebuilt from the broker checkpoint; transcripts archive with the run.
  const sessionDir = path.join(runDir, "sessions", role);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const hasSession = fs.readdirSync(sessionDir).some((f) => f.endsWith(".jsonl"));
  const sessionFlags = `--session-dir ${q(sessionDir)}${hasSession ? " -c" : ""}`;
  return `cd ${q(work)} && ${env} pi -ne -nc -ns -np --model ${q(MODELS[role])} ${sessionFlags} --name ${q(role)} --tools ${q(names)} -e ${q(path.join(repo, "extension", "redcell.ts"))}${statusbarFlag}`;
}

const herdr = (a: string[]) => JSON.parse(execFileSync("herdr", a, { encoding: "utf8" }));
function panes(): Record<string, string> {
  const ws = herdr(["workspace", "list"]).result.workspaces.find((w: any) => w.label === wsName);
  if (!ws) throw new Error(`no Herdr workspace named ${wsName}`);
  const out: Record<string, string> = {};
  for (const p of herdr(["pane", "list"]).result.panes) if (p.workspace_id === ws.workspace_id && p.label) out[p.label] = p.pane_id;
  return out;
}

{
  const cfgFile = path.join(runDir, "config.json");
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });

  if (!dry) {
    const eventsFile = path.join(runDir, "events.jsonl");
    const dbFile = path.join(runDir, "redcell.db");
    if (fs.existsSync(eventsFile) || fs.existsSync(dbFile)) {
      let wasKilled = false;
      if (fs.existsSync(eventsFile)) {
        const lines = fs.readFileSync(eventsFile, "utf8").trim().split("\n").filter(Boolean);
        if (lines.length > 0) {
          try { const last = JSON.parse(lines[lines.length - 1]); wasKilled = last.kind === "kill"; } catch { /* */ }
        }
      }
      const staleCrash = !wasKilled && !hasLiveBroker(runDir);
      if (wasKilled || staleCrash) {
        const savedConfig = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, "utf8") : null;
        const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const versionDir = path.join(runDir, "_versions", ts);
        fs.mkdirSync(versionDir, { recursive: true, mode: 0o700 });
        for (const item of fs.readdirSync(runDir)) {
          if (item === "_versions" || item === "config.json") continue;
          fs.renameSync(path.join(runDir, item), path.join(versionDir, item));
        }
        // Archive any leftover legacy run-scoped sessions folder outside the run dir.
        const legacySessionDir = path.join(repo, "sessions", runName);
        if (fs.existsSync(legacySessionDir) && fs.statSync(legacySessionDir).isDirectory()) {
          const legacyArchive = path.join(versionDir, "legacy-sessions");
          fs.cpSync(legacySessionDir, legacyArchive, { recursive: true });
          fs.rmSync(legacySessionDir, { recursive: true, force: true });
          console.log(`[redcell] archived legacy run-scoped sessions to _versions/${ts}/legacy-sessions`);
        }
        if (savedConfig) fs.writeFileSync(cfgFile, savedConfig, { mode: 0o600 });
        console.log(`[redcell] previous ${staleCrash ? "stale/crashed" : "killed"} run archived to _versions/${ts}, preserved config.json`);
      }
    }
  }

  const killFile = path.join(runDir, "KILL");
  if (fs.existsSync(killFile)) fs.unlinkSync(killFile);
  const launch = readLaunchRecord(runDir);
  const legacyLaunch = !!launch && !launch.run_id;
  runId = launch?.run_id ?? randomUUID();
  const cur = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
  if (!dry && (!launch || legacyLaunch)) {
    if (!cur.event) cur.event = event;
    if (!cur.challenge) cur.challenge = challenge;
    if (process.env.REDCELL_CTF_DIR && !cur.ctfDir) cur.ctfDir = process.env.REDCELL_CTF_DIR;
    cur.roles = Object.entries(MODELS).map(([role, model]) => ({ role, model }));
    // Version the operator brief per run; keep older text explicitly historical.
    if (cur.briefRunId && cur.briefRunId !== runId && cur.taskDescription) {
      cur.briefHistory = [...(cur.briefHistory ?? []), { run_id: cur.briefRunId, text: cur.taskDescription, archived_at: Date.now() }].slice(-10);
    }
    cur.briefVersion = (Number(cur.briefVersion) || 0) + (cur.briefRunId && cur.briefRunId !== runId ? 1 : 0);
    if (!cur.briefRunId || cur.briefRunId !== runId) cur.briefVersion = Math.max(1, Number(cur.briefVersion) || 1);
    cur.briefRunId = runId;
    cur.runId = runId;
    cur.harnessVersion = harnessVersion(repo);
    cur.firstLaunchedAt = cur.firstLaunchedAt ?? Date.now();
    fs.writeFileSync(cfgFile, JSON.stringify(cur, null, 2), { mode: 0o600 });
  }
}

// Preflight gate: refuse to spend model/API budget on an incomplete brief or unreadable media.
{
  const cfgFile = path.join(runDir, "config.json");
  const checkCfg = mergeConfig(defaultConfig(event), fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {});
  const issues = preflightBriefIssues(checkCfg, { challenge });
  if (issues.length) {
    console.error("[redcell] preflight failed:");
    for (const issue of issues) console.error(`  - ${issue}`);
    if (!dry) process.exit(2);
    console.error("[redcell] (dry-run continuing; fix before launch)");
  }
}
const ctfDir = process.env.REDCELL_CTF_DIR;
const brokerCmd = `cd ${q(repo)} && REDCELL_HOME=${q(home)} REDCELL_RUN_ID=${q(runId)}${ctfDir ? ` REDCELL_CTF_DIR=${q(ctfDir)}` : ""} bun bin/redcell-broker.ts ${runName}`;
const feedCmd = `cd ${q(repo)} && REDCELL_HOME=${q(home)} bun bin/redcell-tail.ts ${runName}`;
const operatorModel = process.env.REDCELL_MODEL_OPERATOR ?? process.env.REDCELL_MODEL_CAPTAIN ?? "openrouter/deepseek/deepseek-v4.1-flash-1214";
const operatorPiDir = path.join(runDir, "pi", "operator");
fs.mkdirSync(operatorPiDir, { recursive: true, mode: 0o700 });
{
  const models = path.join(os.homedir(), ".pi", "agent", "models.json");
  if (fs.existsSync(models)) fs.copyFileSync(models, path.join(operatorPiDir, "models.json"));
  const settings = path.join(os.homedir(), ".pi", "agent", "settings.json");
  if (fs.existsSync(settings)) fs.copyFileSync(settings, path.join(operatorPiDir, "settings.json"));
}
const operatorBriefLines = [
  `You are the OPERATOR supervising a redcell CTF run.`,
  `Run: ${runId} (${runName})  |  Repo: ${repo}  |  Run dir: ${runDir}`,
  ``,
  `Your tools: bash (full access — no sandbox). Use them to monitor and steer.`,
  ``,
  `Key commands:`,
  `  bun ${repo}/bin/redcell-human.ts ${runName} status`,
  `  bun ${repo}/bin/redcell-human.ts ${runName} approve <seq> [reason]`,
  `  bun ${repo}/bin/redcell-human.ts ${runName} reject <seq> [reason]`,
  `  bun ${repo}/bin/redcell-human.ts ${runName} promote <finding-id> <reason>`,
  `  bun ${repo}/bin/redcell-kill.ts ${runName}`,
  ``,
  `Event log: ${path.join(runDir, "events.jsonl")}`,
  `Artifacts: ${path.join(runDir, "artifacts", "raw")}`,
  `Operator guide: ${path.join(repo, "docs", "operator.md")}`,
  ``,
  `Wait for instructions. When asked to check on the run, read the last 20 events and status, then summarise briefly.`,
];
const operatorBriefFile = path.join(operatorPiDir, "operator-brief.md");
fs.writeFileSync(operatorBriefFile, operatorBriefLines.join("\n"), { mode: 0o600 });
// Run-scoped operator session: report provenance stays tied to this run, never mixed across events.
const operatorSessionDir = path.join(runDir, "sessions", "operator");
fs.mkdirSync(operatorSessionDir, { recursive: true, mode: 0o700 });
const operatorHasSession = fs.readdirSync(operatorSessionDir).some((f) => f.endsWith(".jsonl"));
const operatorSessionFlags = `--session-dir ${q(operatorSessionDir)}${operatorHasSession ? " -c" : ""}`;
const operatorCmd = `cd ${q(repo)} && PI_CODING_AGENT_DIR=${q(operatorPiDir)} REDCELL_HOME=${q(home)} REDCELL_RUN_ID=${q(runId)} pi --model ${q(operatorModel)} ${operatorSessionFlags} --name operator --append-system-prompt ${q(operatorBriefFile)} --append-system-prompt ${q(path.join(repo, "docs", "operator.md"))}`;

if (dry) {
  console.log("DRY RUN (nothing started)\n");
  console.log("broker-log:", brokerCmd);
  console.log("control:", feedCmd);
  console.log("operator:", operatorCmd);
  for (const r of Object.keys(MODELS)) console.log(`${r}: ${roleCommand(r)}`);
  process.exit(0);
}

const p = panes();
const neededPanes = ["broker-log", "control", ...Object.keys(MODELS), ...(keepOperator ? [] : ["operator"])];
for (const need of neededPanes) if (!p[need]) throw new Error(`Herdr pane "${need}" not found in ${wsName}`);
const run = (label: string, cmd: string) => { execFileSync("herdr", ["pane", "run", p[label], cmd]); };
// Kill stale redcell Pi processes belonging to run work dirs; standing operator-managed team
// sessions (repo cwd) are intentionally left untouched.
{
  const lsofOut = spawnSync("lsof", ["-c", "pi", "-d", "cwd"], { encoding: "utf8" }).stdout ?? "";
  const pids = new Set<number>();
  for (const line of lsofOut.split("\n")) {
    if (line.includes(".redcell/")) {
      const pid = Number(line.trim().split(/\s+/)[1]);
      if (pid > 0) pids.add(pid);
    }
  }
  for (const pid of pids) { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
  if (pids.size > 0) await Bun.sleep(300);
  const b = spawnSync("pgrep", ["-f", "redcell-broker.ts"], { encoding: "utf8" });
  for (const pid of (b.stdout ?? "").trim().split("\n").filter(Boolean)) {
    try { process.kill(Number(pid), "SIGTERM"); } catch { /* already gone */ }
  }
}
await Bun.sleep(500);
run("broker-log", brokerCmd);
const sock = path.join(runDir, "broker.sock");
for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await Bun.sleep(200);
if (!fs.existsSync(sock)) throw new Error("broker did not come up; check the broker-log pane");

// Start sandboxes + proxy before Pi sessions so specialists never hit "No such container".
{
  const cfgFile = path.join(runDir, "config.json");
  const cfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
  const allowlist: Destination[] = Array.isArray(cfg.allowlist) ? cfg.allowlist : [];
  sandboxDown(runName);
  if (allowlist.length) {
    proxyUp(runName, allowlist);
    sandboxUp(runName, ["specialist-1", "specialist-2"], DEFAULT_IMAGE, true);
  } else {
    sandboxUp(runName, ["specialist-1", "specialist-2"], DEFAULT_IMAGE, false);
  }
  for (let i = 0; i < 30; i++) {
    const r = spawnSync("docker", ["ps", "-q", "--filter", `label=redcell=${runName}`, "--filter", "name=specialist", "--filter", "status=running"], { encoding: "utf8" });
    if ((r.stdout ?? "").trim().split("\n").filter(Boolean).length >= 2) break;
    await Bun.sleep(500);
  }
  console.log("sandboxes ready");
  {
    const r = spawnSync("docker", ["run", "--rm", "--entrypoint", "python3", DEFAULT_IMAGE, "-c", "import pwn"], { encoding: "utf8" });
    if (r.status !== 0) console.warn(`[warn] sandbox image ${DEFAULT_IMAGE} has no pwntools — binary exploitation challenges will fail. Rebuild with: docker build -f docker/Sandbox.Dockerfile -t redcell-sandbox:local .`);
    else console.log("sandbox: pwntools ok");
  }
}

run("control", feedCmd);
if (!keepOperator) run("operator", operatorCmd);
for (const r of Object.keys(MODELS)) run(r, roleCommand(r));
console.log(`launched ${event}/${challenge} (run ${runId}). Kill: bun ${path.join(repo, "bin", "redcell-kill.ts")} ${runName}`);
console.log(`operator:  bun ${path.join(repo, "bin", "redcell-human.ts")} ${runName} status|approve|reject|promote`);
