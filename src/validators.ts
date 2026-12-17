// Core validators. These are the only code that can confer `verified`. Hash-pinned at launch.
import type { ArtifactStore } from "./artifacts";
import { sha256 } from "./hash";

export type Verdict = "pass" | "fail" | "inconclusive";
export interface ValidatorResult { result: Verdict; receipt: Record<string, unknown> }
export interface ValidatorCtx { artifacts: ArtifactStore; timeoutMs: number }

export const VALIDATOR_NAMES = ["output_match", "file_hash", "http_response_match", "submission_result"] as const;
const MAX_PATTERN = 200;
const MAX_ARTIFACT = 5 * 1024 * 1024;

const text = (ctx: ValidatorCtx, hash: string): string => {
  const raw = ctx.artifacts.getRaw(hash);
  if (raw.length > MAX_ARTIFACT) throw new Error("artifact too large for validator");
  return new TextDecoder().decode(raw);
};

/** A pattern that matches everything proves nothing; reject those. */
export function trivialPattern(p: string, mode: "substring" | "regex"): string | null {
  if (p.length < 4) return "pattern shorter than 4 chars";
  if (p.length > MAX_PATTERN) return "pattern too long";
  if (mode === "regex") {
    try {
      const re = new RegExp(p);
      if (re.test("") || re.test("a") && re.test("zzzz") && re.test("0")) return "pattern matches arbitrary text";
    } catch { return "invalid regex"; }
  }
  return null;
}

async function regexInWorker(pattern: string, flags: string, body: string, timeoutMs: number): Promise<boolean | "timeout" | string> {
  const w = new Worker(new URL("./validator-worker.ts", import.meta.url).href);
  return await new Promise((resolve) => {
    const timer = setTimeout(() => { w.terminate(); resolve("timeout"); }, timeoutMs);
    w.onmessage = (ev: MessageEvent) => { clearTimeout(timer); w.terminate(); resolve(ev.data.ok ? ev.data.matched : "error:" + ev.data.error); };
    w.onerror = () => { clearTimeout(timer); w.terminate(); resolve("error:worker"); };
    w.postMessage({ pattern, flags, text: body });
  });
}

export async function runValidator(name: string, params: Record<string, any>, ctx: ValidatorCtx): Promise<ValidatorResult> {
  const base = { validator: name, params };
  try {
    switch (name) {
      case "output_match": {
        const { artifact, pattern, mode = "substring" } = params;
        if (typeof artifact !== "string" || typeof pattern !== "string") return { result: "inconclusive", receipt: { ...base, error: "artifact and pattern required" } };
        const triv = trivialPattern(pattern, mode);
        if (triv) return { result: "inconclusive", receipt: { ...base, error: triv } };
        const body = text(ctx, artifact);
        if (mode === "substring") {
          const found = body.includes(pattern);
          return { result: found ? "pass" : "fail", receipt: { ...base, artifact_sha256: artifact } };
        }
        const m = await regexInWorker(pattern, "", body, ctx.timeoutMs);
        if (m === "timeout") return { result: "inconclusive", receipt: { ...base, error: "validator timeout" } };
        if (typeof m === "string") return { result: "inconclusive", receipt: { ...base, error: m } };
        return { result: m ? "pass" : "fail", receipt: { ...base, artifact_sha256: artifact } };
      }
      case "file_hash": {
        const { artifact, sha256: expected } = params;
        if (typeof artifact !== "string" || typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) return { result: "inconclusive", receipt: { ...base, error: "artifact and 64-hex sha256 required" } };
        const actual = sha256(ctx.artifacts.getRaw(artifact));
        return { result: actual === expected.toLowerCase() ? "pass" : "fail", receipt: { ...base, actual } };
      }
      case "http_response_match": {
        // The artifact must be a captured raw HTTP response: status line, headers, blank line, body.
        const { artifact, status, header, body_contains } = params;
        if (typeof artifact !== "string" || (status === undefined && !header && !body_contains)) return { result: "inconclusive", receipt: { ...base, error: "artifact and at least one predicate required" } };
        const raw = text(ctx, artifact);
        const sep = raw.indexOf("\r\n\r\n") >= 0 ? raw.indexOf("\r\n\r\n") : raw.indexOf("\n\n");
        if (!/^HTTP\/\d/.test(raw)) return { result: "inconclusive", receipt: { ...base, error: "artifact is not a raw HTTP response" } };
        const head = sep >= 0 ? raw.slice(0, sep) : raw;
        const body = sep >= 0 ? raw.slice(sep).replace(/^\r?\n\r?\n/, "") : "";
        const code = Number(/^HTTP\/[\d.]+\s+(\d{3})/.exec(head)?.[1]);
        if (status !== undefined && code !== status) return { result: "fail", receipt: { ...base, observed_status: code } };
        if (header) {
          const [hn, hv] = String(header).split(":").map((x) => x.trim());
          const ok = head.split(/\r?\n/).slice(1).some((l) => { const i = l.indexOf(":"); return i > 0 && l.slice(0, i).trim().toLowerCase() === hn.toLowerCase() && (hv === undefined || l.slice(i + 1).trim().includes(hv)); });
          if (!ok) return { result: "fail", receipt: { ...base, observed_status: code } };
        }
        if (body_contains !== undefined) {
          const triv = trivialPattern(String(body_contains), "substring");
          if (triv) return { result: "inconclusive", receipt: { ...base, error: triv } };
          if (!body.includes(String(body_contains))) return { result: "fail", receipt: { ...base, observed_status: code } };
        }
        return { result: "pass", receipt: { ...base, observed_status: code } };
      }
      case "submission_result": {
        // The artifact is the event's own answer-check response captured by the broker.
        // `accept` is a literal that the event's response contains on success (set at event start).
        const { artifact, accept } = params;
        if (typeof artifact !== "string" || typeof accept !== "string" || accept.length < 3) return { result: "inconclusive", receipt: { ...base, error: "artifact and accept literal required" } };
        return { result: text(ctx, artifact).includes(accept) ? "pass" : "fail", receipt: { ...base, artifact_sha256: artifact } };
      }
      default:
        return { result: "inconclusive", receipt: { ...base, error: "no core validator with that name" } };
    }
  } catch (e: any) {
    return { result: "inconclusive", receipt: { ...base, error: String(e?.message ?? e) } };
  }
}
