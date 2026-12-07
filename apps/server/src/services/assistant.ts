import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { calendarEvents } from "../models/calendar";
import {
	normalisePipelineStage,
	pipelineStageSchema,
	prospects,
	type PipelineStage,
} from "../models/crm";
import type { LeadTask } from "../models/lead-tasks";
import { transactionDocuments, transactions } from "../models/transactions";
import { db } from "../utils/db";
import {
	formatMalaysiaShortDate,
	formatMalaysiaTime,
	malaysiaDayDiff,
	malaysiaDayKey,
	startOfMalaysiaDay,
} from "../utils/malaysia-time";
import {
	formatTransactionStatusLabel,
	normalizeTransactionStatus,
	type CanonicalTransactionStatus,
} from "../utils/transaction-status";
import {
	agentVisibleTransactionsSql,
	resolveViewerCommission,
} from "../utils/transaction-visibility";
import type { AnsweredIntent, IntentResult } from "./assistant-intent";
import { summarizeAgentPayoutDashboard } from "./commission-payouts";
import { buildAgentPersonalLeadsCondition } from "./leads";
import { getOpenTasksForAgentBefore } from "./lead-tasks";

/** "Next 3 days" = today plus the following two Malaysia calendar days. */
export const UPCOMING_DAYS = 3;
const MAX_EVENTS = 50;
const MAX_LEADS = 60;
const MAX_CASES = 60;
const MAX_FILES = 50;
const MAX_ITEMS_PER_GROUP = 8;

/** Pipeline column order (active stages only). */
const PIPELINE_STAGE_ORDER: PipelineStage[] = [
	"new_lead",
	"first_follow_up",
	"second_follow_up",
	"third_follow_up",
	"fourth_follow_up",
	"potential_lead",
	"appointment_made",
	"need_consider",
	"reject_project",
	"booking_made",
	"spam_fake_lead",
];

const PIPELINE_STAGE_LABELS: Record<PipelineStage, string> = {
	new_lead: "New Lead",
	first_follow_up: "1 First Follow Up",
	second_follow_up: "2 Second Follow Up",
	third_follow_up: "3 Third Follow Up",
	fourth_follow_up: "Last Follow Up (Can Recycle)",
	potential_lead: "Potential Lead",
	appointment_made: "Appointment Made",
	need_consider: "Need Consider",
	reject_project: "Reject Project",
	booking_made: "Booking Made",
	spam_fake_lead: "Spam/Fake Lead",
};

const CASE_STATUS_ORDER: CanonicalTransactionStatus[] = [
	"draft",
	"pending",
	"verified",
	"converted",
	"cancelled",
	"revoke",
	"void",
];

/** Cases that have not converted yet (still in the active case path). */
const PENDING_CASE_STATUSES: CanonicalTransactionStatus[] = [
	"draft",
	"pending",
	"verified",
];

/** Completed / converted cases (canonical + legacy completed). */
const COMPLETED_CASE_STATUSES: CanonicalTransactionStatus[] = ["converted"];

/** Dashboard-style “pending commission” statuses (owner share still open). */
const PENDING_COMMISSION_STATUSES = new Set([
	"approved",
	"under_review",
	"verified",
	"pending",
	"submitted",
]);

/** Lead untouched this many Malaysia days → needs attention. */
export const STALE_LEAD_DAYS = 7;
/** Pending case untouched this many Malaysia days → needs attention. */
export const STALE_CASE_DAYS = 7;

/** Closed / out-of-pipeline stages (not flagged as stale). */
const CLOSED_LEAD_STAGES = new Set<PipelineStage>([
	"booking_made",
	"spam_fake_lead",
	"reject_project",
]);

export const SUPPORTED_HINT =
	"I can help with Attention (why + what next, Approve to mark overdue tasks done, set a follow-up, or log a note on stale leads), Today, Next 3 days, Overdue, Urgent, leads by stage, cases, completed cases, commission, missing documents, and case files.";

export interface AttentionDigest {
	total: number;
	overdueTasks: number;
	staleLeads: number;
	staleCases: number;
	missingDocs: number;
	generatedAt: string;
}

/** Fixed template for Phase 7.1 stale-lead notes (no freeform from client). */
export const ASSISTANT_STALE_LEAD_NOTE =
	"Logged from Assistant: Touchpoint for a stale lead (7+ days without CRM update). Open the lead to add details.";

/** Fixed template notes for Phase 7 follow-up tasks created from Attention. */
export const ASSISTANT_STALE_LEAD_FOLLOW_UP_NOTE =
	"Created from Assistant: follow-up for a stale lead (7+ days without CRM update).";

const HOUR_MS = 60 * 60 * 1000;

/** Tomorrow 10:00 Malaysia — fixed due time for Assistant-created follow-ups. */
export function assistantFollowUpDueAt(now = new Date()): Date {
	return new Date(startOfMalaysiaDay(now, 1).getTime() + 10 * HOUR_MS);
}

export function assistantFollowUpTitle(leadName: string): string {
	return `Follow up — ${leadName}`;
}

/** Phase 7+: action the agent can Approve (server re-checks permissions). */
export type AssistantProposedAction =
	| {
			type: "complete_lead_task";
			label: string;
			confirmSummary: string;
			payload: { taskId: string };
	  }
	| {
			type: "add_lead_note";
			label: string;
			confirmSummary: string;
			payload: { prospectId: string };
	  }
	| {
			type: "create_lead_task";
			label: string;
			confirmSummary: string;
			payload: { prospectId: string };
	  };

export interface AssistantItem {
	kind: "task" | "event" | "lead" | "case" | "stat" | "file";
	id: string;
	title: string;
	subtitle: string | null;
	priority: LeadTask["priority"] | null;
	at: string;
	timeLabel: string;
	href: string;
	/** Phase 6: why this item is flagged (Attention only). */
	why?: string | null;
	/** Phase 6: suggested next action (Attention only; human still acts). */
	nextStep?: string | null;
	/** Phase 7: optional guarded actions (Approve required). */
	proposedActions?: AssistantProposedAction[] | null;
}

const DOC_CATEGORY_LABELS: Record<string, string> = {
	contract: "Contract",
	identification: "Identification",
	financial: "Financial",
	miscellaneous: "Miscellaneous",
	ic_passport: "IC / Passport",
	sales_form: "Sales form",
	bank_letter: "Bank letter",
	payment_proof: "Payment proof",
	other: "Other",
	booking_form: "Booking form",
	receipt: "Receipt",
	co_broke_letter: "Co-broke letter",
	tenancy_agreement: "Tenancy agreement",
	spa: "SPA",
	co_agency_invoice: "Co-Agency Invoice",
	invoice: "Invoice",
	lo_draft: "LO Draft",
	lo_signed: "LO Signed",
};

function formatDocCategory(category: string): string {
	return DOC_CATEGORY_LABELS[category] ?? category.replace(/_/g, " ");
}

/**
 * Same rules as sales-entry submit (step-3-verify):
 * - primary → need IC/Passport (or legacy identification)
 * - secondary → at least one supporting document
 */
function missingDocumentReasons(
	marketType: string | null | undefined,
	categories: string[],
): string[] {
	if (marketType === "primary") {
		const hasIc = categories.some(
			(c) => c === "ic_passport" || c === "identification",
		);
		return hasIc ? [] : ["Missing purchaser IC / Passport"];
	}
	return categories.length === 0 ? ["No supporting documents uploaded"] : [];
}

export interface AssistantGroup {
	key: string;
	label: string;
	items: AssistantItem[];
}

export interface AssistantAnswer extends IntentResult {
	summary: string;
	groups: AssistantGroup[];
	totalCount: number;
	overdueCount: number;
	generatedAt: string;
}

const TASK_TYPE_LABELS: Record<LeadTask["taskType"], string> = {
	call: "Call",
	email: "Email",
	follow_up: "Follow-up",
	meeting: "Meeting",
	other: "Task",
};

function dayLabel(now: Date, at: Date): string {
	const diff = malaysiaDayDiff(now, at);
	if (diff === 0) return "Today";
	if (diff === 1) return "Tomorrow";
	if (diff === -1) return "Yesterday";
	return formatMalaysiaShortDate(at);
}

function isMalaysiaMidnight(at: Date): boolean {
	return startOfMalaysiaDay(at).getTime() === at.getTime();
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function formatRm(amount: number): string {
	return `RM ${amount.toLocaleString("en-MY", {
		minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
		maximumFractionDigits: 2,
	})}`;
}

function statItem(opts: {
	id: string;
	title: string;
	subtitle: string;
	timeLabel: string;
	href: string;
	at?: string;
}): AssistantItem {
	return {
		kind: "stat",
		id: opts.id,
		title: opts.title,
		subtitle: opts.subtitle,
		priority: null,
		at: opts.at ?? new Date(0).toISOString(),
		timeLabel: opts.timeLabel,
		href: opts.href,
	};
}

function taskToItem(now: Date, task: LeadTask, overdue: boolean): AssistantItem {
	const day = dayLabel(now, task.dueDate);
	const when = isMalaysiaMidnight(task.dueDate)
		? day
		: `${day}, ${formatMalaysiaTime(task.dueDate)}`;
	const subtitleParts = [
		task.prospectName ? `Lead: ${task.prospectName}` : null,
		TASK_TYPE_LABELS[task.taskType] ?? "Task",
	].filter(Boolean);

	return {
		kind: "task",
		id: task.id,
		title: task.title,
		subtitle: subtitleParts.join(" · "),
		priority: task.priority,
		at: task.dueDate.toISOString(),
		timeLabel: overdue ? `Due ${when.replace(/^Yesterday/, "yesterday")}` : when,
		href: `/dashboard/crm?lead=${encodeURIComponent(task.prospectId)}`,
	};
}

type CalendarEventRow = typeof calendarEvents.$inferSelect;

function eventToItem(now: Date, event: CalendarEventRow): AssistantItem {
	const day = dayLabel(now, event.startDate);
	const subtitle = event.location || event.description?.slice(0, 80) || null;
	return {
		kind: "event",
		id: event.id,
		title: event.title,
		subtitle,
		priority: null,
		at: event.startDate.toISOString(),
		timeLabel: event.isAllDay
			? `${day}, all day`
			: `${day}, ${formatMalaysiaTime(event.startDate)}`,
		href: "/dashboard/calendar",
	};
}

async function getEventsForAgentBetween(
	agentId: string,
	start: Date,
	end: Date,
): Promise<CalendarEventRow[]> {
	return db
		.select()
		.from(calendarEvents)
		.where(
			and(
				eq(calendarEvents.isActive, true),
				gte(calendarEvents.startDate, start),
				lt(calendarEvents.startDate, end),
				or(
					eq(calendarEvents.assignedToAgentId, agentId),
					isNull(calendarEvents.assignedToAgentId),
				) ?? sql`false`,
			),
		)
		.orderBy(asc(calendarEvents.startDate))
		.limit(MAX_EVENTS);
}

type LeadRow = {
	id: string;
	name: string;
	stage: string;
	property: string;
	status: string;
	updatedAt: Date;
};

async function getLeadsForAgent(agentId: string): Promise<LeadRow[]> {
	return db
		.select({
			id: prospects.id,
			name: prospects.name,
			stage: prospects.stage,
			property: prospects.property,
			status: prospects.status,
			updatedAt: prospects.updatedAt,
		})
		.from(prospects)
		.where(
			and(
				eq(prospects.leadType, "personal"),
				buildAgentPersonalLeadsCondition(agentId),
			),
		)
		.orderBy(desc(prospects.updatedAt))
		.limit(MAX_LEADS);
}

function leadToItem(lead: LeadRow): AssistantItem {
	const stage = normalisePipelineStage(lead.stage);
	return {
		kind: "lead",
		id: lead.id,
		title: lead.name,
		subtitle: lead.property || null,
		priority: null,
		at: lead.updatedAt.toISOString(),
		timeLabel: PIPELINE_STAGE_LABELS[stage] ?? stage,
		href: `/dashboard/crm?lead=${encodeURIComponent(lead.id)}`,
	};
}

type CaseRow = {
	id: string;
	caseNo: string | null;
	projectName: string | null;
	unitNo: string | null;
	status: string | null;
	propertyData: { address?: string | null } | null;
	updatedAt: Date;
	createdAt: Date;
};

async function getCasesForAgent(
	agentId: string,
	statusFilter?: CanonicalTransactionStatus[],
): Promise<CaseRow[]> {
	const visibility = agentVisibleTransactionsSql(agentId);
	const conditions = [visibility];

	if (statusFilter && statusFilter.length > 0) {
		const dbStatuses = [
			...new Set(
				statusFilter.flatMap((s) => {
					switch (s) {
						case "pending":
							return ["pending", "submitted", "under_review"] as const;
						case "verified":
							return ["verified", "approved", "commission_released"] as const;
						case "converted":
							return ["converted", "completed"] as const;
						case "cancelled":
							return ["cancelled", "rejected"] as const;
						default:
							return [s] as const;
					}
				}),
			),
		];
		conditions.push(inArray(transactions.status, dbStatuses as typeof transactions.status.enumValues));
	}

	return db
		.select({
			id: transactions.id,
			caseNo: transactions.caseNo,
			projectName: transactions.projectName,
			unitNo: transactions.unitNo,
			status: transactions.status,
			propertyData: transactions.propertyData,
			updatedAt: transactions.updatedAt,
			createdAt: transactions.createdAt,
		})
		.from(transactions)
		.where(and(...conditions))
		.orderBy(desc(transactions.updatedAt))
		.limit(MAX_CASES);
}

function caseToItem(row: CaseRow): AssistantItem {
	const status = normalizeTransactionStatus(row.status);
	const statusLabel = formatTransactionStatusLabel(row.status);
	const title =
		row.projectName?.trim() ||
		row.propertyData?.address?.trim() ||
		(row.caseNo ? `Case ${row.caseNo}` : "Untitled case");
	const subtitleParts = [
		row.caseNo ? `Case ${row.caseNo}` : null,
		row.unitNo ? `Unit ${row.unitNo}` : null,
		statusLabel,
	].filter(Boolean);

	return {
		kind: "case",
		id: row.id,
		title,
		subtitle: subtitleParts.join(" · "),
		priority: null,
		at: row.updatedAt.toISOString(),
		timeLabel: statusLabel,
		href: `/dashboard/transactions/${encodeURIComponent(row.id)}`,
	};
}

function buildScheduleSummary(
	intent: Extract<AnsweredIntent, "today" | "upcoming" | "overdue" | "urgent">,
	overdueCount: number,
	windowCount: number,
): string {
	const total = overdueCount + windowCount;
	switch (intent) {
		case "overdue":
			return total === 0
				? "You have no overdue tasks."
				: `You have ${plural(total, "overdue task")}.`;
		case "urgent":
			return total === 0
				? "You have no open tasks marked high or urgent."
				: `You have ${plural(total, "open task")} marked high or urgent.`;
		case "today":
		case "upcoming": {
			const period = intent === "today" ? "today" : `in the next ${UPCOMING_DAYS} days`;
			if (total === 0) return `Nothing due ${period}, and no overdue tasks.`;
			if (overdueCount === 0) return `You have ${plural(windowCount, "item")} ${period}.`;
			return `You have ${plural(total, "item")}: ${overdueCount} overdue and ${windowCount} ${period}.`;
		}
	}
}

async function buildScheduleAnswer(
	agentId: string,
	intent: Extract<AnsweredIntent, "today" | "upcoming" | "overdue" | "urgent">,
	intentResult: IntentResult,
	now: Date,
): Promise<AssistantAnswer> {
	const todayStart = startOfMalaysiaDay(now);
	const windowEnd =
		intent === "today"
			? startOfMalaysiaDay(now, 1)
			: intent === "upcoming"
				? startOfMalaysiaDay(now, UPCOMING_DAYS)
				: null;

	const [tasks, events] = await Promise.all([
		getOpenTasksForAgentBefore(
			agentId,
			intent === "overdue" ? todayStart : windowEnd,
			{ highPriorityOnly: intent === "urgent" },
		),
		windowEnd ? getEventsForAgentBetween(agentId, todayStart, windowEnd) : Promise.resolve([]),
	]);

	const overdueItems: AssistantItem[] = [];
	const byDay = new Map<string, AssistantItem[]>();
	const addToDay = (at: Date, item: AssistantItem) => {
		const key = malaysiaDayKey(at);
		const list = byDay.get(key) ?? [];
		list.push(item);
		byDay.set(key, list);
	};

	for (const task of tasks) {
		if (task.dueDate < todayStart) {
			overdueItems.push(taskToItem(now, task, true));
		} else {
			addToDay(task.dueDate, taskToItem(now, task, false));
		}
	}
	for (const event of events) {
		addToDay(event.startDate, eventToItem(now, event));
	}

	const groups: AssistantGroup[] = [];
	if (overdueItems.length > 0) {
		groups.push({ key: "overdue", label: "Overdue", items: overdueItems });
	}
	for (const key of [...byDay.keys()].sort()) {
		const items = (byDay.get(key) ?? []).sort((a, b) => a.at.localeCompare(b.at));
		const first = items[0];
		if (!first) continue;
		groups.push({ key, label: dayLabel(now, new Date(first.at)), items });
	}

	const overdueCount = overdueItems.length;
	const windowCount = groups.reduce((sum, g) => sum + g.items.length, 0) - overdueCount;

	return {
		...intentResult,
		generatedAt: now.toISOString(),
		summary: buildScheduleSummary(intent, overdueCount, windowCount),
		groups,
		totalCount: overdueCount + windowCount,
		overdueCount,
	};
}

async function buildLeadsByStageAnswer(
	agentId: string,
	intentResult: IntentResult,
	now: Date,
): Promise<AssistantAnswer> {
	const leads = await getLeadsForAgent(agentId);
	const byStage = new Map<PipelineStage, LeadRow[]>();

	for (const lead of leads) {
		const stage = normalisePipelineStage(lead.stage);
		const list = byStage.get(stage) ?? [];
		list.push(lead);
		byStage.set(stage, list);
	}

	const groups: AssistantGroup[] = [];
	for (const stage of PIPELINE_STAGE_ORDER) {
		const list = byStage.get(stage);
		if (!list || list.length === 0) continue;
		groups.push({
			key: stage,
			label: `${PIPELINE_STAGE_LABELS[stage]} (${list.length})`,
			items: list.slice(0, MAX_ITEMS_PER_GROUP).map(leadToItem),
		});
	}

	// Any unexpected stage values still get a group
	for (const [stage, list] of byStage) {
		if (PIPELINE_STAGE_ORDER.includes(stage)) continue;
		if (list.length === 0) continue;
		const parsed = pipelineStageSchema.safeParse(stage);
		const label = parsed.success
			? PIPELINE_STAGE_LABELS[parsed.data]
			: String(stage).replace(/_/g, " ");
		groups.push({
			key: stage,
			label: `${label} (${list.length})`,
			items: list.slice(0, MAX_ITEMS_PER_GROUP).map(leadToItem),
		});
	}

	const totalCount = leads.length;
	const stageCount = groups.length;
	const summary =
		totalCount === 0
			? "You have no personal leads in your CRM right now."
			: `You have ${plural(totalCount, "lead")} across ${plural(stageCount, "stage")}.`;

	return {
		...intentResult,
		generatedAt: now.toISOString(),
		summary,
		groups,
		totalCount,
		overdueCount: 0,
	};
}

function groupCasesByStatus(rows: CaseRow[]): AssistantGroup[] {
	const byStatus = new Map<CanonicalTransactionStatus | string, CaseRow[]>();
	for (const row of rows) {
		const status = normalizeTransactionStatus(row.status);
		const list = byStatus.get(status) ?? [];
		list.push(row);
		byStatus.set(status, list);
	}

	const groups: AssistantGroup[] = [];
	for (const status of CASE_STATUS_ORDER) {
		const list = byStatus.get(status);
		if (!list || list.length === 0) continue;
		groups.push({
			key: status,
			label: `${formatTransactionStatusLabel(status)} (${list.length})`,
			items: list.slice(0, MAX_ITEMS_PER_GROUP).map(caseToItem),
		});
	}
	for (const [status, list] of byStatus) {
		if (CASE_STATUS_ORDER.includes(status as CanonicalTransactionStatus)) continue;
		if (list.length === 0) continue;
		groups.push({
			key: String(status),
			label: `${formatTransactionStatusLabel(status)} (${list.length})`,
			items: list.slice(0, MAX_ITEMS_PER_GROUP).map(caseToItem),
		});
	}
	return groups;
}

async function buildCasesAnswer(
	agentId: string,
	intent: Extract<AnsweredIntent, "cases_pending" | "cases_by_status">,
	intentResult: IntentResult,
	now: Date,
): Promise<AssistantAnswer> {
	const rows =
		intent === "cases_pending"
			? await getCasesForAgent(agentId, PENDING_CASE_STATUSES)
			: await getCasesForAgent(agentId);

	const groups = groupCasesByStatus(rows);
	const totalCount = rows.length;

	let summary: string;
	if (intent === "cases_pending") {
		summary =
			totalCount === 0
				? "You have no pending cases that still need to convert."
				: `You have ${plural(totalCount, "case")} not converted yet (draft, pending, or verified).`;
	} else {
		summary =
			totalCount === 0
				? "You have no cases/projects visible in the portal."
				: `You have ${plural(totalCount, "case")} across ${plural(groups.length, "status")}.`;
	}

	return {
		...intentResult,
		generatedAt: now.toISOString(),
		summary,
		groups,
		totalCount,
		overdueCount: 0,
	};
}

async function buildCompletedCasesAnswer(
	agentId: string,
	intentResult: IntentResult,
	now: Date,
): Promise<AssistantAnswer> {
	const rows = await getCasesForAgent(agentId, COMPLETED_CASE_STATUSES);
	const groups =
		rows.length === 0
			? []
			: [
					{
						key: "converted",
						label: `Converted (${rows.length})`,
						items: rows.slice(0, MAX_ITEMS_PER_GROUP).map(caseToItem),
					},
				];

	return {
		...intentResult,
		generatedAt: now.toISOString(),
		summary:
			rows.length === 0
				? "You have no completed (converted) cases yet."
				: `You have ${plural(rows.length, "completed case")}.`,
		groups,
		totalCount: rows.length,
		overdueCount: 0,
	};
}

async function getCommissionOverview(agentId: string) {
	const visibility = agentVisibleTransactionsSql(agentId);
	const visibleRows = await db
		.select({
			agentId: transactions.agentId,
			status: transactions.status,
			commissionAmount: transactions.commissionAmount,
			coBrokingData: transactions.coBrokingData,
			commissionBreakdown: transactions.commissionBreakdown,
		})
		.from(transactions)
		.where(visibility);

	let totalCommission = 0;
	let pendingCommission = 0;
	let completedDeals = 0;
	for (const row of visibleRows) {
		const mine = resolveViewerCommission({
			viewerId: agentId,
			agentId: row.agentId,
			commissionAmount: row.commissionAmount,
			coBrokingData: row.coBrokingData,
			commissionBreakdown: row.commissionBreakdown,
		}).myCommissionAmount;
		totalCommission += mine;
		if (row.status && PENDING_COMMISSION_STATUSES.has(row.status)) {
			pendingCommission += mine;
		}
		const canonical = normalizeTransactionStatus(row.status);
		if (canonical === "converted") completedDeals += 1;
	}

	const payout = await summarizeAgentPayoutDashboard(agentId);

	return {
		totalCommission: Math.round(totalCommission * 100) / 100,
		pendingCommission: Math.round(pendingCommission * 100) / 100,
		completedDeals,
		visibleCaseCount: visibleRows.length,
		totalEarnedRm: Math.round(payout.totalEarnedRm * 100) / 100,
		totalReceivedRm: Math.round(payout.totalReceivedRm * 100) / 100,
		outstandingRm: Math.round(payout.outstandingRm * 100) / 100,
	};
}

async function buildCommissionSummaryAnswer(
	agentId: string,
	intentResult: IntentResult,
	now: Date,
): Promise<AssistantAnswer> {
	const [overview, completedRows] = await Promise.all([
		getCommissionOverview(agentId),
		getCasesForAgent(agentId, COMPLETED_CASE_STATUSES),
	]);

	const generatedAt = now.toISOString();
	const summaryItems: AssistantItem[] = [
		statItem({
			id: "total-commission",
			title: formatRm(overview.totalCommission),
			subtitle: "Your share across visible cases",
			timeLabel: "Total commission",
			href: "/dashboard/commissions",
			at: generatedAt,
		}),
		statItem({
			id: "pending-commission",
			title: formatRm(overview.pendingCommission),
			subtitle: "Still in pending / verified path",
			timeLabel: "Pending commission",
			href: "/dashboard/transactions",
			at: generatedAt,
		}),
		statItem({
			id: "completed-deals",
			title: String(overview.completedDeals),
			subtitle: "Converted / completed cases",
			timeLabel: "Completed cases",
			href: "/dashboard/transactions",
			at: generatedAt,
		}),
		statItem({
			id: "payout-earned",
			title: formatRm(overview.totalEarnedRm),
			subtitle: "From your commission payouts",
			timeLabel: "Payout earned",
			href: "/dashboard/commissions",
			at: generatedAt,
		}),
		statItem({
			id: "payout-received",
			title: formatRm(overview.totalReceivedRm),
			subtitle: "Marked paid",
			timeLabel: "Payout received",
			href: "/dashboard/commissions",
			at: generatedAt,
		}),
		statItem({
			id: "payout-outstanding",
			title: formatRm(overview.outstandingRm),
			subtitle: "Not paid yet",
			timeLabel: "Outstanding",
			href: "/dashboard/commissions",
			at: generatedAt,
		}),
	];

	const groups: AssistantGroup[] = [
		{ key: "summary", label: "Commission overview", items: summaryItems },
	];

	if (completedRows.length > 0) {
		groups.push({
			key: "converted",
			label: `Completed cases (${completedRows.length})`,
			items: completedRows.slice(0, MAX_ITEMS_PER_GROUP).map(caseToItem),
		});
	}

	const summary =
		overview.visibleCaseCount === 0 && overview.totalEarnedRm === 0
			? "No commission data yet for your visible cases and payouts."
			: `Commission: ${formatRm(overview.totalCommission)} total · ${formatRm(overview.pendingCommission)} pending · ${plural(overview.completedDeals, "completed case")}.`;

	return {
		...intentResult,
		generatedAt,
		summary,
		groups,
		totalCount: overview.completedDeals + summaryItems.length,
		overdueCount: 0,
	};
}

type CaseDocSummary = {
	id: string;
	caseNo: string | null;
	projectName: string | null;
	unitNo: string | null;
	status: string | null;
	marketType: string | null;
	propertyData: { address?: string | null } | null;
	updatedAt: Date;
	categories: string[];
	docCount: number;
};

async function getActiveCasesWithDocCategories(
	agentId: string,
): Promise<CaseDocSummary[]> {
	const visibility = agentVisibleTransactionsSql(agentId);
	const activeDbStatuses = [
		...new Set(
			PENDING_CASE_STATUSES.flatMap((s) => {
				switch (s) {
					case "pending":
						return ["pending", "submitted", "under_review"] as const;
					case "verified":
						return ["verified", "approved", "commission_released"] as const;
					default:
						return [s] as const;
				}
			}),
		),
	];

	// Two-step query: avoid array_agg + jsonb groupBy issues seen on production.
	const cases = await db
		.select({
			id: transactions.id,
			caseNo: transactions.caseNo,
			projectName: transactions.projectName,
			unitNo: transactions.unitNo,
			status: transactions.status,
			marketType: transactions.marketType,
			propertyData: transactions.propertyData,
			updatedAt: transactions.updatedAt,
		})
		.from(transactions)
		.where(
			and(
				visibility,
				inArray(
					transactions.status,
					activeDbStatuses as typeof transactions.status.enumValues,
				),
			),
		)
		.orderBy(desc(transactions.updatedAt))
		.limit(MAX_CASES);

	if (cases.length === 0) return [];

	const caseIds = cases.map((c) => c.id);
	const docRows = await db
		.select({
			transactionId: transactionDocuments.transactionId,
			documentCategory: transactionDocuments.documentCategory,
		})
		.from(transactionDocuments)
		.where(inArray(transactionDocuments.transactionId, caseIds));

	const catsByCase = new Map<string, string[]>();
	for (const row of docRows) {
		const list = catsByCase.get(row.transactionId) ?? [];
		if (!list.includes(row.documentCategory)) list.push(row.documentCategory);
		catsByCase.set(row.transactionId, list);
	}

	return cases.map((c) => {
		const categories = catsByCase.get(c.id) ?? [];
		return {
			...c,
			marketType: c.marketType ?? null,
			categories,
			docCount: categories.length,
		};
	});
}

type CaseFileRow = {
	id: string;
	fileName: string;
	documentCategory: string;
	uploadedAt: Date;
	transactionId: string;
	caseNo: string | null;
	projectName: string | null;
	propertyData: { address?: string | null } | null;
};

async function getCaseFilesForAgent(agentId: string): Promise<CaseFileRow[]> {
	const visibility = agentVisibleTransactionsSql(agentId);
	return db
		.select({
			id: transactionDocuments.id,
			fileName: transactionDocuments.fileName,
			documentCategory: transactionDocuments.documentCategory,
			uploadedAt: transactionDocuments.uploadedAt,
			transactionId: transactions.id,
			caseNo: transactions.caseNo,
			projectName: transactions.projectName,
			propertyData: transactions.propertyData,
		})
		.from(transactionDocuments)
		.innerJoin(
			transactions,
			eq(transactions.id, transactionDocuments.transactionId),
		)
		.where(visibility)
		.orderBy(desc(transactionDocuments.uploadedAt))
		.limit(MAX_FILES);
}

function caseTitleFromParts(row: {
	projectName: string | null;
	propertyData: { address?: string | null } | null;
	caseNo: string | null;
}): string {
	return (
		row.projectName?.trim() ||
		row.propertyData?.address?.trim() ||
		(row.caseNo ? `Case ${row.caseNo}` : "Untitled case")
	);
}

async function buildMissingDocumentsAnswer(
	agentId: string,
	intentResult: IntentResult,
	now: Date,
): Promise<AssistantAnswer> {
	const cases = await getActiveCasesWithDocCategories(agentId);
	const missing = cases
		.map((c) => {
			const reasons = missingDocumentReasons(c.marketType, c.categories);
			return { case: c, reasons };
		})
		.filter((x) => x.reasons.length > 0);

	const items: AssistantItem[] = missing
		.slice(0, MAX_ITEMS_PER_GROUP * 2)
		.map(({ case: c, reasons }) => {
			const statusLabel = formatTransactionStatusLabel(c.status);
			const market =
				c.marketType === "primary"
					? "Primary"
					: c.marketType === "secondary"
						? "Secondary"
						: null;
			return {
				kind: "case" as const,
				id: c.id,
				title: caseTitleFromParts(c),
				subtitle: [
					c.caseNo ? `Case ${c.caseNo}` : null,
					market,
					statusLabel,
					reasons.join("; "),
				]
					.filter(Boolean)
					.join(" · "),
				priority: null,
				at: c.updatedAt.toISOString(),
				timeLabel: reasons[0] ?? "Missing documents",
				href: `/dashboard/transactions/${encodeURIComponent(c.id)}`,
			};
		});

	const groups: AssistantGroup[] =
		items.length > 0
			? [{ key: "missing_docs", label: `Missing documents (${missing.length})`, items }]
			: [];

	return {
		...intentResult,
		generatedAt: now.toISOString(),
		summary:
			missing.length === 0
				? "No active cases are missing required documents."
				: `${plural(missing.length, "active case")} ${missing.length === 1 ? "is" : "are"} missing required documents.`,
		groups,
		totalCount: missing.length,
		overdueCount: 0,
	};
}

async function scanAttentionSignals(agentId: string, now: Date) {
	const todayStart = startOfMalaysiaDay(now);
	const staleLeadBefore = startOfMalaysiaDay(now, -STALE_LEAD_DAYS);
	const staleCaseBefore = startOfMalaysiaDay(now, -STALE_CASE_DAYS);

	const [overdueTasks, leads, pendingCases, activeWithDocs] = await Promise.all([
		getOpenTasksForAgentBefore(agentId, todayStart, {
			limit: MAX_ITEMS_PER_GROUP * 2,
		}),
		getLeadsForAgent(agentId),
		getCasesForAgent(agentId, PENDING_CASE_STATUSES),
		getActiveCasesWithDocCategories(agentId),
	]);

	const staleLeads = leads.filter((lead) => {
		const stage = normalisePipelineStage(lead.stage);
		if (CLOSED_LEAD_STAGES.has(stage)) return false;
		return lead.updatedAt.getTime() < staleLeadBefore.getTime();
	});

	const staleCases = pendingCases.filter(
		(c) => c.updatedAt.getTime() < staleCaseBefore.getTime(),
	);

	const missingDocs = activeWithDocs
		.map((c) => ({
			case: c,
			reasons: missingDocumentReasons(c.marketType, c.categories),
		}))
		.filter((x) => x.reasons.length > 0);

	return { overdueTasks, staleLeads, staleCases, missingDocs };
}

/** Lightweight counts for the Assistant badge (no full item payloads). */
export async function getAttentionDigest(
	agentId: string,
	now = new Date(),
): Promise<AttentionDigest> {
	const { overdueTasks, staleLeads, staleCases, missingDocs } =
		await scanAttentionSignals(agentId, now);
	const overdueCount = overdueTasks.length;
	const staleLeadCount = staleLeads.length;
	const staleCaseCount = staleCases.length;
	const missingDocCount = missingDocs.length;

	return {
		total: overdueCount + staleLeadCount + staleCaseCount + missingDocCount,
		overdueTasks: overdueCount,
		staleLeads: staleLeadCount,
		staleCases: staleCaseCount,
		missingDocs: missingDocCount,
		generatedAt: now.toISOString(),
	};
}

const TASK_TYPE_NEXT: Record<LeadTask["taskType"], string> = {
	call: "Call the lead today, then mark the task done or reschedule.",
	email: "Send the follow-up email, then complete or reschedule the task.",
	follow_up: "Follow up with the lead today, then complete or reschedule the task.",
	meeting: "Confirm or complete the meeting, then mark the task done.",
	other: "Finish this task or reschedule it on the lead.",
};

function suggestForOverdueTask(now: Date, task: LeadTask): {
	why: string;
	nextStep: string;
} {
	const daysLate = Math.max(1, Math.abs(malaysiaDayDiff(now, task.dueDate)));
	const typeLabel = TASK_TYPE_LABELS[task.taskType] ?? "Task";
	const priorityNote =
		task.priority === "urgent" || task.priority === "high"
			? ` Marked ${task.priority}.`
			: "";
	return {
		why: `${typeLabel} is ${daysLate} day${daysLate === 1 ? "" : "s"} past due.${priorityNote}`,
		nextStep: TASK_TYPE_NEXT[task.taskType],
	};
}

function suggestForStaleLead(
	now: Date,
	lead: LeadRow,
): { why: string; nextStep: string } {
	const stage = normalisePipelineStage(lead.stage);
	const days = Math.abs(malaysiaDayDiff(now, lead.updatedAt));
	const stageLabel = PIPELINE_STAGE_LABELS[stage] ?? stage;
	const nextByStage: Partial<Record<PipelineStage, string>> = {
		new_lead: "Call or WhatsApp to qualify interest, then log the contact.",
		first_follow_up: "Send a short follow-up and set the next contact date.",
		second_follow_up: "Re-engage with a clear offer or viewing option.",
		third_follow_up: "Try a different angle (price, unit, timing) or recycle later.",
		fourth_follow_up: "Decide: one last push, recycle, or move to reject.",
		potential_lead: "Push toward booking — share options and ask for a decision date.",
		appointment_made: "Confirm the appointment and send a reminder with location/time.",
		need_consider: "Re-engage with key selling points and answer open questions.",
	};
	return {
		why: `No CRM update for ${days} days while still in “${stageLabel}”.`,
		nextStep:
			nextByStage[stage] ??
			"Open the lead, contact the prospect, and update the stage or next contact.",
	};
}

function suggestForStaleCase(
	now: Date,
	row: CaseRow,
): { why: string; nextStep: string } {
	const days = Math.abs(malaysiaDayDiff(now, row.updatedAt));
	const status = normalizeTransactionStatus(row.status);
	const statusLabel = formatTransactionStatusLabel(row.status);
	const nextByStatus: Partial<Record<CanonicalTransactionStatus, string>> = {
		draft: "Finish the remaining sales-entry steps and submit for review.",
		pending: "Check what is blocking review and chase any missing info.",
		verified: "Confirm next conversion steps or ask admin if anything is stuck.",
	};
	const canonical =
		typeof status === "string" && status in nextByStatus
			? (status as CanonicalTransactionStatus)
			: null;
	return {
		why: `Pending case has had no update for ${days} days (status: ${statusLabel}).`,
		nextStep:
			(canonical ? nextByStatus[canonical] : undefined) ??
			"Open the case, check blockers, and update status or notes.",
	};
}

function suggestForMissingDocs(
	reasons: string[],
	marketType: string | null | undefined,
): { why: string; nextStep: string } {
	const why = reasons.join("; ") || "Required documents are incomplete.";
	if (marketType === "primary") {
		return {
			why,
			nextStep: "Upload purchaser IC / Passport on the case, then re-check submit readiness.",
		};
	}
	return {
		why,
		nextStep:
			"Upload at least one supporting document on the case, then re-check submit readiness.",
	};
}

async function buildNeedsAttentionAnswer(
	agentId: string,
	intentResult: IntentResult,
	now: Date,
): Promise<AssistantAnswer> {
	const { overdueTasks, staleLeads, staleCases, missingDocs } =
		await scanAttentionSignals(agentId, now);

	const groups: AssistantGroup[] = [];

	if (overdueTasks.length > 0) {
		groups.push({
			key: "overdue",
			label: `Overdue tasks (${overdueTasks.length})`,
			items: overdueTasks.slice(0, MAX_ITEMS_PER_GROUP).map((task) => {
				const item = taskToItem(now, task, true);
				const suggestion = suggestForOverdueTask(now, task);
				const proposedActions: AssistantProposedAction[] = [
					{
						type: "complete_lead_task",
						label: "Mark done",
						confirmSummary: `Mark “${task.title}” as done?`,
						payload: { taskId: task.id },
					},
				];
				return { ...item, ...suggestion, proposedActions };
			}),
		});
	}

	if (staleLeads.length > 0) {
		groups.push({
			key: "stale_leads",
			label: `Stale leads · ${STALE_LEAD_DAYS}+ days (${staleLeads.length})`,
			items: staleLeads.slice(0, MAX_ITEMS_PER_GROUP).map((lead) => {
				const item = leadToItem(lead);
				const days = Math.abs(malaysiaDayDiff(now, lead.updatedAt));
				const suggestion = suggestForStaleLead(now, lead);
				const proposedActions: AssistantProposedAction[] = [
					{
						type: "create_lead_task",
						label: "Set follow-up",
						confirmSummary: `Create a follow-up task for “${lead.name}” due tomorrow at 10:00 am?`,
						payload: { prospectId: lead.id },
					},
					{
						type: "add_lead_note",
						label: "Log note",
						confirmSummary: `Log a touchpoint note on “${lead.name}”? This marks the lead as contacted.`,
						payload: { prospectId: lead.id },
					},
				];
				return {
					...item,
					timeLabel: `No update ${days}d · ${item.timeLabel}`,
					...suggestion,
					proposedActions,
				};
			}),
		});
	}

	if (staleCases.length > 0) {
		groups.push({
			key: "stale_cases",
			label: `Stalled pending cases · ${STALE_CASE_DAYS}+ days (${staleCases.length})`,
			items: staleCases.slice(0, MAX_ITEMS_PER_GROUP).map((row) => {
				const item = caseToItem(row);
				const days = Math.abs(malaysiaDayDiff(now, row.updatedAt));
				const suggestion = suggestForStaleCase(now, row);
				return {
					...item,
					timeLabel: `No update ${days}d · ${item.timeLabel}`,
					...suggestion,
				};
			}),
		});
	}

	if (missingDocs.length > 0) {
		groups.push({
			key: "missing_docs",
			label: `Missing documents (${missingDocs.length})`,
			items: missingDocs.slice(0, MAX_ITEMS_PER_GROUP).map(({ case: c, reasons }) => {
				const market =
					c.marketType === "primary"
						? "Primary"
						: c.marketType === "secondary"
							? "Secondary"
							: null;
				const suggestion = suggestForMissingDocs(reasons, c.marketType);
				return {
					kind: "case" as const,
					id: c.id,
					title: caseTitleFromParts(c),
					subtitle: [
						c.caseNo ? `Case ${c.caseNo}` : null,
						market,
						formatTransactionStatusLabel(c.status),
						reasons.join("; "),
					]
						.filter(Boolean)
						.join(" · "),
					priority: null,
					at: c.updatedAt.toISOString(),
					timeLabel: reasons[0] ?? "Missing documents",
					href: `/dashboard/transactions/${encodeURIComponent(c.id)}`,
					...suggestion,
				};
			}),
		});
	}

	const totalCount =
		overdueTasks.length +
		staleLeads.length +
		staleCases.length +
		missingDocs.length;

	const parts: string[] = [];
	if (overdueTasks.length > 0) parts.push(plural(overdueTasks.length, "overdue task"));
	if (staleLeads.length > 0) parts.push(plural(staleLeads.length, "stale lead"));
	if (staleCases.length > 0) parts.push(plural(staleCases.length, "stalled case"));
	if (missingDocs.length > 0) {
		parts.push(plural(missingDocs.length, "case missing documents"));
	}

	const topNext = groups
		.flatMap((g) => g.items)
		.map((item) => item.nextStep)
		.filter((step): step is string => Boolean(step))
		.slice(0, 2);

	const summaryBase =
		totalCount === 0
			? "Nothing needs attention right now — no overdue tasks, stale leads, stalled cases, or missing documents."
			: `Needs attention: ${parts.join(" · ")}.`;

	const summary =
		totalCount === 0 || topNext.length === 0
			? summaryBase
			: `${summaryBase} Suggested next: ${topNext.join(" · ")}`;

	return {
		...intentResult,
		generatedAt: now.toISOString(),
		summary,
		groups,
		totalCount,
		overdueCount: overdueTasks.length,
	};
}

async function buildCaseFilesAnswer(
	agentId: string,
	intentResult: IntentResult,
	now: Date,
): Promise<AssistantAnswer> {
	const files = await getCaseFilesForAgent(agentId);
	const byCase = new Map<string, { title: string; files: CaseFileRow[] }>();

	for (const file of files) {
		const existing = byCase.get(file.transactionId);
		if (existing) {
			existing.files.push(file);
		} else {
			byCase.set(file.transactionId, {
				title: caseTitleFromParts(file),
				files: [file],
			});
		}
	}

	const groups: AssistantGroup[] = [];
	for (const [transactionId, bucket] of byCase) {
		groups.push({
			key: transactionId,
			label: `${bucket.title} (${bucket.files.length})`,
			items: bucket.files.slice(0, MAX_ITEMS_PER_GROUP).map((file) => ({
				kind: "file" as const,
				id: file.id,
				title: file.fileName,
				subtitle: [
					file.caseNo ? `Case ${file.caseNo}` : null,
					formatDocCategory(file.documentCategory),
				]
					.filter(Boolean)
					.join(" · "),
				priority: null,
				at: file.uploadedAt.toISOString(),
				timeLabel: formatMalaysiaShortDate(file.uploadedAt),
				href: `/dashboard/transactions/${encodeURIComponent(file.transactionId)}`,
			})),
		});
		if (groups.length >= 8) break;
	}

	return {
		...intentResult,
		generatedAt: now.toISOString(),
		summary:
			files.length === 0
				? "No case documents found on your visible projects."
				: `You have ${plural(files.length, "case document")} across ${plural(byCase.size, "case")}.`,
		groups,
		totalCount: files.length,
		overdueCount: 0,
	};
}

/** Builds the answer from the agent's permitted portal records. Dates are Malaysia time. */
export async function buildAssistantAnswer(
	agentId: string,
	intentResult: IntentResult,
	now = new Date(),
): Promise<AssistantAnswer> {
	const base = {
		...intentResult,
		generatedAt: now.toISOString(),
	};

	if (intentResult.intent === "unsupported") {
		return {
			...base,
			summary: SUPPORTED_HINT,
			groups: [],
			totalCount: 0,
			overdueCount: 0,
		};
	}

	const intent = intentResult.intent;

	if (
		intent === "today" ||
		intent === "upcoming" ||
		intent === "overdue" ||
		intent === "urgent"
	) {
		return buildScheduleAnswer(agentId, intent, intentResult, now);
	}

	if (intent === "leads_by_stage") {
		return buildLeadsByStageAnswer(agentId, intentResult, now);
	}

	if (intent === "cases_pending" || intent === "cases_by_status") {
		return buildCasesAnswer(agentId, intent, intentResult, now);
	}

	if (intent === "completed_cases") {
		return buildCompletedCasesAnswer(agentId, intentResult, now);
	}

	if (intent === "commission_summary") {
		return buildCommissionSummaryAnswer(agentId, intentResult, now);
	}

	if (intent === "missing_documents") {
		return buildMissingDocumentsAnswer(agentId, intentResult, now);
	}

	if (intent === "case_files") {
		return buildCaseFilesAnswer(agentId, intentResult, now);
	}

	if (intent === "needs_attention") {
		return buildNeedsAttentionAnswer(agentId, intentResult, now);
	}

	return {
		...base,
		summary: SUPPORTED_HINT,
		groups: [],
		totalCount: 0,
		overdueCount: 0,
	};
}
