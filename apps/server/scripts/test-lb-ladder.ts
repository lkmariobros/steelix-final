/**
 * Unit checks for the revamped leadership ladder (L's 12 examples + co-broke + errors).
 * Run: bun run scripts/test-lb-ladder.ts
 */
import {
	type LadderChainNode,
	LeadershipRatesMissingError,
	allocateLadder,
	isRecalculable,
	valueAtDate,
} from "../src/services/leadership-ladder.ts";

// Sample rates from L's message: SL 1%, TL 2%, SupL 3%, Director 4%.
const RATES = [1, 2, 3, 4];

let n = 0;
function chain(...tiers: Array<string | [string, boolean]>): LadderChainNode[] {
	return tiers.map((t, i) => {
		const [tier, active] = Array.isArray(t) ? t : [t, true];
		return { agentId: `${tier}-${i}`, tier, active };
	});
}

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
	n += 1;
	if (ok) {
		console.log(`PASS ${name}`);
	} else {
		failures += 1;
		console.log(`FAIL ${name} ${detail}`);
	}
}

function amountsRm(base: number, c: LadderChainNode[], rates = RATES) {
	return allocateLadder(base, c, rates).allocations.map((a) => a.amountRm);
}

function sameList(a: number[], b: number[]) {
	return a.length === b.length && a.every((v, i) => Math.abs(v - b[i]!) < 0.001);
}

// 1) Full chain
{
	const r = amountsRm(10_000, chain("advisor", "sales_leader", "group_leader", "supreme_leader", "director"));
	check("1 full chain 100/200/300/400", sameList(r, [0, 100, 200, 300, 400]), JSON.stringify(r));
}
// 2) Ranks skipped
{
	const r = amountsRm(10_000, chain("advisor", "supreme_leader", "director"));
	check("2 SupL 600, Director 400", sameList(r, [0, 600, 400]), JSON.stringify(r));
}
// 3) Direct under Director
{
	const r = amountsRm(10_000, chain("advisor", "director"));
	check("3 Director 1000", sameList(r, [0, 1000]), JSON.stringify(r));
}
// 4) Advisor upline gets nothing
{
	const r = amountsRm(10_000, chain("advisor", "advisor", "group_leader", "director"));
	check("4 TL 300, Director 700", sameList(r, [0, 0, 300, 700]), JSON.stringify(r));
}
// 5) Same rank above gets nothing
{
	const r = amountsRm(10_000, chain("advisor", "supreme_leader", "supreme_leader", "director"));
	check("5 SupL 600, 2nd SupL 0, Director 400", sameList(r, [0, 600, 0, 400]), JSON.stringify(r));
}
// 6) Lower rank above gets nothing
{
	const r = amountsRm(10_000, chain("advisor", "group_leader", "sales_leader", "director"));
	check("6 TL 300, SL 0, Director 700", sameList(r, [0, 300, 0, 700]), JSON.stringify(r));
}
// 7) Sales Leader's own case
{
	const r = amountsRm(10_000, chain("sales_leader", "group_leader", "supreme_leader", "director"));
	check("7 SL self 100, TL 200, SupL 300, Dir 400", sameList(r, [100, 200, 300, 400]), JSON.stringify(r));
}
// 8) Team Leader's own case
{
	const r = amountsRm(10_000, chain("group_leader", "director"));
	check("8 TL self 300, Director 700", sameList(r, [300, 700]), JSON.stringify(r));
}
// 9) Director's own case
{
	const r = amountsRm(10_000, chain("director"));
	check("9 Director self 1000", sameList(r, [1000]), JSON.stringify(r));
}
// 10) Resigned upline is skipped; tier passes up
{
	const r = amountsRm(
		10_000,
		chain("advisor", "group_leader", ["supreme_leader", false], "director"),
	);
	check("10 TL 300, SupL skipped 0, Director 700", sameList(r, [0, 300, 0, 700]), JSON.stringify(r));
}
// 11) No Director at top: leftover 7% unpaid
{
	const res = allocateLadder(10_000, chain("advisor", "sales_leader", "group_leader"), RATES);
	const r = res.allocations.map((a) => a.amountRm);
	check("11 SL 100, TL 200, leftover 700 unpaid", sameList(r, [0, 100, 200]) && res.unallocatedSen === 70_000, JSON.stringify({ r, left: res.unallocatedSen }));
}
// 12) RM25,000 commission
{
	const r = amountsRm(25_000, chain("advisor", "group_leader", "director"));
	check("12 TL 750, Director 1750", sameList(r, [0, 750, 1750]), JSON.stringify(r));
}
// Stop rule: second Director in chain gets nothing once Director is paid
{
	const res = allocateLadder(10_000, chain("director", "director"), RATES);
	const r = res.allocations.map((a) => a.amountRm);
	check("stop after Director: second Director 0", sameList(r, [1000]) && res.stoppedAtDirector === true, JSON.stringify(r));
}
// Co-broke: each closer's own share, chain paid separately (shared TL appears in both)
{
	const a = amountsRm(5_000, chain("advisor", "director"));
	const b = amountsRm(5_000, chain("advisor", "group_leader", "director"));
	check("co-broke chain A Director 500", sameList(a, [0, 500]), JSON.stringify(a));
	check("co-broke chain B TL 150, Director 350", sameList(b, [0, 150, 350]), JSON.stringify(b));
}
// Errors: missing rate and legacy tier must not pay silently
{
	let threw = false;
	try {
		allocateLadder(10_000, chain("advisor", "director"), [1, 2, Number.NaN, 4]);
	} catch (e) {
		threw = e instanceof LeadershipRatesMissingError;
	}
	// Verified (not converted) primary case: no completion date -> no leadership bonus yet.
{
	const { recordLeadershipBonusForTransaction } = await import("../src/services/leadership-bonus");
	const fakeVerified = {
		id: "00000000-0000-0000-0000-000000000001",
		agentId: "00000000-0000-0000-0000-00000000000a",
		marketType: "primary",
		convertedAt: null,
		commissionAmount: "1000",
	} as unknown as Parameters<typeof recordLeadershipBonusForTransaction>[0];
	const res = await recordLeadershipBonusForTransaction(fakeVerified, { marketType: "primary", agentNetCommission: 1000 });
	check("verified (no completion date) records nothing", res === null);
}
check("missing admin rate throws", threw);
}
{
	let threw = false;
	try {
		allocateLadder(10_000, chain("advisor", "team_leader"), RATES);
	} catch {
		threw = true;
	}
	check("off-ladder team_leader throws (no silent pay)", threw);
}

// --- Completion-date lookups (rank / active status) ---
{
	const d = (s: string) => new Date(s);
	const changes = [
		{ previous: "sales_leader", next: "group_leader", effectiveDate: d("2026-03-01") },
	];
	check(
		"rank before promotion = previous tier",
		valueAtDate(changes, d("2026-02-15"), "group_leader") === "sales_leader",
	);
	check(
		"rank after promotion = new tier",
		valueAtDate(changes, d("2026-03-10"), "sales_leader") === "group_leader",
	);
	check(
		"no history = current value (older cases)",
		valueAtDate([], d("2026-02-15"), "supreme_leader") === "supreme_leader",
	);
	const status = [
		{ previous: "active", next: "inactive", effectiveDate: d("2026-04-01") },
		{ previous: "inactive", next: "active", effectiveDate: d("2026-06-01") },
	];
	check("active on 2026-03-15", valueAtDate(status, d("2026-03-15"), "inactive") === "active");
	check("inactive on 2026-04-15", valueAtDate(status, d("2026-04-15"), "active") === "inactive");
	check("active again on 2026-07-01", valueAtDate(status, d("2026-07-01"), "inactive") === "active");
}

// --- Frozen snapshots: only pending rows can be recalculated ---
{
	check("pending is recalculable", isRecalculable("pending"));
	check("approved is frozen", !isRecalculable("approved"));
	check("paid is frozen", !isRecalculable("paid"));
}

// --- Rate change does not touch past cases (snapshot is per case) ---
{
	// Case A on 1 Jan: rates 1/2/3/4, chain Advisor > Group Leader > Director, base 10k.
	const caseA = allocateLadder(10_000, chain("advisor", "group_leader", "director"), [1, 2, 3, 4]);
	const caseAAmounts = caseA.allocations.map((a) => a.amountRm);
	check("case A (1 Jan) = 0 / 300 / 700", sameList(caseAAmounts, [0, 300, 700]), JSON.stringify(caseAAmounts));

	// Admin changes Group Leader step to 5% on 1 Mar. Case B on 2 Mar uses new rates.
	// Formula: GL = 1+5 = 6% = 600; Director = (1+5+3+4) - 6 = 7% = 700.
	// (Written example said Director 400; formula gives 700. Flagged for confirmation.)
	const caseB = allocateLadder(10_000, chain("advisor", "group_leader", "director"), [1, 5, 3, 4]);
	const caseBAmounts = caseB.allocations.map((a) => a.amountRm);
	check("case B (2 Mar) = 0 / 600 / 700 (formula)", sameList(caseBAmounts, [0, 600, 700]), JSON.stringify(caseBAmounts));

	// Case A is saved; recomputing it with new rates must not be allowed once approved.
	check("case A stays frozen after approval", !isRecalculable("approved"));
}

console.log(`\n${n - failures}/${n} passed`);
process.exit(failures > 0 ? 1 : 0);
