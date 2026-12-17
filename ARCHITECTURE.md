# redcell architecture (M0-M2)

Autonomous CTF team for the SANS Holiday Hack 2026. Design record and locked decisions live in the BrainLab vault (`99-ai/to-review/2026-12-15-brainlab-mail-team-channel-design.md`, `2026-12-17-redcell-details-spec.md`, `2026-12-17-redcell-implementation-plan.md`). This file documents the code only.

## Shape

A host **broker** owns all authoritative state. Role processes (Pi sessions, built in M3) talk to it over a Unix socket with a per-role token. Nothing a role says can create `verified` status, an artifact, or an approval by itself.

```
Pi role (captain / specialist-N / scribe)  --token-->  broker.sock  -->  Broker
operator (redcell-kill, admin ops)         --admin token--> admin.sock -->  Broker
Broker -> SQLite (redcell.db, authoritative) -> events.jsonl (derived)
       -> artifacts/{raw,redacted}/<sha256>   -> Executor (docker exec) / Submitter
```

## Modules (src/)

| File | Responsibility |
|---|---|
| `config.ts` | Defaults from the accepted spec (timeouts, caps, approver, allowlist, secrets). |
| `hash.ts` | `sha256`, deterministic `canonical()` JSON. |
| `kinds.ts` | Closed, versioned event kinds (schema v1), required fields, role-to-kind matrix, `checkBody`. |
| `store.ts` | SQLite schema, hash-chained append-only events, `tx()` with derived JSONL flush, `verifyChain()`, `exportJsonl()`. |
| `artifacts.ts` | Content-addressed store (raw + redacted copy), exact-string redaction of our own secrets, 2 GB cap, visible truncation. Only the broker writes. |
| `validators.ts`, `validator-worker.ts` | Four core validators; regex runs in a Worker with a timeout. Only code that can confer `verified`. Hash-pinned. |
| `broker.ts` | Admission, state machines (task, finding, approval, dispatch), leases, approvals, loop breakers, rate/budget caps, captain-down, recovery, kill, admin ops. |
| `server.ts` | NDJSON over Unix sockets (role socket + admin socket), 0600 perms, tick timer, small client. |
| `launch.ts` | Launch record: hash-pins validators, worker, kinds and config; broker refuses to restart on mismatch. |
| `docker.ts` | `DockerExecutor` (`docker exec` into `redcell-<event>-<role>`, labelled `redcell=<event>`), `ConsoleNotifier`. |
| `types.ts` | `Executor`, `Notifier`, `Submitter` interfaces, `BrokerError`. |

`bin/redcell-broker.ts <event>` starts a broker under `~/.redcell/<event>/` (override `REDCELL_HOME`). `bin/redcell-kill.ts <event>` is the out-of-band kill: writes `KILL`, asks the admin socket to kill, and falls back to removing labelled containers.

## Event model

Envelope: `v, seq, ts, prev, hash, role, model, challenge, kind, body`. `role`/`model` come from the authenticated token, `challenge` from the sender's lease (or the task for captain posts). Roles may post only the kinds in the role matrix; broker-only kinds (`lease, dispatch, attempt, validation, task_state, approval_state, cap_hit, breaker, halt, kill, escalate, state_change`) cannot be posted.

State machines: task `leased -> done | abandoned`, lapse/breaker `leased -> open`; finding `unverified -> verified` (only via a passing `validation` event or a human promote) `| rejected | duplicate`; approval `requested -> approved -> consumed | rejected | expired`; dispatch `dispatched -> completed | uncertain`.

## Admission rules (as implemented)

- Every role request passes `gate`: kill-file check, halted check, token auth, wall-clock budget (4 h), per-role rate (30/min), team budget (200 msgs/h), captain heartbeat, lease renewal.
- `exec` requires an active lease, runs breaker checks (attempt cap 12, same request hash 3x without new evidence), checks declared `targets` against the allowlist, consumes a matching one-shot approval if out of scope, writes the `dispatch` event **before** running, then stores the output as an artifact and records the `attempt`.
- `submit` always needs an approved, request-bound approval; the submitter is event-specific and set at event start.
- `validate` runs only core validators on the finding's own evidence artifacts; `submission_result` uses the event-level `submissionAccept` literal, not a role-supplied one.
- Breaker trip: lease frozen, task returned to the captain; second trip on the same task also emits `escalate` and notifies the human.
- Captain silent > 5 min: `captain_down` (no new assignments); halt once no active lease remains. Captain activity clears it.
- Restart: `recover()` turns orphaned dispatches into `uncertain` attempts (never retried); launch record is verified first.

## Decisions made while building (not in the spec; change if wrong)

1. Added broker kinds `task_state`, `approval_state`, `state_change`, `breaker`, `escalate`, `cap_hit` to the closed kind set (schema v1).
2. Scope enforcement here is on **declared** `targets`; actual network confinement is the sandbox's job (M4, tests C3/C4).
3. Approver for out-of-scope and submissions defaults to the captain; `config.approver = "human"` routes them to the admin socket.
4. `output_match` rejects patterns shorter than 4 chars and patterns that match arbitrary text; regex mode runs in a Worker with the validator timeout. Pattern choice is still role-supplied (residual risk: a weak but non-trivial pattern).
5. Dev dependencies: `bun-types`, `typescript` (type-check only). No runtime dependencies.

## Not built yet

M3 Pi extension (`redcell.ts`, role tool surface, push/steer, checkpoints), M4 sandbox + dummy target + 9 hard-gate tests, M5 scribe writer + past-CTF search, M6 live smoke run. Checkpoint template and the `sandbox_exec` tool belong to M3.

## Tests

`bun test` (24 tests): hash chain and tamper detection, JSONL derivation, authority (forged `verified`, cross-role token, consumed approval replay, artifact writes impossible), admission (scope, approvals, breakers, rate/budget, leases, captain-down), recovery, redaction/cap/truncation, submission flow, kill, launch-record pinning, socket round trip. Containment and network tests (C1-C4, K1 with real containers) are M4.
