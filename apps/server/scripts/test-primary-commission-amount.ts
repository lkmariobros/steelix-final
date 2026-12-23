/**
 * Pure checks for unlockedPrimaryCommissionAmount (Lily, P001042, 23 Dec 2026).
 * Run: bun run scripts/test-primary-commission-amount.ts
 */
import { unlockedPrimaryCommissionAmount as amt } from "../src/services/commission-calculation";

let failed = 0;
const check = (name: string, got: unknown, want: unknown) => {
	const ok = got === want;
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};

const base = { marketType: "primary", commissionType: "percentage" };

check(
	"P001042 2% x 650,300",
	amt({ ...base, commissionValue: "2.00", propertyData: { price: 929000, rebateAmount: 278700, nettPrice: 650300 } }),
	"13006.00",
);
check(
	"P001022 2% x 642,910",
	amt({ ...base, commissionValue: "2.00", propertyData: { nettPrice: 642910 } }),
	"12858.20",
);
check(
	"P001025 1.6% x 1,076,388.65",
	amt({ ...base, commissionValue: "1.60", propertyData: { nettPrice: 1076388.65 } }),
	"17222.22",
);
check(
	"no nettPrice: price - rebate",
	amt({ ...base, commissionValue: 2, propertyData: { price: 929000, rebateAmount: 278700 } }),
	"13006.00",
);
check("secondary: not applied", amt({ ...base, marketType: "secondary", commissionValue: 2, propertyData: { nettPrice: 650300 } }), null);
check("fixed type: not applied", amt({ ...base, commissionType: "fixed", commissionValue: 2, propertyData: { nettPrice: 650300 } }), null);
check(
	"locked (snapshot): not applied",
	amt({ ...base, commissionValue: 2, propertyData: { nettPrice: 650300 }, commissionSchemeSnapshot: { commissionPercent: 2 } }),
	null,
);
check("no rate: not applied", amt({ ...base, commissionValue: "0", propertyData: { nettPrice: 650300 } }), null);
check("no price: not applied", amt({ ...base, commissionValue: 2, propertyData: null }), null);

console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
