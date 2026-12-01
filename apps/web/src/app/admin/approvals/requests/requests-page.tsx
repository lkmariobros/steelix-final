"use client";

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/dialog";
import { HeaderActions } from "@/components/header-actions";
import { Separator } from "@/components/separator";
import { SidebarTrigger } from "@/components/sidebar";
import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { ApprovalRequestQueueTransaction } from "@/features/approvals/approval-request-queue-item";
import {
	formatStatusLabel,
	getStatusBadgeClass,
} from "@/features/transactions/transaction-detail-utils";
import {
	caseDetailUrl,
	transactionSegmentFromCase,
} from "@/features/admin-transactions/segment-config";
import { formatRequestItemLabel } from "@/features/transactions/request-items";
import { formatAgentPickerLabel } from "@/lib/agent-display";
import { DateTimeSecondsCell } from "@/components/date-time-seconds-cell";
import { formatDateDMY } from "@/lib/date-format";
import { trpc } from "@/utils/trpc";
import {
	RiCheckLine,
	RiCloseLine,
	RiDashboardLine,
	RiFileList3Line,
	RiLoader4Line,
	RiRefreshLine,
	RiSearchLine,
} from "@remixicon/react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { toast } from "sonner";

type RequestSegment = "new-project" | "subsale" | "rental";

const SEGMENT_TABS: {
	value: RequestSegment;
	label: string;
	marketType?: "primary" | "secondary";
	transactionType: "sale" | "rental";
}[] = [
	{
		value: "new-project",
		label: "New Project",
		marketType: "primary",
		transactionType: "sale",
	},
	{
		value: "subsale",
		label: "Subsale",
		marketType: "secondary",
		transactionType: "sale",
	},
	{
		value: "rental",
		label: "Rental",
		transactionType: "rental",
	},
];

interface RequestDialogState {
	isOpen: boolean;
	transaction: ApprovalRequestQueueTransaction | null;
	action: "approve" | "reject" | null;
	reviewNotes: string;
	isSubmitting: boolean;
}

function formatRm(amount: string | number | null | undefined) {
	if (amount === null || amount === undefined || amount === "") return "—";
	const num = typeof amount === "string" ? Number.parseFloat(amount) : amount;
	if (Number.isNaN(num)) return "—";
	return new Intl.NumberFormat("en-MY", {
		style: "currency",
		currency: "MYR",
		minimumFractionDigits: 2,
	}).format(num);
}

function formatDate(date: Date | string | null | undefined) {
	return formatDateDMY(date);
}

function formatCashLoan(method?: string | null) {
	if (!method) return "—";
	return method === "cash" ? "Cash" : method === "loan" ? "Loan" : method;
}

function AgentCell({
	name,
	nickName,
	code,
}: {
	name?: string | null;
	nickName?: string | null;
	code?: string | null;
}) {
	if (!name && !code && !nickName) {
		return <span className="text-muted-foreground">—</span>;
	}
	const label = formatAgentPickerLabel({ name, nickName, agentCode: code });
	return (
		<div className="min-w-0 max-w-full">
			<p className="truncate font-medium text-sm leading-snug">{label}</p>
			{code ? (
				<p className="truncate font-mono text-muted-foreground text-[11px]">
					{code}
				</p>
			) : null}
		</div>
	);
}

function AgentsCell({ row }: { row: ApprovalRequestQueueTransaction }) {
	return (
		<div className="min-w-0 max-w-full space-y-1">
			<AgentCell
				name={row.agentName}
				nickName={row.agentNickName}
				code={row.agentCode}
			/>
			{row.isCoBroking ? (
				<AgentCell
					name={row.coAgentName}
					nickName={row.coAgentNickName}
					code={row.coAgentCode}
				/>
			) : null}
		</div>
	);
}

function RequestActions({
	row,
	onApprove,
	onReject,
}: {
	row: ApprovalRequestQueueTransaction;
	onApprove: (tx: ApprovalRequestQueueTransaction) => void;
	onReject: (tx: ApprovalRequestQueueTransaction) => void;
}) {
	return (
		<div className="inline-flex flex-nowrap items-center justify-center gap-1">
			<Button
				size="sm"
				variant="secondary"
				asChild
				className="h-8 shrink-0 rounded-lg px-2 text-xs"
			>
				<Link
					href={caseDetailUrl(row.id, transactionSegmentFromCase(row))}
				>
					<RiFileList3Line className="mr-0.5 size-3.5" />
					View
				</Link>
			</Button>
			<Button
				size="sm"
				variant="outline"
				className="h-8 shrink-0 rounded-lg px-2 text-emerald-700 text-xs hover:bg-emerald-50 hover:text-emerald-800 dark:text-emerald-400 dark:hover:bg-emerald-950/30"
				onClick={() => onApprove(row)}
			>
				<RiCheckLine className="mr-0.5 size-3.5" />
				Approve
			</Button>
			<Button
				size="sm"
				variant="outline"
				className="h-8 shrink-0 rounded-lg px-2 text-rose-700 text-xs hover:bg-rose-50 hover:text-rose-800 dark:text-rose-400 dark:hover:bg-rose-950/30"
				onClick={() => onReject(row)}
			>
				<RiCloseLine className="mr-0.5 size-3.5" />
				Reject
			</Button>
		</div>
	);
}

const thClass =
	"truncate border-b border-border/60 bg-muted px-2 py-2.5 text-left font-semibold text-foreground/80 text-[11px] tracking-wide";
const tdClass =
	"max-w-0 truncate border-b border-border/50 px-2 py-3 align-middle text-sm";

function RequestTable({
	segment,
	rows,
	onApprove,
	onReject,
}: {
	segment: RequestSegment;
	rows: ApprovalRequestQueueTransaction[];
	onApprove: (tx: ApprovalRequestQueueTransaction) => void;
	onReject: (tx: ApprovalRequestQueueTransaction) => void;
}) {
	return (
		<div className="w-full overflow-x-auto rounded-xl border border-border/70">
			<table className="w-full min-w-[1100px] table-fixed border-collapse text-sm">
				{segment === "new-project" ? (
					<colgroup>
						{/* Case No / Booking / Project / Unit — compact */}
						<col style={{ width: "72px" }} />
						<col style={{ width: "88px" }} />
						<col style={{ width: "96px" }} />
						<col style={{ width: "80px" }} />
						{/* Prices & cash */}
						<col style={{ width: "108px" }} />
						<col style={{ width: "108px" }} />
						<col style={{ width: "64px" }} />
						<col style={{ width: "100px" }} />
						{/* Request / Status / Agent */}
						<col style={{ width: "100px" }} />
						<col style={{ width: "78px" }} />
						<col style={{ width: "110px" }} />
						{/* Actions — room for View + Approve + Reject */}
						<col style={{ width: "268px" }} />
					</colgroup>
				) : (
					<colgroup>
						<col style={{ width: "80px" }} />
						<col style={{ width: "96px" }} />
						<col />
						<col style={{ width: "108px" }} />
						<col style={{ width: "120px" }} />
						<col style={{ width: "78px" }} />
						<col style={{ width: "120px" }} />
						<col style={{ width: "268px" }} />
					</colgroup>
				)}
				<thead>
					{segment === "new-project" ? (
						<tr>
							<th className={thClass}>Case No</th>
							<th className={thClass}>Booking Date</th>
							<th className={thClass}>Project</th>
							<th className={thClass}>Unit No</th>
							<th className={thClass}>SPA Price</th>
							<th className={thClass}>Nett Price</th>
							<th className={thClass}>Cash/Loan</th>
							<th className={thClass}>Commission</th>
							<th className={thClass}>Request Item</th>
							<th className={thClass}>Status</th>
							<th className={thClass}>Agent</th>
							<th className={`${thClass} whitespace-nowrap text-center`}>
								Actions
							</th>
						</tr>
					) : (
						<tr>
							<th className={thClass}>Case No</th>
							<th className={thClass}>Request Date</th>
							<th className={thClass}>Address</th>
							<th className={thClass}>Commission</th>
							<th className={thClass}>Request Item</th>
							<th className={thClass}>Status</th>
							<th className={thClass}>Agent</th>
							<th className={`${thClass} whitespace-nowrap text-center`}>
								Actions
							</th>
						</tr>
					)}
				</thead>
				<tbody>
					{rows.map((row) => {
						const prop = row.propertyData;
						const spa = prop?.spaPrice ?? prop?.price;
						const nett = prop?.nettPrice ?? prop?.price;
						const requestDate = row.requestSubmittedAt ?? row.transactionDate;

						if (segment === "new-project") {
							return (
								<tr
									key={row.id}
									className="transition-colors hover:bg-muted/35"
								>
									<td
										className={`${tdClass} font-mono text-xs`}
										title={row.caseNo ?? undefined}
									>
										{row.caseNo ?? "—"}
									</td>
									<td className={`${tdClass} text-muted-foreground`}>
										{formatDate(row.bookingDate ?? row.transactionDate)}
									</td>
									<td
										className={tdClass}
										title={row.projectName?.trim() || undefined}
									>
										{row.projectName?.trim() || "—"}
									</td>
									<td
										className={tdClass}
										title={row.unitNo?.trim() || undefined}
									>
										{row.unitNo?.trim() || "—"}
									</td>
									<td className={`${tdClass} tabular-nums`}>{formatRm(spa)}</td>
									<td className={`${tdClass} tabular-nums`}>
										{formatRm(nett)}
									</td>
									<td className={tdClass}>
										{formatCashLoan(prop?.purchasingMethod)}
									</td>
									<td className={`${tdClass} tabular-nums`}>
										{formatRm(row.commissionAmount)}
									</td>
									<td
										className={tdClass}
										title={formatRequestItemLabel(row.requestItem)}
									>
										{formatRequestItemLabel(row.requestItem)}
									</td>
									<td className={`${tdClass} overflow-visible`}>
										<span
											className={`inline-flex max-w-full truncate rounded-full px-2 py-0.5 text-[11px] ${getStatusBadgeClass(row.status)}`}
										>
											{formatStatusLabel(row.status)}
										</span>
									</td>
									<td className={`${tdClass} overflow-visible`}>
										<AgentsCell row={row} />
									</td>
									<td className="whitespace-nowrap border-b border-border/50 px-2 py-3 align-middle">
										<RequestActions
											row={row}
											onApprove={onApprove}
											onReject={onReject}
										/>
									</td>
								</tr>
							);
						}

						return (
							<tr
								key={row.id}
								className="transition-colors hover:bg-muted/35"
							>
								<td
									className={`${tdClass} font-mono text-xs`}
									title={row.caseNo ?? undefined}
								>
									{row.caseNo ?? "—"}
								</td>
								<td className={`${tdClass} text-muted-foreground`}>
									<DateTimeSecondsCell value={requestDate} />
								</td>
								<td
									className={tdClass}
									title={prop?.address?.trim() || undefined}
								>
									{prop?.address?.trim() || "—"}
								</td>
								<td className={`${tdClass} tabular-nums`}>
									{formatRm(row.commissionAmount)}
								</td>
								<td
									className={tdClass}
									title={formatRequestItemLabel(row.requestItem)}
								>
									{formatRequestItemLabel(row.requestItem)}
								</td>
								<td className={`${tdClass} overflow-visible`}>
									<span
										className={`inline-flex max-w-full truncate rounded-full px-2 py-0.5 text-[11px] ${getStatusBadgeClass(row.status)}`}
									>
										{formatStatusLabel(row.status)}
									</span>
								</td>
								<td className={`${tdClass} overflow-visible`}>
									<AgentsCell row={row} />
								</td>
								<td className="whitespace-nowrap border-b border-border/50 px-2 py-3 align-middle">
									<RequestActions
										row={row}
										onApprove={onApprove}
										onReject={onReject}
									/>
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}

export default function AdminApprovalRequestsPage() {
	const router = useRouter();
	const searchParams = useSearchParams();
	const queryClient = useQueryClient();
	const [page, setPage] = useState(0);
	const [search, setSearch] = useState("");
	const debouncedSearch = useDebouncedValue(search, 300);
	const pageSize = 20;

	const segmentParam = searchParams.get("segment") as RequestSegment | null;
	const segment: RequestSegment =
		segmentParam && SEGMENT_TABS.some((t) => t.value === segmentParam)
			? segmentParam
			: "new-project";

	const segmentConfig = SEGMENT_TABS.find((t) => t.value === segment)!;

	const [dialogState, setDialogState] = useState<RequestDialogState>({
		isOpen: false,
		transaction: null,
		action: null,
		reviewNotes: "",
		isSubmitting: false,
	});

	useEffect(() => {
		if (!segmentParam || !SEGMENT_TABS.some((t) => t.value === segmentParam)) {
			router.replace("/admin/approvals/requests?segment=new-project");
		}
	}, [segmentParam, router]);

	useEffect(() => {
		setPage(0);
	}, [segment]);

	const queryInput = useMemo(
		() => ({
			limit: pageSize,
			offset: page * pageSize,
			search: debouncedSearch.trim() || undefined,
			editRequestsOnly: true,
			marketType: segmentConfig.marketType,
			transactionType: segmentConfig.transactionType,
		}),
		[page, debouncedSearch, segmentConfig],
	);

	const { data, isLoading, refetch } = trpc.transactions.adminList.useQuery(
		queryInput,
		{ staleTime: 60_000 },
	);

	const processRequestMutation = trpc.admin.processEditRequest.useMutation({
		onSuccess: (_data, variables) => {
			const actionText =
				variables.action === "approve" ? "approved" : "rejected";
			toast.success(`Edit request ${actionText}`);
			queryClient.invalidateQueries({
				queryKey: [["transactions", "adminList"]],
			});
			closeDialog();
		},
		onError: (error, variables) => {
			toast.error(
				`Failed to ${variables.action} request: ${error.message}`,
			);
			setDialogState((prev) => ({ ...prev, isSubmitting: false }));
		},
	});

	const handleSegmentChange = (value: string) => {
		router.replace(`/admin/approvals/requests?segment=${value}`);
	};

	const handleRequestAction = (
		transaction: ApprovalRequestQueueTransaction,
		action: "approve" | "reject",
	) => {
		setDialogState({
			isOpen: true,
			transaction,
			action,
			reviewNotes: "",
			isSubmitting: false,
		});
	};

	const submitRequestDecision = () => {
		if (!dialogState.transaction || !dialogState.action) return;
		const notes = dialogState.reviewNotes.trim();
		if (!notes) {
			toast.error("Review notes are required");
			return;
		}
		setDialogState((prev) => ({ ...prev, isSubmitting: true }));
		processRequestMutation.mutate({
			transactionId: dialogState.transaction.id,
			action: dialogState.action,
			reviewNotes: notes,
		});
	};

	const closeDialog = () => {
		setDialogState({
			isOpen: false,
			transaction: null,
			action: null,
			reviewNotes: "",
			isSubmitting: false,
		});
	};

	const pendingCount = data?.total ?? 0;
	const rows = (data?.transactions ?? []) as ApprovalRequestQueueTransaction[];

	return (
		<>
			<header className="sticky top-0 z-30 -mx-4 flex h-16 shrink-0 items-center gap-2 border-border/60 border-b bg-background/95 px-4 backdrop-blur-md supports-backdrop-filter:bg-background/80 md:-mx-6 md:px-6 lg:-mx-8 lg:px-8">
				<div className="flex flex-1 items-center gap-2 px-1 sm:px-0">
					<SidebarTrigger className="-ms-1 rounded-xl" />
					<Separator
						orientation="vertical"
						className="mr-2 data-[orientation=vertical]:h-4"
					/>
					<Breadcrumb>
						<BreadcrumbList>
							<BreadcrumbItem className="hidden md:block">
								<BreadcrumbLink href="/admin">
									<RiDashboardLine size={22} aria-hidden="true" />
									<span className="sr-only">Admin</span>
								</BreadcrumbLink>
							</BreadcrumbItem>
							<BreadcrumbSeparator className="hidden md:block" />
							<BreadcrumbItem>
								<BreadcrumbPage className="flex items-center gap-2 font-medium">
									<span className="flex size-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
										<RiFileList3Line size={16} aria-hidden="true" />
									</span>
									Requests
								</BreadcrumbPage>
							</BreadcrumbItem>
						</BreadcrumbList>
					</Breadcrumb>
				</div>
				<div className="ml-auto flex gap-2">
					<HeaderActions />
				</div>
			</header>

			<div className="flex flex-1 flex-col gap-5 py-5 lg:gap-6 lg:py-7">
				<div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
					<div className="min-w-0 space-y-1">
						<h1 className="font-bold text-2xl tracking-tight">Requests</h1>
						<p className="text-muted-foreground text-sm">
							Agent change requests awaiting your review — only pending
							requests are shown.
						</p>
					</div>
					<div className="flex flex-wrap items-center gap-2.5">
						<div className="relative w-full sm:w-64">
							<RiSearchLine className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 size-4 text-muted-foreground" />
							<Input
								className="h-10 rounded-xl border-border/70 bg-muted/30 pl-9 shadow-none focus-visible:bg-background"
								placeholder="Search case, unit, agent…"
								value={search}
								onChange={(e) => {
									setSearch(e.target.value);
									setPage(0);
								}}
							/>
						</div>
						<Button
							variant="outline"
							size="sm"
							className="h-10 gap-1.5 rounded-xl"
							onClick={() => void refetch()}
						>
							<RiRefreshLine className="size-4" aria-hidden />
							<span>Refresh</span>
						</Button>
					</div>
				</div>

				{isLoading ? (
					<Card className="max-w-sm gap-0 border-border/70 py-0 shadow-card">
						<CardHeader className="px-5 pt-4 pb-2">
							<Skeleton className="h-3.5 w-28" />
						</CardHeader>
						<CardContent className="px-5 pb-4">
							<Skeleton className="h-8 w-16" />
						</CardContent>
					</Card>
				) : (
					<Card className="max-w-sm gap-0 border-border/70 py-0 shadow-card">
						<CardHeader className="flex flex-row items-center justify-between space-y-0 px-5 pt-4 pb-2">
							<CardTitle className="font-medium text-sm">
								Pending Requests
							</CardTitle>
							<RiFileList3Line className="h-4 w-4 text-muted-foreground" />
						</CardHeader>
						<CardContent className="px-5 pb-4">
							<div className="font-bold text-2xl tabular-nums">
								{pendingCount}
							</div>
							<p className="text-muted-foreground text-xs">
								Awaiting your review ({segmentConfig.label})
							</p>
						</CardContent>
					</Card>
				)}

				<Tabs value={segment} onValueChange={handleSegmentChange}>
					<TabsList className="h-11 rounded-full bg-muted/80 p-1 shadow-none">
						{SEGMENT_TABS.map((tab) => (
							<TabsTrigger
								key={tab.value}
								value={tab.value}
								className="rounded-full px-4 text-sm data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm"
							>
								{tab.label}
							</TabsTrigger>
						))}
					</TabsList>
				</Tabs>

				<Card className="gap-0 overflow-hidden border-border/70 py-0 shadow-card">
					<CardHeader className="border-border/60 border-b px-5 py-4">
						<CardTitle className="font-semibold text-base">
							{segmentConfig.label} Requests
						</CardTitle>
						<CardDescription>
							{segment === "new-project"
								? "Booking date, project, unit, pricing, commission, and request item"
								: "Request date, address, commission, and request item"}
						</CardDescription>
					</CardHeader>
					<CardContent className="p-5">
						{isLoading ? (
							<Skeleton className="h-48 w-full rounded-xl" />
						) : rows.length > 0 ? (
							<div className="space-y-4">
								<RequestTable
									segment={segment}
									rows={rows}
									onApprove={(tx) => handleRequestAction(tx, "approve")}
									onReject={(tx) => handleRequestAction(tx, "reject")}
								/>

								{(pendingCount > pageSize || page > 0) && (
									<div className="flex items-center justify-between border-t pt-4">
										<p className="text-muted-foreground text-sm">
											Showing {page * pageSize + 1} to{" "}
											{Math.min((page + 1) * pageSize, pendingCount)} of{" "}
											{pendingCount}
										</p>
										<div className="flex gap-2">
											<Button
												variant="outline"
												size="sm"
												disabled={page === 0}
												onClick={() => setPage((p) => Math.max(0, p - 1))}
											>
												Previous
											</Button>
											<Button
												variant="outline"
												size="sm"
												disabled={!data?.hasMore}
												onClick={() => setPage((p) => p + 1)}
											>
												Next
											</Button>
										</div>
									</div>
								)}
							</div>
						) : (
							<div className="py-8 text-center">
								<RiFileList3Line
									size={48}
									className="mx-auto mb-4 text-muted-foreground"
								/>
								<h3 className="mb-2 font-semibold text-lg">
									No Pending Requests
								</h3>
								<p className="mb-4 text-muted-foreground">
									No {segmentConfig.label.toLowerCase()} change requests are
									waiting for approval.
								</p>
								<Button variant="outline" asChild>
									<Link href="/admin/approvals?segment=new-project">
										View transaction approvals
									</Link>
								</Button>
							</div>
						)}
					</CardContent>
				</Card>
			</div>

			<Dialog
				open={dialogState.isOpen}
				onOpenChange={(open) => {
					if (!open) closeDialog();
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{dialogState.action === "approve" ? "Approve" : "Reject"} Request
						</DialogTitle>
						<DialogDescription asChild>
							<div className="space-y-1 text-sm">
								{dialogState.transaction ? (
									<>
										<p>
											{dialogState.action === "approve" ? "Approve" : "Reject"}{" "}
											<strong>
												{formatRequestItemLabel(
													dialogState.transaction.requestItem,
												)}
											</strong>{" "}
											for case{" "}
											<strong>
												{dialogState.transaction.caseNo ?? "—"}
											</strong>
											.
										</p>
										<p>
											Commission:{" "}
											<strong>
												{formatRm(dialogState.transaction.commissionAmount)}
											</strong>
										</p>
										{dialogState.action === "approve" ? (
											<p className="text-muted-foreground">
												The case will reopen for the agent to edit.
											</p>
										) : null}
									</>
								) : null}
							</div>
						</DialogDescription>
					</DialogHeader>

					<div className="space-y-4">
						<div>
							<label
								htmlFor="request-review-notes"
								className="font-medium text-sm"
							>
								Review notes <span className="text-red-500">*</span>
							</label>
							<Textarea
								id="request-review-notes"
								placeholder={
									dialogState.action === "approve"
										? "Required: e.g. approved — please update unit details…"
										: "Required: reason for rejection (agent will see this)…"
								}
								value={dialogState.reviewNotes}
								onChange={(e) =>
									setDialogState((prev) => ({
										...prev,
										reviewNotes: e.target.value,
									}))
								}
								className="mt-1"
								rows={4}
							/>
						</div>
					</div>

					<DialogFooter>
						<Button
							variant="outline"
							onClick={closeDialog}
							disabled={dialogState.isSubmitting}
						>
							Cancel
						</Button>
						<Button
							onClick={submitRequestDecision}
							disabled={
								dialogState.isSubmitting || !dialogState.reviewNotes.trim()
							}
							className={
								dialogState.action === "approve"
									? "bg-green-600 hover:bg-green-700"
									: "bg-red-600 hover:bg-red-700"
							}
						>
							{dialogState.isSubmitting ? (
								<>
									<RiLoader4Line className="mr-2 h-4 w-4 animate-spin" />
									Processing...
								</>
							) : dialogState.action === "approve" ? (
								"Approve"
							) : (
								"Reject"
							)}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
