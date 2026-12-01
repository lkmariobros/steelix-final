import { db } from "../src/utils/db";
import { user } from "../src/models/auth";
import { or, eq, like, sql } from "drizzle-orm";

const rows = await db
	.select({
		email: user.email,
		name: user.name,
		role: user.role,
		roles: user.roles,
	})
	.from(user)
	.where(
		or(
			eq(user.role, "admin"),
			like(user.email, "%admin%"),
			sql`${user.roles}::text ILIKE '%admin%'`,
		),
	)
	.limit(15);

console.log(JSON.stringify(rows, null, 2));
const demo = await db
	.select({ email: user.email, name: user.name, role: user.role })
	.from(user)
	.where(like(user.email, "%demo%"))
	.limit(5);
console.log("demo", demo);
process.exit(0);
