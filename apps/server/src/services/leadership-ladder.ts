/**
 * Leadership ladder: career path confirmed by Elson (4 Dec 2026), with the
 * published terms (Devots "Hierarchy Promotion"): no Director rank.
 *
 * Pure rules only (no database), so they can be unit-tested directly.
 *
 * Ranks (index = rank):
 *   0 Advisor (0%) · 1 Sales Leader · 2 Team Leader · 3 Group Leader · 4 Supreme Leader
 * Admin enters the % for Sales Leader, Team Leader, Group Leader and Supreme Leader
 * in the leadership rate card (Super Admin). No defaults. Advisor is always 0.
 *
 * Cumulative ceiling of a rank = sum of admin % up to and including that rank.
 * Walk: closing agent first, then up the upline chain.
 *   - Inactive person: skipped, does NOT advance the paid marker (their tier passes up).
 *   - Each person gets cumulative[rank] - cumulative[highest already paid]; <= 0 gets 0.
 *   - Stop once the Supreme Leader tier is paid (top of the ladder).
 * Overrides are paid on top of the closer's own commission. Rounding: nearest sen, half-up.
 * Co-broke: run this once per closing agent, on that agent's own share.
 */

export const LEADERSHIP_RANK_ORDER = [
	"advisor",
	"sales_leader",
	"team_leader",
	"group_leader",
	"supreme_leader",
] as const;

export type LadderTier = (typeof LEADERSHIP_RANK_ORDER)[number];

export const LADDER_TOP_RANK = LEADERSHIP_RANK_ORDER.length - 1;

/** Admin-entered %: [Sales Leader, Team Leader, Group Leader, Supreme Leader] (ranks 1..4). */
export type LadderRates = readonly [number, number, number, number];

export type LadderChainNode = {
	agentId: string;
	tier: string;
	/** Entitled only when the agent is active on the completion date. */
	active: boolean;
};

export type LadderAllocation = {
	agentId: string;
	tier: string;
	rank: number;
	/** Percent of base this person receives in this step (e.g. 2 for TL). */
	effectivePercent: number;
	amountSen: number;
	amountRm: number;
	skipped: null | "inactive" | "not_above_paid";
};

export type LadderResult = {
	baseSen: number;
	baseRm: number;
	/** Length 5: [Advisor, SL, TL, GL, SupL] cumulative %. */
	cumulativePercents: number[];
	allocations: LadderAllocation[];
	allocatedSen: number;
	unallocatedSen: number;
	stoppedAtTop: boolean;
};

export type HistoryChange<T> = {
	previous: T | null;
	next: T;
	effectiveDate: Date;
};

/**
 * Value on a given date, from change history.
 * - Latest change on or before `asOf` -> its `next` value.
 * - `asOf` is before the first recorded change -> that change's `previous` value.
 * - No history at all -> `current` (cases before history started use today's value, as agreed).
 */
export function valueAtDate<T>(
	changes: ReadonlyArray<HistoryChange<T>>,
	asOf: Date,
	current: T,
): T {
	if (changes.length === 0) return current;
	const sorted = [...changes].sort(
		(a, b) => a.effectiveDate.getTime() - b.effectiveDate.getTime(),
	);
	let latestBefore: HistoryChange<T> | null = null;
	for (const c of sorted) {
		if (c.effectiveDate.getTime() <= asOf.getTime()) latestBefore = c;
	}
	if (latestBefore) return latestBefore.next;
	const first = sorted[0]!;
	return first.previous ?? current;
}

/**
 * SST deducted from every leadership bonus: fixed government rate
 * (confirmed by Elson, 10 Dec 2026: bonus 750 → 750 − 8% = 690).
 */
export const LB_SST_DEDUCTION_PERCENT = 8;

/** Split a bonus (sen) into SST and net. SST rounds half-up to the sen. */
export function deductLbSst(
	amountSen: number,
	sstPercent: number = LB_SST_DEDUCTION_PERCENT,
): { sstSen: number; netSen: number } {
	if (!Number.isFinite(amountSen) || amountSen <= 0) {
		return { sstSen: 0, netSen: 0 };
	}
	const sstSen = Math.round((amountSen * sstPercent) / 100);
	return { sstSen, netSen: amountSen - sstSen };
}

/** Only unpaid, unapproved rows may be recalculated. Approved and paid rows are frozen. */
export function isRecalculable(status: string): boolean {
	return status === "pending";
}

export class LeadershipRatesMissingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LeadershipRatesMissingError";
	}
}

/** Half-up to the nearest sen (non-negative). */
export function roundToSen(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return 0;
	return Math.round(value);
}

export function rmToSen(rm: number): number {
	return roundToSen(rm * 100);
}

export function senToRm(sen: number): number {
	return Math.round(sen) / 100;
}

/** Throws on unknown tiers so a legacy tier (e.g. group_leader) is never paid silently. */
export function ladderRank(tier: string | null | undefined): number {
	const idx = LEADERSHIP_RANK_ORDER.indexOf((tier ?? "") as LadderTier);
	if (idx < 0) {
		throw new Error(`Unknown leadership tier "${tier ?? ""}" for the ladder`);
	}
	return idx;
}

/** Validate admin rates and return cumulative % for ranks 0..4. */
export function buildLadderCumulative(rates: readonly number[]): number[] {
	if (rates.length !== 4) {
		throw new LeadershipRatesMissingError("Expected 4 leadership rates");
	}
	for (const [i, r] of rates.entries()) {
		if (typeof r !== "number" || !Number.isFinite(r) || r < 0) {
			throw new LeadershipRatesMissingError(
				`Leadership rate ${i + 1} is not set (admin must enter it)`,
			);
		}
	}
	const out = [0];
	let sum = 0;
	for (const r of rates) {
		sum += r;
		out.push(sum);
	}
	return out;
}

/** Allocate one closing agent's chain on that agent's own share. */
export function allocateLadder(
	baseRm: number,
	chain: readonly LadderChainNode[],
	rates: readonly number[],
): LadderResult {
	const cumulativePercents = buildLadderCumulative(rates);
	const cumulativeBps = cumulativePercents.map((p) => Math.round(p * 100));
	const baseSen = rmToSen(baseRm);

	const targetSen = (rank: number) => {
		if (baseSen <= 0) return 0;
		return Math.round((baseSen * cumulativeBps[rank]) / 10_000);
	};

	const allocations: LadderAllocation[] = [];
	let highest = 0;
	let stopped = false;

	for (const node of chain) {
		if (stopped) break;
		const rank = ladderRank(node.tier);

		if (!node.active) {
			allocations.push({
				agentId: node.agentId,
				tier: node.tier,
				rank,
				effectivePercent: 0,
				amountSen: 0,
				amountRm: 0,
				skipped: "inactive",
			});
			continue;
		}

		if (rank <= highest) {
			allocations.push({
				agentId: node.agentId,
				tier: node.tier,
				rank,
				effectivePercent: 0,
				amountSen: 0,
				amountRm: 0,
				skipped: "not_above_paid",
			});
			continue;
		}

		const amountSen = targetSen(rank) - targetSen(highest);
		const effectivePercent =
			Math.round((cumulativePercents[rank] - cumulativePercents[highest]) * 100) /
			100;

		allocations.push({
			agentId: node.agentId,
			tier: node.tier,
			rank,
			effectivePercent,
			amountSen,
			amountRm: senToRm(amountSen),
			skipped: null,
		});

		highest = rank;
		if (highest === LADDER_TOP_RANK) stopped = true;
	}

	const allocatedSen = targetSen(highest);
	return {
		baseSen,
		baseRm: senToRm(baseSen),
		cumulativePercents,
		allocations,
		allocatedSen,
		unallocatedSen: targetSen(LADDER_TOP_RANK) - allocatedSen,
		stoppedAtTop: stopped,
	};
}
