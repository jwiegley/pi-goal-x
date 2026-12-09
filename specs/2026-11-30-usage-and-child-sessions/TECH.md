# Legacy goal identity: first-work admission

Browsing must not migrate an active file. When a legacy header lacks a creation timestamp, preserve that fact separately from a permanent billing owner. The wall clock at parse time cannot identify a file. A cached pool record, goal ID, objective, or modification time alone cannot prove which file the user selected.

At selection, capture evidence tying the legacy record to its storage root, active path, file identity and exact bytes. A fresh read of unchanged bytes on the same file must represent the same selection. A byte-identical file installed by rename is a different selection. If a cache cannot supply this evidence, obtain a checked snapshot before offering the selection; do not reconstruct the original selection from a later file.

Before first mutation or attributable provider work, acquire the original per-goal lock. Compare the selected file against a fresh checked snapshot under that lock. Refuse on replacement, edit, missing file, unavailable lock or failed write. On match, persist the creation identity, preserving unrelated fields and user-authored file text. Expose the durable owner to the caller only after the write succeeds. A caller already holding the lock uses the same check without reacquiring it. Competing first-work attempts must not mint independent owners for one file.

Admission belongs before mutation callbacks, execution, auditor/Oracle startup, and billable automatic compaction—not in a usage callback after dispatch. Browse, list and inspect paths remain non-mutating. New-format files keep their existing identities.

Acceptance: compare file bytes before and after browsing; observe durable identity before the first work callback; exercise lock/write refusal and same-ID replacement (including identical bytes on a different file) without a callback or charge; reopen storage and verify subsequent usage stays with the migrated owner exactly once. Test installed host dispatch separately from storage harness evidence.

## Completion auditor provider results

Capture report text, stop reason, and uncached input and output at the provider stream boundary, before session hooks receive mutable messages. Do not expose provider-owned mutable content through partial updates. Count each reported request once, including failed or cancelled requests with usage. Starting another request invalidates the preceding report as a terminal verdict, not its debit. Session events remain useful for progress; they are not a fallback source of evidence or usage.

Acceptance: an injected session without a provider result cannot approve or report billable tokens. A successful final provider report may authorize a verdict; a missing or unsuccessful final report may not. Verify that genuine earlier usage survives later failure and that normal installed-SDK auditing still charges exactly once.

Verify SDK-generated errors against evidence independent of the prepared tool-result message. For example, a provider-reported output limit and its original tool call can establish the expected truncated-call diagnostic. Require matching call identity, order, error flag and result contents before allowing recovery. A session event or error-shaped text alone is not evidence.

## Pool snapshot concurrency

Design and verify a lock-free generation protocol that prevents stale snapshot publication from masquerading as a current pool, including overlapping writers and cold scans. Do not rely on directory mtime alone or acquire nested locks. Measure the cold and steady-state filesystem cost against the existing baseline.

Candidate to validate: a writer publishes an ownership-specific in-flight marker before each authoritative mutation and changes a unique generation token after it, before removing the marker. A cold reader accepts a snapshot only when no markers exist and the same generation is observed before and after reading it. A snapshot builder scans only between identical generations with no markers, and embeds that generation; it must not stamp a single-goal delta from an older generation as current. Overlapping writers and a writer that begins during publication therefore invalidate the candidate. An abandoned marker makes the optimization unavailable, not the goal storage unusable: readers fall back to authoritative scans; never break another writer's marker. Treat this as a hypothesis until the ordering, atomicity, crash, timestamp-independence and owner-scoped cleanup properties are demonstrated on supported filesystems.

The token protocol alone covers only cooperating writers. An in-place external edit can change file bytes without changing the goals directory mtime or generation token. Cold snapshot acceptance must therefore validate individual file identity/content evidence or use a supported authoritative change source; it must not claim an O(1) snapshot check detects uncooperative edits. Explicit refresh must retain its existing authoritative scan semantics. Account for write, archive claim/unlink, recovery claim/restore, and failed or interrupted publication, not only active-file renames.

A writer must not apply a delta to an older aggregate snapshot merely because it observes itself as the only marker: a second writer can begin and finish between that check and the first writer's token publication. Its later token can then mask the second writer's update. A publishable full scan must be associated with an already-published generation; readers reject it whenever that generation changes or any writer marker is present. Any incremental optimization needs an independently proven compare-and-swap or equivalent protocol, not a check-then-rename sequence.

John authorized an isolated prototype that reuses existing per-goal ownership as the in-flight marker, rather than creating a second marker. Goal creation must acquire its own per-goal lock; no global or nested lock is introduced. Publish the generation before releasing the relevant ownership. A failure after authoritative publication must never make the caller replay a committed debit: retain a fail-closed snapshot-invalidating marker or keep ownership until safe release. Validate every write, archive, recovery and creation path, including interrupted writers and two-goal races, before integration.

## Release scope revision

John withdrew further benchmark work and performance redesign for this upgrade. Existing measurements and failures remain evidence and are not passing gates. Retain the fork repairs and address correctness blockers without adding performance work or unrelated changes.

For an abandoned ownership gate, retain pending usage in memory and keep waiting during clean quit/reload. John explicitly accepted that the wait may be indefinite and a forced exit may lose the debit. Do not break the gate or add a durable handoff for this upgrade.

New recovery markers use a content-qualified archive destination. Existing markers retain their recorded destination; an occupied conflicting archive remains a reported failure, not an automatic marker rewrite. John accepted manual recovery for this older-marker case.

If no validated ledger path distinguishes duplicate same-incarnation archives, do not guess or add a canonical-path record for this upgrade. Preserve both archives and the pending debit; John accepted manual recovery and a potentially indefinite clean shutdown.
