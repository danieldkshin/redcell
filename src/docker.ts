import { execFile } from "node:child_process";
import type { ExecResult, Executor, Notifier } from "./types";

const sh = (cmd: string, args: string[], timeout: number): Promise<ExecResult> =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err: any, stdout, stderr) => {
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exit: err ? (typeof err.code === "number" ? err.code : 1) : 0, timedOut: !!err?.killed });
    });
  });

/** Runs commands inside the per-role sandbox container. Containers are labelled `redcell=<event>`. */
export class DockerExecutor implements Executor {
  constructor(private event: string) {}
  container(role: string): string { return `redcell-${this.event}-${role}`; }
  run(role: string, command: string, timeoutMs: number): Promise<ExecResult> {
    return sh("docker", ["exec", this.container(role), "sh", "-c", command], timeoutMs);
  }
  async killAll(): Promise<{ stopped: string[]; failed: string[] }> {
    const ls = await sh("docker", ["ps", "-aq", "--filter", `label=redcell=${this.event}`], 15000);
    const ids = ls.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    const stopped: string[] = [], failed: string[] = [];
    for (const id of ids) {
      const r = await sh("docker", ["rm", "-f", id], 30000);
      (r.exit === 0 ? stopped : failed).push(id);
    }
    if (ls.exit !== 0) failed.push("docker ps failed: " + ls.stderr.trim());
    return { stopped, failed };
  }
}

export class ConsoleNotifier implements Notifier {
  notify(title: string, message: string): void {
    process.stderr.write(`[redcell] ${title}: ${message}\n`);
    execFile("osascript", ["-e", `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`], () => {});
  }
}
