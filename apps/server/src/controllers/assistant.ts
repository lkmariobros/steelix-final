import { z } from "zod";
import {
	buildAssistantAnswer,
	getAttentionDigest,
} from "../services/assistant";
import { classifyQuestion } from "../services/assistant-intent";
import { isTypeSafeConfigured } from "../services/typesafe";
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

	status: protectedProcedure.query(() => ({
		jevAvailable: isTypeSafeConfigured(),
	})),
});
