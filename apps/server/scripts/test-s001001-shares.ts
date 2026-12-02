/**
 * Local check: S001001-style 2-agent co-broke must not invent a Devots Approval row.
 * Run: bun run scripts/test-s001001-shares.ts
 *
 * If S001001 still has a stale Devots company payout from the old inject,
 * removes pending/on_hold company-share rows only (does not touch paid/approved agent rows).
 */
import { and, eq, inArray } from "drizzle-orm";
import { commissionPayouts } from "../src/models/commission-payouts";
import { transactions } from "../src/models/transactions";
import {
	ensurePayoutsForApprovedTransaction,
	resolveCoAgentShares,
} from "../src/services/commission-payouts";
import { db } from "../src/utils/db";

function assert(cond: boolean, msg: string) {
	if (!cond) throw new Error(msg);
}

// --- Pure unit: 50/50 co-broke → 2 rows, no Devots ---
const shares50 = resolveCoAgentShares({
	agentId: "agent-a",
	coBrokingData: {
		agents: [
			{
				internalAgentId: "agent-b",
				agentName: "Co Agent",
				commissionSplit: 50,
			},
		],
	},
} as any);
console.log(
	"unit 50/50",
	shares50.map((s) => `${s.label}:${s.percent}% company=${s.isCompany}`),
);
assert(shares50.length === 2, `expected 2 shares, got ${shares50.length}`);
assert(
	!shares50.some((s) => s.isCompany),
	"50/50 co-broke must not create Devots row",
);

// Explicit leftover Devots share (case agent listed 40 + co 40 → 20 company)
const sharesDevots = resolveCoAgentShares({
	agentId: "agent-a",
	coBrokingData: {
		agents: [
			{
				internalAgentId: "agent-a",
				agentName: "Case Agent",
				commissionSplit: 40,
			},
			{
				internalAgentId: "agent-b",
				agentName: "Co Agent",
				commissionSplit: 40,
			},
		],
	},
} as any);
console.log(
	"unit 40/40 leftover",
	sharesDevots.map((s) => `${s.label}:${s.percent}% company=${s.isCompany}`),
);
assert(
	sharesDevots.some((s) => s.isCompany && Math.abs(s.percent - 20) < 0.01),
	"expected 20% Devots leftover",
);
assert(sharesDevots.length === 3, "expected 3 rows when Devots leftover exists");

// --- DB: S001001 ---
const [tx] = await db
	.select()
	.from(transactions)
	.where(eq(transactions.caseNo, "S001001"))
	.limit(1);

if (!tx) {
	console.log("S001001 not in DB — unit checks only PASS");
	process.exit(0);
}

const resolved = resolveCoAgentShares(tx as any);
console.log(
	"S001001 resolve",
	resolved.map((s) => `${s.label}:${s.percent}% company=${s.isCompany}`),
);
assert(
	!resolved.some((s) => s.isCompany),
	"S001001 co-broke resolve must not include Devots",
);

let rows = await db
	.select({
		id: commissionPayouts.id,
		shareLabel: commissionPayouts.shareLabel,
		isCompanyShare: commissionPayouts.isCompanyShare,
		sharePercent: commissionPayouts.sharePercent,
		status: commissionPayouts.status,
	})
	.from(commissionPayouts)
	.where(eq(commissionPayouts.transactionId, tx.id));

console.log("before payouts", rows);

const pending = rows.filter(
	(r) => r.status === "pending_approval" || r.status === "on_hold",
);
const needsRebuild =
	!resolved.some((s) => s.isCompany) &&
	(rows.some((r) => r.isCompanyShare) ||
		rows.length !== 2 ||
		rows.some((r) => Math.abs(Number(r.sharePercent) - 50) > 0.05));

if (needsRebuild && pending.length === rows.length && rows.length > 0) {
	// Safe: all rows still pending — delete and recreate with fixed share logic
	await db
		.delete(commissionPayouts)
		.where(eq(commissionPayouts.transactionId, tx.id));
	console.log(`deleted ${rows.length} pending payout row(s) for rebuild`);
	await ensurePayoutsForApprovedTransaction(tx as any);
	rows = await db
		.select({
			id: commissionPayouts.id,
			shareLabel: commissionPayouts.shareLabel,
			isCompanyShare: commissionPayouts.isCompanyShare,
			sharePercent: commissionPayouts.sharePercent,
			status: commissionPayouts.status,
		})
		.from(commissionPayouts)
		.where(eq(commissionPayouts.transactionId, tx.id));
	console.log("after rebuild", rows);
} else if (
	rows.some((r) => r.isCompanyShare) &&
	!resolved.some((s) => s.isCompany)
) {
	await db.delete(commissionPayouts).where(
		and(
			eq(commissionPayouts.transactionId, tx.id),
			eq(commissionPayouts.isCompanyShare, true),
			inArray(commissionPayouts.status, ["pending_approval", "on_hold"]),
		),
	);
	console.log("removed stale Devots company payout row(s) only");
	rows = await db
		.select({
			id: commissionPayouts.id,
			shareLabel: commissionPayouts.shareLabel,
			isCompanyShare: commissionPayouts.isCompanyShare,
			sharePercent: commissionPayouts.sharePercent,
			status: commissionPayouts.status,
		})
		.from(commissionPayouts)
		.where(eq(commissionPayouts.transactionId, tx.id));
	console.log("after cleanup", rows);
}

assert(rows.length === 2, `S001001 expected 2 payout rows, got ${rows.length}`);
assert(
	!rows.some((r) => r.isCompanyShare),
	"S001001 must not have Devots company share row",
);
for (const r of rows) {
	assert(
		Math.abs(Number(r.sharePercent) - 50) < 0.05,
		`expected ~50% share, got ${r.shareLabel}=${r.sharePercent}`,
	);
}

console.log("PASS S001001 local share + payout check");
process.exit(0);
