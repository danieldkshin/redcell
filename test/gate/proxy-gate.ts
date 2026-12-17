// Real-container egress gate. Production proxy never receives test address overrides.
import { spawnSync } from "node:child_process";
import { sandboxUp, sandboxDown, netName, dockerExec, proxyUp } from "../../src/sandbox";
import { DockerExecutor } from "../../src/docker";
const event = "proxygate";
const dk = (args: string[], must = true) => {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (must && r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout.trim();
};
let failures = 0;
const check = (name: string, pass: boolean) => { console.log(`${pass ? "PASS" : "FAIL"} ${name}`); if (!pass) failures++; };
const probe = (cmd: string) => dockerExec(event, "specialist-1", cmd);
try {
  sandboxDown(event);
  sandboxUp(event, ["specialist-1"], "redcell-sandbox:local", true);
  dk(["run", "-d", "--name", `redcell-${event}-upstream`, "--label", `redcell=${event}`, "--network", netName(event), "--network-alias", "dummy", "--env", "FIXTURE=upstream", "--env", "DUMMY_IP=unused", "redcell-proxy-test:local"]);
  const ip = dk(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", `redcell-${event}-upstream`]);
  // Production proxy refuses the dummy's private address, even when its hostname is allowed.
  proxyUp(event, [{ host: "dummy", port: 8080 }]); await Bun.sleep(1000);
  check("production rejects allowed hostname resolving to private IP", probe("curl -sS --max-time 5 --proxytunnel http://dummy:8080/").code !== 0);
  dk(["rm", "-f", `redcell-${event}-proxy`]);
  // Test-only entry permits exactly this fixture IP, for the successful tunnel control.
  dk(["run", "-d", "--name", `redcell-${event}-proxy`, "--label", `redcell=${event}`, "--network", "bridge", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--env", `DUMMY_IP=${ip}`, "redcell-proxy-test:local"]);
  dk(["network", "connect", "--alias", "proxy", netName(event), `redcell-${event}-proxy`]);
  await Bun.sleep(1000);
  const good = probe("curl -sS --max-time 5 --proxytunnel http://dummy:8080/");
  check("allowed tunnel reaches controlled upstream", good.code === 0 && good.out === "DUMMY-TUNNEL-OK");
  check("wrong hostname blocked via proxy", probe("curl -sS --max-time 5 --proxytunnel http://denied.example:8080/").code !== 0);
  check("wrong port blocked via proxy", probe("curl -sS --max-time 5 --proxytunnel http://dummy:8081/").code !== 0);
  check("redirect to denied host blocked", probe("curl -sS -L --max-time 5 --proxytunnel http://dummy:8080/redirect").code !== 0);
  check("malformed request rejected", probe("printf 'GET / HTTP/1.1\r\n\r\n' | nc -w 3 proxy 3128").out.includes("400"));
  for (const target of ["1.1.1.1", "192.168.1.1", "host.docker.internal"]) {
    check(`direct bypass to ${target} fails`, probe(`curl --noproxy '*' -sS --max-time 3 http://${target}/`).code !== 0);
  }
  check("proxy has no host-published ports", dk(["inspect", "-f", "{{json .HostConfig.PortBindings}}", `redcell-${event}-proxy`]) === "{}");
  const stopped = await new DockerExecutor(event).killAll();
  check("kill removes proxy as well as specialists and target", stopped.failed.length === 0 && dk(["ps", "-aq", "--filter", `label=redcell=${event}`]) === "");
} finally {
  sandboxDown(event);
}
if (failures) process.exit(1);
console.log("proxy gate passed");
