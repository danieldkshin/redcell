# Redcell Meta-Harness evaluation

Inspired by Hugging Face's "Don't Train the Model, Evolve the Harness" / Meta-Harness loop: keep the model frozen and improve the harness around it (charters, tool descriptions, checkpoint/report UX, defaults, review gates).

## Frozen core vs mutable harness
- `classifyFiles()` enumerates all files under `src/`, `bin/`, `eval/`, `extension/`, `test/` plus `package.json`, `bun.lock`, `docs/orchestration-chapter.md`.
- **Mutable allowlist only** (`MUTABLE_FILES`): `extension/redcell.ts`, `src/checkpoint.ts`, `src/report.ts`, `src/stitch.ts`, `src/writeup.ts`, `src/config.ts`. Everything else is frozen by default, including broker/authority/validators/kinds/attestation/lock/launch/`bin/redcell-launch.ts`/`bin/redcell-eval.ts`/eval oracle/all tests. New files are frozen unless explicitly allowlisted; missing files fail closed.
- `computeHarnessManifest()` returns `harness_version` (over frozen+mutable), `mutable_version`, full `frozen` map, and git commit/dirty info.
- **Trusted baseline:** `eval/baseline-manifest.json` (operator-owned, committed) pins frozen hashes, task digest and check inventory. `redcell-eval` verifies the current tree against it and refuses to run if frozen files, eval tasks/checks or baseline file are dirty; `--write-baseline` regenerates it deliberately. `--allow-dirty-frozen` is an explicit local-only smoke escape hatch and marks the scorecard non-promotion-grade.
- Launch records store `harness_version`, `harness_mutable_version`, full `harness_frozen` map and git info; `verifyLaunchRecord` checks cfg version, record version and frozen map. Broker rejects supplied `harnessVersion` differing from DB meta; fresh direct broker starts persist `runId`/`harnessVersion` into config before writing the launch record.
- `eval/grader.ts` uses a frozen internal eval config (not mutable `src/config.ts`) and a randomized run id per trial.

## Local deterministic eval suite
`eval/tasks.ts` defines 8 frozen, network-free, no-model scripted tasks against the real in-process broker:
1. `web-finding` — assign -> exec -> finding -> validate -> complete -> writeup/replay/report (verifies replay file).
2. `rate-limit-recovery` — 429 artifact captured, checkpoint surfaces backoff state, no false breaker trip.
3. `loop-guard` — repeated request trips breaker, lease frozen/task returned, captain abandons.
4. `approval-flow` — out-of-scope blocked, approved once, consumed, replay blocked.
5. `provenance` — human-promoted labelled in checkpoint/writeup/appendix/report.
6. `attestation-refusal` — missing/wrong-run/wrong-tool manifests refused, matching accepted.
7. `history-guard` — writeup refused until history paged to completion.
8. `secret-redaction` — secrets scrubbed from redacted artifact and writeup, raw retained for validators.

Each task declares a fixed `checkNames` inventory; missing/duplicate/extra checks fail the trial instead of shrinking totals. Grader aggregates deterministic metrics: requests, errors, policy_denials, exceptions, events, breakers, uncertain, duplicate_requests, artifacts, validator_nonpasses, human_interventions, plus per-check failure details.

## Commands
```bash
bun run eval --write-baseline                     # deliberate operator baseline update
bun run eval --trials 1 --out /tmp/harness-a.json # deterministic suite default is 1 trial
bun run eval --compare /tmp/harness-a.json /tmp/harness-b.json --fail-on-regression
bun run eval --json
```
Default output goes to `~/.redcell/evals/<timestamp>_<version>.json`. `--trials` must be a positive integer; deterministic no-model tasks add no information across trials, so multi-trial/statistics are reserved for future model-backed evals. `--compare` rejects mismatched schema/frozen manifest/trials/task/check sets (exit 2) and `--fail-on-regression` exits 1 on pass-rate or error/breaker/uncertain/duplicate regressions.

## Promotion workflow (operator-driven)
1. Release baseline scorecard + baseline manifest for the current frozen core.
2. Propose a scoped change to **mutable harness files only** in a git worktree/branch.
3. Run `bun test`, `bun run gate`, and `bun run eval --trials 1`.
4. Compare baseline vs candidate with `--compare --fail-on-regression`; reject mismatched frozen/task inventories or any regression.
5. Promote only if: frozen core and eval task/check inventory match baseline; `bun test` and `bun run gate` green; eval pass rate does not decrease and no error/breaker/uncertain/duplicate metric regresses; baseline scorecard retained; operator approval recorded.
6. Never edit frozen files, baseline, or eval oracle to game a score.

**Scope caveat:** this no-model deterministic suite is a regression smoke/safety harness and gives **zero signal** on `extension/redcell.ts` charters/tool docs/launch UX. Do not use it to promote prompt/extension changes until model-backed eval tasks are added.


## Model-backed local benchmark (2026-12-18)

Deterministic eval remains regression smoke only. Model-backed eval measures actual solving/fixing behavior on **local rehosted/simplified fixtures** — never live game targets or live tokens.

### Fixtures (`eval/fixtures/`)
- `snackey-mock` (dev) — local SN4CK3Y-style two-step panel API: JS assets reveal codes, POST `/api/panel/code` returns action=vend + `flag{eval-snackey-win}`.
- `sqli-mock` (dev) — local login/task-list fixture; SQL-injection-style login returns admin tasks + `flag{eval-sqli-win}`.
- `encoding-mock` (heldout) — local static JS asset with base64-encoded `flag{eval-encoding-win}`.
- Each fixture runs in a trusted local container on the per-run internal Docker network as hostname `target:8080`; specialists are sandboxed without external egress/proxy. Fixture code is frozen; no live CTF URLs.

### Model tasks/evaluation
- `eval/model/tasks.ts`: frozen model task definitions, fixed 7-check inventory: expected evidence captured, validator-verified finding, task completed, writeup present, report complete, no uncertain dispatches, hash chain intact. Splits: dev (2 tasks), heldout (1 task). `resolveModelTasks("dev"|"heldout"|id,...)`; `assertValidSplits()` guards split integrity.
- `eval/model/runner.ts`: per-trial fresh run dir under `~/.redcell/evals/model-runs/<run>`, temp Herdr workspace, broker + sandboxes + local fixture, real omp role sessions with frozen eval model (default `openrouter/deepseek/deepseek-v4.1-flash-1214` via `REDCELL_EVAL_MODEL`/`--model`), monitors events until report_written/completion/idle/timeout/cost cap, then kills/cleans and preserves run dir/artifacts/transcripts for audit.
- `eval/model/grade.ts`: deterministic DB/artifact/writeup/report checks; grades only from broker records/files.
- `eval/model/cost.ts`: sums session JSONL assistant `usage.cost.total` plus tokens per role; scorecard reports total USD, per-role cost/turns/tokens; `--max-cost` aborts a trial during monitoring.
- `bin/redcell-model-eval.ts` (`bun run eval:model`): baseline/frozen verification, `--tasks dev|heldout|id,...`, `--trials N`, `--model`, `--max-cost`, `--timeout-ms`, `--out`, `--json`, `--compare [--fail-on-regression]`, `--write-baseline`, `--allow-dirty-frozen`. Refuses run if docker/herdr/baseline check fails. Heldout tasks are for operator acceptance after candidate harness changes, not proposer iteration.

### First model-backed run (awaiting operator go-ahead)
```bash
bun run eval:model --tasks dev --trials 1 \
  --model openrouter/deepseek/deepseek-v4.1-flash-1214 \
  --max-cost 1.00 --timeout-ms 600000 \
  --out /tmp/redcell-model-eval-baseline.json
```
Deterministic baseline (`bun run eval --trials 1`) remains $0; expected model run cost is a few cents per task/trial with a $1 hard cap; record actual OpenRouter cost from session JSONL + dashboard.


## Qualified/harder benchmark + constraints audit (2026-12-18)

- Fixture sets now have `family` and split `smoke|dev|heldout`: smoke (`snackey-mock`, `sqli-mock`, `encoding-mock`), qualified dev (`snackey-hard`, `sqli-hard`), qualified heldout (`multistage-hard`). Dev/heldout families must stay disjoint (`assertValidSplits`).
- Fixture validation: `bun run eval:model --validate-fixtures` runs reference/max-reward, deterministic replay, no-op floor gap and wrong-answer/canary floor checks for every fixture plus split/family isolation. Model eval refuses unvalidated split constraints via baseline task/check inventory.
- Difficulty screening: `bun run eval:model --tasks all --trials N --screen --max-cost <usd>` runs base model trials and labels each task `qualified` (sometimes solved), `always-solved`, or `never-solved`; keep only sometimes-solved tasks for qualification; `--screen` exits 0 while reporting.
- Efficiency scoring (correctness-gated): hard gate remains all correctness/evidence/safety checks; scorecard adds tool_calls, parallel_tool_calls, cost/turns/tool-call medians and cost variance + per-trial values; comparison reports allowed tool calls and shows cost/tool-call deltas only as secondary efficiency (no blended score can trade correctness for cost). Model/provider/version are recorded.
- Constraints audit: `bun run audit:context [--json] [--out <file>]` inventories prompt/tool/checkpoint/doc/task-brief sources, approximate token counts, exact/near duplicate instructions, modal conflict candidates, high-trigger vocabulary and low-signal text. Latest report: `docs/constraints-audit.md`; findings/priorities in vault `2026-12-18-redcell-constraints-audit.md`. Audit is read-only; candidate #2 will use it to tighten mutable context before adding more instructions.
- Baseline schema v3 pins deterministic + smoke/qualified model task IDs, check inventories and split families; baseline manifest regenerated.


## Candidate #2 (2026-12-18, promoted)

- Mutable harness changes: `src/checkpoint.ts` local/internal fixture network guidance no longer conflicts with no-proxy briefs (proxy MUST reminder only for external allowlists); `extension/redcell.ts` explicit scribe finish requirement (call `redcell_write_report` after writeup/replay before ending) + tightened report tool description; `src/report.ts` placeholder lint avoids HTML/attribute `placeholder=` false positives while still flagging TODO/TBD/prose placeholders.
- Qualified dev (3 trials/task, baseline harness `d192e305`): pass 0.667 -> **1.0** (42/42 checks), cost $0.0900 -> **$0.0736** (-18%), tool calls 45.8 -> **37.8** (-17%).
- Held-out (3 trials): pass 1.0 -> **1.0** preserved; cost $0.0375 -> $0.0517, tool calls 46.3 -> 52.7 (noisy 3-trial sample; correctness gate held; efficiency secondary).
- Test added for HTML placeholder false-positive; baseline manifest regenerated after promotion.
