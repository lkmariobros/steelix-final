import { and, desc, eq, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
	AGENT_TIER_CONFIG,
	type AgentTier,
	agentTierHistory,
	commissionAuditLog,
	leadershipBonusPayments,
	user,
} from "../models/auth";
import { transactions } from "../models/transactions";
import { db } from "../utils/db";
import {
	allocateLeadershipBonus,
	buildCumulativePercents,
	loadOwnTierPercents,
} from "./leadership-bonus";
import { resolveTierConfig, type ResolvedTierConfig } from "./tier-config";

const lbDownline = alias(user, "lb_downline");

/**
 * Agent tier management utilities for commission calculations
 * Leadership bonus: agent receivable × cumulative unclaimed tiers (Elson rules)
 */

export interface TierPromotionResult {
	success: boolean;
	previousTier: AgentTier | null;
	newTier: AgentTier;
	effectiveDate: Date;
	error?: string;
}

// Simplified representation type - 2 options only
export type RepresentationType = "direct" | "co_broking";

// Leadership bonus calculation result (preview / locked snapshot)
export interface LeadershipBonusInfo {
	uplineId: string | null;
	uplineName?: string;
	uplineTier: AgentTier | null;
	bonusRate: number; // Effective % of agent receivable for this recipient
	bonusAmount: number;
	/** @deprecated Kept for API compatibility; now stores agent receivable base */
	fromCompanyShare: number;
	/** Agent receivable commission used as LB base */
	fromAgentReceivable?: number;
}

export interface CommissionBreakdown {
	// Level 1: Property-based commission
	propertyPrice: number;
	commissionRate: number;
	totalCommission: number;

	// Level 2: Representation type (direct vs co_broking)
	representationType: RepresentationType;
	agentCommissionShare: number;
	coBrokerShare?: number;

	// Level 3: Company-agent split based on tier
	agentTier: AgentTier;
	companyCommissionSplit: number;
	companyShare: number;
	agentEarnings: number;

	// Level 4: Leadership Bonus (from agent receivable, cumulative tiers)
	leadershipBonus?: LeadershipBonusInfo;
	companyNetShare: number;

	// Summary
	breakdown: {
		totalCommission: number;
		coBrokerShare?: number;
		agentEarnings: number;
		leadershipBonus?: number;
		companyShare: number;
	};
}

/**
 * Get agent tier information with commission split and upline info
 */
export async function getAgentTierInfo(agentId: string) {
	const [agent] = await db
		.select({
			id: user.id,
			name: user.name,
			nickName: user.nickName,
			email: user.email,
			agentCode: user.agentCode,
			agentTier: user.agentTier,
			companyCommissionSplit: user.companyCommissionSplit,
			primaryCommissionSplit: user.primaryCommissionSplit,
			tierEffectiveDate: user.tierEffectiveDate,
			tierPromotedBy: user.tierPromotedBy,
			recruitedBy: user.recruitedBy,
			recruitedAt: user.recruitedAt,
		})
		.from(user)
		.where(eq(user.id, agentId))
		.limit(1);

	if (!agent) {
		throw new Error(`Agent not found: ${agentId}`);
	}

	const tier = agent.agentTier as AgentTier;
	const tierConfig = await resolveTierConfig(tier);

	return {
		...agent,
		tierConfig,
		displayName: tierConfig.displayName,
		description: tierConfig.description,
		requirements: tierConfig.requirements,
		leadershipBonusRate: tierConfig.leadershipBonusRate,
	};
}

/**
 * Get upline (recruiter) information for leadership bonus calculation
 */
export async function getUplineInfo(agentId: string): Promise<{
	uplineId: string | null;
	uplineName: string | null;
	uplineTier: AgentTier | null;
	leadershipBonusRate: number;
} | null> {
	// First, get the agent's recruiter
	const [agent] = await db
		.select({
			recruitedBy: user.recruitedBy,
		})
		.from(user)
		.where(eq(user.id, agentId))
		.limit(1);

	if (!agent || !agent.recruitedBy) {
		return null;
	}

	// Get the upline's information
	const [upline] = await db
		.select({
			id: user.id,
			name: user.name,
			agentTier: user.agentTier,
		})
		.from(user)
		.where(eq(user.id, agent.recruitedBy))
		.limit(1);

	if (!upline) {
		return null;
	}

	const uplineTier = upline.agentTier as AgentTier;
	const uplineConfig = await resolveTierConfig(uplineTier);

	return {
		uplineId: upline.id,
		uplineName: upline.name,
		uplineTier,
		leadershipBonusRate: uplineConfig.leadershipBonusRate,
	};
}

/**
 * Calculate enhanced commission with tier-based splits and Leadership Bonus.
 * LB preview uses agent receivable × cumulative unclaimed tiers.
 */
export function calculateEnhancedCommission(
	propertyPrice: number,
	commissionRate: number,
	representationType: RepresentationType,
	agentTier: AgentTier,
	companyCommissionSplit: number,
	coBrokerSplitPercentage = 50,
	uplineInfo?: { uplineTier: AgentTier; leadershipBonusRate: number } | null,
): CommissionBreakdown {
	// Input validation
	if (propertyPrice <= 0) {
		throw new Error("Property price must be positive");
	}
	if (commissionRate <= 0 || commissionRate > 100) {
		throw new Error("Commission rate must be between 0 and 100");
	}
	if (companyCommissionSplit <= 0 || companyCommissionSplit > 100) {
		throw new Error("Company commission split must be between 0 and 100");
	}

	// Level 1: Calculate total commission
	const totalCommission = propertyPrice * (commissionRate / 100);

	// Level 2: Apply representation type split (simplified to 2 options)
	let agentCommissionShare: number;
	let coBrokerShare: number | undefined;

	if (representationType === "co_broking") {
		agentCommissionShare =
			totalCommission * ((100 - coBrokerSplitPercentage) / 100);
		coBrokerShare = totalCommission * (coBrokerSplitPercentage / 100);
	} else {
		agentCommissionShare = totalCommission;
		coBrokerShare = undefined;
	}

	// Level 3: Apply company-agent split based on tier
	const agentSharePercentage = companyCommissionSplit / 100;
	const companyShare = agentCommissionShare * (1 - agentSharePercentage);
	const agentEarnings = agentCommissionShare * agentSharePercentage;

	// Level 4: LB from agent receivable (seller + immediate upline preview)
	let leadershipBonus: LeadershipBonusInfo | undefined;
	const companyNetShare = companyShare;

	if (uplineInfo) {
		const ownTier: number[] = [
			AGENT_TIER_CONFIG.sales_leader.leadershipBonusRate,
			AGENT_TIER_CONFIG.team_leader.leadershipBonusRate,
			AGENT_TIER_CONFIG.group_leader.leadershipBonusRate,
			AGENT_TIER_CONFIG.supreme_leader.leadershipBonusRate,
		];
		const uplineRank = [
			"advisor",
			"sales_leader",
			"team_leader",
			"group_leader",
			"supreme_leader",
		].indexOf(uplineInfo.uplineTier);
		if (uplineRank >= 1 && uplineInfo.leadershipBonusRate > 0) {
			ownTier[uplineRank - 1] = uplineInfo.leadershipBonusRate;
		}

		const preview = allocateLeadershipBonus(
			agentEarnings,
			[
				{ agentId: "seller", tier: agentTier },
				{ agentId: "upline", tier: uplineInfo.uplineTier },
			],
			ownTier,
		);
		const uplineAlloc = preview.allocations.find(
			(a) => a.agentId === "upline" && a.amountSen > 0,
		);
		if (uplineAlloc) {
			leadershipBonus = {
				uplineId: null,
				uplineTier: uplineInfo.uplineTier,
				bonusRate: uplineAlloc.effectiveRatePercent,
				bonusAmount: uplineAlloc.amountRm,
				fromCompanyShare: agentEarnings,
				fromAgentReceivable: agentEarnings,
			};
		}
	}

	return {
		propertyPrice,
		commissionRate,
		totalCommission,
		representationType,
		agentCommissionShare,
		coBrokerShare,
		agentTier,
		companyCommissionSplit,
		companyShare,
		agentEarnings,
		leadershipBonus,
		companyNetShare: Math.round(companyNetShare * 100) / 100,
		breakdown: {
			totalCommission,
			coBrokerShare,
			agentEarnings,
			leadershipBonus: leadershipBonus?.bonusAmount,
			companyShare: Math.round(companyNetShare * 100) / 100,
		},
	};
}

/**
 * Promote / update agent tier with audit trail.
 * Admin Manage dialog may also set Primary / Secondary commission overrides.
 */
export async function promoteAgentTier(
	agentId: string,
	newTier: AgentTier,
	promotedBy: string,
	reason: string,
	performanceMetrics?: Record<string, unknown>,
	commissionOverrides?: {
		secondaryCommissionSplit?: number;
		primaryCommissionSplit?: number;
	},
): Promise<TierPromotionResult> {
	try {
		// Get current agent info
		const currentAgent = await getAgentTierInfo(agentId);
		const previousTier = currentAgent.agentTier;

		const effectiveDate = new Date();
		const newTierConfig = await resolveTierConfig(newTier);
		const secondarySplit =
			commissionOverrides?.secondaryCommissionSplit ??
			newTierConfig.commissionSplit;
		const primarySplit =
			commissionOverrides?.primaryCommissionSplit ??
			currentAgent.primaryCommissionSplit ??
			100;

		// Update user tier and commission splits
		await db
			.update(user)
			.set({
				agentTier: newTier,
				companyCommissionSplit: secondarySplit,
				primaryCommissionSplit: primarySplit,
				tierEffectiveDate: effectiveDate,
				tierPromotedBy: promotedBy,
				updatedAt: effectiveDate,
			})
			.where(eq(user.id, agentId));

		// Create audit trail entry
		await db.insert(agentTierHistory).values({
			agentId,
			previousTier,
			newTier,
			effectiveDate,
			promotedBy,
			reason,
			performanceMetrics: performanceMetrics
				? JSON.stringify({
						...performanceMetrics,
						secondaryCommissionSplit: secondarySplit,
						primaryCommissionSplit: primarySplit,
					})
				: JSON.stringify({
						secondaryCommissionSplit: secondarySplit,
						primaryCommissionSplit: primarySplit,
					}),
		});

		return {
			success: true,
			previousTier,
			newTier,
			effectiveDate,
		};
	} catch (error) {
		return {
			success: false,
			previousTier: null,
			newTier,
			effectiveDate: new Date(),
			error: error instanceof Error ? error.message : "Unknown error occurred",
		};
	}
}

/**
 * Get agent tier history for audit purposes
 */
export async function getAgentTierHistory(agentId: string) {
	return await db
		.select({
			id: agentTierHistory.id,
			previousTier: agentTierHistory.previousTier,
			newTier: agentTierHistory.newTier,
			effectiveDate: agentTierHistory.effectiveDate,
			promotedBy: agentTierHistory.promotedBy,
			reason: agentTierHistory.reason,
			performanceMetrics: agentTierHistory.performanceMetrics,
			createdAt: agentTierHistory.createdAt,
		})
		.from(agentTierHistory)
		.where(eq(agentTierHistory.agentId, agentId))
		.orderBy(agentTierHistory.effectiveDate);
}

/**
 * Log commission calculation for audit trail
 */
export async function logCommissionAudit(
	transactionId: string,
	agentId: string,
	oldValues: Record<string, unknown>,
	newValues: Record<string, unknown>,
	changedBy: string,
	changeReason: string,
	ipAddress?: string,
	userAgent?: string,
) {
	await db.insert(commissionAuditLog).values({
		transactionId,
		agentId,
		oldValues: JSON.stringify(oldValues),
		newValues: JSON.stringify(newValues),
		changedBy,
		changeReason,
		ipAddress,
		userAgent,
	});
}

/**
 * Validate if agent meets requirements for tier promotion
 */
export function validateTierRequirements(
	currentTier: AgentTier,
	targetTier: AgentTier,
	performanceMetrics: {
		monthlySales: number;
		teamMembers: number;
	},
	config?: ResolvedTierConfig,
): { eligible: boolean; missingRequirements: string[] } {
	const requirements =
		config?.requirements ?? AGENT_TIER_CONFIG[targetTier].requirements;
	const missingRequirements: string[] = [];

	if (requirements.teamMembers > 0) {
		if (performanceMetrics.teamMembers < requirements.teamMembers) {
			missingRequirements.push(
				`Need ${requirements.teamMembers} direct recruits (current: ${performanceMetrics.teamMembers})`,
			);
		}
	}

	if (requirements.monthlySales > 0) {
		if (performanceMetrics.monthlySales < requirements.monthlySales) {
			missingRequirements.push(
				`Need ${requirements.monthlySales} monthly sales (current: ${performanceMetrics.monthlySales})`,
			);
		}
	}

	return {
		eligible: missingRequirements.length === 0,
		missingRequirements,
	};
}

/**
 * Create a leadership bonus payment record
 */
export async function createLeadershipBonusPayment(
	transactionId: string,
	downlineAgentId: string,
	uplineAgentId: string,
	uplineTier: AgentTier,
	originalCommissionAmount: number,
	companyShareAmount: number,
	leadershipBonusRate: number,
	leadershipBonusAmount: number,
) {
	const [payment] = await db
		.insert(leadershipBonusPayments)
		.values({
			transactionId,
			downlineAgentId,
			uplineAgentId,
			uplineTier,
			originalCommissionAmount: originalCommissionAmount.toFixed(2),
			companyShareAmount: companyShareAmount.toFixed(2),
			leadershipBonusRate: leadershipBonusRate.toFixed(4),
			leadershipBonusAmount: leadershipBonusAmount.toFixed(2),
			status: "pending",
		})
		.returning();

	return payment;
}

/**
 * Get leadership bonus payments for an upline agent (with case + downline labels for calc UI).
 * Cancelled rows are hidden unless `includeCancelled` is set (admin view keeps them).
 */
export async function getLeadershipBonusPayments(
	uplineAgentId: string,
	opts: { includeCancelled?: boolean } = {},
) {
	return await db
		.select({
			id: leadershipBonusPayments.id,
			transactionId: leadershipBonusPayments.transactionId,
			downlineAgentId: leadershipBonusPayments.downlineAgentId,
			downlineName: lbDownline.name,
			downlineNickName: lbDownline.nickName,
			downlineAgentCode: lbDownline.agentCode,
			caseNo: transactions.caseNo,
			projectName: transactions.projectName,
			unitNo: transactions.unitNo,
			uplineTier: leadershipBonusPayments.uplineTier,
			/** Agent receivable base used for LB (RM). */
			originalCommissionAmount:
				leadershipBonusPayments.originalCommissionAmount,
			companyShareAmount: leadershipBonusPayments.companyShareAmount,
			/** Effective % applied for this upline on the case. */
			leadershipBonusRate: leadershipBonusPayments.leadershipBonusRate,
			leadershipBonusAmount: leadershipBonusPayments.leadershipBonusAmount,
			status: leadershipBonusPayments.status,
			paidAt: leadershipBonusPayments.paidAt,
			createdAt: leadershipBonusPayments.createdAt,
		})
		.from(leadershipBonusPayments)
		.leftJoin(
			lbDownline,
			eq(leadershipBonusPayments.downlineAgentId, lbDownline.id),
		)
		.leftJoin(
			transactions,
			eq(leadershipBonusPayments.transactionId, transactions.id),
		)
		.where(
			opts.includeCancelled
				? eq(leadershipBonusPayments.uplineAgentId, uplineAgentId)
				: and(
						eq(leadershipBonusPayments.uplineAgentId, uplineAgentId),
						ne(leadershipBonusPayments.status, "cancelled"),
					),
		)
		.orderBy(desc(leadershipBonusPayments.createdAt));
}

/** Tier rate labels for agent-facing “how calculated” UI. */
export async function getLeadershipBonusCalculationGuide() {
	const ownTierPercents = await loadOwnTierPercents();
	const cumulativePercents = buildCumulativePercents(ownTierPercents);
	const [sl, tl, gl, su] = ownTierPercents;
	return {
		formula:
			"Leadership Bonus = Downline agent receivable (their share, before SST) × your effective rate % − 8% SST",
		explanation:
			"On each case, your effective rate is the unclaimed leadership tiers up to your rank (cumulative). Each tier is claimed once along the upline chain. 8% SST is then deducted from the bonus.",
		ownTierRates: {
			sales_leader: sl ?? 0,
			team_leader: tl ?? 0,
			group_leader: gl ?? 0,
			supreme_leader: su ?? 0,
		},
		cumulativeCeilings: {
			advisor: cumulativePercents[0] ?? 0,
			sales_leader: cumulativePercents[1] ?? 0,
			team_leader: cumulativePercents[2] ?? 0,
			group_leader: cumulativePercents[3] ?? 0,
			supreme_leader: cumulativePercents[4] ?? 0,
		},
	};
}

/**
 * Set agent's upline (recruiter)
 */
export async function setAgentUpline(
	agentId: string,
	recruitedBy: string,
	setBy: string,
): Promise<{ success: boolean; error?: string }> {
	try {
		// Validate that the recruiter exists and is not the same as the agent
		if (agentId === recruitedBy) {
			return { success: false, error: "Agent cannot recruit themselves" };
		}

		const [recruiter] = await db
			.select({ id: user.id, name: user.name })
			.from(user)
			.where(eq(user.id, recruitedBy))
			.limit(1);

		if (!recruiter) {
			return { success: false, error: "Recruiter not found" };
		}

		// Update the agent's recruited_by field
		await db
			.update(user)
			.set({
				recruitedBy,
				recruitedAt: new Date(),
				updatedAt: new Date(),
			})
			.where(eq(user.id, agentId));

		return { success: true };
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : "Unknown error occurred",
		};
	}
}

/**
 * Get downline agents (agents recruited by this agent)
 */
export async function getDownlineAgents(uplineAgentId: string) {
	return await db
		.select({
			id: user.id,
			name: user.name,
			email: user.email,
			agentTier: user.agentTier,
			recruitedAt: user.recruitedAt,
		})
		.from(user)
		.where(eq(user.recruitedBy, uplineAgentId));
}
