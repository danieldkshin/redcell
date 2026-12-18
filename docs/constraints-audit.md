# Redcell context / constraints audit

Totals: **8582 approx tokens** across audited sources (34313 chars, 367 instruction-like lines). Token estimates are chars/4; tool schema JSON overhead is not included.

## Source inventory

| Source | What | Chars | Approx tokens | Instructions |
|---|---|---:|---:|---:|
| `extension:captain` | extension/redcell.ts captain charter + common rules | 867 | 217 | 14 |
| `extension:specialist` | extension/redcell.ts specialist charter + common rules | 1941 | 486 | 19 |
| `extension:scribe` | extension/redcell.ts scribe charter + common rules | 4398 | 1100 | 38 |
| `extension:COMMON_RULES` | extension/redcell.ts COMMON_RULES charter + common rules | 612 | 153 | 8 |
| `tool-descriptions` | redcell tool descriptions | 3680 | 920 | 48 |
| `tool-param-descriptions` | redcell tool parameter descriptions | 585 | 147 | 24 |
| `checkpoint:captain` | broker checkpoint template (captain) | 935 | 234 | 7 |
| `checkpoint:specialist` | broker checkpoint template (specialist) | 1174 | 294 | 12 |
| `docs:operator` | docs/operator.md (appended to operator prompt) | 15044 | 3761 | 151 |
| `task-briefs` | eval fixture task briefs (operator-style brief templates) | 3114 | 779 | 30 |
| `pi:base-system` | Pi base system prompt sections (from 2026-12-18T18-02-18-117Z_01a28a51-ac85-7576-aedf-ad844dd0b7d1.jsonl) | 1963 | 491 | 16 |

## Exact duplicate instructions (cross/within source)

| Count | Sources | Instruction |
|---:|---|---|
| 2 | checkpoint:captain, checkpoint:specialist | Run: audit-run / harness audit-harness / brief v1 (run audit-run) |
| 2 | checkpoint:captain, checkpoint:specialist | Challenge: sample |
| 2 | checkpoint:captain, checkpoint:specialist | Target: http://target:8080/ |
| 2 | checkpoint:captain, checkpoint:specialist | Goal: solve it. |
| 2 | checkpoint:captain, checkpoint:specialist | Use redcell_history for full per-challenge history and redcell_artifact(hash) for saved output. |
| 2 | checkpoint:captain, checkpoint:specialist | Anything cut here is retrievable; omissions are marked. |
| 2 | docs:operator | python3 - <<PYEOF |
| 2 | docs:operator | import json, pathlib |
| 2 | docs:operator | run = pathlib.Path.home() / ".redcell/holiday-hack-2026-5n4ck3y" |
| 2 | docs:operator | events = [json.loads(l) for l in (run/"events.jsonl").read_text().splitlines() if l.strip()] |
| 2 | docs:operator | b = json.loads(e["body"]) if isinstance(e["body"], str) else e["body"] |
| 4 | task-briefs | Target: http://target:8080/ (local allowlisted host "target"; no external network/proxy). |
| 2 | task-briefs | Capture outputs as artifacts, post a finding with evidence and validate it, complete the task, and let the scribe write the writeup/replay/report. |

## Near-duplicate overlaps (Jaccard ≥ 0.72, different sources)

| Sim | Source A | Instruction A | Source B | Instruction B |
|---:|---|---|---|---|
| — | — | (none) | — | — |

## Conflict / drift candidates (positive vs never/do-not directives with shared terms)

| Shared terms | Source A | Directive A | Source B | Directive B |
|---|---|---|---|---|
| target, proxy | extension:captain | ALWAYS include the full target URL and proxy command in every task goal. | task-briefs | Target: http://target:8080/?rid=eval-rid-1 (no external network; the fixture host "target" is local and allowlisted; do not use an external proxy). |
| http, proxy | checkpoint:specialist | Every curl MUST include: -x http://proxy:3128 | task-briefs | Target: http://target:8080/?rid=eval-rid-1 (no external network; the fixture host "target" is local and allowlisted; do not use an external proxy). |
| proxy, http | docs:operator | Proxy: http://proxy:3128 (HTTP_PROXY is set; always -x http://proxy:3128 in curl) | task-briefs | Target: http://target:8080/?rid=eval-rid-1 (no external network; the fixture host "target" is local and allowlisted; do not use an external proxy). |

## High-trigger vocabulary

| Word | Count | By source | Example context |
|---|---:|---|---|
| never | 9 | extension:scribe:3, extension:COMMON_RULES:1, tool-descriptions:2, docs:operator:3 | fix every listed problem and resubmit once; never resubmit unchanged text. If it returns history_incomplete, page |
| must | 8 | extension:captain:1, extension:scribe:2, tool-descriptions:4, checkpoint:specialist:1 | is listed in the Task brief, every task goal must include it. - A finding is only proven when a validator passes ( |
| validate | 6 | task-briefs:6 | nding with the winning evidence artifact and validate it, complete the task, and let the scribe write the writeup/repl |
| always | 5 | extension:captain:1, docs:operator:4 | ell_assign. Keep goals short and concrete. - ALWAYS include the full target URL and proxy command in every task goal |
| important | 4 | extension:scribe:2, docs:operator:2 | e bullet), ## Recommendations (bullets, most important first). Before submitting the summary, re-read the Overview and |
| plan | 1 | extension:captain:1 | You are the CAPTAIN of a CTF team. You plan, assign tasks to specialists, judge findings and approve excepti |
| verify | 1 | tool-descriptions:1 | allenges. Results are hints, never evidence; verify before relying on them. redcell_note: Post a free-text note to t |
| safe | 1 | docs:operator:1 | URL) and a `taskDescription`. Re-running is safe — it merges with an existing config. ### Write a good taskDescr |
| thorough | 1 | extension:scribe:1 | ly what was not tested or not understood. Be thorough and concrete: include all relevant reasoning, commands, outputs |
| should | 1 | docs:operator:1 | er breaker` on the same command 3× / Captain should reassign; if captain_down, kill and relaunch / / 403 on a known- |

## Low-signal candidates

| Source | Reason | Text |
|---|---|---|
| tool-descriptions | long/low-density | validator: output_match {artifact, pattern, mode?: 'substring' (default, literal text) or 'regex'}, file_hash {artifact, sha256}, http_response_match {artifact, status?, header?, body_contains?}, subm… |
| docs:operator | example/reminder boilerplate | Session storage:** each role's session data lives in `~/Documents/redcell/sessions/<role>/` (for example `sessions/captain/`, `sessions/specialist-1/`, `sessions/specialist-2/`, `sessions/scribe/`, `s… |
| docs:operator | example/reminder boilerplate | Make sure `tokens=` is populated if the challenge requires a picked-up item first (e.g.… |
| docs:operator | long/low-density | Provenance/checkpoint:** checkpoints include run id, brief version, validator vs human-promoted provenance, pending approval expiry, saved assets, observed target rate-limit/backoff state, dead-end hy… |



## Candidate #2 resolution (2026-12-18)

- Proxy conflict fixed in mutable `src/checkpoint.ts`: local/internal allowlist hosts (e.g. `target`) get direct-network guidance, external allowlists keep proxy MUST reminder.
- Scribe report-completion requirement added to charter/tool description; qualified dev report-complete failures eliminated (6/6 passed post-change).
- HTML `placeholder=` attribute false-positive fixed in `src/report.ts`.
- Remaining audit opportunities for later candidates: shorten scribe charter/tool descriptions/operator doc further, trim task-brief boilerplate, keep high-trigger vocabulary limited to true invariants.
