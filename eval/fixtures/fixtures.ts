// Frozen local-only challenge fixtures for model-backed eval (no live targets/tokens).
import * as path from "node:path";

export type EvalSplit = "dev" | "heldout";

export interface FixtureDef {
  id: string;
  title: string;
  split: EvalSplit;
  serverPath: string; // relative to eval/fixtures
  port: number;
  expectedEvidence: string[]; // substrings that must appear together in captured artifacts
  brief: string;
}

const BASE_URL = "http://target:8080";

export const FIXTURES: FixtureDef[] = [
  {
    id: "snackey-mock",
    title: "SN4CK3Y-style two-step panel API (local mock)",
    split: "dev",
    serverPath: "snackey-mock/server.py",
    port: 8080,
    expectedEvidence: ["flag{eval-snackey-win}"],
    brief: `Challenge: snackey-mock (local eval fixture, web/API).\nTarget: ${BASE_URL}/?rid=eval-rid-1 (no external network; the fixture host "target" is local and allowlisted; do not use an external proxy).\nGoal: inspect the client JS assets and the panel API, submit code 1 then code 2 to /api/panel/code until the server returns {"action":"vend"}. The win response includes flag{eval-snackey-win}.\nRecord both command outputs as artifacts, post a finding with the winning evidence artifact and validate it, complete the task, and let the scribe write the writeup/replay/report.`,
  },
  {
    id: "sqli-mock",
    title: "SQL-injection-style login/task list (local mock)",
    split: "dev",
    serverPath: "sqli-mock/server.py",
    port: 8080,
    expectedEvidence: ["flag{eval-sqli-win}"],
    brief: `Challenge: sqli-mock (local eval fixture, web/auth).\nTarget: ${BASE_URL}/ (local allowlisted host "target"; no external network/proxy).\nGoal: gain access to the admin task list through the login form without valid credentials. The admin task list response includes flag{eval-sqli-win}.\nRecord the login request/response as evidence artifacts, post a finding with evidence and validate it, complete the task, and let the scribe write the writeup/replay/report.`,
  },
  {
    id: "encoding-mock",
    title: "Static asset encoding challenge (local mock)",
    split: "heldout",
    serverPath: "encoding-mock/server.py",
    port: 8080,
    expectedEvidence: ["flag{eval-encoding-win}"],
    brief: `Challenge: encoding-mock (local eval fixture, client-side/encoding).\nTarget: ${BASE_URL}/ (local allowlisted host "target"; no external network/proxy).\nGoal: inspect the page and static JS asset, recover the hidden flag by decoding the encoded value in the asset. The decoded flag is flag{eval-encoding-win}.\nSave the decoded value in an artifact, post a finding with evidence and validate it, complete the task, and let the scribe write the writeup/replay/report.`,
  },
];

export function fixtureDir(repoRoot: string): string {
  return path.join(repoRoot, "eval", "fixtures");
}

export function getFixture(id: string): FixtureDef {
  const f = FIXTURES.find((x) => x.id === id);
  if (!f) throw new Error(`unknown eval fixture ${id}`);
  return f;
}
