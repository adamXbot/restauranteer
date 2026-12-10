import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readRestaurant } from './reader';
import { isMocFile } from './moc';
import { restaurantsDir } from '../config';
import { upsertRestaurant, deleteRestaurantByPath, listKnownPaths } from '../db/queries';
import {
	pruneMissingDuplicatePaths,
	removeDuplicateFileByPath
} from '../db/duplicateQueries';
import { stemOfPath } from './syncConflictPattern';
import { setMeta } from '../db/schema';
import { recordVaultDeletion } from '../sync/tombstones';
import { log } from '../log';

export type ReconcileResult = {
	added: number;
	updated: number;
	removed: number;
	skipped: number;
	errors: number;
	duplicates?: number;
	skippedOrphanPruning?: boolean;
	warning?: string | null;
	icloudPlaceholders?: number;
};

export type ReconcileOptions = {
	force?: boolean;
};

type ScanResult = {
	files: string[];
	dirMissing: boolean;
	icloudPlaceholders: number;
};

export async function fullReconcile(options?: ReconcileOptions): Promise<ReconcileResult> {
	log.info('Starting full vault reconcile', options?.force ? { force: true } : undefined);
	setMeta('reconcile_in_progress', '1');

	const dir = restaurantsDir();
	const { files, dirMissing, icloudPlaceholders } = await scanRestaurantsDir(dir);
	files.sort();
	const known = listKnownPaths();
	const nonMocFiles = files.filter((f) => !isMocFile(f));
	const knownStems = new Set(nonMocFiles.map((f) => stemOfPath(f)));
	const seenPaths = new Set<string>(nonMocFiles);

	let added = 0;
	let updated = 0;
	let skipped = 0;
	let errors = 0;
	let duplicates = 0;
	let restaurantFilesSeen = 0;

	for (const filePath of files) {
		if (isMocFile(filePath)) {
			skipped++;
			continue;
		}
		restaurantFilesSeen++;
		try {
			const rf = await readRestaurant(filePath);
			if (!rf.frontmatter.id) {
				log.warn('Skipping file without id', { filePath });
				skipped++;
				known.delete(filePath);
				continue;
			}
			const prevSha = known.get(filePath);
			const outcome = upsertRestaurant(rf, { knownStems });
			if (outcome === 'duplicate') {
				duplicates++;
			} else if (prevSha == null) {
				added++;
			} else if (prevSha !== rf.sha256) {
				updated++;
			}
			known.delete(filePath);
		} catch (err) {
			log.error('Failed to index file', { filePath, error: String(err) });
			errors++;
		}
	}

	// Never treat a file that is still present on disk (e.g. a demoted incumbent
	// now tracked in `duplicate_files`) as a deleted orphan.
	for (const seen of seenPaths) {
		known.delete(seen);
	}

	// §H1 Empty-scan & cloud-eviction safety guard:
	// Never mass-prune DB rows or emit sync tombstones when the vault appears
	// unmounted, scanned empty after previously holding >= 3 restaurants, or
	// contains cloud-evicted `.icloud` placeholders (unless forced).
	const guardTriggered =
		!options?.force &&
		known.size > 0 &&
		(icloudPlaceholders > 0 ||
			(restaurantFilesSeen === 0 && (dirMissing || known.size >= 3)));

	if (guardTriggered) {
		const noun = known.size === 1 ? 'restaurant' : 'restaurants';
		let warning: string;
		if (icloudPlaceholders > 0) {
			const placeholderNoun =
				icloudPlaceholders === 1 ? 'placeholder was' : 'placeholders were';
			warning = `Skipped pruning ${known.size} missing ${noun} because ${icloudPlaceholders} iCloud ${placeholderNoun} detected. Wait for cloud sync to finish or run a forced reconcile.`;
		} else if (dirMissing) {
			warning = `Skipped pruning ${known.size} ${noun} because the vault restaurants directory is missing or unmounted. Verify your vault mount or run a forced reconcile.`;
		} else {
			warning = `Skipped pruning ${known.size} ${noun} because the vault scan found 0 restaurant files. Verify your vault mount/sync state or run a forced reconcile.`;
		}

		log.warn('Reconcile safety guard triggered — skipping orphan pruning', {
			orphans: known.size,
			dirMissing,
			icloudPlaceholders,
			warning
		});
		setMeta('reconcile_warning', warning);
		setMeta('last_reconcile', new Date().toISOString());
		setMeta('reconcile_in_progress', '0');
		return {
			added,
			updated,
			removed: 0,
			skipped,
			errors,
			duplicates,
			skippedOrphanPruning: true,
			warning,
			icloudPlaceholders
		};
	}

	// Prune duplicate_files rows whose files have vanished from disk.
	pruneMissingDuplicatePaths(seenPaths);

	// Anything still in `known` was indexed last time but is gone from disk now.
	// Tombstone it so sync clients delete their copy instead of re-uploading it.
	for (const [orphanPath, orphanSha] of known) {
		deleteRestaurantByPath(orphanPath);
		recordVaultDeletion(orphanPath, orphanSha);
	}
	const removed = known.size;

	setMeta('reconcile_warning', '');
	setMeta('last_reconcile', new Date().toISOString());
	setMeta('reconcile_in_progress', '0');
	log.info('Reconcile complete', { added, updated, removed, skipped, errors, duplicates });
	return {
		added,
		updated,
		removed,
		skipped,
		errors,
		duplicates,
		skippedOrphanPruning: false,
		warning: null,
		icloudPlaceholders
	};
}

export async function indexSingleFile(filePath: string): Promise<boolean> {
	if (isMocFile(filePath)) return false;
	try {
		const rf = await readRestaurant(filePath);
		if (!rf.frontmatter.id) {
			log.warn('Cannot index file without id', { filePath });
			return false;
		}
		upsertRestaurant(rf);
		return true;
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === 'ENOENT') return false;
		log.error('Failed to index single file', { filePath, error: String(err) });
		return false;
	}
}

export function removeSingleFile(filePath: string): boolean {
	if (isMocFile(filePath)) return false;
	const removedDup = removeDuplicateFileByPath(filePath);
	const removed = deleteRestaurantByPath(filePath);
	return removed !== null || removedDup;
}

async function scanRestaurantsDir(dir: string, isRoot = true): Promise<ScanResult> {
	const out: string[] = [];
	let icloudPlaceholders = 0;
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === 'ENOENT') {
			return { files: out, dirMissing: isRoot, icloudPlaceholders: 0 };
		}
		throw err;
	}
	for (const entry of entries) {
		if (entry.name.endsWith('.icloud')) {
			icloudPlaceholders++;
			continue;
		}
		if (entry.name.startsWith('.')) continue;
		if (entry.name === '_attachments') continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			const sub = await scanRestaurantsDir(full, false);
			out.push(...sub.files);
			icloudPlaceholders += sub.icloudPlaceholders;
		} else if (entry.isFile() && entry.name.endsWith('.md')) {
			out.push(full);
		}
	}
	return { files: out, dirMissing: false, icloudPlaceholders };
}
