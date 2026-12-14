/**
 * Leadership bonus — revamped ladder (agreed with L and Elson, 3 Dec 2026).
 *
 * Rules (pure, unit-tested) live in leadership-ladder.ts.
 * This file loads data and saves payout snapshots.
 *
 * - Ladder: Advisor -> Sales Leader -> Team Leader -> Group Leader -> Supreme Leader (no Director).
 * - Rates: admin-entered per rank (Super Admin only). No defaults, no effective date, no timelock.
 * - Base: each closing agent's own commission share BEFORE SST. Co-broke runs one chain
 *   per closer; the Devots/office share gets none. 8% SST is deducted from each bonus
 *   (agreed with Elson, 10 Dec 2026).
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
import { normalizeTransactionStatus } from "../utils/transaction-status";
import {
	type HistoryChange,
	type LadderChainNode,
	type LadderResult,
	LB_SST_DEDUCTION_PERCENT,
	LEADERSHIP_RANK_ORDER,
	LeadershipRatesMissingError,
	allocateLadder,
	buildLadderCumulative,
	deductLbSst,
	isRecalculable,
	ladderRank,
	rmToSen,
	roundToSen,
	senToRm,
	valueAtDate,
} from "./leadership-ladder";

type TxRow = typeof transactions.$inferSelect;

export {
	LB_SST_DEDUCTION_PERCENT,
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
	/** Bonus before the SST deduction (base × effective %). */
	amountBeforeSstSen: number;
	amountBeforeSstRm: number;
	/** SST deducted from the bonus. */
	sstSen: number;
	sstRm: number;
	/** Bonus paid to this person (after the SST deduction). */
	amountSen: number;
	amountRm: number;
	claimedFromRank: number;
	claimedToRank: number;
};

export type LeadershipCalculationResult = {
	/** Agent's own commission share before SST. */
	baseSen: number;
	baseRm: number;
	/** SST % deducted from each bonus (0 = none). */
	sstDeductionPercent: number;
	/** Admin-entered % for ranks 1..4: [Sales Leader, Team Leader, Group Leader, Supreme Leader]. */
	ownTierPercents: number[];
	/** Cumulative ceilings in % for ranks 0..4. */
	cumulativePercents: number[];
	allocations: LeadershipAllocation[];
	/** Total paid out to the chain (after the SST deduction). */
	allocatedSen: number;
	/** Ladder % not claimed by anyone (before SST). */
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
	sstDeductionPercent: number,
): LeadershipCalculationResult {
	let highest = 0;
	let allocatedSen = 0;
	const allocations: LeadershipAllocation[] = res.allocations.map((a) => {
		const from = highest;
		if (a.skipped === null) highest = a.rank;
		const { sstSen, netSen } =
			sstDeductionPercent > 0
				? deductLbSst(a.amountSen, sstDeductionPercent)
				: { sstSen: 0, netSen: a.amountSen };
		allocatedSen += netSen;
		return {
			agentId: a.agentId,
			tier: a.tier,
			rank: a.rank,
			effectiveRatePercent: a.effectivePercent,
			amountBeforeSstSen: a.amountSen,
			amountBeforeSstRm: a.amountRm,
			sstSen,
			sstRm: senToRm(sstSen),
			amountSen: netSen,
			amountRm: senToRm(netSen),
			claimedFromRank: a.skipped === null ? from : highest,
			claimedToRank: highest,
		};
	});
	return {
		baseSen: res.baseSen,
		baseRm: res.baseRm,
		sstDeductionPercent,
		ownTierPercents: [...ownTierPercents],
		cumulativePercents: res.cumulativePercents,
		allocations,
		allocatedSen,
		unclaimedSen: res.unallocatedSen,
	};
}

/**
 * Pure allocation over an ordered chain (closing agent first).
 * ownTierPercents = admin %: [Sales Leader, Team Leader, Group Leader, Supreme Leader].
 * sstDeductionPercent: SST taken off each bonus (default 0 = none; real payouts use 8%).
 */
export function allocateLeadershipBonus(
	baseRm: number,
	chain: Array<{ agentId: string; tier: string; active?: boolean }>,
	ownTierPercents: number[],
	opts: { sstDeductionPercent?: number } = {},
): LeadershipCalculationResult {
	const nodes: LadderChainNode[] = chain.map((c) => ({
		agentId: c.agentId,
		tier: c.tier,
		active: c.active ?? true,
	}));
	const res = allocateLadder(baseRm, nodes, ownTierPercents);
	return toLegacyResult(res, ownTierPercents, opts.sstDeductionPercent ?? 0);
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

/** Agent codes of company (Devots/office) accounts used as co-agents on cases. */
export const COMPANY_AGENT_CODES = ["DEVOTS"] as const;

/** True for the Devots company account (never earns or passes on a bonus). */
export async function isCompanyAccount(agentId: string): Promise<boolean> {
	const [row] = await db
		.select({ agentCode: user.agentCode })
		.from(user)
		.where(eq(user.id, agentId))
		.limit(1);
	const code = row?.agentCode?.trim().toUpperCase();
	return !!code && (COMPANY_AGENT_CODES as readonly string[]).includes(code);
}

/**
 * Real bonus for one closing agent's share.
 * baseRm = that agent's own commission share BEFORE SST (agreed with Elson, Dec 2026).
 * Each bonus then has 8% SST deducted.
 */
export async function calculateLeadershipBonusForSeller(
	sellerAgentId: string,
	baseRm: number,
	asOf: Date = new Date(),
): Promise<LeadershipCalculationResult> {
	const [ownTierPercents, chain, isCompany] = await Promise.all([
		loadOwnTierPercents(),
		getLeadershipChain(sellerAgentId, asOf),
		isCompanyAccount(sellerAgentId),
	]);
	// The Devots/office share never earns a leadership bonus, even when it is
	// keyed as a co-agent with its own account (agreed with Elson, Dec 2026).
	return allocateLeadershipBonus(
		baseRm,
		(isCompany ? [] : chain).map((n) => ({
			agentId: n.agentId,
			tier: n.tier,
			active: n.active,
		})),
		ownTierPercents,
		{ sstDeductionPercent: LB_SST_DEDUCTION_PERCENT },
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
	// The status must be Converted now too: a case moved back keeps its old
	// convertedAt, and must not earn a bonus while it is not converted.
	if (!tx.convertedAt || normalizeTransactionStatus(tx.status) !== "converted") {
		return null;
	}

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
	input:
		| LeadershipCalculationResult
		| Array<{ downlineAgentId: string; result: LeadershipCalculationResult }>,
) {
	// One closing agent, or one entry per co-broke agent share.
	const parts = Array.isArray(input)
		? input
		: [{ downlineAgentId: null as string | null, result: input }];
	const recipients = parts.flatMap(({ downlineAgentId, result }) =>
		result.allocations
			.filter((a) => a.amountSen > 0)
			.map((a) => ({
				...(downlineAgentId ? { downlineAgentId } : {}),
				fromBase: result.baseRm,
				agentId: a.agentId,
				tier: a.tier,
				bonusRate: a.effectiveRatePercent,
				bonusBeforeSst: a.amountBeforeSstRm,
				sstAmount: a.sstRm,
				bonusAmount: a.amountRm,
				claimedFromRank: a.claimedFromRank,
				claimedToRank: a.claimedToRank,
			})),
	);
	const baseSen = parts.reduce((s, p) => s + p.result.baseSen, 0);
	const allocatedSen = parts.reduce((s, p) => s + p.result.allocatedSen, 0);
	const unclaimedSen = parts.reduce((s, p) => s + p.result.unclaimedSen, 0);
	const ref = parts[0]?.result;
	const first = recipients[0];
	return {
		fromAgentReceivable: senToRm(baseSen),
		fromCompanyShare: senToRm(baseSen),
		baseBeforeSst: true,
		sstDeductionPercent: ref?.sstDeductionPercent ?? 0,
		allocatedAmount: senToRm(allocatedSen),
		unclaimedAmount: senToRm(unclaimedSen),
		ownTierPercents: ref?.ownTierPercents ?? [],
		cumulativePercents: ref?.cumulativePercents ?? [],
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

/** Recall leadership bonus when a case is revoked (pending, approved and paid rows). */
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
				inArray(leadershipBonusPayments.status, ["pending", "approved", "paid"]),
			),
		)
		.returning({ id: leadershipBonusPayments.id });
	return updated.length;
}

/**
 * After any status change: if the case is no longer Converted, its unpaid bonus
 * rows (pending/approved) are cancelled. Re-converting the case records them again.
 */
export async function cancelLeadershipBonusIfNotConverted(
	tx: Pick<TxRow, "id" | "status"> | undefined | null,
): Promise<number> {
	if (!tx) return 0;
	if (normalizeTransactionStatus(tx.status) === "converted") return 0;
	return cancelUnpaidLeadershipBonus(tx.id);
}

/**
 * Cancel bonus rows that have not been paid (pending or approved) for a case.
 * With downlineAgentId: only the chain built on that agent's share.
 * Paid rows are never touched here.
 */
export async function cancelUnpaidLeadershipBonus(
	transactionId: string,
	downlineAgentId?: string,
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
				inArray(leadershipBonusPayments.status, ["pending", "approved"]),
				...(downlineAgentId
					? [eq(leadershipBonusPayments.downlineAgentId, downlineAgentId)]
					: []),
			),
		)
		.returning({ id: leadershipBonusPayments.id });
	return updated.length;
}
