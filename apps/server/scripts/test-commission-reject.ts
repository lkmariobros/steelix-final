/**
 * Unit checks for the Commission Approval flow (Elson, 17 Dec 2026):
 * - New Project payouts are created only once the case is Converted.
 * - Who can reject a whole case back to Verified, and when it is refused.
 * Pure rules only (no database writes).
 * Run: bun run scripts/test-commission-reject.ts
 */
import {
	ensurePayoutsForApprovedTransaction,
	rejectCaseBlockReason,
} from "../src/services/commission-payouts.ts";

let n = 0;
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
	n++;
	if (ok) {
		console.log(`PASS ${name}`);
	} else {
		failures++;
		console.log(`FAIL ${name} ${detail}`);
	}
}

type Payout = Parameters<typeof rejectCaseBlockReason>[0]["payouts"][number];
type Bonus = Parameters<typeof rejectCaseBlockReason>[0]["bonus"][number];

const pending: Payout = { status: "pending_approval", paidAmount: "0" };
const approved: Payout = { status: "approved", paidAmount: "0" };

function reason(
	over: Partial<Parameters<typeof rejectCaseBlockReason>[0]> = {},
) {
	return rejectCaseBlockReason({
		label: "Case P000001",
		marketType: "primary",
		status: "converted",
		payouts: [pending, pending],
		bonus: [],
		isSuperAdmin: false,
		...over,
	});
}

// --- Part 1: New Project payouts only at Converted -------------------------
type Tx = Parameters<typeof ensurePayoutsForApprovedTransaction>[0];
for (const status of ["verified", "approved"] as const) {
	const created = await ensurePayoutsForApprovedTransaction({
		id: "00000000-0000-0000-0000-000000000001",
		marketType: "primary",
		status,
	} as Tx);
	check(
		`New Project ${status}: no payout rows created`,
		Array.isArray(created) && created.length === 0,
	);
}

// --- Part 2: reject rules ----------------------------------------------------
check("Converted, pending rows, admin: can reject", reason() === null);
check(
	"Subsale: refused (row reject only)",
	reason({ marketType: "secondary" })?.includes("Only New Project") === true,
);
check(
	"Pending case: refused",
	reason({ status: "pending" })?.includes("not converted") === true,
);
check(
	"Old Verified case with pending rows: can reject",
	reason({ status: "verified" }) === null,
);
check(
	"Verified case with no rows: refused",
	reason({ status: "verified", payouts: [] })?.includes("no commission") ===
		true,
);
check(
	"Converted case with no rows: can reject (back to Verified)",
	reason({ payouts: [] }) === null,
);
check(
	"Voided / on hold rows with no payment: can reject",
	reason({
		payouts: [
			{ status: "voided", paidAmount: "0" },
			{ status: "on_hold", paidAmount: "0" },
		],
	}) === null,
);

// Approved rows: super admin only
check(
	"Approved row, admin: refused",
	reason({ payouts: [pending, approved] })?.includes("Only a super admin") ===
		true,
);
check(
	"Approved row, super admin: can reject",
	reason({ payouts: [pending, approved], isSuperAdmin: true }) === null,
);

// Paid / released: nobody
check(
	"Released row, super admin: refused",
	reason({
		payouts: [{ status: "released", paidAmount: "0" }],
		isSuperAdmin: true,
	})?.includes("released or paid") === true,
);
check(
	"Approved row with RM 1.00 paid, super admin: refused",
	reason({
		payouts: [{ status: "approved", paidAmount: "1.00" }],
		isSuperAdmin: true,
	})?.includes("released or paid") === true,
);

// Payment records saved but paidAmount still 0 (two-step save failed half way)
check(
	"Payment record exists, paidAmount 0, super admin: refused",
	reason({ paymentRecords: 1, isSuperAdmin: true })?.includes(
		"released or paid",
	) === true,
);
check("No payment records: can reject", reason({ paymentRecords: 0 }) === null);

// Leadership bonus
const lb = (status: string, paidAmount = "0"): Bonus => ({ status, paidAmount });
check("Bonus pending: can reject", reason({ bonus: [lb("pending")] }) === null);
check(
	"Bonus approved, admin: refused",
	reason({ bonus: [lb("approved")] })?.includes("Only a super admin") === true,
);
check(
	"Bonus approved, super admin: can reject",
	reason({ bonus: [lb("approved")], isSuperAdmin: true }) === null,
);
check(
	"Bonus paid, super admin: refused",
	reason({ bonus: [lb("paid", "182.29")], isSuperAdmin: true })?.includes(
		"leadership bonus already paid",
	) === true,
);
check(
	"Bonus approved with part payment, super admin: refused",
	reason({ bonus: [lb("approved", "50.00")], isSuperAdmin: true })?.includes(
		"leadership bonus already paid",
	) === true,
);
check(
	"Cancelled bonus rows are ignored",
	reason({ bonus: [lb("cancelled", "182.29")] }) === null,
);

console.log(`\n${n - failures}/${n} passed`);
process.exit(failures ? 1 : 0);
