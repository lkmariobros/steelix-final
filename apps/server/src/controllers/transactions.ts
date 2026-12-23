import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
	commissionAuditLog,
	leadershipBonusPayments,
	user,
} from "../models/auth";
import { commissionPayouts } from "../models/commission-payouts";
import {
	type NewTransaction,
	type Transaction,
	insertTransactionSchema,
	selectTransactionSchema,
	transactionDocuments,
	transactions,
} from "../models/transactions";
import {
	calculateEnhancedCommission,
	logCommissionAudit,
} from "../services/agent-tier";
import {
	lockCommissionOnSubmit,
	recalcPrimaryCommissionAfterPriceEdit,
	unlockedPrimaryCommissionAmount,
} from "../services/commission-calculation";
import {
	applyPayoutSyncForCaseEdit,
	caseHasOnlyDeadPayouts,
	ensurePayoutsForApprovedTransaction,
	payoutSyncBlockedMessage,
	planPayoutSyncForCaseEdit,
	recallPayoutsOnCaseRevoke,
} from "../services/commission-payouts";
import { cancelLeadershipBonusIfNotConverted } from "../services/leadership-bonus";
import {
	draftNeedsCaseNumber,
	resolveCaseNumberPrefix,
	withNextCaseNumber,
} from "../services/sequential-codes";
import {
	addTransactionMessage,
	assertCanAccessTransactionMessages,
	listTransactionMessages,
} from "../services/transaction-messages";
import { generateSecondaryTransactionFormHtml } from "../services/secondary-transaction-form";
import { writeRecordLog } from "../services/record-log";
import {
	transactionRequestItemSchema,
} from "../utils/transaction-request-items";
import { db } from "../utils/db";
import { supabaseAdmin } from "../utils/supabase";
import {
	adminCanDeleteTransaction,
	agentCanEditTransaction,
	dbStatusesForCanonicalFilter,
	formatTransactionStatusLabel,
	normalizeTransactionStatus,
} from "../utils/transaction-status";
import {
	isTransactionsSchemaOutdatedError,
	transactionsSchemaOutdatedMessage,
} from "../utils/transactions-schema-hint";
import {
	agentVisibleTransactionsSql,
	resolveViewerCommission,
} from "../utils/transaction-visibility";
import { getPrimaryRole, hasAdminAccess } from "../utils/user-roles";
import { adminProcedure, protectedProcedure, router } from "../utils/trpc";

function actorRoleFromSession(ctx: {
	session: { user: { role?: string | null; roles?: string[] | null } };
}): string | undefined {
	const u = ctx.session.user;
	return getPrimaryRole({
		role: u.role ?? undefined,
		roles: u.roles ?? undefined,
	});
}

/** Admin status change; a case without a number gets the next running number. */
function updateStatusWithCaseNo(
	id: string,
	existing: {
		caseNo: string | null;
		marketType: string | null;
		transactionType: string | null;
	},
	patch: Record<string, unknown>,
) {
	const run = (caseNo?: string) =>
		db
			.update(transactions)
			.set(caseNo ? { ...patch, caseNo } : patch)
			.where(eq(transactions.id, id))
			.returning();
	if (existing.caseNo?.trim()) return run();
	return withNextCaseNumber(
		resolveCaseNumberPrefix(
			existing.marketType ?? "secondary",
			existing.transactionType ?? "sale",
		),
		run,
	);
}

/** Fields reset when a case is converted again after finance rejected its commission. */
const CLEAR_COMMISSION_REJECTION = {
	commissionRejectedAt: null,
	commissionRejectedBy: null,
	commissionRejectNote: null,
} as const;

async function recordPayoutsIfVerified(
	updated: typeof transactions.$inferSelect | undefined,
) {
	if (!updated) return;
	// Converted must pass too: commission rows and the leadership bonus are
	// created at conversion (bonus rank/status is taken at convertedAt).
	if (
		updated.status !== "verified" &&
		updated.status !== "approved" &&
		updated.status !== "converted"
	)
		return;
	try {
		await ensurePayoutsForApprovedTransaction(updated);
	} catch (e) {
		console.warn(
			"ensurePayoutsForApprovedTransaction:",
			updated.caseNo ?? updated.id,
			e instanceof Error ? e.message : e,
		);
	}
}

/** Resolve internal co-broke agents → name/nick/code for case detail (Agent Code, not branch). */
async function resolveCoAgentDirectory(coBrokingData: unknown): Promise<
	Record<
		string,
		{ name: string | null; nickName: string | null; agentCode: string | null }
	>
> {
	const co = coBrokingData as
		| {
				internalAgentId?: string;
				agents?: Array<{ internalAgentId?: string }>;
		  }
		| null
		| undefined;
	const ids = new Set<string>();
	if (co?.internalAgentId?.trim()) ids.add(co.internalAgentId.trim());
	for (const a of co?.agents ?? []) {
		if (a.internalAgentId?.trim()) ids.add(a.internalAgentId.trim());
	}
	if (ids.size === 0) return {};
	const rows = await db
		.select({
			id: user.id,
			name: user.name,
			nickName: user.nickName,
			agentCode: user.agentCode,
		})
		.from(user)
		.where(inArray(user.id, [...ids]));
	const out: Record<
		string,
		{ name: string | null; nickName: string | null; agentCode: string | null }
	> = {};
	for (const r of rows) {
		out[r.id] = {
			name: r.name ?? null,
			nickName: r.nickName ?? null,
			agentCode: r.agentCode ?? null,
		};
	}
	return out;
}

async function recallPayoutsIfRevoked(
	updated: typeof transactions.$inferSelect | undefined,
	admin: { id: string; name?: string | null },
) {
	if (!updated || updated.status !== "revoke") return;
	try {
		await recallPayoutsOnCaseRevoke({
			transactionId: updated.id,
			adminId: admin.id,
			adminName: admin.name ?? undefined,
		});
	} catch (e) {
		console.warn(
			"recallPayoutsOnCaseRevoke:",
			updated.caseNo ?? updated.id,
			e instanceof Error ? e.message : e,
		);
	}
}

/** A case moved away from Converted loses its unpaid leadership bonus rows. */
async function cancelBonusIfNotConverted(
	updated: typeof transactions.$inferSelect | undefined,
) {
	try {
		await cancelLeadershipBonusIfNotConverted(updated);
	} catch (e) {
		console.warn(
			"cancelLeadershipBonusIfNotConverted:",
			updated?.caseNo ?? updated?.id,
			e instanceof Error ? e.message : e,
		);
	}
}

// Base transaction input schema (without validation)
// All fields are optional to support draft saving with partial data
const optionalUuid = z.preprocess(
	(v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
	z.string().uuid().optional(),
);

const baseTransactionInput = z.object({
	marketType: z.enum(["primary", "secondary"]).optional(),
	/** `lease` is the UI rental type; `rental` kept for legacy rows/API clients */
	transactionType: z.enum(["sale", "lease", "rental"]).optional(),
	transactionDate: z.coerce.date().optional(),
	propertyData: z
		.object({
			address: z.string().optional(),
			propertyType: z.string().optional(),
			listingId: optionalUuid,
			listingTitle: z.string().optional(),
			schemeId: optionalUuid,
			salesPackage: z.string().optional(),
			rebateAmount: z.number().nonnegative().optional(),
			purchasingMethod: z.enum(["cash", "loan"]).optional(),
			sstPayBy: z.enum(["client", "landlord", "agent"]).optional(),
			sstPercent: z.number().nonnegative().optional(),
			sstBearTransactionAgent: z.number().nonnegative().optional(),
			sstBearCoBrokeAgent: z.number().nonnegative().optional(),
			earnestDeposit: z.number().nonnegative().optional(),
			securityDeposit: z.number().nonnegative().optional(),
			utilityDeposit: z.number().nonnegative().optional(),
			offerDate: z.string().optional(),
			submitDate: z.string().optional(),
			rentFrom: z.string().optional(),
			rentTo: z.string().optional(),
			rentPeriod: z.string().optional(),
			renewOptionYears: z.number().nonnegative().optional(),
			listingReferralShareType: z.enum(["percentage", "fixed"]).optional(),
			listingReferralShareValue: z.number().nonnegative().optional(),
			price: z.number().nonnegative("Price must be non-negative").optional(),
			spaPrice: z.number().nonnegative().optional(),
			nettPrice: z.number().nonnegative().optional(),
			description: z.string().optional(),
		})
		.passthrough()
		.optional(),
	projectName: z.string().optional(),
	unitNo: z.string().optional(),
	blockListingId: optionalUuid,
	bookingDate: z.coerce.date().optional(),
	representationType: z.enum(["direct", "co_broking"]).optional(),
	clientData: z
		.object({
			/** Empty allowed on draft create/update; enforced on submit in the UI */
			name: z.string().optional().default(""),
			icNo: z.string().optional(),
			email: z.string().email().optional().or(z.literal("")),
			phone: z.string().optional().default(""),
			address: z.string().optional(),
			race: z.string().optional(),
			nationality: z.string().optional(),
			gender: z.string().optional(),
			emergencyName: z.string().optional(),
			emergencyContact: z.string().optional(),
			type: z.enum(["buyer", "seller", "tenant", "landlord"]).optional(),
			source: z.string().optional(),
			notes: z.string().optional(),
			additionalPurchasers: z
				.array(
					z.object({
						name: z.string().optional().default(""),
						icNo: z.string().optional(),
						email: z.string().email().optional().or(z.literal("")),
						phone: z.string().optional().default(""),
						address: z.string().optional(),
						race: z.string().optional(),
						nationality: z.string().optional(),
						gender: z.string().optional(),
						emergencyName: z.string().optional(),
						emergencyContact: z.string().optional(),
					}),
				)
				.optional(),
			vendors: z
				.array(
					z.object({
						name: z.string().optional().default(""),
						icNo: z.string().optional(),
						email: z.string().email().optional().or(z.literal("")),
						phone: z.string().optional().default(""),
						address: z.string().optional(),
						race: z.string().optional(),
						nationality: z.string().optional(),
						gender: z.string().optional(),
						emergencyName: z.string().optional(),
						emergencyContact: z.string().optional(),
					}),
				)
				.optional(),
		})
		.optional(),
	isCoBroking: z.boolean().default(false),
	coBrokingData: z
		.object({
			agents: z
				.array(
					z.object({
						id: z.string().optional(),
						internalAgentId: z.string().optional(),
						agentName: z.string().optional(),
						agencyName: z.string().optional(),
						commissionSplit: z
							.number()
							.min(0)
							.max(100, "Commission split must be between 0-100%")
							.optional(),
						contactInfo: z.string().optional(),
						agentEmail: z.string().email().optional().or(z.literal("")),
						agentPhone: z.string().optional(),
					}),
				)
				.optional(),
			internalAgentId: z.string().optional(),
			agentName: z.string().optional(),
			agencyName: z.string().optional(),
			commissionSplit: z
				.number()
				.min(0)
				.max(100, "Commission split must be between 0-100%")
				.optional(),
			contactInfo: z.string().optional(),
			agentEmail: z.string().email().optional().or(z.literal("")),
			agentPhone: z.string().optional(),
		})
		.optional(),
	commissionType: z.enum(["percentage", "fixed"]).optional(),
	/** Drafts often send 0 before commission is locked on submit */
	commissionValue: z.number().nonnegative().optional(),
	commissionAmount: z.number().nonnegative().optional(),
	documents: z
		.array(
			z.object({
				id: z.string(),
				name: z.string(),
				type: z.string(),
				url: z.string().optional().default(""),
				uploadedAt: z.string(),
				category: z.string().optional(),
			}),
		)
		.optional(),
	notes: z.string().optional(),
	caseNo: z.string().min(1).max(32).optional(),
	/** Admin may assign the case to a specific agent; agents always use their own id. */
	agentId: z.string().min(1).optional(),
});

// Create/update are draft-friendly — co-broking completeness is enforced on submit in the UI
const createTransactionInput = baseTransactionInput.refine(
	(data: z.infer<typeof baseTransactionInput>) => {
		// Primary market transactions must be sales
		if (data.marketType === "primary") {
			return data.transactionType === "sale" || data.transactionType === undefined;
		}
		return true;
	},
	{
		message: "Primary market transactions must be sales",
		path: ["transactionType"],
	},
);

const updateTransactionInput = baseTransactionInput
	.partial()
	.extend({
		id: z.string().uuid(),
	})
	.refine(
		(data) => {
			// Primary market transactions must be sales (only validate if both fields are present)
			if (data.marketType === "primary" && data.transactionType) {
				return data.transactionType === "sale";
			}
			return true;
		},
		{
			message: "Primary market transactions must be sales",
			path: ["transactionType"],
		},
	);

const transactionIdInput = z.object({
	id: z.string().uuid(),
});

const TRANSACTION_STATUS_VALUES = [
	"draft",
	"pending",
	"verified",
	"converted",
	"cancelled",
	"revoke",
	"void",
	// legacy (mapped on write)
	"submitted",
	"under_review",
	"approved",
	"commission_released",
	"rejected",
	"completed",
] as const;

const changeStatusInput = z.object({
	id: z.string().uuid(),
	status: z.enum(TRANSACTION_STATUS_VALUES),
	reviewNotes: z.string().optional(),
	/** When true with status=pending, agent may edit the case again. */
	allowAgentEdit: z.boolean().optional(),
});

const addMessageInput = z.object({
	transactionId: z.string().uuid(),
	body: z.string().min(1).max(5000),
	messageType: z
		.enum(["remark", "edit_request", "status_note", "admin_reply"])
		.default("remark"),
	requestItem: transactionRequestItemSchema.optional(),
	attachments: z
		.array(
			z.object({
				id: z.string().uuid(),
				fileName: z.string().min(1).max(255),
				fileType: z.string().min(1),
				fileSize: z.number().nonnegative().optional(),
			}),
		)
		.max(10)
		.optional(),
});

const listTransactionsInput = z.object({
	limit: z.number().min(1).max(100).default(10),
	offset: z.number().min(0).default(0),
	status: z.enum(TRANSACTION_STATUS_VALUES).optional(),
	marketType: z.enum(["primary", "secondary"]).optional(),
	transactionType: z.enum(["sale", "lease", "rental"]).optional(),
});

const adminListTransactionsInput = z.object({
	limit: z.number().min(1).max(100).default(20),
	offset: z.number().min(0).default(0),
	search: z.string().optional(),
	caseNo: z.string().optional(),
	unitNo: z.string().optional(),
	buyerName: z.string().optional(),
	projectName: z.string().optional(),
	blockListingId: z.string().uuid().optional(),
	agentId: z.string().optional(),
	status: z.enum(TRANSACTION_STATUS_VALUES).optional(),
	marketType: z.enum(["primary", "secondary"]).optional(),
	transactionType: z.enum(["sale", "lease", "rental"]).optional(),
	pendingApprovalOnly: z.boolean().optional(),
	editRequestsOnly: z.boolean().optional(),
	/** New Project > Rejection: Verified cases whose commission finance rejected. */
	commissionRejectedOnly: z.boolean().optional(),
	dateFrom: z.coerce.date().optional(),
	dateTo: z.coerce.date().optional(),
});

function normalizeLegacyStatus(status: string | null | undefined) {
	return normalizeTransactionStatus(status);
}

function mapIncomingStatus(status: string): string {
	const n = normalizeTransactionStatus(status);
	return typeof n === "string" ? n : status;
}

/** Stable JSON for change detection (sorted keys; numeric strings as numbers). */
function stableJson(value: unknown): string {
	const norm = (v: unknown): unknown => {
		if (v === undefined || v === "") return null;
		if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
			return Number(v);
		}
		if (Array.isArray(v)) return v.map(norm);
		if (v && typeof v === "object" && !(v instanceof Date)) {
			return Object.fromEntries(
				Object.keys(v as Record<string, unknown>)
					.sort()
					.map((k) => [k, norm((v as Record<string, unknown>)[k])]),
			);
		}
		return v ?? null;
	};
	return JSON.stringify(norm(value));
}

/**
 * Does this edit change who is paid or their share? (split / co-agents / case agent)
 * Only fields present in the edit are compared.
 */
function editChangesPayoutSplit(
	current: typeof transactions.$inferSelect,
	edit: Record<string, unknown>,
): boolean {
	const fields = [
		"coBrokingData",
		"isCoBroking",
		"representationType",
		"agentId",
	] as const;
	return fields.some(
		(f) =>
			f in edit &&
			stableJson(edit[f]) !==
				stableJson((current as Record<string, unknown>)[f]),
	);
}

function sessionIsAdmin(ctx: {
	session: { user: { role?: string | null; roles?: string[] | null } };
}) {
	const u = ctx.session.user;
	return hasAdminAccess({
		role: u.role ?? undefined,
		roles: u.roles ?? undefined,
	});
}

async function resolveTransactionAgentId(
	ctx: { session: { user: { id: string; role?: string | null; roles?: string[] | null } } },
	inputAgentId?: string,
): Promise<string> {
	const isAdmin = sessionIsAdmin(ctx);
	if (isAdmin && inputAgentId?.trim()) {
		const [agent] = await db
			.select({ id: user.id })
			.from(user)
			.where(
				and(
					eq(user.id, inputAgentId),
					eq(user.isActive, true),
					inArray(user.role, ["agent", "team_lead"]),
				),
			)
			.limit(1);
		if (!agent) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Invalid transaction agent",
			});
		}
		return agent.id;
	}
	if (!isAdmin && inputAgentId && inputAgentId !== ctx.session.user.id) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Cannot create transactions for other agents",
		});
	}
	return ctx.session.user.id;
}

/** Read access: case owner or internal co-broker (admins: any). */
function transactionVisibilityCondition(
	ctx: { session: { user: { id: string; role?: string | null; roles?: string[] | null } } },
	transactionId: string,
) {
	if (sessionIsAdmin(ctx)) {
		return eq(transactions.id, transactionId);
	}
	return and(
		eq(transactions.id, transactionId),
		agentVisibleTransactionsSql(ctx.session.user.id),
	);
}

/** Write access: case owner only (admins: any). Co-brokers may view, not edit/submit. */
function transactionOwnershipCondition(
	ctx: { session: { user: { id: string; role?: string | null; roles?: string[] | null } } },
	transactionId: string,
) {
	if (sessionIsAdmin(ctx)) {
		return eq(transactions.id, transactionId);
	}
	return and(
		eq(transactions.id, transactionId),
		eq(transactions.agentId, ctx.session.user.id),
	);
}

// Enhanced commission calculation input - simplified representation type
const enhancedCommissionInput = z.object({
	propertyPrice: z.number().positive("Property price must be positive"),
	commissionType: z.enum(["percentage", "fixed"]),
	commissionValue: z.number().positive("Commission value must be positive"),
	representationType: z.enum(["direct", "co_broking"]),
	coBrokerSplitPercentage: z.number().min(0).max(100).optional().default(50),
});

export const transactionsRouter = router({
	// Create a new transaction
	create: protectedProcedure
		.input(createTransactionInput)
		.mutation(async ({ ctx, input }) => {
			try {
				const agentId = await resolveTransactionAgentId(ctx, input.agentId);
				const { agentId: _omitAgentId, documents: _omitDocs, ...transactionInput } =
					input;

				const transactionType =
					transactionInput.transactionType === "rental"
						? ("lease" as const)
						: (transactionInput.transactionType ?? "sale");

				const propertyData = transactionInput.propertyData
					? {
							...transactionInput.propertyData,
							price: transactionInput.propertyData.price ?? 0,
						}
					: undefined;

				const clientData = transactionInput.clientData
					? {
							...transactionInput.clientData,
							name: transactionInput.clientData.name ?? "",
							phone: transactionInput.clientData.phone ?? "",
						}
					: { name: "", phone: "" };

				const newTransaction = {
					...transactionInput,
					propertyData,
					clientData,
					transactionType,
					agentId,
					status: "draft" as const,
					agentEditAllowed: true,
					representationType: input.representationType ?? "direct",
					isCoBroking: input.representationType === "co_broking",
					marketType: input.marketType ?? "primary",
					transactionDate:
						input.transactionDate ?? input.bookingDate ?? new Date(),
					commissionType: input.commissionType ?? "percentage",
					commissionValue: input.commissionValue?.toString() ?? "0",
					commissionAmount: input.commissionAmount?.toString() ?? "0",
					// Documents are uploaded via documents.upload after create
					documents: [],
				};
				// New Project: total commission is always nett × rate until locked.
				const primaryAmount = unlockedPrimaryCommissionAmount(newTransaction);
				if (primaryAmount != null) newTransaction.commissionAmount = primaryAmount;

				const insertDraft = (caseNo?: string) =>
					db
						.insert(transactions)
						.values(caseNo ? { ...newTransaction, caseNo } : newTransaction)
						.returning();
				const [transaction] = newTransaction.caseNo?.trim()
					? await insertDraft()
					: await withNextCaseNumber(
							resolveCaseNumberPrefix(
								newTransaction.marketType,
								newTransaction.transactionType,
							),
							insertDraft,
						);

				void writeRecordLog({
					category: "transaction",
					action: "create",
					summary: "Created transaction draft",
					actorId: ctx.session.user.id,
					actorRole: actorRoleFromSession(ctx),
					entityType: "transaction",
					entityId: transaction.id,
					caseNo: transaction.caseNo,
					detail: [
						transaction.projectName,
						transaction.unitNo,
					]
						.filter(Boolean)
						.join(" · ") || undefined,
					metadata: {
						marketType: transaction.marketType,
						transactionType: transaction.transactionType,
						status: transaction.status,
					},
				});

				return transaction;
			} catch (e) {
				if (isTransactionsSchemaOutdatedError(e)) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message: transactionsSchemaOutdatedMessage(),
					});
				}
				throw e;
			}
		}),

	// Update an existing transaction
	update: protectedProcedure
		.input(updateTransactionInput)
		.mutation(async ({ ctx, input }) => {
			const { id, ...updateData } = input;

			// Verify the transaction belongs to the current user
			const existingTransaction = await db
				.select()
				.from(transactions)
				.where(transactionOwnershipCondition(ctx, id))
				.limit(1);

			if (existingTransaction.length === 0) {
				throw new Error("Transaction not found or access denied");
			}

			const existing = existingTransaction[0] as {
				status: string | null;
				agentEditAllowed?: boolean | null;
			};

			// Admins/super admins may update case details at any status.
			// Agents may only update details while the case is Draft.
			if (
				!sessionIsAdmin(ctx) &&
				!agentCanEditTransaction(existing.status, existing.agentEditAllowed)
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message:
						"This transaction is locked. Submit a request to admin for amendments.",
				});
			}

			// Convert number fields to strings for decimal columns
			const processedUpdateData: Record<string, unknown> = {
				...updateData,
				updatedAt: new Date(),
			};

			if (updateData.representationType !== undefined) {
				processedUpdateData.isCoBroking =
					updateData.representationType === "co_broking";
			}

			// Ensure commission fields are strings
			if (updateData.commissionValue !== undefined) {
				processedUpdateData.commissionValue =
					updateData.commissionValue.toString();
			}
			if (updateData.commissionAmount !== undefined) {
				processedUpdateData.commissionAmount =
					updateData.commissionAmount.toString();
			}

			const current = existingTransaction[0];
			const draftPrefix = resolveCaseNumberPrefix(
				updateData.marketType ?? current.marketType ?? "secondary",
				updateData.transactionType ?? current.transactionType ?? "sale",
			);
			const assignCaseNo =
				normalizeTransactionStatus(current.status) === "draft" &&
				!updateData.caseNo?.trim() &&
				draftNeedsCaseNumber(current.caseNo, draftPrefix);

			// New Project price changed after the commission was locked: recalculate
			// the commission from the new nett price (Lily, P001007, 15 Dec 2026).
			const pricePatch = await recalcPrimaryCommissionAfterPriceEdit({
				...current,
				...processedUpdateData,
			} as typeof transactions.$inferSelect);
			const nettPriceChanged =
				pricePatch != null && "commissionAmount" in pricePatch;
			if (pricePatch) Object.assign(processedUpdateData, pricePatch);
			// New Project not locked yet: keep total commission = nett × rate, so an
			// old figure from the form is never saved (Lily, P001042, 23 Dec 2026).
			let unlockedAmountFixed = false;
			if (!nettPriceChanged) {
				const primaryAmount = unlockedPrimaryCommissionAmount({
					...current,
					...processedUpdateData,
				} as typeof transactions.$inferSelect);
				if (primaryAmount != null) {
					unlockedAmountFixed =
						Math.abs(Number(primaryAmount) - Number(current.commissionAmount ?? 0)) >
						0.004;
					processedUpdateData.commissionAmount = primaryAmount;
				}
			}

			// Admin changes the split or the price on a Converted New Project case:
			// update its payouts in place and recalculate the leadership bonus
			// (Elson, 14 Dec 2026). Refused before saving if it would change commission
			// already paid/released. New Project payouts exist only once Converted
			// (Elson, 17 Dec 2026).
			const mergedForPayouts = {
				...current,
				...processedUpdateData,
			} as typeof transactions.$inferSelect;
			// New Project only: Subsale/Rental payouts come from amounts locked at
			// submission, not from the split, so they are not re-synced here.
			const resyncPayouts =
				sessionIsAdmin(ctx) &&
				mergedForPayouts.marketType === "primary" &&
				String(normalizeTransactionStatus(mergedForPayouts.status)) ===
					"converted" &&
				(nettPriceChanged ||
					editChangesPayoutSplit(current, processedUpdateData) ||
					(await caseHasOnlyDeadPayouts(id)));
			if (resyncPayouts) {
				const preview = await planPayoutSyncForCaseEdit(mergedForPayouts);
				if (preview && preview.blocked.length > 0) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: payoutSyncBlockedMessage(preview),
					});
				}
			}

			try {
				const runUpdate = (caseNo?: string) =>
					db
						.update(transactions)
						.set(caseNo ? { ...processedUpdateData, caseNo } : processedUpdateData)
						.where(eq(transactions.id, id))
						.returning();
				const [updatedTransaction] = assignCaseNo
					? await withNextCaseNumber(draftPrefix, runUpdate)
					: await runUpdate();

				if (resyncPayouts && updatedTransaction) {
					try {
						const sync = await planPayoutSyncForCaseEdit(updatedTransaction);
						if (sync) {
							const r = await applyPayoutSyncForCaseEdit({
								tx: updatedTransaction,
								sync,
								adminId: ctx.session.user.id,
							});
							if (r.updated + r.added + r.voided > 0) {
								void writeRecordLog({
									category: "transaction",
									action: "payouts_recalculated",
									summary: "Commission payouts recalculated after case edit",
									actorId: ctx.session.user.id,
									actorRole: actorRoleFromSession(ctx),
									entityType: "transaction",
									entityId: id,
									caseNo: updatedTransaction.caseNo ?? null,
									detail: `Updated ${r.updated}, added ${r.added}, voided ${r.voided} payout row(s); leadership bonus recalculated`,
								});
							}
						}
					} catch (syncError) {
						console.warn(
							"[update] payout recalculation failed:",
							updatedTransaction.caseNo ?? id,
							syncError instanceof Error ? syncError.message : syncError,
						);
						throw new TRPCError({
							code: "INTERNAL_SERVER_ERROR",
							message:
								"The case was saved, but its commission payouts could not be recalculated. Please check the payouts for this case.",
						});
					}
				}

				if ((nettPriceChanged || unlockedAmountFixed) && updatedTransaction) {
					const before = Number(current.commissionAmount ?? 0);
					const after = Number(updatedTransaction.commissionAmount ?? 0);
					void writeRecordLog({
						category: "transaction",
						action: "commission_recalculated",
						summary: "Commission recalculated after nett price change",
						actorId: ctx.session.user.id,
						actorRole: actorRoleFromSession(ctx),
						entityType: "transaction",
						entityId: id,
						caseNo: updatedTransaction.caseNo ?? null,
						detail: `Total commission RM ${before.toFixed(2)} → RM ${after.toFixed(2)}`,
					});
				}

				const priorStatus = normalizeTransactionStatus(existing.status);
				const isDraftSave = priorStatus === "draft";
				const caseLabel =
					updatedTransaction.caseNo?.trim() ||
					existingTransaction[0]?.caseNo?.trim() ||
					id.slice(0, 8);

				void writeRecordLog({
					category: "transaction",
					action: isDraftSave ? "save_draft" : "update",
					summary: isDraftSave
						? "Saved transaction draft"
						: "Updated transaction case",
					actorId: ctx.session.user.id,
					actorRole: actorRoleFromSession(ctx),
					entityType: "transaction",
					entityId: id,
					caseNo: updatedTransaction.caseNo ?? existingTransaction[0]?.caseNo,
					detail: `Case ${caseLabel}`,
					metadata: {
						status: updatedTransaction.status,
						priorStatus: existing.status,
					},
				});

				return updatedTransaction;
			} catch (e) {
				if (isTransactionsSchemaOutdatedError(e)) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message: transactionsSchemaOutdatedMessage(),
					});
				}
				throw e;
			}
		}),

	// Get a transaction by ID (owner or internal co-broker)
	getById: protectedProcedure
		.input(transactionIdInput)
		.query(async ({ ctx, input }) => {
			try {
				const [transaction] = await db
					.select()
					.from(transactions)
					.where(transactionVisibilityCondition(ctx, input.id))
					.limit(1);

				if (!transaction) {
					throw new Error("Transaction not found or access denied");
				}

				const share = resolveViewerCommission({
					viewerId: ctx.session.user.id,
					agentId: transaction.agentId,
					commissionAmount: transaction.commissionAmount,
					coBrokingData: transaction.coBrokingData,
					commissionBreakdown: transaction.commissionBreakdown,
				});
				const coAgentDirectory = await resolveCoAgentDirectory(
					transaction.coBrokingData,
				);

				return {
					...transaction,
					viewerRole: share.viewerRole,
					myCommissionAmount: share.myCommissionAmount,
					coAgentDirectory,
				};
			} catch (e) {
				if (isTransactionsSchemaOutdatedError(e)) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message: transactionsSchemaOutdatedMessage(),
					});
				}
				throw e;
			}
		}),

	/**
	 * Secondary market eForms (Letter of Appointment / Letter of Offer).
	 * Official Devots letterhead from client pack 30.10.2026. Print → Save as PDF.
	 */
	generateLetterheadForm: protectedProcedure
		.input(
			transactionIdInput.extend({
				formType: z
					.enum(["letter_of_appointment", "letter_of_offer", "summary"])
					.default("letter_of_appointment"),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const [transaction] = await db
				.select({ id: transactions.id })
				.from(transactions)
				.where(transactionVisibilityCondition(ctx, input.id))
				.limit(1);

			if (!transaction) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Transaction not found or access denied",
				});
			}

			try {
				return await generateSecondaryTransactionFormHtml(
					input.id,
					input.formType,
				);
			} catch (e) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						e instanceof Error ? e.message : "Failed to generate eForm",
				});
			}
		}),

	// List transactions for the current user (owner + internal co-broker cases)
	list: protectedProcedure
		.input(listTransactionsInput)
		.query(async ({ ctx, input }) => {
			const viewerId = ctx.session.user.id;
			const conditions = [agentVisibleTransactionsSql(viewerId)];

			if (input.status) {
				conditions.push(eq(transactions.status, input.status));
			}
			if (input.marketType) {
				conditions.push(eq(transactions.marketType, input.marketType));
			}
			if (input.transactionType) {
				if (input.transactionType === "rental") {
					conditions.push(
						inArray(transactions.transactionType, ["rental", "lease"]),
					);
				} else {
					conditions.push(
						eq(transactions.transactionType, input.transactionType),
					);
				}
			}

			try {
				// Fixed Case No sequence (latest first). Do not sort by updatedAt —
				// edits must not move a case from its creation/sequence position.
				const transactionList = await db
					.select({
						id: transactions.id,
						caseNo: transactions.caseNo,
						agentId: transactions.agentId,
						marketType: transactions.marketType,
						transactionType: transactions.transactionType,
						transactionDate: transactions.transactionDate,
						bookingDate: transactions.bookingDate,
						projectName: transactions.projectName,
						unitNo: transactions.unitNo,
						propertyData: transactions.propertyData,
						clientData: transactions.clientData,
						isCoBroking: transactions.isCoBroking,
						coBrokingData: transactions.coBrokingData,
						commissionType: transactions.commissionType,
						commissionValue: transactions.commissionValue,
						commissionAmount: transactions.commissionAmount,
						commissionBreakdown: transactions.commissionBreakdown,
						status: transactions.status,
						agentEditAllowed: transactions.agentEditAllowed,
						pendingEditRequest: transactions.pendingEditRequest,
						submittedAt: transactions.submittedAt,
						reviewedAt: transactions.reviewedAt,
						convertedAt: transactions.convertedAt,
						createdAt: transactions.createdAt,
						updatedAt: transactions.updatedAt,
					})
					.from(transactions)
					.where(and(...conditions))
					.orderBy(
						sql`${transactions.caseNo} DESC NULLS LAST`,
						desc(transactions.createdAt),
					)
					.limit(input.limit)
					.offset(input.offset);

				const [{ count }] = await db
					.select({ count: sql<number>`count(*)` })
					.from(transactions)
					.where(and(...conditions));

				return {
					transactions: transactionList.map((t) => {
						const share = resolveViewerCommission({
							viewerId,
							agentId: t.agentId,
							commissionAmount: t.commissionAmount,
							coBrokingData: t.coBrokingData,
							commissionBreakdown: t.commissionBreakdown,
						});
						const { commissionBreakdown: _omitBreakdown, ...rest } = t;
						return {
							...rest,
							status: normalizeLegacyStatus(t.status),
							viewerRole: share.viewerRole,
							myCommissionAmount: share.myCommissionAmount,
						};
					}),
					total: count,
					hasMore: input.offset + input.limit < count,
				};
			} catch (e) {
				if (isTransactionsSchemaOutdatedError(e)) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message: transactionsSchemaOutdatedMessage(),
					});
				}
				throw e;
			}
		}),

	// Admin: list transactions across all agents with filters/search
	adminList: adminProcedure
		.input(adminListTransactionsInput)
		.query(async ({ input }) => {
			const conditions: any[] = [];

			if (input.marketType) {
				conditions.push(eq(transactions.marketType, input.marketType));
			}
			if (input.transactionType) {
				if (input.transactionType === "rental") {
					conditions.push(
						inArray(transactions.transactionType, ["rental", "lease"]),
					);
				} else {
					conditions.push(eq(transactions.transactionType, input.transactionType));
				}
			}
			if (input.pendingApprovalOnly) {
				conditions.push(
					inArray(transactions.status, [
						"pending",
						"submitted",
						"under_review",
					]),
				);
			}
			if (input.editRequestsOnly) {
				conditions.push(eq(transactions.pendingEditRequest, true));
			}
			if (input.commissionRejectedOnly) {
				conditions.push(
					sql`${transactions.commissionRejectedAt} is not null`,
					inArray(transactions.status, dbStatusesForCanonicalFilter("verified")),
				);
			}

			if (input.status) {
				conditions.push(
					inArray(transactions.status, dbStatusesForCanonicalFilter(input.status)),
				);
			}
			if (input.projectName)
				conditions.push(eq(transactions.projectName, input.projectName));
			if (input.blockListingId)
				conditions.push(eq(transactions.blockListingId, input.blockListingId));
			if (input.agentId) conditions.push(eq(transactions.agentId, input.agentId));

			if (input.caseNo) {
				const q = `%${input.caseNo.toLowerCase()}%`;
				conditions.push(sql`lower(${transactions.caseNo}) like ${q}`);
			}
			if (input.unitNo) {
				const q = `%${input.unitNo.toLowerCase()}%`;
				conditions.push(sql`lower(${transactions.unitNo}) like ${q}`);
			}
			if (input.buyerName) {
				const q = `%${input.buyerName.toLowerCase()}%`;
				conditions.push(sql`lower(${transactions.clientData}::text) like ${q}`);
			}

			if (input.search) {
				const q = `%${input.search.toLowerCase()}%`;
				conditions.push(
					sql`(lower(${transactions.caseNo}) like ${q} or lower(${transactions.unitNo}) like ${q} or lower(${transactions.projectName}) like ${q} or lower(${transactions.clientData}::text) like ${q} or lower(${user.name}) like ${q})`,
				);
			}

			if (input.dateFrom)
				conditions.push(sql`${transactions.bookingDate} >= ${input.dateFrom}`);
			if (input.dateTo)
				conditions.push(sql`${transactions.bookingDate} <= ${input.dateTo}`);

			const whereClause = conditions.length ? and(...conditions) : undefined;

			// Fixed Case No sequence (latest first). Do not sort by updatedAt —
			// edits must not move a case from its creation/sequence position.
			const rows = await db
				.select({
					id: transactions.id,
					caseNo: transactions.caseNo,
					agentId: transactions.agentId,
					marketType: transactions.marketType,
					transactionType: transactions.transactionType,
					transactionDate: transactions.transactionDate,
					bookingDate: transactions.bookingDate,
					projectName: transactions.projectName,
					unitNo: transactions.unitNo,
					propertyData: transactions.propertyData,
					clientData: transactions.clientData,
					isCoBroking: transactions.isCoBroking,
					coBrokingData: transactions.coBrokingData,
					commissionType: transactions.commissionType,
					commissionValue: transactions.commissionValue,
					commissionAmount: transactions.commissionAmount,
					status: transactions.status,
					agentEditAllowed: transactions.agentEditAllowed,
					pendingEditRequest: transactions.pendingEditRequest,
					requestItem: transactions.requestItem,
					requestSubmittedAt: transactions.requestSubmittedAt,
					submittedAt: transactions.submittedAt,
					reviewedAt: transactions.reviewedAt,
					convertedAt: transactions.convertedAt,
					commissionRejectedAt: transactions.commissionRejectedAt,
					commissionRejectedBy: transactions.commissionRejectedBy,
					commissionRejectNote: transactions.commissionRejectNote,
					createdAt: transactions.createdAt,
					updatedAt: transactions.updatedAt,
					agentName: user.name,
					agentNickName: user.nickName,
					agentCode: user.agentCode,
				})
				.from(transactions)
				.leftJoin(user, eq(transactions.agentId, user.id))
				.where(whereClause)
				.orderBy(
					sql`${transactions.caseNo} DESC NULLS LAST`,
					desc(transactions.createdAt),
				)
				.limit(input.limit)
				.offset(input.offset);

			const [{ count }] = await db
				.select({ count: sql<number>`count(*)` })
				.from(transactions)
				.leftJoin(user, eq(transactions.agentId, user.id))
				.where(whereClause);

			const coAgentIds = [
				...new Set([
					...rows
						.map((r) => {
							const co = r.coBrokingData as
								| { internalAgentId?: string }
								| null;
							return co?.internalAgentId;
						})
						.filter((id): id is string => Boolean(id)),
					// Admin who rejected the commission (New Project > Rejection).
					...rows
						.map((r) => r.commissionRejectedBy)
						.filter((id): id is string => Boolean(id)),
				]),
			];

			const coAgents =
				coAgentIds.length > 0
					? await db
							.select({
								id: user.id,
								name: user.name,
								nickName: user.nickName,
								agentCode: user.agentCode,
							})
							.from(user)
							.where(inArray(user.id, coAgentIds))
					: [];

			const coAgentMap = new Map(coAgents.map((a) => [a.id, a]));

			return {
				transactions: rows.map((r) => {
					const co = r.coBrokingData as
						| {
								internalAgentId?: string;
								agentName?: string;
								commissionSplit?: number;
								agents?: Array<{ commissionSplit?: number }>;
						  }
						| null;
					const coAgent = co?.internalAgentId
						? coAgentMap.get(co.internalAgentId)
						: null;
					const coSplit =
						co?.agents && co.agents.length > 0
							? co.agents.reduce(
									(s, a) => s + (Number(a.commissionSplit) || 0),
									0,
								)
							: Number(co?.commissionSplit) || 0;
					const { agentName, agentNickName, agentCode, ...tx } = r;
					return {
						...tx,
						status: normalizeLegacyStatus(tx.status),
						agentName,
						agentNickName,
						agentCode,
						agentSharePercent: Math.max(0, 100 - coSplit),
						coAgentName: coAgent?.name ?? co?.agentName ?? null,
						coAgentNickName: coAgent?.nickName ?? null,
						coAgentCode: coAgent?.agentCode ?? null,
						coAgentSharePercent: coSplit > 0 ? coSplit : null,
						commissionRejectedByName: tx.commissionRejectedBy
							? (coAgentMap.get(tx.commissionRejectedBy)?.name ?? null)
							: null,
					};
				}),
				total: count,
				hasMore: input.offset + input.limit < count,
			};
		}),

	/** Admin read-only access to any transaction (for approvals / support). */
	adminGetById: adminProcedure
		.input(transactionIdInput)
		.query(async ({ input }) => {
			try {
				const [row] = await db
					.select()
					.from(transactions)
					.where(eq(transactions.id, input.id))
					.limit(1);

				if (!row) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "Transaction not found",
					});
				}

				const coAgentDirectory = await resolveCoAgentDirectory(row.coBrokingData);

				return {
					...row,
					status: normalizeLegacyStatus(row.status),
					coAgentDirectory,
				};
			} catch (e) {
				if (isTransactionsSchemaOutdatedError(e)) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message: transactionsSchemaOutdatedMessage(),
					});
				}
				throw e;
			}
		}),

	// Submit transaction for review
	submit: protectedProcedure
		.input(transactionIdInput)
		.mutation(async ({ ctx, input }) => {
			// Verify the transaction belongs to the current user and is submittable
			const [existingTransaction] = await db
				.select()
				.from(transactions)
				.where(transactionOwnershipCondition(ctx, input.id))
				.limit(1);

			if (!existingTransaction) {
				throw new Error("Transaction not found or access denied");
			}

			const txRow = existingTransaction as {
				status: string | null;
				agentEditAllowed?: boolean | null;
			};
			const normalizedStatus = normalizeTransactionStatus(txRow.status);
			// Agents may only submit from Draft. Admins update via admin flows.
			const canSubmit = normalizedStatus === "draft";

			if (!canSubmit) {
				throw new Error(
					"Transaction already submitted or locked for editing",
				);
			}

			// Lock commission at submission (primary = scheme 100%, secondary = tier split)
			let schemePatch: Record<string, unknown> = {};
			try {
				schemePatch = await lockCommissionOnSubmit(
					existingTransaction as typeof transactions.$inferSelect,
					existingTransaction.agentId,
				);
			} catch {
				// If commission tables aren't migrated yet, submission should still work.
			}

			const prefix = resolveCaseNumberPrefix(
				existingTransaction.marketType ?? "secondary",
				existingTransaction.transactionType ?? "sale",
			);
			const runSubmit = (caseNo?: string) =>
				db
					.update(transactions)
					.set({
						status: "pending",
						submittedAt: new Date(),
						agentEditAllowed: false,
						...(caseNo ? { caseNo } : {}),
						...schemePatch,
						updatedAt: new Date(),
					})
					.where(eq(transactions.id, input.id))
					.returning();
			const [updatedTransaction] = draftNeedsCaseNumber(
				existingTransaction.caseNo,
				prefix,
			)
				? await withNextCaseNumber(prefix, runSubmit)
				: await runSubmit();
			const caseNo = updatedTransaction?.caseNo ?? existingTransaction.caseNo;

			void writeRecordLog({
				category: "transaction",
				action: "submit",
				summary: "Submitted transaction for review",
				actorId: ctx.session.user.id,
				actorRole: actorRoleFromSession(ctx),
				entityType: "transaction",
				entityId: input.id,
				caseNo,
				detail: `Case ${caseNo}`,
				metadata: { status: "pending" },
			});

			return updatedTransaction;
		}),

	// Change transaction status (admin)
	adminChangeStatus: adminProcedure
		.input(changeStatusInput)
		.mutation(async ({ ctx, input }) => {
			const mappedStatus = mapIncomingStatus(input.status) as (typeof TRANSACTION_STATUS_VALUES)[number];

			const [existing] = await db
				.select({
					convertedAt: transactions.convertedAt,
					caseNo: transactions.caseNo,
					marketType: transactions.marketType,
					transactionType: transactions.transactionType,
				})
				.from(transactions)
				.where(eq(transactions.id, input.id))
				.limit(1);

			if (!existing) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Transaction not found",
				});
			}

			const patch: Record<string, unknown> = {
				status: mappedStatus,
				reviewedAt: new Date(),
				reviewedBy: ctx.session.user.id,
				reviewNotes: input.reviewNotes,
				updatedAt: new Date(),
			};

			if (mappedStatus === "converted" && !existing.convertedAt) {
				patch.convertedAt = new Date();
			}
			// Converted again after a commission rejection: it leaves the Rejection list.
			if (mappedStatus === "converted") {
				Object.assign(patch, CLEAR_COMMISSION_REJECTION);
			}

			if (input.allowAgentEdit !== undefined) {
				patch.agentEditAllowed = input.allowAgentEdit;
			} else if (mappedStatus === "pending") {
				patch.agentEditAllowed = false;
			} else if (mappedStatus === "draft") {
				patch.agentEditAllowed = true;
			}

			const [updatedTransaction] = await updateStatusWithCaseNo(
				input.id,
				existing,
				patch,
			);

			if (!updatedTransaction) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Transaction not found",
				});
			}

			await recordPayoutsIfVerified(updatedTransaction);
			await recallPayoutsIfRevoked(updatedTransaction, {
				id: ctx.session.user.id,
				name: ctx.session.user.name,
			});
			await cancelBonusIfNotConverted(updatedTransaction);
			return updatedTransaction;
		}),

	// Legacy alias
	changeStatus: adminProcedure
		.input(changeStatusInput)
		.mutation(async ({ ctx, input }) => {
			const mappedStatus = mapIncomingStatus(input.status) as (typeof TRANSACTION_STATUS_VALUES)[number];

			const [existing] = await db
				.select({
					convertedAt: transactions.convertedAt,
					caseNo: transactions.caseNo,
					marketType: transactions.marketType,
					transactionType: transactions.transactionType,
				})
				.from(transactions)
				.where(eq(transactions.id, input.id))
				.limit(1);

			if (!existing) {
				throw new Error("Transaction not found");
			}

			const patch: Record<string, unknown> = {
				status: mappedStatus,
				reviewedAt: new Date(),
				reviewedBy: ctx.session.user.id,
				reviewNotes: input.reviewNotes,
				updatedAt: new Date(),
				...(input.allowAgentEdit !== undefined
					? { agentEditAllowed: input.allowAgentEdit }
					: {}),
			};

			if (mappedStatus === "converted" && !existing.convertedAt) {
				patch.convertedAt = new Date();
			}
			// Converted again after a commission rejection: it leaves the Rejection list.
			if (mappedStatus === "converted") {
				Object.assign(patch, CLEAR_COMMISSION_REJECTION);
			}

			const [updatedTransaction] = await updateStatusWithCaseNo(
				input.id,
				existing,
				patch,
			);

			if (!updatedTransaction) {
				throw new Error("Transaction not found");
			}

			await recordPayoutsIfVerified(updatedTransaction);
			await recallPayoutsIfRevoked(updatedTransaction, {
				id: ctx.session.user.id,
				name: ctx.session.user.name,
			});
			await cancelBonusIfNotConverted(updatedTransaction);
			return updatedTransaction;
		}),

	adminUpdate: adminProcedure
		.input(baseTransactionInput.partial().extend({ id: z.string().uuid() }))
		.mutation(async ({ ctx, input }) => {
			const { id, ...updateData } = input;
			if (updateData.caseNo) {
				const [duplicate] = await db
					.select({ id: transactions.id })
					.from(transactions)
					.where(eq(transactions.caseNo, updateData.caseNo))
					.limit(1);
				if (duplicate && duplicate.id !== id) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Case number is already in use",
					});
				}
			}
			const processedUpdateData: Record<string, unknown> = {
				...updateData,
				updatedAt: new Date(),
			};
			if (updateData.commissionValue !== undefined) {
				processedUpdateData.commissionValue =
					updateData.commissionValue.toString();
			}
			if (updateData.commissionAmount !== undefined) {
				processedUpdateData.commissionAmount =
					updateData.commissionAmount.toString();
			}
			if (updateData.representationType !== undefined) {
				processedUpdateData.isCoBroking =
					updateData.representationType === "co_broking";
			}
			const [updated] = await db
				.update(transactions)
				.set(processedUpdateData)
				.where(eq(transactions.id, id))
				.returning();
			if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });

			void writeRecordLog({
				category: "transaction",
				action: "update",
				summary: "Updated transaction case",
				actorId: ctx.session.user.id,
				actorRole: actorRoleFromSession(ctx),
				entityType: "transaction",
				entityId: id,
				caseNo: updated.caseNo,
				detail: updated.caseNo ? `Case ${updated.caseNo}` : undefined,
				metadata: { status: updated.status, via: "adminUpdate" },
			});

			return updated;
		}),

	listMessages: protectedProcedure
		.input(transactionIdInput)
		.query(async ({ ctx, input }) => {
			const sessionUser = ctx.session.user as typeof ctx.session.user & {
				role?: string;
				roles?: string[];
			};
			await assertCanAccessTransactionMessages(
				input.id,
				ctx.session.user.id,
				sessionUser.role,
				sessionUser.roles,
			);
			return await listTransactionMessages(input.id);
		}),

	addMessage: protectedProcedure
		.input(addMessageInput)
		.mutation(async ({ ctx, input }) => {
			const sessionUser = ctx.session.user as typeof ctx.session.user & {
				role?: string;
				roles?: string[];
			};
			await assertCanAccessTransactionMessages(
				input.transactionId,
				ctx.session.user.id,
				sessionUser.role,
				sessionUser.roles,
			);
			const isAdmin = hasAdminAccess({
				role: sessionUser.role,
				roles: sessionUser.roles,
			});
			const [txRow] = await db
				.select({ agentId: transactions.agentId })
				.from(transactions)
				.where(eq(transactions.id, input.transactionId))
				.limit(1);

			if (!txRow) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Transaction not found",
				});
			}

			const isTransactionAgent = txRow.agentId === ctx.session.user.id;
			const isEditRequest = input.messageType === "edit_request";

			const authorRole =
				isTransactionAgent && isEditRequest
					? "agent"
					: isAdmin
						? "admin"
						: "agent";

			if (!isAdmin && input.messageType === "admin_reply") {
				throw new TRPCError({ code: "FORBIDDEN", message: "Not allowed" });
			}

			if (isEditRequest && !input.requestItem) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Request item is required for edit requests",
				});
			}

			if (
				isEditRequest &&
				isTransactionAgent &&
				!isAdmin &&
				input.requestItem === "add_document" &&
				(!input.attachments || input.attachments.length === 0)
			) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Please upload at least one document for Add Document requests",
				});
			}

			if (
				isEditRequest &&
				isAdmin &&
				input.requestItem !== "converted_case" &&
				input.requestItem !== "cancel_case"
			) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Admin requests support Converted Case and Cancel Case only",
				});
			}

			const message = await addTransactionMessage({
				transactionId: input.transactionId,
				authorId: ctx.session.user.id,
				authorRole,
				body: input.body,
				messageType: input.messageType,
				attachments: input.attachments,
			});

			// Queue for Approval Requests when agent or admin submits an edit request.
			if (isEditRequest && input.requestItem) {
				try {
					await db
						.update(transactions)
						.set({
							pendingEditRequest: true,
							requestItem: input.requestItem,
							requestSubmittedAt: new Date(),
							updatedAt: new Date(),
						})
						.where(eq(transactions.id, input.transactionId));
				} catch (err) {
					if (isTransactionsSchemaOutdatedError(err)) {
						throw new TRPCError({
							code: "PRECONDITION_FAILED",
							message: transactionsSchemaOutdatedMessage(),
						});
					}
					throw err;
				}
			}

			return message;
		}),

	// Delete a transaction (only if in draft status)
	delete: protectedProcedure
		.input(transactionIdInput)
		.mutation(async ({ ctx, input }) => {
			// Verify the transaction belongs to the current user and is in draft status
			const [existingTransaction] = await db
				.select()
				.from(transactions)
				.where(
					and(
						transactionOwnershipCondition(ctx, input.id),
						eq(transactions.status, "draft"),
					),
				)
				.limit(1);

			if (!existingTransaction) {
				throw new Error(
					"Transaction not found, access denied, or cannot be deleted",
				);
			}

			await db.delete(transactions).where(eq(transactions.id, input.id));

			return { success: true };
		}),

	/**
	 * Admin / super admin: permanently delete a case that was never approved
	 * (Draft, Pending, Cancelled). Not recoverable; case number may be reused.
	 */
	adminDelete: adminProcedure
		.input(
			z.object({
				id: z.string().uuid(),
				confirmCaseNo: z.string().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const [existing] = await db
				.select({
					id: transactions.id,
					caseNo: transactions.caseNo,
					status: transactions.status,
					marketType: transactions.marketType,
					transactionType: transactions.transactionType,
					agentId: transactions.agentId,
					projectName: transactions.projectName,
					unitNo: transactions.unitNo,
				})
				.from(transactions)
				.where(eq(transactions.id, input.id))
				.limit(1);

			if (!existing) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Case not found",
				});
			}

			if (
				existing.caseNo &&
				input.confirmCaseNo !== undefined &&
				input.confirmCaseNo.trim().toUpperCase() !== existing.caseNo.toUpperCase()
			) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Case number does not match",
				});
			}

			if (!adminCanDeleteTransaction(existing.status)) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `${formatTransactionStatusLabel(existing.status)} cases cannot be deleted. Only Draft, Pending or Cancel cases can be deleted.`,
				});
			}

			const [paidPayout] = await db
				.select({ id: commissionPayouts.id })
				.from(commissionPayouts)
				.where(
					and(
						eq(commissionPayouts.transactionId, input.id),
						inArray(commissionPayouts.status, ["released", "paid"]),
					),
				)
				.limit(1);
			const [paidBonus] = await db
				.select({ id: leadershipBonusPayments.id })
				.from(leadershipBonusPayments)
				.where(
					and(
						eq(leadershipBonusPayments.transactionId, input.id),
						eq(leadershipBonusPayments.status, "paid"),
					),
				)
				.limit(1);
			if (paidPayout || paidBonus) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "This case has commission already released or paid and cannot be deleted.",
				});
			}

			const docs = await db
				.select({ storagePath: transactionDocuments.storagePath })
				.from(transactionDocuments)
				.where(eq(transactionDocuments.transactionId, input.id));
			const storagePaths = docs
				.map((d) => d.storagePath)
				.filter((p): p is string => Boolean(p));

			// Documents, messages, payouts and approvals cascade via FK; these two have no FK.
			await db.transaction(async (tx) => {
				await tx
					.delete(leadershipBonusPayments)
					.where(eq(leadershipBonusPayments.transactionId, input.id));
				await tx
					.delete(commissionAuditLog)
					.where(eq(commissionAuditLog.transactionId, input.id));
				await tx.delete(transactions).where(eq(transactions.id, input.id));
			});

			if (storagePaths.length > 0 && supabaseAdmin) {
				const { error } = await supabaseAdmin.storage
					.from("transaction-documents")
					.remove(storagePaths);
				if (error) {
					console.warn(
						"[adminDelete] storage cleanup failed:",
						existing.caseNo ?? existing.id,
						error.message,
					);
				}
			}

			void writeRecordLog({
				category: "transaction",
				action: "delete",
				summary: "Permanently deleted transaction case",
				actorId: ctx.session.user.id,
				actorRole: actorRoleFromSession(ctx),
				entityType: "transaction",
				entityId: existing.id,
				caseNo: existing.caseNo,
				detail: existing.caseNo ? `Case ${existing.caseNo}` : undefined,
				metadata: {
					status: existing.status,
					marketType: existing.marketType,
					transactionType: existing.transactionType,
					agentId: existing.agentId,
					projectName: existing.projectName,
					unitNo: existing.unitNo,
					documentsRemoved: storagePaths.length,
				},
			});

			return { success: true, caseNo: existing.caseNo };
		}),

	// Calculate enhanced commission with agent tier
	calculateEnhancedCommission: protectedProcedure
		.input(enhancedCommissionInput)
		.query(async ({ ctx, input }) => {
			// Get user's tier information from enhanced session
			const userSession = ctx.session.user as typeof ctx.session.user & {
				agentTier?: string;
				companyCommissionSplit?: number;
			};
			type AgentTier = import("../models/auth").AgentTier;
			const agentTier: AgentTier =
				(userSession.agentTier as AgentTier) || "advisor";
			const companyCommissionSplit = userSession.companyCommissionSplit ?? 70;

			// Calculate commission rate
			let commissionRate: number;
			if (input.commissionType === "percentage") {
				commissionRate = input.commissionValue;
			} else {
				// Convert fixed amount to percentage
				commissionRate = (input.commissionValue / input.propertyPrice) * 100;
			}

			const breakdown = calculateEnhancedCommission(
				input.propertyPrice,
				commissionRate,
				input.representationType,
				agentTier,
				companyCommissionSplit,
				input.coBrokerSplitPercentage,
			);

			return {
				...breakdown,
				commissionType: input.commissionType,
				commissionValue: input.commissionValue,
				agentInfo: {
					tier: agentTier,
					commissionSplit: companyCommissionSplit,
				},
			};
		}),

	// Create transaction with enhanced commission calculation
	createWithEnhancedCommission: protectedProcedure
		.input(
			baseTransactionInput
				.extend({
					representationType: z
						.enum(["direct", "co_broking"])
						.default("direct"),
					coBrokerSplitPercentage: z
						.number()
						.min(0)
						.max(100)
						.optional()
						.default(50),
				})
				.refine(
					(data: z.infer<typeof baseTransactionInput>) => {
						// Primary market transactions must be sales
						if (data.marketType === "primary") {
							return data.transactionType === "sale";
						}
						return true;
					},
					{
						message: "Primary market transactions must be sales",
						path: ["transactionType"],
					},
				),
		)
		.mutation(async ({ ctx, input }) => {
			// Get user's tier information
			const userSession = ctx.session.user as typeof ctx.session.user & {
				agentTier?: string;
				companyCommissionSplit?: number;
			};
			type AgentTier = import("../models/auth").AgentTier;
			const agentTier: AgentTier =
				(userSession.agentTier as AgentTier) || "advisor";
			const companyCommissionSplit = userSession.companyCommissionSplit ?? 70;

			// Calculate enhanced commission
			let commissionRate: number;
			const commissionValue = input.commissionValue ?? 0;
			if (input.commissionType === "percentage") {
				commissionRate = commissionValue;
			} else {
				commissionRate =
					(commissionValue / (input.propertyData?.price || 1)) * 100;
			}

			const commissionBreakdown = calculateEnhancedCommission(
				input.propertyData?.price || 0,
				commissionRate,
				input.representationType,
				agentTier,
				companyCommissionSplit,
				input.coBrokerSplitPercentage,
			);

			// Draft propertyData may omit price; DB jsonb type requires number.
			const propertyData = input.propertyData
				? {
						...input.propertyData,
						price: input.propertyData.price ?? 0,
					}
				: undefined;

			const newTransaction = {
				...input,
				propertyData,
				agentId: ctx.session.user.id,
				status: "draft" as const,
				commissionValue: commissionValue.toString(),
				commissionAmount: commissionBreakdown.totalCommission.toString(),
				marketType: input.marketType ?? "secondary",
				transactionType: input.transactionType ?? "sale",
				transactionDate: input.transactionDate ?? new Date(),
				commissionType: input.commissionType ?? "percentage",
			};

			const insertDraft = (caseNo?: string) =>
				db
					.insert(transactions)
					.values(caseNo ? { ...newTransaction, caseNo } : newTransaction)
					.returning();
			const [transaction] = newTransaction.caseNo?.trim()
				? await insertDraft()
				: await withNextCaseNumber(
						resolveCaseNumberPrefix(
							newTransaction.marketType,
							newTransaction.transactionType,
						),
						insertDraft,
					);

			// Log commission calculation for audit
			await logCommissionAudit(
				transaction.id,
				ctx.session.user.id,
				{}, // No old values for new transaction
				commissionBreakdown as unknown as Record<string, unknown>,
				ctx.session.user.id,
				"Transaction created with enhanced commission calculation",
			);

			return {
				transaction,
				commissionBreakdown,
			};
		}),
});
