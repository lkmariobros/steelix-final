/**
 * Local check: Lily feedback pages 1–2 (LO HTML + NP net formula / agent code data).
 * Run: bun run scripts/test-lo-page12.ts
 */
import { writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { user } from "../src/models/auth";
import { transactions } from "../src/models/transactions";
import { generateSecondaryTransactionFormHtml } from "../src/services/secondary-transaction-form";
import { db } from "../src/utils/db";

async function findCase(caseNos: string[]) {
	for (const c of caseNos) {
		const [r] = await db
			.select({ id: transactions.id, caseNo: transactions.caseNo })
			.from(transactions)
			.where(eq(transactions.caseNo, c))
			.limit(1);
		if (r) return r;
	}
	return null;
}

async function resolveCoAgentDirectory(coBrokingData: unknown) {
	const co = coBrokingData as
		| {
				internalAgentId?: string;
				agents?: Array<{ internalAgentId?: string }>;
		  }
		| null
		| undefined;
	const ids = new Set<string>();
	if (co?.internalAgentId?.trim()) ids.add(co.internalAgentId.trim());
	for (const a of co?.agents ?? []) {
		if (a.internalAgentId?.trim()) ids.add(a.internalAgentId.trim());
	}
	if (ids.size === 0) return {} as Record<string, { name: string | null; nickName: string | null; agentCode: string | null }>;
	const { inArray } = await import("drizzle-orm");
	const rows = await db
		.select({
			id: user.id,
			name: user.name,
			nickName: user.nickName,
			agentCode: user.agentCode,
		})
		.from(user)
		.where(inArray(user.id, [...ids]));
	const out: Record<
		string,
		{ name: string | null; nickName: string | null; agentCode: string | null }
	> = {};
	for (const r of rows) {
		out[r.id] = {
			name: r.name ?? null,
			nickName: r.nickName ?? null,
			agentCode: r.agentCode ?? null,
		};
	}
	return out;
}

function formatAgentPickerLabel(input: {
	name?: string | null;
	nickName?: string | null;
	agentCode?: string | null;
}): string {
	const name = input.name?.trim() || "Agent";
	const parenParts = [input.nickName?.trim(), input.agentCode?.trim()]
		.filter(Boolean)
		.join(" ");
	if (parenParts) return `${name} (${parenParts})`;
	return name;
}

async function main() {
	const rental = await findCase(["R001026", "R001024", "R001025", "R001009"]);
	if (!rental) throw new Error("No rental case found for LO test");

	const loo = await generateSecondaryTransactionFormHtml(
		rental.id,
		"letter_of_offer",
	);
	const loa = await generateSecondaryTransactionFormHtml(
		rental.id,
		"letter_of_appointment",
	);
	writeFileSync("G:/steelix-final/docs/_lo_test_offer.html", loo.html);
	writeFileSync("G:/steelix-final/docs/_lo_test_appointment.html", loa.html);

	const html = loo.html;
	const uBlocksInOther = (() => {
		const idx = html.indexOf("Other Conditions");
		if (idx < 0) return 0;
		const slice = html.slice(idx, idx + 800);
		return (slice.match(/u-block/g) || []).length;
	})();

	const page1 = {
		case: rental.caseNo,
		caseNoRedClass: html.includes("case-no") && html.includes("#c00000"),
		caseNoValuePresent: html.includes(rental.caseNo ?? ""),
		amtList: html.includes("amt-list") && html.includes("amt-val"),
		amtNums: ["1.", "2.", "3.", "4."].every((n) =>
			html.includes(`class="amt-num">${n}`),
		),
		totalKeys: html.includes("Total to be paid before the release of keys"),
		otherConditionsLabel: html.includes("Other Conditions"),
		otherConditionRows: uBlocksInOther >= 5,
		sigLineMain: html.includes("sig-line-main"),
		sigLineCount: (html.match(/sig-line/g) || []).length,
		appointmentAlsoRed:
			loa.html.includes("case-no") && loa.html.includes("#c00000"),
	};

	console.log("PAGE1_LO", JSON.stringify(page1, null, 2));

	const np = await findCase(["P001030", "P001024"]);
	if (!np) throw new Error("No NP case for page2 test");
	const [tx] = await db
		.select()
		.from(transactions)
		.where(eq(transactions.id, np.id))
		.limit(1);
	const [agent] = tx.agentId
		? await db
				.select({
					name: user.name,
					nickName: user.nickName,
					agentCode: user.agentCode,
				})
				.from(user)
				.where(eq(user.id, tx.agentId))
				.limit(1)
		: [null];
	const directory = await resolveCoAgentDirectory(tx.coBrokingData);
	const total = Number(tx.commissionAmount);
	const sst = Math.round(total * 0.08 * 100) / 100;
	const net = Math.round((total - sst) * 100) / 100;
	const formula = `${total.toFixed(2)}-${sst.toFixed(2)}=${net.toFixed(2)}`;

	const co = tx.coBrokingData as {
		agents?: Array<{
			agentName?: string;
			agencyName?: string;
			internalAgentId?: string;
			commissionSplit?: number;
		}>;
	} | null;

	const coLabels = (co?.agents ?? []).map((a) => {
		const profile = a.internalAgentId ? directory[a.internalAgentId] : undefined;
		const oldBad = a.agencyName ? `${a.agentName} (${a.agencyName})` : a.agentName;
		const name = a.agentName || profile?.name || "Co-agent";
		const code = profile?.agentCode?.trim() || null;
		const isCompany =
			/^devots/i.test(name) ||
			(code != null && !/^DT\d+/i.test(code) && /^devots$/i.test(code));
		const next = isCompany
			? name
			: code && /^DT\d+/i.test(code)
				? formatAgentPickerLabel({
						name,
						nickName: profile?.nickName,
						agentCode: code,
					})
				: name;
		return {
			oldBad,
			next,
			isCompany,
			hasBranchInNext: /\(PUCHONG\)|\(GENTING\)/i.test(next),
			hasAgentCode: /DT\d{5}/.test(next),
			split: a.commissionSplit,
		};
	});

	// Prefer P001024 for co-agent DT code check (has Hwang + Devots)
	const p001024 = await findCase(["P001024"]);
	let p001024Check: {
		labels: Array<{ next: string; hasBranchInNext: boolean; hasAgentCode: boolean; isCompany: boolean }>;
	} | null = null;
	if (p001024) {
		const [tx24] = await db
			.select()
			.from(transactions)
			.where(eq(transactions.id, p001024.id))
			.limit(1);
		const dir24 = await resolveCoAgentDirectory(tx24.coBrokingData);
		const co24 = tx24.coBrokingData as {
			agents?: Array<{
				agentName?: string;
				agencyName?: string;
				internalAgentId?: string;
			}>;
		} | null;
		p001024Check = {
			labels: (co24?.agents ?? []).map((a) => {
				const profile = a.internalAgentId ? dir24[a.internalAgentId] : undefined;
				const name = a.agentName || profile?.name || "Co-agent";
				const code = profile?.agentCode?.trim() || null;
				const isCompany =
					/^devots/i.test(name) ||
					(code != null && !/^DT\d+/i.test(code) && /^devots$/i.test(code));
				const next = isCompany
					? name
					: code && /^DT\d+/i.test(code)
						? formatAgentPickerLabel({
								name,
								nickName: profile?.nickName,
								agentCode: code,
							})
						: name;
				return {
					next,
					isCompany,
					hasBranchInNext: /\(PUCHONG\)|\(GENTING\)/i.test(next),
					hasAgentCode: /DT\d{5}/.test(next),
				};
			}),
		};
	}

	const page2 = {
		case: np.caseNo,
		agentLabel: formatAgentPickerLabel(agent ?? {}),
		formula,
		matchesSample13278: formula === "13278.40-1062.27=12216.13",
		coLabels,
		noBranchInCoLabels: coLabels.every((c) => !c.hasBranchInNext),
		p001024Check,
	};
	console.log("PAGE2_NP", JSON.stringify(page2, null, 2));

	const fail: string[] = [];
	if (!page1.caseNoRedClass) fail.push("LO CASE NO not red/styled");
	if (!page1.amtList || !page1.amtNums) fail.push("LO amount columns missing");
	if (!page1.otherConditionRows) fail.push("Other Conditions < 5 rows");
	if (!page1.sigLineMain || page1.sigLineCount < 8)
		fail.push("Signature extra rows insufficient");
	if (!page1.appointmentAlsoRed) fail.push("LOA CASE NO not red");
	if (!page2.noBranchInCoLabels) fail.push("Co-agent still shows branch");
	if (p001024Check) {
		for (const l of p001024Check.labels) {
			if (l.hasBranchInNext) fail.push(`P001024 still branch: ${l.next}`);
			if (!l.isCompany && !l.hasAgentCode)
				fail.push(`P001024 missing DT code: ${l.next}`);
		}
	}
	if (np.caseNo === "P001030" && !page2.matchesSample13278)
		fail.push("P001030 formula mismatch vs Lily sample");

	if (fail.length) {
		console.error("FAIL", fail);
		process.exit(1);
	}
	console.log("PASS page1+page2 local data checks");
	process.exit(0);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
