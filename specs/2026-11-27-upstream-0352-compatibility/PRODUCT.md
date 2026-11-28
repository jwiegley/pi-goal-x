# Upstream 0.35.2 compatibility

## Outcome

Rebase the fork onto upstream `v0.35.2` while preserving fork-specific storage, locking, recovery, ledger and routing behavior. Pass upstream performance ceilings without raising or bypassing them. Publish only after verification and the required publication approvals.

## Locking requirements

Concurrent goal writers must serialize. A live owner must not lose its lock because of age. Release must not remove a successor's lock. Stale-owner recovery, abandoned-gate reporting and repair must remain safe. Protected paths must reject symlinks and unsafe ancestor changes. Switching protocols requires an upgrade window: all older goal writers must stop first. Existing stale locks and recovery state must be migrated safely; the upgraded protocol must preserve the stated guarantees.

## Performance requirements

Keep the existing runtime-speed tests and thresholds unchanged. Preserve the one-goal-write assertion. Any redesign must reduce actual work, not hide filesystem calls from the counter by moving them into native code.
