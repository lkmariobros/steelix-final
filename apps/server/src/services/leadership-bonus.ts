/**
 * Leadership bonus — revamped ladder (agreed with L and Elson, 3 Dec 2026).
 *
 * Rules (pure, unit-tested) live in leadership-ladder.ts.
 * This file loads data and saves payout snapshots.
 *
 * - Ladder: Advisor -> Sales Leader -> Team Leader -> Group Leader -> Supreme Leader (no Director).
 * - Rates: admin-entered per rank (Super Admin only). No defaults, no effective date, no timelock.
 * - Base: each closing agent's own commission share. Co-broke runs one chain per closer.
 * - Rank and active status: taken at the case completion date (tx.convertedAt).
 * - Saved snapshot per payout: case, person, rank, % applied, amount, approvedAt.
 *   Approved and paid rows are never recalculated.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import {
	type AgentTier,
	agentStatusHistory,
	agentTierHistory,
	leadershipBonusPayments,
	tierCommissionConfig,
	user,
} from "../models/auth";
import type { transactions } from "../models/transactions";
import { db } from "../utils/db";
import {
	type HistoryChange,
	type LadderChainNode,
	type LadderResult,
	LEADERSHIP_RANK_ORDER,
	LeadershipRatesMissingError,
	allocateLadder,
	buildLadderCumulative,
	isRecalculable,
	ladderRank,
	rmToSen,
	roundToSen,
	senToRm,
	valueAtDate,
} from "./leadership-ladder";

type TxRow = typeof transactions.$inferSelect;

export {
	LEADERSHIP_RANK_ORDER,
	buildLadderCumulative as buildCumulativePercents,
	roundToSen,
	rmToSen,
	senToRm,
};

/** Ranks whose % the admin enters: Sales Leader, Team Leader, Group Leader, Supreme Leader. */
export const LEADERSHIP_RATE_TIERS = [
	"sales_leader",
	"team_leader",
	"group_leader",
	"supreme_leader",
] as const;

export type LeadershipChainNode = {
	agentId: string;
	tier: string;
	rank: number;
	active: boolean;
};

export type LeadershipAllocation = {
	agentId: string;
	tier: string;
	rank: number;
	/** Percent of base this person receives in this step (e.g. 2 for Group Leader step). */
	effectiveRatePercent: number;
	amountSen: number;
	amountRm: number;
	claimedFromRank: number;
	claimedToRank: number;
};

export type LeadershipCalculationResult = {
	baseSen: number;
	baseRm: number;
	/** Admin-entered % for ranks 1..4: [Sales Leader, Team Leader, Group Leader, Supreme Leader]. */
	ownTierPercents: number[];
	/** Cumulative ceilings in % for ranks 0..4. */
	cumulativePercents: number[];
	allocations: LeadershipAllocation[];
	allocatedSen: number;
	unclaimedSen: number;
};

/** Rank as an index into the ladder. Throws on unknown tiers (e.g. legacy). */
export function tierRank(tier: string | null | undefined): number {
	return ladderRank(tier);
}

/** Map the pure ladder result to the shape the rest of the app reads. */
function toLegacyResult(
	res: LadderResult,
	ownTierPercents: number[],
): LeadershipCalculationResult {
	let highest = 0;
	const allocations: LeadershipAllocation[] = res.allocations.map((a) => {
		const from = highest;
		if (a.skipped === null) highest = a.rank;
		return {
			agentId: a.agentId,
			tier: a.tier,
			rank: a.rank,
			effectiveRatePercent: a.effectivePercent,
			amountSen: a.amountSen,
			amountRm: a.amountRm,
			claimedFromRank: a.skipped === null ? from : highest,
			claimedToRank: highest,
		};
	});
	return {
		baseSen: res.baseSen,
		baseRm: res.baseRm,
		ownTierPercents: [...ownTierPercents],
		cumulativePercents: res.cumulativePercents,
		allocations,
		allocatedSen: res.allocatedSen,
		unclaimedSen: res.unallocatedSen,
	};
}

/**
 * Pure allocation over an ordered chain (closing agent first).
 * ownTierPercents = admin %: [Sales Leader, Team Leader, Group Leader, Supreme Leader].
 */
export function allocateLeadershipBonus(
	baseRm: number,
	chain: Array<{ agentId: string; tier: string; active?: boolean }>,
	ownTierPercents: number[],
): LeadershipCalculationResult {
	const nodes: LadderChainNode[] = chain.map((c) => ({
		agentId: c.agentId,
		tier: c.tier,
		active: c.active ?? true,
	}));
	const res = allocateLadder(baseRm, nodes, ownTierPercents);
	return toLegacyResult(res, ownTierPercents);
}

/**
 * Admin-entered rates for the four ranks. Throws if any is missing or inactive.
 * There is no fallback: a payout must never use wrong or old numbers.
 */
export async function loadOwnTierPercents(): Promise<number[]> {
	const rows = await db
		.select({
			tier: tierCommissionConfig.tier,
			rate: tierCommissionConfig.leadershipBonusRate,
			isActive: tierCommissionConfig.isActive,
		})
		.from(tierCommissionConfig)
		.where(inArray(tierCommissionConfig.tier, [...LEADERSHIP_RATE_TIERS]));

	const byTier = new Map<string, number>();
	for (const r of rows) {
		if (!r.isActive) continue;
		byTier.set(r.tier, Number(r.rate));
	}

	return LEADERSHIP_RATE_TIERS.map((tier) => {
		const value = byTier.get(tier);
		if (value === undefined || !Number.isFinite(value) || value < 0) {
			throw new LeadershipRatesMissingError(
				`Leadership rate for ${tier} is not set. Super Admin must enter it.`,
			);
		}
		return value;
	});
}

/**
 * Walk closing agent -> recruiter -> ... (direct chain only).
 * Rank and active status are read as of `asOf` (case completion date).
 * Detects cycles.
 */
export async function getLeadershipChain(
	sellerAgentId: string,
	asOf: Date = new Date(),
): Promise<LeadershipChainNode[]> {
	const chain: LeadershipChainNode[] = [];
	const seen = new Set<string>();
	let currentId: string | null = sellerAgentId;

	while (currentId) {
		if (seen.has(currentId)) {
			throw new Error(
				`Leadership hierarchy cycle detected at agent ${currentId}`,
			);
		}
		seen.add(currentId);

		const [row] = await db
			.select({
				id: user.id,
				agentTier: user.agentTier,
				agentStatus: user.agentStatus,
				recruitedBy: user.recruitedBy,
			})
			.from(user)
			.where(eq(user.id, currentId))
			.limit(1);

		if (!row) {
			throw new Error(`Leadership hierarchy lookup failed for ${currentId}`);
		}

		const tierRows = await db
			.select({
				previousTier: agentTierHistory.previousTier,
				newTier: agentTierHistory.newTier,
				effectiveDate: agentTierHistory.effectiveDate,
			})
			.from(agentTierHistory)
			.where(eq(agentTierHistory.agentId, row.id));

		const statusRows = await db
			.select({
				previousStatus: agentStatusHistory.previousStatus,
				newStatus: agentStatusHistory.newStatus,
				effectiveDate: agentStatusHistory.effectiveDate,
			})
			.from(agentStatusHistory)
			.where(eq(agentStatusHistory.agentId, row.id));

		const tierChanges: HistoryChange<string>[] = tierRows.map((r) => ({
			previous: r.previousTier ?? null,
			next: r.newTier,
			effectiveDate: r.effectiveDate,
		}));
		const statusChanges: HistoryChange<string>[] = statusRows.map((r) => ({
			previous: r.previousStatus ?? null,
			next: r.newStatus,
			effectiveDate: r.effectiveDate,
		}));

		const tier = valueAtDate(tierChanges, asOf, row.agentTier ?? "advisor");
		const status = valueAtDate(statusChanges, asOf, row.agentStatus ?? "pending_approval");

		chain.push({
			agentId: row.id,
			tier,
			rank: ladderRank(tier),
			active: status === "active",
		});

		currentId = row.recruitedBy ?? null;
	}

	return chain;
}

/**
 * Agent receivable commission = what the selling agent earns on the case.
 */
export function resolveAgentReceivableCommission(
	tx: TxRow,
	breakdown?: {
		agentNetCommission?: number;
		agentEarnings?: number;
		grossCommission?: number;
		agentSharePercent?: number;
	} | null,
): number {
	const fromBreakdown =
		breakdown?.agentNetCommission ?? breakdown?.agentEarnings;
	if (typeof fromBreakdown === "number" && Number.isFinite(fromBreakdown) && fromBreakdown > 0) {
		return Math.round(fromBreakdown * 100) / 100;
	}

	const gross =
		breakdown?.grossCommission ??
		Number(tx.commissionAmount ?? 0);
	const sharePct = breakdown?.agentSharePercent;
	if (
		typeof sharePct === "number" &&
		Number.isFinite(sharePct) &&
		sharePct > 0 &&
		gross > 0
	) {
		return Math.round(gross * (sharePct / 100) * 100) / 100;
	}

	const amount = Number(tx.commissionAmount ?? 0);
	return Number.isFinite(amount) && amount > 0
		? Math.round(amount * 100) / 100
		: 0;
}

export async function calculateLeadershipBonusForSeller(
	sellerAgentId: string,
	agentReceivableRm: number,
	asOf: Date = new Date(),
): Promise<LeadershipCalculationResult> {
	const [ownTierPercents, chain] = await Promise.all([
		loadOwnTierPercents(),
		getLeadershipChain(sellerAgentId, asOf),
	]);
	return allocateLeadershipBonus(
		agentReceivableRm,
		chain.map((n) => ({ agentId: n.agentId, tier: n.tier, active: n.active })),
		ownTierPercents,
	);
}

/**
 * Record leadership bonus for a verified/approved case.
 * - Approved and paid rows are never changed (see isRecalculable).
 * - Pending rows are replaced so they follow the current rates and ranks.
 * - Each saved row stores the % applied, rank at completion, and amount.
 */
export async function recordLeadershipBonusForTransaction(
	tx: TxRow,
	breakdown?: {
		agentNetCommission?: number;
		agentEarnings?: number;
		grossCommission?: number;
		agentSharePercent?: number;
		marketType?: "primary" | "secondary";
	} | null,
): Promise<LeadershipCalculationResult | null> {
	if (!tx.agentId) return null;

	// Subsale & Rental: no leadership bonus at all
	const marketType = breakdown?.marketType ?? tx.marketType ?? undefined;
	if (marketType === "secondary") return null;

	// Hold until converted: rank and status are taken at the completion date,
	// which only exists once the case is converted (agreed 3 Dec 2026).
	if (!tx.convertedAt) return null;

	const existing = await db
		.select({
			id: leadershipBonusPayments.id,
			status: leadershipBonusPayments.status,
		})
		.from(leadershipBonusPayments)
		.where(
			and(
				eq(leadershipBonusPayments.transactionId, tx.id),
				eq(leadershipBonusPayments.downlineAgentId, tx.agentId),
				ne(leadershipBonusPayments.status, "cancelled"),
			),
		);

	const hasLocked = existing.some((r) => !isRecalculable(r.status));
	if (hasLocked) return null;

	if (existing.length > 0) {
		await db
			.delete(leadershipBonusPayments)
			.where(
				and(
					eq(leadershipBonusPayments.transactionId, tx.id),
					eq(leadershipBonusPayments.downlineAgentId, tx.agentId),
					eq(leadershipBonusPayments.status, "pending"),
				),
			);
	}

	const sharePct =
		breakdown?.agentSharePercent ??
		(marketType === "primary" ? 100 : undefined);

	const baseRm = resolveAgentReceivableCommission(tx, {
		agentNetCommission: breakdown?.agentNetCommission,
		agentEarnings: breakdown?.agentEarnings,
		grossCommission: breakdown?.grossCommission,
		agentSharePercent: sharePct,
	});
	if (baseRm <= 0) return null;

	// Rank and active status at the case completion date (converted), else now.
	const asOf = tx.convertedAt ?? new Date();
	const result = await calculateLeadershipBonusForSeller(tx.agentId, baseRm, asOf);
	const positive = result.allocations.filter((a) => a.amountSen > 0);
	if (positive.length === 0) return result;

	for (const alloc of positive) {
		await db.insert(leadershipBonusPayments).values({
			transactionId: tx.id,
			downlineAgentId: tx.agentId,
			uplineAgentId: alloc.agentId,
			uplineTier: alloc.tier as AgentTier,
			originalCommissionAmount: result.baseRm.toFixed(2),
			companyShareAmount: result.baseRm.toFixed(2),
			leadershipBonusRate: alloc.effectiveRatePercent.toFixed(4),
			leadershipBonusAmount: alloc.amountRm.toFixed(2),
			status: "pending",
			paidAmount: "0",
		});
	}

	return result;
}

/** Snapshot shape stored inside commissionBreakdown (main case calculation). */
export function toLeadershipBreakdownSnapshot(
	result: LeadershipCalculationResult,
) {
	const recipients = result.allocations
		.filter((a) => a.amountSen > 0)
		.map((a) => ({
			agentId: a.agentId,
			tier: a.tier,
			bonusRate: a.effectiveRatePercent,
			bonusAmount: a.amountRm,
			claimedFromRank: a.claimedFromRank,
			claimedToRank: a.claimedToRank,
		}));
	const first = recipients[0];
	return {
		fromAgentReceivable: result.baseRm,
		fromCompanyShare: result.baseRm,
		allocatedAmount: senToRm(result.allocatedSen),
		unclaimedAmount: senToRm(result.unclaimedSen),
		ownTierPercents: result.ownTierPercents,
		cumulativePercents: result.cumulativePercents,
		recipients,
		// Compatibility fields used by older UI / previews
		...(first
			? {
					uplineId: first.agentId,
					uplineTier: first.tier,
					bonusRate: first.bonusRate,
					bonusAmount: first.bonusAmount,
				}
			: {}),
	};
}

/** Recall leadership bonus when a case is revoked. */
export async function cancelLeadershipBonusForTransaction(
	transactionId: string,
): Promise<number> {
	const updated = await db
		.update(leadershipBonusPayments)
		.set({
			status: "cancelled",
			updatedAt: new Date(),
		})
		.where(
			and(
				eq(leadershipBonusPayments.transactionId, transactionId),
				inArray(leadershipBonusPayments.status, ["pending", "paid"]),
			),
		)
		.returning({ id: leadershipBonusPayments.id });
	return updated.length;
}
