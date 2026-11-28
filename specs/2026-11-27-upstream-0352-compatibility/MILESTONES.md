# Milestones

- Rebasing the 18 fork commits onto upstream `v0.35.2` completed; all rewritten fork commits were signed. Fixed a merge-produced undefined variable by restoring the fork's ancestor validation.
- Repaired upstream refresh fixture to use a root inside the project and to prime the persisted snapshot after its metadata directory exists. Focused test passes.
- Removed two consecutive, redundant directory walks; focused lock, protected-file, atomic-write and root tests passed (33 tests). Update and turn counts fell from 331 and 495 to 320 and 482 respectively.
- Deferred auditor module loading until consultation; focused Oracle, auditor and completion tests passed. Startup gate fell from 842 KiB to 823 KiB; limit remains 781 KiB.
- Tried loading the whole completion flow lazily. The fixed-seed lifecycle test failed after the added asynchronous boundary; reverted the experiment and reran the lifecycle test successfully (23 tests). No threshold was changed.
- Isolated lock acquisition/release counts: 187 Node-visible operations. A replacement must preserve security and migrate existing recovery state; the user permits an upgrade window with no old writers. It must not merely move filesystem calls beyond the test instrumentation.
