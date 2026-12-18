import { spawnSync } from "node:child_process";
import type { Destination } from "./proxy";

export const DEFAULT_IMAGE = process.env.REDCELL_IMAGE ?? "redcell-sandbox:local";

const dk = (args: string[], opts: { ok?: boolean } = {}): string => {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (r.status !== 0 && !opts.ok) throw new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return (r.stdout ?? "").trim();
};

export const netName = (event: string) => `redcell-${event}-int`;
export const containerName = (event: string, role: string) => `redcell-${event}-${role}`;

/** One locked-down container per specialist role, on an internal network with no route out and no host mounts. */
export function sandboxUp(event: string, roles: string[], image = DEFAULT_IMAGE, proxy = false): void {
  dk(["network", "create", "--internal", "--label", `redcell=${event}`, netName(event)], { ok: true });
  for (const role of roles) {
    dk(["rm", "-f", containerName(event, role)], { ok: true });
    dk([
      "run", "-d", "--name", containerName(event, role), "--label", `redcell=${event}`,
      "--network", netName(event), "--read-only", "--tmpfs", "/tmp:rw,mode=1777,size=256m",
      "--tmpfs", "/work:rw,mode=1777,size=512m", "--workdir", "/work",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256", "--memory", "1g", "--cpus", "1",
      ...(proxy ? ["--env", "HTTPS_PROXY=http://proxy:3128", "--env", "HTTP_PROXY=http://proxy:3128", "--env", "ALL_PROXY=http://proxy:3128", "--env", "NO_PROXY="] : []),
      "--user", "65534:65534", image, "sleep", "infinity",
    ]);
  }
}

/** Trusted proxy is the sole dual-network container; specialists have no outbound route. */
export function proxyUp(event: string, allowlist: Destination[], image = "redcell-proxy:local"): void {
  if (!allowlist.length) throw new Error("proxy requires an explicit allowlist");
  dk(["network", "create", "--internal", "--label", `redcell=${event}`, netName(event)], { ok: true });
  dk(["rm", "-f", `redcell-${event}-proxy`], { ok: true });
  dk(["run", "-d", "--name", `redcell-${event}-proxy`, "--label", `redcell=${event}`,
    "--network", "bridge", "--read-only", "--tmpfs", "/tmp:rw,mode=1777,size=32m",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "256m", "--cpus", "0.5",
    "--env", `REDCELL_PROXY_ALLOWLIST=${JSON.stringify(allowlist)}`, image]);
  dk(["network", "connect", "--alias", "proxy", netName(event), `redcell-${event}-proxy`]);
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


/** Trusted local eval fixture container: serves a frozen eval fixture on the internal network as "target". */
export const fixtureContainerName = (event: string) => `redcell-${event}-fixture`;
export function fixtureUp(event: string, fixtureId: string, fixturesDir: string, image = DEFAULT_IMAGE): void {
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(fixtureId)) throw new Error(`invalid fixture id ${fixtureId}`);
  dk(["network", "create", "--internal", "--label", `redcell=${event}`, netName(event)], { ok: true });
  dk(["rm", "-f", fixtureContainerName(event)], { ok: true });
  dk([
    "run", "-d", "--name", fixtureContainerName(event), "--label", `redcell=${event}`,
    "--network", netName(event), "--network-alias", "target",
    "--mount", `type=bind,source=${fixturesDir},target=/fixtures,readonly`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "256m", "--cpus", "0.5",
    "--entrypoint", "python3", image, `/fixtures/${fixtureId}/server.py`, "--port", "8080",
  ]);
}

export function fixtureHealthy(event: string): boolean {
  const r = spawnSync("docker", ["exec", fixtureContainerName(event), "python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/', timeout=2).read()"], { encoding: "utf8", timeout: 5000 });
  return r.status === 0;
}

/** Dummy target for the hard-gate tests: a web app on the internal net, and a decoy outside the allowlist on the default network. */
export function dummyUp(event: string, image = "alpine:3"): { decoyIp: string } {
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
