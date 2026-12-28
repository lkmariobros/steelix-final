"use client";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import {
	formatSstPayBy,
	isRentalTransactionType,
} from "@/features/transactions/payment-method-utils";
import { trpc } from "@/utils/trpc";
import { ChevronDown, FileText, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { TransactionDocumentsPanel } from "./transaction-documents-panel";
import { isDevotsBranchLabel } from "@/features/sales-entry/utils/co-broking-utils";
import { formatAgentPickerLabel } from "@/lib/agent-display";
import {
	formatRm,
	formatStatusLabel,
	formatTransactionDate,
	formatTransactionDateTime,
	getStatusBadgeClass,
} from "./transaction-detail-utils";

type Party = {
	name?: string;
	icNo?: string;
	email?: string;
	phone?: string;
	address?: string;
};

export type TransactionDetailRecord = {
	id: string;
	caseNo?: string | null;
	agentId?: string | null;
	bookingDate?: Date | string | null;
	projectName?: string | null;
	unitNo?: string | null;
	blockListingId?: string | null;
	transactionDate?: Date | string | null;
	marketType?: string | null;
	transactionType?: string | null;
	status?: string | null;
	commissionAmount?: string | number | null;
	commissionValue?: string | number | null;
	commissionType?: string | null;
	viewerRole?: "owner" | "co_broker" | null;
	myCommissionAmount?: number | null;
	notes?: string | null;
	/** Finance rejected the commission; cleared when the case is converted again. */
	commissionRejectedAt?: Date | string | null;
	commissionRejectNote?: string | null;
	isCoBroking?: boolean | null;
	propertyData?: {
		address?: string;
		propertyType?: string;
		price?: number;
		spaPrice?: number;
		nettPrice?: number;
		listingTitle?: string;
		bedrooms?: number;
		bathrooms?: number;
		area?: number;
		description?: string;
		offerDate?: string;
		submitDate?: string;
		rentFrom?: string;
		rentTo?: string;
		rentPeriod?: string;
		renewOptionYears?: number;
		earnestDeposit?: number;
		securityDeposit?: number;
		utilityDeposit?: number;
		sstPercent?: number;
		sstPayBy?: string;
		sstBearTransactionAgent?: number;
		sstBearCoBrokeAgent?: number;
		purchasingMethod?: string;
	} | null;
	clientData?: {
		name?: string;
		icNo?: string;
		email?: string;
		phone?: string;
		address?: string;
		type?: string;
		source?: string;
		notes?: string;
		additionalPurchasers?: Party[];
		vendors?: Party[];
	} | null;
	coBrokingData?: {
		agents?: Array<{
			agentName?: string;
			nickName?: string;
			agentCode?: string;
			agencyName?: string;
			commissionSplit?: number;
			agentEmail?: string;
			agentPhone?: string;
			contactInfo?: string;
			internalAgentId?: string;
		}>;
		agentName?: string;
		agencyName?: string;
		commissionSplit?: number;
		agentEmail?: string;
		agentPhone?: string;
		contactInfo?: string;
		internalAgentId?: string;
	} | null;
	/** Resolved co-agent profiles (id → name/nick/code) for Agent Code display. */
	coAgentDirectory?: Record<
		string,
		{ name?: string | null; nickName?: string | null; agentCode?: string | null }
	> | null;
	commissionBreakdown?: Record<string, unknown> | null;
	documents?:
		| {
				id?: string;
				name?: string;
				type?: string;
				url?: string;
				uploadedAt?: string;
		  }[]
		| null;
	createdAt?: Date | string | null;
	updatedAt?: Date | string | null;
	submittedAt?: Date | string | null;
};

function DetailRow({
	label,
	value,
}: {
	label: string;
	value: string | number | null | undefined;
}) {
	const display =
		value === null || value === undefined || value === "" ? "—" : String(value);
	return (
		<div className="min-w-0">
			<div className="text-muted-foreground text-xs">{label}</div>
			<div className="break-words text-sm">{display}</div>
		</div>
	);
}

function Section({
	title,
	children,
}: {
	title: string;
	children: React.ReactNode;
}) {
	return (
		<section className="space-y-3">
			<h3 className="font-semibold text-foreground text-sm">{title}</h3>
			{children}
		</section>
	);
}

function PartyCard({
	title,
	party,
}: {
	title: string;
	party: Party | null | undefined;
}) {
	return (
		<div className="rounded-lg border bg-muted/30 p-4">
			<p className="mb-3 font-medium text-sm">{title}</p>
			<div className="grid gap-3 sm:grid-cols-2">
				<DetailRow label="Name" value={party?.name} />
				<DetailRow label="IC / Passport" value={party?.icNo} />
				<DetailRow label="Phone" value={party?.phone} />
				<DetailRow label="Email" value={party?.email} />
				{party?.address ? (
					<div className="sm:col-span-2">
						<DetailRow label="Address" value={party.address} />
					</div>
				) : null}
			</div>
		</div>
	);
}

type EformKind =
	| "letter_of_appointment"
	| "letter_of_offer";

export function TransactionDetailView({
	tx,
	agentName,
	agentEmail,
	agentNickName,
	agentCode,
	allowDocumentUpload = false,
	allowDocumentDelete = true,
}: {
	tx: TransactionDetailRecord;
	agentName?: string | null;
	agentEmail?: string | null;
	agentNickName?: string | null;
	agentCode?: string | null;
	/** When true, show upload controls (admin anytime; agent even when case details are locked). */
	allowDocumentUpload?: boolean;
	/** False for co-broke agents: they can view/download but not delete. */
	allowDocumentDelete?: boolean;
}) {
	const prop = tx.propertyData;
	const client = tx.clientData;
	const bd = (tx.commissionBreakdown ?? null) as {
		grossCommission?: number;
		sstAmount?: number;
		sstPercent?: number;
		agentNetCommission?: number;
		spaPrice?: number;
		nettPrice?: number;
		commissionRatePercent?: number;
		[key: string]: unknown;
	} | null;
	const spa = prop?.spaPrice ?? prop?.price;
	const nett = prop?.nettPrice ?? prop?.price;
	const coBroking = tx.coBrokingData;
	const isSecondary = (tx.marketType ?? "").toLowerCase() === "secondary";
	const isRental = isRentalTransactionType(tx.transactionType);
	const agentLabel = formatAgentPickerLabel({
		name: agentName,
		nickName: agentNickName,
		agentCode,
		email: agentEmail,
	});
	const caseAgentShare =
		coBroking?.agents && coBroking.agents.length > 0
			? Math.max(
					0,
					100 -
						coBroking.agents.reduce(
							(s, a) => s + (Number(a.commissionSplit) || 0),
							0,
						),
				)
			: coBroking?.commissionSplit != null
				? Math.max(0, 100 - Number(coBroking.commissionSplit))
				: 100;
	const coAgentEntries =
		coBroking?.agents && coBroking.agents.length > 0
			? coBroking.agents
			: coBroking?.agentName || coBroking?.commissionSplit != null
				? [
						{
							agentName: coBroking.agentName,
							commissionSplit: coBroking.commissionSplit,
							agencyName: coBroking.agencyName,
							internalAgentId: coBroking.internalAgentId,
						},
					]
				: [];
	const coAgentDirectory = tx.coAgentDirectory ?? {};
	const sstPercent =
		prop?.sstPercent ?? bd?.sstPercent ?? (isSecondary ? 8 : undefined);
	const totalCommission = Number(tx.commissionAmount ?? bd?.grossCommission ?? 0);
	// Case detail always shows SST amount when % is known (even if Client pays / Approval SST=0).
	const sstAmount =
		bd?.sstAmount != null
			? Number(bd.sstAmount)
			: sstPercent != null && totalCommission > 0
				? Math.round(totalCommission * (Number(sstPercent) / 100) * 100) / 100
				: undefined;
	// Secondary: Net = Total (no SST deduct on screen).
	// New project: Net = Total − SST always (Lily 26.11.2026) — do not prefer breakdown.agentNetCommission.
	const netCommission = isSecondary
		? totalCommission > 0
			? totalCommission
			: undefined
		: sstAmount != null && totalCommission > 0
			? Math.round((totalCommission - sstAmount) * 100) / 100
			: totalCommission > 0
				? totalCommission
				: undefined;
	// Figure only (Lily, 15 Dec 2026) — no "total-sst=net" working shown.
	const netCommissionDisplay =
		netCommission != null ? formatRm(netCommission) : undefined;

	function coAgentDisplayLabel(a: {
		agentName?: string;
		nickName?: string;
		agentCode?: string;
		agencyName?: string;
		internalAgentId?: string;
	}): string {
		const profile = a.internalAgentId
			? coAgentDirectory[a.internalAgentId]
			: undefined;
		const code = a.agentCode?.trim() || profile?.agentCode?.trim() || null;
		const nick = a.nickName?.trim() || profile?.nickName?.trim() || null;
		const name =
			a.agentName?.trim() || profile?.name?.trim() || "Co-agent";
		const isCompanyShare =
			/^devots/i.test(name) ||
			(code != null && !/^DT\d+/i.test(code) && /^devots$/i.test(code));
		// Real agents: Name (Nick DT00008). Company share: plain name, never branch.
		if (!isCompanyShare && code && /^DT\d+/i.test(code)) {
			return formatAgentPickerLabel({
				name,
				nickName: nick,
				agentCode: code,
			});
		}
		if (isCompanyShare) return name;
		const agency = a.agencyName?.trim();
		if (
			agency &&
			!isDevotsBranchLabel(agency) &&
			agency.toLowerCase() !== "devots"
		) {
			return `${name} (${agency})`;
		}
		return name;
	}
	const marketLabel = isSecondary
		? "Secondary"
		: (tx.marketType ?? "").toLowerCase() === "primary"
			? "Primary"
			: tx.marketType;
	const typeLabel = isRental
		? "Rental"
		: isSecondary
			? "Subsale"
			: tx.transactionType === "sale"
				? "New Project"
				: tx.transactionType;

	const generateForm = trpc.transactions.generateLetterheadForm.useMutation({
		onSuccess: (result) => {
			// Print the form from a hidden frame so the browser's print box opens
			// straight away (choose "Save as PDF"). No .html download, no popup.
			document.getElementById("eform-print-frame")?.remove();
			const frame = document.createElement("iframe");
			frame.id = "eform-print-frame";
			frame.setAttribute("aria-hidden", "true");
			frame.style.cssText =
				"position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;";
			const pdfName = result.fileName.replace(/\.html?$/i, "");
			const pageTitle = document.title;
			frame.onload = () => {
				const win = frame.contentWindow;
				if (!win) {
					toast.error("Failed to open the eForm. Please try again.");
					return;
				}
				// Chrome names the PDF after the page title.
				try {
					win.document.title = pdfName;
				} catch {
					// ignore: the title is only for the PDF file name
				}
				document.title = pdfName;
				const restoreTitle = () => {
					document.title = pageTitle;
				};
				win.addEventListener("afterprint", restoreTitle, { once: true });
				setTimeout(restoreTitle, 60_000);
				win.focus();
				win.print();
			};
			frame.srcdoc = result.html;
			document.body.appendChild(frame);
			toast.success("eForm ready — choose \"Save as PDF\" in the print box");
		},
		onError: (e) => toast.error(e.message || "Failed to generate eForm"),
	});

	const openEform = (formType: EformKind) => {
		generateForm.mutate({ id: tx.id, formType });
	};

	const landlords: Party[] = isRental
		? [
				{
					name: client?.name,
					icNo: client?.icNo,
					email: client?.email,
					phone: client?.phone,
					address: client?.address,
				},
				...(client?.additionalPurchasers ?? []),
			].filter((p) => p.name?.trim())
		: [];
	const tenants: Party[] = isRental
		? (client?.vendors ?? []).filter((p) => p.name?.trim())
		: [];
	const purchasers: Party[] = !isRental
		? [
				{
					name: client?.name,
					icNo: client?.icNo,
					email: client?.email,
					phone: client?.phone,
					address: client?.address,
				},
				...(client?.additionalPurchasers ?? []),
			].filter((p) => p.name?.trim())
		: [];
	const vendors: Party[] = !isRental
		? (client?.vendors ?? []).filter((p) => p.name?.trim())
		: [];

	return (
		<div className="space-y-8">
			{tx.commissionRejectedAt ? (
				<div className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm">
					<p className="font-semibold text-destructive">
						Commission rejected on {formatTransactionDate(tx.commissionRejectedAt)}
					</p>
					<p className="mt-0.5 text-muted-foreground">
						Finance sent this case back to Verified. Fix it, then convert it
						again to send the commission back to Approval.
					</p>
					{tx.commissionRejectNote?.trim() ? (
						<p className="mt-2 whitespace-pre-line">
							<span className="font-medium">Comment:</span>{" "}
							{tx.commissionRejectNote.trim()}
						</p>
					) : null}
				</div>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				{tx.caseNo ? (
					<Badge variant="outline" className="font-mono">
						{tx.caseNo}
					</Badge>
				) : null}
				<Badge className={getStatusBadgeClass(tx.status)}>
					{formatStatusLabel(tx.status)}
				</Badge>
				{marketLabel ? (
					<Badge variant="outline" className="capitalize">
						{marketLabel} market
					</Badge>
				) : null}
				{typeLabel ? (
					<Badge variant="outline" className="capitalize">
						{typeLabel}
					</Badge>
				) : null}
				{isSecondary ? (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								type="button"
								size="sm"
								variant="outline"
								className="ml-auto gap-1.5"
								disabled={generateForm.isPending}
							>
								{generateForm.isPending ? (
									<Loader2 className="size-3.5 animate-spin" />
								) : (
									<FileText className="size-3.5" />
								)}
								Generate eForm
								<ChevronDown className="size-3.5 opacity-70" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							<DropdownMenuItem
								onClick={() => openEform("letter_of_appointment")}
							>
								Letter Of Appointment
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => openEform("letter_of_offer")}>
								Letter Of Offer
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>

			{(agentName || agentEmail || coAgentEntries.length > 0) && (
				<>
					<Section title="Agent">
						<div className="grid gap-3 rounded-lg border bg-muted/30 p-4 sm:grid-cols-2">
							<div>
								<p className="text-muted-foreground text-xs">Agent</p>
								<p className="font-medium text-sm">{agentLabel}</p>
								<p className="text-muted-foreground text-sm">
									{caseAgentShare}%
								</p>
							</div>
							{coAgentEntries.map((a, i) => (
								<div key={`${a.agentName ?? "co"}-${i}`}>
									<p className="text-muted-foreground text-xs">Co-agent</p>
									<p className="font-medium text-sm">
										{coAgentDisplayLabel(a)}
									</p>
									<p className="text-muted-foreground text-sm">
										{Number(a.commissionSplit) || 0}%
									</p>
								</div>
							))}
						</div>
					</Section>
					<Separator />
				</>
			)}

			<Section title="Deal & property">
				<div className="grid gap-3 rounded-lg border bg-muted/30 p-4 sm:grid-cols-2">
					{isSecondary ? (
						<>
							<DetailRow label="Market" value={marketLabel} />
							<DetailRow label="Type" value={typeLabel} />
							<div className="sm:col-span-2">
								<DetailRow label="Address" value={prop?.address} />
							</div>
							<DetailRow label="Property Type" value={prop?.propertyType} />
							{isRental ? (
								<>
									<DetailRow
										label="Monthly Rental"
										value={
											prop?.price != null ? formatRm(prop.price) : undefined
										}
									/>
									<DetailRow
										label="Earnest Deposit"
										value={
											prop?.earnestDeposit != null
												? formatRm(prop.earnestDeposit)
												: undefined
										}
									/>
									<DetailRow
										label="Security Deposit"
										value={
											prop?.securityDeposit != null
												? formatRm(prop.securityDeposit)
												: undefined
										}
									/>
									<DetailRow
										label="Utility Deposit"
										value={
											prop?.utilityDeposit != null
												? formatRm(prop.utilityDeposit)
												: undefined
										}
									/>
									<DetailRow
										label="Offer Date"
										value={formatTransactionDate(prop?.offerDate)}
									/>
									<DetailRow
										label="Submit Date"
										value={formatTransactionDate(prop?.submitDate)}
									/>
									<DetailRow
										label="Rent From"
										value={formatTransactionDate(prop?.rentFrom)}
									/>
									<DetailRow
										label="Rent To"
										value={formatTransactionDate(prop?.rentTo)}
									/>
									<DetailRow
										label="Rent Period"
										value={prop?.rentPeriod}
									/>
									<DetailRow
										label="Renew Option"
										value={
											prop?.renewOptionYears != null
												? `${prop.renewOptionYears} year${
														prop.renewOptionYears === 1 ? "" : "s"
													}`
												: undefined
										}
									/>
								</>
							) : (
								<>
									<DetailRow
										label="SPA Price"
										value={spa !== undefined ? formatRm(spa) : undefined}
									/>
									<DetailRow
										label="Net Price"
										value={nett !== undefined ? formatRm(nett) : undefined}
									/>
									<DetailRow
										label="Earnest Deposit"
										value={
											prop?.earnestDeposit != null
												? formatRm(prop.earnestDeposit)
												: undefined
										}
									/>
									<DetailRow
										label="Booking Date"
										value={formatTransactionDate(
											tx.bookingDate ?? tx.transactionDate,
										)}
									/>
									<DetailRow
										label="Purchasing Method"
										value={
											prop?.purchasingMethod
												? prop.purchasingMethod === "cash"
													? "Cash"
													: prop.purchasingMethod === "loan"
														? "Loan"
														: prop.purchasingMethod
												: undefined
										}
									/>
								</>
							)}
						</>
					) : (
						<>
							<DetailRow
								label="Booking / transaction date"
								value={formatTransactionDate(
									tx.bookingDate ?? tx.transactionDate,
								)}
							/>
							<DetailRow label="Project" value={tx.projectName ?? undefined} />
							<DetailRow label="Block / listing" value={prop?.listingTitle} />
							<DetailRow label="Unit no." value={tx.unitNo ?? undefined} />
							<DetailRow
								label="SPA price"
								value={spa !== undefined ? formatRm(spa) : undefined}
							/>
							<DetailRow
								label="Nett price"
								value={nett !== undefined ? formatRm(nett) : undefined}
							/>
							<DetailRow label="Property address" value={prop?.address} />
							<DetailRow label="Property type" value={prop?.propertyType} />
						</>
					)}
					{(prop?.bedrooms || prop?.bathrooms || prop?.area) && (
						<DetailRow
							label="Specifications"
							value={[
								prop?.bedrooms != null ? `${prop.bedrooms} bed` : null,
								prop?.bathrooms != null ? `${prop.bathrooms} bath` : null,
								prop?.area != null ? `${prop.area} sq ft` : null,
							]
								.filter(Boolean)
								.join(", ")}
						/>
					)}
					{prop?.description?.trim() ? (
						<div className="sm:col-span-2">
							<DetailRow label="Description" value={prop.description} />
						</div>
					) : null}
				</div>
			</Section>

			<Separator />

			{isSecondary ? (
				isRental ? (
					<Section title="Parties">
						<div className="space-y-4">
							{(landlords.length ? landlords : [null]).map((party, i) => (
								<PartyCard
									key={`landlord-${i}`}
									title={
										landlords.length > 1 ? `Landlord ${i + 1}` : "Landlord"
									}
									party={party}
								/>
							))}
							{(tenants.length ? tenants : [null]).map((party, i) => (
								<PartyCard
									key={`tenant-${i}`}
									title={tenants.length > 1 ? `Tenant ${i + 1}` : "Tenant"}
									party={party}
								/>
							))}
						</div>
					</Section>
				) : (
					<Section title="Parties">
						<div className="space-y-4">
							{(purchasers.length ? purchasers : [null]).map((party, i) => (
								<PartyCard
									key={`purchaser-${i}`}
									title={
										purchasers.length > 1
											? `Purchaser ${i + 1}`
											: "Purchaser"
									}
									party={party}
								/>
							))}
							{(vendors.length ? vendors : [null]).map((party, i) => (
								<PartyCard
									key={`vendor-${i}`}
									title={vendors.length > 1 ? `Vendor ${i + 1}` : "Vendor"}
									party={party}
								/>
							))}
						</div>
					</Section>
				)
			) : (
				<Section title="Client">
					<div className="grid gap-3 rounded-lg border bg-muted/30 p-4 sm:grid-cols-2">
						<DetailRow label="Name" value={client?.name} />
						<DetailRow label="Type" value={client?.type} />
						<DetailRow label="IC no." value={client?.icNo} />
						<DetailRow label="Phone" value={client?.phone} />
						<DetailRow label="Email" value={client?.email} />
						<DetailRow label="Source" value={client?.source} />
						{client?.address ? (
							<div className="sm:col-span-2">
								<DetailRow label="Address" value={client.address} />
							</div>
						) : null}
						{client?.notes?.trim() ? (
							<div className="sm:col-span-2">
								<DetailRow label="Client notes" value={client.notes} />
							</div>
						) : null}
					</div>
				</Section>
			)}

			{!isSecondary ? (
				<>
					<Separator />
					<Section title="Representation">
						<div className="rounded-lg border bg-muted/30 p-4">
							<DetailRow
								label="Type"
								value={
									tx.isCoBroking ? "Co-broking" : "Direct representation"
								}
							/>
							{tx.isCoBroking && coBroking ? (
								<div className="mt-3 grid gap-3 sm:grid-cols-2">
									<DetailRow
										label="Co-broker name"
										value={coBroking.agentName}
									/>
									<DetailRow label="Agency" value={coBroking.agencyName} />
									<DetailRow
										label="Phone"
										value={coBroking.agentPhone ?? coBroking.contactInfo}
									/>
									<DetailRow label="Email" value={coBroking.agentEmail} />
									<DetailRow
										label="Commission split"
										value={
											coBroking.commissionSplit != null
												? tx.viewerRole === "co_broker"
													? `Your share ${coBroking.commissionSplit}% / Case owner ${100 - coBroking.commissionSplit}%`
													: `Co-broker ${coBroking.commissionSplit}% / You ${100 - coBroking.commissionSplit}%`
												: undefined
										}
									/>
								</div>
							) : null}
						</div>
					</Section>
				</>
			) : null}

			<Separator />

			<Section title="Commission">
				<div className="grid gap-3 rounded-lg border bg-muted/30 p-4 sm:grid-cols-2">
					<DetailRow label="Commission type" value={tx.commissionType} />
					{!isSecondary || !isRental ? (
						<DetailRow
							label="Rate / value"
							value={
								tx.commissionType === "percentage" && tx.commissionValue != null
									? `${tx.commissionValue}%`
									: tx.commissionValue != null
										? formatRm(tx.commissionValue)
										: undefined
							}
						/>
					) : null}
					<DetailRow
						label="Total commission"
						value={
							totalCommission > 0 ? formatRm(totalCommission) : undefined
						}
					/>
					<DetailRow
						label="SST Percent"
						value={sstPercent != null ? `${sstPercent}%` : undefined}
					/>
					<DetailRow
						label="SST Amount"
						value={sstAmount != null ? formatRm(sstAmount) : undefined}
					/>
					<DetailRow
						label="Net Commission"
						value={netCommissionDisplay}
					/>
					{isSecondary ? (
						<>
							<DetailRow
								label="SST Pay By"
								value={formatSstPayBy(prop?.sstPayBy)}
							/>
							{prop?.sstPayBy === "agent" ? (
								<>
									<DetailRow
										label="SST borne — Transaction agent"
										value={
											prop.sstBearTransactionAgent != null
												? formatRm(prop.sstBearTransactionAgent)
												: undefined
										}
									/>
									<DetailRow
										label="SST borne — Co-broke agent"
										value={
											prop.sstBearCoBrokeAgent != null
												? formatRm(prop.sstBearCoBrokeAgent)
												: undefined
										}
									/>
								</>
							) : null}
							{isRental && prop?.renewOptionYears != null ? (
								<DetailRow
									label="Renew Option"
									value={`${prop.renewOptionYears} year${
										prop.renewOptionYears === 1 ? "" : "s"
									}`}
								/>
							) : null}
						</>
					) : null}
					{tx.myCommissionAmount != null ? (
						<DetailRow
							label={
								tx.viewerRole === "co_broker"
									? "Your co-broker share"
									: "Your commission"
							}
							value={formatRm(tx.myCommissionAmount)}
						/>
					) : null}
				</div>
			</Section>

			<Separator />

			<Section title="Documents & notes">
				<div className="space-y-4 rounded-lg border bg-muted/30 p-4">
					<div className="space-y-2">
						<p className="text-muted-foreground text-xs">Documents</p>
						<TransactionDocumentsPanel
							transactionId={tx.id}
							fallbackDocuments={tx.documents}
							allowUpload={allowDocumentUpload}
							allowDelete={allowDocumentDelete}
						/>
					</div>
					{tx.notes?.trim() ? (
						<div>
							<p className="mb-1 text-muted-foreground text-xs">
								Additional notes
							</p>
							<p className="whitespace-pre-wrap text-sm">{tx.notes}</p>
						</div>
					) : null}
				</div>
			</Section>

			<Separator />

			<Section title="Record">
				<div className="grid gap-3 rounded-lg border bg-muted/30 p-4 sm:grid-cols-2">
					<DetailRow label="Transaction ID" value={tx.id} />
					<DetailRow
						label="Created"
						value={formatTransactionDateTime(tx.createdAt)}
					/>
					<DetailRow
						label="Last updated"
						value={formatTransactionDateTime(tx.updatedAt)}
					/>
					{tx.submittedAt ? (
						<DetailRow
							label="Submitted"
							value={formatTransactionDateTime(tx.submittedAt)}
						/>
					) : null}
				</div>
			</Section>
		</div>
	);
}
