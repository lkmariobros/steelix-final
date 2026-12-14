import { TRPCError } from "@trpc/server";
import { getPgErrorInfo } from "../services/agent-accounts";

/** Shown when a lead save hits the unique WhatsApp username index. */
export const DUPLICATE_WHATSAPP_USERNAME_MESSAGE =
	"This WhatsApp username already belongs to another lead. Search for it, or ask an admin.";

/**
 * If the error is the unique WhatsApp username index (pg 23505), throw a
 * readable CONFLICT instead of the raw database error. Otherwise do nothing.
 */
export function throwIfDuplicateWhatsappUsername(error: unknown): void {
	const pg = getPgErrorInfo(error);
	if (
		pg.code === "23505" &&
		(pg.constraint ?? "").includes("whatsapp_username")
	) {
		throw new TRPCError({
			code: "CONFLICT",
			message: DUPLICATE_WHATSAPP_USERNAME_MESSAGE,
		});
	}
}
