import * as fs from "node:fs";
import * as net from "node:net";
import { Broker } from "./broker";
import { BrokerError } from "./types";

function serve(path: string, onRequest: (req: any, c: net.Socket) => Promise<any>): net.Server {
  try { fs.unlinkSync(path); } catch { /* none */ }
  const srv = net.createServer((c) => {
    let buf = "";
    c.on("data", async (d) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let req: any;
        try { req = JSON.parse(line); } catch { c.write(JSON.stringify({ ok: false, error: { code: "bad_json", message: "invalid JSON" } }) + "\n"); continue; }
        try {
          const result = await onRequest(req, c);
          c.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
        } catch (e: any) {
          const err = e instanceof BrokerError ? { code: e.code, message: e.message } : { code: "internal", message: String(e?.message ?? e) };
          c.write(JSON.stringify({ id: req.id, ok: false, error: err }) + "\n");
        }
      }
    });
    c.on("error", () => {});
  });
  srv.listen(path, () => { try { fs.chmodSync(path, 0o600); } catch { /* best effort */ } });
  return srv;
}

export interface RunningServer { close(): void }

/** Role socket (token per role) and a separate admin socket (operator token, never given to a model). */
export function startServers(broker: Broker, opts: { sock: string; adminSock: string; adminToken: string; tickMs?: number }): RunningServer {
  const roleSrv = serve(opts.sock, async (req, c) => {
    if (req.op === "subscribe") {
      const id = broker.authRole(req.token, req.client);
      const off = broker.subscribe(id.role, (m) => { try { c.write(JSON.stringify({ push: m }) + "\n"); } catch { /* closed */ } });
      c.on("close", off); c.on("error", off);
      // Replay any active lease so a role that connects after the push fires still gets its task.
      const pending = broker.pendingLease(id.role);
      if (pending) setTimeout(() => { try { c.write(JSON.stringify({ push: pending }) + "\n"); } catch { /* closed */ } }, 50);
      return { subscribed: id.role };
    }
    return broker.handle(req.token, req.op, req.args, req.client);
  });
  const adminSrv = serve(opts.adminSock, async (req) => {
    if (req.token !== opts.adminToken) throw new BrokerError("unauthorized", "bad admin token");
    switch (req.op) {
      case "status": return broker.adminStatus();
      case "progress": return broker.adminProgress();
      case "note": return broker.adminNote(String(req.args?.text ?? ""));
      case "confirm_goal": return broker.adminConfirmGoal(String(req.args?.reason ?? "human confirmed goal"));
      case "unverify_goal": return broker.adminUnverifyGoal(String(req.args?.reason ?? "operator rollback"));
      case "kill": return broker.adminKill(String(req.args?.by ?? "operator"));
      case "decide_approval": return broker.adminDecideApproval(Number(req.args.seq), !!req.args.approve, String(req.args.reason ?? "human"));
      case "promote": return broker.adminPromote(Number(req.args.finding_id), String(req.args.reason ?? "human promotion"));
      default: throw new BrokerError("bad_op", `unknown admin op ${req.op}`);
    }
  });
  const timer = setInterval(() => { try { broker.tick(); } catch { /* tick failures must not kill the server */ } }, opts.tickMs ?? 5000);
  return { close() { clearInterval(timer); roleSrv.close(); adminSrv.close(); } };
}

/** Tiny client used by the CLI helpers and tests. */
export function request(sock: string, payload: Record<string, unknown>, timeoutMs = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sock);
    let buf = "";
    const t = setTimeout(() => { c.destroy(); reject(new Error("timeout")); }, timeoutMs);
    c.on("connect", () => c.write(JSON.stringify(payload) + "\n"));
    c.on("data", (d) => { buf += d.toString(); if (buf.includes("\n")) { clearTimeout(t); c.end(); resolve(JSON.parse(buf.split("\n")[0])); } });
    c.on("error", (e) => { clearTimeout(t); reject(e); });
  });
}
