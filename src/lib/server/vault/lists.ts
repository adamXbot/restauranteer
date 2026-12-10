import path from 'node:path';
import { readFile, readdir, unlink } from 'node:fs/promises';
import { listsDir } from '../config';
import { getAllRestaurants, getRestaurantByUuid } from '../db/queries';
import { recordVaultDeletion } from '../sync/tombstones';
import { parse } from './frontmatter';
import { isSafeListName, LIST_NAME_REJECTION_MESSAGE, validateListName } from './listName';
import {
	createEmptyListMoc,
	getAllListSummaries,
	getListMetadata,
	hasListShell,
	setListMetadata,
	writeMocForList,
	type ListMeta
} from './moc';
import { readRestaurant } from './reader';
import { saveRestaurant } from './save';
import { RestaurantNotFoundError } from './delete';
import type { Frontmatter, ListMembership } from './types';

export class ListValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ListValidationError';
	}
}

export class ListCollisionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ListCollisionError';
	}
}

export class ListNotFoundError extends Error {
	constructor(listName: string) {
		super(`List "${listName}" not found`);
		this.name = 'ListNotFoundError';
	}
}

function safeMocPath(listName: string): string | null {
	if (!isSafeListName(listName)) return null;
	const trimmed = listName.trim();
	const dir = listsDir();
	const candidate = path.join(dir, `${trimmed}.md`);
	const resolved = path.resolve(candidate);
	const resolvedDir = path.resolve(dir);
	if (
		resolved !== path.resolve(resolvedDir, `${trimmed}.md`) ||
		!resolved.startsWith(resolvedDir + path.sep)
	) {
		return null;
	}
	return resolved;
}

/**
 * Locate any existing MOC file on disk for `listName` (case-insensitive),
 * checking the direct filename first and falling back to scanning `_Lists/`.
 */
async function findMocFileForList(listName: string): Promise<{
	filePath: string;
	createdManually: boolean;
	meta: ListMeta | null;
} | null> {
	const key = listName.trim().toLowerCase();
	const dir = listsDir();
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === 'ENOENT') return null;
		throw err;
	}
	for (const entry of entries) {
		if (!entry.endsWith('.md')) continue;
		const full = path.resolve(dir, entry);
		if (!full.startsWith(path.resolve(dir) + path.sep)) continue;
		try {
			const { frontmatter } = parse(await readFile(full, 'utf8'));
			if (frontmatter.generated_by !== 'restauranteer') continue;
			const name =
				typeof frontmatter.list_name === 'string'
					? frontmatter.list_name.trim()
					: entry.slice(0, -3);
			if (name.toLowerCase() !== key) continue;
			const pick = (k: string): string | null => {
				const v = frontmatter[k];
				return typeof v === 'string' && v.length > 0 ? v : null;
			};
			const meta: ListMeta = {
				notes: pick('notes'),
				icon: pick('icon'),
				source_url: pick('source_url'),
				imported_at: pick('imported_at')
			};
			const hasMeta =
				meta.notes !== null ||
				meta.icon !== null ||
				meta.source_url !== null ||
				meta.imported_at !== null;
			return {
				filePath: full,
				createdManually: frontmatter.created_manually === true,
				meta: hasMeta ? meta : null
			};
		} catch {
			// Skip unreadable files
		}
	}
	return null;
}

async function unlinkMocAndTombstone(filePath: string): Promise<boolean> {
	const resolvedDir = path.resolve(listsDir());
	const resolved = path.resolve(filePath);
	if (!resolved.startsWith(resolvedDir + path.sep)) return false;
	try {
		await unlink(resolved);
		recordVaultDeletion(resolved);
		return true;
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === 'ENOENT') return false;
		throw err;
	}
}

/**
 * Remove a restaurant from a list (case-insensitive match on `lists` and
 * `list_memberships`), update `last_synced`, save the file, and regenerate the
 * list's MOC. Returns `false` if the restaurant was not in the list.
 */
export async function removeRestaurantFromList(
	uuid: string,
	listName: string
): Promise<boolean> {
	const indexed = getRestaurantByUuid(uuid);
	if (!indexed) {
		throw new RestaurantNotFoundError(uuid);
	}

	const rf = await readRestaurant(indexed.file_path);
	const fm: Frontmatter = { ...rf.frontmatter };
	const key = listName.trim().toLowerCase();

	const currentLists = Array.isArray(fm.lists) ? fm.lists.map(String) : [];
	const removedNames = currentLists.filter((l) => l.toLowerCase() === key);
	const nextLists = currentLists.filter((l) => l.toLowerCase() !== key);

	const currentMemberships = Array.isArray(fm.list_memberships)
		? (fm.list_memberships as ListMembership[]).filter(
				(m) => m && typeof m === 'object' && typeof m.list === 'string'
			)
		: [];
	const nextMemberships = currentMemberships.filter((m) => m.list.toLowerCase() !== key);

	if (
		nextLists.length === currentLists.length &&
		nextMemberships.length === currentMemberships.length
	) {
		return false;
	}

	fm.lists = nextLists;
	if (nextMemberships.length > 0) fm.list_memberships = nextMemberships;
	else delete fm.list_memberships;
	fm.last_synced = new Date().toISOString();

	const affectedSet = new Set<string>([listName.trim(), ...removedNames]);
	await saveRestaurant(indexed.file_path, fm, rf.body, {
		affectedLists: [...affectedSet].filter(Boolean)
	});
	return true;
}

/**
 * Rename a list across all member restaurants and its MOC file:
 * - Validates `newName` with `validateListName`.
 * - Rejects case-insensitive collisions with another existing list.
 * - Rewrites every member restaurant's `lists` and `list_memberships`
 *   (preserving per-restaurant notes under `newName`).
 * - Migrates MOC metadata (`notes`, `icon`, `source_url`, `imported_at`) to
 *   the new MOC, deletes the old MOC file + records a deletion tombstone, and
 *   regenerates the new MOC.
 */
export async function renameList(
	oldName: string,
	newName: string
): Promise<{ name: string; updatedCount: number }> {
	const verdict = validateListName(newName);
	if (!verdict.ok) {
		throw new ListValidationError(
			verdict.reason === 'empty'
				? 'list name cannot be empty'
				: LIST_NAME_REJECTION_MESSAGE[verdict.reason]
		);
	}
	const cleaned = verdict.name;
	const oldTrimmed = oldName.trim();
	if (!oldTrimmed) {
		throw new ListValidationError('old list name cannot be empty');
	}
	if (oldTrimmed === cleaned) {
		return { name: cleaned, updatedCount: 0 };
	}

	const oldKey = oldTrimmed.toLowerCase();
	const newKey = cleaned.toLowerCase();

	// Capture old MOC metadata & shell status before mutating member files.
	const foundOldMoc = await findMocFileForList(oldTrimmed);
	const existingMeta = foundOldMoc?.meta ?? (await getListMetadata(oldTrimmed));
	const wasManualShell = foundOldMoc?.createdManually ?? (await hasListShell(oldTrimmed));
	const oldMocFile = foundOldMoc?.filePath ?? safeMocPath(oldTrimmed);

	const allRestaurants = getAllRestaurants();
	const members = allRestaurants.filter((r) =>
		r.lists.some((l) => String(l).toLowerCase() === oldKey)
	);

	if (members.length === 0 && !foundOldMoc && !existingMeta && !wasManualShell) {
		throw new ListNotFoundError(oldTrimmed);
	}

	// Reject case-insensitive collision with another existing list, UNLESS this
	// looks like resuming a partially completed rename (target exists only from
	// already-migrated members that have no separate unrelated MOC).
	if (oldKey !== newKey) {
		const summaries = await getAllListSummaries();
		const collision = summaries.find((s) => s.name.toLowerCase() === newKey);
		if (collision) {
			const targetMoc = await findMocFileForList(cleaned);
			const targetMembers = allRestaurants.filter((r) =>
				r.lists.some((l) => String(l).toLowerCase() === newKey)
			);
			const oldMemberIds = new Set(members.map((m) => m.uuid));
			const hasUnrelatedMembers = targetMembers.some((m) => !oldMemberIds.has(m.uuid));
			// A genuine partial failure from `renameList` leaves `targetMoc == null`
			// (MOC is written after members) and either `targetMembers` are all
			// already migrated or share membership with `oldName`. If a separate
			// target MOC already exists or unrelated lists exist, refuse collision.
			const isResumablePartial =
				targetMoc === null &&
				members.length > 0 &&
				targetMembers.length > 0 &&
				!hasUnrelatedMembers;
			if (!isResumablePartial) {
				throw new ListCollisionError(`List "${cleaned}" already exists`);
			}
		}
	}

	// Pre-read and validate all member files before writing any file so an
	// unreadable file cannot leave the rename halfway done.
	const loadedMembers = await Promise.all(
		members.map(async (member) => ({
			member,
			rf: await readRestaurant(member.file_path)
		}))
	);

	const nowIso = new Date().toISOString();
	for (const { member, rf } of loadedMembers) {
		const fm: Frontmatter = { ...rf.frontmatter };

		const origLists = Array.isArray(fm.lists) ? fm.lists.map(String) : [];
		const nextLists: string[] = [];
		const seen = new Set<string>();
		for (const entry of origLists) {
			const mapped = entry.toLowerCase() === oldKey ? cleaned : entry;
			const k = mapped.toLowerCase();
			if (!seen.has(k)) {
				seen.add(k);
				nextLists.push(mapped);
			}
		}
		fm.lists = nextLists;

		if (Array.isArray(fm.list_memberships)) {
			const nextMemberships: ListMembership[] = [];
			for (const m of fm.list_memberships as ListMembership[]) {
				if (!m || typeof m !== 'object' || typeof m.list !== 'string') continue;
				if (m.list.toLowerCase() === oldKey) {
					nextMemberships.push({ ...m, list: cleaned });
				} else {
					nextMemberships.push({ ...m });
				}
			}
			if (nextMemberships.length > 0) fm.list_memberships = nextMemberships;
			else delete fm.list_memberships;
		}

		fm.last_synced = nowIso;
		await saveRestaurant(member.file_path, fm, rf.body);
	}

	// On case-insensitive filesystems (macOS APFS), a pure case-only rename
	// (`date night` -> `Date Night`) targets the same inode. Unlinking the old
	// MOC first avoids deleting the newly written file and gives the new file
	// the exact updated filename casing.
	if (oldKey === newKey && oldMocFile) {
		await unlinkMocAndTombstone(oldMocFile);
	}

	// Write the new MOC with all migrated metadata and current members,
	// preserving `created_manually` even when the list has members.
	if (existingMeta) {
		await setListMetadata(cleaned, existingMeta, { createdManually: wasManualShell });
	} else if (wasManualShell && members.length > 0) {
		await setListMetadata(cleaned, {}, { createdManually: true });
	} else if (members.length > 0) {
		await writeMocForList(cleaned);
	} else if (wasManualShell || foundOldMoc) {
		await createEmptyListMoc(cleaned);
	}

	// Remove the old MOC file when its filename differs from the new one.
	if (oldKey !== newKey && oldMocFile) {
		await unlinkMocAndTombstone(oldMocFile);
	}

	return { name: cleaned, updatedCount: members.length };
}

/**
 * Assert that a list exists (has at least one member or a MOC file on disk),
 * throwing `ListNotFoundError` otherwise.
 */
export async function assertListExists(listName: string): Promise<void> {
	const target = listName.trim();
	if (!target) throw new ListNotFoundError(listName);
	const key = target.toLowerCase();
	const hasMember = getAllRestaurants().some((r) =>
		r.lists.some((l) => String(l).toLowerCase() === key)
	);
	if (hasMember) return;
	const found = await findMocFileForList(target);
	if (found) return;
	throw new ListNotFoundError(target);
}

/**
 * Delete a list: remove it from every member restaurant (never deleting any
 * restaurant!) and remove the list's MOC file + record a deletion tombstone.
 */
export async function deleteList(listName: string): Promise<{ removedFromCount: number }> {
	const target = listName.trim();
	const key = target.toLowerCase();
	const members = getAllRestaurants().filter((r) =>
		r.lists.some((l) => String(l).toLowerCase() === key)
	);
	const found = await findMocFileForList(target);
	if (members.length === 0 && !found) {
		throw new ListNotFoundError(target);
	}

	const nowIso = new Date().toISOString();
	for (const member of members) {
		const rf = await readRestaurant(member.file_path);
		const fm: Frontmatter = { ...rf.frontmatter };
		const origLists = Array.isArray(fm.lists) ? fm.lists.map(String) : [];
		fm.lists = origLists.filter((l) => l.toLowerCase() !== key);

		if (Array.isArray(fm.list_memberships)) {
			const nextMemberships = (fm.list_memberships as ListMembership[]).filter(
				(m) => m && typeof m === 'object' && typeof m.list === 'string' && m.list.toLowerCase() !== key
			);
			if (nextMemberships.length > 0) fm.list_memberships = nextMemberships;
			else delete fm.list_memberships;
		}
		fm.last_synced = nowIso;
		await saveRestaurant(member.file_path, fm, rf.body);
	}

	// Remove the MOC file if present (handling both direct path and any
	// case-variant MOC file in `_Lists/`).
	const mocPaths = new Set<string>();
	const direct = safeMocPath(target);
	if (direct) mocPaths.add(direct);
	if (found) mocPaths.add(found.filePath);

	for (const p of mocPaths) {
		await unlinkMocAndTombstone(p);
	}

	return { removedFromCount: members.length };
}

/**
 * Set (or clear when `null`/empty) a list's MOC `icon` metadata.
 */
export async function setListIcon(listName: string, icon: string | null): Promise<void> {
	const verdict = validateListName(listName);
	if (!verdict.ok) {
		throw new ListValidationError(
			verdict.reason === 'empty'
				? 'list name cannot be empty'
				: LIST_NAME_REJECTION_MESSAGE[verdict.reason]
		);
	}
	const cleanedIcon = icon && icon.trim().length > 0 ? icon.trim() : null;
	await setListMetadata(verdict.name, { icon: cleanedIcon });
}
