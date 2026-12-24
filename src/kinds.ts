// Closed, versioned set of event kinds (schema v1) and required body fields.
export const SCHEMA_VERSION = 1;

export type FieldType = "string" | "number" | "array" | "object" | "boolean";
export interface KindSpec {
  required: Record<string, FieldType>;
  optional?: Record<string, FieldType>;
  broker: boolean; // broker-only: never accepted via `post`
}

export const KINDS: Record<string, KindSpec> = {
  task: { required: { goal: "string", assignee: "string", challenge: "string" }, optional: { scope: "string", task_id: "string", state: "string" }, broker: false },
  observation: { required: { text: "string" }, optional: { artifact: "string", challenge: "string" }, broker: false },
  hypothesis: { required: { text: "string" }, optional: { basis: "array" }, broker: false },
  attempt: { required: { task_id: "string", dispatch_id: "string", request_hash: "string", state: "string" }, optional: { command: "string", result_artifact: "string", exit: "number", note: "string" }, broker: true },
  finding: { required: { claim: "string", evidence: "array" }, optional: { validator: "string", confidence: "string", counterevidence: "string", severity_change_conditions: "string", confidence_rationale: "string" }, broker: false },
  "flag-candidate": { required: { value_ref: "string" }, optional: {}, broker: false },
  "approval-request": { required: { action: "string", request_hash: "string", reason: "string" }, optional: { targets: "array" }, broker: false },
  decision: { required: { ref: "number", ruling: "string", reason: "string" }, optional: {}, broker: false },
  note: { required: { text: "string" }, optional: { challenge: "string" }, broker: false },
  escalation: { required: { kind: "string", reason: "string" }, optional: { task_id: "string", challenge: "string" }, broker: false },
  // broker-only kinds
  lease: { required: { task_id: "string", role: "string", state: "string" }, optional: { expires_at: "number", reason: "string" }, broker: true },
  dispatch: { required: { dispatch_id: "string", task_id: "string", request_hash: "string", command: "string" }, optional: { targets: "array", kind: "string" }, broker: true },
  validation: { required: { finding_id: "number", validator: "string", result: "string", receipt: "object" }, optional: {}, broker: true },
  task_state: { required: { task_id: "string", state: "string" }, optional: { reason: "string" }, broker: true },
  approval_state: { required: { approval_seq: "number", state: "string" }, optional: { reason: "string" }, broker: true },
  cap_hit: { required: { what: "string" }, optional: { detail: "string" }, broker: true },
  breaker: { required: { task_id: "string", breaker: "string", trips: "number" }, optional: { detail: "string" }, broker: true },
  halt: { required: { reason: "string" }, optional: {}, broker: true },
  kill: { required: { by: "string" }, optional: { detail: "object" }, broker: true },
  escalate: { required: { task_id: "string", reason: "string" }, optional: {}, broker: true },
  state_change: { required: { what: "string" }, optional: { detail: "string" }, broker: true },
};

/** Which kinds each role may emit through `post`. Broker-only kinds are never listed. */
export const ROLE_KINDS: Record<string, string[]> = {
  captain: ["task", "decision", "note", "hypothesis", "observation", "escalation"],
  specialist: ["observation", "hypothesis", "finding", "flag-candidate", "approval-request", "note", "escalation"],
  scribe: ["note", "observation", "escalation"],
};

export function roleClass(role: string): "captain" | "specialist" | "scribe" | "other" {
  if (role === "captain") return "captain";
  if (role.startsWith("specialist")) return "specialist";
  if (role === "scribe") return "scribe";
  return "other";
}

/** Kinds that need the sender to hold a lease (challenge comes from the lease). */
export const NEEDS_LEASE = new Set(["observation", "hypothesis", "finding", "flag-candidate", "approval-request"]);

export function checkBody(kind: string, body: unknown): string | null {
  const spec = KINDS[kind];
  if (!spec) return `unknown kind ${kind}`;
  if (body === null || typeof body !== "object" || Array.isArray(body)) return "body must be an object";
  const b = body as Record<string, unknown>;
  const t = (v: unknown): FieldType => (Array.isArray(v) ? "array" : (typeof v as FieldType));
  for (const [k, ty] of Object.entries(spec.required)) {
    if (!(k in b)) return `missing field ${k}`;
    if (t(b[k]) !== ty) return `field ${k} must be ${ty}`;
  }
  for (const [k, v] of Object.entries(b)) {
    const ty = spec.required[k] ?? spec.optional?.[k];
    if (!ty) return `unexpected field ${k}`;
    if (t(v) !== ty) return `field ${k} must be ${ty}`;
  }
  return null;
}
