// Run marker replay in a fresh process, so synthesized legacy times cannot be reused.
import {runRecoveryRepair, runRecoveryReport} from "../../extensions/goal-recovery.ts";

const ctx = {cwd: process.argv[2]};
const report = runRecoveryReport(ctx);
const result = await runRecoveryRepair(ctx, report, async () => true);
console.log(JSON.stringify({pending: report.pendingRecoveryLedger, failures: result.failures}));
