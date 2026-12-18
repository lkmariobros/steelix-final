export type TransactionSegment = "new-project" | "subsale" | "rental";
export type TransactionListView =
	| "units"
	| "approval"
	| "requests"
	| "rejection";

export type SegmentPageKey =
	| "sold-units"
	| "units"
	| "approval"
	| "requests"
	| "rejection";

export type AdminTransactionSegmentConfig = {
	segment: TransactionSegment;
	view: TransactionListView;
	pageKey: SegmentPageKey;
	title: string;
	description: string;
	marketType?: "primary" | "secondary";
	transactionType: "sale" | "rental" | "lease";
	showNewTransaction: boolean;
	breadcrumb: string[];
};

const configs: AdminTransactionSegmentConfig[] = [
	{
		segment: "new-project",
		view: "units",
		pageKey: "sold-units",
		title: "New Project",
		description: "Primary market project sales — all sold units.",
		marketType: "primary",
		transactionType: "sale",
		showNewTransaction: true,
		breadcrumb: ["Transactions", "New Project"],
	},
	{
		segment: "new-project",
		view: "rejection",
		pageKey: "rejection",
		title: "New Project — Rejection",
		description:
			"Cases whose commission finance rejected in Commission Approval. They are back to Verified until converted again.",
		marketType: "primary",
		transactionType: "sale",
		showNewTransaction: false,
		breadcrumb: ["Transactions", "New Project", "Rejection"],
	},
	{
		segment: "new-project",
		view: "approval",
		pageKey: "approval",
		title: "New Project — Approval",
		description: "Primary project cases pending admin approval.",
		marketType: "primary",
		transactionType: "sale",
		showNewTransaction: false,
		breadcrumb: ["Transactions", "New Project", "Approval"],
	},
	{
		segment: "new-project",
		view: "requests",
		pageKey: "requests",
		title: "New Project — Requests",
		description: "Agent edit requests for primary project cases.",
		marketType: "primary",
		transactionType: "sale",
		showNewTransaction: false,
		breadcrumb: ["Transactions", "New Project", "Requests"],
	},
	{
		segment: "subsale",
		view: "units",
		pageKey: "units",
		title: "Subsale",
		description: "Secondary market subsale transactions.",
		marketType: "secondary",
		transactionType: "sale",
		showNewTransaction: true,
		breadcrumb: ["Transactions", "Subsale"],
	},
	{
		segment: "subsale",
		view: "approval",
		pageKey: "approval",
		title: "Subsale — Approval",
		description: "Subsale cases pending admin approval.",
		marketType: "secondary",
		transactionType: "sale",
		showNewTransaction: false,
		breadcrumb: ["Transactions", "Subsale", "Approval"],
	},
	{
		segment: "subsale",
		view: "requests",
		pageKey: "requests",
		title: "Subsale — Requests",
		description: "Agent edit requests for subsale cases.",
		marketType: "secondary",
		transactionType: "sale",
		showNewTransaction: false,
		breadcrumb: ["Transactions", "Subsale", "Requests"],
	},
	{
		segment: "rental",
		view: "units",
		pageKey: "units",
		title: "Rental",
		description: "Rental market transactions.",
		transactionType: "rental",
		showNewTransaction: true,
		breadcrumb: ["Transactions", "Rental"],
	},
	{
		segment: "rental",
		view: "approval",
		pageKey: "approval",
		title: "Rental — Approval",
		description: "Rental cases pending admin approval.",
		transactionType: "rental",
		showNewTransaction: false,
		breadcrumb: ["Transactions", "Rental", "Approval"],
	},
	{
		segment: "rental",
		view: "requests",
		pageKey: "requests",
		title: "Rental — Requests",
		description: "Agent edit requests for rental cases.",
		transactionType: "rental",
		showNewTransaction: false,
		breadcrumb: ["Transactions", "Rental", "Requests"],
	},
];

export function resolveSegmentConfig(
	segment: string,
	view: string,
): AdminTransactionSegmentConfig | null {
	return (
		configs.find((c) => c.segment === segment && c.pageKey === view) ?? null
	);
}

export function transactionSegmentFromCase(tx: {
	marketType?: string | null;
	transactionType?: string | null;
}): TransactionSegment {
	if (tx.marketType === "primary") return "new-project";
	if (tx.transactionType === "sale") return "subsale";
	return "rental";
}

export function segmentUnitsUrl(segment: TransactionSegment): string {
	if (segment === "new-project") {
		return "/admin/transactions/new-project/sold-units";
	}
	if (segment === "subsale") return "/admin/transactions/subsale/units";
	return "/admin/transactions/rental/units";
}

export function caseDetailUrl(
	id: string,
	segment?: TransactionSegment | string | null,
): string {
	const base = `/admin/transactions/case/${id}`;
	if (
		segment === "new-project" ||
		segment === "subsale" ||
		segment === "rental"
	) {
		return `${base}?segment=${segment}`;
	}
	return base;
}

export function getSegmentPageUrl(config: AdminTransactionSegmentConfig): string {
	if (config.view === "requests") {
		return `/admin/approvals/requests?segment=${config.segment}`;
	}
	return `/admin/transactions/${config.segment}/${config.pageKey}`;
}

export const AGENT_APPROVAL_REQUESTS_URL =
	"/admin/approvals/requests?segment=new-project";

/** @deprecated Use AGENT_APPROVAL_REQUESTS_URL — kept for imports during transition */
export const TRANSACTION_APPROVAL_REQUESTS_URL = AGENT_APPROVAL_REQUESTS_URL;

export const TRANSACTION_APPROVAL_QUEUE_URL =
	"/admin/approvals?segment=new-project";

export const TRANSACTIONS_SIDEBAR_ITEMS = [
	{
		title: "New Project",
		url: "/admin/transactions/new-project/sold-units",
	},
	{
		title: "Subsale",
		url: "/admin/transactions/subsale/units",
	},
	{
		title: "Rental",
		url: "/admin/transactions/rental/units",
	},
	{
		title: "Approvals",
		url: TRANSACTION_APPROVAL_QUEUE_URL,
	},
	{
		title: "Requests",
		url: AGENT_APPROVAL_REQUESTS_URL,
	},
] as const;

/** @deprecated Use TRANSACTIONS_SIDEBAR_ITEMS */
export const TRANSACTIONS_SIDEBAR_SECTIONS = TRANSACTIONS_SIDEBAR_ITEMS;

export const FINANCE_SIDEBAR_ITEMS = [
	{
		title: "Commissions Approval",
		url: "/admin/commissions/approval",
	},
	{
		title: "Incentive",
		url: "/admin/incentives",
	},
	{
		title: "Commissions Payout",
		url: "/admin/commissions/payout",
	},
] as const;
