// Broker-side role attestation. Plain Pi sessions (no extension) cannot act as roles:
// every role request and subscribe handshake must present this client manifest plus the
// current run id, and the tool list must match the pinned role tool matrix.
export const ATTEST_PROTOCOL = 1;

export interface ClientAttestation {
  kind: "redcell-extension";
  protocol: number;
  role: string;
  run_id: string;
  tools: string[];
}

const COMMON = [
  "redcell_status", "redcell_checkpoint", "redcell_history", "redcell_artifact",
  "redcell_recall", "redcell_note", "redcell_escalate",
];
const CAPTAIN = [...COMMON, "redcell_validate", "redcell_assign", "redcell_decide", "redcell_abandon"];
const SPECIALIST = [
  ...COMMON, "redcell_validate", "sandbox_exec", "redcell_observe", "redcell_hypothesis",
  "redcell_finding", "redcell_flag_candidate", "redcell_request_approval", "redcell_submit",
  "redcell_complete_task", "redcell_save_asset",
];
const SCRIBE = [...COMMON, "redcell_write_report", "redcell_write_writeup", "redcell_write_replay", "redcell_save_asset"];

export function expectedTools(role: string): string[] {
  if (role === "captain") return [...CAPTAIN].sort();
  if (role.startsWith("specialist")) return [...SPECIALIST].sort();
  if (role === "scribe") return [...SCRIBE].sort();
  return [];
}

export function clientAttestation(role: string, runId: string): ClientAttestation {
  return { kind: "redcell-extension", protocol: ATTEST_PROTOCOL, role, run_id: runId, tools: expectedTools(role) };
}

/** Returns an error code/message pair when the client manifest is missing or does not match. */
export function checkAttestation(role: string, runId: string, client: unknown): { code: string; message: string } | null {
  const c = client as Partial<ClientAttestation> | null | undefined;
  if (!c || c.kind !== "redcell-extension" || c.protocol !== ATTEST_PROTOCOL) {
    return { code: "attestation_required", message: "role request must come from the pinned redcell Pi extension" };
  }
  if (typeof c.run_id !== "string" || c.run_id !== runId) {
    return { code: "run_mismatch", message: "role request run id does not match the active broker run" };
  }
  if (c.role !== role) {
    return { code: "attestation_mismatch", message: "attestation role does not match token role" };
  }
  const expected = expectedTools(role);
  const got = Array.isArray(c.tools) ? [...new Set(c.tools.map(String))].sort() : [];
  if (got.join(",") !== expected.join(",")) {
    return { code: "tool_manifest_mismatch", message: `tool manifest does not match role ${role}` };
  }
  return null;
}
