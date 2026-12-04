/**
 * READ-ONLY preview: what the leadership ladder would pay for primary cases
 * that are verified / converted / approved, under a given set of rates.
 *
 * Writes nothing. Compare "before" (rows stored now) with "after" (ladder result).
 *
 * Usage (rates in order: Sales Leader, Team Leader, Group Leader, Supreme Leader):
 *   bun run scripts/preview-lb-recalc.ts 5 9 7 5
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import { leadershipBonusPayments } from "../src/models/auth";
import { commissionPayouts } from "../src/models/commission-payouts";
import { transactions } from "../src/models/transactions";
import { db } from "../src/utils/db";
import {
	allocateLeadershipBonus,
	getLeadershipChain,
} from "../src/services/leadership-bonus";

const args = process.argv.slice(2).map((a) => Number(a));
if (args.length !== 4 || args.some((n) => !Number.isFinite(n) || n < 0 || n > 100)) {
	console.error("Give four rates (0-100): Sales Leader, Team Leader, Group Leader, Supreme Leader");
	process.exit(1);
}
const rates = args;

const txs = await db
	.select({
		id: transactions.id,
		caseNo: transactions.caseNo,
		status: transactions.status,
		convertedAt: transactions.convertedAt,
	})
	.from(transactions)
	.where(
		and(
			eq(transactions.marketType, "primary"),
			inArray(transactions.status, ["verified", "converted", "approved"]),
		),
	);

let beforeTotal = 0;
let afterTotal = 0;

for (const tx of txs) {
	const closers = await db
		.select({
			payeeAgentId: commissionPayouts.payeeAgentId,
			netCommission: commissionPayouts.netCommission,
		})
		.from(commissionPayouts)
		.where(
			and(
				eq(commissionPayouts.transactionId, tx.id),
				eq(commissionPayouts.payoutType, "negotiator"),
				eq(commissionPayouts.isCompanyShare, false),
			),
		);

	const before = await db
		.select({
			downline: leadershipBonusPayments.downlineAgentId,
			upline: leadershipBonusPayments.uplineAgentId,
			tier: leadershipBonusPayments.uplineTier,
			rate: leadershipBonusPayments.leadershipBonusRate,
			amount: leadershipBonusPayments.leadershipBonusAmount,
			status: leadershipBonusPayments.status,
		})
		.from(leadershipBonusPayments)
		.where(
			and(
				eq(leadershipBonusPayments.transactionId, tx.id),
				ne(leadershipBonusPayments.status, "cancelled"),
			),
		);

	console.log(`\n=== ${tx.caseNo ?? tx.id} | status=${tx.status} | converted=${tx.convertedAt?.toISOString() ?? "n/a"}`);
	if (closers.length === 0) {
		console.log("  no negotiator payout rows: cannot compute base (skipped)");
		continue;
	}

	for (const c of closers) {
		if (!c.payeeAgentId) continue;
		const base = Number(c.netCommission);
		const asOf = tx.convertedAt ?? new Date();
		const chain = await getLeadershipChain(c.payeeAgentId, asOf);
		const res = allocateLeadershipBonus(
			base,
			chain.map((n) => ({ agentId: n.agentId, tier: n.tier, active: n.active })),
			rates,
		);

		const afterRows = res.allocations.filter((a) => a.amountSen > 0);
		const beforeRows = before.filter((b) => b.downline === c.payeeAgentId);
		const beforeSum = beforeRows.reduce((s, r) => s + Number(r.amount), 0);
		const afterSum = afterRows.reduce((s, r) => s + r.amountRm, 0);
		beforeTotal += beforeSum;
		afterTotal += afterSum;

		console.log(`  closer ${c.payeeAgentId} | base RM ${base.toFixed(2)}`);
		console.log(`    before (stored, ${beforeRows.length} rows, RM ${beforeSum.toFixed(2)}):`);
		for (const r of beforeRows) {
			console.log(`      ${r.upline} ${r.tier} ${Number(r.rate).toFixed(2)}% RM ${Number(r.amount).toFixed(2)} [${r.status}]`);
		}
		console.log(`    after  (ladder, ${afterRows.length} rows, RM ${afterSum.toFixed(2)}):`);
		for (const a of afterRows) {
			console.log(`      ${a.agentId} ${a.tier} ${a.effectiveRatePercent.toFixed(2)}% RM ${a.amountRm.toFixed(2)}`);
		}
		if (res.unallocatedSen > 0) {
			console.log(`    unpaid leftover RM ${(res.unallocatedSen / 100).toFixed(2)} (no eligible rank above)`);
		}
	}
}

console.log(`\nTOTAL before RM ${beforeTotal.toFixed(2)} | after RM ${afterTotal.toFixed(2)}`);
console.log("READ-ONLY: nothing was written.");
process.exit(0);
