import path from 'node:path';
import { lstat, readdir, rm, unlink } from 'node:fs/promises';
import { attachmentsDir, restaurantsDir } from '../config';
import { deleteRestaurantByPath, getRestaurantByUuid } from '../db/queries';
import { getDb } from '../db/schema';
import { log } from '../log';
import { recordVaultDeletion } from '../sync/tombstones';
import { writeMocForList } from './moc';
import { slugFromFilePath } from './visit';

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

async function collectFilesRecursively(dir: string): Promise<string[]> {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
		throw err;
	}
	const files: string[] = [];
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			// `Dirent.isDirectory()` is false for symlinks, so this never follows
			// a symlink outside the restaurant's attachment folder.
			const nested = await collectFilesRecursively(full);
			files.push(...nested);
		} else if (entry.isFile() || entry.isSymbolicLink()) {
			files.push(full);
		}
	}
	return files;
}

/**
 * Count files inside the restaurant's own `_attachments/<folder>/` directory.
 */
export async function countRestaurantAttachments(
	filePath: string,
	uuid: string
): Promise<number> {
	const dir = attachmentFolderForRestaurant(filePath, uuid);
	if (!dir) return 0;
	const files = await collectFilesRecursively(dir);
	return files.length;
}

async function directoryExists(dir: string): Promise<boolean> {
	try {
		const stats = await lstat(dir);
		return stats.isDirectory();
	} catch {
		return false;
	}
}

/**
 * Delete a restaurant from the vault and SQLite index:
 * 1. Unlink its markdown file (`ENOENT` tolerated) and record a sync tombstone.
 * 2. Best-effort remove its own `_attachments/<folder>/` directory (with strict
 *    containment checks so the shared `_attachments/` root is never touched),
 *    recording a sync tombstone for each removed file.
 * 3. Delete its index rows (`restaurants`, `restaurants_fts`, cascaded `tags`,
 *    `lists`, `visits`, `article_urls`, plus `photo_url_cache` and
 *    `duplicate_files`).
 * 4. Regenerate MOC files for every list it belonged to.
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

	// 1. Remove the markdown file (ENOENT tolerated so externally-deleted notes
	//    still get cleaned out of the index and tombstoned).
	try {
		await unlink(resolvedFile);
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code !== 'ENOENT') throw err;
	}
	recordVaultDeletion(resolvedFile, sha256);

	// 2. Best-effort removal of the restaurant's own attachment subfolder.
	const attachDir = attachmentFolderForRestaurant(resolvedFile, uuid);
	let removedAttachments = 0;
	let removedAttachDir: string | null = null;
	if (attachDir) {
		const attachRoot = path.resolve(attachmentsDir());
		const isContainedSubfolder =
			attachDir !== attachRoot &&
			attachDir.startsWith(attachRoot + path.sep) &&
			path.dirname(attachDir) === attachRoot;
		if (isContainedSubfolder && (await directoryExists(attachDir))) {
			try {
				const files = await collectFilesRecursively(attachDir);
				for (const file of files) {
					const resolvedAttachFile = path.resolve(file);
					if (!resolvedAttachFile.startsWith(attachDir + path.sep)) continue;
					try {
						await unlink(resolvedAttachFile);
						recordVaultDeletion(resolvedAttachFile);
						removedAttachments++;
					} catch (err) {
						log.warn('Failed to unlink restaurant attachment', {
							uuid,
							file: resolvedAttachFile,
							error: String(err)
						});
					}
				}
				await rm(attachDir, { recursive: true, force: true });
				if (removedAttachments > 0) {
					removedAttachDir = attachDir;
				}
			} catch (err) {
				log.warn('Failed to remove restaurant attachments directory', {
					uuid,
					attachDir,
					error: String(err)
				});
			}
		}
	}

	// 3. Remove index rows (tags, lists, visits, article_urls cascade from restaurants).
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

	// 4. Regenerate MOCs for all lists this restaurant belonged to.
	for (const listName of lists) {
		await writeMocForList(listName);
	}

	return {
		uuid,
		name,
		filePath,
		attachmentsDir: removedAttachDir,
		removedAttachments,
		affectedLists: lists
	};
}
