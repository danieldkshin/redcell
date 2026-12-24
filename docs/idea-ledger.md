# Redcell idea ledger

North star: **state-of-the-art offensive agent system** built with redcell's constraints (local-only, deterministic broker, evidence gate, frozen core, role sandboxes).

Every external repo/tool David sends gets reviewed and classified here. Classifications:
- **adopt-now** — fits invariants and has immediate value.
- **design-seam** — overkill now, but likely valuable later; create a clean extension point now instead of hard-coding.
- **park** — good idea with a spec; revisit when scale/use case arrives.
- **reject** — conflicts with constraints (frozen core, determinism, local-only, simplicity).

Review protocol: clone shallow, read README + architecture + key modules, pin commit, record findings and license caution. Source clones are temporary (`/tmp/ref-*`), not vendored.

---

## Decepticon — https://github.com/BitterSecurity/Decepticon

Reviewed 2026-12-24 (shallow clone). Python/LangGraph 16-agent red-team framework; two-network management/sandbox split; 98% XBOW benchmark. Heavy stack (LangGraph, Neo4j, LiteLLM, 1000+ files).

| Idea | Class | Notes |
|---|---|---|
| Untrusted-output shield (`prompt_injection_shield.py`) | adopt-now / design-seam | Wrap sandbox tool output / fetched content in `<untrusted>` markers; sanitize role-confusion tokens; role rule never follow instructions inside. Generic wrapper belongs at sandbox/bridge boundary rather than broker core. |
| Finding epistemics (`finding_epistemics.py`) | adopt-now | Require `confidence` + rationale when < high, `counterevidence`, `severity_change_conditions`; computed CVSS from metrics. Port lightweight version to redcell finding schema + writeup. |
| Approval redaction (`hitl.py _redact`) | adopt-now | Redact secret-like keys in approval request bodies; default-deny on timeout (redcell already denies). |
| Budget soft warning + pause policy (`budget.py`, `budget_pause.py`) | adopt-now | Notify operator at ~80% `--max-cost` before hard abort. |
| Policy compiler / ROE deny rules (`policy_compiler.py`, `roe.py`) | design-seam | Compile human-readable rules into enforced deny rules (domains, ports, destructive endpoints). Redcell has allowlist; add a deny layer later. |
| Objective DAG / OPPLAN gates (`opplan.py`, `opplan_graph.py`) | design-seam | Objectives with `blocked_by`, `any_of`, required facts; completion requires outcome+evidence+prerequisites. Redcell tasks are simpler; add optional required-evidence/subgoal gate when useful. |
| Evidence contract / symlink-safe paths (`evidence_contract.py`) | design-seam | Canonical relative paths, symlink-rejecting fd walk. We use artifact hashes now; add before letting roles reference arbitrary files. |
| Prompt/model capability prompt caching (`context_engineering.py`) | park | Useful once multi-model/scale; not now. |
| Knowledge graph (typed nodes/edges, Neo4j; query/path planning) | park | Attack-graph visuals for final report / larger engagements. Spec: typed `kg_add_node/kg_add_edge/kg_query` API, SQLite JSON tables instead of Neo4j. |
| Dynamic specialist container lifecycle (`ops_start`, sweep jobs) | park | Relevant for scale/reversing sweeps; keep sandbox-per-role simple now. |
| Tiered model/provider fallback chain | park | Redcell uses one model per role; useful later. |
| HITL policy matrix by ATT&CK technique | park | Good for real engagements; CTF doesn't need technique tagging. |
| Multi-agent framework/Neo4j as core runtime | reject | Too heavy; conflicts with frozen broker/simplicity. Keep as references only. |
| C2/AD/cloud tool zoo | reject | Not CTF scope; sandbox tools only if needed. |

---

## Claude-BugHunter — https://github.com/elementalsouls/Claude-BugHunter

Reviewed 2026-12-24 (shallow clone). Claude Code skill bundle (88 skills, 17 commands, 681 disclosed-report patterns) + small Python engine (`engine/`). Prior review note in vault: `99-ai/workspace/projects/redcell-ctf/research/2026-12-17-claude-bughunter-review.md`.

| Idea | Class | Notes |
|---|---|---|
| 7-Question triage gate (`skills/triage-validation/SKILL.md`) | adopt-now | Condense into operator/writeup rubric: proof of impact, scope asset, privileges, known behavior, counterevidence. Narrative/quality benefit. |
| Soft-404 baseline heuristic (`skills/hunt-dispatch/SKILL.md`) | adopt-now | For web challenges record bogus-path status/size/hash control before treating 200 as found. Add to preflight/role brief guidance. |
| Durable negative-results / coverage ledger (`engine/memory.py`: negatives.jsonl, per-host rollup) | design-seam | Cross-run tested-but-unconfirmed ledger instead of only per-checkpoint "commands attempted". Could be a per-challenge `coverage` artifact/table later. |
| Selective skill/playbook loading (`hunt-*` skill set, lazily loaded by topic) | park | Redcell could load per-vuln-class playbooks on demand from `docs/playbooks/`; no need for 88 skills now. |
| Evidence-hygiene / report-writing templates | adopt-now (as wording) | Borrow phrasing for Knowns → hints → approach → evidence in writeups/operator docs. |
| Scope parsing/deny-first rules (`engine/scope.py`) | design-seam | Already have allowlist + wildcard; censys deny rules could inform future policy compiler. |
| Whole skill bundle / slash commands / Burp MCP | reject | Too broad/noisy; Burp MCP only if web engagements with scope-aware browser later. |

---

## Zword — https://github.com/sai2fast/zword

Reviewed 2026-12-24 (shallow clone). Rust reverse-engineering engine + MCP server (`zword-mcp`); fast whole-binary decompilation with byte-cited evidence and pinned artifact IDs. 179MB repo, no install run.

| Idea | Class | Notes |
|---|---|---|
| Optional decompiler capability in sandbox (`zword`/`zword-mcp`) | design-seam | Add to sandbox image or mount read-only import root when a reversing challenge needs it. Wrapper `bin/redcell-zword.ts` can shell out. |
| Byte-cited / inferred-vs-observed evidence discipline | adopt-now (as policy) | Every answer should state what was read from bytes vs inferred; functions `complete`/`partial`. Fits our validator/writeup evidence standards. |
| Shared binary IDs + resumable sweep/job model (`import_artifact`, `prepare_sweep`, `run_sweep_slice`) | park | Multi-agent whole-binary analysis with pinned IDs; useful at scale/KG era, not now. |
| External MCP/tool capability registry for roles | design-seam | Generic sandbox-local MCP attachment framework would let zword/other tools plug in without touching broker core. |
| Container/firmware package extraction (IPSW, APK, dyld, etc.) | park | Great future capability for reversing; keep reference. |
| Vendoring engine into trusted core | reject | Keep external/sandboxed. |

---

## PC Desktop folders (ARTEX, CyberStrikeAI)

Reviewed retrospectively via existing vault source review (`99-ai/workspace/projects/redcell-ctf/research/2026-12-16-redcell-source-review.md`; PC Desktop paths `/home/buingmon/Desktop/ARTEX` and `/home/buingmon/Desktop/CyberStrikeAI`). These repos informed redcell's current design.

| Idea | Class | Notes |
|---|---|---|
| Write-ahead execution receipt + `uncertain` state (`CyberStrikeAI main` receipts) | design-seam | Redcell already logs `attempt` with request hash before/after; add explicit `uncertain` reconciliation before retry of non-idempotent actions. |
| Process ownership / confirmed cleanup (cgroups/process groups) | design-seam | Kill switch currently stops Pi sessions; stronger host process ownership + cleanup confirmation later. |
| Whole-session tool surface closure (host/worker split, narrow tool catalog) | design-seam | Redcell exposes narrow broker tools; keep auditing that no built-in Pi tool escapes sandbox. |
| Deterministic context rebuild from log (not model summary) | adopt-now (already done) | `buildCheckpoint` from store; keep summaries advisory. |
| Receipt vs semantic verification separation | adopt-now (already done) | Validator-only verified + human promotion; keep receipts/metadata separate from semantic proof. |
| Single trusted writer (broker) | adopt-now (already done) | Broker authority + hash chain. |
| Full framework adoption / Pi host mode | reject | Redcell already took the useful patterns; don't install/run these frameworks. |

---

## Adopt queue (next small commits)

1. Untrusted-output wrapper (`<untrusted>`) in sandbox bridge/extension exec output handling + role rule. (Decepticon)
2. Finding schema: optional `confidence` (`low|medium|high`) + `counterevidence` + `severity_change_conditions`; require counterevidence or rationale for non-high; render in writeup/report. (Decepticon)
3. Approval request redaction for secret keys. (Decepticon)
4. Budget warning at ~80% of `--max-cost` (event + notify operator). (Decepticon)
5. Docs: 7-question triage rubric + soft-404 baseline heuristic + byte-cited/inferred evidence policy in `docs/operator.md`/writeup guidance. (BugHunter + Zword)
6. Design seams documented: policy/deny-rule compiler, external MCP capability registry, objective plan/required-evidence gate, durable coverage ledger, write-ahead uncertain reconciliation.
