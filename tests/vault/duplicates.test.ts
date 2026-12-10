import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

type Modules = {
	schema: typeof import('../../src/lib/server/db/schema');
	queries: typeof import('../../src/lib/server/db/queries');
	dupQueries: typeof import('../../src/lib/server/db/duplicateQueries');
	duplicates: typeof import('../../src/lib/server/vault/duplicates');
	conflictLog: typeof import('../../src/lib/server/vault/conflictLog');
	reader: typeof import('../../src/lib/server/vault/reader');
	tombstones: typeof import('../../src/lib/server/sync/tombstones');
};

let vault: string;
let m: Modules;

const UUID = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';

function makeMd(opts: {
	id?: string;
	name?: string;
	rating?: number;
	lists?: string[];
	notes?: string;
}): string {
	const id = opts.id ?? UUID;
	const name = opts.name ?? 'Etta';
	const rating = opts.rating ?? 4;
	const lists = opts.lists ?? [];
	const notes = opts.notes ?? 'Good food.';
	return [
		'---',
		`id: ${id}`,
		'schema_version: 1',
		`name: ${name}`,
		`rating: ${rating}`,
		...(lists.length > 0 ? ['lists:', ...lists.map((l) => `  - ${l}`)] : []),
		'---',
		'',
		notes,
		''
	].join('\n');
}

function writeVaultFile(rel: string, content: string, mtimeMs?: number): string {
	const full = path.join(vault, 'Restaurants', rel);
	mkdirSync(path.dirname(full), { recursive: true });
	writeFileSync(full, content, 'utf8');
	if (mtimeMs !== undefined) {
		const sec = mtimeMs / 1000;
		utimesSync(full, sec, sec);
	}
	return full;
}

beforeAll(async () => {
	vault = mkdtempSync(path.join(os.tmpdir(), 'restauranteer-duplicates-'));
	process.env.VAULT_PATH = vault;
	process.env.VAULT_SUBDIR = 'Restaurants';
	process.env.LOG_LEVEL = 'error';
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });

	const [schema, queries, dupQueries, duplicates, conflictLog, reader, tombstones] =
		await Promise.all([
			import('../../src/lib/server/db/schema'),
			import('../../src/lib/server/db/queries'),
			import('../../src/lib/server/db/duplicateQueries'),
			import('../../src/lib/server/vault/duplicates'),
			import('../../src/lib/server/vault/conflictLog'),
			import('../../src/lib/server/vault/reader'),
			import('../../src/lib/server/sync/tombstones')
		]);
	m = { schema, queries, dupQueries, duplicates, conflictLog, reader, tombstones };
});

afterAll(() => {
	m?.schema.closeDb();
	rmSync(vault, { recursive: true, force: true });
});

beforeEach(() => {
	rmSync(path.join(vault, 'Restaurants'), { recursive: true, force: true });
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
	const db = m.schema.getDb();
	db.exec('DELETE FROM duplicate_files');
	db.exec('DELETE FROM sync_tombstones');
	db.exec('DELETE FROM restaurants_fts');
	db.exec('DELETE FROM lists');
	db.exec('DELETE FROM tags');
	db.exec('DELETE FROM visits');
	db.exec('DELETE FROM restaurants');
	db.exec('DELETE FROM meta');
});

describe('incumbent protection in upsertRestaurant & deleteRestaurantByPath', () => {
	it('protects canonical incumbent when a sync conflict copy with the same id arrives', async () => {
		const origPath = writeVaultFile('Etta.md', makeMd({ rating: 4 }), 2_000_000);
		const copyPath = writeVaultFile(
			'Etta (conflicted copy 2026-07-26).md',
			makeMd({ rating: 5 }),
			1_000_000
		);

		expect(m.queries.upsertRestaurant(await m.reader.readRestaurant(origPath))).toBe('upserted');
		expect(m.queries.upsertRestaurant(await m.reader.readRestaurant(copyPath))).toBe('duplicate');

		const canonical = m.queries.getRestaurantByUuid(UUID);
		expect(canonical?.file_path).toBe(origPath);
		expect(canonical?.frontmatter.rating).toBe(4);

		const dups = m.dupQueries.getDuplicateFiles();
		expect(dups).toHaveLength(1);
		expect(dups[0].filePath).toBe(copyPath);
		expect(dups[0].canonicalPath).toBe(origPath);
		expect(dups[0].restaurantName).toBe('Etta');
		expect(m.dupQueries.getDuplicateFileCount()).toBe(1);
	});

	it('promotes clean original over an already-indexed conflict copy', async () => {
		const copyPath = writeVaultFile(
			'Etta.sync-conflict-20260726-101112-ABC.md',
			makeMd({ rating: 3 }),
			1_000_000
		);
		const origPath = writeVaultFile('Etta.md', makeMd({ rating: 5 }), 5_000_000);

		expect(m.queries.upsertRestaurant(await m.reader.readRestaurant(copyPath))).toBe('upserted');
		expect(m.queries.upsertRestaurant(await m.reader.readRestaurant(origPath))).toBe('promoted');

		const canonical = m.queries.getRestaurantByUuid(UUID);
		expect(canonical?.file_path).toBe(origPath);
		expect(canonical?.frontmatter.rating).toBe(5);

		const dups = m.dupQueries.getDuplicateFiles();
		expect(dups).toHaveLength(1);
		expect(dups[0].filePath).toBe(copyPath);
	});

	it('handles normal rename/move when the old incumbent file is gone from disk', async () => {
		const oldPath = writeVaultFile('Etta.md', makeMd({ name: 'Etta' }));
		expect(m.queries.upsertRestaurant(await m.reader.readRestaurant(oldPath))).toBe('upserted');

		rmSync(oldPath);
		const newPath = writeVaultFile('Etta Dining.md', makeMd({ name: 'Etta Dining' }));
		expect(m.queries.upsertRestaurant(await m.reader.readRestaurant(newPath))).toBe('upserted');

		expect(m.queries.getRestaurantByUuid(UUID)?.file_path).toBe(newPath);
		expect(m.dupQueries.getDuplicateFileCount()).toBe(0);
	});

	it('deleteRestaurantByPath removes only the duplicate row when given a duplicate path', async () => {
		const origPath = writeVaultFile('Etta.md', makeMd({ rating: 4 }));
		const copyPath = writeVaultFile('Etta copy.md', makeMd({ rating: 5 }));

		m.queries.upsertRestaurant(await m.reader.readRestaurant(origPath));
		m.queries.upsertRestaurant(await m.reader.readRestaurant(copyPath));
		expect(m.dupQueries.getDuplicateFileCount()).toBe(1);

		const deletedUuid = m.queries.deleteRestaurantByPath(copyPath);
		expect(deletedUuid).toBeNull();
		expect(m.dupQueries.getDuplicateFileCount()).toBe(0);
		expect(m.queries.getRestaurantByUuid(UUID)?.file_path).toBe(origPath);
	});

	it('pruneMissingDuplicatePaths removes stale duplicate rows', async () => {
		const origPath = writeVaultFile('Etta.md', makeMd({ rating: 4 }));
		const copyA = writeVaultFile('Etta copy.md', makeMd({ rating: 5 }));
		const copyB = writeVaultFile('Etta copy 2.md', makeMd({ rating: 3 }));

		m.queries.upsertRestaurant(await m.reader.readRestaurant(origPath));
		m.queries.upsertRestaurant(await m.reader.readRestaurant(copyA));
		m.queries.upsertRestaurant(await m.reader.readRestaurant(copyB));

		expect(m.dupQueries.listKnownDuplicatePaths()).toEqual(new Set([copyA, copyB]));
		const pruned = m.dupQueries.pruneMissingDuplicatePaths(new Set([copyA]));
		expect(pruned).toBe(1);
		expect(m.dupQueries.listKnownDuplicatePaths()).toEqual(new Set([copyA]));
	});
});

describe('path containment', () => {
	it('rejects traversal, absolute paths, non-md files, system dirs, and symlinks', async () => {
		await expect(m.duplicates.resolveRestaurantRelPath('../secret.md')).rejects.toThrow();
		await expect(m.duplicates.resolveRestaurantRelPath('/etc/passwd.md')).rejects.toThrow();
		await expect(m.duplicates.resolveRestaurantRelPath('sub\\Etta.md')).rejects.toThrow();
		await expect(m.duplicates.resolveRestaurantRelPath('.hidden.md')).rejects.toThrow();
		await expect(m.duplicates.resolveRestaurantRelPath('_Lists/Favs.md')).rejects.toThrow();
		await expect(m.duplicates.resolveRestaurantRelPath('_attachments/a.md')).rejects.toThrow();
		await expect(m.duplicates.resolveRestaurantRelPath('Etta.txt')).rejects.toThrow();

		const outside = path.join(vault, 'outside.md');
		writeFileSync(outside, 'secret', 'utf8');
		const linkPath = path.join(vault, 'Restaurants', 'escape.md');
		symlinkSync(outside, linkPath);
		await expect(m.duplicates.resolveRestaurantRelPath('escape.md')).rejects.toThrow();
	});
});

describe('compareDuplicate & resolveDuplicate', () => {
	async function setupPair(origOpts = {}, copyOpts = {}, copyName = 'Etta (conflicted copy 2026-07-26).md') {
		const origPath = writeVaultFile('Etta.md', makeMd({ rating: 4, lists: ['Date Night'], notes: 'Original note.', ...origOpts }));
		const copyPath = writeVaultFile(copyName, makeMd({ rating: 5, lists: ['Brunch'], notes: 'Copy note.', ...copyOpts }));
		m.queries.upsertRestaurant(await m.reader.readRestaurant(origPath));
		m.queries.upsertRestaurant(await m.reader.readRestaurant(copyPath));
		return { origPath, copyPath, copyRel: copyName };
	}

	it('lists enriched records and compares differences', async () => {
		const { copyRel } = await setupPair();
		const records = m.duplicates.listDuplicateRecords();
		expect(records).toHaveLength(1);
		expect(records[0].relPath).toBe(copyRel);
		expect(records[0].canonicalRelPath).toBe('Etta.md');
		expect(records[0].sourceHint).toContain('Dropbox');

		const comp = await m.duplicates.compareDuplicate(copyRel);
		expect(comp.restaurantName).toBe('Etta');
		expect(comp.canMerge).toBe(true);
		expect(comp.summary.isByteIdentical).toBe(false);
		expect(comp.summary.findings.some((f) => f.label === 'Rating')).toBe(true);
		expect(comp.summary.findings.some((f) => f.label === 'Notes')).toBe(true);
	});

	it('resolves with keep_original: unlinks copy, tombstones it, logs kept_original', async () => {
		const { origPath, copyPath, copyRel } = await setupPair();
		const res = await m.duplicates.resolveDuplicate({
			duplicateRelPath: copyRel,
			action: 'keep_original'
		});
		expect(res.ok).toBe(true);
		expect(existsSync(copyPath)).toBe(false);
		expect(existsSync(origPath)).toBe(true);
		expect(m.dupQueries.getDuplicateFileCount()).toBe(0);
		expect(m.tombstones.getTombstone(`Restaurants/${copyRel}`)).not.toBeNull();
		expect(m.conflictLog.getConflictLog()[0]?.kind).toBe('kept_original');
	});

	it('resolves with keep_copy: promotes copy, deletes original, updates MOCs, logs kept_copy', async () => {
		const { origPath, copyPath, copyRel } = await setupPair();
		const res = await m.duplicates.resolveDuplicate({
			duplicateRelPath: copyRel,
			action: 'keep_copy'
		});
		expect(res.ok).toBe(true);
		expect(existsSync(origPath)).toBe(false);
		expect(existsSync(copyPath)).toBe(true);
		expect(m.queries.getRestaurantByUuid(UUID)?.file_path).toBe(copyPath);
		expect(m.dupQueries.getDuplicateFileCount()).toBe(0);
		expect(m.tombstones.getTombstone('Restaurants/Etta.md')).not.toBeNull();
		expect(existsSync(path.join(vault, 'Restaurants', '_Lists', 'Brunch.md'))).toBe(true);
		expect(existsSync(path.join(vault, 'Restaurants', '_Lists', 'Date Night.md'))).toBe(false);
		expect(m.conflictLog.getConflictLog()[0]?.kind).toBe('kept_copy');
	});

	it('resolves with promote_only: swaps canonical and keeps both files on disk', async () => {
		const { origPath, copyPath, copyRel } = await setupPair();
		const res = await m.duplicates.resolveDuplicate({
			duplicateRelPath: copyRel,
			action: 'promote_only'
		});
		expect(res.ok).toBe(true);
		expect(existsSync(origPath)).toBe(true);
		expect(existsSync(copyPath)).toBe(true);
		expect(m.queries.getRestaurantByUuid(UUID)?.file_path).toBe(copyPath);
		const dups = m.dupQueries.getDuplicateFiles();
		expect(dups).toHaveLength(1);
		expect(dups[0].filePath).toBe(origPath);
		expect(m.conflictLog.getConflictLog()[0]?.kind).toBe('promoted');
	});

	it('resolves with merge: writes per-hunk merged file, updates index & MOCs, deletes copy', async () => {
		const { origPath, copyPath, copyRel } = await setupPair();
		const comp = await m.duplicates.compareDuplicate(copyRel);
		const hunks = comp.summary.lineDiff.segments.filter((s) => s.type === 'hunk');
		expect(hunks.length).toBeGreaterThanOrEqual(2);

		// Take hunk 0 (rating/list) from copy, and last hunk (notes) from original
		const choices: Record<number, 'original' | 'copy'> = {};
		for (const h of hunks) {
			choices[h.id] = h.id === 0 ? 'copy' : 'original';
		}

		const res = await m.duplicates.resolveDuplicate({
			duplicateRelPath: copyRel,
			action: 'merge',
			hunkChoices: choices
		});
		expect(res.ok).toBe(true);
		expect(existsSync(copyPath)).toBe(false);
		expect(existsSync(origPath)).toBe(true);

		const mergedDisk = readFileSync(origPath, 'utf8');
		expect(mergedDisk).toContain('rating: 5');
		expect(mergedDisk).toContain('Original note.');
		expect(m.queries.getRestaurantByUuid(UUID)?.frontmatter.rating).toBe(5);
		expect(m.dupQueries.getDuplicateFileCount()).toBe(0);
		expect(m.tombstones.getTombstone(`Restaurants/${copyRel}`)).not.toBeNull();
		expect(m.conflictLog.getConflictLog()[0]?.kind).toBe('merged');
	});

	it('refuses promote/keep_copy if duplicate id changed on disk', async () => {
		const { copyPath, copyRel } = await setupPair();
		writeFileSync(copyPath, makeMd({ id: '99999999-9999-9999-9999-999999999999' }), 'utf8');

		await expect(
			m.duplicates.resolveDuplicate({ duplicateRelPath: copyRel, action: 'keep_copy' })
		).rejects.toThrow(/id/);
	});
});
