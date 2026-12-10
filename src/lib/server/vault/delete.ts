import path from 'node:path';
import { existsSync } from 'node:fs';
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { attachmentsDir, restaurantsDir } from '../config';
import { getDuplicateFilesForUuid } from '../db/duplicateQueries';
import { deleteRestaurantByPath, getAllRestaurants, getRestaurantByUuid } from '../db/queries';
import { getDb } from '../db/schema';
import { log } from '../log';
import { recordVaultDeletion } from '../sync/tombstones';
import { writeMocForList } from './moc';
import { readRestaurant } from './reader';
import { extractImagePaths, slugFromFilePath } from './visit';

export class RestaurantNotFoundError extends Error {
	constructor(uuid: string) {
		super(`Restaurant ${uuid} not found`);
		this.name = 'RestaurantNotFoundError';
	}
}

export type DeleteRestaurantResult = {
	uuid: string;
	name: string;
	filePath: string;
	attachmentsDir: string | null;
	removedAttachments: number;
	removedDuplicates: number;
	affectedLists: string[];
};

/**
 * Derive the absolute path to a restaurant's own `_attachments/<folder>`
 * directory, matching the exact folder convention used when saving visit and
 * dish photos (`slugFromFilePath(filePath)` in `visits/+server.ts`).
 *
 * CRITICAL SAFETY GUARD: if the derived folder name is empty, `.`, `..`,
 * contains path separators/NUL bytes, or resolves to `_attachments/` itself
 * (e.g. for wholly non-Latin filenames like `寿司.md` whose ASCII slug is `""`),
 * returns `null` so deletion can NEVER touch the shared `_attachments/` root.
 */
export function attachmentFolderForRestaurant(filePath: string, _uuid?: string): string | null {
	const folder = slugFromFilePath(filePath);
	if (
		!folder ||
		folder === '.' ||
		folder === '..' ||
		folder.includes('/') ||
		folder.includes('\\') ||
		folder.includes('\0')
	) {
		return null;
	}
	const root = path.resolve(attachmentsDir());
	const resolved = path.resolve(root, folder);
	if (
		resolved === root ||
		!resolved.startsWith(root + path.sep) ||
		path.dirname(resolved) !== root
	) {
		return null;
	}
	return resolved;
}

function resolveAttachmentPath(rawRel: string): string | null {
	const normalized = rawRel.trim().replace(/^\/+/, '');
	if (!normalized.startsWith('_attachments/')) return null;
	const subRel = normalized.slice('_attachments/'.length);
	if (!subRel || subRel.includes('\0')) return null;
	const attachRoot = path.resolve(attachmentsDir());
	const resolved = path.resolve(attachRoot, subRel);
	if (resolved === attachRoot || !resolved.startsWith(attachRoot + path.sep)) {
		return null;
	}
	return resolved;
}

function thumbSiblingOf(absPath: string): string | null {
	const thumb = absPath.replace(/\.([a-zA-Z0-9]+)$/, '.thumb.$1');
	return thumb !== absPath ? thumb : null;
}

/**
 * Extract all absolute `_attachments/...` file paths (plus their `.thumb.*`
 * siblings if present on disk) referenced by a restaurant's markdown body and
 * `featured_image` frontmatter field.
 */
function extractReferencedAttachmentPaths(
	body: string,
	frontmatter: Record<string, unknown>
): Set<string> {
	const out = new Set<string>();
	const candidates = extractImagePaths(body);
	if (typeof frontmatter.featured_image === 'string') {
		candidates.push(frontmatter.featured_image);
	}
	for (const raw of candidates) {
		const abs = resolveAttachmentPath(raw);
		if (!abs) continue;
		out.add(abs);
		const thumb = thumbSiblingOf(abs);
		if (thumb) out.add(thumb);
	}
	return out;
}

async function collectReferencedByFiles(filePaths: string[]): Promise<Set<string>> {
	const out = new Set<string>();
	for (const fp of filePaths) {
		try {
			const rf = await readRestaurant(fp);
			for (const p of extractReferencedAttachmentPaths(rf.body, rf.frontmatter)) {
				out.add(p);
			}
		} catch {
			// Missing or unreadable file — skip
		}
	}
	return out;
}

async function collectAttachmentsReferencedByOthers(excludeUuid: string): Promise<Set<string>> {
	const otherPaths: string[] = [];
	for (const r of getAllRestaurants()) {
		if (r.uuid === excludeUuid) continue;
		otherPaths.push(r.file_path);
		for (const d of getDuplicateFilesForUuid(r.uuid)) {
			otherPaths.push(d.filePath);
		}
	}
	return collectReferencedByFiles(otherPaths);
}

/**
 * Resolve the exclusive attachment files owned by `uuid` (referenced by this
 * restaurant or its duplicate copies, NOT referenced by any other indexed
 * restaurant, and currently existing on disk inside `_attachments/`).
 */
async function ownedAttachmentFiles(filePath: string, uuid: string): Promise<string[]> {
	const ownFiles = [filePath, ...getDuplicateFilesForUuid(uuid).map((d) => d.filePath)];
	const ownRefs = await collectReferencedByFiles(ownFiles);
	if (ownRefs.size === 0) return [];

	const otherRefs = await collectAttachmentsReferencedByOthers(uuid);
	const attachRoot = path.resolve(attachmentsDir());
	const owned: string[] = [];
	for (const abs of ownRefs) {
		if (otherRefs.has(abs)) continue;
		if (!abs.startsWith(attachRoot + path.sep)) continue;
		if (existsSync(abs)) {
			owned.push(abs);
		}
	}
	return owned;
}

/**
 * Count attachment files exclusively referenced by this restaurant (photos &
 * thumbnails) that will be removed if the restaurant is deleted.
 */
export async function countRestaurantAttachments(
	filePath: string,
	uuid: string
): Promise<number> {
	const owned = await ownedAttachmentFiles(filePath, uuid);
	return owned.length;
}

async function removeEmptyDirIfContained(dir: string): Promise<boolean> {
	const attachRoot = path.resolve(attachmentsDir());
	const resolved = path.resolve(dir);
	if (
		resolved === attachRoot ||
		!resolved.startsWith(attachRoot + path.sep) ||
		path.dirname(resolved) !== attachRoot
	) {
		return false;
	}
	try {
		const stats = await lstat(resolved);
		if (!stats.isDirectory()) return false;
		const remaining = await readdir(resolved);
		if (remaining.length > 0) return false;
		await rmdir(resolved);
		return true;
	} catch {
		return false;
	}
}

/**
 * Delete a restaurant from the vault and SQLite index:
 * 1. Collect attachment paths exclusively referenced by this restaurant (and
 *    any duplicate copies sharing its uuid) BEFORE unlinking notes.
 * 2. Unlink its canonical markdown file AND any duplicate-id files on disk
 *    (`ENOENT` tolerated) and record sync tombstones so sync clients delete
 *    them and future reconciles cannot resurrect the entry.
 * 3. Best-effort remove only attachment files exclusively referenced by this
 *    restaurant (so shared slug folders like `Sushi.md` + `Sushi 寿司.md` or
 *    post-rename folders NEVER lose another restaurant's photos), recording a
 *    sync tombstone per removed file, and prune any now-empty subfolder.
 * 4. Delete index rows (`restaurants`, `restaurants_fts`, cascaded `tags`,
 *    `lists`, `visits`, `article_urls`, plus `photo_url_cache` and
 *    `duplicate_files`).
 * 5. Regenerate MOC files for every list it belonged to.
 */
export async function deleteRestaurant(uuid: string): Promise<DeleteRestaurantResult> {
	const indexed = getRestaurantByUuid(uuid);
	if (!indexed) {
		throw new RestaurantNotFoundError(uuid);
	}

	const lists = [...indexed.lists];
	const name = indexed.name;
	const filePath = indexed.file_path;
	const sha256 = indexed.sha256;

	// Containment check: refuse to touch any file outside the restaurants directory.
	const root = path.resolve(restaurantsDir());
	const resolvedFile = path.resolve(filePath);
	if (!resolvedFile.startsWith(root + path.sep)) {
		throw new Error(`Refusing to delete file outside restaurants directory: ${filePath}`);
	}

	// Capture duplicate copies and exclusively-owned attachments before unlinking notes.
	const duplicates = getDuplicateFilesForUuid(uuid);
	const attachmentsToDelete = await ownedAttachmentFiles(resolvedFile, uuid);

	// 1. Remove the canonical markdown file (ENOENT tolerated so externally-deleted
	//    notes still get cleaned out of the index and tombstoned).
	try {
		await unlink(resolvedFile);
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code !== 'ENOENT') throw err;
	}
	recordVaultDeletion(resolvedFile, sha256);

	// 2. Remove and tombstone any duplicate-id copies on disk so reconcile cannot
	//    resurrect the deleted restaurant.
	let removedDuplicates = 0;
	for (const dup of duplicates) {
		const resolvedDup = path.resolve(dup.filePath);
		if (!resolvedDup.startsWith(root + path.sep) || resolvedDup === resolvedFile) continue;
		try {
			await unlink(resolvedDup);
			removedDuplicates++;
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (e.code !== 'ENOENT') {
				log.warn('Failed to unlink duplicate restaurant copy during delete', {
					uuid,
					file: resolvedDup,
					error: String(err)
				});
				continue;
			}
		}
		recordVaultDeletion(resolvedDup, dup.sha256 || null);
	}

	// 3. Best-effort removal of exclusively-owned attachments + empty folder cleanup.
	let removedAttachments = 0;
	let removedAttachDir: string | null = null;
	const touchedDirs = new Set<string>();
	const attachRoot = path.resolve(attachmentsDir());

	for (const file of attachmentsToDelete) {
		const resolvedAttachFile = path.resolve(file);
		if (!resolvedAttachFile.startsWith(attachRoot + path.sep)) continue;
		try {
			await unlink(resolvedAttachFile);
			recordVaultDeletion(resolvedAttachFile);
			removedAttachments++;
			touchedDirs.add(path.dirname(resolvedAttachFile));
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (e.code !== 'ENOENT') {
				log.warn('Failed to unlink restaurant attachment', {
					uuid,
					file: resolvedAttachFile,
					error: String(err)
				});
			}
		}
	}

	const primaryFolder = attachmentFolderForRestaurant(resolvedFile, uuid);
	if (primaryFolder) touchedDirs.add(primaryFolder);
	for (const dir of touchedDirs) {
		const removedEmpty = await removeEmptyDirIfContained(dir);
		if (removedEmpty && removedAttachments > 0 && !removedAttachDir) {
			removedAttachDir = dir;
		}
	}

	// 4. Remove index rows (tags, lists, visits, article_urls cascade from restaurants).
	const removedUuid = deleteRestaurantByPath(filePath);
	const db = getDb();
	db.transaction(() => {
		if (removedUuid !== uuid) {
			db.prepare('DELETE FROM restaurants_fts WHERE uuid = ?').run(uuid);
			db.prepare('DELETE FROM restaurants WHERE uuid = ?').run(uuid);
		}
		db.prepare('DELETE FROM photo_url_cache WHERE restaurant_uuid = ?').run(uuid);
		try {
			db.prepare('DELETE FROM duplicate_files WHERE uuid = ? OR file_path = ?').run(
				uuid,
				filePath
			);
		} catch {
			// Ignore if duplicate_files table does not exist in older schemas
		}
	})();

	// 5. Regenerate MOCs for all lists this restaurant belonged to.
	for (const listName of lists) {
		await writeMocForList(listName);
	}

	return {
		uuid,
		name,
		filePath,
		attachmentsDir: removedAttachDir,
		removedAttachments,
		removedDuplicates,
		affectedLists: lists
	};
}
