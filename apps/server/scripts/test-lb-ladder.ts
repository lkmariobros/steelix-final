/**
 * Unit checks for the leadership ladder.
 * Career path (confirmed 4 Dec 2026): Advisor > Sales Leader > Team Leader > Group Leader > Supreme Leader. No Director.
 * Run: bun run scripts/test-lb-ladder.ts
 */
import {
	type LadderChainNode,
	LeadershipRatesMissingError,
	allocateLadder,
	deductLbSst,
	isRecalculable,
	valueAtDate,
} from "../src/services/leadership-ladder.ts";

// Published rates (Devots "Hierarchy Promotion"): SL 5%, TL 9%, GL 7%, SupL 5%.
// Cumulative ceilings: SL 5, TL 14, GL 21, SupL 26.
const RATES = [5, 9, 7, 5];
const BASE = 10_000; // RM10,000 -> 1% = RM100

let n = 0;
let failures = 0;

function chain(...tiers: Array<string | [string, boolean]>): LadderChainNode[] {
	return tiers.map((t, i) => {
		const [tier, active] = Array.isArray(t) ? t : [t, true];
		return { agentId: `${tier}-${i}`, tier, active };
	});
}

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

// 1) Full chain: SL 500, TL 900, GL 700, SupL 500
{
	const r = amountsRm(BASE, chain("advisor", "sales_leader", "team_leader", "group_leader", "supreme_leader"));
	check("1 full chain 0/500/900/700/500", sameList(r, [0, 500, 900, 700, 500]), JSON.stringify(r));
}
// 2) Ranks skipped: GL 2100, SupL 500
{
	const r = amountsRm(BASE, chain("advisor", "group_leader", "supreme_leader"));
	check("2 GL 2100, SupL 500", sameList(r, [0, 2100, 500]), JSON.stringify(r));
}
// 3) Direct under Supreme Leader: all 2600
{
	const r = amountsRm(BASE, chain("advisor", "supreme_leader"));
	check("3 SupL 2600", sameList(r, [0, 2600]), JSON.stringify(r));
}
// 4) Advisor upline gets nothing: TL 1400, SupL 1200
{
	const r = amountsRm(BASE, chain("advisor", "advisor", "team_leader", "supreme_leader"));
	check("4 advisor 0, TL 1400, SupL 1200", sameList(r, [0, 0, 1400, 1200]), JSON.stringify(r));
}
// 5) Same rank above gets nothing (Supreme is the top, so the walk stops after it)
{
	const r = amountsRm(BASE, chain("advisor", "supreme_leader", "supreme_leader"));
	check("5 SupL 2600, walk stops (2nd SupL not reached)", sameList(r, [0, 2600]), JSON.stringify(r));
}
// 6) Lower rank above gets nothing: GL 2100, SL 0, SupL 500
{
	const r = amountsRm(BASE, chain("advisor", "group_leader", "sales_leader", "supreme_leader"));
	check("6 GL 2100, SL 0, SupL 500", sameList(r, [0, 2100, 0, 500]), JSON.stringify(r));
}
// 7) Sales Leader's own case
{
	const r = amountsRm(BASE, chain("sales_leader", "team_leader", "group_leader", "supreme_leader"));
	check("7 SL self 500, TL 900, GL 700, SupL 500", sameList(r, [500, 900, 700, 500]), JSON.stringify(r));
}
// 8) Team Leader's own case
{
	const r = amountsRm(BASE, chain("team_leader", "supreme_leader"));
	check("8 TL self 1400, SupL 1200", sameList(r, [1400, 1200]), JSON.stringify(r));
}
// 9) Supreme Leader's own case
{
	const r = amountsRm(BASE, chain("supreme_leader"));
	check("9 SupL self 2600", sameList(r, [2600]), JSON.stringify(r));
}
// 10) Resigned upline is skipped; tier passes up: GL inactive, SupL gets its step
{
	const r = amountsRm(BASE, chain("advisor", "team_leader", ["group_leader", false], "supreme_leader"));
	check("10 TL 1400, GL skipped 0, SupL 1200", sameList(r, [0, 1400, 0, 1200]), JSON.stringify(r));
}
// 11) No Supreme Leader at top: leftover RM1200 unpaid
{
	const res = allocateLadder(BASE, chain("advisor", "sales_leader", "team_leader"), RATES);
	const r = res.allocations.map((a) => a.amountRm);
	check(
		"11 SL 500, TL 900, leftover RM1200 unpaid",
		sameList(r, [0, 500, 900]) && res.unallocatedSen === 120_000,
		JSON.stringify({ r, left: res.unallocatedSen }),
	);
}
// 12) Base RM25,000: TL 3500, SupL 3000
{
	const r = amountsRm(25_000, chain("advisor", "team_leader", "supreme_leader"));
	check("12 TL 3500, SupL 3000", sameList(r, [0, 3500, 3000]), JSON.stringify(r));
}
// Stop rule: second Supreme Leader in chain gets nothing once the top is paid
{
	const res = allocateLadder(BASE, chain("supreme_leader", "supreme_leader"), RATES);
	const r = res.allocations.map((a) => a.amountRm);
	check("stop at top: second SupL 0", sameList(r, [2600]) && res.stoppedAtTop === true, JSON.stringify(r));
}
// Co-broke: each closer's own share, chain paid separately (shared SupL appears in both)
{
	const a = amountsRm(5_000, chain("advisor", "supreme_leader"));
	const b = amountsRm(5_000, chain("advisor", "team_leader", "supreme_leader"));
	check("co-broke chain A SupL 1300", sameList(a, [0, 1300]), JSON.stringify(a));
	check("co-broke chain B TL 700, SupL 600", sameList(b, [0, 700, 600]), JSON.stringify(b));
}
// Errors: missing rate and a removed tier must not pay silently
{
	let threw = false;
	try {
		allocateLadder(BASE, chain("advisor", "team_leader"), [1, Number.NaN, 3, 4]);
	} catch (e) {
		threw = e instanceof LeadershipRatesMissingError;
	}
	check("missing admin rate throws", threw);
}
{
	let threw = false;
	try {
		allocateLadder(BASE, chain("advisor", "director"), RATES);
	} catch {
		threw = true;
	}
	check("removed tier 'director' throws (no silent pay)", threw);
}

// Completion-date lookups (rank / active status)
{
	const d = (s: string) => new Date(s);
	const changes = [{ previous: "sales_leader", next: "team_leader", effectiveDate: d("2026-03-01") }];
	check(
		"rank before promotion = previous tier",
		valueAtDate(changes, d("2026-02-15"), "team_leader") === "sales_leader",
	);
	check(
		"rank after promotion = new tier",
		valueAtDate(changes, d("2026-03-10"), "sales_leader") === "team_leader",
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

// Frozen snapshots: only pending rows can be recalculated
{
	check("pending is recalculable", isRecalculable("pending"));
	check("approved is frozen", !isRecalculable("approved"));
	check("paid is frozen", !isRecalculable("paid"));
}

// Rate change does not touch past cases (each case uses the rates in force when it is calculated)
{
	// Case A on 1 Jan: rates 5/9/7/5, chain Advisor > TL > SupL, base 10,000 -> TL 1400, SupL 1200
	const caseA = amountsRm(BASE, chain("advisor", "team_leader", "supreme_leader"), [5, 9, 7, 5]);
	check("case A (1 Jan) = 0 / 1400 / 1200", sameList(caseA, [0, 1400, 1200]), JSON.stringify(caseA));

	// Admin changes Team Leader to 10% on 1 Mar. Case B on 2 Mar: TL 1500, SupL 1200
	const caseB = amountsRm(BASE, chain("advisor", "team_leader", "supreme_leader"), [5, 10, 7, 5]);
	check("case B (2 Mar) = 0 / 1500 / 1200", sameList(caseB, [0, 1500, 1200]), JSON.stringify(caseB));

	check("case A stays frozen after approval", !isRecalculable("approved"));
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

	// Moved back from Converted: old convertedAt stays, but status is Verified -> nothing (P001024).
	const movedBack = {
		...(fakeVerified as object),
		status: "verified",
		convertedAt: new Date("2026-11-25"),
	} as unknown as Parameters<typeof recordLeadershipBonusForTransaction>[0];
	const res2 = await recordLeadershipBonusForTransaction(movedBack, { marketType: "primary", agentNetCommission: 1000 });
	check("verified with an old conversion date records nothing", res2 === null);
}

// 8% SST deducted from each bonus (Elson, 10 Dec 2026: 750 -> 690)
{
	check("750 - 8% SST = 690", deductLbSst(75_000).netSen === 69_000);
	check("SST on 0 is 0", deductLbSst(0).netSen === 0 && deductLbSst(0).sstSen === 0);
	check("SST rounds half-up to the sen", deductLbSst(124_993).sstSen === 9_999);
}

// Worked example P001024: nett share commission before SST RM 4,805.00 each for
// Cheah (Sales Leader, closes) and Hwang (Advisor, closes); upline Yew Ann Li (Supreme).
{
	const net = (base: number, c: LadderChainNode[]) =>
		allocateLadder(base, c, RATES).allocations.map(
			(a) => deductLbSst(a.amountSen).netSen / 100,
		);
	const cheah = net(4805, [
		{ agentId: "cheah", tier: "sales_leader", active: true },
		{ agentId: "yew", tier: "supreme_leader", active: true },
	]);
	check("P001024 Cheah own 5% = 221.03, Yew 21% = 928.33", sameList(cheah, [221.03, 928.33]), JSON.stringify(cheah));
	const hwang = net(4805, [
		{ agentId: "hwang", tier: "advisor", active: true },
		{ agentId: "yew", tier: "supreme_leader", active: true },
		{ agentId: "elson", tier: "supreme_leader", active: true },
	]);
	check("P001024 Hwang 0, Yew 26% = 1149.36 (ladder stops at Supreme; Elson not reached)", sameList(hwang, [0, 1149.36]), JSON.stringify(hwang));
}

console.log(`\n${n - failures}/${n} passed`);
process.exit(failures > 0 ? 1 : 0);
