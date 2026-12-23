<!-- DRAFT chapter text: describes the redcell harness. Daniel reviews and edits before submission. The tables after it are filled in by the stitcher from the broker's records. -->

### Approach in one paragraph

A small team of AI agents worked the objectives under a deterministic broker. A **captain** planned and assigned tasks, two **specialists** worked leased tasks inside throwaway sandboxes, and a **scribe** wrote the per-challenge writeups. The broker, not any model, decided what counted as verified, what a role was allowed to do, and what was recorded. A human operator (Daniel) set the scope, held the kill switch and reviewed the report.

### Methodology

1. **Plan and lease.** The captain splits the event into challenges and assigns each task to a specialist. The broker grants an exclusive, time-limited lease; when a lease lapses or a breaker trips, the task returns to the captain.
2. **Act through one narrow door.** Specialists have no shell on the host. Every command goes through the broker into a per-role container with no host mounts, no credentials and no route out except the event allowlist. The broker records each dispatch before it runs and stores the output as a content-addressed artifact.
3. **Claim with evidence.** A finding must cite saved artifacts. It starts **unverified**.
4. **Verify deterministically.** Only hash-pinned core validators (`output_match`, `file_hash`, `http_response_match`, `submission_result`) can mark a finding **verified**, by checking the saved artifact. Neither the captain nor any model can promote a finding; only a named human can, and that is recorded as a human action.
5. **Write from the record.** The scribe works from the broker's retained history and artifacts. The broker enforces the writeup structure (required sections, real artifact citations, an honest status line) and generates the verification record, the verbatim command log and the orchestration record itself.

### Tooling and harness

- **Agents:** omp coding-agent sessions, one per role, each with only the redcell tool set (built-in shell and file tools disabled). Models per role are listed in the table below.
- **Broker:** a local daemon with a SQLite event store (hash-chained), per-role tokens over a Unix socket, loop breakers (attempt cap, repeated-request cap, rate and budget caps), an out-of-band kill switch and crash recovery that never auto-retries an uncertain action.
- **Sandbox:** one locked-down container per specialist (read-only filesystem, no capabilities, resource limits, no mounts).
- **Recall:** a read-only index of earlier writeups that agents can search for hints; hints are never treated as evidence.

### Validation and failure handling

Validators run on saved artifacts and return pass, fail or inconclusive with a receipt; inconclusive and failed checks leave a finding unverified and are counted below. Loop breakers stop repeated or runaway attempts and return the task to the captain; a second trip on the same task escalates to the human. Actions whose outcome is unknown after a crash are marked uncertain and are never retried automatically. Breaker trips, uncertain actions and halts are listed in the limitations section instead of being hidden.

### Human-AI collaboration

The human operator wrote the scope allowlist, approved anything outside it (and flag submissions), kept the kill command available and reviewed the draft report before submission. Every human action appears in the record as a `human` event.

### What this approach does not guarantee

Models are not deterministic and can be wrong; a verified status means a validator confirmed a specific check on saved output, not that the finding is the best or the only explanation. The sandbox controls were tested on a local dummy target (not an escape-resistance audit). The agents only reached targets on the allowlist, and anything outside it was not tested.
