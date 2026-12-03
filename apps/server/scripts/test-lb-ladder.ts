/**
 * Unit checks for the revamped leadership ladder (L's 12 examples + co-broke + errors).
 * Run: bun run scripts/test-lb-ladder.ts
 */
import {
	type LadderChainNode,
	LeadershipRatesMissingError,
	allocateLadder,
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
	const r = amountsRm(10_000, chain("advisor", "sales_leader", "team_leader", "supreme_leader", "director"));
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
	const r = amountsRm(10_000, chain("advisor", "advisor", "team_leader", "director"));
	check("4 TL 300, Director 700", sameList(r, [0, 0, 300, 700]), JSON.stringify(r));
}
// 5) Same rank above gets nothing
{
	const r = amountsRm(10_000, chain("advisor", "supreme_leader", "supreme_leader", "director"));
	check("5 SupL 600, 2nd SupL 0, Director 400", sameList(r, [0, 600, 0, 400]), JSON.stringify(r));
}
// 6) Lower rank above gets nothing
{
	const r = amountsRm(10_000, chain("advisor", "team_leader", "sales_leader", "director"));
	check("6 TL 300, SL 0, Director 700", sameList(r, [0, 300, 0, 700]), JSON.stringify(r));
}
// 7) Sales Leader's own case
{
	const r = amountsRm(10_000, chain("sales_leader", "team_leader", "supreme_leader", "director"));
	check("7 SL self 100, TL 200, SupL 300, Dir 400", sameList(r, [100, 200, 300, 400]), JSON.stringify(r));
}
// 8) Team Leader's own case
{
	const r = amountsRm(10_000, chain("team_leader", "director"));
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
		chain("advisor", "team_leader", ["supreme_leader", false], "director"),
	);
	check("10 TL 300, SupL skipped 0, Director 700", sameList(r, [0, 300, 0, 700]), JSON.stringify(r));
}
// 11) No Director at top: leftover 7% unpaid
{
	const res = allocateLadder(10_000, chain("advisor", "sales_leader", "team_leader"), RATES);
	const r = res.allocations.map((a) => a.amountRm);
	check("11 SL 100, TL 200, leftover 700 unpaid", sameList(r, [0, 100, 200]) && res.unallocatedSen === 70_000, JSON.stringify({ r, left: res.unallocatedSen }));
}
// 12) RM25,000 commission
{
	const r = amountsRm(25_000, chain("advisor", "team_leader", "director"));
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
	const b = amountsRm(5_000, chain("advisor", "team_leader", "director"));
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
	check("missing admin rate throws", threw);
}
{
	let threw = false;
	try {
		allocateLadder(10_000, chain("advisor", "group_leader"), RATES);
	} catch {
		threw = true;
	}
	check("legacy group_leader throws (no silent pay)", threw);
}

console.log(`\n${n - failures}/${n} passed`);
process.exit(failures > 0 ? 1 : 0);
