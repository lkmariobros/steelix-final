import { splitDateTimeSecondsDMY } from "@/lib/date-format";
import { cn } from "@/lib/utils";

/** Two-line DD/MM/YYYY + HH:mm:ss (Lily feedback page 3). */
export function DateTimeSecondsCell({
	value,
	className,
}: {
	value: Date | string | null | undefined;
	className?: string;
}) {
	const { date, time } = splitDateTimeSecondsDMY(value);
	if (!time) {
		return <span className={className}>{date}</span>;
	}
	return (
		<div className={cn("leading-tight tabular-nums", className)}>
			<div>{date}</div>
			<div className="text-muted-foreground text-xs">{time}</div>
		</div>
	);
}
