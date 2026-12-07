"use client";

import { useState } from "react";
import { trpc } from "@/utils/trpc";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { AGENT_TIER_CONFIG, type AgentTier } from "@/lib/agent-tier-config";
import { RiLoader4Line, RiRefreshLine, RiCheckLine } from "@remixicon/react";
import { toast } from "sonner";

function fmtRm(n: number) {
	return `RM${n.toLocaleString("en-MY", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}

function tierLabel(tier: string) {
	return (
		AGENT_TIER_CONFIG[tier as AgentTier]?.displayName ??
		tier.replace(/_/g, " ")
	);
}

export function PromotionProposalsCard() {
	const [showAll, setShowAll] = useState(false);
	const utils = trpc.useUtils();
	const query = trpc.agentTiers.listPromotionProposals.useQuery({
		eligibleOnly: !showAll,
	});
	const approve = trpc.agentTiers.approvePromotionProposal.useMutation({
		onSuccess: () => {
			toast.success("Promotion approved");
			utils.agentTiers.listPromotionProposals.invalidate();
		},
		onError: (e) => toast.error(e.message),
	});

	const proposals = query.data?.proposals ?? [];

	return (
		<Card className="border-border/60">
			<CardHeader className="space-y-1">
				<div className="flex flex-wrap items-start justify-between gap-2">
					<div>
						<CardTitle className="text-base">
							Promotion autocount
						</CardTitle>
						<CardDescription>
							Monthly proposal list from Hierarchy Promotion criteria.
							Nothing promotes automatically — admin must approve.
						</CardDescription>
					</div>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => setShowAll((v) => !v)}
						>
							{showAll ? "Eligible only" : "Show all next steps"}
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={() => query.refetch()}
							disabled={query.isFetching}
						>
							{query.isFetching ? (
								<RiLoader4Line className="size-4 animate-spin" />
							) : (
								<RiRefreshLine className="size-4" />
							)}
						</Button>
					</div>
				</div>
			</CardHeader>
			<CardContent className="space-y-4">
				{query.isLoading ? (
					<div className="space-y-2">
						<Skeleton className="h-10 w-full" />
						<Skeleton className="h-10 w-full" />
					</div>
				) : proposals.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						{showAll
							? "No active agents below Supreme Leader."
							: "No agents currently meet the next-tier criteria."}
					</p>
				) : (
					<div className="overflow-x-auto rounded-md border">
						<table className="min-w-[880px] w-full text-sm">
							<thead className="border-b bg-muted/30 text-muted-foreground text-xs">
								<tr>
									<th className="px-3 py-2 text-left">Agent</th>
									<th className="px-3 py-2 text-left">Current → Next</th>
									<th className="px-3 py-2 text-left">Basis</th>
									<th className="px-3 py-2 text-right">Commission</th>
									<th className="px-3 py-2 text-right">Recruits</th>
									<th className="px-3 py-2 text-left">Status</th>
									<th className="px-3 py-2 text-right">Action</th>
								</tr>
							</thead>
							<tbody>
								{proposals.map((p) => (
									<tr key={p.agentId} className="border-b last:border-b-0">
										<td className="px-3 py-2">
											<div className="font-medium">{p.name ?? "—"}</div>
											<div className="text-muted-foreground text-xs">
												{p.agentCode ?? p.email ?? p.agentId.slice(0, 8)}
											</div>
										</td>
										<td className="px-3 py-2 text-xs">
											{tierLabel(p.currentTier)} →{" "}
											<span className="font-medium">
												{tierLabel(p.proposedTier)}
											</span>
										</td>
										<td className="px-3 py-2 uppercase text-xs">
											{p.basis === "group" ? "GBC" : "PBC"}
										</td>
										<td className="px-3 py-2 text-right tabular-nums text-xs">
											{fmtRm(p.commissionRm)}
											<div className="text-muted-foreground">
												need {fmtRm(p.commissionRequiredRm)}
											</div>
										</td>
										<td className="px-3 py-2 text-right tabular-nums text-xs">
											{p.directRecruits}
											<div className="text-muted-foreground">
												need {p.recruitsRequired}
											</div>
										</td>
										<td className="px-3 py-2">
											{p.eligible ? (
												<Badge className="bg-emerald-600/15 text-emerald-700 dark:text-emerald-300">
													Eligible
												</Badge>
											) : (
												<div className="text-muted-foreground text-xs">
													{p.missingRequirements[0] ?? "Not eligible"}
												</div>
											)}
										</td>
										<td className="px-3 py-2 text-right">
											{p.eligible ? (
												<Button
													type="button"
													size="sm"
													disabled={approve.isPending}
													onClick={() =>
														approve.mutate({
															agentId: p.agentId,
															proposedTier: p.proposedTier as AgentTier,
														})
													}
												>
													{approve.isPending ? (
														<RiLoader4Line className="size-4 animate-spin" />
													) : (
														<>
															<RiCheckLine className="mr-1 size-4" />
															Approve
														</>
													)}
												</Button>
											) : (
												<span className="text-muted-foreground text-xs">—</span>
											)}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}

				{query.data?.assumptions ? (
					<ul className="space-y-1 text-muted-foreground text-xs">
						{query.data.assumptions.map((a) => (
							<li key={a}>• {a}</li>
						))}
					</ul>
				) : null}
			</CardContent>
		</Card>
	);
}
