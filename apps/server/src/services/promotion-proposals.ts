/**
 * Autocount promotion proposals (admin approval required — never auto-promotes).
 *
 * Criteria from Devots "Hierarchy Promotion":
 *   Sales Leader / Team Leader  → Personal Based Commission (PBC) + direct recruits
 *   Group Leader / Supreme Leader → Group Based Commission (GBC) + direct recruits
 *
 * Assumptions (review with Elson if disputed):
 * - Commission = sum of primary converted negotiator net payouts (fallback: case agentNet).
 * - PBC = the agent's own commission total (cumulative).
 * - GBC = the agent + all recruitment descendants' commission totals (cumulative).
 * - Direct recruits = active agents with recruitedBy = this agent (no "full-timer" flag yet).
 * - One step at a time (current → next tier only).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import {
	AGENT_TIER_CONFIG,
	type AgentTier,
	user,
} from "../models/auth";
import { commissionPayouts } from "../models/commission-payouts";
import { transactions } from "../models/transactions";
import { db } from "../utils/db";
import { resolveTierConfig } from "./tier-config";
import { promoteAgentTier, validateTierRequirements } from "./agent-tier";

export const TIER_ORDER: AgentTier[] = [
	"advisor",
	"sales_leader",
	"team_leader",
	"group_leader",
	"supreme_leader",
];

/** Which commission basis the next-tier threshold uses. */
export const PROMOTION_COMMISSION_BASIS: Record<
	Exclude<AgentTier, "advisor">,
	"personal" | "group"
> = {
	sales_leader: "personal",
	team_leader: "personal",
	group_leader: "group",
	supreme_leader: "group",
};

export function getNextTier(tier: AgentTier): AgentTier | null {
	const i = TIER_ORDER.indexOf(tier);
	if (i < 0 || i >= TIER_ORDER.length - 1) return null;
	return TIER_ORDER[i + 1]!;
}

export type PromotionProposal = {
	agentId: string;
	name: string | null;
	agentCode: string | null;
	email: string | null;
	currentTier: AgentTier;
	proposedTier: AgentTier;
	basis: "personal" | "group";
	commissionRm: number;
	commissionRequiredRm: number;
	directRecruits: number;
	recruitsRequired: number;
	eligible: boolean;
	missingRequirements: string[];
};

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

/** Personal commission RM for one agent (converted primary only). */
async function personalCommissionRm(agentIds: string[]): Promise<Map<string, number>> {
	const out = new Map<string, number>();
	if (agentIds.length === 0) return out;

	const payoutSums = await db
		.select({
			payeeAgentId: commissionPayouts.payeeAgentId,
			total: sql<string>`coalesce(sum(${commissionPayouts.netCommission}::numeric), 0)`,
		})
		.from(commissionPayouts)
		.innerJoin(transactions, eq(commissionPayouts.transactionId, transactions.id))
		.where(
			and(
				inArray(commissionPayouts.payeeAgentId, agentIds),
				eq(commissionPayouts.payoutType, "negotiator"),
				eq(commissionPayouts.isCompanyShare, false),
				eq(transactions.marketType, "primary"),
				eq(transactions.status, "converted"),
			),
		)
		.groupBy(commissionPayouts.payeeAgentId);

	for (const row of payoutSums) {
		if (row.payeeAgentId) out.set(row.payeeAgentId, round2(Number(row.total)));
	}

	// Fallback for converted cases with no payout rows: case agent breakdown.
	const missing = agentIds.filter((id) => !out.has(id));
	if (missing.length > 0) {
		const txs = await db
			.select({
				agentId: transactions.agentId,
				breakdown: transactions.commissionBreakdown,
			})
			.from(transactions)
			.where(
				and(
					inArray(transactions.agentId, missing),
					eq(transactions.marketType, "primary"),
					eq(transactions.status, "converted"),
				),
			);
		for (const tx of txs) {
			if (!tx.agentId) continue;
			const net = Number(
				(tx.breakdown as { agentNetCommission?: number } | null)
					?.agentNetCommission ?? 0,
			);
			if (net <= 0) continue;
			out.set(tx.agentId, round2((out.get(tx.agentId) ?? 0) + net));
		}
	}

	for (const id of agentIds) {
		if (!out.has(id)) out.set(id, 0);
	}
	return out;
}

/** Build recruiter → direct children map for the whole agent set. */
function buildDownlineMap(
	rows: Array<{ id: string; recruitedBy: string | null }>,
): Map<string, string[]> {
	const map = new Map<string, string[]>();
	for (const r of rows) {
		if (!r.recruitedBy) continue;
		const list = map.get(r.recruitedBy) ?? [];
		list.push(r.id);
		map.set(r.recruitedBy, list);
	}
	return map;
}

/** All descendants (any depth) of agentId. */
function collectDescendants(
	agentId: string,
	downline: Map<string, string[]>,
): string[] {
	const out: string[] = [];
	const stack = [...(downline.get(agentId) ?? [])];
	const seen = new Set<string>();
	while (stack.length > 0) {
		const id = stack.pop()!;
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(id);
		for (const child of downline.get(id) ?? []) stack.push(child);
	}
	return out;
}

/**
 * List agents who meet (or nearly meet) the next-tier criteria.
 * Never promotes — returns proposals for admin approval only.
 */
export async function listPromotionProposals(opts?: {
	eligibleOnly?: boolean;
}): Promise<{
	asOf: string;
	assumptions: string[];
	proposals: PromotionProposal[];
}> {
	const eligibleOnly = opts?.eligibleOnly ?? true;

	const agents = await db
		.select({
			id: user.id,
			name: user.name,
			email: user.email,
			agentCode: user.agentCode,
			agentTier: user.agentTier,
			agentStatus: user.agentStatus,
			isActive: user.isActive,
			recruitedBy: user.recruitedBy,
		})
		.from(user)
		.where(and(eq(user.isActive, true), eq(user.agentStatus, "active")));

	const downline = buildDownlineMap(agents);
	const personal = await personalCommissionRm(agents.map((a) => a.id));

	const proposals: PromotionProposal[] = [];

	for (const agent of agents) {
		const currentTier = (agent.agentTier ?? "advisor") as AgentTier;
		const proposedTier = getNextTier(currentTier);
		if (!proposedTier) continue;

		const basis = PROMOTION_COMMISSION_BASIS[proposedTier as Exclude<AgentTier, "advisor">];
		const config = await resolveTierConfig(proposedTier);
		const commissionRequiredRm = Number(config.requirements.monthlySales ?? 0);
		const recruitsRequired = Number(config.requirements.teamMembers ?? 0);

		const ownRm = personal.get(agent.id) ?? 0;
		let commissionRm = ownRm;
		if (basis === "group") {
			const descendants = collectDescendants(agent.id, downline);
			commissionRm = round2(
				ownRm +
					descendants.reduce((s, id) => s + (personal.get(id) ?? 0), 0),
			);
		}

		const directRecruits = (downline.get(agent.id) ?? []).filter((id) => {
			const child = agents.find((a) => a.id === id);
			return child?.agentStatus === "active" && child.isActive;
		}).length;

		const missingRequirements: string[] = [];
		const basisLabel = basis === "group" ? "GBC" : "PBC";
		if (
			commissionRequiredRm > 0 &&
			commissionRm < commissionRequiredRm
		) {
			missingRequirements.push(
				`Need ${basisLabel} RM${commissionRequiredRm.toLocaleString("en-MY")} (current: RM${commissionRm.toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`,
			);
		}
		if (recruitsRequired > 0 && directRecruits < recruitsRequired) {
			missingRequirements.push(
				`Need ${recruitsRequired} direct recruits (current: ${directRecruits})`,
			);
		}

		// Keep shared validator in sync for promote path.
		const check = validateTierRequirements(
			currentTier,
			proposedTier,
			{ monthlySales: commissionRm, teamMembers: directRecruits },
			config,
		);

		const proposal: PromotionProposal = {
			agentId: agent.id,
			name: agent.name,
			agentCode: agent.agentCode,
			email: agent.email,
			currentTier,
			proposedTier,
			basis,
			commissionRm,
			commissionRequiredRm,
			directRecruits,
			recruitsRequired,
			eligible: check.eligible && missingRequirements.length === 0,
			missingRequirements,
		};

		if (!eligibleOnly || proposal.eligible) proposals.push(proposal);
	}

	proposals.sort((a, b) => {
		if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
		return (a.name ?? "").localeCompare(b.name ?? "");
	});

	return {
		asOf: new Date().toISOString(),
		assumptions: [
			"PBC = own primary converted negotiator net commission (cumulative).",
			"GBC = own + all recruitment descendants' PBC (cumulative).",
			"Direct recruits = active agents linked via recruitedBy (full-timer not tracked yet).",
			"One step at a time. Admin must approve — nothing auto-promotes.",
			"Thresholds: Sales RM50k/1, Team RM150k/3, Group RM750k/5, Supreme RM3m/15 (Hierarchy Promotion).",
		],
		proposals,
	};
}

export async function approvePromotionProposal(opts: {
	agentId: string;
	proposedTier: AgentTier;
	approvedBy: string;
	reason?: string;
}): Promise<{ success: boolean; error?: string }> {
	const [agent] = await db
		.select({
			id: user.id,
			agentTier: user.agentTier,
			agentStatus: user.agentStatus,
			isActive: user.isActive,
		})
		.from(user)
		.where(eq(user.id, opts.agentId))
		.limit(1);

	if (!agent) return { success: false, error: "Agent not found" };
	if (!agent.isActive || agent.agentStatus !== "active") {
		return { success: false, error: "Agent is not active" };
	}

	const currentTier = (agent.agentTier ?? "advisor") as AgentTier;
	const next = getNextTier(currentTier);
	if (next !== opts.proposedTier) {
		return {
			success: false,
			error: `Expected next tier ${next ?? "none"}, got ${opts.proposedTier}`,
		};
	}

	const listed = await listPromotionProposals({ eligibleOnly: false });
	const proposal = listed.proposals.find((p) => p.agentId === opts.agentId);
	if (!proposal?.eligible) {
		return {
			success: false,
			error: proposal
				? `Not eligible: ${proposal.missingRequirements.join("; ") || "criteria not met"}`
				: "No proposal for this agent",
		};
	}

	return promoteAgentTier(
		opts.agentId,
		opts.proposedTier,
		opts.approvedBy,
		opts.reason?.trim() ||
			`Autocount proposal approved (${proposal.basis.toUpperCase()} RM${proposal.commissionRm.toFixed(2)}, ${proposal.directRecruits} recruits)`,
		{
			monthlySales: proposal.commissionRm,
			teamMembers: proposal.directRecruits,
		},
	);
}

/** Fallback display names when DB config is missing. */
export function defaultTierLabel(tier: AgentTier): string {
	return AGENT_TIER_CONFIG[tier].displayName;
}
