#!/usr/bin/env bun
// Start the broker and the four Pi roles in the Herdr "Redcell" workspace panes.
// Usage: bun bin/redcell-launch.ts <event> <challenge> [--dry-run] [--workspace Redcell]
// Each challenge gets a fresh isolated run dir: ~/.redcell/<event>-<challenge>/
// config.json is auto-created with event + challenge if not already present.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { sandboxUp, proxyUp, sandboxDown, DEFAULT_IMAGE } from "../src/sandbox";
import type { Destination } from "../src/proxy";

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith("--"));
const dry = args.includes("--dry-run");
const wsName = args.includes("--workspace") ? args[args.indexOf("--workspace") + 1] : "Redcell";
const event = positional[0];
const challenge = positional[1];
if (!event || !/^[a-z0-9][a-z0-9-]{1,100}$/.test(event)) { console.error("usage: redcell-launch <event> <challenge> [--dry-run] [--workspace Redcell]"); process.exit(2); }
if (!challenge || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(challenge)) { console.error("usage: redcell-launch <event> <challenge> [--dry-run] [--workspace Redcell]"); process.exit(2); }

// Run dir is scoped to the specific challenge — fresh DB per challenge, no cross-contamination.
const runName = `${event}-${challenge}`;
const repo = path.join(import.meta.dir, "..");
const home = process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell");
const runDir = path.join(home, runName);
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
  // Copy statusbar extension so role panes show the same custom footer as the main Pi session.
  const statusbarSrc = path.join(os.homedir(), ".pi", "agent", "extensions", "statusbar.ts");
  const statusbarDst = path.join(piDir, "statusbar.ts");
  if (fs.existsSync(statusbarSrc)) fs.copyFileSync(statusbarSrc, statusbarDst);
  fs.writeFileSync(path.join(piDir, "settings.json"), JSON.stringify({ quietStartup: "header" }));
  fs.writeFileSync(path.join(piDir, "auth.json"), "{}", { mode: 0o600 });
  const env = [
    `REDCELL_ROLE=${role}`, `REDCELL_SOCK=${q(path.join(runDir, "broker.sock"))}`,
    `REDCELL_TOKEN_FILE=${q(path.join(runDir, "tokens", role))}`, `PI_CODING_AGENT_DIR=${q(piDir)}`,
  ].join(" ");
  const names = role.startsWith("specialist") ? "redcell_*,sandbox_exec" : "redcell_*";
  const statusbarFlag = fs.existsSync(statusbarDst) ? ` -e ${q(statusbarDst)}` : "";
  // Persistent session dir — shared across all runs so the team accumulates knowledge.
  const sessionDir = path.join(repo, "sessions", role);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const hasSession = fs.readdirSync(sessionDir).some(f => f.endsWith(".jsonl"));
  const sessionFlags = `--session-dir ${q(sessionDir)}${hasSession ? " -c" : ""}`;
  return `cd ${q(work)} && ${env} pi -ne -nc -ns -np --model ${q(MODELS[role])} ${sessionFlags} --tools ${q(names)} -e ${q(path.join(repo, "extension", "redcell.ts"))}${statusbarFlag}`;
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
// Also seed event + challenge if config.json is new.
{
  const cfgFile = path.join(runDir, "config.json");
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });

  // Auto-clean: if a previous run was killed, archive it to _versions/<timestamp> and start fresh.
  // This preserves all history across multiple attempts on the same challenge.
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
      if (wasKilled) {
        const savedConfig = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, "utf8") : null;
        // Archive to _versions/<ISO timestamp> instead of wiping.
        const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const versionDir = path.join(runDir, "_versions", ts);
        fs.mkdirSync(versionDir, { recursive: true, mode: 0o700 });
        for (const item of fs.readdirSync(runDir)) {
          if (item === "_versions" || item === "config.json") continue;
          fs.renameSync(path.join(runDir, item), path.join(versionDir, item));
        }
        // Old launcher versions stored sessions per run under sessions/<runName>/<role>.
        // Archive any leftover legacy folder with the run so it cannot linger as a stray directory.
        const legacySessionDir = path.join(repo, "sessions", runName);
        if (fs.existsSync(legacySessionDir) && fs.statSync(legacySessionDir).isDirectory()) {
          const legacyArchive = path.join(versionDir, "legacy-sessions");
          fs.cpSync(legacySessionDir, legacyArchive, { recursive: true });
          fs.rmSync(legacySessionDir, { recursive: true, force: true });
          console.log(`[redcell] archived legacy run-scoped sessions to _versions/${ts}/legacy-sessions`);
        }
        if (savedConfig) fs.writeFileSync(cfgFile, savedConfig, { mode: 0o600 });
        console.log(`[redcell] previous run archived to _versions/${ts}, preserved config.json`);
      }
    }
  }

  // Remove any stale KILL file left by a previous run in this dir.
  const killFile = path.join(runDir, "KILL");
  if (fs.existsSync(killFile)) fs.unlinkSync(killFile);
  const cur = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
  if (!dry && !fs.existsSync(path.join(runDir, "launch.json"))) {
    if (!cur.event) cur.event = event;
    if (!cur.challenge) cur.challenge = challenge;
    if (process.env.REDCELL_CTF_DIR && !cur.ctfDir) cur.ctfDir = process.env.REDCELL_CTF_DIR;
    cur.roles = Object.entries(MODELS).map(([role, model]) => ({ role, model }));
    fs.writeFileSync(cfgFile, JSON.stringify(cur, null, 2), { mode: 0o600 });
  }
}
const ctfDir = process.env.REDCELL_CTF_DIR;
const brokerCmd = `cd ${q(repo)} && REDCELL_HOME=${q(home)}${ctfDir ? ` REDCELL_CTF_DIR=${q(ctfDir)}` : ""} bun bin/redcell-broker.ts ${runName}`;
const feedCmd = `cd ${q(repo)} && REDCELL_HOME=${q(home)} bun bin/redcell-tail.ts ${runName}`;
const operatorModel = process.env.REDCELL_MODEL_OPERATOR ?? process.env.REDCELL_MODEL_CAPTAIN ?? "openrouter/deepseek/deepseek-v4.1-flash-1214";
const operatorPiDir = path.join(runDir, "pi", "operator");
fs.mkdirSync(operatorPiDir, { recursive: true, mode: 0o700 });
// Copy models.json so the operator session has access to the same providers as the roles.
{
  const models = path.join(os.homedir(), ".pi", "agent", "models.json");
  if (fs.existsSync(models)) fs.copyFileSync(models, path.join(operatorPiDir, "models.json"));
}
// Copy settings.json so the operator session inherits the custom statusbar.
{
  const settings = path.join(os.homedir(), ".pi", "agent", "settings.json");
  if (fs.existsSync(settings)) fs.copyFileSync(settings, path.join(operatorPiDir, "settings.json"));
}
const operatorBriefLines = [
  `You are the OPERATOR supervising a redcell CTF run.`,
  `Run: ${runName}  |  Repo: ${repo}  |  Run dir: ${runDir}`,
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
  `Operator guide: ${path.join(repo, "docs", "operator.md")} — read it for diagnostics and intervention patterns.`,
  ``,
  `Wait for instructions. When asked to check on the run, read the last 20 events and status, then summarise briefly.`,
];
// Write the brief to a file so --append-system-prompt can read it without shell quoting issues.
const operatorBriefFile = path.join(operatorPiDir, "operator-brief.md");
fs.writeFileSync(operatorBriefFile, operatorBriefLines.join("\n"), { mode: 0o600 });
const operatorSessionDir = path.join(repo, "sessions", "operator");
fs.mkdirSync(operatorSessionDir, { recursive: true, mode: 0o700 });
const operatorHasSession = fs.readdirSync(operatorSessionDir).some(f => f.endsWith(".jsonl"));
const operatorSessionFlags = `--session-dir ${q(operatorSessionDir)}${operatorHasSession ? " -c" : ""}`;
const operatorCmd = `PI_CODING_AGENT_DIR=${q(operatorPiDir)} REDCELL_HOME=${q(home)} pi --model ${q(operatorModel)} ${operatorSessionFlags} --append-system-prompt ${q(operatorBriefFile)} --append-system-prompt ${q(path.join(repo, "docs", "operator.md"))}`;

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
// Kill ALL redcell Pi processes across all runs.
// Pi shows as just 'pi' in ps with no visible args — pgrep -f patterns don't work.
// Use lsof -c pi -d cwd to find all Pi processes whose cwd is under ~/.redcell/,
// which covers every role session regardless of which run dir they belong to.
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
  if (pids.size > 0) await Bun.sleep(300); // give them a moment to exit
  // Also kill any stale broker processes from previous runs.
  const b = spawnSync("pgrep", ["-f", "redcell-broker.ts"], { encoding: "utf8" });
  for (const pid of (b.stdout ?? "").trim().split("\n").filter(Boolean)) {
    try { process.kill(Number(pid), "SIGTERM"); } catch { /* already gone */ }
  }
}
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
  sandboxDown(runName); // clean up any stale containers from a previous run
  if (allowlist.length) {
    proxyUp(runName, allowlist);
    sandboxUp(runName, ["specialist-1", "specialist-2"], DEFAULT_IMAGE, true);
  } else {
    sandboxUp(runName, ["specialist-1", "specialist-2"], DEFAULT_IMAGE, false);
  }
  // Wait until both specialist containers are running (up to 15 s).
  for (let i = 0; i < 30; i++) {
    const r = spawnSync("docker", ["ps", "-q", "--filter", `label=redcell=${runName}`, "--filter", "name=specialist", "--filter", "status=running"], { encoding: "utf8" });
    if ((r.stdout ?? "").trim().split("\n").filter(Boolean).length >= 2) break;
    await Bun.sleep(500);
  }
  console.log("sandboxes ready");
  // Pre-check: warn if sandbox image is missing pwntools (needed for binary exploitation).
  {
    const r = spawnSync("docker", ["run", "--rm", "--entrypoint", "python3", DEFAULT_IMAGE, "-c", "import pwn"], { encoding: "utf8" });
    if (r.status !== 0) console.warn(`[warn] sandbox image ${DEFAULT_IMAGE} has no pwntools — binary exploitation challenges will fail. Rebuild with: docker build -f docker/Sandbox.Dockerfile -t redcell-sandbox:local .`);
    else console.log("sandbox: pwntools ok");
  }
}

run("control", feedCmd);
run("operator", operatorCmd);
for (const r of Object.keys(MODELS)) run(r, roleCommand(r));
console.log(`launched ${event}/${challenge}. Kill: bun ${path.join(repo, "bin", "redcell-kill.ts")} ${runName}`);
console.log(`operator:  bun ${path.join(repo, "bin", "redcell-human.ts")} ${runName} status|approve|reject|promote`);
