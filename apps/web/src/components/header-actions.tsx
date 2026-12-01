"use client";

import { usePathname } from "next/navigation";
import { AssistantButton } from "@/components/assistant-button";
import { FeedbackButton } from "@/components/feedback-button";
import { ModeToggle } from "@/components/mode-toggle";
import { TaskRemindersButton } from "@/components/task-reminders-button";
import UserDropdown from "@/components/user-dropdown";

export function HeaderActions() {
	const pathname = usePathname();
	const isAdminPage = pathname.startsWith("/admin");

	return (
		<div className="ml-auto flex items-center gap-2">
			{!isAdminPage && <TaskRemindersButton />}
			{/* Available on admin too — super admins should not need to switch portal */}
			<AssistantButton />
			{!isAdminPage && <FeedbackButton />}
			<ModeToggle />
			<UserDropdown />
		</div>
	);
}
