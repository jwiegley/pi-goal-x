# Milestones

- Late tokens: `GoalAccounting` remembers the goal it stopped timing (`stoppedGoalId`). `turn_end` bills the turn's tokens to it once. A new turn (`begin`) forgets it, so a later chat turn is not billed. A complete goal is not saved in that step: its archival at the end of the same turn writes it. Saving first made the buffered turn archive early and left the goal focused.
- Original child accounting rebased the revision after a debit. Superseded by the repair: retain the debit against the original goal incarnation and check audited requirements and effective controls under its lock, independently of additive usage.
- Compaction accounting boundary: saved automatic summaries count exactly once. Installed SDK split-summary fixture reported 17 tokens on its first request; the second request failed and no entry was saved. Goal usage was 0. This undercount for unpublished summaries is accepted, not an accounting fix. Published-summary, reload, and duplicate-receipt checks remain required.
- Child shutdown: `disposeChildSession` emits `session_shutdown` when the child's extension runner has handlers. `emitSessionShutdownEvent` is not exported by the SDK, so it uses the runner. Extensions are bound inside the same `try` as the prompt, so a failed bind also disposes.
- Dialog: the tasks section is every line up to the first blank line (or the box's bottom border), not lines that start with a checkbox.
- The auditor module is imported on first use. The change grew startup source past the 830,000 byte guard, and the auditor is only needed at completion time.
- Why #203, #204 and #205 got past the tests. All three sat where the tests had a stand-in: the unit tests replaced the child session with a stub (nothing real to count or shut down), the fuzz ran with no terminal (so no dialog or dashboard) and checked what is on disk but never how many tokens a turn or audit reported, and the dialog tests drew one width and one height. The classes: (1) what goes in must come out (tokens), (2) what starts must stop (child extensions, bus listeners), (3) a list that is cut must say so, and nothing may be wider than the terminal.
- New coverage, one for each class: `tests/e2e/goal-real-flow-sdk.test.ts` (real auditor and Oracle, probe extension, token total checked against every request the mock provider served), the lifecycle fuzz (token conservation, RPC replies, dashboard widths at every step), `tests/goal-render-fuzz.test.ts` (every dashboard and dialog at random sizes). Larger runs: `FUZZ_FROM/TO/STEPS`, `RENDER_FUZZ_FROM/TO/SIZES`.
- Found by them: the old extension kept answering RPC after a reload (shared event bus), several widgets and dialogs drew past the terminal edge, the task list confirmation box threw at one column, and old checkpoint messages lost the blocked and budget-limited statuses.

## Pool generation prototype (2026-12-03)

The deterministic overlapping-delta regression reproduced the stale snapshot. A lock-free marker/token prototype passed six focused tests, including two independent writers, interrupted writer, marker replacement and unsafe storage. It is not integrated and does not yet handle snapshot publication or uncooperative external edits. An abstract two-writer/one-reader model checked 1,680 schedules with no stale accepted scan; it is not a filesystem proof.

Hera warm-write instrumentation counted 269 filesystem calls with the prototype versus 22 without it (247 additional); 196 were `lstatSync` versus 10 baseline. This is not B11 or a fleet result, and is unsuitable for release as-is. Preserve protected-path and ownership checks while investigating a lower-cost protocol. Evidence: `generation-cost.uISJTRws/result.log`, `generation-cost-breakdown.OHPAC7uu/result.log`, `snapshot-race-red.3i2pcOhK/test.log`.

## Existing-lock marker feasibility (2026-12-03)

John authorized an isolated prototype reusing per-goal lock ownership as the in-flight marker, with no global or nested lock. A private diagnostic with intentionally incomplete lock/marker safety initially passed the task-update operation gate but failed the turn gate at 533/500. Adding a candidate no-op persistence shortcut after a known successful turn flush made both operation gates pass in that private diagnostic. This is feasibility evidence only: lock capability, creation, ownership, failed token publication, external writes and crash behavior are not implemented or reviewed. Neither the private diagnostics nor their passing tests qualify the working candidate. Evidence: `lock-marker-diagnostic.Qz9GeQ39/test.log` and `lock-marker-noop-persist.OxXl9QRV/test.log`.

## Scope correction

John directed that this remain a straightforward upstream upgrade retaining the existing fork repairs. Stop benchmark work and performance-driven redesign. Prior B5/B11 and CI benchmark failures remain failures and must be reported; they are not rerun or represented as passing.

John chose to retain in-memory waiting for an abandoned gate, accepting indefinite clean shutdown and possible debit loss on forced exit. No lock-breaking or durable queue is authorized by this choice.

John chose fail-closed handling for older recovery markers whose archive destination is occupied; no automatic marker-migration mechanism is added.

John chose fail-closed manual recovery for duplicate same-incarnation archives lacking an authoritative ledger path; no canonical-path metadata is added.

Refocus 2026-12-04 07:58 UTC (next check by 08:58 UTC): John directed a straightforward v0.35.6 upgrade retaining existing fork repairs, without benchmark work or speculative redesign. Qualify the current repair and its downstream auditor adaptation, then pursue the existing publication and Hera-only approval boundaries.
