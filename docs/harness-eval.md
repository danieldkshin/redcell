# Redcell Meta-Harness evaluation

Inspired by Hugging Face's "Don't Train the Model, Evolve the Harness" / Meta-Harness loop: keep the model frozen and improve the harness around it (charters, tool descriptions, checkpoint/report UX, defaults, review gates).

## Frozen core vs mutable harness
- **Frozen security/oracle files** (`FROZEN_FILES` in `src/harness.ts`): broker authority, validators, kinds, attestation, lock, server/store/artifacts, launch record, hash, harness manifest, `eval/grader.ts`, `eval/tasks.ts`, `test/gate/gate.ts`. A candidate harness must never modify these.
- **Mutable harness files** (`MUTABLE_FILES`): `extension/redcell.ts`, `src/checkpoint.ts`, `src/report.ts`, `src/stitch.ts`, `src/writeup.ts`, `src/config.ts`, `bin/redcell-launch.ts`.
- `computeHarnessManifest()` hashes both surfaces; `version` is the hash of the mutable surface. `verifyFrozenCore()` fails closed if a frozen file changed relative to a recorded manifest.
- Launch records carry `harness_version`; checkpoints, reports and broker meta include it for provenance.

## Local deterministic eval suite
`eval/tasks.ts` defines 5 frozen, network-free, no-model scripted tasks against the real in-process broker:
1. `web-finding` — assign -> exec -> finding -> validate -> complete -> writeup/replay/report.
2. `rate-limit-recovery` — 429 surfaced in checkpoint; recovery does not false-trip breaker.
3. `loop-guard` — repeated identical request trips breaker; task returns to captain / can be abandoned.
4. `approval-flow` — out-of-scope action blocked, approved once, consumed; replay rejected.
5. `provenance` — human-promoted finding labelled human-promoted in checkpoint/writeup/report.

`eval/grader.ts` runs each task over N trials, scores checks, and aggregates deterministic metrics: requests, tool errors, events, breakers, uncertain actions, duplicate-request count, artifacts.

## Commands
```bash
bun run eval --trials 2 --out /tmp/harness-a.json
bun run eval --trials 2 --out /tmp/harness-b.json
bun run eval --compare /tmp/harness-a.json /tmp/harness-b.json
bun run eval --json
```
Default output goes to `~/.redcell/evals/<timestamp>_<version>.json`. The CLI exits non-zero if any eval task fails.

## Promotion workflow (operator-driven)
1. Record baseline scorecard for the current harness.
2. Propose a scoped change to mutable harness files only in a git worktree/branch.
3. Run `bun test`, `bun run gate`, and `bun run eval --trials N`.
4. Compare candidate vs baseline with `--compare`; promote only on meaningful improvement across trials and green security/unit/gate checks.
5. Record the promoted `harness_version`, keep prior scorecards, and roll back by reverting mutable files if needed.
6. Human operator approval is required before promotion; never edit frozen files or the eval oracle to game a score.

Future model-backed evals can reuse the same task contract and scorecard while keeping `eval/tasks.ts` / `eval/grader.ts` frozen.
