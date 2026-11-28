# Technical investigation

The current per-goal protocol creates a gate and an ownership file, then validates and claims each before release. It detects live owners and reports abandoned gates. Protected file operations walk ancestors and validate opened inode identities and content. Recovery scans the existing `.lock` and `.lock.gate` formats.

A focused count of a warmed uncontended acquire/release, using the same wrapped synchronous Node filesystem methods as `tests/goal-runtime-speed.test.ts`, measured 187 calls: 166 `lstatSync`, 9 opens, 8 closes, 2 renames and 2 unlinks. This exceeds the complete upstream task-update budget of 25 calls before reading or writing the goal and ledger. After two redundant path-walk removals the entire update measured 320, and a goal turn 482. Measurements are for this checkout and machine, not lower bounds for every implementation.

The existing ledger lock uses SQLite. A SQLite goal lock might reduce JavaScript-visible calls, but Node's counter cannot see SQLite's native I/O. Such a change would not alone prove lower actual filesystem work. It would also introduce a new on-disk protocol that old goal writers do not honor. It cannot replace the current protocol until interoperability, crash release, stale-lock recovery, path safety and successor ownership have been demonstrated. Keeping both protocols may eliminate the hoped-for savings.

Potential approaches must account for atomic goal writes, pool snapshots and ledger operations as well as locking. Each requires validation under symlink swaps, concurrent processes, crash/failure injection, and legacy writers; repeat the upstream gate unchanged and measure real filesystem activity independently of the JavaScript counter.
