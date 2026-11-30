import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	buildAssistantAnswer,
	getAttentionDigest,
} from "../services/assistant";
import { classifyQuestion } from "../services/assistant-intent";
import {
	completeLeadTask,
	getTaskProspectAgentId,
} from "../services/lead-tasks";
import { canAgentAccessProspect } from "../services/leads";
import { isTypeSafeConfigured } from "../services/typesafe";
import { hasAdminAccess } from "../utils/user-roles";
import { protectedProcedure, router } from "../utils/trpc";

const buttonIntentSchema = z.enum([
	"needs_attention",
	"today",
	"upcoming",
	"overdue",
	"urgent",
	"leads_by_stage",
	"cases_pending",
	"cases_by_status",
	"completed_cases",
	"commission_summary",
	"missing_documents",
	"case_files",
]);

const askInput = z.discriminatedUnion("mode", [
	z.object({
		mode: z.literal("button"),
		intent: buttonIntentSchema,
	}),
	z.object({
		mode: z.literal("text"),
		text: z.string().trim().min(1).max(300),
	}),
]);

/** Whitelisted guarded actions only — never transactions, docs, or ownership. */
const executeInput = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("complete_lead_task"),
		taskId: z.string().uuid(),
	}),
]);

async function assertCanManageTask(
	user: { id: string; role?: string | null; roles?: string[] | null },
	taskId: string,
) {
	if (hasAdminAccess(user)) return;
	const meta = await getTaskProspectAgentId(taskId);
	if (!meta) {
		throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
	}
	const allowed = await canAgentAccessProspect(meta.prospectId, user.id);
	if (!allowed) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "You can only manage tasks on leads you own or follow",
		});
	}
}

export const assistantRouter = router({
	/** Read-only: tasks, calendar, leads, cases, commission, documents, and alerts. */
	ask: protectedProcedure.input(askInput).mutation(async ({ input, ctx }) => {
		const startedAt = Date.now();
		const intentResult =
			input.mode === "button"
				? { intent: input.intent, source: "button" as const }
				: await classifyQuestion(input.text);

		const answer = await buildAssistantAnswer(ctx.session.user.id, intentResult);

		console.log("🤖 assistant.ask", {
			userId: ctx.session.user.id,
			intent: answer.intent,
			source: answer.source,
			jevLatencyMs: answer.jev?.latencyMs,
			totalCount: answer.totalCount,
			ms: Date.now() - startedAt,
		});

		return answer;
	}),

	/** Badge counts for proactive “needs attention” monitor. */
	attentionDigest: protectedProcedure.query(async ({ ctx }) => {
		return getAttentionDigest(ctx.session.user.id);
	}),

	/**
	 * Phase 7 guarded act: runs only after the agent Approves in the UI.
	 * Re-checks permissions on every call; whitelist only.
	 */
	execute: protectedProcedure
		.input(executeInput)
		.mutation(async ({ input, ctx }) => {
			const startedAt = Date.now();
			const user = ctx.session.user;

			if (input.type === "complete_lead_task") {
				await assertCanManageTask(user, input.taskId);
				const task = await completeLeadTask(input.taskId, true);
				console.log("🤖 assistant.execute", {
					userId: user.id,
					type: input.type,
					taskId: input.taskId,
					ok: true,
					ms: Date.now() - startedAt,
				});
				return {
					ok: true as const,
					type: input.type,
					message: `Marked “${task.title}” as done.`,
					taskId: task.id,
					prospectId: task.prospectId,
				};
			}

			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Unsupported assistant action",
			});
		}),

	status: protectedProcedure.query(() => ({
		jevAvailable: isTypeSafeConfigured(),
	})),
});
