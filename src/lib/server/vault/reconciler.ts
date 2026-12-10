import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readRestaurant } from './reader';
import { isMocFile } from './moc';
import { restaurantsDir } from '../config';
import { upsertRestaurant, deleteRestaurantByPath, listKnownPaths } from '../db/queries';
import {
	getDuplicateFilesForUuid,
	pruneMissingDuplicatePaths,
	removeDuplicateFileByPath
} from '../db/duplicateQueries';
import { pickCanonical, stemOfPath } from './syncConflictPattern';
import { getDb, setMeta } from '../db/schema';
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
	evictedPaths: Set<string>;
};

export async function fullReconcile(options?: ReconcileOptions): Promise<ReconcileResult> {
	log.info('Starting full vault reconcile', options?.force ? { force: true } : undefined);
	setMeta('reconcile_in_progress', '1');

	try {
		const dir = restaurantsDir();
		const { files, dirMissing, icloudPlaceholders, evictedPaths } = await scanRestaurantsDir(dir);
		files.sort();
		const known = listKnownPaths();
		const nonMocFiles = files.filter((f) => !isMocFile(f));
		const knownStems = new Set(nonMocFiles.map((f) => stemOfPath(f)));
		const diskPaths = new Set<string>(nonMocFiles);
		const activeDuplicatePaths = new Set<string>();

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
					// Leave in `known` so if this path previously held a canonical row
					// before its `id:` was stripped, its stale index row is pruned below
					// (without recording a deletion tombstone, since it's still on disk).
					continue;
				}
				const prevSha = known.get(filePath);
				const outcome = upsertRestaurant(rf, { knownStems });
				if (outcome === 'duplicate') {
					duplicates++;
					activeDuplicatePaths.add(filePath);
					known.delete(filePath);
				} else if (outcome === 'promoted') {
					if (prevSha == null) added++;
					else if (prevSha !== rf.sha256) updated++;
					known.delete(filePath);
				} else {
					if (prevSha == null) added++;
					else if (prevSha !== rf.sha256) updated++;
					known.delete(filePath);
				}
			} catch (err) {
				log.error('Failed to index file', { filePath, error: String(err) });
				errors++;
			}
		}

		// Any demoted incumbent that now lives in `duplicate_files` is still active
		// on disk — remove it from `known` so orphan pruning does not touch it.
		for (const dup of getDb()
			.prepare('SELECT file_path FROM duplicate_files')
			.all() as { file_path: string }[]) {
			if (diskPaths.has(dup.file_path)) {
				activeDuplicatePaths.add(dup.file_path);
				known.delete(dup.file_path);
			}
		}

		// §H1 Whole-vault empty-scan & cloud-eviction safety guard:
		// Never mass-prune DB rows or emit sync tombstones when the vault appears
		// unmounted or scanned completely empty after previously holding >= 3
		// restaurants (or with `.icloud` placeholders present and 0 local files).
		const wholeVaultGuardTriggered =
			!options?.force &&
			known.size > 0 &&
			restaurantFilesSeen === 0 &&
			(dirMissing || known.size >= 3 || icloudPlaceholders > 0);

		if (wholeVaultGuardTriggered) {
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

		// Prune duplicate_files rows whose files have vanished from disk or no
		// longer collide with a canonical row.
		pruneMissingDuplicatePaths(activeDuplicatePaths);

		// Per-orphan pruning: skip individual orphans that have an `.icloud`
		// evicted placeholder sibling on disk (unless forced), while still pruning
		// genuine deletions and stale rows whose files lost their `id:`.
		let removed = 0;
		let skippedEvicted = 0;
		for (const [orphanPath, orphanSha] of known) {
			if (!options?.force && evictedPaths.has(orphanPath)) {
				skippedEvicted++;
				continue;
			}
			const deletedUuid = deleteRestaurantByPath(orphanPath);
			if (deletedUuid !== null) {
				removed++;
			}
			// Only emit a sync deletion tombstone when the file is actually gone
			// from disk (not when it still exists on disk without an `id:`).
			if (!diskPaths.has(orphanPath)) {
				recordVaultDeletion(orphanPath, orphanSha);
			}
		}

		// Clean up any temporary `__stale__:` placeholder rows left if a file
		// switched to a different `id:` during the pass.
		const staleRows = getDb()
			.prepare("SELECT uuid FROM restaurants WHERE file_path LIKE '__stale__:%'")
			.all() as { uuid: string }[];
		for (const row of staleRows) {
			getDb().prepare('DELETE FROM restaurants_fts WHERE uuid = ?').run(row.uuid);
			getDb().prepare('DELETE FROM restaurants WHERE uuid = ?').run(row.uuid);
			removed++;
		}

		let warning: string | null = null;
		if (skippedEvicted > 0) {
			const noun = skippedEvicted === 1 ? 'restaurant' : 'restaurants';
			warning = `Skipped pruning ${skippedEvicted} cloud-evicted ${noun} (.icloud placeholder present). Wait for iCloud Drive to download or run a forced reconcile.`;
			log.warn('Skipped pruning cloud-evicted orphans', { skippedEvicted, icloudPlaceholders });
		}
		setMeta('reconcile_warning', warning ?? '');
		setMeta('last_reconcile', new Date().toISOString());
		log.info('Reconcile complete', { added, updated, removed, skipped, errors, duplicates });
		return {
			added,
			updated,
			removed,
			skipped,
			errors,
			duplicates,
			skippedOrphanPruning: skippedEvicted > 0,
			warning,
			icloudPlaceholders
		};
	} finally {
		setMeta('reconcile_in_progress', '0');
	}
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

/**
 * Remove a single file from the index (canonical row or duplicate record).
 * When the removed file was canonical and one or more surviving duplicates for
 * the same uuid still exist on disk (e.g. a sync-client rename PUT-new then
 * DELETE-old, or manual deletion of the original), promote the best surviving
 * copy automatically so the restaurant stays indexed and resolvable.
 */
export async function removeSingleFile(filePath: string): Promise<boolean> {
	if (isMocFile(filePath)) return false;
	const removedDup = removeDuplicateFileByPath(filePath);
	const removedUuid = deleteRestaurantByPath(filePath);

	if (removedUuid !== null) {
		const candidates = getDuplicateFilesForUuid(removedUuid).filter(
			(d) => d.filePath !== filePath && existsSync(d.filePath)
		);
		if (candidates.length > 0) {
			const winner = pickCanonical(
				candidates.map((c) => ({ filePath: c.filePath, mtime: c.mtime }))
			);
			if (winner) {
				try {
					const rf = await readRestaurant(winner.filePath);
					if (String(rf.frontmatter.id ?? '') === removedUuid) {
						upsertRestaurant(rf, { forcePromote: true });
						log.info('Promoted surviving duplicate after canonical file removal', {
							uuid: removedUuid,
							removedPath: filePath,
							promotedPath: winner.filePath
						});
					}
				} catch (err) {
					log.warn('Failed to promote surviving duplicate after unlink', {
						uuid: removedUuid,
						promotedPath: winner.filePath,
						error: String(err)
					});
				}
			}
		}
	}

	return removedUuid !== null || removedDup;
}

/**
 * Resolve the target path represented by a macOS iCloud placeholder filename
 * (`.Name.md.icloud` -> `<dir>/Name.md`), or null if not an iCloud stub.
 */
export function icloudPlaceholderTarget(dir: string, entryName: string): string | null {
	if (!entryName.startsWith('.') || !entryName.endsWith('.icloud')) return null;
	const originalName = entryName.slice(1, -'.icloud'.length);
	if (!originalName || !originalName.endsWith('.md')) return null;
	return path.join(dir, originalName);
}

async function scanRestaurantsDir(dir: string, isRoot = true): Promise<ScanResult> {
	const out: string[] = [];
	const evictedPaths = new Set<string>();
	let icloudPlaceholders = 0;
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === 'ENOENT') {
			return { files: out, dirMissing: isRoot, icloudPlaceholders: 0, evictedPaths };
		}
		throw err;
	}
	for (const entry of entries) {
		if (entry.name.endsWith('.icloud')) {
			icloudPlaceholders++;
			const target = icloudPlaceholderTarget(dir, entry.name);
			if (target) evictedPaths.add(target);
			continue;
		}
		if (entry.name.startsWith('.')) continue;
		if (entry.name === '_attachments') continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			const sub = await scanRestaurantsDir(full, false);
			out.push(...sub.files);
			icloudPlaceholders += sub.icloudPlaceholders;
			for (const p of sub.evictedPaths) evictedPaths.add(p);
		} else if (entry.isFile() && entry.name.endsWith('.md')) {
			out.push(full);
		}
	}
	return { files: out, dirMissing: false, icloudPlaceholders, evictedPaths };
}
