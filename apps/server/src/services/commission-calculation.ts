import { eq } from "drizzle-orm";
import { user, type AgentTier } from "../models/auth";
import type { transactions } from "../models/transactions";
import { db } from "../utils/db";
import {
	calculateEnhancedCommission,
	getAgentTierInfo,
	getUplineInfo,
	type RepresentationType,
} from "./agent-tier";
import {
	calculateSchemeCommission,
	resolveSchemeForBlockAtDate,
} from "./commission-schemes";
import {
	calculateLeadershipBonusForSeller,
	recordLeadershipBonusForTransaction,
	toLeadershipBreakdownSnapshot,
} from "./leadership-bonus";
import {
	primaryShareBeforeSst,
	resolveCoAgentShares,
} from "./commission-payouts";
import { resolveTierConfig } from "./tier-config";

type TxRow = typeof transactions.$inferSelect;

export const PRIMARY_OVERRIDE_LAYERS = [
	{
		key: "immediateUpline",
		label: "Immediate Upline",
		rateKey: "immediateUplineOverridePercent",
	},
	{
		key: "teamManager",
		label: "Team Manager",
		rateKey: "teamManagerOverridePercent",
	},
	{
		key: "groupManager",
		label: "Group Manager",
		rateKey: "groupManagerOverridePercent",
	},
	{
		key: "director",
		label: "Director",
		rateKey: "directorOverridePercent",
	},
] as const;

export type PrimaryOverrideLayerKey =
	(typeof PRIMARY_OVERRIDE_LAYERS)[number]["key"];

export type PrimaryOverrideLayerSnapshot = {
	layer: PrimaryOverrideLayerKey;
	label: string;
	percent: number;
	payeeAgentId: string | null;
	payeeName: string | null;
	grossCommission: number;
	netCommission: number;
	sstAmount: number;
};

/**
 * Walk `recruitedBy` upward up to 4 levels from the selling agent.
 * Layer 1 falls back to deal teamLeaderAgentId only when no direct recruiter exists
 * (does not stuff remaining layers onto the team leader).
 */
export async function resolvePrimaryOverridePayees(
	agentId: string,
	teamLeaderAgentId: string | null | undefined,
): Promise<Array<{ agentId: string; name: string } | null>> {
	const payees: Array<{ agentId: string; name: string } | null> = [
		null,
		null,
		null,
		null,
	];
	const seen = new Set<string>([agentId]);
	let currentId: string | null = agentId;

	for (let i = 0; i < 4; i++) {
		if (!currentId) break;
		const [row]: Array<{ recruitedBy: string | null } | undefined> = await db
			.select({
				recruitedBy: user.recruitedBy,
			})
			.from(user)
			.where(eq(user.id, currentId))
			.limit(1);

		let nextId: string | null = row?.recruitedBy ?? null;

		// Optional layer-1 fallback only — never used for layers 2–4.
		if (i === 0 && !nextId && teamLeaderAgentId) {
			nextId = teamLeaderAgentId;
		}

		if (!nextId || nextId === agentId || seen.has(nextId)) {
			currentId = null;
			continue;
		}

		const [payee]: Array<{ id: string; name: string } | undefined> = await db
			.select({ id: user.id, name: user.name })
			.from(user)
			.where(eq(user.id, nextId))
			.limit(1);

		if (!payee) {
			currentId = null;
			continue;
		}

		seen.add(payee.id);
		payees[i] = { agentId: payee.id, name: payee.name };
		currentId = payee.id;
	}

	return payees;
}

function getRepresentationType(tx: TxRow): RepresentationType {
	return tx.representationType === "co_broking" ? "co_broking" : "direct";
}

function getCoBrokerSplit(tx: TxRow): number {
	const co = tx.coBrokingData as {
		commissionSplit?: number;
		agents?: Array<{ commissionSplit?: number }>;
	} | null;
	if (co?.agents && co.agents.length > 0) {
		return co.agents.reduce(
			(sum, a) => sum + (Number(a.commissionSplit) || 0),
			0,
		);
	}
	return co?.commissionSplit ?? 50;
}

/**
 * Primary market: lock project commission scheme — agent receives 100% of scheme net.
 * Upline payouts come only from the leadership ladder (block-scheme layers retired).
 */
export async function buildPrimaryCommissionPatch(
	tx: TxRow,
): Promise<Record<string, unknown>> {
	if (tx.marketType !== "primary") return {};
	if (tx.commissionSchemeSnapshot) return {};

	const property = tx.propertyData as
		| {
				listingId?: string;
				price?: number;
				nettPrice?: number;
				rebateAmount?: number;
		  }
		| null
		| undefined;
	const blockId = tx.blockListingId ?? property?.listingId ?? undefined;
	if (!blockId || !property?.price) return {};

	const resolved = await resolveSchemeForBlockAtDate({
		blockListingId: blockId,
		at: tx.transactionDate ?? new Date(),
	});
	if (!resolved) return {};

	const { scheme, tier } = resolved;
	const nettPrice = primaryNettPrice(property);
	const fields = await primaryCommissionFields(tx, {
		nettPrice,
		spaPrice: primarySpaPrice(tx, nettPrice),
		commissionPercent: tier.commissionPercent,
		incSst: scheme.incSst,
		sstPercent: scheme.sstPercent,
		sstBorneBy: scheme.sstBorneBy,
	});

	// Block-scheme override layers retired (3 Dec 2026). The leadership ladder is the
	// only upline payout. Snapshot keeps the override fields at 0 for older readers.
	return {
		commissionType: "percentage" as const,
		commissionValue: fields.commissionValue,
		commissionAmount: fields.commissionAmount,
		commissionSchemeSnapshot: {
			schemeId: scheme.id,
			schemeName: scheme.schemeName,
			shortform: scheme.shortform,
			projectName: scheme.projectName,
			blockListingId: scheme.blockListingId,
			blockListingTitle: scheme.blockListingTitle,
			tierId: tier.id,
			tierName: tier.tierName,
			commissionPercent: tier.commissionPercent,
			overridePercent: 0,
			immediateUplineOverridePercent: 0,
			teamManagerOverridePercent: 0,
			groupManagerOverridePercent: 0,
			directorOverridePercent: 0,
			overrideLayers: [] as PrimaryOverrideLayerSnapshot[],
			incSst: scheme.incSst,
			sstPercent: scheme.sstPercent,
			sstBorneBy: scheme.sstBorneBy,
			lockedAt: new Date().toISOString(),
		},
		commissionBreakdown: fields.commissionBreakdown,
	};
}

type PrimaryPriceSource =
	| {
			price?: number;
			spaPrice?: number;
			nettPrice?: number;
			rebateAmount?: number;
	  }
	| null
	| undefined;

/** Nett price used for New Project commission: Nett price, else SPA − rebate. */
function primaryNettPrice(property: PrimaryPriceSource): number {
	if (typeof property?.nettPrice === "number") return Number(property.nettPrice);
	return Math.max(
		0,
		Number(property?.price ?? 0) - Number(property?.rebateAmount ?? 0),
	);
}

/**
 * New Project case whose commission is not locked yet (no scheme snapshot):
 * the saved total commission must be nett price × rate. The form used to keep
 * an old figure after the price or rebate changed (Lily, P001042, 23 Dec 2026).
 * Returns the amount to save, or null when this rule does not apply.
 */
export function unlockedPrimaryCommissionAmount(tx: {
	marketType?: string | null;
	commissionType?: string | null;
	commissionValue?: string | number | null;
	propertyData?: unknown;
	commissionSchemeSnapshot?: unknown;
}): string | null {
	if (tx.marketType !== "primary") return null;
	if ((tx.commissionType ?? "percentage") !== "percentage") return null;
	if (tx.commissionSchemeSnapshot) return null;
	const rate = Number(tx.commissionValue ?? 0);
	if (!(rate > 0)) return null;
	const nett = primaryNettPrice(tx.propertyData as PrimaryPriceSource);
	if (!(nett > 0)) return null;
	return (Math.round(((nett * rate) / 100) * 100) / 100).toFixed(2);
}

/** SPA price shown on the case (falls back to nett when no SPA was keyed). */
function primarySpaPrice(tx: TxRow, nettPrice: number): number {
	const property = tx.propertyData as PrimaryPriceSource;
	const spa = Number(property?.spaPrice ?? property?.price);
	return Number.isFinite(spa) && spa > 0 ? spa : nettPrice;
}

/**
 * New Project commission amount + breakdown for one case, from its nett price
 * and the scheme rate/SST settings. Used when the case is first submitted and
 * again when its price is changed later.
 */
async function primaryCommissionFields(
	tx: TxRow,
	opts: {
		nettPrice: number;
		spaPrice: number;
		commissionPercent: number;
		incSst: boolean;
		sstPercent: number;
		sstBorneBy: "client" | "agent";
	},
) {
	const { nettPrice } = opts;
	const breakdown = calculateSchemeCommission({
		nettPrice,
		commissionPercent: opts.commissionPercent,
		incSst: opts.incSst,
		sstPercent: opts.sstPercent,
		sstBorneBy: opts.sstBorneBy,
	});

	// Leadership Bonus preview (estimate; real rows are written at conversion):
	// one chain per agent share, base = that share BEFORE SST, 8% SST off each bonus.
	// The Devots/office share gets no bonus.
	const lbParts: Array<{
		downlineAgentId: string;
		result: Awaited<ReturnType<typeof calculateLeadershipBonusForSeller>>;
	}> = [];
	for (const share of resolveCoAgentShares(tx)) {
		if (share.isCompany || !share.agentId) continue;
		const base = primaryShareBeforeSst({
			// Same rounding as the payout row's nett share.
			nettShare: Math.round(nettPrice * (share.percent / 100) * 100) / 100,
			commissionPercent: opts.commissionPercent,
			incSst: opts.incSst,
			sstPercent: opts.sstPercent,
		});
		if (base <= 0) continue;
		lbParts.push({
			downlineAgentId: share.agentId,
			result: await calculateLeadershipBonusForSeller(share.agentId, base),
		});
	}
	const leadershipBonus = toLeadershipBreakdownSnapshot(lbParts);

	return {
		commissionValue: opts.commissionPercent.toFixed(2),
		commissionAmount: breakdown.grossCommission.toFixed(2),
		commissionBreakdown: {
			marketType: "primary" as const,
			spaPrice: opts.spaPrice,
			nettPrice,
			commissionRatePercent: opts.commissionPercent,
			baseCommission: breakdown.baseCommission,
			grossCommission: breakdown.grossCommission,
			sstPercent: opts.sstPercent,
			sstAmount: breakdown.sstAmount,
			agentNetCommission: breakdown.agentNetCommission,
			agentSharePercent: 100,
			overridePercent: 0,
			overrideGrossCommission: 0,
			overrideNetCommission: 0,
			overrideLayers: [] as PrimaryOverrideLayerSnapshot[],
			...(leadershipBonus.recipients.length > 0 ? { leadershipBonus } : {}),
		},
	};
}

/**
 * New Project case whose price was changed after its commission was locked
 * (Lily, P001007, 15 Dec 2026): recalculate the commission from the new nett
 * price, keeping the rate and SST settings locked on the case. Returns the
 * fields to save, or null when nothing changes. Only a nett change recalculates.
 */
export async function recalcPrimaryCommissionAfterPriceEdit(
	merged: TxRow,
): Promise<Record<string, unknown> | null> {
	if (merged.marketType !== "primary") return null;
	const snap = merged.commissionSchemeSnapshot as {
		commissionPercent?: number;
		incSst?: boolean;
		sstPercent?: number;
		sstBorneBy?: "client" | "agent";
	} | null;
	if (!snap || typeof snap.commissionPercent !== "number") return null;

	const nettPrice = primaryNettPrice(merged.propertyData as PrimaryPriceSource);
	if (!(nettPrice > 0)) return null;
	const spaPrice = primarySpaPrice(merged, nettPrice);

	const bd = merged.commissionBreakdown as {
		nettPrice?: number;
		spaPrice?: number;
	} | null;
	const same = (a: unknown, b: number) =>
		typeof a === "number" && Math.abs(a - b) < 0.005;
	if (bd && same(bd.nettPrice, nettPrice)) {
		// Nett unchanged: commission stays as saved; only correct the SPA shown.
		if (same(bd.spaPrice, spaPrice)) return null;
		return { commissionBreakdown: { ...bd, spaPrice } };
	}

	const fields = await primaryCommissionFields(merged, {
		nettPrice,
		spaPrice,
		commissionPercent: snap.commissionPercent,
		incSst: snap.incSst ?? false,
		sstPercent: Number(snap.sstPercent ?? 0) || 0,
		sstBorneBy: snap.sstBorneBy ?? "agent",
	});
	const commissionBreakdown: Record<string, unknown> = {
		...((merged.commissionBreakdown as Record<string, unknown> | null) ?? {}),
		...fields.commissionBreakdown,
	};
	// Drop an old bonus estimate when the new price gives no bonus recipients.
	if (!("leadershipBonus" in fields.commissionBreakdown)) {
		delete commissionBreakdown.leadershipBonus;
	}
	return {
		commissionValue: fields.commissionValue,
		commissionAmount: fields.commissionAmount,
		commissionBreakdown,
	};
}

/**
 * Secondary market: lock agent tier split (70/80/85/90%) + leadership bonus preview.
 */
export async function buildSecondaryCommissionPatch(
	tx: TxRow,
	agentId: string,
): Promise<Record<string, unknown>> {
	if (tx.marketType !== "secondary") return {};
	const existing = tx.commissionBreakdown as { marketType?: string } | null;
	if (existing?.marketType === "secondary") return {};

	const property = tx.propertyData as {
		price?: number;
		sstPercent?: number;
		sstPayBy?: string;
	} | null | undefined;
	const price = property?.price ?? 0;
	if (price <= 0) return {};

	const agentInfo = await getAgentTierInfo(agentId);
	const tier = (agentInfo.agentTier ?? "advisor") as AgentTier;
	const tierConfig = await resolveTierConfig(tier);
	const companySplit =
		agentInfo.companyCommissionSplit ?? tierConfig.commissionSplit;

	let commissionRate: number;
	const commissionValue = Number(tx.commissionValue ?? 0);
	if (tx.commissionType === "percentage") {
		commissionRate = commissionValue;
	} else if (commissionValue > 0) {
		commissionRate = (commissionValue / price) * 100;
	} else {
		return {};
	}

	const upline = await getUplineInfo(agentId);
	const uplineForCalc = upline?.uplineTier
		? {
				uplineTier: upline.uplineTier,
				leadershipBonusRate: upline.leadershipBonusRate,
			}
		: null;

	const enhanced = calculateEnhancedCommission(
		price,
		commissionRate,
		getRepresentationType(tx),
		tier,
		companySplit,
		getCoBrokerSplit(tx),
		uplineForCalc,
	);

	const lbCalc = await calculateLeadershipBonusForSeller(
		agentId,
		enhanced.agentEarnings,
	);
	const leadershipBonus = toLeadershipBreakdownSnapshot(lbCalc);

	// Persist SST for case detail display (Approval still uses SST=0 when Client pays;
	// when Agent pays, keyed gross is already net of SST so Approval does not deduct again).
	const sstPercent = Number(property?.sstPercent ?? 8) || 0;
	const sstAmount =
		Math.round(enhanced.totalCommission * (sstPercent / 100) * 100) / 100;

	return {
		commissionType: tx.commissionType,
		commissionValue: commissionValue.toFixed(2),
		commissionAmount: enhanced.totalCommission.toFixed(2),
		commissionBreakdown: {
			marketType: "secondary" as const,
			spaPrice: price,
			nettPrice: price,
			commissionRatePercent: commissionRate,
			grossCommission: enhanced.totalCommission,
			sstPercent,
			sstAmount,
			sstPayBy: property?.sstPayBy ?? "client",
			// Case detail: Net = Total (no SST deduct). Agent share remains agentEarnings.
			agentNetCommission: enhanced.agentEarnings,
			agentSharePercent: companySplit,
			companyShare: enhanced.companyShare,
			companyNetShare: enhanced.companyNetShare,
			coBrokerShare: enhanced.coBrokerShare,
			...(leadershipBonus.recipients.length > 0
				? { leadershipBonus }
				: {}),
			agentTier: tier,
			lockedAt: new Date().toISOString(),
		},
	};
}

/** Lock commission at submission based on market type. */
export async function lockCommissionOnSubmit(
	tx: TxRow,
	agentId: string,
): Promise<Record<string, unknown>> {
	if (tx.marketType === "secondary") {
		return buildSecondaryCommissionPatch(tx, agentId);
	}
	if (tx.marketType === "primary") {
		return buildPrimaryCommissionPatch(tx);
	}
	return {};
}

/**
 * @deprecated Prefer resolvePrimaryOverridePayees (4-layer). Kept for callers
 * that only need layer-1 payee id.
 */
export async function resolvePrimaryOverridePayeeAgentId(
	agentId: string,
	teamLeaderAgentId: string | null | undefined,
): Promise<string | null> {
	const [layer1] = await resolvePrimaryOverridePayees(
		agentId,
		teamLeaderAgentId,
	);
	return layer1?.agentId ?? null;
}

/**
 * Leadership bonus (secondary + primary): agent receivable × cumulative tier chain.
 * Idempotent per transaction. Called when the case is verified/approved.
 */
export async function recordSecondaryLeadershipBonus(
	tx: TxRow,
	breakdown: {
		marketType?: "primary" | "secondary";
		grossCommission?: number;
		agentNetCommission?: number;
		agentEarnings?: number;
		agentSharePercent?: number;
		companyShare?: number;
		leadershipBonus?: {
			uplineId?: string | null;
			uplineTier?: AgentTier | string | null;
			bonusRate?: number;
			bonusAmount?: number;
			fromCompanyShare?: number;
			fromAgentReceivable?: number;
		};
	},
): Promise<void> {
	await recordLeadershipBonusForTransaction(tx, {
		marketType:
			breakdown.marketType ??
			(tx.marketType === "primary" || tx.marketType === "secondary"
				? tx.marketType
				: undefined),
		grossCommission: breakdown.grossCommission,
		agentNetCommission:
			breakdown.agentNetCommission ??
			breakdown.agentEarnings ??
			breakdown.leadershipBonus?.fromAgentReceivable,
		agentSharePercent: breakdown.agentSharePercent,
	});
}
