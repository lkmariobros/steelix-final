/**
 * Local check: leadership bonus “how calculated” guide + payment enrichment.
 * Run: bun run scripts/test-lb-breakdown.ts
 */
import {
	allocateLeadershipBonus,
	buildCumulativePercents,
} from "../src/services/leadership-bonus";
import {
	getLeadershipBonusCalculationGuide,
	getLeadershipBonusPayments,
} from "../src/services/agent-tier";
import { leadershipBonusPayments } from "../src/models/auth";
import { db } from "../src/utils/db";

function assert(cond: boolean, msg: string) {
	if (!cond) throw new Error(msg);
}

console.log("--- unit: cumulative rates + allocation ---");
const own = [5, 9, 7, 5];
const cum = buildCumulativePercents(own);
assert(cum[0] === 0, "advisor ceiling 0");
assert(cum[1] === 5, "SL ceiling 5");
assert(cum[2] === 14, "TL ceiling 14");
assert(cum[3] === 21, "GL ceiling 21");
assert(cum[4] === 26, "SU ceiling 26");

const result = allocateLeadershipBonus(
	10000,
	[
		{ agentId: "seller", tier: "advisor" },
		{ agentId: "upline-sl", tier: "sales_leader" },
		{ agentId: "upline-tl", tier: "team_leader" },
	],
	own,
);
const sl = result.allocations.find((a) => a.agentId === "upline-sl");
const tl = result.allocations.find((a) => a.agentId === "upline-tl");
assert(!!sl && sl.effectiveRatePercent === 5, `SL rate expected 5, got ${sl?.effectiveRatePercent}`);
assert(!!tl && tl.effectiveRatePercent === 9, `TL rate expected 9, got ${tl?.effectiveRatePercent}`);
assert(sl!.amountRm === 500, `SL amount expected 500, got ${sl!.amountRm}`);
assert(tl!.amountRm === 900, `TL amount expected 900, got ${tl!.amountRm}`);
console.log("PASS unit allocation", {
	base: result.baseRm,
	sl: `${sl!.effectiveRatePercent}% → ${sl!.amountRm}`,
	tl: `${tl!.effectiveRatePercent}% → ${tl!.amountRm}`,
});

console.log("--- API guide ---");
const guide = await getLeadershipBonusCalculationGuide();
assert(
	guide.formula.toLowerCase().includes("receivable"),
	`formula missing: ${guide.formula}`,
);
assert(typeof guide.ownTierRates.sales_leader === "number", "missing SL rate");
assert(typeof guide.explanation === "string" && guide.explanation.length > 20, "explanation too short");
console.log("PASS guide", {
	formula: guide.formula,
	rates: guide.ownTierRates,
	ceilings: guide.cumulativeCeilings,
});

console.log("--- DB payment enrichment ---");
const [sample] = await db
	.select({ uplineAgentId: leadershipBonusPayments.uplineAgentId })
	.from(leadershipBonusPayments)
	.limit(1);

if (!sample?.uplineAgentId) {
	console.log("SKIP enrichment: no leadership_bonus_payments rows in DB");
} else {
	const rows = await getLeadershipBonusPayments(sample.uplineAgentId);
	assert(rows.length > 0, "expected at least one payment for sample upline");
	const first = rows[0]!;
	assert("caseNo" in first, "caseNo missing on payment row");
	assert("downlineName" in first || "downlineNickName" in first, "downline label missing");
	assert("leadershipBonusRate" in first, "rate missing");
	assert("originalCommissionAmount" in first, "base missing");
	console.log("PASS enrichment sample", {
		caseNo: first.caseNo,
		downline: first.downlineNickName || first.downlineName,
		base: first.originalCommissionAmount,
		rate: first.leadershipBonusRate,
		amount: first.leadershipBonusAmount,
		calc: `${first.originalCommissionAmount} × ${first.leadershipBonusRate}% = ${first.leadershipBonusAmount}`,
	});
}

console.log("\nALL PASS — leadership bonus breakdown ready for agent UI");
process.exit(0);
