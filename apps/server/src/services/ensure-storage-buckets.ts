import { supabaseAdmin, isSupabaseConfigured } from "../utils/supabase";

/** Buckets required by transaction docs, portal files, and agent profiles. */
const REQUIRED_BUCKETS = [
	"transaction-documents",
	"profile-files",
	"portal-files",
] as const;

/** Default for docs/profiles. Company Drive needs 5GB (portal-files or profile-files alias). */
const DEFAULT_BUCKET_FILE_SIZE_LIMIT = 52_428_800;
const PORTAL_BUCKET_FILE_SIZE_LIMIT = 5 * 1024 * 1024 * 1024;

function isPortalDriveBucket(name: string): boolean {
	const configured = process.env.PORTAL_FILES_BUCKET?.trim();
	return (
		name === "portal-files" ||
		name === "profile-files" ||
		(!!configured && name === configured)
	);
}

function fileSizeLimitForBucket(name: string): number {
	return isPortalDriveBucket(name)
		? PORTAL_BUCKET_FILE_SIZE_LIMIT
		: DEFAULT_BUCKET_FILE_SIZE_LIMIT;
}

let ensurePromise: Promise<void> | null = null;

/** Clear cached ensure result so the next call re-checks Supabase. */
export function resetStorageBucketEnsure(): void {
	ensurePromise = null;
}

/**
 * Ensure Supabase Storage buckets exist (idempotent).
 * After Singapore cutover, empty projects return "The related resource does not exist"
 * until these buckets are created.
 */
export async function ensureStorageBuckets(): Promise<void> {
	if (!isSupabaseConfigured || !supabaseAdmin) return;
	if (!ensurePromise) {
		ensurePromise = (async () => {
			const { data: existing, error: listError } =
				await supabaseAdmin.storage.listBuckets();
			if (listError) {
				console.warn(
					"[storage] listBuckets failed:",
					listError.message,
				);
				return;
			}
			const have = new Set((existing ?? []).map((b) => b.name));
			for (const name of REQUIRED_BUCKETS) {
				const fileSizeLimit = fileSizeLimitForBucket(name);
				if (!have.has(name)) {
					const { error } = await supabaseAdmin.storage.createBucket(name, {
						public: false,
						fileSizeLimit,
					});
					if (error && !/already exists/i.test(error.message)) {
						console.warn(`[storage] createBucket ${name}:`, error.message);
					} else {
						console.log(`✅ Storage bucket ready: ${name}`);
					}
					continue;
				}
				// Align existing Company Drive bucket to 5GB (createBucket alone won't update).
				if (isPortalDriveBucket(name)) {
					const { error } = await supabaseAdmin.storage.updateBucket(name, {
						public: false,
						fileSizeLimit,
					});
					if (error) {
						console.warn(`[storage] updateBucket ${name}:`, error.message);
					}
				}
			}
		})().catch((e) => {
			ensurePromise = null;
			console.warn(
				"[storage] ensureStorageBuckets failed:",
				e instanceof Error ? e.message : e,
			);
		});
	}
	await ensurePromise;
}
