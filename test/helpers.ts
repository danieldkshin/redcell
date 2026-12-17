import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactStore } from "../src/artifacts";
import { Broker } from "../src/broker";
import { defaultConfig, mergeConfig, type Config } from "../src/config";
import { sha256 } from "../src/hash";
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
  const call = (role: string, op: string, args: any = {}) => broker.handle(tokens[role], op, args);
  const code = async (p: Promise<any>) => { try { await p; return "ok"; } catch (e: any) { return e.code ?? "error:" + e.message; } };
  /** captain assigns a task to specialist-1; returns task_id */
  const assign = async (assignee = "specialist-1", challenge = "c1") => (await call("captain", "post", { kind: "task", body: { goal: "g", assignee, challenge } })).task_id as string;
  return { dir, clock, config, store, artifacts, executor, notifier, broker, tokens, call, code, assign, sha256 };
}
