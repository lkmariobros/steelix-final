import {
	and,
	asc,
	desc,
	eq,
	gte,
	ilike,
	inArray,
	lte,
	ne,
	or,
	sql,
	sum,
} from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { PayoutAuditEntry } from "../models/commission-payouts";
import {
	commissionPayoutPayments,
	commissionPayouts,
	leadershipBonusPaymentItems,
	projectClaimSchedules,
} from "../models/commission-payouts";
import { leadershipBonusPayments, user } from "../models/auth";
import { transactions } from "../models/transactions";
import { calculateSchemeCommission } from "./commission-schemes";
import {
	recordSecondaryLeadershipBonus,
	type PrimaryOverrideLayerSnapshot,
} from "./commission-calculation";
import {
	cancelLeadershipBonusForTransaction,
	cancelUnpaidLeadershipBonus,
} from "./leadership-bonus";
import { writeRecordLog } from "./record-log";
import { addTransactionMessage } from "./transaction-messages";
import {
	dbStatusesForCanonicalFilter,
	normalizeTransactionStatus,
} from "../utils/transaction-status";
import { db } from "../utils/db";

type TxRow = typeof transactions.$inferSelect;

export type FinanceMarketSegment = "new_project" | "subsale" | "rental";

function dec(n: number) {
	return n.toFixed(2);
}

function round2(n: number) {
	return Math.round(n * 100) / 100;
}

function segmentSql(segment?: FinanceMarketSegment) {
	if (!segment) return undefined;
	if (segment === "new_project") {
		return eq(transactions.marketType, "primary");
	}
	if (segment === "subsale") {
		return and(
			eq(transactions.marketType, "secondary"),
			or(
				eq(transactions.transactionType, "sale"),
				sql`${transactions.transactionType} is null`,
			)!,
		);
	}
	return and(
		eq(transactions.marketType, "secondary"),
		or(
			eq(transactions.transactionType, "rental"),
			eq(transactions.transactionType, "lease"),
		)!,
	);
}

export type ShareRow = {
	payeeAgentId: string | null;
	sharePercent: number;
	shareLabel: string;
	isCompanyShare: boolean;
	nettShare: number;
	gross: number;
	sst: number;
	net: number;
	commissionPercent: number;
};

async function getClaimStageForProject(projectName: string | null | undefined) {
	if (!projectName?.trim()) return null;
	const [row] = await db
		.select()
		.from(projectClaimSchedules)
		.where(eq(projectClaimSchedules.projectName, projectName))
		.orderBy(asc(projectClaimSchedules.sortOrder))
		.limit(1);
	return row ?? null;
}

function appendAudit(
	existing: PayoutAuditEntry[] | null | undefined,
	entry: PayoutAuditEntry,
): PayoutAuditEntry[] {
	return [...(existing ?? []), entry];
}

/** Co-broke % → Approval rows. Devots row only if leftover % after agents (not tier companyShare). */
export function resolveCoAgentShares(tx: TxRow): Array<{
	agentId: string | null;
	label: string;
	percent: number;
	isCompany: boolean;
}> {
	const co = tx.coBrokingData as {
		agents?: Array<{
			internalAgentId?: string;
			agentName?: string;
			commissionSplit?: number;
		}>;
		internalAgentId?: string;
		agentName?: string;
		commissionSplit?: number;
	} | null;

	const agents = co?.agents?.length
		? co.agents
		: co?.commissionSplit != null || co?.internalAgentId || co?.agentName
			? [
					{
						internalAgentId: co.internalAgentId,
						agentName: co.agentName,
						commissionSplit: co.commissionSplit,
					},
				]
			: [];

	const shares: Array<{
		agentId: string | null;
		label: string;
		percent: number;
		isCompany: boolean;
	}> = [];

	if (agents.length === 0) {
		shares.push({
			agentId: tx.agentId,
			label: "Transaction agent",
			percent: 100,
			isCompany: false,
		});
		return shares;
	}

	// Case agent share = remainder after listed co-agents (unless case agent already listed)
	let listed = 0;
	let caseAgentListed = false;
	for (const a of agents) {
		const pct = Number(a.commissionSplit) || 0;
		if (pct <= 0) continue;
		listed += pct;
		const id = a.internalAgentId ?? null;
		if (id && id === tx.agentId) caseAgentListed = true;
		shares.push({
			agentId: id,
			label: a.agentName?.trim() || "Co-agent",
			percent: pct,
			isCompany: false,
		});
	}

	if (!caseAgentListed) {
		const casePct = Math.max(0, round2(100 - listed));
		if (casePct > 0) {
			shares.unshift({
				agentId: tx.agentId,
				label: "Transaction agent",
				percent: casePct,
				isCompany: false,
			});
			listed += casePct;
		}
	}

	const companyPct = Math.max(0, round2(100 - listed));
	if (companyPct > 0.001) {
		shares.push({
			agentId: null,
			label: "Devots",
			percent: companyPct,
			isCompany: true,
		});
	}

	return shares;
}

/**
 * SST on Approval/Payout share rows.
 * - Client/landlord: SST = 0 on payout (Net = gross × share); case detail still shows SST.
 * - Agent (secondary): gross keyed in is already net of SST → do NOT deduct again.
 * - Agent (primary/new project): Net = Total − SST (always).
 */
function applySstToShare(opts: {
	gross: number;
	sstPercent: number;
	sstPayBy: "client" | "landlord" | "agent" | string | undefined;
	isCompanyShare: boolean;
	sstBearDeduction: number;
	/** Secondary rental/subsale: gross already excludes SST when agent pays. */
	grossAlreadyNetOfSst?: boolean;
}): { sst: number; net: number } {
	const payBy = opts.sstPayBy ?? "client";
	if (opts.isCompanyShare) {
		return { sst: 0, net: round2(opts.gross) };
	}
	if (payBy === "client" || payBy === "landlord") {
		return { sst: 0, net: round2(opts.gross) };
	}
	// Agent bears SST but keyed gross already deducted SST (rental/subsale).
	if (opts.grossAlreadyNetOfSst) {
		return { sst: 0, net: round2(opts.gross) };
	}
	const sst = round2(opts.gross * (opts.sstPercent / 100));
	const net = round2(Math.max(0, opts.gross - sst - opts.sstBearDeduction));
	return { sst, net };
}

/**
 * New Project: one agent's commission on their share, BEFORE SST.
 * = nett share × scheme %. On an Inc-SST scheme the % already contains SST,
 * so the SST portion is taken out. This is the leadership bonus base.
 */
export function primaryShareBeforeSst(opts: {
	nettShare: number;
	commissionPercent: number;
	incSst: boolean;
	sstPercent: number;
}): number {
	if (!Number.isFinite(opts.nettShare) || !Number.isFinite(opts.commissionPercent)) {
		return 0;
	}
	const calc = calculateSchemeCommission({
		nettPrice: opts.nettShare,
		commissionPercent: opts.commissionPercent,
		incSst: opts.incSst,
		sstPercent: opts.sstPercent,
		sstBorneBy: "agent",
	});
	const before = opts.incSst
		? calc.baseCommission - calc.sstAmount
		: calc.baseCommission;
	return round2(Math.max(0, before));
}

/** Everything needed to write payout rows for a case (one row per share). */
type PayoutPlan = {
	shareRows: ShareRow[];
	spa: number;
	nett: number;
	pctN: number;
	isPrimary: boolean;
	incSst: boolean;
	sstPct: number;
	schemeSnap: TxRow["commissionSchemeSnapshot"] | null;
	claim: Awaited<ReturnType<typeof getClaimStageForProject>>;
	blockLabel: string | null;
};

/**
 * Works out the payout rows a case should have (shares, gross, SST, net).
 * Used when payouts are first created, and again when an admin edits the case.
 */
async function buildPayoutPlan(tx: TxRow): Promise<PayoutPlan> {
	const breakdown = tx.commissionBreakdown as {
		marketType?: "primary" | "secondary";
		spaPrice?: number;
		nettPrice?: number;
		commissionRatePercent?: number;
		grossCommission?: number;
		sstAmount?: number;
		agentNetCommission?: number;
		agentSharePercent?: number;
		companyShare?: number;
		coBrokerShare?: number;
		leadershipBonus?: {
			uplineId?: string | null;
			uplineTier?: string | null;
			bonusRate?: number;
			bonusAmount?: number;
			fromCompanyShare?: number;
		};
	} | null;
	const snapshot = tx.commissionSchemeSnapshot as {
		projectName?: string;
		blockListingTitle?: string | null;
		commissionPercent?: number;
		overridePercent?: number;
		immediateUplineOverridePercent?: number;
		teamManagerOverridePercent?: number;
		groupManagerOverridePercent?: number;
		directorOverridePercent?: number;
		overrideLayers?: PrimaryOverrideLayerSnapshot[];
		incSst?: boolean;
		sstPercent?: number;
		sstBorneBy?: "client" | "agent";
	} | null;

	const prop = tx.propertyData as {
		spaPrice?: number;
		nettPrice?: number;
		price?: number;
		listingTitle?: string;
		sstPayBy?: "client" | "landlord" | "agent";
		sstPercent?: number;
		sstBearTransactionAgent?: number;
		sstBearCoBrokeAgent?: number;
	} | null;

	const nett =
		breakdown?.nettPrice ??
		prop?.nettPrice ??
		prop?.price ??
		Number(tx.commissionAmount);
	const spa = breakdown?.spaPrice ?? prop?.spaPrice ?? nett;

	const schemeSnap = snapshot ?? null;
	const claim = await getClaimStageForProject(
		tx.projectName ?? schemeSnap?.projectName ?? null,
	);

	const isSecondary = tx.marketType === "secondary";
	const isPrimary = !isSecondary;

	const incSst = schemeSnap?.incSst ?? false;
	const sstPct =
		Number(prop?.sstPercent ?? schemeSnap?.sstPercent ?? (isSecondary ? 8 : 0)) ||
		0;
	const sstBorne =
		prop?.sstPayBy ??
		schemeSnap?.sstBorneBy ??
		(isSecondary ? "client" : "agent");

	let grossN = breakdown?.grossCommission ?? Number(tx.commissionAmount);
	let sstN = breakdown?.sstAmount ?? 0;
	let netN =
		tx.commissionOverrideAgentNet != null
			? Number(tx.commissionOverrideAgentNet)
			: (breakdown?.agentNetCommission ?? Number(tx.commissionAmount));
	let pctN =
		breakdown?.commissionRatePercent ?? Number(tx.commissionValue) ?? 0;

	if (isSecondary && breakdown?.agentNetCommission != null) {
		grossN = breakdown.grossCommission ?? grossN;
		netN = breakdown.agentNetCommission;
		pctN = breakdown.commissionRatePercent ?? pctN;
		sstN = breakdown.sstAmount ?? 0;
	} else if (schemeSnap && breakdown == null) {
		const tierPct = schemeSnap.commissionPercent ?? pctN;
		const calc = calculateSchemeCommission({
			nettPrice: nett,
			commissionPercent: tierPct,
			incSst,
			sstPercent: sstPct,
			sstBorneBy: sstBorne === "landlord" ? "client" : sstBorne,
		});
		grossN = calc.grossCommission;
		sstN = calc.sstAmount;
		netN = calc.agentNetCommission;
		pctN = tierPct;
	}

	const blockLabel =
		schemeSnap?.blockListingTitle ?? prop?.listingTitle ?? null;

	const shares = resolveCoAgentShares(tx);
	const totalCommissionBase = isSecondary
		? Number(tx.commissionAmount) || grossN || nett
		: nett;
	const dealRatePct = isSecondary ? pctN : pctN;

	// Devots Approval row only when co-broke leftover % remains (resolveCoAgentShares).
	// Do NOT inject from tier companyShare when Agent+Co-agent already sum to 100%
	// (Lily: S001001 2-agent co-broke → 2 rows, not 3).

	const shareRows: ShareRow[] = [];
	for (const share of shares) {
		const nettShare = round2(totalCommissionBase * (share.percent / 100));
		let gross: number;
		let commissionPercent = dealRatePct;

		if (isPrimary) {
			// Sample: nett share × scheme %
			const calc = calculateSchemeCommission({
				nettPrice: nettShare,
				commissionPercent: dealRatePct || (schemeSnap?.commissionPercent ?? 0),
				incSst,
				sstPercent: sstPct,
				sstBorneBy: sstBorne === "landlord" ? "client" : sstBorne,
			});
			gross = calc.grossCommission;
			commissionPercent = dealRatePct || (schemeSnap?.commissionPercent ?? 0);
			const sstPayBy =
				sstBorne === "client" || share.isCompany ? "client" : sstBorne;
			const applied = applySstToShare({
				gross: share.isCompany ? nettShare * (commissionPercent / 100) : gross,
				sstPercent: sstPct,
				sstPayBy,
				isCompanyShare: share.isCompany,
				sstBearDeduction: 0,
			});
			// Client pays SST: gross includes the 8% SST, but that SST is not the
			// agent's money — the agent is paid the commission before SST
			// (P001006, 15 Dec 2026: agents were paid nett × rate + 8%).
			const clientPaysSst =
				!share.isCompany && !incSst && sstBorne !== "agent";
			const sst = clientPaysSst ? round2(calc.sstAmount) : applied.sst;
			const net = clientPaysSst
				? round2(calc.agentNetCommission)
				: applied.net;
			// For primary company row use gross from % of nett share without agent SST rules
			if (share.isCompany) {
				const companyGross = round2(nettShare * (commissionPercent / 100));
				shareRows.push({
					payeeAgentId: null,
					sharePercent: share.percent,
					shareLabel: share.label,
					isCompanyShare: true,
					nettShare,
					gross: companyGross,
					sst: 0,
					net: companyGross,
					commissionPercent,
				});
			} else {
				shareRows.push({
					payeeAgentId: share.agentId,
					sharePercent: share.percent,
					shareLabel: share.label,
					isCompanyShare: false,
					nettShare,
					gross,
					sst,
					net,
					commissionPercent,
				});
			}
		} else {
			// Subsale/Rental: prefer locked breakdown pots (coBroker / agentNet / company).
			const isCaseAgent =
				share.agentId === tx.agentId || share.label === "Transaction agent";
			const nonCompanyShares = shares.filter((s) => !s.isCompany);
			const coAgentShares = nonCompanyShares.filter(
				(s) =>
					!(
						s.agentId === tx.agentId || s.label === "Transaction agent"
					),
			);

			if (share.isCompany) {
				gross = round2(Number(breakdown?.companyShare ?? nettShare));
			} else if (isCaseAgent && breakdown?.agentNetCommission != null) {
				gross = round2(Number(breakdown.agentNetCommission));
			} else if (
				!isCaseAgent &&
				breakdown?.coBrokerShare != null &&
				coAgentShares.length === 1
			) {
				gross = round2(Number(breakdown.coBrokerShare));
			} else if (
				breakdown?.agentNetCommission != null &&
				nonCompanyShares.length === 1
			) {
				gross = round2(Number(breakdown.agentNetCommission));
			} else {
				gross = round2(
					(breakdown?.agentNetCommission != null
						? Number(breakdown.agentNetCommission) +
							Number(breakdown.companyShare ?? 0) +
							Number(breakdown.coBrokerShare ?? 0)
						: totalCommissionBase) *
						(share.percent / 100),
				);
			}

			// Rental/Subsale: when SST pay by Agent, keyed gross already deducts SST —
			// Approval must not deduct again. Client/landlord: SST=0 on payout net.
			const { sst, net } = applySstToShare({
				gross,
				sstPercent: sstPct,
				sstPayBy: sstBorne,
				isCompanyShare: share.isCompany,
				sstBearDeduction: 0,
				grossAlreadyNetOfSst: sstBorne === "agent",
			});
			shareRows.push({
				payeeAgentId: share.agentId,
				sharePercent: share.percent,
				shareLabel: share.label,
				isCompanyShare: share.isCompany,
				nettShare: round2(totalCommissionBase * (share.percent / 100)),
				gross,
				sst,
				net,
				commissionPercent: dealRatePct,
			});
		}
	}

	// Fallback: if share resolution produced nothing usable, keep legacy single row
	if (shareRows.length === 0) {
		shareRows.push({
			payeeAgentId: tx.agentId,
			sharePercent: 100,
			shareLabel: "Transaction agent",
			isCompanyShare: false,
			nettShare: nett,
			gross: grossN,
			sst: sstBorne === "client" || sstBorne === "landlord" ? 0 : sstN,
			net:
				sstBorne === "client" || sstBorne === "landlord"
					? round2(grossN)
					: netN,
			commissionPercent: pctN,
		});
	}


	return {
		shareRows,
		spa,
		nett,
		pctN,
		isPrimary,
		incSst,
		sstPct,
		schemeSnap: schemeSnap as PayoutPlan["schemeSnap"],
		claim,
		blockLabel,
	};
}

/** Column values for a new payout row (pending approval). */
function payoutRowValues(
	tx: TxRow,
	plan: PayoutPlan,
	row: ShareRow,
	audit: PayoutAuditEntry,
): typeof commissionPayouts.$inferInsert {
	return {
		transactionId: tx.id,
		payeeAgentId: row.isCompanyShare ? null : row.payeeAgentId,
		payoutType: "negotiator",
		status: "pending_approval",
		caseNo: tx.caseNo ?? null,
		projectName: tx.projectName ?? plan.schemeSnap?.projectName ?? null,
		blockLabel: plan.blockLabel,
		unitNo: tx.unitNo ?? null,
		bookingDate: tx.bookingDate ?? tx.transactionDate,
		spaPrice: dec(plan.spa),
		nettPrice: dec(row.nettShare),
		commissionPercent: dec(row.commissionPercent),
		grossCommission: dec(row.gross),
		sstAmount: dec(row.sst),
		netCommission: dec(row.net),
		sharePercent: dec(row.sharePercent),
		shareLabel: row.shareLabel,
		isCompanyShare: row.isCompanyShare,
		paidAmount: "0",
		commissionSchemeSnapshot: plan.schemeSnap,
		claimStageLabel: plan.claim?.claimStage ?? null,
		claimStagePercent: plan.claim ? dec(Number(plan.claim.percentPayable)) : null,
		auditLog: [audit],
	};
}

/**
 * Creates payout rows when a transaction is Verified or Converted.
 * New Project: Converted only, so finance sees a case in Commission Approval
 * once it is converted (Elson, 17 Dec 2026). Subsale/Rental: Verified or Converted.
 * Explodes co-agent + Devots company share rows. Idempotent per transaction.
 */
export async function ensurePayoutsForApprovedTransaction(tx: TxRow) {
	const status = String(tx.status ?? "").toLowerCase();
	if (
		status !== "approved" &&
		status !== "verified" &&
		status !== "converted"
	) {
		return [];
	}
	if (tx.marketType === "primary" && status !== "converted") {
		return [];
	}
	const plan = await buildPayoutPlan(tx);

	const existing = await db
		.select({ id: commissionPayouts.id })
		.from(commissionPayouts)
		.where(eq(commissionPayouts.transactionId, tx.id))
		.limit(1);

	const created: (typeof commissionPayouts.$inferSelect)[] = [];

	if (existing.length === 0) {
		const baseAudit: PayoutAuditEntry = {
			at: new Date().toISOString(),
			byUserId: "system",
			action: "created_from_transaction_approval",
			notes: "Commission payout created when transaction was verified/converted",
		};

		for (const row of plan.shareRows) {
			if (!row.isCompanyShare && !row.payeeAgentId) continue;
			const [inserted] = await db
				.insert(commissionPayouts)
				.values(
					payoutRowValues(tx, plan, row, {
						...baseAudit,
						notes: row.isCompanyShare
							? `Devots company share (${row.sharePercent}%) — tracking only`
							: `${row.shareLabel} share (${row.sharePercent}%)`,
					}),
				)
				.returning();
			created.push(inserted);
		}

		// Block-scheme override layers retired (3 Dec 2026): the leadership ladder is the only upline payout.
	}

	await recordPrimaryLeadershipBonus(tx, plan);

	return created;
}

/**
 * Leadership Bonus: New Project only (never Subsale/Rental).
 * Base = each agent's own share BEFORE SST (nett share × scheme %); the 8% SST
 * deduction on the bonus itself is applied in the ladder (leadership-bonus.ts).
 * Records only once the case is Converted (see recordLeadershipBonusForTransaction).
 */
async function recordPrimaryLeadershipBonus(tx: TxRow, plan: PayoutPlan) {
	const status = String(tx.status ?? "").toLowerCase();
	const { isPrimary, incSst, sstPct, nett, pctN } = plan;
	if (
		(status === "verified" || status === "converted" || status === "approved") &&
		isPrimary
	) {
		try {
			const allAgentRows = await db
				.select()
				.from(commissionPayouts)
				.where(
					and(
						eq(commissionPayouts.transactionId, tx.id),
						eq(commissionPayouts.isCompanyShare, false),
						eq(commissionPayouts.payoutType, "negotiator"),
					),
				);
			// Voided/cancelled payout rows earn no bonus.
			const agentRows = allAgentRows.filter(
				(r) => r.status !== "voided" && r.status !== "cancelled",
			);
			// Case-agent-at-100% fallback ONLY when the case has no agent payout rows
			// at all. If rows exist but all are voided/cancelled (e.g. P001024, P001026
			// waiting for corrected payouts), no bonus until valid payouts exist.
			const targets =
				allAgentRows.length > 0
					? agentRows
					: [
							{
								payeeAgentId: tx.agentId,
								nettPrice: String(nett),
								commissionPercent: String(pctN),
							},
						];

			for (const row of targets) {
				if (!row.payeeAgentId) continue;
				const baseBeforeSst = primaryShareBeforeSst({
					nettShare: Number(row.nettPrice),
					commissionPercent: Number(row.commissionPercent),
					incSst,
					sstPercent: sstPct,
				});
				if (baseBeforeSst <= 0) continue;
				await recordSecondaryLeadershipBonus(
					{ ...tx, agentId: row.payeeAgentId },
					{
						marketType: "primary",
						grossCommission: baseBeforeSst,
						agentNetCommission: baseBeforeSst,
						agentSharePercent: 100,
					},
				);
			}
		} catch (e) {
			const reason = e instanceof Error ? e.message : String(e);
			console.warn(
				"[ensurePayouts] leadership bonus record failed:",
				tx.caseNo ?? tx.id,
				reason,
			);
			// Make the skip visible in the admin record log (not only in server console).
			await writeRecordLog({
				category: "transaction",
				action: "leadership_bonus_skipped",
				summary: "Leadership bonus not recorded for this case",
				actorId: tx.agentId ?? tx.id,
				entityType: "transaction",
				entityId: tx.id,
				caseNo: tx.caseNo ?? null,
				detail: reason,
			});
		}
	}

}


/** A payout that has been released or (partly) paid can no longer be changed automatically. */
function isPayoutLocked(
	row: Pick<typeof commissionPayouts.$inferSelect, "status" | "paidAmount">,
): boolean {
	return (
		row.status === "released" ||
		row.status === "paid" ||
		Number(row.paidAmount ?? 0) > 0.004
	);
}

function moneyDiffers(stored: unknown, next: number): boolean {
	return Math.abs((Number(stored) || 0) - next) >= 0.005;
}

function payoutRowDiffers(
	row: Pick<
		typeof commissionPayouts.$inferSelect,
		| "nettPrice"
		| "commissionPercent"
		| "grossCommission"
		| "sstAmount"
		| "netCommission"
		| "sharePercent"
	>,
	next: ShareRow,
): boolean {
	return (
		moneyDiffers(row.nettPrice, next.nettShare) ||
		moneyDiffers(row.commissionPercent, next.commissionPercent) ||
		moneyDiffers(row.grossCommission, next.gross) ||
		moneyDiffers(row.sstAmount, next.sst) ||
		moneyDiffers(row.netCommission, next.net) ||
		moneyDiffers(row.sharePercent, next.sharePercent)
	);
}

function payoutLabel(row: { shareLabel?: string | null; isCompanyShare?: boolean }) {
	if (row.isCompanyShare) return "Devots share";
	return row.shareLabel?.trim() || "Agent";
}

export type PayoutSyncPlan = {
	plan: PayoutPlan;
	updates: Array<{
		row: typeof commissionPayouts.$inferSelect;
		next: ShareRow;
		/** Approved but unpaid: goes back to pending approval (agreed default). */
		backToPendingApproval: boolean;
	}>;
	inserts: ShareRow[];
	voids: (typeof commissionPayouts.$inferSelect)[];
	/** Reasons the change is refused (paid / released payout or paid bonus would change). */
	blocked: string[];
	/** Agents whose share changed, was added or removed: their bonus is recalculated. */
	changedAgentIds: string[];
	hasChanges: boolean;
};

type PayoutRowLike = Pick<
	typeof commissionPayouts.$inferSelect,
	| "id"
	| "status"
	| "payeeAgentId"
	| "isCompanyShare"
	| "shareLabel"
	| "paidAmount"
	| "nettPrice"
	| "commissionPercent"
	| "grossCommission"
	| "sstAmount"
	| "netCommission"
	| "sharePercent"
	| "auditLog"
>;

/**
 * Pure: match existing payout rows to the rows the case should now have.
 * Same agent → update in place; new agent → insert; agent gone → void.
 * Paid/released rows that would change are reported in `blocked`.
 * Voided/cancelled rows are ignored (treated as absent).
 */
export function diffPayoutRows<R extends PayoutRowLike>(
	existing: R[],
	shareRows: ShareRow[],
): {
	updates: Array<{ row: R; next: ShareRow; backToPendingApproval: boolean }>;
	inserts: ShareRow[];
	voids: R[];
	blocked: string[];
	changedAgentIds: string[];
} {
	const unmatched = existing.filter(
		(r) => r.status !== "voided" && r.status !== "cancelled",
	);
	const take = (pred: (r: R) => boolean) => {
		const i = unmatched.findIndex(pred);
		return i >= 0 ? unmatched.splice(i, 1)[0] : undefined;
	};
	const updates: Array<{ row: R; next: ShareRow; backToPendingApproval: boolean }> = [];
	const inserts: ShareRow[] = [];
	const voids: R[] = [];
	const blocked: string[] = [];
	const changed = new Set<string>();
	const lockedMsg = (r: R) =>
		`${payoutLabel(r)}'s payout is already ${r.status === "paid" ? "paid" : "released"}`;

	for (const next of shareRows) {
		if (!next.isCompanyShare && !next.payeeAgentId) continue;
		const match = next.isCompanyShare
			? take((r) => r.isCompanyShare)
			: take((r) => !r.isCompanyShare && r.payeeAgentId === next.payeeAgentId);
		if (!match) {
			inserts.push(next);
			if (next.payeeAgentId) changed.add(next.payeeAgentId);
			continue;
		}
		if (!payoutRowDiffers(match, next)) continue;
		if (isPayoutLocked(match)) {
			blocked.push(lockedMsg(match));
			continue;
		}
		updates.push({
			row: match,
			next,
			backToPendingApproval: match.status === "approved",
		});
		if (match.payeeAgentId) changed.add(match.payeeAgentId);
	}

	// Rows no longer in the split (agent removed, or Devots share gone).
	for (const row of unmatched) {
		if (isPayoutLocked(row)) {
			blocked.push(lockedMsg(row));
			continue;
		}
		voids.push(row);
		if (row.payeeAgentId) changed.add(row.payeeAgentId);
	}

	return { updates, inserts, voids, blocked, changedAgentIds: [...changed] };
}

/**
 * Case edited by admin after Verified/Converted (Elson, 14 Dec 2026): update the
 * existing payout rows in place and recalculate the leadership bonus, instead of
 * recreating them. Read-only: returns what would change, and what is blocked.
 * Returns null when the case is not Verified/Converted or has no payout rows yet
 * (those are created the normal way on verification).
 * Voided/cancelled payout rows are treated as absent.
 */
export async function planPayoutSyncForCaseEdit(
	tx: TxRow,
): Promise<PayoutSyncPlan | null> {
	const canonical = normalizeTransactionStatus(tx.status);
	if (canonical !== "verified" && canonical !== "converted") return null;
	// New Project only (Subsale/Rental payouts use amounts locked at submission).
	if (tx.marketType !== "primary") return null;

	const all = await db
		.select()
		.from(commissionPayouts)
		.where(
			and(
				eq(commissionPayouts.transactionId, tx.id),
				eq(commissionPayouts.payoutType, "negotiator"),
			),
		);
	if (all.length === 0) return null;

	const plan = await buildPayoutPlan(tx);
	const diff = diffPayoutRows(all, plan.shareRows);
	const result: PayoutSyncPlan = { plan, ...diff, hasChanges: false };
	const changed = new Set<string>(diff.changedAgentIds);

	// A bonus already paid on a changed share cannot be recalculated automatically.
	if (changed.size > 0) {
		const paidBonus = await db
			.select({ id: leadershipBonusPayments.id })
			.from(leadershipBonusPayments)
			.where(
				and(
					eq(leadershipBonusPayments.transactionId, tx.id),
					inArray(leadershipBonusPayments.downlineAgentId, [...changed]),
					eq(leadershipBonusPayments.status, "paid"),
				),
			)
			.limit(1);
		if (paidBonus.length > 0) {
			result.blocked.push("a leadership bonus on this case is already paid");
		}
	}

	result.changedAgentIds = [...changed];
	result.hasChanges =
		result.updates.length + result.inserts.length + result.voids.length > 0;
	return result;
}

/**
 * True when the case has payout rows but every one is voided/cancelled
 * (e.g. P001024 / P001026 waiting for corrected payouts). An admin save then
 * rebuilds them from the current split; no live money row is touched.
 */
export async function caseHasOnlyDeadPayouts(
	transactionId: string,
): Promise<boolean> {
	const rows = await db
		.select({ status: commissionPayouts.status })
		.from(commissionPayouts)
		.where(
			and(
				eq(commissionPayouts.transactionId, transactionId),
				eq(commissionPayouts.payoutType, "negotiator"),
			),
		);
	return (
		rows.length > 0 &&
		rows.every((r) => r.status === "voided" || r.status === "cancelled")
	);
}

/** Message shown to admin when a case edit would change paid money. */
export function payoutSyncBlockedMessage(sync: PayoutSyncPlan): string {
	return `This change affects commission that is already paid or released (${sync.blocked.join("; ")}). It was not saved. Please adjust the payouts manually first.`;
}

/**
 * Apply a sync plan: update changed payout rows in place, add new co-agents,
 * void removed ones, then recalculate the leadership bonus for changed shares.
 * Throws (nothing written) if the plan is blocked.
 */
export async function applyPayoutSyncForCaseEdit(opts: {
	tx: TxRow;
	sync: PayoutSyncPlan;
	adminId: string;
}): Promise<{ updated: number; added: number; voided: number }> {
	const { tx, sync, adminId } = opts;
	if (sync.blocked.length > 0) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: payoutSyncBlockedMessage(sync),
		});
	}
	if (!sync.hasChanges) return { updated: 0, added: 0, voided: 0 };

	const now = new Date();
	const at = now.toISOString();

	for (const u of sync.updates) {
		const { row, next } = u;
		const notes = `Case edited: share ${Number(row.sharePercent ?? 0)}% → ${next.sharePercent}%, net RM ${Number(row.netCommission ?? 0).toFixed(2)} → RM ${next.net.toFixed(2)}${u.backToPendingApproval ? "; back to pending approval" : ""}`;
		await db
			.update(commissionPayouts)
			.set({
				spaPrice: dec(sync.plan.spa),
				nettPrice: dec(next.nettShare),
				commissionPercent: dec(next.commissionPercent),
				grossCommission: dec(next.gross),
				sstAmount: dec(next.sst),
				netCommission: dec(next.net),
				sharePercent: dec(next.sharePercent),
				shareLabel: next.shareLabel,
				...(u.backToPendingApproval
					? { status: "pending_approval" as const }
					: {}),
				auditLog: appendAudit(row.auditLog, {
					at,
					byUserId: adminId,
					action: "recalculated_after_case_edit",
					notes,
				}),
				updatedAt: now,
			})
			.where(eq(commissionPayouts.id, row.id));
	}

	for (const next of sync.inserts) {
		await db.insert(commissionPayouts).values(
			payoutRowValues(tx, sync.plan, next, {
				at,
				byUserId: adminId,
				action: "created_after_case_edit",
				notes: next.isCompanyShare
					? `Devots company share (${next.sharePercent}%) — added after case edit`
					: `${next.shareLabel} share (${next.sharePercent}%) — added after case edit`,
			}),
		);
	}

	for (const row of sync.voids) {
		await db
			.update(commissionPayouts)
			.set({
				status: "voided",
				auditLog: appendAudit(row.auditLog, {
					at,
					byUserId: adminId,
					action: "voided_after_case_edit",
					notes: `${payoutLabel(row)} no longer in the split after case edit`,
				}),
				updatedAt: now,
			})
			.where(eq(commissionPayouts.id, row.id));
	}

	// Leadership bonus: drop the unpaid bonus on every changed share, then
	// record again from the updated payout rows (only if the case is Converted).
	if (sync.plan.isPrimary) {
		for (const agentId of sync.changedAgentIds) {
			await cancelUnpaidLeadershipBonus(tx.id, agentId);
		}
		await recordPrimaryLeadershipBonus(tx, sync.plan);
	}

	return {
		updated: sync.updates.length,
		added: sync.inserts.length,
		voided: sync.voids.length,
	};
}

export type PayoutListFilters = {
	search?: string;
	agentId?: string;
	projectName?: string;
	status?: (typeof commissionPayouts.$inferSelect)["status"];
	statuses?: Array<(typeof commissionPayouts.$inferSelect)["status"]>;
	segment?: FinanceMarketSegment;
	dateFrom?: Date;
	dateTo?: Date;
	limit: number;
	offset: number;
};

export async function listCommissionPayoutsAdmin(opts: PayoutListFilters) {
	const cond: any[] = [];
	if (opts.status) cond.push(eq(commissionPayouts.status, opts.status));
	if (opts.statuses?.length)
		cond.push(inArray(commissionPayouts.status, opts.statuses));
	if (opts.agentId) cond.push(eq(commissionPayouts.payeeAgentId, opts.agentId));
	if (opts.projectName)
		cond.push(eq(commissionPayouts.projectName, opts.projectName));
	if (opts.dateFrom)
		cond.push(gte(commissionPayouts.bookingDate, opts.dateFrom));
	if (opts.dateTo) cond.push(lte(commissionPayouts.bookingDate, opts.dateTo));
	const seg = segmentSql(opts.segment);
	if (seg) cond.push(seg);
	if (opts.search?.trim()) {
		const q = `%${opts.search.trim()}%`;
		cond.push(
			or(
				ilike(commissionPayouts.caseNo, q),
				ilike(user.name, q),
				ilike(commissionPayouts.projectName, q),
				ilike(commissionPayouts.unitNo, q),
				ilike(commissionPayouts.shareLabel, q),
				sql`${transactions.propertyData}->>'address' ilike ${q}`,
			)!,
		);
	}

	const whereClause = cond.length ? and(...cond) : undefined;

	const rows = await db
		.select({
			payout: commissionPayouts,
			agentName: user.name,
			agentNickName: user.nickName,
			agentCode: user.agentCode,
			marketType: transactions.marketType,
			transactionType: transactions.transactionType,
			propertyAddress: sql<string | null>`${transactions.propertyData}->>'address'`,
			verifiedDate: transactions.updatedAt,
		})
		.from(commissionPayouts)
		.leftJoin(user, eq(commissionPayouts.payeeAgentId, user.id))
		.leftJoin(transactions, eq(commissionPayouts.transactionId, transactions.id))
		.where(whereClause)
		.orderBy(desc(commissionPayouts.updatedAt))
		.limit(opts.limit)
		.offset(opts.offset);

	const [{ count }] = await db
		.select({ count: sql<number>`count(*)::int` })
		.from(commissionPayouts)
		.leftJoin(user, eq(commissionPayouts.payeeAgentId, user.id))
		.leftJoin(transactions, eq(commissionPayouts.transactionId, transactions.id))
		.where(whereClause);

	return { rows, total: count };
}

export async function listCommissionPayoutsAgent(opts: {
	agentId: string;
	search?: string;
	status?: (typeof commissionPayouts.$inferSelect)["status"];
	dateFrom?: Date;
	dateTo?: Date;
	limit: number;
	offset: number;
}) {
	const cond: any[] = [eq(commissionPayouts.payeeAgentId, opts.agentId)];
	if (opts.status) cond.push(eq(commissionPayouts.status, opts.status));
	if (opts.dateFrom)
		cond.push(gte(commissionPayouts.bookingDate, opts.dateFrom));
	if (opts.dateTo) cond.push(lte(commissionPayouts.bookingDate, opts.dateTo));
	if (opts.search?.trim()) {
		const q = `%${opts.search.trim()}%`;
		cond.push(
			or(ilike(commissionPayouts.caseNo, q), ilike(commissionPayouts.projectName, q))!,
		);
	}
	const whereClause = and(...cond);

	const rows = await db
		.select({ payout: commissionPayouts })
		.from(commissionPayouts)
		.where(whereClause)
		.orderBy(desc(commissionPayouts.updatedAt))
		.limit(opts.limit)
		.offset(opts.offset);

	const [{ count }] = await db
		.select({ count: sql<number>`count(*)::int` })
		.from(commissionPayouts)
		.where(whereClause);

	return { rows, total: count };
}

export async function getCommissionPayoutById(id: string) {
	const [row] = await db
		.select({
			payout: commissionPayouts,
			agentName: user.name,
			agentEmail: user.email,
			bankName: user.bankName,
			bankAccountNo: user.bankAccountNo,
		})
		.from(commissionPayouts)
		.leftJoin(user, eq(commissionPayouts.payeeAgentId, user.id))
		.where(eq(commissionPayouts.id, id))
		.limit(1);
	return row ?? null;
}

export async function listPayoutPayments(payoutId: string) {
	return db
		.select()
		.from(commissionPayoutPayments)
		.where(eq(commissionPayoutPayments.payoutId, payoutId))
		.orderBy(desc(commissionPayoutPayments.paymentDate));
}

export async function summarizePayoutTotalsAdmin(filters: {
	agentId?: string;
	projectName?: string;
	dateFrom?: Date;
	dateTo?: Date;
	segment?: FinanceMarketSegment;
}) {
	const cond: any[] = [ne(commissionPayouts.status, "voided")];
	if (filters.agentId) cond.push(eq(commissionPayouts.payeeAgentId, filters.agentId));
	if (filters.projectName)
		cond.push(eq(commissionPayouts.projectName, filters.projectName));
	if (filters.dateFrom)
		cond.push(gte(commissionPayouts.bookingDate, filters.dateFrom));
	if (filters.dateTo) cond.push(lte(commissionPayouts.bookingDate, filters.dateTo));
	const seg = segmentSql(filters.segment);
	if (seg) cond.push(seg);
	const w = and(...cond);

	const sumNetForStatuses = async (statuses: string[]) => {
		const [{ v }] = await db
			.select({
				v: sum(sql`CAST(${commissionPayouts.netCommission} AS DECIMAL)`),
			})
			.from(commissionPayouts)
			.leftJoin(transactions, eq(commissionPayouts.transactionId, transactions.id))
			.where(and(w, inArray(commissionPayouts.status, statuses as any)));
		return Number(v ?? 0);
	};

	const pending = await sumNetForStatuses(["pending_approval", "on_hold"]);
	const approvedOnly = await sumNetForStatuses(["approved", "released", "paid"]);
	const cancelled = await sumNetForStatuses(["cancelled"]);
	const totalCommission = pending + approvedOnly + cancelled;

	return {
		pendingRm: pending,
		approvedRm: approvedOnly,
		cancelledRm: cancelled,
		totalCommissionRm: totalCommission,
		/** @deprecated use cancelledRm */
		releasedRm: cancelled,
		/** @deprecated use totalCommissionRm */
		paidRm: totalCommission,
	};
}

export async function summarizeAgentPayoutDashboard(agentId: string) {
	const base = eq(commissionPayouts.payeeAgentId, agentId);
	const sumStatus = async (statuses: string[]) => {
		const [{ v }] = await db
			.select({
				v: sum(sql`CAST(${commissionPayouts.netCommission} AS DECIMAL)`),
			})
			.from(commissionPayouts)
			.where(
				and(
					base,
					inArray(commissionPayouts.status, statuses as any),
					ne(commissionPayouts.status, "voided"),
				),
			);
		return Number(v ?? 0);
	};

	const earned = await sumStatus([
		"pending_approval",
		"approved",
		"released",
		"paid",
		"on_hold",
	]);
	const received = await sumStatus(["paid"]);
	const outstanding = await sumStatus([
		"pending_approval",
		"approved",
		"released",
		"on_hold",
	]);

	return { totalEarnedRm: earned, totalReceivedRm: received, outstandingRm: outstanding };
}

export async function agentCommissionByMonth(agentId: string) {
	const rows = await db
		.select({
			ym: sql<string>`to_char(date_trunc('month', ${commissionPayouts.bookingDate}), 'YYYY-MM')`,
			total: sum(sql`CAST(${commissionPayouts.netCommission} AS DECIMAL)`),
		})
		.from(commissionPayouts)
		.where(
			and(
				eq(commissionPayouts.payeeAgentId, agentId),
				sql`${commissionPayouts.status} != 'voided'`,
				sql`${commissionPayouts.bookingDate} is not null`,
			),
		)
		.groupBy(sql`date_trunc('month', ${commissionPayouts.bookingDate})`)
		.orderBy(sql`date_trunc('month', ${commissionPayouts.bookingDate})`);

	return rows.map((r) => ({
		month: r.ym,
		amountRm: Number(r.total ?? 0),
	}));
}

export async function adminAgentCommissionSummary(agentId: string) {
	const payouts = await db
		.select()
		.from(commissionPayouts)
		.where(eq(commissionPayouts.payeeAgentId, agentId))
		.orderBy(desc(commissionPayouts.bookingDate));

	const nonVoid = payouts.filter((p) => p.status !== "voided");
	const sum = (fn: (p: (typeof payouts)[0]) => number) =>
		nonVoid.reduce((a, p) => a + fn(p), 0);

	const totalGross = sum((p) => Number(p.grossCommission));
	const totalSst = sum((p) => Number(p.sstAmount));
	const totalNet = sum((p) => Number(p.netCommission));
	const totalPaid = nonVoid
		.filter((p) => p.status === "paid")
		.reduce((a, p) => a + Number(p.netCommission), 0);
	const outstanding = nonVoid
		.filter((p) => p.status !== "paid" && p.status !== "voided")
		.reduce((a, p) => a + Number(p.netCommission), 0);

	return {
		totalTransactions: new Set(nonVoid.map((p) => p.transactionId)).size,
		totalGrossRm: totalGross,
		totalSstRm: totalSst,
		totalNetRm: totalNet,
		totalPaidRm: totalPaid,
		outstandingRm: outstanding,
		byMonth: await agentCommissionByMonth(agentId),
		payouts,
	};
}

export async function approvePayoutAdmin(opts: {
	id: string;
	adminId: string;
	adminName?: string;
	internalNote?: string;
}) {
	const row = await getCommissionPayoutById(opts.id);
	if (!row) throw new Error("Payout not found");
	if (row.payout.status !== "pending_approval") {
		throw new Error("Only pending commissions can be approved");
	}
	const now = new Date();
	const audit = appendAudit(row.payout.auditLog, {
		at: now.toISOString(),
		byUserId: opts.adminId,
		byName: opts.adminName,
		action: "approved",
		notes: opts.internalNote,
	});
	const [updated] = await db
		.update(commissionPayouts)
		.set({
			status: "approved",
			payoutApprovedBy: opts.adminId,
			payoutApprovedAt: now,
			internalNote: opts.internalNote ?? row.payout.internalNote,
			auditLog: audit,
			updatedAt: now,
		})
		.where(eq(commissionPayouts.id, opts.id))
		.returning();
	return updated;
}

export async function releasePayoutAdmin(opts: {
	id: string;
	adminId: string;
	adminName?: string;
	paymentMethod: "bank_transfer" | "cheque" | "cash";
	paymentDate: Date;
	paymentReferenceNo: string;
	paymentReceiptUrl?: string;
	internalNote?: string;
}) {
	const row = await getCommissionPayoutById(opts.id);
	if (!row) throw new Error("Payout not found");
	if (row.payout.status !== "approved") {
		throw new Error("Only approved commissions can be released");
	}
	const now = new Date();
	const audit = appendAudit(row.payout.auditLog, {
		at: now.toISOString(),
		byUserId: opts.adminId,
		byName: opts.adminName,
		action: "released",
		notes: opts.internalNote,
	});
	const [updated] = await db
		.update(commissionPayouts)
		.set({
			status: "released",
			paymentMethod: opts.paymentMethod,
			paymentBankName: row.bankName,
			paymentBankAccountNo: row.bankAccountNo,
			paymentDate: opts.paymentDate,
			paymentReferenceNo: opts.paymentReferenceNo,
			paymentReceiptUrl: opts.paymentReceiptUrl ?? null,
			releasedBy: opts.adminId,
			releasedAt: now,
			internalNote: opts.internalNote ?? row.payout.internalNote,
			auditLog: audit,
			updatedAt: now,
		})
		.where(eq(commissionPayouts.id, opts.id))
		.returning();
	return updated;
}

export async function markPaidAdmin(opts: {
	id: string;
	adminId: string;
	adminName?: string;
	internalNote?: string;
}) {
	const row = await getCommissionPayoutById(opts.id);
	if (!row) throw new Error("Payout not found");
	if (row.payout.status !== "released") {
		throw new Error("Only released commissions can be marked paid");
	}
	const now = new Date();
	const audit = appendAudit(row.payout.auditLog, {
		at: now.toISOString(),
		byUserId: opts.adminId,
		byName: opts.adminName,
		action: "paid_confirmed",
		notes: opts.internalNote,
	});
	const [updated] = await db
		.update(commissionPayouts)
		.set({
			status: "paid",
			paidConfirmedBy: opts.adminId,
			paidConfirmedAt: now,
			internalNote: opts.internalNote ?? row.payout.internalNote,
			auditLog: audit,
			updatedAt: now,
		})
		.where(eq(commissionPayouts.id, opts.id))
		.returning();
	return updated;
}

export async function setOnHoldAdmin(opts: {
	id: string;
	adminId: string;
	adminName?: string;
	reason?: string;
}) {
	const row = await getCommissionPayoutById(opts.id);
	if (!row) throw new Error("Payout not found");
	const now = new Date();
	const audit = appendAudit(row.payout.auditLog, {
		at: now.toISOString(),
		byUserId: opts.adminId,
		byName: opts.adminName,
		action: "on_hold",
		notes: opts.reason,
	});
	const [updated] = await db
		.update(commissionPayouts)
		.set({
			status: "on_hold",
			auditLog: audit,
			updatedAt: now,
		})
		.where(eq(commissionPayouts.id, opts.id))
		.returning();
	return updated;
}

/**
 * Case revoke: recall unpaid/paid commission payouts + cancel leadership bonus.
 */
export async function recallPayoutsOnCaseRevoke(opts: {
	transactionId: string;
	adminId: string;
	adminName?: string;
}) {
	const now = new Date();
	const rows = await db
		.select()
		.from(commissionPayouts)
		.where(eq(commissionPayouts.transactionId, opts.transactionId));

	let voided = 0;
	for (const row of rows) {
		if (row.status === "voided") continue;
		const audit = appendAudit(row.auditLog, {
			at: now.toISOString(),
			byUserId: opts.adminId,
			byName: opts.adminName,
			action: "voided",
			notes: "Case revoked — commission recalled",
		});
		await db
			.update(commissionPayouts)
			.set({
				status: "voided",
				auditLog: audit,
				updatedAt: now,
			})
			.where(eq(commissionPayouts.id, row.id));
		voided += 1;
	}

	const cancelledLb = await cancelLeadershipBonusForTransaction(
		opts.transactionId,
	);
	return { voidedPayouts: voided, cancelledLeadershipBonus: cancelledLb };
}

export async function voidPayoutAdmin(opts: {
	id: string;
	adminId: string;
	adminName?: string;
	reason?: string;
}) {
	const row = await getCommissionPayoutById(opts.id);
	if (!row) throw new Error("Payout not found");
	if (row.payout.status === "paid") {
		throw new Error("Cannot void a paid commission");
	}
	const now = new Date();
	const audit = appendAudit(row.payout.auditLog, {
		at: now.toISOString(),
		byUserId: opts.adminId,
		byName: opts.adminName,
		action: "voided",
		notes: opts.reason,
	});
	const [updated] = await db
		.update(commissionPayouts)
		.set({
			status: "voided",
			auditLog: audit,
			updatedAt: now,
		})
		.where(eq(commissionPayouts.id, opts.id))
		.returning();
	// The bonus built on this agent's share goes with the payout (unpaid rows only).
	if (!row.payout.isCompanyShare && row.payout.payeeAgentId) {
		await cancelUnpaidLeadershipBonus(
			row.payout.transactionId,
			row.payout.payeeAgentId,
		);
	}
	return updated;
}

/**
 * Reject on Approval → delete the payout row (not Cancelled).
 * If the case is Verified/Converted again later, ensurePayoutsForApprovedTransaction
 * recreates rows because none remain for that transaction.
 */
export async function cancelPayoutAdmin(opts: {
	id: string;
	adminId: string;
	adminName?: string;
	reason?: string;
}) {
	const row = await getCommissionPayoutById(opts.id);
	if (!row) throw new Error("Payout not found");
	if (row.payout.status !== "pending_approval" && row.payout.status !== "on_hold") {
		throw new Error("Only pending commissions can be rejected");
	}
	const [deleted] = await db
		.delete(commissionPayouts)
		.where(eq(commissionPayouts.id, opts.id))
		.returning();
	// The bonus built on this agent's share goes with the payout (unpaid rows only).
	if (!row.payout.isCompanyShare && row.payout.payeeAgentId) {
		await cancelUnpaidLeadershipBonus(
			row.payout.transactionId,
			row.payout.payeeAgentId,
		);
	}
	return deleted;
}

/**
 * Why a case's commission cannot be rejected right now, or null when it can.
 * Pure rules (no database) so they can be unit-tested.
 */
export function rejectCaseBlockReason(input: {
	label: string;
	marketType: string | null | undefined;
	/** Canonical case status (normalizeTransactionStatus). */
	status: string;
	payouts: Array<
		Pick<typeof commissionPayouts.$inferSelect, "status" | "paidAmount">
	>;
	bonus: Array<{ status: string | null; paidAmount: string | null }>;
	/** Payment records saved against the case's payout or bonus rows. */
	paymentRecords?: number;
	isSuperAdmin: boolean;
}): string | null {
	const { label, payouts, isSuperAdmin } = input;
	if (input.marketType !== "primary") {
		return "Only New Project cases go back to Verified. For Subsale or Rental, reject the commission row instead.";
	}
	if (input.status !== "converted" && input.status !== "verified") {
		return `${label} is not converted, so there is no commission to reject.`;
	}
	if (input.status !== "converted" && payouts.length === 0) {
		return `${label} has no commission in Commission Approval.`;
	}
	if (payouts.some(isPayoutLocked) || (input.paymentRecords ?? 0) > 0) {
		return `${label} has commission already released or paid. It cannot be rejected.`;
	}
	if (!isSuperAdmin && payouts.some((r) => r.status === "approved")) {
		return `${label} commission is already approved. Only a super admin can reject it now.`;
	}
	const bonus = input.bonus.filter((b) => b.status !== "cancelled");
	if (
		bonus.some((b) => b.status === "paid" || Number(b.paidAmount ?? 0) > 0.004)
	) {
		return `${label} has leadership bonus already paid. It cannot be rejected.`;
	}
	if (!isSuperAdmin && bonus.some((b) => b.status === "approved")) {
		return `${label} leadership bonus is already approved. Only a super admin can reject it now.`;
	}
	return null;
}

/**
 * Finance rejects a New Project case in Commission Approval (Elson, 17 Dec 2026).
 * Every payout row and unpaid leadership bonus row of the case is removed, the
 * case goes back to Verified and is listed under New Project > Rejection.
 * Converting the case again creates the rows from the latest case data.
 * Rows already approved: super admin only. Nothing released or paid can be
 * rejected (what happens when a paid case is cancelled is still open).
 */
export async function rejectCaseCommissionAdmin(opts: {
	transactionId: string;
	adminId: string;
	adminName?: string;
	adminRole?: string;
	note?: string;
	isSuperAdmin: boolean;
}) {
	const refuse = (message: string): never => {
		throw new TRPCError({ code: "BAD_REQUEST", message });
	};
	const note = opts.note?.trim() || null;
	const now = new Date();

	// Everything is read and changed inside one database transaction, with the
	// case, its payout rows and its bonus rows locked. A payment saved at the
	// same moment either finishes first (and the reject is refused) or waits and
	// then fails because the row is gone. Nothing paid can ever be removed.
	const result = await db.transaction(async (dbx) => {
		const [tx] = await dbx
			.select()
			.from(transactions)
			.where(eq(transactions.id, opts.transactionId))
			.limit(1)
			.for("update");
		if (!tx) {
			throw new TRPCError({ code: "NOT_FOUND", message: "Case not found" });
		}
		const label = tx.caseNo ? `Case ${tx.caseNo}` : "This case";

		const payouts = await dbx
			.select()
			.from(commissionPayouts)
			.where(eq(commissionPayouts.transactionId, tx.id))
			.for("update");
		const bonus = await dbx
			.select({
				id: leadershipBonusPayments.id,
				status: leadershipBonusPayments.status,
				paidAmount: leadershipBonusPayments.paidAmount,
			})
			.from(leadershipBonusPayments)
			.where(eq(leadershipBonusPayments.transactionId, tx.id))
			.for("update");

		// Payment records count even when paidAmount still shows 0 (a payment
		// saved but its total not updated): they must never be deleted.
		const payoutIds = payouts.map((r) => r.id);
		const bonusIds = bonus.map((b) => b.id);
		const [payoutPayments] = payoutIds.length
			? await dbx
					.select({ n: sql<number>`count(*)::int` })
					.from(commissionPayoutPayments)
					.where(inArray(commissionPayoutPayments.payoutId, payoutIds))
			: [{ n: 0 }];
		const [bonusPayments] = bonusIds.length
			? await dbx
					.select({ n: sql<number>`count(*)::int` })
					.from(leadershipBonusPaymentItems)
					.where(
						inArray(
							leadershipBonusPaymentItems.leadershipBonusPaymentId,
							bonusIds,
						),
					)
			: [{ n: 0 }];

		const blocked = rejectCaseBlockReason({
			label,
			marketType: tx.marketType,
			status: String(normalizeTransactionStatus(tx.status)),
			payouts,
			bonus,
			paymentRecords:
				Number(payoutPayments?.n ?? 0) + Number(bonusPayments?.n ?? 0),
			isSuperAdmin: opts.isSuperAdmin,
		});
		if (blocked) refuse(blocked);

		const deleted = await dbx
			.delete(commissionPayouts)
			.where(
				and(
					eq(commissionPayouts.transactionId, tx.id),
					inArray(commissionPayouts.status, [
						"pending_approval",
						"approved",
						"on_hold",
						"voided",
						"cancelled",
					]),
					sql`coalesce(${commissionPayouts.paidAmount}, 0) <= 0.004`,
				),
			)
			.returning({ id: commissionPayouts.id });
		if (deleted.length !== payouts.length) {
			refuse(`${label} changed while rejecting. Refresh and try again.`);
		}

		const unpaidBonus = bonus.filter(
			(b) => b.status === "pending" || b.status === "approved",
		);
		const cancelledBonus = await dbx
			.update(leadershipBonusPayments)
			.set({ status: "cancelled", updatedAt: now })
			.where(
				and(
					eq(leadershipBonusPayments.transactionId, tx.id),
					inArray(leadershipBonusPayments.status, ["pending", "approved"]),
					sql`coalesce(${leadershipBonusPayments.paidAmount}, 0) <= 0.004`,
				),
			)
			.returning({ id: leadershipBonusPayments.id });
		if (cancelledBonus.length !== unpaidBonus.length) {
			refuse(`${label} changed while rejecting. Refresh and try again.`);
		}

		const [updated] = await dbx
			.update(transactions)
			.set({
				status: "verified",
				convertedAt: null,
				commissionRejectedAt: now,
				commissionRejectedBy: opts.adminId,
				commissionRejectNote: note,
				updatedAt: now,
			})
			.where(
				and(
					eq(transactions.id, tx.id),
					inArray(transactions.status, [
						...dbStatusesForCanonicalFilter("verified"),
						...dbStatusesForCanonicalFilter("converted"),
					]),
				),
			)
			.returning();
		if (!updated) {
			refuse(`${label} changed while rejecting. Refresh and try again.`);
		}
		return {
			transaction: updated,
			removedPayouts: deleted.length,
			cancelledBonus: cancelledBonus.length,
		};
	});
	const tx = result.transaction;

	try {
		await addTransactionMessage({
			transactionId: tx.id,
			authorId: opts.adminId,
			authorRole: "admin",
			messageType: "status_note",
			body: note
				? `Commission rejected in Commission Approval. The case is back to Verified.\nComment: ${note}`
				: "Commission rejected in Commission Approval. The case is back to Verified.",
		});
	} catch (e) {
		console.warn(
			"rejectCaseCommissionAdmin message:",
			tx.caseNo ?? tx.id,
			e instanceof Error ? e.message : e,
		);
	}
	void writeRecordLog({
		category: "transaction",
		action: "commission_rejected",
		summary: "Commission rejected in Commission Approval; case back to Verified",
		actorId: opts.adminId,
		actorRole: opts.adminRole ?? null,
		entityType: "transaction",
		entityId: tx.id,
		caseNo: tx.caseNo ?? null,
		detail: `Removed ${result.removedPayouts} payout row(s), cancelled ${result.cancelledBonus} leadership bonus row(s)${note ? `. Comment: ${note}` : ""}`,
	});

	return result;
}

/**
 * Super admin: put an approved (unpaid) commission row back to Pending Approval
 * (Elson, 17 Dec 2026: super admin keeps every edit function).
 */
export async function undoPayoutApprovalAdmin(opts: {
	id: string;
	adminId: string;
	adminName?: string;
	adminRole?: string;
}) {
	const row = await getCommissionPayoutById(opts.id);
	if (!row) throw new Error("Payout not found");
	if (row.payout.status !== "approved") {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Only an approved commission can go back to Pending Approval.",
		});
	}
	if (isPayoutLocked(row.payout)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "This commission already has a payment. It cannot be undone.",
		});
	}
	const now = new Date();
	const audit = appendAudit(row.payout.auditLog, {
		at: now.toISOString(),
		byUserId: opts.adminId,
		byName: opts.adminName,
		action: "approval_undone",
		notes: "Super admin moved the commission back to Pending Approval",
	});
	const [updated] = await db
		.update(commissionPayouts)
		.set({
			status: "pending_approval",
			payoutApprovedBy: null,
			payoutApprovedAt: null,
			auditLog: audit,
			updatedAt: now,
		})
		.where(
			and(
				eq(commissionPayouts.id, opts.id),
				eq(commissionPayouts.status, "approved"),
				sql`coalesce(${commissionPayouts.paidAmount}, 0) <= 0.004`,
			),
		)
		.returning();
	if (!updated) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "This commission changed. Refresh and try again.",
		});
	}
	const [caseRow] = await db
		.select({ caseNo: transactions.caseNo })
		.from(transactions)
		.where(eq(transactions.id, updated.transactionId))
		.limit(1);
	void writeRecordLog({
		category: "transaction",
		action: "commission_approval_undone",
		summary: "Commission approval undone by super admin",
		actorId: opts.adminId,
		actorRole: opts.adminRole ?? null,
		entityType: "transaction",
		entityId: updated.transactionId,
		caseNo: caseRow?.caseNo ?? null,
		detail: `${updated.shareLabel ?? "Commission"} row back to Pending Approval`,
	});
	return updated;
}

/** Super admin: put an approved (unpaid) leadership bonus row back to Pending. */
export async function undoLeadershipBonusApprovalAdmin(opts: {
	paymentId: string;
	adminId: string;
	adminRole?: string;
}) {
	const [updated] = await db
		.update(leadershipBonusPayments)
		.set({ status: "pending", approvedAt: null, updatedAt: new Date() })
		.where(
			and(
				eq(leadershipBonusPayments.id, opts.paymentId),
				eq(leadershipBonusPayments.status, "approved"),
				sql`coalesce(${leadershipBonusPayments.paidAmount}, 0) <= 0.004`,
			),
		)
		.returning();
	if (!updated) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				"Only an approved leadership bonus with no payment can go back to Pending.",
		});
	}
	const [caseRow] = await db
		.select({ caseNo: transactions.caseNo })
		.from(transactions)
		.where(eq(transactions.id, updated.transactionId))
		.limit(1);
	void writeRecordLog({
		category: "transaction",
		action: "commission_approval_undone",
		summary: "Leadership bonus approval undone by super admin",
		actorId: opts.adminId,
		actorRole: opts.adminRole ?? null,
		entityType: "transaction",
		entityId: updated.transactionId,
		caseNo: caseRow?.caseNo ?? null,
		detail: "Leadership bonus row back to Pending",
	});
	return updated;
}

export async function addPayoutPaymentAdmin(opts: {
	payoutId: string;
	adminId: string;
	adminName?: string;
	paymentDate: Date;
	amount: number;
	receiptUrl?: string;
	note?: string;
}) {
	const row = await getCommissionPayoutById(opts.payoutId);
	if (!row) throw new Error("Payout not found");
	if (row.payout.isCompanyShare || !row.payout.payeeAgentId) {
		throw new Error("Company share has no payee — payments not allowed");
	}
	if (
		row.payout.status !== "approved" &&
		row.payout.status !== "released" &&
		row.payout.status !== "paid"
	) {
		throw new Error("Only approved commissions can receive payments");
	}

	const net = Number(row.payout.netCommission);
	const paidSoFar = Number(row.payout.paidAmount ?? 0);
	const outstanding = round2(Math.max(0, net - paidSoFar));
	const amount = round2(opts.amount);
	if (amount <= 0) throw new Error("Amount must be positive");
	if (amount > outstanding + 0.001) {
		throw new Error(`Payment may not exceed outstanding (${outstanding.toFixed(2)})`);
	}

	const now = new Date();
	const [payment] = await db
		.insert(commissionPayoutPayments)
		.values({
			payoutId: opts.payoutId,
			paymentDate: opts.paymentDate,
			amount: dec(amount),
			receiptUrl: opts.receiptUrl?.trim() || null,
			note: opts.note ?? null,
			createdBy: opts.adminId,
		})
		.returning();

	const newPaid = round2(paidSoFar + amount);
	const fullyPaid = newPaid >= net - 0.001;
	const audit = appendAudit(row.payout.auditLog, {
		at: now.toISOString(),
		byUserId: opts.adminId,
		byName: opts.adminName,
		action: "payment_added",
		notes: `Payment RM ${amount.toFixed(2)}${opts.receiptUrl ? " (receipt uploaded)" : ""}`,
	});

	const [updated] = await db
		.update(commissionPayouts)
		.set({
			paidAmount: dec(newPaid),
			status: fullyPaid ? "paid" : row.payout.status === "paid" ? "approved" : row.payout.status,
			paymentDate: opts.paymentDate,
			paymentReceiptUrl: opts.receiptUrl?.trim() || row.payout.paymentReceiptUrl,
			paidConfirmedBy: fullyPaid ? opts.adminId : row.payout.paidConfirmedBy,
			paidConfirmedAt: fullyPaid ? now : row.payout.paidConfirmedAt,
			auditLog: audit,
			updatedAt: now,
		})
		.where(eq(commissionPayouts.id, opts.payoutId))
		.returning();

	return {
		payment,
		payout: updated,
		paidAmount: newPaid,
		outstandingAmount: round2(Math.max(0, net - newPaid)),
	};
}

export async function approveLeadershipBonusAdmin(paymentId: string) {
	// A bonus is earned only on a converted case (agreed with Elson, Dec 2026).
	const [row] = await db
		.select({
			status: transactions.status,
			convertedAt: transactions.convertedAt,
			caseNo: transactions.caseNo,
		})
		.from(leadershipBonusPayments)
		.innerJoin(
			transactions,
			eq(leadershipBonusPayments.transactionId, transactions.id),
		)
		.where(eq(leadershipBonusPayments.id, paymentId))
		.limit(1);
	if (!row) throw new Error("Leadership bonus not found or not pending");
	if (
		normalizeTransactionStatus(row.status) !== "converted" ||
		!row.convertedAt
	) {
		const label = row.caseNo ? `Case ${row.caseNo}` : "This case";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `${label} is not converted yet. Leadership bonus can only be approved after conversion.`,
		});
	}

	const [updated] = await db
		.update(leadershipBonusPayments)
		.set({ status: "approved", approvedAt: new Date(), updatedAt: new Date() })
		.where(
			and(
				eq(leadershipBonusPayments.id, paymentId),
				eq(leadershipBonusPayments.status, "pending"),
			),
		)
		.returning();
	if (!updated) throw new Error("Leadership bonus not found or not pending");
	return updated;
}

export async function cancelLeadershipBonusAdmin(paymentId: string) {
	const [updated] = await db
		.update(leadershipBonusPayments)
		.set({ status: "cancelled", updatedAt: new Date() })
		.where(
			and(
				eq(leadershipBonusPayments.id, paymentId),
				inArray(leadershipBonusPayments.status, ["pending", "approved"]),
			),
		)
		.returning();
	if (!updated) throw new Error("Leadership bonus not found or cannot cancel");
	return updated;
}

export async function addLeadershipBonusPaymentAdmin(opts: {
	paymentId: string;
	adminId: string;
	paymentDate: Date;
	amount: number;
	receiptUrl?: string;
	note?: string;
}) {
	const [row] = await db
		.select()
		.from(leadershipBonusPayments)
		.where(eq(leadershipBonusPayments.id, opts.paymentId))
		.limit(1);
	if (!row) throw new Error("Leadership bonus not found");
	if (row.status !== "approved" && row.status !== "paid") {
		throw new Error("Approve leadership bonus before adding payments");
	}

	const net = Number(row.leadershipBonusAmount);
	const paidSoFar = Number(row.paidAmount ?? 0);
	const outstanding = round2(Math.max(0, net - paidSoFar));
	const amount = round2(opts.amount);
	if (amount <= 0) throw new Error("Amount must be positive");
	if (amount > outstanding + 0.001) {
		throw new Error(`Payment may not exceed outstanding (${outstanding.toFixed(2)})`);
	}

	const [item] = await db
		.insert(leadershipBonusPaymentItems)
		.values({
			leadershipBonusPaymentId: opts.paymentId,
			paymentDate: opts.paymentDate,
			amount: dec(amount),
			receiptUrl: opts.receiptUrl?.trim() || null,
			note: opts.note ?? null,
			createdBy: opts.adminId,
		})
		.returning();

	const newPaid = round2(paidSoFar + amount);
	const fullyPaid = newPaid >= net - 0.001;
	const [updated] = await db
		.update(leadershipBonusPayments)
		.set({
			paidAmount: dec(newPaid),
			status: fullyPaid ? "paid" : "approved",
			paidAt: fullyPaid ? new Date() : row.paidAt,
			updatedAt: new Date(),
		})
		.where(eq(leadershipBonusPayments.id, opts.paymentId))
		.returning();

	return {
		item,
		payment: updated,
		paidAmount: newPaid,
		outstandingAmount: round2(Math.max(0, net - newPaid)),
	};
}

export async function listLeadershipBonusPaymentItems(paymentId: string) {
	return db
		.select()
		.from(leadershipBonusPaymentItems)
		.where(eq(leadershipBonusPaymentItems.leadershipBonusPaymentId, paymentId))
		.orderBy(desc(leadershipBonusPaymentItems.paymentDate));
}

export async function bulkApproveAdmin(ids: string[], adminId: string) {
	const results = [];
	for (const id of ids) {
		try {
			results.push(await approvePayoutAdmin({ id, adminId }));
		} catch (e) {
			results.push({ id, error: String(e) });
		}
	}
	return results;
}

export async function bulkReleaseAdmin(
	ids: string[],
	adminId: string,
	common: {
		paymentMethod: "bank_transfer" | "cheque" | "cash";
		paymentDate: Date;
		paymentReferenceNo: string;
	},
) {
	const results = [];
	for (const id of ids) {
		try {
			results.push(
				await releasePayoutAdmin({
					id,
					adminId,
					paymentMethod: common.paymentMethod,
					paymentDate: common.paymentDate,
					paymentReferenceNo: `${common.paymentReferenceNo}-${id.slice(0, 8)}`,
				}),
			);
		} catch (e) {
			results.push({ id, error: String(e) });
		}
	}
	return results;
}

// --- Claim schedules ---

export async function listClaimSchedulesAdmin(projectName?: string) {
	if (projectName) {
		return db
			.select()
			.from(projectClaimSchedules)
			.where(eq(projectClaimSchedules.projectName, projectName))
			.orderBy(
				asc(projectClaimSchedules.projectName),
				asc(projectClaimSchedules.sortOrder),
			);
	}
	return db
		.select()
		.from(projectClaimSchedules)
		.orderBy(
			asc(projectClaimSchedules.projectName),
			asc(projectClaimSchedules.sortOrder),
		);
}

export async function upsertClaimScheduleAdmin(input: {
	id?: string;
	projectName: string;
	claimStage: string;
	percentPayable: number;
	sortOrder: number;
}) {
	if (input.id) {
		const [u] = await db
			.update(projectClaimSchedules)
			.set({
				projectName: input.projectName,
				claimStage: input.claimStage,
				percentPayable: dec(input.percentPayable),
				sortOrder: input.sortOrder,
				updatedAt: new Date(),
			})
			.where(eq(projectClaimSchedules.id, input.id))
			.returning();
		return u;
	}
	const [ins] = await db
		.insert(projectClaimSchedules)
		.values({
			projectName: input.projectName,
			claimStage: input.claimStage,
			percentPayable: dec(input.percentPayable),
			sortOrder: input.sortOrder,
		})
		.returning();
	return ins;
}

export async function deleteClaimScheduleAdmin(id: string) {
	await db.delete(projectClaimSchedules).where(eq(projectClaimSchedules.id, id));
	return { ok: true as const };
}
