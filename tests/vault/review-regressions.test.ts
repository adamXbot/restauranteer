import Database from 'better-sqlite3';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { rename as fsRename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

type Modules = {
	config: typeof import('../../src/lib/server/config');
	schema: typeof import('../../src/lib/server/db/schema');
	queries: typeof import('../../src/lib/server/db/queries');
	dupQueries: typeof import('../../src/lib/server/db/duplicateQueries');
	duplicates: typeof import('../../src/lib/server/vault/duplicates');
	rename: typeof import('../../src/lib/server/vault/rename');
	reconciler: typeof import('../../src/lib/server/vault/reconciler');
	watcher: typeof import('../../src/lib/server/vault/watcher');
	writer: typeof import('../../src/lib/server/vault/writer');
	syncFiles: typeof import('../../src/lib/server/sync/files');
	tombstones: typeof import('../../src/lib/server/sync/tombstones');
	lists: typeof import('../../src/lib/server/vault/lists');
	save: typeof import('../../src/lib/server/vault/save');
};

let root: string;
let vault: string;
let stateDir: string;
let m: Modules;

function makeMd(uuid: string, name: string, notes = 'Notes.', lists: string[] = []): string {
	return [
		'---',
		`id: ${uuid}`,
		'schema_version: 1',
		`name: ${name}`,
		...(lists.length > 0 ? ['lists:', ...lists.map((l) => `  - ${l}`)] : []),
		'---',
		'',
		notes,
		''
	].join('\n');
}

function writeVaultMd(rel: string, content: string, mtimeMs?: number): string {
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
	root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'restauranteer-regressions-'));
	vault = path.join(root, 'vault');
	stateDir = path.join(root, 'state');
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
	mkdirSync(stateDir, { recursive: true });

	process.env.VAULT_PATH = vault;
	process.env.VAULT_SUBDIR = 'Restaurants';
	process.env.RESTAURANTEER_STATE_DIR = stateDir;
	process.env.LOG_LEVEL = 'error';
	delete process.env.RESTAURANTEER_INDEX_PATH;
	delete process.env.RESTAURANTEER_TMP_PATH;

	const [
		config,
		schema,
		queries,
		dupQueries,
		duplicates,
		rename,
		reconciler,
		watcher,
		writer,
		syncFiles,
		tombstones,
		lists,
		save
	] = await Promise.all([
		import('../../src/lib/server/config'),
		import('../../src/lib/server/db/schema'),
		import('../../src/lib/server/db/queries'),
		import('../../src/lib/server/db/duplicateQueries'),
		import('../../src/lib/server/vault/duplicates'),
		import('../../src/lib/server/vault/rename'),
		import('../../src/lib/server/vault/reconciler'),
		import('../../src/lib/server/vault/watcher'),
		import('../../src/lib/server/vault/writer'),
		import('../../src/lib/server/sync/files'),
		import('../../src/lib/server/sync/tombstones'),
		import('../../src/lib/server/vault/lists'),
		import('../../src/lib/server/vault/save')
	]);

	m = {
		config,
		schema,
		queries,
		dupQueries,
		duplicates,
		rename,
		reconciler,
		watcher,
		writer,
		syncFiles,
		tombstones,
		lists,
		save
	};
});

afterAll(() => {
	m?.writer._setRenameForTesting(null);
	m?.schema.closeDb();
	delete process.env.RESTAURANTEER_STATE_DIR;
	rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
	m.writer._setRenameForTesting(null);
	process.env.RESTAURANTEER_STATE_DIR = stateDir;
});

beforeEach(() => {
	rmSync(path.join(vault, 'Restaurants'), { recursive: true, force: true });
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
	mkdirSync(path.join(vault, 'Restaurants', '_attachments'), { recursive: true });
	const db = m.schema.getDb();
	db.exec(`
		DELETE FROM duplicate_files;
		DELETE FROM sync_tombstones;
		DELETE FROM restaurants_fts;
		DELETE FROM lists;
		DELETE FROM tags;
		DELETE FROM visits;
		DELETE FROM restaurants;
		DELETE FROM meta;
	`);
});

describe('PR review regressions — renames, duplicates, staleness, H1, EXDEV, lists & DB migration', () => {
	it('renameRestaurant followed by unlink echo keeps the row indexed at the new path', async () => {
		const uuid = 'uuid-rename-1';
		const oldPath = writeVaultMd('Old Name.md', makeMd(uuid, 'Old Name'), 1_000_000);
		await m.reconciler.fullReconcile();

		const res = await m.rename.renameRestaurant(uuid, 'New Name');
		expect(res.renamed).toBe(true);
		expect(res.filePath).toBe(path.join(vault, 'Restaurants', 'New Name.md'));

		// Simulate delayed watcher unlink echo for the old path.
		await m.reconciler.removeSingleFile(oldPath);

		const row = m.queries.getRestaurantByUuid(uuid);
		expect(row?.file_path).toBe(res.filePath);
		expect(row?.name).toBe('New Name');
		expect(m.dupQueries.getDuplicateFileCount()).toBe(0);
	});

	it('sync-client rename (PUT new then DELETE old) keeps the restaurant indexed at the new path', async () => {
		const uuid = 'uuid-sync-rename';
		const oldPath = writeVaultMd('Alpha.md', makeMd(uuid, 'Alpha'), 1_000_000);
		await m.reconciler.fullReconcile();

		const newPath = path.join(vault, 'Restaurants', 'Alpha Dining.md');
		await m.syncFiles.writeSyncFile(
			newPath,
			'Restaurants/Alpha Dining.md',
			Buffer.from(makeMd(uuid, 'Alpha Dining'), 'utf8')
		);
		await m.syncFiles.deleteSyncFile(oldPath, 'Restaurants/Alpha.md');

		const row = m.queries.getRestaurantByUuid(uuid);
		expect(row?.file_path).toBe(newPath);
		expect(row?.name).toBe('Alpha Dining');
		expect(m.dupQueries.getDuplicateFileCount()).toBe(0);
	});

	it('unlinking the canonical file automatically promotes the surviving duplicate', async () => {
		const uuid = 'uuid-promote-on-unlink';
		const origPath = writeVaultMd('Etta.md', makeMd(uuid, 'Etta', 'Original'), 1_000_000);
		const copyPath = writeVaultMd(
			'Etta (conflicted copy 2026-07-26).md',
			makeMd(uuid, 'Etta', 'Copy'),
			2_000_000
		);
		await m.reconciler.fullReconcile();
		expect(m.queries.getRestaurantByUuid(uuid)?.file_path).toBe(origPath);
		expect(m.dupQueries.getDuplicateFileCount()).toBe(1);

		rmSync(origPath);
		await m.reconciler.removeSingleFile(origPath);

		expect(m.queries.getRestaurantByUuid(uuid)?.file_path).toBe(copyPath);
		expect(m.dupQueries.getDuplicateFileCount()).toBe(0);
	});

	it('promote_only survives fullReconcile and change events on the demoted file', async () => {
		const uuid = 'uuid-promote-sticky';
		const origPath = writeVaultMd('Etta.md', makeMd(uuid, 'Etta', 'Original'), 1_000_000);
		const copyPath = writeVaultMd(
			'Etta (conflicted copy 2026-07-26).md',
			makeMd(uuid, 'Etta', 'Copy'),
			2_000_000
		);
		await m.reconciler.fullReconcile();

		await m.duplicates.resolveDuplicate({
			duplicateRelPath: 'Etta (conflicted copy 2026-07-26).md',
			action: 'promote_only'
		});
		expect(m.queries.getRestaurantByUuid(uuid)?.file_path).toBe(copyPath);

		// Reconcile must keep the user's promoted file as canonical.
		await m.reconciler.fullReconcile();
		expect(m.queries.getRestaurantByUuid(uuid)?.file_path).toBe(copyPath);
		expect(m.dupQueries.getDuplicateFiles().map((d) => d.filePath)).toEqual([origPath]);

		// A change event on the demoted original must NOT steal canonical back.
		writeFileSync(origPath, makeMd(uuid, 'Etta', 'Original edited externally'), 'utf8');
		await m.reconciler.indexSingleFile(origPath);
		expect(m.queries.getRestaurantByUuid(uuid)?.file_path).toBe(copyPath);
	});

	it('resolveDuplicate rejects stale shas (409) and refuses keep_original when canonical is missing', async () => {
		const uuid = 'uuid-stale';
		const origPath = writeVaultMd('Etta.md', makeMd(uuid, 'Etta', 'Original'), 1_000_000);
		const copyPath = writeVaultMd('Etta copy.md', makeMd(uuid, 'Etta', 'Copy'), 2_000_000);
		await m.reconciler.fullReconcile();

		const comp = await m.duplicates.compareDuplicate('Etta copy.md');
		// Mutate the original after comparing.
		writeFileSync(origPath, makeMd(uuid, 'Etta', 'Original changed'), 'utf8');

		await expect(
			m.duplicates.resolveDuplicate({
				duplicateRelPath: 'Etta copy.md',
				action: 'keep_original',
				expectedOriginalSha: comp.originalSha,
				expectedDuplicateSha: comp.duplicateSha
			})
		).rejects.toMatchObject({ status: 409 });
		expect(existsSync(copyPath)).toBe(true);

		// Remove the canonical file without reconciling — keep_original must refuse.
		rmSync(origPath);
		await expect(
			m.duplicates.resolveDuplicate({
				duplicateRelPath: 'Etta copy.md',
				action: 'keep_original'
			})
		).rejects.toMatchObject({ status: 409 });
		expect(existsSync(copyPath)).toBe(true);
	});

	it('per-orphan .icloud guard preserves evicted file while still pruning a genuine deletion, and watcher guards evicted unlinks', async () => {
		const evictedPath = writeVaultMd('Evicted.md', makeMd('uuid-evicted', 'Evicted'));
		const deletedPath = writeVaultMd('Deleted.md', makeMd('uuid-deleted', 'Deleted'));
		writeVaultMd('Present.md', makeMd('uuid-present', 'Present'));
		await m.reconciler.fullReconcile();

		// Evict one file (remove .md, leave .Evicted.md.icloud) and genuinely delete another.
		rmSync(evictedPath);
		writeFileSync(path.join(vault, 'Restaurants', '.Evicted.md.icloud'), 'stub');
		rmSync(deletedPath);

		// Watcher unlink for the evicted file must NOT record a tombstone or drop the row.
		await m.watcher.handleUnlink(evictedPath);
		expect(m.tombstones.getTombstone('Restaurants/Evicted.md')).toBeNull();
		expect(m.queries.getRestaurantByUuid('uuid-evicted')).not.toBeNull();

		// Full reconcile must keep Evicted.md, prune Deleted.md, and tombstone only Deleted.md.
		const res = await m.reconciler.fullReconcile();
		expect(res.removed).toBe(1);
		expect(m.queries.getRestaurantByUuid('uuid-evicted')).not.toBeNull();
		expect(m.queries.getRestaurantByUuid('uuid-deleted')).toBeNull();
		expect(m.tombstones.getTombstone('Restaurants/Evicted.md')).toBeNull();
		expect(m.tombstones.getTombstone('Restaurants/Deleted.md')).not.toBeNull();
	});

	it('caches EXDEV fallback after first write and recursively sweeps stale fallback temps under _attachments/', async () => {
		let exdevCount = 0;
		m.writer._setRenameForTesting(async (oldPath, newPath) => {
			if (path.dirname(oldPath) !== path.dirname(newPath)) {
				exdevCount++;
				const err = new Error('cross-device link') as NodeJS.ErrnoException;
				err.code = 'EXDEV';
				throw err;
			}
			await fsRename(oldPath, newPath);
		});

		const f1 = path.join(vault, 'Restaurants', 'One.md');
		const f2 = path.join(vault, 'Restaurants', 'Two.md');
		await m.writer.atomicWriteText(f1, 'one');
		await m.writer.atomicWriteText(f2, 'two');
		expect(exdevCount).toBe(1); // second write skipped cross-device attempt
		expect(readFileSync(f1, 'utf8')).toBe('one');
		expect(readFileSync(f2, 'utf8')).toBe('two');
		expect(m.writer.hasObservedExdevFallback()).toBe(true);

		// Plant a stale fallback temp inside `_attachments/etta/` and verify cleanup sweeps it.
		const attachSlug = path.join(vault, 'Restaurants', '_attachments', 'etta');
		mkdirSync(attachSlug, { recursive: true });
		const staleTmp = path.join(attachSlug, '.restauranteer-tmp-stale-photo');
		writeFileSync(staleTmp, 'partial');
		const twoHoursAgo = (Date.now() - 2 * 3600_000) / 1000;
		utimesSync(staleTmp, twoHoursAgo, twoHoursAgo);

		const cleaned = await m.writer.cleanupOldTmpFiles();
		expect(cleaned).toBeGreaterThanOrEqual(1);
		expect(existsSync(staleTmp)).toBe(false);
	});

	it('renameList resumes cleanly after partial member migration and deleteList throws ListNotFoundError on unknown list', async () => {
		const p1 = path.join(vault, 'Restaurants', 'One.md');
		const p2 = path.join(vault, 'Restaurants', 'Two.md');
		// Simulate partial state: One already has both/new, Two still has old; no target MOC yet.
		await m.save.saveRestaurant(
			p1,
			{ id: 'u1', schema_version: 1, name: 'One', lists: ['Old List', 'New List'] },
			'# One\n'
		);
		await m.save.saveRestaurant(
			p2,
			{ id: 'u2', schema_version: 1, name: 'Two', lists: ['Old List'] },
			'# Two\n'
		);

		const renamed = await m.lists.renameList('Old List', 'New List');
		expect(renamed.name).toBe('New List');
		expect(m.queries.getRestaurantByUuid('u1')?.lists).toEqual(['New List']);
		expect(m.queries.getRestaurantByUuid('u2')?.lists).toEqual(['New List']);

		await expect(m.lists.deleteList('No Such List')).rejects.toBeInstanceOf(
			m.lists.ListNotFoundError
		);
	});

	it('migrates legacy vault DB to isolated RESTAURANTEER_STATE_DIR preserving tombstones and inbox', () => {
		m.schema.closeDb();
		const legacyDir = path.join(vault, '.restauranteer');
		const legacyDbPath = path.join(legacyDir, 'index.db');
		const freshStateDir = path.join(root, 'fresh-state-migration');
		mkdirSync(legacyDir, { recursive: true });
		rmSync(freshStateDir, { recursive: true, force: true });

		// Seed a legacy DB with sync_tombstones, link_inbox, and recent_conflicts meta.
		delete process.env.RESTAURANTEER_STATE_DIR;
		const legacyDb = m.schema.getDb();
		expect(existsSync(legacyDbPath)).toBe(true);
		legacyDb
			.prepare('INSERT INTO sync_tombstones (path, deleted_at, last_sha) VALUES (?, ?, ?)')
			.run('Restaurants/Gone.md', Date.now(), 'abc123');
		legacyDb
			.prepare('INSERT INTO link_inbox (url, source, title, created_at) VALUES (?, ?, ?, ?)')
			.run('https://example.com/r', 'generic', 'Saved Link', Date.now());
		legacyDb
			.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
			.run('recent_conflicts', '[{"kind":"merged","relPath":"Etta.md","at":"2026-07-26T00:00:00Z"}]');
		m.schema.closeDb();

		// Switch to isolated state dir (no DB there yet) — getDb() should migrate via VACUUM INTO.
		process.env.RESTAURANTEER_STATE_DIR = freshStateDir;
		const migratedDb = m.schema.getDb();
		const tombstone = migratedDb
			.prepare('SELECT path, last_sha FROM sync_tombstones WHERE path = ?')
			.get('Restaurants/Gone.md') as { path: string; last_sha: string } | undefined;
		const inbox = migratedDb
			.prepare('SELECT url, source, title FROM link_inbox WHERE url = ?')
			.get('https://example.com/r') as { url: string; source: string; title: string } | undefined;
		const meta = migratedDb
			.prepare('SELECT value FROM meta WHERE key = ?')
			.get('recent_conflicts') as { value: string } | undefined;

		expect(tombstone).toEqual({ path: 'Restaurants/Gone.md', last_sha: 'abc123' });
		expect(inbox).toEqual({
			url: 'https://example.com/r',
			source: 'generic',
			title: 'Saved Link'
		});
		expect(meta?.value).toContain('Etta.md');
		// Legacy DB stays intact as backup.
		expect(existsSync(legacyDbPath)).toBe(true);

		// Restore test stateDir DB for cleanup
		m.schema.closeDb();
		process.env.RESTAURANTEER_STATE_DIR = stateDir;
		// Verify Database constructor import is exercised cleanly
		const ro = new Database(legacyDbPath, { readonly: true });
		ro.close();
	});
});
