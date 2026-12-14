import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
	AGENT_TIER_CONFIG,
	type AgentTier,
	agentTierSchema,
} from "../models/auth";
import { resolveTierConfig } from "../services/tier-config";
import {
	calculateEnhancedCommission,
	getAgentTierHistory,
	getAgentTierInfo,
	getDownlineAgents,
	getLeadershipBonusCalculationGuide,
	getLeadershipBonusPayments,
	getUplineInfo,
	promoteAgentTier,
	setAgentUpline,
	validateTierRequirements,
} from "../services/agent-tier";
import { getLeadershipBonusSummaryRows } from "../services/leadership-bonus-summary";
import {
	approvePromotionProposal,
	listPromotionProposals,
} from "../services/promotion-proposals";
import { adminProcedure, protectedProcedure, router } from "../utils/trpc";

/**
 * Agent tier management router for commission calculations
 * Updated for New Leadership Plan with Leadership Bonus support
 */

// Input schemas - simplified representation type (2 options)
const calculateCommissionInput = z.object({
	propertyPrice: z.number().positive("Property price must be positive"),
	commissionRate: z
		.number()
		.min(0.1)
		.max(100, "Commission rate must be between 0.1 and 100"),
	representationType: z.enum(["direct", "co_broking"]),
	coBrokerSplitPercentage: z.number().min(0).max(100).optional().default(50),
	includeLeadershipBonus: z.boolean().optional().default(true),
});

const promoteAgentInput = z.object({
	agentId: z.string().min(1, "Agent ID is required"),
	newTier: agentTierSchema,
	reason: z.string().min(1, "Reason is required"),
	/** Secondary market agent split % — defaults to tier config when omitted */
	secondaryCommissionSplit: z.number().min(0).max(100).optional(),
	/** Primary market agent entitlement % — defaults to current / 100 when omitted */
	primaryCommissionSplit: z.number().min(0).max(100).optional(),
	performanceMetrics: z
		.object({
			monthlySales: z.number().min(0),
			teamMembers: z.number().min(0),
		})
		.optional(),
});

const validateTierInput = z.object({
	targetTier: agentTierSchema,
	performanceMetrics: z.object({
		monthlySales: z.number().min(0),
		teamMembers: z.number().min(0),
	}),
});

export const agentTiersRouter = router({
	// Get current agent's tier information
	getMyTierInfo: protectedProcedure.query(async ({ ctx }) => {
		return await getAgentTierInfo(ctx.session.user.id);
	}),

	// Get specific agent's tier information (admin only)
	getAgentTierInfo: adminProcedure
		.input(z.object({ agentId: z.string() }))
		.query(async ({ input }) => {
			return await getAgentTierInfo(input.agentId);
		}),

	// Calculate enhanced commission with current user's tier and leadership bonus
	calculateCommission: protectedProcedure
		.input(calculateCommissionInput)
		.query(async ({ ctx, input }) => {
			// Get user's tier information from enhanced session
			const userSession = ctx.session.user as typeof ctx.session.user & {
				agentTier?: string;
				companyCommissionSplit?: number;
			};
			const agentTier: AgentTier =
				(userSession.agentTier as AgentTier) || "advisor";
			const companyCommissionSplit =
				userSession.companyCommissionSplit ??
				AGENT_TIER_CONFIG[agentTier].commissionSplit;

			// Get upline info for leadership bonus calculation
			let uplineData: {
				uplineTier: AgentTier;
				leadershipBonusRate: number;
			} | null = null;
			if (input.includeLeadershipBonus) {
				const uplineInfo = await getUplineInfo(ctx.session.user.id);
				if (uplineInfo?.uplineTier) {
					uplineData = {
						uplineTier: uplineInfo.uplineTier,
						leadershipBonusRate: uplineInfo.leadershipBonusRate,
					};
				}
			}

			return calculateEnhancedCommission(
				input.propertyPrice,
				input.commissionRate,
				input.representationType,
				agentTier,
				companyCommissionSplit,
				input.coBrokerSplitPercentage,
				uplineData,
			);
		}),

	// Calculate commission for specific agent (admin only)
	calculateCommissionForAgent: adminProcedure
		.input(
			calculateCommissionInput.extend({
				agentId: z.string(),
			}),
		)
		.query(async ({ input }) => {
			const agentInfo = await getAgentTierInfo(input.agentId);

			// Get upline info for leadership bonus calculation
			let uplineData: {
				uplineTier: AgentTier;
				leadershipBonusRate: number;
			} | null = null;
			if (input.includeLeadershipBonus) {
				const uplineInfo = await getUplineInfo(input.agentId);
				if (uplineInfo?.uplineTier) {
					uplineData = {
						uplineTier: uplineInfo.uplineTier,
						leadershipBonusRate: uplineInfo.leadershipBonusRate,
					};
				}
			}

			return calculateEnhancedCommission(
				input.propertyPrice,
				input.commissionRate,
				input.representationType,
				(agentInfo.agentTier || "advisor") as AgentTier,
				agentInfo.companyCommissionSplit ||
					AGENT_TIER_CONFIG[(agentInfo.agentTier || "advisor") as AgentTier]
						.commissionSplit,
				input.coBrokerSplitPercentage,
				uplineData,
			);
		}),

	// Get tier configuration
	getTierConfig: protectedProcedure.query(() => {
		return AGENT_TIER_CONFIG;
	}),

	// Validate tier promotion requirements
	validateTierRequirements: protectedProcedure
		.input(validateTierInput)
		.query(async ({ ctx, input }) => {
			const agentInfo = await getAgentTierInfo(ctx.session.user.id);

			return validateTierRequirements(
				(agentInfo.agentTier || "advisor") as AgentTier,
				input.targetTier,
				input.performanceMetrics,
			);
		}),

	// Promote agent tier (admin only)
	promoteAgent: adminProcedure
		.input(promoteAgentInput)
		.mutation(async ({ ctx, input }) => {
			const result = await promoteAgentTier(
				input.agentId,
				input.newTier,
				ctx.session.user.id,
				input.reason,
				input.performanceMetrics,
				{
					secondaryCommissionSplit: input.secondaryCommissionSplit,
					primaryCommissionSplit: input.primaryCommissionSplit,
				},
			);
			if (!result.success) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: result.error || "Failed to update agent tier",
				});
			}
			return result;
		}),

	// Get agent tier history
	getMyTierHistory: protectedProcedure.query(async ({ ctx }) => {
		return await getAgentTierHistory(ctx.session.user.id);
	}),

	// Get specific agent's tier history (admin only)
	getAgentTierHistory: adminProcedure
		.input(z.object({ agentId: z.string() }))
		.query(async ({ input }) => {
			return await getAgentTierHistory(input.agentId);
		}),

	// Get commission preview for transaction with leadership bonus
	getCommissionPreview: protectedProcedure
		.input(
			z.object({
				propertyPrice: z.number().positive(),
				commissionType: z.enum(["percentage", "fixed"]),
				commissionValue: z.number().positive(),
				representationType: z.enum(["direct", "co_broking"]),
				coBrokerSplitPercentage: z
					.number()
					.min(0)
					.max(100)
					.optional()
					.default(50),
				includeLeadershipBonus: z.boolean().optional().default(true),
			}),
		)
		.query(async ({ ctx, input }) => {
			const userSession = ctx.session.user as typeof ctx.session.user & {
				agentTier?: string;
				companyCommissionSplit?: number;
			};
			const agentTier: AgentTier =
				(userSession.agentTier as AgentTier) || "advisor";
			const tierConfig = await resolveTierConfig(agentTier);
			const companyCommissionSplit =
				userSession.companyCommissionSplit ?? tierConfig.commissionSplit;

			// Calculate commission rate
			let commissionRate: number;
			if (input.commissionType === "percentage") {
				commissionRate = input.commissionValue;
			} else {
				// Convert fixed amount to percentage
				commissionRate = (input.commissionValue / input.propertyPrice) * 100;
			}

			// Get upline info for leadership bonus
			let uplineInfo: Awaited<ReturnType<typeof getUplineInfo>> = null;
			let uplineData: {
				uplineTier: AgentTier;
				leadershipBonusRate: number;
			} | null = null;
			if (input.includeLeadershipBonus) {
				uplineInfo = await getUplineInfo(ctx.session.user.id);
				if (uplineInfo?.uplineTier) {
					uplineData = {
						uplineTier: uplineInfo.uplineTier,
						leadershipBonusRate: uplineInfo.leadershipBonusRate,
					};
				}
			}

			const breakdown = calculateEnhancedCommission(
				input.propertyPrice,
				commissionRate,
				input.representationType,
				agentTier,
				companyCommissionSplit,
				input.coBrokerSplitPercentage,
				uplineData,
			);

			return {
				...breakdown,
				commissionType: input.commissionType,
				commissionValue: input.commissionValue,
				tierInfo: {
					tier: agentTier,
					displayName: AGENT_TIER_CONFIG[agentTier].displayName,
					description: AGENT_TIER_CONFIG[agentTier].description,
					leadershipBonusRate: AGENT_TIER_CONFIG[agentTier].leadershipBonusRate,
				},
				uplineInfo: uplineInfo
					? {
							uplineName: uplineInfo.uplineName,
							uplineTier: uplineInfo.uplineTier,
							bonusRate: uplineInfo.leadershipBonusRate,
						}
					: null,
			};
		}),

	// Get all agents with tier information (admin only)
	getAllAgentsWithTiers: adminProcedure
		.input(
			z.object({
				limit: z.number().min(1).max(100).default(50),
				offset: z.number().min(0).default(0),
			}),
		)
		.query(async ({ input }) => {
			const { db } = await import("../utils/db");
			const { user } = await import("../models/auth");

			const agents = await db
				.select({
					id: user.id,
					name: user.name,
					email: user.email,
					agentTier: user.agentTier,
					companyCommissionSplit: user.companyCommissionSplit,
					tierEffectiveDate: user.tierEffectiveDate,
					recruitedBy: user.recruitedBy,
					role: user.role,
					createdAt: user.createdAt,
				})
				.from(user)
				.limit(input.limit)
				.offset(input.offset)
				.orderBy(user.createdAt);

			return agents.map((agent) => ({
				...agent,
				tierConfig:
					AGENT_TIER_CONFIG[(agent.agentTier || "advisor") as AgentTier],
			}));
		}),

	// Bulk tier update (admin only) - for future use
	bulkUpdateTiers: adminProcedure
		.input(
			z.object({
				updates: z.array(
					z.object({
						agentId: z.string(),
						newTier: agentTierSchema,
						reason: z.string(),
					}),
				),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const results = [];

			for (const update of input.updates) {
				const result = await promoteAgentTier(
					update.agentId,
					update.newTier,
					ctx.session.user.id,
					update.reason,
				);
				results.push({ agentId: update.agentId, ...result });
			}

			return results;
		}),

	// ========== PROMOTION AUTOCOUNT (proposals only) ==========

	/** List agents who meet next-tier criteria. Never promotes. */
	listPromotionProposals: adminProcedure
		.input(
			z
				.object({
					eligibleOnly: z.boolean().optional().default(true),
				})
				.optional(),
		)
		.query(async ({ input }) => {
			return listPromotionProposals({
				eligibleOnly: input?.eligibleOnly ?? true,
			});
		}),

	/** Approve one autocount proposal (admin confirm — still not automatic). */
	approvePromotionProposal: adminProcedure
		.input(
			z.object({
				agentId: z.string().min(1),
				proposedTier: agentTierSchema,
				reason: z.string().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const result = await approvePromotionProposal({
				agentId: input.agentId,
				proposedTier: input.proposedTier,
				approvedBy: ctx.session.user.id,
				reason: input.reason,
			});
			if (!result.success) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: result.error ?? "Promotion failed",
				});
			}
			return result;
		}),

	// ========== LEADERSHIP BONUS PROCEDURES ==========

	// Get current user's upline (recruiter) info
	getMyUpline: protectedProcedure.query(async ({ ctx }) => {
		return await getUplineInfo(ctx.session.user.id);
	}),

	// Get current user's downline agents
	getMyDownline: protectedProcedure.query(async ({ ctx }) => {
		return await getDownlineAgents(ctx.session.user.id);
	}),

	// Get current user's leadership bonus payments received
	getMyLeadershipBonusPayments: protectedProcedure.query(async ({ ctx }) => {
		return await getLeadershipBonusPayments(ctx.session.user.id);
	}),

	// Set agent's upline (admin only)
	setAgentUpline: adminProcedure
		.input(
			z.object({
				agentId: z.string().min(1, "Agent ID is required"),
				recruitedBy: z.string().min(1, "Recruiter ID is required"),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			return await setAgentUpline(
				input.agentId,
				input.recruitedBy,
				ctx.session.user.id,
			);
		}),

	// Get agent's upline (admin only)
	getAgentUpline: adminProcedure
		.input(z.object({ agentId: z.string() }))
		.query(async ({ input }) => {
			return await getUplineInfo(input.agentId);
		}),

	// Get agent's downline (admin only)
	getAgentDownline: adminProcedure
		.input(z.object({ agentId: z.string() }))
		.query(async ({ input }) => {
			return await getDownlineAgents(input.agentId);
		}),

	// Get agent's leadership bonus payments (admin only)
	getAgentLeadershipBonusPayments: adminProcedure
		.input(z.object({ agentId: z.string() }))
		.query(async ({ input }) => {
			return await getLeadershipBonusPayments(input.agentId, {
				includeCancelled: true,
			});
		}),

	// Get leadership bonus summary for current user (totals + how figure is calculated)
	// Pending / Earned / Total (agreed with Elson, 14 Dec 2026):
	// Earned = the downline agent's commission payout is approved (or released / paid).
	// Pending = recorded but payout not approved yet, plus live estimates for
	// Verified (not yet Converted) cases. Total = Pending + Earned.
	getMyLeadershipBonusSummary: protectedProcedure.query(async ({ ctx }) => {
		const [payments, downline, agentInfo, calculation] = await Promise.all([
			getLeadershipBonusSummaryRows(ctx.session.user.id),
			getDownlineAgents(ctx.session.user.id),
			getAgentTierInfo(ctx.session.user.id),
			getLeadershipBonusCalculationGuide(),
		]);

		const money = (v: string | null | undefined) =>
			Number.parseFloat(v || "0") || 0;
		const round2 = (n: number) => Math.round(n * 100) / 100;
		const fmt = (n: number) =>
			n.toLocaleString("en-MY", {
				minimumFractionDigits: 2,
				maximumFractionDigits: 2,
			});
		const sumWhere = (pred: (p: (typeof payments)[number]) => boolean) =>
			payments
				.filter(pred)
				.reduce((sum, p) => sum + money(p.leadershipBonusAmount), 0);

		const totalEstimate = sumWhere((p) => p.stage === "estimate");
		const totalPending = sumWhere(
			(p) => p.stage === "pending" || p.stage === "estimate",
		);
		const totalEarned = sumWhere((p) => p.stage === "earned");
		const totalPaid = sumWhere((p) => p.status === "paid");

		const recentPayments = payments.slice(0, 20).map((p) => {
			const base = money(p.originalCommissionAmount);
			// DB column is decimal (%)
			const rate = Number(p.leadershipBonusRate ?? 0);
			const amount = money(p.leadershipBonusAmount);
			const beforeSst = round2((base * rate) / 100);
			const hasSst = beforeSst - amount > 0.01;
			const downlineLabel =
				p.downlineNickName ||
				p.downlineName ||
				p.downlineAgentCode ||
				"Downline agent";
			return {
				id: p.id,
				transactionId: p.transactionId,
				caseNo: p.caseNo,
				projectName: p.projectName,
				unitNo: p.unitNo,
				downlineAgentId: p.downlineAgentId,
				downlineName: downlineLabel,
				downlineAgentCode: p.downlineAgentCode,
				uplineTier: p.uplineTier,
				baseAmount: round2(base),
				effectiveRatePercent: round2(rate),
				bonusAmount: round2(amount),
				status: p.status,
				/** estimate | pending | earned */
				stage: p.stage,
				isEstimate: p.isEstimate,
				paidAt: p.paidAt,
				createdAt: p.createdAt,
				/** e.g. "10,000.00 × 5% = 500.00 − 8% SST = 460.00" */
				calculationLine: hasSst
					? `${fmt(base)} × ${round2(rate)}% = ${fmt(beforeSst)} − 8% SST = ${fmt(amount)}`
					: `${fmt(base)} × ${round2(rate)}% = ${fmt(amount)}`,
			};
		});

		return {
			currentTier: agentInfo.agentTier,
			leadershipBonusRate: agentInfo.leadershipBonusRate,
			downlineCount: downline.length,
			totalPendingBonus: round2(totalPending),
			/** Part of Pending that is a live estimate (case not converted yet). */
			totalEstimateBonus: round2(totalEstimate),
			totalEarnedBonus: round2(totalEarned),
			totalPaidBonus: round2(totalPaid),
			/** Total = Pending + Earned. */
			totalEarnings: round2(totalPending + totalEarned),
			calculation,
			recentPayments,
		};
	}),
});
