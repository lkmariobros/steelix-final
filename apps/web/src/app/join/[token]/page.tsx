"use client";

import { Button } from "@/components/ui/button";
import {
	Card,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { BRAND_LOGO_SRC, BRAND_NAME } from "@/lib/brand";
import { trpc } from "@/utils/trpc";
import { RiLoader4Line } from "@remixicon/react";
import { useParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { RecruitmentFormFields } from "@/features/erecruitment/recruitment-form-fields";
import {
	EMPTY_RECRUITMENT_FORM,
	type RecruitmentDocKey,
	type RecruitmentFormState,
	type RecruitmentUploadedDoc,
} from "@/features/erecruitment/types";
import { readFileAsBase64 } from "@/features/erecruitment/utils";

const MAX_FILE_BYTES = 10 * 1024 * 1024;

const DOC_LABELS: Record<RecruitmentDocKey, string> = {
	icFront: "IC front",
	icBack: "IC back",
	registrationFeeReceipt: "registration fee receipt",
};

function docsStorageKey(token: string) {
	return `erecruitment-docs:${token}`;
}

function isDocReady(doc?: RecruitmentUploadedDoc | null): boolean {
	return Boolean(doc?.storagePath || doc?.dataUrl);
}

function missingDocLabels(
	documents: Partial<Record<RecruitmentDocKey, RecruitmentUploadedDoc>>,
): string[] {
	return (Object.keys(DOC_LABELS) as RecruitmentDocKey[])
		.filter((key) => !isDocReady(documents[key]))
		.map((key) => DOC_LABELS[key]);
}

function uploadErrorMessage(error: unknown): string {
	const msg =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: "Upload failed";
	if (
		/Request Entity Too Large/i.test(msg) ||
		/Unexpected token ['"]?R['"]?/i.test(msg) ||
		(/not valid JSON/i.test(msg) && /Request En/i.test(msg))
	) {
		return "Upload rejected: file too large for the API proxy. Please re-select the file.";
	}
	return msg;
}

export default function JoinRecruitmentPage() {
	const params = useParams<{ token: string }>();
	const token = params.token;

	const [submitted, setSubmitted] = useState(false);
	const [acceptedPolicy, setAcceptedPolicy] = useState(false);
	const [acceptedNda, setAcceptedNda] = useState(false);
	const [documents, setDocuments] = useState<
		Partial<Record<RecruitmentDocKey, RecruitmentUploadedDoc>>
	>({});
	const [uploadingDoc, setUploadingDoc] = useState<RecruitmentDocKey | null>(
		null,
	);
	const [uploadErrors, setUploadErrors] = useState<
		Partial<Record<RecruitmentDocKey, string>>
	>({});
	const [form, setForm] = useState<RecruitmentFormState>(EMPTY_RECRUITMENT_FORM);

	const linkQuery = trpc.erecruitment.getLinkByToken.useQuery(
		{ token },
		{ enabled: !!token },
	);

	useEffect(() => {
		if (!token || typeof window === "undefined") return;
		try {
			const raw = sessionStorage.getItem(docsStorageKey(token));
			if (!raw) return;
			const parsed = JSON.parse(raw) as Partial<
				Record<RecruitmentDocKey, RecruitmentUploadedDoc>
			>;
			setDocuments(parsed);
		} catch {
			// ignore corrupt cache
		}
	}, [token]);

	useEffect(() => {
		if (!token || typeof window === "undefined") return;
		try {
			sessionStorage.setItem(docsStorageKey(token), JSON.stringify(documents));
		} catch {
			// quota / private mode
		}
	}, [documents, token]);

	useEffect(() => {
		if (!linkQuery.data) return;
		setForm((prev) => ({
			...prev,
			fullName: prev.fullName || linkQuery.data.inviteeName || "",
			email: prev.email || linkQuery.data.inviteeEmail || "",
		}));
	}, [linkQuery.data]);

	const uploadSessionMutation =
		trpc.erecruitment.createUploadSession.useMutation();
	const uploadMutation = trpc.erecruitment.uploadDocument.useMutation();
	const submitMutation = trpc.erecruitment.submitApplication.useMutation({
		onSuccess: () => {
			setSubmitted(true);
			if (token) {
				try {
					sessionStorage.removeItem(docsStorageKey(token));
				} catch {
					// ignore
				}
			}
			toast.success("Application submitted successfully");
		},
		onError: (e) => toast.error(e.message),
	});

	const setField = (key: keyof RecruitmentFormState, value: string) => {
		setForm((prev) => ({ ...prev, [key]: value }));
	};

	const handleUpload = async (key: RecruitmentDocKey, file: File | null) => {
		if (!file || !token) return;

		if (file.size > MAX_FILE_BYTES) {
			const msg = "Each file must be under 10MB";
			setUploadErrors((prev) => ({ ...prev, [key]: msg }));
			toast.error(msg);
			return;
		}

		const fileType = file.type || "application/octet-stream";
		setUploadingDoc(key);
		setUploadErrors((prev) => {
			const next = { ...prev };
			delete next[key];
			return next;
		});
		// Clear previous success for this slot until upload finishes
		setDocuments((prev) => {
			const next = { ...prev };
			delete next[key];
			return next;
		});

		try {
			try {
				const session = await uploadSessionMutation.mutateAsync({
					token,
					category: key,
					fileName: file.name,
					fileType,
					fileSize: file.size,
				});
				const res = await fetch(session.signedUrl, {
					method: "PUT",
					body: file,
					headers: { "Content-Type": fileType },
				});
				if (!res.ok) {
					const detail = await res.text().catch(() => "");
					throw new Error(
						detail
							? `Direct upload failed (${res.status}): ${detail.slice(0, 120)}`
							: `Direct upload failed (${res.status})`,
					);
				}
				setDocuments((prev) => ({
					...prev,
					[key]: {
						fileName: file.name,
						fileType,
						storagePath: session.storagePath,
						uploadedAt: new Date().toISOString(),
					},
				}));
			} catch (directErr) {
				// Fallback for environments without signed upload / storage
				const base64Data = await readFileAsBase64(file);
				const uploaded = await uploadMutation.mutateAsync({
					token,
					category: key,
					fileName: file.name,
					fileType,
					fileSize: file.size,
					base64Data,
				});
				const saved: RecruitmentUploadedDoc = {
					fileName: uploaded.fileName,
					fileType: uploaded.fileType,
					uploadedAt: uploaded.uploadedAt,
					...("storagePath" in uploaded && uploaded.storagePath
						? { storagePath: uploaded.storagePath }
						: {}),
					...("dataUrl" in uploaded && uploaded.dataUrl
						? { dataUrl: uploaded.dataUrl }
						: {}),
				};
				if (!isDocReady(saved)) {
					throw directErr instanceof Error
						? directErr
						: new Error("Upload did not return a saved file reference");
				}
				setDocuments((prev) => ({ ...prev, [key]: saved }));
			}
			toast.success(`${DOC_LABELS[key]} uploaded`);
		} catch (e) {
			const msg = uploadErrorMessage(e);
			setUploadErrors((prev) => ({ ...prev, [key]: msg }));
			toast.error(`${DOC_LABELS[key]}: ${msg}`);
		} finally {
			setUploadingDoc(null);
		}
	};

	const missing = useMemo(() => missingDocLabels(documents), [documents]);
	const canSubmit =
		acceptedPolicy &&
		acceptedNda &&
		missing.length === 0 &&
		!uploadingDoc &&
		!submitMutation.isPending;

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		if (!acceptedPolicy || !acceptedNda) {
			toast.error("Please accept company policy and NDA");
			return;
		}
		if (uploadingDoc) {
			toast.error(
				`Please wait for ${DOC_LABELS[uploadingDoc]} to finish uploading`,
			);
			return;
		}
		const stillMissing = missingDocLabels(documents);
		if (stillMissing.length > 0) {
			toast.error(
				`Please finish uploading: ${stillMissing.join(", ")}. Wait until each field shows “Uploaded”.`,
			);
			return;
		}

		submitMutation.mutate({
			token,
			...form,
			documents: {
				icFront: documents.icFront,
				icBack: documents.icBack,
				registrationFeeReceipt: documents.registrationFeeReceipt,
			},
			acceptedCompanyPolicy: true,
			acceptedNda: true,
		});
	};

	if (linkQuery.isLoading) {
		return (
			<div className="flex min-h-screen items-center justify-center p-6">
				<RiLoader4Line className="size-8 animate-spin text-primary" />
			</div>
		);
	}

	if (!linkQuery.data || linkQuery.data.expired) {
		return (
			<div className="flex min-h-screen items-center justify-center p-6">
				<Card className="w-full max-w-md">
					<CardHeader>
						<CardTitle>Link unavailable</CardTitle>
						<CardDescription>
							This recruitment link is invalid, expired, or already used. Please
							contact your recruiter for a new link.
						</CardDescription>
					</CardHeader>
				</Card>
			</div>
		);
	}

	if (submitted) {
		return (
			<div className="flex min-h-screen items-center justify-center p-6">
				<Card className="w-full max-w-md text-center">
					<CardHeader>
						<CardTitle>Application submitted</CardTitle>
						<CardDescription>
							Thank you. Your application has been sent to admin for review and
							approval.
						</CardDescription>
					</CardHeader>
				</Card>
			</div>
		);
	}

	const link = linkQuery.data;

	return (
		<div className="min-h-screen bg-muted/30 py-8">
			<div className="mx-auto w-full max-w-3xl space-y-6 px-4">
				<div className="text-center">
					<img
						src={BRAND_LOGO_SRC}
						width={48}
						height={48}
						alt={`${BRAND_NAME} logo`}
						className="mx-auto mb-3 size-12 rounded-full object-cover"
					/>
					<h1 className="font-bold text-2xl">{BRAND_NAME} eRecruitment</h1>
					<p className="mt-1 text-muted-foreground text-sm">
						Recruited by{" "}
						<span className="font-medium text-foreground">
							{link.recruiterName}
						</span>
					</p>
				</div>

				<form onSubmit={handleSubmit} className="space-y-6">
					<RecruitmentFormFields
						form={form}
						onFieldChange={setField}
						documents={documents}
						onDocumentSelect={(key, file) => void handleUpload(key, file)}
						acceptedPolicy={acceptedPolicy}
						onAcceptedPolicyChange={setAcceptedPolicy}
						acceptedNda={acceptedNda}
						onAcceptedNdaChange={setAcceptedNda}
						uploadingDoc={uploadingDoc}
						uploadErrors={uploadErrors}
					/>

					{missing.length > 0 ? (
						<p className="text-center text-muted-foreground text-sm">
							Still needed: {missing.join(", ")}. Selecting a photo is not
							enough — wait until each field shows Uploaded.
						</p>
					) : null}

					<Button
						type="submit"
						className="w-full"
						disabled={!canSubmit}
					>
						{submitMutation.isPending
							? "Submitting..."
							: uploadingDoc
								? `Uploading ${DOC_LABELS[uploadingDoc]}...`
								: "Submit application"}
					</Button>
				</form>
			</div>
		</div>
	);
}
