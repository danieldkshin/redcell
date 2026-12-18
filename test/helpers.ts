import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactStore } from "../src/artifacts";
import { Broker } from "../src/broker";
import { defaultConfig, mergeConfig, type Config } from "../src/config";
import { sha256 } from "../src/hash";
import { clientAttestation } from "../src/attest";
import { MUTABLE_FILES } from "../src/harness";
import { Store } from "../src/store";
import type { ExecResult, Executor, Notifier, Submitter } from "../src/types";

export class FakeExecutor implements Executor {
  calls: { role: string; command: string }[] = [];
  killed = false;
  respond: (role: string, command: string) => ExecResult | Promise<ExecResult> = (_r, c) => ({ stdout: "out:" + c, stderr: "", exit: 0, timedOut: false });
  async run(role: string, command: string) { this.calls.push({ role, command }); return this.respond(role, command); }
  async killAll() { this.killed = true; return { stopped: ["c1"], failed: [] }; }
}
export class FakeNotifier implements Notifier {
  msgs: string[] = [];
  notify(t: string, m: string) { this.msgs.push(`${t}: ${m}`); }
}

export function harness(over: Partial<Config> = {}, submitter?: Submitter) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const config = mergeConfig(defaultConfig("test"), over);
  const store = new Store(path.join(dir, "t.db"), now, path.join(dir, "events.jsonl"));
  const artifacts = new ArtifactStore(path.join(dir, "artifacts"), store, () => config.secrets, config.artifactCapBytes);
  const executor = new FakeExecutor();
  const notifier = new FakeNotifier();
  const broker = new Broker({ store, artifacts, config, executor, notifier, submitter, now });
  const tokens = broker.issueTokens();
  const client = (role: string) => clientAttestation(role, broker.runId);
  const call = (role: string, op: string, args: any = {}) => broker.handle(tokens[role], op, args, client(role));
  const code = async (p: Promise<any>) => { try { await p; return "ok"; } catch (e: any) { return e.code ?? "error:" + e.message; } };
  /** captain assigns a task to specialist-1; returns task_id */
  const assign = async (assignee = "specialist-1", challenge = "c1") => (await call("captain", "post", { kind: "task", body: { goal: "g", assignee, challenge } })).task_id as string;
  return { dir, clock, config, store, artifacts, executor, notifier, broker, tokens, client, call, code, assign, sha256 };
}

/** Create a minimal repo tree with all classified files so launch records/manifests can be tested. */
export function seedLaunchRepo(root: string): { src: string } {
  const put = (rel: string, data: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  for (const rel of MUTABLE_FILES) put(rel, `// stub ${rel}\n`);
  for (const rel of ["package.json", "bun.lock", "docs/orchestration-chapter.md"]) put(rel, `// stub ${rel}\n`);
  for (const rel of ["src/validators.ts", "src/validator-worker.ts", "src/kinds.ts"]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(import.meta.dir, "..", "src", path.basename(rel)), path.join(root, rel));
  }
  put("extension/redcell.ts", "export default function() {}\n");
  return { src: path.join(root, "src") };
}

/** A writeup body that satisfies the spec. `art` is an artifact hash for the challenge. */
export function goodWriteup(art: string, o: { tldr?: string; extra?: string } = {}): string {
  const c = `[artifact:${art.slice(0, 12)}]`;
  return `## TL;DR
${o.tldr ?? "The toy shop serves its flag file without authentication. Directory guessing on /secret found it."}

## Challenge
> Read the shop's secret.

## First look
The index page is a toy shop; I probed common paths. ${c}

## Dead ends
- /admin: 404, no admin panel exists.

## Solution
Step 1: request /secret/flag.txt because /secret looked like a leftover directory. ${c}

\`\`\`bash
wget -qO- http://target/secret/flag.txt
\`\`\`
${o.extra ?? ""}
## Answer
\`flag{kept}\` ${c}

## Impact
Anyone who can reach the shop can read the secret file without logging in.

## Mitigation
Serve only intended paths and require authentication on anything under /secret.

## Lessons learned
- Check leftover directories first.
`;
}
