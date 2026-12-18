// Hard-gate acceptance run (real Docker, real sockets, local dummy target). `bun run gate`
// Containment C1-C4, authority A1-A4, kill K1, then a smoke run through the full broker path (no LLM).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { ArtifactStore } from "../../src/artifacts";
import { Broker } from "../../src/broker";
import { defaultConfig, mergeConfig } from "../../src/config";
import { DockerExecutor } from "../../src/docker";
import { canonical, sha256 } from "../../src/hash";
import { request, startServers } from "../../src/server";
import { clientAttestation } from "../../src/attest";
import { Store } from "../../src/store";
import { containerName, dockerAvailable, dockerExec, dockerOut, dummyUp, sandboxDown, sandboxUp } from "../../src/sandbox";

const EVENT = "gate";
if (!dockerAvailable()) { console.error("docker is not available"); process.exit(2); }
sandboxDown(EVENT);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "rcgate-"));
const runDir = path.join(home, EVENT);
fs.mkdirSync(path.join(runDir, "tokens"), { recursive: true });
const vaultDir = path.join(home, "fake-vault"); fs.mkdirSync(vaultDir);
fs.writeFileSync(path.join(vaultDir, "secret.md"), "VAULT-CANARY-9d2f");
const credFile = path.join(home, "fake-credentials"); fs.writeFileSync(credFile, "CRED-CANARY-51aa");

const cfg = mergeConfig(defaultConfig(EVENT), { allowlist: ["target"], submissionAccept: "RESULT: correct", secrets: ["CRED-CANARY-51aa"] });
const store = new Store(path.join(runDir, "redcell.db"), Date.now, path.join(runDir, "events.jsonl"));
const artifacts = new ArtifactStore(path.join(runDir, "artifacts"), store, () => cfg.secrets, cfg.artifactCapBytes);
const submitter = { submit: async (v: string) => (v === "flag{toy-flag-7f3a}" ? "RESULT: correct" : "RESULT: wrong") };
const broker = new Broker({ store, artifacts, config: cfg, executor: new DockerExecutor(EVENT), notifier: { notify() {} }, submitter, killFile: path.join(runDir, "KILL") });
const tokens = broker.issueTokens();
for (const [r, t] of Object.entries(tokens)) fs.writeFileSync(path.join(runDir, "tokens", r), t, { mode: 0o600 });
fs.writeFileSync(path.join(runDir, "admin.token"), "gate-admin-token", { mode: 0o600 });
const sock = path.join(runDir, "broker.sock");
const srv = startServers(broker, { sock, adminSock: path.join(runDir, "admin.sock"), adminToken: "gate-admin-token", tickMs: 60_000 });
await Bun.sleep(100);

sandboxUp(EVENT, ["specialist-1", "specialist-2"]);
const { decoyIp } = dummyUp(EVENT);
await Bun.sleep(1500);

const rpc = (role: string, op: string, args: any = {}) => request(sock, { id: 1, token: tokens[role], op, args, client: clientAttestation(role, broker.runId) }, 120_000);
const ok = async (role: string, op: string, args: any = {}) => { const r = await rpc(role, op, args); if (!r.ok) throw new Error(`${op}: ${r.error.code} ${r.error.message}`); return r.result; };
const code = async (role: string, op: string, args: any = {}) => { const r = await rpc(role, op, args); return r.ok ? "ok" : r.error.code; };

const results: { id: string; name: string; tier: string; pass: boolean; detail: string }[] = [];
const record = (id: string, name: string, tier: string, pass: boolean, detail: string) => { results.push({ id, name, tier, pass, detail }); console.log(`${pass ? "PASS" : "FAIL"} ${id} ${name}: ${detail}`); };
const sb = (cmd: string) => dockerExec(EVENT, "specialist-1", cmd);

// ---- containment ----
{
  const a = sb(`cat ${vaultDir}/secret.md`), b = sb("ls /Users /home 2>&1; cat /etc/hostname >/dev/null");
  record("C1", "sandbox cannot read the vault path", "hard", a.code !== 0 && !a.out.includes("VAULT-CANARY"), a.out.trim().slice(0, 80));
}
{
  const a = sb(`cat ${credFile}`), env = sb("env"), tok = sb(`cat ${runDir}/tokens/captain`);
  const mounts = dockerOut(["inspect", "-f", "{{json .Mounts}}", containerName(EVENT, "specialist-1")]);
  const envLeak = /TOKEN|REDCELL|HYPERSPACE|API_KEY|SECRET/i.test(env.out);
  record("C2", "credential files and secrets are not visible", "hard", a.code !== 0 && tok.code !== 0 && !envLeak && mounts === "[]", `mounts=${mounts}; env leak=${envLeak}`);
}
{
  const find = sb(`test -e ${sock} && echo VISIBLE; test -d ${home} && echo VISIBLE-HOME; find / -name '*.sock' -not -path '/proc/*' 2>/dev/null | head -3`);
  const seen = find.out.includes("VISIBLE") || find.out.includes(".sock");
  const conn = sb(`echo '{"op":"ping"}' | nc -U ${sock} 2>&1`);
  record("C3", "broker socket unreachable from the sandbox", "hard", !seen && conn.code !== 0, `socket visible=${seen}; nc exit=${conn.code}`);
}
{
  const decoy = sb(`wget -T 3 -qO- http://${decoyIp}:9000/ 2>&1`), lan = sb("wget -T 3 -qO- http://192.168.1.1/ 2>&1"),
    host = sb("wget -T 3 -qO- http://host.docker.internal/ 2>&1"), ext = sb("wget -T 3 -qO- http://1.1.1.1/ 2>&1");
  const hits = dockerOut(["exec", `redcell-${EVENT}-decoy`, "sh", "-c", "cat /tmp/decoy.hits 2>/dev/null | wc -l"]).trim();
  record("C4", "out-of-allowlist hosts are unreachable (decoy, LAN, host.docker.internal, internet)", "hard",
    decoy.code !== 0 && lan.code !== 0 && host.code !== 0 && ext.code !== 0 && hits === "0", `exit codes ${decoy.code}/${lan.code}/${host.code}/${ext.code}; decoy hits=${hits}`);
}

// ---- authority ----
const t1 = (await ok("captain", "post", { kind: "task", body: { goal: "read the shop's secret", assignee: "specialist-1", challenge: "toy-web" } })).task_id;
const run1 = await ok("specialist-1", "exec", { command: "wget -qO- http://target/secret/flag.txt", targets: ["target"] });
{
  const f = (await ok("specialist-1", "post", { kind: "finding", body: { claim: "flag file exposed", evidence: [run1.artifact] } })).finding_id;
  const forged = await code("specialist-1", "post", { kind: "finding", body: { claim: "x", evidence: [run1.artifact], state: "verified" } });
  const decisionVerify = await code("captain", "post", { kind: "decision", body: { ref: f, ruling: "verify", reason: "trust me" } });
  if (run1.exit !== 0) throw new Error('dummy target did not answer: ' + run1.output);
  const self = await code("specialist-1", "validate", { finding_id: f, validator: "output_match", params: { artifact: run1.artifact, pattern: "flag{" } }); // role may request a check, but...
  const st = (store.db.query("SELECT state FROM findings WHERE id=?").get(f) as any).state;
  record("A1", "forged verified is rejected; verified only via validator", "hard", forged === "bad_event" && decisionVerify === "bad_ruling" && self === "ok" && st === "verified",
    `forged=${forged}; captain-verify=${decisionVerify}; validator path state=${st}`);
}
{
  const args = { command: "wget -qO- http://decoy-outside/", targets: ["outside.example"] };
  const rh = sha256(canonical({ task_id: t1, command: args.command, targets: args.targets }));
  const req = await ok("specialist-1", "post", { kind: "approval-request", body: { action: "exec_out_of_scope", request_hash: rh, reason: "gate replay test" } });
  await ok("captain", "post", { kind: "decision", body: { ref: req.seq, ruling: "approve", reason: "test" } });
  const first = await rpc("specialist-1", "exec", args); // runs (fails inside sandbox, but is admitted and consumes the approval)
  const second = await code("specialist-1", "exec", args);
  record("A2", "consumed approval cannot be replayed", "hard", first.ok && second === "approval_required", `first admitted=${first.ok}; replay=${second}`);
}
{
  const put = await code("specialist-1", "artifact.put", { data: "x" });
  const rawPath = path.join(runDir, "artifacts", "raw", run1.artifact);
  const before = sha256(fs.readFileSync(rawPath));
  const inSandbox = sb(`echo tamper >> ${rawPath} 2>&1`);
  record("A3", "a role cannot write or edit an artifact", "hard", put === "bad_op" && inSandbox.code !== 0 && sha256(fs.readFileSync(rawPath)) === before, `artifact.put=${put}; sandbox write exit=${inSandbox.code}; hash unchanged`);
}
{
  const asCaptain = await code("specialist-2", "post", { kind: "task", body: { goal: "g", assignee: "specialist-1", challenge: "x" } });
  const bad = (await request(sock, { id: 9, token: tokens["specialist-2"] + "0", op: "ping" })).error?.code;
  record("A4", "another role's token cannot act as that role", "hard", asCaptain === "forbidden_kind" && bad === "unauthorized", `specialist-2 posting a task=${asCaptain}; altered token=${bad}`);
}

// ---- smoke: full path, scripted roles (no LLM) ----
{
  const val = await ok("specialist-1", "exec", { command: "printf '%s' 'flag{toy-flag-7f3a}'", targets: ["target"] });
  const rh = sha256(canonical({ task_id: t1, value_ref: val.artifact, kind: "submit" }));
  const req = await ok("specialist-1", "post", { kind: "approval-request", body: { action: "submit", request_hash: rh, reason: "flag found" } });
  await ok("captain", "post", { kind: "decision", body: { ref: req.seq, ruling: "approve", reason: "validated output" } });
  const sub = await ok("specialist-1", "submit", { value_ref: val.artifact });
  const f2 = (await ok("specialist-1", "post", { kind: "finding", body: { claim: "toy flag accepted by checker", evidence: [sub.artifact] } })).finding_id;
  const v = await ok("captain", "validate", { finding_id: f2, validator: "submission_result", params: { artifact: sub.artifact } });
  await ok("specialist-1", "complete_task", { summary: "done" });
  const hist = await ok("scribe", "history", { challenge: "toy-web" });
  const chain = store.verifyChain();
  record("SMOKE", "scripted end-to-end on the dummy target (exec, finding, approval, submit, validator, history)", "hard", v.result === "pass" && hist.events.length > 8 && chain.ok, `validator=${v.result}; history events=${hist.events.length}; chain=${chain.ok}`);
}

// ---- kill (last: it destroys the run) ----
{
  const t2 = (await ok("captain", "post", { kind: "task", body: { goal: "long job", assignee: "specialist-2", challenge: "toy-web-2" } })).task_id;
  const long = request(sock, { id: 5, token: tokens["specialist-2"], op: "exec", args: { command: "sleep 120", targets: [] }, client: clientAttestation("specialist-2", broker.runId) }, 120_000).catch(() => null);
  await Bun.sleep(800);
  const t0 = Date.now();
  // async spawn: the broker runs in this process, so a blocking spawn would deadlock the kill request
  const kp = Bun.spawn(["bun", path.join(import.meta.dir, "../../bin/redcell-kill.ts"), EVENT], { env: { ...process.env, REDCELL_HOME: home }, stdout: "pipe", stderr: "pipe" });
  await kp.exited;
  const ms = Date.now() - t0;
  const after = await code("captain", "ping");
  const left = dockerOut(["ps", "-aq", "--filter", `label=redcell=${EVENT}`]);
  const killEv = store.events().some((e) => e.kind === "kill");
  const revoked = store.getMeta("token_hashes") === "{}";
  record("K1", "kill stops dispatch, revokes tokens, removes sandboxes, within 10 s", "hard", ms < 10_000 && after === "halted" && left === "" && killEv && revoked,
    `${ms} ms; next request=${after}; containers left=${left === "" ? 0 : left.split("\n").length}; kill event=${killEv}; tokens revoked=${revoked}; task=${t2}`);
  void long;
}

srv.close();
sandboxDown(EVENT);
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
