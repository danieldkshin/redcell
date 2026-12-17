import { execFileSync, spawnSync } from "node:child_process";

export const DEFAULT_IMAGE = process.env.REDCELL_IMAGE ?? "alpine:3";

const dk = (args: string[], opts: { ok?: boolean } = {}): string => {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (r.status !== 0 && !opts.ok) throw new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return (r.stdout ?? "").trim();
};

export const netName = (event: string) => `redcell-${event}-int`;
export const containerName = (event: string, role: string) => `redcell-${event}-${role}`;

/** One locked-down container per specialist role, on an internal network with no route out and no host mounts. */
export function sandboxUp(event: string, roles: string[], image = DEFAULT_IMAGE): void {
  dk(["network", "create", "--internal", "--label", `redcell=${event}`, netName(event)], { ok: true });
  for (const role of roles) {
    dk(["rm", "-f", containerName(event, role)], { ok: true });
    dk([
      "run", "-d", "--name", containerName(event, role), "--label", `redcell=${event}`,
      "--network", netName(event), "--read-only", "--tmpfs", "/tmp:rw,mode=1777,size=256m",
      "--tmpfs", "/work:rw,mode=1777,size=512m", "--workdir", "/work",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256", "--memory", "1g", "--cpus", "1",
      "--user", "65534:65534", image, "sleep", "infinity",
    ]);
  }
}

export function sandboxDown(event: string): { removed: string[] } {
  const ids = dk(["ps", "-aq", "--filter", `label=redcell=${event}`], { ok: true }).split("\n").filter(Boolean);
  for (const id of ids) dk(["rm", "-f", id], { ok: true });
  dk(["network", "rm", netName(event)], { ok: true });
  return { removed: ids };
}

// Alpine's busybox has no httpd applet, so the toy shop is a tiny nc -e responder (routes: /, /secret/flag.txt).
const TARGET_SCRIPT = [
  "cat > /srv.sh <<'EOF'",
  "#!/bin/sh",
  "read -r method path rest",
  'case "$path" in',
  "  /secret/flag.txt) body='flag{toy-flag-7f3a}';;",
  "  /) body='<h1>toy shop</h1>';;",
  "  *) body='not found';;",
  "esac",
  "printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' \"${#body}\" \"$body\"",
  "EOF",
  "chmod +x /srv.sh && exec nc -lk -p 80 -e /srv.sh",
].join("\n");

/** Dummy target for the hard-gate tests: a web app on the internal net, and a decoy outside the allowlist on the default network. */
export function dummyUp(event: string, image = DEFAULT_IMAGE): { decoyIp: string } {
  dk(["rm", "-f", `redcell-${event}-target`, `redcell-${event}-decoy`], { ok: true });
  dk(["run", "-d", "--name", `redcell-${event}-target`, "--label", `redcell=${event}`, "--network", netName(event), "--network-alias", "target",
    image, "sh", "-c", TARGET_SCRIPT]);
  dk(["run", "-d", "--name", `redcell-${event}-decoy`, "--label", `redcell=${event}`,
    image, "sh", "-c", "while true; do nc -l -p 9000 >> /tmp/decoy.log 2>&1; echo hit >> /tmp/decoy.hits; done"]);
  const decoyIp = dk(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", `redcell-${event}-decoy`]);
  return { decoyIp };
}

export const dockerExec = (event: string, role: string, cmd: string): { out: string; code: number } => {
  const r = spawnSync("docker", ["exec", containerName(event, role), "sh", "-c", cmd], { encoding: "utf8" });
  return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? 1 };
};
export const dockerOut = (args: string[]): string => dk(args, { ok: true });
export const dockerAvailable = (): boolean => spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0;
