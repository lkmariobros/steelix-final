"use client";

import { TierBadge } from "@/components/agent-tier/tier-badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useAgentDashboard } from "@/contexts/agent-dashboard-context";
import type { LeadershipBonusPaymentBreakdown } from "@/contexts/agent-dashboard-context";
import {
	AGENT_TIER_CONFIG,
	type AgentTier,
	TIER_COLORS,
	hasLeadershipBonus,
} from "@/lib/agent-tier-config";
import { formatCurrency } from "@/lib/format-currency";
import { cn } from "@/lib/utils";
import {
	RiArrowUpLine,
	RiCalculatorLine,
	RiCheckboxCircleLine,
	RiMoneyDollarCircleLine,
	RiTeamLine,
	RiTimeLine,
	RiUserAddLine,
} from "@remixicon/react";
import { InsightMetricCard } from "./insight-metric-card";

interface LeadershipBonusWidgetProps {
	className?: string;
}

/** Earned = agent payout approved; Pending = not yet; Estimate = case not converted yet. */
function stageLabel(payment: LeadershipBonusPaymentBreakdown) {
	if (payment.stage === "estimate") return "Estimate";
	if (payment.stage === "earned") {
		return payment.status === "paid" ? "Earned · Paid" : "Earned";
	}
	if (payment.stage === "pending") return "Pending";
	if (payment.status === "paid") return "Paid";
	if (payment.status === "approved") return "Approved";
	if (payment.status === "pending") return "Pending";
	if (payment.status === "cancelled") return "Cancelled";
	return payment.status || "—";
}

function stageTone(payment: LeadershipBonusPaymentBreakdown) {
	if (payment.stage === "earned") {
		return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400";
	}
	if (payment.stage === "estimate") {
		return "bg-muted text-muted-foreground";
	}
	return "bg-amber-500/12 text-amber-700 dark:text-amber-400";
}

function PaymentRow({ payment }: { payment: LeadershipBonusPaymentBreakdown }) {
	const caseLabel = payment.caseNo || "Case";
	const detailBits = [payment.projectName, payment.unitNo]
		.filter(Boolean)
		.join(" · ");
	// Bonuses from Dec 2026 have 8% SST deducted; older rows show base × rate only.
	const beforeSst =
		Math.round(payment.baseAmount * payment.effectiveRatePercent) / 100;
	const hasSst = beforeSst - payment.bonusAmount > 0.01;

	return (
		<div className="rounded-xl border border-border/40 bg-background/60 px-3 py-3">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0 space-y-0.5">
					<p className="font-semibold text-sm">
						{caseLabel}
						{detailBits ? (
							<span className="ml-1.5 font-normal text-muted-foreground text-xs">
								{detailBits}
							</span>
						) : null}
					</p>
					<p className="text-muted-foreground text-xs">
						From {payment.downlineName}
						{payment.uplineTier
							? ` · as ${
									AGENT_TIER_CONFIG[payment.uplineTier as AgentTier]
										?.displayName ?? payment.uplineTier
								}`
							: null}
					</p>
				</div>
				<div className="text-right">
					<p
						className={cn(
							"font-semibold text-sm tabular-nums",
							payment.stage === "estimate"
								? "text-muted-foreground"
								: "text-emerald-700 dark:text-emerald-400",
						)}
					>
						{payment.stage === "estimate" ? "≈ " : null}
						{formatCurrency(payment.bonusAmount)}
					</p>
					<span
						className={cn(
							"mt-0.5 inline-flex rounded-full px-2 py-0.5 font-medium text-[10px]",
							stageTone(payment),
						)}
					>
						{stageLabel(payment)}
					</span>
				</div>
			</div>
			<p className="mt-2 rounded-lg bg-muted/50 px-2.5 py-1.5 font-mono text-[11px] text-foreground/85 tabular-nums">
				{formatCurrency(payment.baseAmount)} × {payment.effectiveRatePercent}% ={" "}
				{hasSst ? (
					<>
						{formatCurrency(beforeSst)} − 8% SST ={" "}
					</>
				) : null}
				{formatCurrency(payment.bonusAmount)}
			</p>
			<p className="mt-1 text-[10px] text-muted-foreground">
				Agent receivable (before SST) × your effective rate on this case
				{hasSst ? ", less 8% SST" : ""}
			</p>
			{payment.stage === "estimate" ? (
				<p className="mt-1 text-[10px] text-muted-foreground">
					Estimate only: the case is not converted yet. The final bonus is
					recorded when the case is converted.
				</p>
			) : payment.stage === "pending" ? (
				<p className="mt-1 text-[10px] text-muted-foreground">
					Becomes Earned once the agent&apos;s commission payout is approved.
				</p>
			) : null}
		</div>
	);
}

export function LeadershipBonusWidget({
	className,
}: LeadershipBonusWidgetProps) {
	const { bonusSummary, uplineInfo, downline, isLoading } = useAgentDashboard();

	if (isLoading) {
		return (
			<Card
				className={cn(
					"gap-0 overflow-hidden rounded-3xl border-border/60 py-0 shadow-card",
					className,
				)}
			>
				<CardHeader className="border-border/50 border-b px-5 py-4">
					<Skeleton className="h-5 w-48" />
				</CardHeader>
				<CardContent className="p-5">
					<div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
						{["lb1", "lb2", "lb3", "lb4", "lb5"].map((id) => (
							<div
								key={id}
								className="space-y-3 rounded-2xl border border-border/50 p-4"
							>
								<Skeleton className="size-10 rounded-xl" />
								<Skeleton className="h-3 w-20" />
								<Skeleton className="h-7 w-14" />
							</div>
						))}
					</div>
				</CardContent>
			</Card>
		);
	}

	if (!bonusSummary) return null;

	const currentTier = (bonusSummary.currentTier || "advisor") as AgentTier;
	const hasBonus =
		bonusSummary.leadershipBonusRate > 0 || hasLeadershipBonus(currentTier);
	const calculation = bonusSummary.calculation;
	const earned = bonusSummary.totalEarnedBonus ?? 0;
	const estimate = bonusSummary.totalEstimateBonus ?? 0;
	const recentPayments = Array.isArray(bonusSummary.recentPayments)
		? bonusSummary.recentPayments
		: [];
	const ownRates = calculation?.ownTierRates;
	const rateRows: Array<{ tier: AgentTier; rate: number }> = ownRates
		? [
				{ tier: "sales_leader", rate: ownRates.sales_leader },
				{ tier: "team_leader", rate: ownRates.team_leader },
				{ tier: "group_leader", rate: ownRates.group_leader },
				{ tier: "supreme_leader", rate: ownRates.supreme_leader },
			]
		: [];

	return (
		<Card
			className={cn(
				"gap-0 overflow-hidden rounded-3xl border-border/60 py-0 shadow-card",
				className,
			)}
		>
			<CardHeader className="border-border/50 border-b px-5 py-4">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div>
						<CardTitle className="flex items-center gap-2 text-base">
							<span className="flex size-9 items-center justify-center rounded-xl bg-primary/12 text-primary">
								<RiTeamLine className="size-4" />
							</span>
							Leadership Bonus
						</CardTitle>
						<CardDescription className="mt-1">
							Bonus earnings from your recruited team — see how each figure is
							calculated
						</CardDescription>
					</div>
					<TierBadge tier={currentTier} />
				</div>
			</CardHeader>
			<CardContent className="space-y-5 p-5">
				<div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
					<InsightMetricCard
						label="Total"
						value={formatCurrency(bonusSummary.totalEarnings)}
						icon={<RiMoneyDollarCircleLine className="size-5" />}
						iconTone="primary"
						changeLabel="Pending + Earned"
						trend={bonusSummary.totalEarnings > 0 ? "up" : "neutral"}
					/>
					<InsightMetricCard
						label="Earned"
						value={formatCurrency(earned)}
						icon={<RiCheckboxCircleLine className="size-5" />}
						iconTone="success"
						changeLabel={earned > 0 ? "Agent payout approved" : "No earnings yet"}
						trend={earned > 0 ? "up" : "neutral"}
					/>
					<InsightMetricCard
						label="Pending"
						value={formatCurrency(bonusSummary.totalPendingBonus)}
						icon={<RiTimeLine className="size-5" />}
						iconTone="warning"
						changeLabel={
							estimate > 0
								? `Incl. ${formatCurrency(estimate)} estimate`
								: bonusSummary.totalPendingBonus > 0
									? "Awaiting approval"
									: "Clear"
						}
						trend="neutral"
					/>
					<InsightMetricCard
						label="Direct Recruits"
						value={bonusSummary.downlineCount.toString()}
						icon={<RiUserAddLine className="size-5" />}
						iconTone="primary"
						changeLabel="Your team"
						trend="neutral"
					/>
					<InsightMetricCard
						label="Own-tier rate"
						value={
							bonusSummary.leadershipBonusRate > 0
								? `${bonusSummary.leadershipBonusRate}%`
								: "—"
						}
						icon={<RiArrowUpLine className="size-5" />}
						iconTone="info"
						changeLabel={hasBonus ? "Active" : "Locked"}
						trend={hasBonus ? "up" : "neutral"}
					/>
				</div>

				{hasBonus && calculation && (
					<div className="rounded-2xl border border-primary/20 bg-primary/5 p-4">
						<div className="mb-3 flex items-center gap-2">
							<span className="flex size-8 items-center justify-center rounded-lg bg-primary/15 text-primary">
								<RiCalculatorLine className="size-4" />
							</span>
							<div>
								<p className="font-semibold text-sm">How it is calculated</p>
								<p className="text-muted-foreground text-xs">
									So you can see where each bonus figure comes from
								</p>
							</div>
						</div>
						<p className="rounded-xl bg-background/80 px-3 py-2 font-medium text-sm">
							{calculation.formula}
						</p>
						<p className="mt-2 text-muted-foreground text-xs leading-relaxed">
							{calculation.explanation}
						</p>
						{rateRows.length > 0 && (
							<div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
								{rateRows.map(({ tier, rate }) => (
									<div
										key={tier}
										className={cn(
											"rounded-xl border px-2.5 py-2",
											tier === currentTier
												? "border-primary/40 bg-primary/10"
												: "border-border/50 bg-background/50",
										)}
									>
										<p className="text-[10px] text-muted-foreground uppercase tracking-wide">
											{AGENT_TIER_CONFIG[tier].displayName}
										</p>
										<p className="font-semibold text-sm tabular-nums">
											{rate}%
										</p>
									</div>
								))}
							</div>
						)}
					</div>
				)}

				{recentPayments.length > 0 && (
					<div className="space-y-3">
						<p className="font-semibold text-sm">Recent bonuses breakdown</p>
						<div className="max-h-72 space-y-2 overflow-y-auto pr-0.5">
							{recentPayments.map((payment) => (
								<PaymentRow key={payment.id} payment={payment} />
							))}
						</div>
					</div>
				)}

				{hasBonus && recentPayments.length === 0 && (
					<div className="rounded-2xl border border-dashed border-border/60 bg-muted/15 p-4 text-center">
						<p className="text-sm text-foreground/80">
							No leadership bonus recorded yet.
						</p>
						<p className="mt-1 text-muted-foreground text-xs">
							When a downline case is verified, each bonus will show here with
							base × rate = amount.
						</p>
					</div>
				)}

				{uplineInfo && (
					<div className="rounded-2xl border border-border/50 bg-muted/20 p-4">
						<p className="mb-2 font-medium text-muted-foreground text-xs uppercase tracking-wide">
							Your Upline (Recruiter)
						</p>
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-2.5">
								<span className="flex size-9 items-center justify-center rounded-xl bg-primary/10 text-lg">
									{TIER_COLORS[uplineInfo.uplineTier as AgentTier]?.icon ??
										"👤"}
								</span>
								<span className="font-semibold text-sm">
									{uplineInfo.uplineName}
								</span>
							</div>
							{uplineInfo.uplineTier && (
								<span className="inline-flex rounded-full bg-primary/12 px-2.5 py-0.5 font-medium text-[11px] text-primary">
									{
										AGENT_TIER_CONFIG[uplineInfo.uplineTier as AgentTier]
											?.displayName
									}
								</span>
							)}
						</div>
					</div>
				)}

				{downline && downline.length > 0 && (
					<div className="rounded-2xl border border-border/50 p-4">
						<p className="mb-3 font-semibold text-sm">
							Your Recruited Agents{" "}
							<span className="font-normal text-muted-foreground">
								({downline.length})
							</span>
						</p>
						<div className="max-h-40 space-y-1.5 overflow-y-auto">
							{downline.slice(0, 5).map((agent, idx) => (
								<div
									key={agent.id}
									className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 transition-colors hover:bg-muted/40"
								>
									<div className="flex items-center gap-2.5">
										<span className="flex size-7 items-center justify-center rounded-full bg-primary/12 font-semibold text-[11px] text-primary">
											{idx + 1}
										</span>
										<span className="font-medium text-sm">{agent.name}</span>
									</div>
									<span className="inline-flex rounded-full bg-muted px-2.5 py-0.5 font-medium text-[11px] text-muted-foreground">
										{
											AGENT_TIER_CONFIG[
												(agent.agentTier || "advisor") as AgentTier
											]?.displayName
										}
									</span>
								</div>
							))}
							{downline.length > 5 && (
								<p className="pt-1 text-center text-muted-foreground text-xs">
									+{downline.length - 5} more agents
								</p>
							)}
						</div>
					</div>
				)}

				{!hasBonus && (
					<div className="rounded-2xl border border-dashed border-primary/25 bg-primary/5 p-4 text-center">
						<p className="text-sm text-foreground/80">
							Leadership bonus becomes available at{" "}
							<strong className="text-primary">Sales Leader</strong> tier and
							above.
						</p>
						<p className="mt-1 text-muted-foreground text-xs">
							Keep building your sales record to unlock this benefit!
						</p>
					</div>
				)}
			</CardContent>
		</Card>
	);
}
