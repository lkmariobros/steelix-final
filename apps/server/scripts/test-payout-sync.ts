/**
 * Unit checks for C10: updating payouts in place after an admin changes the split.
 * Pure matching only (no database writes).
 * Run: bun run scripts/test-payout-sync.ts
 */
import {
	type ShareRow,
	diffPayoutRows,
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

type Row = Parameters<typeof diffPayoutRows>[0][number];

// New Project, nett 100,000 at 5%: each 1% of the split = RM50 gross.
function share(
	payee: string | null,
	pct: number,
	opts: { company?: boolean } = {},
): ShareRow {
	const nettShare = 100_000 * (pct / 100);
	const gross = nettShare * 0.05;
	return {
		payeeAgentId: opts.company ? null : payee,
		sharePercent: pct,
		shareLabel: opts.company ? "Devots" : `Agent ${payee}`,
		isCompanyShare: !!opts.company,
		nettShare,
		gross,
		sst: 0,
		net: gross,
		commissionPercent: 5,
	};
}

let seq = 0;
function row(
	s: ShareRow,
	status: Row["status"] = "pending_approval",
	paidAmount = "0",
): Row {
	seq++;
	return {
		id: `row-${seq}`,
		status,
		payeeAgentId: s.payeeAgentId,
		isCompanyShare: s.isCompanyShare,
		shareLabel: s.shareLabel,
		paidAmount,
		nettPrice: s.nettShare.toFixed(2),
		commissionPercent: s.commissionPercent.toFixed(2),
		grossCommission: s.gross.toFixed(2),
		sstAmount: s.sst.toFixed(2),
		netCommission: s.net.toFixed(2),
		sharePercent: s.sharePercent.toFixed(2),
		auditLog: [],
	};
}

// 1. Nothing changed → nothing to do.
{
	const d = diffPayoutRows(
		[row(share("A", 50)), row(share("B", 50))],
		[share("A", 50), share("B", 50)],
	);
	check(
		"same split → no changes",
		d.updates.length === 0 &&
			d.inserts.length === 0 &&
			d.voids.length === 0 &&
			d.blocked.length === 0 &&
			d.changedAgentIds.length === 0,
	);
}

// 2. 50/50 → 30/30 + Devots 40 (P001024 pattern, rows still live).
{
	const d = diffPayoutRows(
		[row(share("A", 50)), row(share("B", 50))],
		[share("A", 30), share("B", 30), share(null, 40, { company: true })],
	);
	check(
		"50/50 → 30/30/40: A and B updated in place, Devots row added",
		d.updates.length === 2 &&
			d.updates.every((u) => u.next.sharePercent === 30) &&
			d.inserts.length === 1 &&
			d.inserts[0]?.isCompanyShare === true &&
			d.voids.length === 0 &&
			d.blocked.length === 0,
		JSON.stringify(d),
	);
	check(
		"changed agents = A and B (bonus recalculated for both)",
		d.changedAgentIds.sort().join(",") === "A,B",
	);
}

// 3. Approved but unpaid → updated, back to pending approval.
{
	const d = diffPayoutRows(
		[row(share("A", 50), "approved"), row(share("B", 50), "pending_approval")],
		[share("A", 45), share("B", 55)],
	);
	const a = d.updates.find((u) => u.row.payeeAgentId === "A");
	const b = d.updates.find((u) => u.row.payeeAgentId === "B");
	check(
		"approved row changed → back to pending approval",
		a?.backToPendingApproval === true && b?.backToPendingApproval === false,
	);
}

// 4. Paid row would change → blocked, not updated.
{
	const d = diffPayoutRows(
		[row(share("A", 50), "paid", "2500"), row(share("B", 50))],
		[share("A", 30), share("B", 70)],
	);
	check(
		"paid row changed → blocked",
		d.blocked.length === 1 &&
			d.updates.every((u) => u.row.payeeAgentId !== "A"),
		JSON.stringify(d.blocked),
	);
}

// 5. Released row would change → blocked.
{
	const d = diffPayoutRows(
		[row(share("A", 100), "released")],
		[share("A", 60), share("B", 40)],
	);
	check("released row changed → blocked", d.blocked.length === 1);
}

// 6. Approved with partial payment (paidAmount > 0) → blocked.
{
	const d = diffPayoutRows(
		[row(share("A", 100), "approved", "100")],
		[share("A", 80), share("B", 20)],
	);
	check("partly paid row changed → blocked", d.blocked.length === 1);
}

// 7. Paid row that does NOT change → fine.
{
	const d = diffPayoutRows(
		[row(share("A", 50), "paid", "2500"), row(share("B", 50))],
		[share("A", 50), share("C", 50)],
	);
	check(
		"paid row unchanged, B replaced by C → B voided, C added, not blocked",
		d.blocked.length === 0 &&
			d.voids.length === 1 &&
			d.voids[0]?.payeeAgentId === "B" &&
			d.inserts.length === 1 &&
			d.inserts[0]?.payeeAgentId === "C",
	);
}

// 8. Removing an agent whose payout is paid → blocked.
{
	const d = diffPayoutRows(
		[row(share("A", 50)), row(share("B", 50), "paid", "2500")],
		[share("A", 100)],
	);
	check(
		"remove paid agent → blocked",
		d.blocked.length === 1 && d.voids.length === 0,
	);
}

// 9. All rows cancelled → treated as absent, fresh rows added (P001024 / P001026).
{
	const d = diffPayoutRows(
		[row(share("A", 50), "cancelled"), row(share("B", 50), "cancelled")],
		[share("A", 30), share("B", 30), share(null, 40, { company: true })],
	);
	check(
		"all cancelled → 3 new rows, nothing updated or voided",
		d.inserts.length === 3 &&
			d.updates.length === 0 &&
			d.voids.length === 0 &&
			d.blocked.length === 0,
	);
}

// 10. Voided rows are ignored; on_hold row keeps its status (only approved resets).
{
	const d = diffPayoutRows(
		[row(share("A", 100), "voided"), row(share("A", 100), "on_hold")],
		[share("A", 70), share("B", 30)],
	);
	check(
		"voided ignored; on_hold updated without status reset",
		d.updates.length === 1 &&
			d.updates[0]?.row.status === "on_hold" &&
			d.updates[0]?.backToPendingApproval === false &&
			d.inserts.length === 1,
	);
}

// 11. Devots share removed (split now 50/50 agents) → Devots row voided, no agent in changed list for it.
{
	const d = diffPayoutRows(
		[
			row(share("A", 30)),
			row(share("B", 30)),
			row(share(null, 40, { company: true })),
		],
		[share("A", 50), share("B", 50)],
	);
	check(
		"Devots share gone → Devots row voided",
		d.voids.length === 1 &&
			d.voids[0]?.isCompanyShare === true &&
			d.changedAgentIds.sort().join(",") === "A,B",
	);
}

// 12. Tiny rounding differences (< 0.5 sen) are not a change.
{
	const s = share("A", 100);
	const r = row(s);
	r.netCommission = (s.net + 0.004).toFixed(3);
	const d = diffPayoutRows([r], [s]);
	check("rounding < 0.5 sen → no change", d.updates.length === 0);
}

console.log(`\n${n - failures}/${n} passed`);
if (failures > 0) process.exit(1);
process.exit(0);
