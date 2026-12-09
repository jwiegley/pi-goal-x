import type { GoalAuditEvent, GoalLedgerEvent } from "./goal-ledger-events.ts";
import type { OracleConsultState } from "./goal-oracle.ts";

/** Bounded working set per goal; complete history remains in the JSONL ledger. */
export interface GoalLedgerIndex {
	recent: GoalLedgerEvent[];
	activity: GoalLedgerEvent[];
	lastActivityEvent?: GoalLedgerEvent;
	audit?: GoalAuditEvent;
	auditStarted?: GoalAuditEvent;
	settledAudit?: GoalAuditEvent;
	completion?: GoalLedgerEvent;
	lifecycle?: GoalLedgerEvent;
	oracle: Map<string, OracleConsultState>;
}
