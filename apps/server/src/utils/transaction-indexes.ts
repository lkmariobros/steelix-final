import { pool } from "./db";

const TRANSACTION_INDEX_STATEMENTS = [
	`CREATE INDEX IF NOT EXISTS idx_transactions_agent_id ON transactions (agent_id)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions (status)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_case_no ON transactions (case_no)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_created_at ON transactions (created_at)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_booking_date ON transactions (booking_date)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_submitted_at ON transactions (submitted_at)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_market_type ON transactions (market_type)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_transaction_type ON transactions (transaction_type)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_agent_status ON transactions (agent_id, status)`,
	`CREATE INDEX IF NOT EXISTS idx_transactions_pending_edit ON transactions (pending_edit_request)`,
] as const;

/**
 * Columns added after first deploy (commission reject, 18 Dec 2026). Every
 * select/returning on transactions reads them, so a database without them
 * breaks case creation; add them at startup if missing.
 */
const TRANSACTION_COLUMN_STATEMENTS = [
	`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS commission_rejected_at timestamp`,
	`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS commission_rejected_by text`,
	`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS commission_reject_note text`,
] as const;

let ensurePromise: Promise<void> | null = null;

/** Idempotently add newer columns and list/filter indexes on transactions. */
export async function ensureTransactionListIndexes(): Promise<void> {
	if (!ensurePromise) {
		ensurePromise = (async () => {
			for (const statement of TRANSACTION_COLUMN_STATEMENTS) {
				try {
					await pool.query(statement);
				} catch (e) {
					const msg = e instanceof Error ? e.message : String(e);
					console.warn(`⚠️ Could not ensure transaction column: ${msg}`);
				}
			}
			for (const statement of TRANSACTION_INDEX_STATEMENTS) {
				try {
					await pool.query(statement);
				} catch (e) {
					const msg = e instanceof Error ? e.message : String(e);
					console.warn(`⚠️ Could not ensure transaction index: ${msg}`);
				}
			}
		})().catch((e) => {
			ensurePromise = null;
			throw e;
		});
	}
	return ensurePromise;
}
