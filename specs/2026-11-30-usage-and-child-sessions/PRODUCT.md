# Count all goal tokens, end child sessions cleanly, show the whole task list

Issues #203, #204 and #205 (all from one tester on 0.35.4).

## Behavior

- Count uncached input and output tokens for goal turns (including completion, pause and block), completion audits (including rejected, failed or aborted audits), and Blocker Oracle consultations.
- For automatic compaction, count the reported usage in each saved summary entry exactly once against its original goal. If compaction fails or is cancelled before Pi saves the summary, its usage can be missing from the goal budget. Do not estimate missing tokens.
- Listing or inspecting an old goal without a creation timestamp must not rewrite its file. Before the first operation that can spend tokens for that goal or change it, recheck the selected file under the goal lock and save a permanent identity. If the selected file changed, was replaced, or the identity could not be saved, do not start the operation. Later usage belongs to that saved identity, not to another goal with the same ID.
- A turn that does not belong to a goal (an ordinary chat while the goal is paused) is not billed to it.
- The auditor and the Oracle end the extensions they start with `session_shutdown` before disposing the session, even when the audit fails.
- The confirmation dialog keeps a task and its wrapped contract lines together. If the terminal is too short for the list, the dialog says how many lines are not shown.
- Clean quit and `/reload` wait for already reported usage to be saved to the original goal before Pi disposes the extension. If another writer holds the lock, shutdown retries with backoff; it does not break the lock or require the user to reopen Pi. Forced termination and crash recovery are outside this guarantee.
- For completion audits, project extensions may observe the provider request body. A change is allowed only for fields explicitly verified for that provider format not to change audit controls or evidence. Other body changes must stop the request before transmission. A refused request cannot authorize completion or erase usage from earlier requests. Executor and Oracle requests are unchanged.
- Completion audits require a concrete model. If the inherited or configured auditor is a Pi virtual model, leave the goal open and direct the user to select a concrete auditor in `/goal-settings`. This does not restrict executor or Oracle routing.
- Only the auditor provider’s results supply verdict evidence and token counts. Session events may update the progress display, but cannot approve a goal or add to its bill. Without a verifiable successful final report, leave the goal open and count only usage the provider actually reported. Injected test sessions follow the same rule.
- A completion audit may recover from a tool-call error without an executed tool result only if the error can be independently verified. Otherwise send no follow-up request, leave the goal open, and retain earlier reported usage on the original goal.
- If a deferred history event cannot be serialized or exceeds the ledger line-size limit, save a bounded diagnostic identifying the original goal and event type, not a substitute verdict. Quit and reload wait for that diagnostic, all other valid events, and reported usage. Storage and lock errors remain retryable.

## Not changed

- Nothing is added to a request, a tool schema or the tool list. No new command, setting or tool.
- Budget enforcement before and between child requests (asked for in #203) is not done: the SDK gives no hook between a child's requests, and stopping an audit part way would skip verification.
- Selective extension inheritance for child sessions (#196, #205) stays open.

- Persisted pool snapshots must not hide concurrent goal writes or archives. Preserve fast reads using a lock-free generation protocol; do not add nested locks. Measure its filesystem cost.

## Release scope revision

John directed a straightforward upgrade while retaining existing fork repairs. Stop benchmark work and performance-driven redesign; do not expand the upgrade for benchmark optimization. Preserve and report already observed benchmark failures rather than describing them as passes. Continue to protect existing user data and the accepted accounting and completion behavior.

John confirmed keeping the existing in-memory retry policy for an abandoned goal-lock gate. Clean quit or reload may wait indefinitely while reported usage remains pending. A forced exit can lose that in-memory debit; no lock is broken and no durable queue is introduced.

John confirmed preserving fail-closed behavior when an older recovery marker names an occupied archive. Files remain untouched; recovery may need manual intervention and pending usage may delay shutdown.

John confirmed fail-closed handling when two archives for one incarnation have no authoritative ledger path. Both archives and pending usage remain untouched; clean shutdown may wait for manual recovery.
