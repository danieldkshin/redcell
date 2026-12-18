---
status: active
current_step: P0 process hardening implemented (run identity/lock, fail-closed attestation, kill/crash hygiene, checkpoint/brief provenance, run-scoped sessions)
next_action: agree bounded SQL objective run; then start redcell roles
blocked_by: live solve scope approval
last_updated: 2026-12-18
---

# redcell tracker

Design decisions and execution history: BrainLab `99-ai/to-review/2026-12-15-brainlab-mail-team-channel-design.md`. Code structure: `ARCHITECTURE.md`.

## 2026-12-17 09:08 MST: SQL challenge proxy

- Production CONNECT proxy, curl/CA sandbox image and CLI integration built. Exact host/port allowlist and public IPv4-only resolution; no wildcard or TLS interception. Specialists have only the internal network; proxy alone also joins the outbound bridge.
- Tests: 44 unit tests, clean typecheck, original gate 10/10 and proxy gate 11/11. Proxy kill removes all event-labelled containers, including the proxy.
- Read-only check through a scripted broker specialist: initial login page HTTP 200; one session cookie; repeat GET with cookie jar succeeds. Direct sandbox bypass fails. No LLM roles launched, login attempted, reset, injection or completion.
- Cookie-count diagnostic initially had an awk quoting error; corrected with a count-only check. Docker cp into the read-only container failed; the private runtime URL was then streamed into sandbox tmpfs through docker exec. Neither failure changed the target.
- Evidence retained in private runtime `~/.redcell/sqli-access/`; all event containers/network removed. `.DS_Store` left untouched. No push.

## 2026-12-18 10:20 MST: P0 process hardening

- Implemented P0 plan from team audit: run identity/manifest + single-writer `broker.lock` + stale-crash archive; broker-side extension/tool-manifest attestation (`src/attest.ts`); idempotent kill with fallback kill record and process/tail/broker reaping; run-scoped fresh broker sessions; brief versioning/history; checkpoint provenance (validator vs human-promoted), approval expiry/escalation, saved-asset manifest, observed 429/backoff, dead-end hypotheses and next action; scribe history-completion guardrail; URL token/dna secret auto-redaction; archive-aware offline report rebuild (`src/session-audit.ts`).
- Docs updated: `docs/operator.md` section 0 + launch checklist; `ARCHITECTURE.md` P0 hardening notes.
- Verification: `bun test` 55/55 pass; `tsc --noEmit` clean; `bun run gate` 10/10 pass (real Docker gate). Stray `sessions/holiday-hack-2026-5n4ck3y` removed. All changes committed locally; push status per vault-guard.

## 2026-12-18 10:35 MST: evaluator milestone scaffold

- Added Meta-Harness manifest (`src/harness.ts`), deterministic local eval suite (`eval/tasks.ts`, `eval/grader.ts`, 5 frozen tasks), CLI (`bin/redcell-eval.ts`, `bun run eval`), tests (`test/harness-eval.test.ts`) and docs (`docs/harness-eval.md`).
- Wired `harness_version` into launch records, configs, broker meta/status, checkpoint header and report run record/frontmatter.
- Frozen security/oracle files cannot be changed by candidate harnesses; promotion requires tests + gate + multi-trial eval comparison + operator approval. Eval CLI not run yet (awaiting operator go-ahead).

## 2026-12-18 10:55 MST: eval blockers fixed after team audit

- Team audit blockers addressed: frozen-by-default manifest over all `src/bin/eval/extension/test` files + package/bun.lock/chapter (missing/unclassified fail closed); operator-owned `eval/baseline-manifest.json` trust anchor; `redcell-eval` enforces baseline/frozen/task/check inventory and rejects dirty baseline unless explicit `--allow-dirty-frozen`; frozen internal grader config + randomized trial run ids; 8 eval tasks with fixed check inventories and stronger assertions; metrics split errors/policy_denials/exceptions; compatible comparison + regressions; provenance wiring (launch record frozen map/git, broker rejects mismatched harnessVersion, fresh broker persists config runId/harnessVersion).
- Docs updated (`docs/harness-eval.md`, `docs/operator.md`, `ARCHITECTURE.md`). `bun test` (60 tests) clean; `tsc` clean; `bun run gate` 10/10. Eval CLI still not run (awaiting operator go-ahead).

## 2026-12-18 11:15 MST: model-backed eval milestone

- Added local-only frozen fixtures (`snackey-mock`, `sqli-mock` dev; `encoding-mock` heldout) via Python servers in trusted containers on internal net as `target:8080`; `src/sandbox.ts` `fixtureUp/fixtureHealthy`.
- Added frozen model task defs/grader/cost accounting/runner/CLI: `eval/model/{tasks,grade,cost,runner}.ts`, `bin/redcell-model-eval.ts` (`bun run eval:model`), schema-v2 model scorecard with fixed 7-check inventory, per-role/total USD + tokens from session JSONL, max-cost abort, temp Herdr workspace + run-scoped sandboxes, dev/heldout splits.
- Baseline schema v2 pins deterministic + model task/check inventories; baseline manifest regenerated. Added `test/harness-model-eval.test.ts` (fixture contracts, cost parser, grader checks, splits/baseline/compare) — no real model calls in tests.
- Verification: `bun test` 64/64 pass; `tsc` clean; docs updated (`docs/harness-eval.md`, `docs/operator.md`, `ARCHITECTURE.md`).
- First model-backed dev run (`deepseek-v4.1-flash-1214`, 1 trial): 12/14 checks, pass 0.5, cost $0.0150; snackey-mock solved/validated but runner idle-cutoff killed scribe mid-writeup. Fixed runner completion predicate (wait for terminal tasks + eval agents idle + no session/event activity; commit `f03067b`, 65 tests pass, baseline regenerated). Rerun: 14/14 checks, pass 1.0, actual OpenRouter cost $0.026373 total (captain $0.0053/16 turns, specialist-1 $0.0045/27, scribe $0.0166/18; snackey 38s/$0.009, sqli 83s/$0.018). Scorecards `/tmp/redcell-model-eval-baseline.json` and `/tmp/redcell-model-eval-baseline2.json`; workspaces/containers cleaned.

## 2026-12-18 11:35 MST: held-out model eval baseline

- Ran held-out task `encoding-mock` once on frozen `openrouter/deepseek/deepseek-v4.1-flash-1214` (harness `9c2f526e64ccf2c7`, baseline v2): 7/7 checks, pass 1.0, 96s wall, actual OpenRouter cost **$0.006782** (captain $0.0012/6 turns, specialist-1 $0.0023/13, scribe $0.0033/10). Scorecard `/tmp/redcell-model-eval-heldout-baseline.json`. Held-out baseline locked; do not rerun until a candidate harness improves dev results.

## 2026-12-18 12:05 MST: harness candidate #1 promoted

- Candidate #1 (mutable only: `extension/redcell.ts` scribe charter/tool docs; `src/report.ts` line/snippet lint diagnostics; `src/stitch.ts` offending-digit diagnostic) promoted at harness `e815d4362d7e7b2d`.
- Verification: `bun test` 65/65, tsc clean, gate 10/10, deterministic eval 39/39. Model dev: 14/14 pass, cost $0.018104 vs baseline $0.026373 (-31%), scribe $0.0095/18 turns vs $0.0166; heldout: 7/7 pass, cost $0.005029 vs baseline $0.006782 (-26%); both `--compare --fail-on-regression` exit 0. Baseline manifest regenerated to record promoted harness/mutable version.
- Next candidate idea: refine `src/report.ts` placeholder lint to avoid false-positive on HTML `placeholder=` attributes observed during candidate #1.

## 2026-12-18 12:25 MST: external research notes

- Reviewed "Harness Adapters — Train Your Model to Your Harness" (HF) and "DeepSeek Is About To Crack Recursive Self-Improvement" (BetterWay). Notes recorded in vault `2026-12-18-redcell-improvements.md`.
- Implications: current model eval is saturated (100% baseline on dev+heldout); next eval iteration needs qualified/harder tasks + fixture oracle/floor/determinism validation and efficiency-aware scoring; keep Meta-Harness loop human-gated with frozen core/oracle; AI proposer loop is a candidate next milestone; LoRA harness adapters only relevant if self-hosting open models or evaluating across multiple models.

## 2026-12-18 12:40 MST: team review of video ideas

- Captain polled specialist-1, specialist-2, scribe on Harness Adapters + DeepSeek RSI video ideas. Consensus: A (qualified/harder eval suite + oracle/floor/determinism validation) useful now top priority; B (correctness-gated efficiency scoring) useful now secondary; C (AI proposer loop) defer until suite has headroom and guarded diff loop; D (LoRA harness adapters) defer RL infra, adopt cheap 2-model transfer check later; E (DeepSeek/RSI) narrow parallel-tool + model-version telemetry only; reject vendor RSI claims/DeepSeek-only playbooks. Pre-run scorer-trust blockers already fixed in `982e22b`. Notes added to vault improvements doc.

## 2026-12-18 13:05 MST: qualified benchmark + constraints audit

- Added harder local fixtures `snackey-hard` (dev web-state), `sqli-hard` (dev web-auth), `multistage-hard` (heldout web-chain); existing fixtures marked `smoke`. Fixture family metadata + disjoint dev/heldout family guard.
- Added fixture validation pipeline (`eval/model/validate.ts`, `--validate-fixtures`): reference max reward, deterministic replay, no-op floor gap, wrong-answer/canary floor, split/family checks — all 6 fixtures PASS.
- Added `--screen` labels (qualified/always-solved/never-solved); efficiency scoring correctness-gated: tool_calls, parallel_tool_calls, medians/variance, per-trial values, comparison secondary columns; baseline schema bumped v3 and regenerated.
- Added constraints audit tooling (`eval/context-audit.ts`, `bin/redcell-context-audit.ts`, `bun run audit:context`). Audit report `docs/constraints-audit.md`: ~8582 approx tokens across audited sources (role prompt + tool descriptions + checkpoint + brief subset ~3.2K tokens); found real proxy conflict (checkpoint/specialist MUST use proxy vs fixture brief "no external proxy"), scribe charter ~1100 tokens, tool descriptions ~920 tokens, operator doc ~3761 tokens appended to operator; high-trigger counts (never 9, must 8, validate 6, always 5, important 4); low-signal candidate snippets. Vault doc `2026-12-18-redcell-constraints-audit.md` created.
- Verification: `bun test` 67/67 pass; `tsc` clean. No model screening/qualified baseline run yet (awaiting go-ahead; cost ~$0.1-0.3).

## 2026-12-18 13:25 MST: qualified model screening + pre-registration

- Fixture validation passed all 6 fixtures. Difficulty screening (base `deepseek-v4.1-flash-1214`, 3 trials/task, `--screen`, $240s timeout): `snackey-hard` 1/3, `sqli-hard` 2/3, `multistage-hard` 2/3 -> all 3 qualified; total cost **$0.11188** (dev $0.079697, heldout $0.032184). All trials captured evidence/validator/writeup; only failure was intermittent `report complete` (scribe sometimes ended after replay without writing the report).
- Pre-registered qualified splits frozen in `eval/model/qualified-splits.ts`; `assertValidSplits` enforces dev/heldout family disjointness and exact pre-registered IDs. Baseline v3 regenerated at harness `d192e3059fd912ee`.
- Scorecards: `/tmp/redcell-model-screen-dev.json`, `/tmp/redcell-model-screen-heldout.json`. Next: candidate #2 constraints-audit context tightening, evaluated on qualified dev/heldout 3 trials; heldout locked until dev improves.

## 2026-12-18 14:00 MST: candidate #2 promoted (constraints audit fixes)

- Implemented candidate #2 mutable harness changes: checkpoint local/internal allowlist network guidance removes proxy conflict; scribe charter/tool desc add explicit report-completion requirement; writeup lint ignores HTML `placeholder=` attribute false positives.
- Re-baselined qualified suite at frozen d192e305: dev baseline 0.667 (4/6), 40/42 checks, $0.0900, 45.8 tool calls; heldout baseline 3/3, 21/21, $0.0375.
- Candidate #2 harness 5ff064489f41d409: dev 1.0 (6/6), 42/42 checks, $0.0736 (-18% cost vs dev baseline), tool calls 37.8 (-17%); compare `--fail-on-regression` exit 0. Heldout 3/3, 21/21, $0.0517 (cost noise up vs baseline; correctness preserved), compare exit 0.
- Added regression test for HTML placeholder attr; baseline regenerated after promotion. Scorecards `/tmp/qual-baseline-{dev,heldout}.json`, `/tmp/qual-cand2-{dev,heldout}.json`. Candidate #2 promoted; dev qualified suite now saturated at 1.0 — reassess next (harder tasks or context/efficiency/model transfer) before more prompt tuning.

## 2026-12-18 15:30 MST: team discussion on saturated suite

- Team consensus after candidate #2 and harder mocks all always-solved: stop synthetic mock optimization; prioritize live/archived real challenge use + instrumentation, finish cheap second-model transfer check (baseline+candidate, dev+heldout with cap; DeepSeek-family caveat), only build fixture(s) from observed real failures, low-risk context hygiene only, defer proposer loop until trusted gates + real failure corpus. Missing discriminating dimensions listed (long-horizon/compaction, stateful browser/auth, ambiguity/decoys/injection, exploit chains, multi-agent coordination, writeup quality, tool/429/uncertainty, failure-recovery efficiency, anti-memorization hidden variants). No further synthetic eval spend until reassessment.

## 2026-12-18 16:15 MST: second-model transfer check (C)

- Model2 `openrouter/deepseek/deepseek-v4.1-flash`, 3 trials/task, baseline (pre-candidate2 mutable files at beebaa7) vs candidate #2 (99cd662):
  - dev baseline 0.667 (38/42), $0.1521, 55.3 tool calls -> candidate 0.833 (41/42), $0.1340, 51 tool calls; compare exit 0.
  - heldout baseline 1.0 (21/21), $0.0733 -> candidate 0.667 (18/21), $0.0483; one trial abandoned both tasks; compare --fail-on-regression exit 1.
- Transfer spend ~$0.408. Result mixed/weak (same DeepSeek family; 3 trials noisy); no code changes. Team consensus: stop synthetic eval spend; instrument real live/archived challenge traces and build future fixtures only from observed failures; consider more trials/other model only after reassessment.
