"use client";

import { useEffect, useState } from "react";
import { trpc } from "@/utils/trpc";
import { useUserRole } from "@/contexts/user-role-context";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { RiCheckLine, RiLoader4Line } from "@remixicon/react";
import { toast } from "sonner";

// Leadership ladder: four admin-entered % fields (career path: no Director).
// No defaults. Payouts are blocked until all four are filled (server throws).
const RANKS = [
	{ tier: "sales_leader", label: "Sales Leader" },
	{ tier: "team_leader", label: "Team Leader" },
	{ tier: "group_leader", label: "Group Leader" },
	{ tier: "supreme_leader", label: "Supreme Leader" },
] as const;

type RankTier = (typeof RANKS)[number]["tier"];

export function LeadershipLadderRatesCard() {
	const { isSuperAdmin } = useUserRole();
	const { data, isLoading, refetch } = trpc.admin.getLeadershipLadderRates.useQuery();
	const [values, setValues] = useState<Record<RankTier, string>>({
		sales_leader: "",
		team_leader: "",
		group_leader: "",
		supreme_leader: "",
	});
	const [reason, setReason] = useState("");

	useEffect(() => {
		if (!data) return;
		const next = { sales_leader: "", team_leader: "", group_leader: "", supreme_leader: "" } as Record<RankTier, string>;
		for (const row of data) {
			next[row.tier as RankTier] = row.rate == null ? "" : String(row.rate);
		}
		setValues(next);
	}, [data]);

	const saveMutation = trpc.admin.updateLeadershipLadderRates.useMutation({
		onSuccess: () => {
			toast.success("Leadership ladder rates saved");
			setReason("");
			refetch();
		},
		onError: (error) => {
			toast.error(`Failed to save: ${error.message}`);
		},
	});

	const handleSave = () => {
		const rates: Partial<Record<RankTier, number>> = {};
		for (const { tier, label } of RANKS) {
			const raw = values[tier].trim();
			const n = Number(raw);
			if (raw === "" || !Number.isFinite(n) || n < 0 || n > 100) {
				toast.error(`Enter a % between 0 and 100 for ${label}. All four are required.`);
				return;
			}
			rates[tier] = n;
		}
		if (!reason.trim()) {
			toast.error("Please provide a reason for this change");
			return;
		}
		saveMutation.mutate({
			rates: rates as Record<RankTier, number>,
			changeReason: reason.trim(),
		});
	};

	return (
		<Card>
			<CardHeader>
				<CardTitle>Leadership bonus ladder (%)</CardTitle>
				<CardDescription>
					Cumulative ceiling per rank. Each rank is paid once per case. Set by the Super
					Admin only.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				{!isSuperAdmin && (
					<Alert>
						<AlertDescription>
							Only the Super Admin can change these rates. You can view them here.
						</AlertDescription>
					</Alert>
				)}

				{isLoading ? (
					<Skeleton className="h-24 w-full" />
				) : (
					<div className="grid grid-cols-2 gap-4 md:grid-cols-4">
						{RANKS.map(({ tier, label }) => (
							<div key={tier} className="space-y-2">
								<Label htmlFor={`ladder-${tier}`}>{label} (%)</Label>
								<Input
									id={`ladder-${tier}`}
									type="number"
									min={0}
									max={100}
									step="0.01"
									placeholder="Not set"
									disabled={!isSuperAdmin}
									value={values[tier]}
									onChange={(e) => setValues({ ...values, [tier]: e.target.value })}
								/>
							</div>
						))}
					</div>
				)}

				{isSuperAdmin && (
					<>
						<div className="space-y-2">
							<Label>Reason for change *</Label>
							<Textarea
								placeholder="Explain why you're changing the ladder rates..."
								value={reason}
								onChange={(e) => setReason(e.target.value)}
							/>
						</div>
						<Button onClick={handleSave} disabled={saveMutation.isPending}>
							{saveMutation.isPending ? (
								<>
									<RiLoader4Line className="mr-2 h-4 w-4 animate-spin" /> Saving...
								</>
							) : (
								<>
									<RiCheckLine className="mr-2 h-4 w-4" /> Save ladder rates
								</>
							)}
						</Button>
					</>
				)}
			</CardContent>
		</Card>
	);
}
