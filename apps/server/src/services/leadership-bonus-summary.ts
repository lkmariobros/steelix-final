import { and, eq, inArray, notInArray } from "drizzle-orm";
import { user } from "../models/auth";
import { commissionPayouts } from "../models/commission-payouts";
import { transactions } from "../models/transactions";
import { db } from "../utils/db";
import { getLeadershipBonusPayments } from "./agent-tier";
import { primaryShareBeforeSst } from "./commission-payouts";
import { calculateLeadershipBonusForSeller } from "./leadership-bonus";

/**
 * Agent-facing leadership bonus stages (agreed with Elson, 14 Dec 2026):
 * - estimate: downline case is Verified, not Converted yet. Not saved; may change.
 * - pending:  bonus recorded (case Converted), the downline agent's payout is not approved yet.
 * - earned:   the downline agent's commission payout is approved (or released / paid).
 * Display only: approving and paying the bonus itself is unchanged.
 */
export type LeadershipBonusStage = "estimate" | "pending" | "earned";

const PAYOUT_EARNED_STATUSES = new Set(["approved", "released", "paid"]);
const PAYOUT_DEAD_STATUSES = ["voided", "cancelled"] as const;
/** Raw transaction statuses that mean Verified (see normalizeTransactionStatus). */
const VERIFIED_RAW_STATUSES = ["verified", "approved", "commission_released"];
/** Safety cap on live estimates per request. */
const MAX_ESTIMATE_ROWS = 100;

type StoredRow = Awaited<ReturnType<typeof getLeadershipBonusPayments>>[number];

export type LeadershipBonusSummaryRow = StoredRow & {
	stage: LeadershipBonusStage;
	/** True for a live estimate (not saved in the database). */
	isEstimate: boolean;
};

function payoutKey(transactionId: string, payeeAgentId: string) {
	return `${transactionId}|${payeeAgentId}`;
}

/** Stored rows + the stage each one is in. */
async function stageStoredRows(
	rows: StoredRow[],
): Promise<LeadershipBonusSummaryRow[]> {
	const txIds = [...new Set(rows.map((r) => r.transactionId).filter(Boolean))];
	const payoutStatuses = new Map<string, string[]>();
	if (txIds.length > 0) {
		const payouts = await db
			.select({
				transactionId: commissionPayouts.transactionId,
				payeeAgentId: commissionPayouts.payeeAgentId,
				status: commissionPayouts.status,
			})
			.from(commissionPayouts)
			.where(
				and(
					inArray(commissionPayouts.transactionId, txIds),
					eq(commissionPayouts.payoutType, "negotiator"),
					eq(commissionPayouts.isCompanyShare, false),
					notInArray(commissionPayouts.status, [...PAYOUT_DEAD_STATUSES]),
				),
			);
		for (const p of payouts) {
			if (!p.payeeAgentId) continue;
			const key = payoutKey(p.transactionId, p.payeeAgentId);
			const list = payoutStatuses.get(key) ?? [];
			list.push(String(p.status));
			payoutStatuses.set(key, list);
		}
	}

	return rows.map((r) => {
		const statuses =
			payoutStatuses.get(payoutKey(r.transactionId, r.downlineAgentId)) ?? [];
		const payoutApproved = statuses.some((s) => PAYOUT_EARNED_STATUSES.has(s));
		// A bonus already approved or paid by admin is past this point too.
		const bonusApproved = r.status === "approved" || r.status === "paid";
		return {
			...r,
			stage: payoutApproved || bonusApproved ? "earned" : "pending",
			isEstimate: false,
		};
	});
}

/** All agents below this upline (any depth), via recruited_by. */
async function getAllDownlineIds(uplineAgentId: string): Promise<string[]> {
	const seen = new Set<string>([uplineAgentId]);
	let frontier = [uplineAgentId];
	// The ladder has 5 ranks; 20 levels is far beyond any real chain.
	for (let depth = 0; depth < 20 && frontier.length > 0; depth++) {
		const rows = await db
			.select({ id: user.id })
			.from(user)
			.where(inArray(user.recruitedBy, frontier));
		frontier = [];
		for (const r of rows) {
			if (seen.has(r.id)) continue;
			seen.add(r.id);
			frontier.push(r.id);
		}
	}
	seen.delete(uplineAgentId);
	return [...seen];
}

/**
 * Live estimates: downline New Project cases that are Verified (not Converted).
 * Same formula as the real bonus (share before SST × ladder − 8% SST), using
 * today's ranks. Nothing is saved; the real bonus is recorded on conversion.
 */
async function buildEstimateRows(
	uplineAgentId: string,
	storedRows: StoredRow[],
): Promise<LeadershipBonusSummaryRow[]> {
	const downlineIds = await getAllDownlineIds(uplineAgentId);
	if (downlineIds.length === 0) return [];

	const payouts = await db
		.select({
			transactionId: commissionPayouts.transactionId,
			payeeAgentId: commissionPayouts.payeeAgentId,
			nettPrice: commissionPayouts.nettPrice,
			commissionPercent: commissionPayouts.commissionPercent,
			caseNo: transactions.caseNo,
			projectName: transactions.projectName,
			unitNo: transactions.unitNo,
			propertyData: transactions.propertyData,
			schemeSnapshot: transactions.commissionSchemeSnapshot,
			createdAt: commissionPayouts.createdAt,
			downlineName: user.name,
			downlineNickName: user.nickName,
			downlineAgentCode: user.agentCode,
		})
		.from(commissionPayouts)
		.innerJoin(
			transactions,
			eq(commissionPayouts.transactionId, transactions.id),
		)
		.leftJoin(user, eq(commissionPayouts.payeeAgentId, user.id))
		.where(
			and(
				inArray(commissionPayouts.payeeAgentId, downlineIds),
				eq(commissionPayouts.payoutType, "negotiator"),
				eq(commissionPayouts.isCompanyShare, false),
				notInArray(commissionPayouts.status, [...PAYOUT_DEAD_STATUSES]),
				eq(transactions.marketType, "primary"),
				inArray(transactions.status, VERIFIED_RAW_STATUSES as never[]),
			),
		)
		.limit(MAX_ESTIMATE_ROWS);

	const alreadyRecorded = new Set(
		storedRows.map((r) => payoutKey(r.transactionId, r.downlineAgentId)),
	);

	const estimates: LeadershipBonusSummaryRow[] = [];
	for (const p of payouts) {
		if (!p.payeeAgentId) continue;
		const key = payoutKey(p.transactionId, p.payeeAgentId);
		if (alreadyRecorded.has(key)) continue;

		const snap = p.schemeSnapshot as {
			incSst?: boolean;
			sstPercent?: number;
		} | null;
		const prop = p.propertyData as { sstPercent?: number } | null;
		const base = primaryShareBeforeSst({
			nettShare: Number(p.nettPrice),
			commissionPercent: Number(p.commissionPercent),
			incSst: snap?.incSst ?? false,
			sstPercent: Number(prop?.sstPercent ?? snap?.sstPercent ?? 0) || 0,
		});
		if (base <= 0) continue;

		let mine:
			| Awaited<
					ReturnType<typeof calculateLeadershipBonusForSeller>
			  >["allocations"][number]
			| undefined;
		try {
			const result = await calculateLeadershipBonusForSeller(
				p.payeeAgentId,
				base,
			);
			mine = result.allocations.find(
				(a) => a.agentId === uplineAgentId && a.amountSen > 0,
			);
		} catch (e) {
			console.warn(
				"[lb-summary] estimate skipped:",
				p.caseNo ?? p.transactionId,
				e instanceof Error ? e.message : String(e),
			);
			continue;
		}
		if (!mine) continue;

		estimates.push({
			id: `estimate-${key}`,
			transactionId: p.transactionId,
			downlineAgentId: p.payeeAgentId,
			downlineName: p.downlineName,
			downlineNickName: p.downlineNickName,
			downlineAgentCode: p.downlineAgentCode,
			caseNo: p.caseNo,
			projectName: p.projectName,
			unitNo: p.unitNo,
			uplineTier: mine.tier as StoredRow["uplineTier"],
			originalCommissionAmount: base.toFixed(2),
			companyShareAmount: base.toFixed(2),
			leadershipBonusRate: mine.effectiveRatePercent.toFixed(4),
			leadershipBonusAmount: mine.amountRm.toFixed(2),
			status: "estimate",
			paidAt: null,
			createdAt: p.createdAt,
			stage: "estimate",
			isEstimate: true,
		});
	}
	return estimates;
}

/** Stored bonus rows (staged) + live estimates, newest first. */
export async function getLeadershipBonusSummaryRows(
	uplineAgentId: string,
): Promise<LeadershipBonusSummaryRow[]> {
	const stored = await getLeadershipBonusPayments(uplineAgentId);
	const [staged, estimates] = await Promise.all([
		stageStoredRows(stored),
		buildEstimateRows(uplineAgentId, stored),
	]);
	return [...estimates, ...staged].sort(
		(a, b) =>
			new Date(b.createdAt ?? 0).getTime() -
			new Date(a.createdAt ?? 0).getTime(),
	);
}
