import {
	boolean,
	decimal,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	serial,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";

// Agent tier enum for commission calculations
// Career path (4 Dec 2026): Advisor > Sales > Team > Group > Supreme. No Director.
// The DB enum still holds 'director' (Postgres cannot drop enum values); no row uses it.
export const agentTierEnum = pgEnum("agent_tier", [
	"advisor",
	"sales_leader",
	"team_leader",
	"group_leader",
	"supreme_leader",
]);

// Agent lifecycle status (separate from isActive toggle)
export const agentStatusEnum = pgEnum("agent_status", [
	"active",
	"inactive",
	"suspended",
	"pending_approval",
	"terminated",
]);

// Agencies table - top level of hierarchy
export const agencies = pgTable("agencies", {
	id: uuid("id").primaryKey().defaultRandom(),
	name: text("name").notNull(),
	slug: text("slug").notNull().unique(),
	settings: text("settings"), // JSON string for agency settings
	createdAt: timestamp("created_at").defaultNow().notNull(),
	updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Teams table - belongs to agencies
export const teams = pgTable("teams", {
	id: uuid("id").primaryKey().defaultRandom(),
	agencyId: uuid("agency_id")
		.notNull()
		.references(() => agencies.id, { onDelete: "cascade" }),
	name: text("name").notNull(),
	slug: text("slug").notNull(),
	settings: text("settings"), // JSON string for team settings
	createdAt: timestamp("created_at").defaultNow().notNull(),
	updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Extended user table with hierarchy relationships and agent tier system
export const user = pgTable(
	"user",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		/** Not unique: one person may hold several agent accounts (Agent ID is the unique key). */
		email: text("email").notNull(),
		phone: text("phone"),
		/** Payout profile (Prompt 06) */
		bankName: text("bank_name"),
		bankAccountNo: text("bank_account_no"),
		emailVerified: boolean("email_verified").notNull(),
		image: text("image"),
		isActive: boolean("is_active").notNull().default(true),
		deactivatedAt: timestamp("deactivated_at"),
		branch: text("branch"),
		nickName: text("nick_name"),
		nric: text("nric"),
		/** Real Estate Negotiator registration number (REN) */
		renNumber: text("ren_number"),
		registrationFee: text("registration_fee"),
		paymentMethod: text("payment_method"),
		address: text("address"),
		maritalStatus: text("marital_status"),
		emergencyName: text("emergency_name"),
		emergencyContactNo: text("emergency_contact_no"),
		emergencyRelationship: text("emergency_relationship"),
		bankAccountName: text("bank_account_name"),
		incomeTaxNo: text("income_tax_no"),
		onboardingDocuments: jsonb("onboarding_documents").$type<{
			icFront?: {
				fileName: string;
				fileType: string;
				url?: string;
				storagePath?: string;
				dataUrl?: string;
				uploadedAt: string;
			};
			icBack?: {
				fileName: string;
				fileType: string;
				url?: string;
				storagePath?: string;
				dataUrl?: string;
				uploadedAt: string;
			};
			registrationFeeReceipt?: {
				fileName: string;
				fileType: string;
				url?: string;
				storagePath?: string;
				dataUrl?: string;
				uploadedAt: string;
			};
		}>(),
		// Hierarchy relationships
		agencyId: uuid("agency_id").references(() => agencies.id),
		teamId: uuid("team_id").references(() => teams.id),
		role: text("role").default("agent"), // 'agent', 'team_lead', 'admin', 'super_admin'
		permissions: text("permissions"), // JSON string for role permissions
		// Agent tier system for commission calculations
		agentTier: agentTierEnum("agent_tier").default("advisor"),
		/** Secondary market agent commission split % (e.g. 70 = Advisor default) */
		companyCommissionSplit: integer("company_commission_split").default(70),
		/** Primary market agent commission entitlement % (default 100 of scheme) */
		primaryCommissionSplit: integer("primary_commission_split").default(100),
		tierEffectiveDate: timestamp("tier_effective_date").defaultNow(),
		tierPromotedBy: text("tier_promoted_by"), // Self-reference for who promoted - will add FK constraint separately
		// Recruitment/upline tracking for Leadership Bonus (1-level direct upline only)
		recruitedBy: text("recruited_by"), // User ID of direct upline who recruited this agent
		recruitedAt: timestamp("recruited_at"), // Date when agent was recruited
		/** Display/sort code (e.g. 10, 9, 8…) — higher = listed first in admin directory */
		agentCode: text("agent_code"),
		agentStatus: agentStatusEnum("agent_status").default("pending_approval"),
		createdAt: timestamp("created_at").notNull(),
		updatedAt: timestamp("updated_at").notNull(),
	},
	(table) => ({
		recruitedByIdx: index("idx_user_recruited_by").on(table.recruitedBy),
		agentTierIdx: index("idx_user_agent_tier").on(table.agentTier),
		phoneIdx: index("idx_user_phone").on(table.phone),
		activeIdx: index("idx_user_is_active").on(table.isActive),
		agentCodeIdx: index("idx_user_agent_code").on(table.agentCode),
		agentStatusIdx: index("idx_user_agent_status").on(table.agentStatus),
	}),
);

// Agent status history: active status on a given date (case completion date)
export const agentStatusHistory = pgTable("agent_status_history", {
	id: uuid("id").primaryKey().defaultRandom(),
	agentId: text("agent_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	previousStatus: text("previous_status"),
	newStatus: text("new_status").notNull(),
	effectiveDate: timestamp("effective_date").defaultNow().notNull(),
	changedBy: text("changed_by").references(() => user.id),
	createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Agent tier history for audit trail and compliance
export const agentTierHistory = pgTable("agent_tier_history", {
	id: uuid("id").primaryKey().defaultRandom(),
	agentId: text("agent_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	previousTier: agentTierEnum("previous_tier"),
	newTier: agentTierEnum("new_tier").notNull(),
	effectiveDate: timestamp("effective_date").defaultNow().notNull(),
	promotedBy: text("promoted_by").references(() => user.id),
	reason: text("reason"), // Reason for tier change
	performanceMetrics: text("performance_metrics"), // JSON string for metrics that triggered change
	createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Dashboard preferences for customization
export const dashboardPreferences = pgTable("dashboard_preferences", {
	id: uuid("id").primaryKey().defaultRandom(),
	userId: text("user_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	dashboardType: text("dashboard_type").notNull(), // 'agent' or 'admin'
	layoutConfig: text("layout_config"), // JSON string for layout configuration
	widgetVisibility: text("widget_visibility"), // JSON string for widget visibility
	notificationSettings: text("notification_settings"), // JSON string for notifications
	createdAt: timestamp("created_at").defaultNow().notNull(),
	updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const session = pgTable("session", {
	id: text("id").primaryKey(),
	expiresAt: timestamp("expires_at").notNull(),
	token: text("token").notNull().unique(),
	createdAt: timestamp("created_at").notNull(),
	updatedAt: timestamp("updated_at").notNull(),
	ipAddress: text("ip_address"),
	userAgent: text("user_agent"),
	userId: text("user_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
});

export const account = pgTable("account", {
	id: text("id").primaryKey(),
	accountId: text("account_id").notNull(),
	providerId: text("provider_id").notNull(),
	userId: text("user_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	accessToken: text("access_token"),
	refreshToken: text("refresh_token"),
	idToken: text("id_token"),
	accessTokenExpiresAt: timestamp("access_token_expires_at"),
	refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
	scope: text("scope"),
	password: text("password"),
	createdAt: timestamp("created_at").notNull(),
	updatedAt: timestamp("updated_at").notNull(),
});

// Commission audit log for compliance and tracking
export const commissionAuditLog = pgTable("commission_audit_log", {
	id: uuid("id").primaryKey().defaultRandom(),
	transactionId: uuid("transaction_id").notNull(), // References transactions table
	agentId: text("agent_id")
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	oldValues: text("old_values"), // JSON string of previous commission values
	newValues: text("new_values"), // JSON string of new commission values
	changedBy: text("changed_by")
		.notNull()
		.references(() => user.id),
	changeReason: text("change_reason"),
	ipAddress: text("ip_address"),
	userAgent: text("user_agent"),
	timestamp: timestamp("timestamp").defaultNow().notNull(),
});

// Tier commission configuration table - allows admin to modify tier settings
export const tierCommissionConfig = pgTable(
	"tier_commission_config",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		tier: agentTierEnum("tier").notNull().unique(),
		commissionSplit: integer("commission_split").notNull(), // Agent's percentage (e.g., 70 = 70%)
		// Own-tier leadership rate (%) — cumulative chain uses these (admin-editable yearly)
		leadershipBonusRate: decimal("leadership_bonus_rate", {
			precision: 7,
			scale: 4,
		})
			.notNull()
			.default("0"),
		requirements: jsonb("requirements")
			.$type<{
				monthlySales: number;
				teamMembers: number;
			}>()
			.notNull(),
		displayName: text("display_name").notNull(),
		description: text("description"),
		isActive: boolean("is_active").default(true).notNull(),
		effectiveFrom: timestamp("effective_from").defaultNow().notNull(),
		effectiveTo: timestamp("effective_to"), // Null means currently active
		createdBy: text("created_by").references(() => user.id),
		updatedBy: text("updated_by").references(() => user.id),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at").defaultNow().notNull(),
	},
	(table) => ({
		tierIdx: index("idx_tier_commission_config_tier").on(table.tier),
		isActiveIdx: index("idx_tier_commission_config_is_active").on(
			table.isActive,
		),
	}),
);

// Leadership bonus payments table - tracks bonus payments to uplines
export const leadershipBonusPayments = pgTable(
	"leadership_bonus_payments",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		transactionId: uuid("transaction_id").notNull(), // References transactions table
		// The agent who made the sale (downline)
		downlineAgentId: text("downline_agent_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// The agent receiving the leadership bonus (direct upline)
		uplineAgentId: text("upline_agent_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Upline's tier at time of payment
		uplineTier: agentTierEnum("upline_tier").notNull(),
		// Commission details
		originalCommissionAmount: decimal("original_commission_amount", {
			precision: 15,
			scale: 2,
		}).notNull(),
		companyShareAmount: decimal("company_share_amount", {
			precision: 15,
			scale: 2,
		}).notNull(),
		leadershipBonusRate: decimal("leadership_bonus_rate", {
			precision: 7,
			scale: 4,
		}).notNull(), // Percentage applied (frozen at approval)
		approvedAt: timestamp("approved_at"),
		leadershipBonusAmount: decimal("leadership_bonus_amount", {
			precision: 15,
			scale: 2,
		}).notNull(),
		// Status: pending → approved → paid; cancelled on reject/recall
		status: text("status").default("pending").notNull(),
		paidAmount: decimal("paid_amount", { precision: 14, scale: 2 })
			.notNull()
			.default("0"),
		paidAt: timestamp("paid_at"),
		// Audit
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at").defaultNow().notNull(),
	},
	(table) => ({
		transactionIdIdx: index("idx_leadership_bonus_transaction_id").on(
			table.transactionId,
		),
		downlineAgentIdIdx: index("idx_leadership_bonus_downline_agent_id").on(
			table.downlineAgentId,
		),
		uplineAgentIdIdx: index("idx_leadership_bonus_upline_agent_id").on(
			table.uplineAgentId,
		),
		statusIdx: index("idx_leadership_bonus_status").on(table.status),
	}),
);

// Tier configuration change audit log
export const tierConfigChangeLog = pgTable(
	"tier_config_change_log",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		configId: uuid("config_id").references(() => tierCommissionConfig.id),
		tier: agentTierEnum("tier").notNull(),
		changeType: text("change_type").notNull(), // 'create', 'update', 'deactivate'
		oldValues: jsonb("old_values"),
		newValues: jsonb("new_values"),
		changedBy: text("changed_by")
			.notNull()
			.references(() => user.id),
		changeReason: text("change_reason"),
		timestamp: timestamp("timestamp").defaultNow().notNull(),
	},
	(table) => ({
		configIdIdx: index("idx_tier_config_change_log_config_id").on(
			table.configId,
		),
		tierIdx: index("idx_tier_config_change_log_tier").on(table.tier),
		timestampIdx: index("idx_tier_config_change_log_timestamp").on(
			table.timestamp,
		),
	}),
);

export const verification = pgTable("verification", {
	id: text("id").primaryKey(),
	identifier: text("identifier").notNull(),
	value: text("value").notNull(),
	expiresAt: timestamp("expires_at").notNull(),
	createdAt: timestamp("created_at"),
	updatedAt: timestamp("updated_at"),
});

// Zod schemas for validation
import { z } from "zod";

export const agentTierSchema = z.enum([
	"advisor",
	"sales_leader",
	"team_leader",
	"group_leader",
	"supreme_leader",
]);

export const agentTierHistorySchema = z.object({
	id: z.string(),
	agentId: z.string(),
	previousTier: agentTierSchema.nullable(),
	newTier: agentTierSchema,
	effectiveDate: z.date(),
	promotedBy: z.string().nullable(),
	reason: z.string().nullable(),
	performanceMetrics: z.string().nullable(),
	createdAt: z.date(),
});

export const commissionAuditLogSchema = z.object({
	id: z.string(),
	transactionId: z.string(),
	agentId: z.string(),
	oldValues: z.string().nullable(),
	newValues: z.string().nullable(),
	changedBy: z.string(),
	changeReason: z.string().nullable(),
	ipAddress: z.string().nullable(),
	userAgent: z.string().nullable(),
	timestamp: z.date(),
});

// Tier commission config schema
export const tierCommissionConfigSchema = z.object({
	id: z.string(),
	tier: agentTierSchema,
	commissionSplit: z.number(),
	leadershipBonusRate: z.number(),
	requirements: z.object({
		monthlySales: z.number(),
		teamMembers: z.number(),
	}),
	displayName: z.string(),
	description: z.string().nullable(),
	isActive: z.boolean(),
	effectiveFrom: z.date(),
	effectiveTo: z.date().nullable(),
	createdBy: z.string().nullable(),
	updatedBy: z.string().nullable(),
	createdAt: z.date(),
	updatedAt: z.date(),
});

// Leadership bonus payment schema
export const leadershipBonusPaymentSchema = z.object({
	id: z.string(),
	transactionId: z.string(),
	downlineAgentId: z.string(),
	uplineAgentId: z.string(),
	uplineTier: agentTierSchema,
	originalCommissionAmount: z.string(), // Decimal comes as string
	companyShareAmount: z.string(),
	leadershipBonusRate: z.number(),
	leadershipBonusAmount: z.string(),
	status: z.enum(["pending", "paid", "cancelled"]),
	paidAt: z.date().nullable(),
	createdAt: z.date(),
	updatedAt: z.date(),
});

// Enhanced user schema with agent tier fields
export const userWithTierSchema = z.object({
	id: z.string(),
	name: z.string(),
	email: z.string(),
	emailVerified: z.boolean(),
	image: z.string().nullable(),
	agencyId: z.string().nullable(),
	teamId: z.string().nullable(),
	role: z.string().nullable(),
	permissions: z.string().nullable(),
	agentTier: agentTierSchema,
	companyCommissionSplit: z.number(),
	tierEffectiveDate: z.date().nullable(),
	tierPromotedBy: z.string().nullable(),
	recruitedBy: z.string().nullable(),
	recruitedAt: z.date().nullable(),
	createdAt: z.date(),
	updatedAt: z.date(),
});

// TypeScript types
export type AgentTier = z.infer<typeof agentTierSchema>;
export type AgentTierHistory = z.infer<typeof agentTierHistorySchema>;
export type CommissionAuditLog = z.infer<typeof commissionAuditLogSchema>;
export type TierCommissionConfig = z.infer<typeof tierCommissionConfigSchema>;
export type LeadershipBonusPayment = z.infer<
	typeof leadershipBonusPaymentSchema
>;
export type UserWithTier = z.infer<typeof userWithTierSchema>;

// Agent activity tracking
export const agentActivities = pgTable(
	"agent_activities",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		agentId: text("agent_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),

		// Activity details
		activityType: text("activity_type").notNull(), // 'login', 'transaction_created', 'client_contact', etc.
		description: text("description"),
		metadata: text("metadata"), // JSON string for additional data

		// Context
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		sessionId: text("session_id"),

		timestamp: timestamp("timestamp").defaultNow().notNull(),
	},
	(table) => ({
		agentIdIdx: index("idx_agent_activities_agent_id").on(table.agentId),
		activityTypeIdx: index("idx_agent_activities_activity_type").on(
			table.activityType,
		),
		timestampIdx: index("idx_agent_activities_timestamp").on(table.timestamp),
	}),
);

// Agent performance goals
export const agentGoals = pgTable(
	"agent_goals",
	{
		id: uuid("id").primaryKey().defaultRandom(),
		agentId: text("agent_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),

		// Goal details
		title: text("title").notNull(),
		description: text("description"),
		goalType: text("goal_type").notNull(), // 'sales', 'commission', 'clients', 'custom'

		// Target and progress - USING TEXT INSTEAD OF DECIMAL TO FIX IMPORT ISSUE
		targetValue: text("target_value").notNull(),
		currentValue: text("current_value").default("0").notNull(),
		unit: text("unit").notNull(), // 'transactions', 'dollars', 'percentage', etc.

		// Timeline
		startDate: timestamp("start_date").notNull(),
		endDate: timestamp("end_date").notNull(),

		// Status
		isActive: boolean("is_active").default(true).notNull(),
		isAchieved: boolean("is_achieved").default(false).notNull(),
		achievedAt: timestamp("achieved_at"),

		// Metadata
		createdBy: text("created_by")
			.notNull()
			.references(() => user.id),

		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at").defaultNow().notNull(),
	},
	(table) => ({
		agentIdIdx: index("idx_agent_goals_agent_id").on(table.agentId),
		goalTypeIdx: index("idx_agent_goals_goal_type").on(table.goalType),
		isActiveIdx: index("idx_agent_goals_is_active").on(table.isActive),
		endDateIdx: index("idx_agent_goals_end_date").on(table.endDate),
	}),
);

// Agent tier configuration — secondary market tier splits (70/80/85/90)
// Primary market uses Commission Schemes (100% to agent); tiers apply leadership bonus only.
/**
 * Secondary market splits + promotion thresholds.
 * Thresholds match Devots "Hierarchy Promotion" (published terms):
 *   Sales/Team = Personal Based Commission (PBC); Group/Supreme = Group Based Commission (GBC).
 * requirements.monthlySales = cumulative commission RM threshold (PBC or GBC).
 * requirements.teamMembers = total accumulate direct recruits (active).
 */
export const AGENT_TIER_CONFIG = {
	advisor: {
		commissionSplit: 70,
		leadershipBonusRate: 0,
		requirements: {
			monthlySales: 0,
			teamMembers: 0,
		},
		displayName: "Advisor",
		description: "Entry level agent (RM300 joining fee)",
	},
	sales_leader: {
		commissionSplit: 80,
		leadershipBonusRate: 5,
		requirements: {
			monthlySales: 50_000,
			teamMembers: 1,
		},
		displayName: "Sales Leader",
		description: "PBC RM50,000 + 1 direct recruit",
	},
	team_leader: {
		commissionSplit: 85,
		leadershipBonusRate: 9,
		requirements: {
			monthlySales: 150_000,
			teamMembers: 3,
		},
		displayName: "Team Leader",
		description: "PBC RM150,000 + 3 direct recruits",
	},
	group_leader: {
		commissionSplit: 90,
		leadershipBonusRate: 7,
		requirements: {
			monthlySales: 750_000,
			teamMembers: 5,
		},
		displayName: "Group Leader",
		description: "GBC RM750,000 + 5 direct recruits",
	},
	supreme_leader: {
		commissionSplit: 90,
		leadershipBonusRate: 5,
		requirements: {
			monthlySales: 3_000_000,
			teamMembers: 15,
		},
		displayName: "Supreme Leader",
		description: "GBC RM3,000,000 + 15 direct recruits",
	},
} as const;
