import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

type Modules = {
	config: typeof import('../../src/lib/server/config');
	writer: typeof import('../../src/lib/server/vault/writer');
	watcher: typeof import('../../src/lib/server/vault/watcher');
	reconciler: typeof import('../../src/lib/server/vault/reconciler');
	queries: typeof import('../../src/lib/server/db/queries');
	schema: typeof import('../../src/lib/server/db/schema');
	tombstones: typeof import('../../src/lib/server/sync/tombstones');
};

let root: string;
let vault: string;
let stateRoot: string;
let m: Modules;

const ENV_KEYS = [
	'RESTAURANTEER_STATE_DIR',
	'RESTAURANTEER_INDEX_PATH',
	'RESTAURANTEER_TMP_PATH',
	'WATCH_POLLING',
	'RESTAURANTEER_WATCH_POLLING',
	'WATCH_POLL_INTERVAL_MS'
] as const;

function clearDerivedEnv() {
	for (const k of ENV_KEYS) delete process.env[k];
}

function restaurantMarkdown(uuid: string, name: string): string {
	return [
		'---',
		`id: ${uuid}`,
		'schema_version: 1',
		`name: ${name}`,
		'---',
		'',
		`Notes for ${name}.`,
		''
	].join('\n');
}

beforeAll(async () => {
	root = mkdtempSync(path.join(os.tmpdir(), 'restauranteer-isolation-'));
	vault = path.join(root, 'vault');
	stateRoot = path.join(root, 'state');
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
	mkdirSync(stateRoot, { recursive: true });

	clearDerivedEnv();
	process.env.VAULT_PATH = vault;
	process.env.VAULT_SUBDIR = 'Restaurants';
	process.env.LOG_LEVEL = 'error';
	process.env.RESTAURANTEER_STATE_DIR = stateRoot;

	const [config, writer, watcher, reconciler, queries, schema, tombstones] = await Promise.all([
		import('../../src/lib/server/config'),
		import('../../src/lib/server/vault/writer'),
		import('../../src/lib/server/vault/watcher'),
		import('../../src/lib/server/vault/reconciler'),
		import('../../src/lib/server/db/queries'),
		import('../../src/lib/server/db/schema'),
		import('../../src/lib/server/sync/tombstones')
	]);
	m = { config, writer, watcher, reconciler, queries, schema, tombstones };
	// Open DB inside stateRoot so DB tests never pollute the vault.
	m.schema.getDb();
});

afterAll(() => {
	m?.writer._setRenameForTesting(null);
	m?.schema.closeDb();
	clearDerivedEnv();
	rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
	m.writer._setRenameForTesting(null);
	clearDerivedEnv();
	process.env.RESTAURANTEER_STATE_DIR = stateRoot;
});

describe('config — derived state isolation & watcher polling', () => {
	beforeEach(() => {
		clearDerivedEnv();
	});

	it('falls back to legacy vault-internal paths when no overrides are set', () => {
		expect(m.config.dbPath()).toBe(path.join(vault, '.restauranteer', 'index.db'));
		expect(m.config.tmpDir()).toBe(path.join(vault, 'Restaurants', '.restauranteer-tmp'));
		expect(m.config.derivedStateStatus()).toEqual({
			dbPath: path.join(vault, '.restauranteer', 'index.db'),
			tmpDir: path.join(vault, 'Restaurants', '.restauranteer-tmp'),
			dbIsolated: false,
			tmpIsolated: false,
			allIsolated: false
		});
	});

	it('isolates both dbPath and tmpDir when RESTAURANTEER_STATE_DIR is outside the vault', () => {
		process.env.RESTAURANTEER_STATE_DIR = stateRoot;
		expect(m.config.dbPath()).toBe(path.join(stateRoot, 'index.db'));
		expect(m.config.tmpDir()).toBe(path.join(stateRoot, 'tmp'));
		expect(m.config.derivedStateStatus()).toEqual({
			dbPath: path.join(stateRoot, 'index.db'),
			tmpDir: path.join(stateRoot, 'tmp'),
			dbIsolated: true,
			tmpIsolated: true,
			allIsolated: true
		});
	});

	it('co-locates tmpDir beside RESTAURANTEER_INDEX_PATH when index path is outside the vault', () => {
		const externalIndex = path.join(root, 'custom-local', 'index.db');
		process.env.RESTAURANTEER_INDEX_PATH = externalIndex;
		expect(m.config.dbPath()).toBe(externalIndex);
		expect(m.config.tmpDir()).toBe(path.join(root, 'custom-local', '.restauranteer-tmp'));
		expect(m.config.derivedStateStatus().allIsolated).toBe(true);
	});

	it('keeps legacy tmpDir when RESTAURANTEER_INDEX_PATH is still inside the vault', () => {
		process.env.RESTAURANTEER_INDEX_PATH = path.join(vault, 'custom', 'index.db');
		expect(m.config.tmpDir()).toBe(path.join(vault, 'Restaurants', '.restauranteer-tmp'));
		expect(m.config.derivedStateStatus().allIsolated).toBe(false);
	});

	it('honors RESTAURANTEER_INDEX_PATH and RESTAURANTEER_TMP_PATH precedence over RESTAURANTEER_STATE_DIR', () => {
		const explicitDb = path.join(root, 'override-db', 'my.db');
		const explicitTmp = path.join(root, 'override-tmp');
		process.env.RESTAURANTEER_STATE_DIR = stateRoot;
		process.env.RESTAURANTEER_INDEX_PATH = `  ${explicitDb}  `;
		process.env.RESTAURANTEER_TMP_PATH = `  ${explicitTmp}  `;

		expect(m.config.dbPath()).toBe(explicitDb);
		expect(m.config.tmpDir()).toBe(explicitTmp);
		expect(m.config.derivedStateStatus().allIsolated).toBe(true);
	});

	it('strictly checks vault boundaries in isPathOutsideVault (no prefix collision)', () => {
		expect(m.config.isPathOutsideVault(vault)).toBe(false);
		expect(m.config.isPathOutsideVault(path.join(vault, 'Restaurants', 'Etta.md'))).toBe(false);
		expect(m.config.isPathOutsideVault(`${vault}-state`)).toBe(true);
		expect(m.config.isPathOutsideVault(path.join(`${vault}-state`, 'index.db'))).toBe(true);
	});

	it('parses watchPollingEnabled and clamps watchPollIntervalMs', () => {
		expect(m.config.watchPollingEnabled()).toBe(false);
		expect(m.config.watchPollIntervalMs()).toBe(1000);

		process.env.WATCH_POLLING = '1';
		expect(m.config.watchPollingEnabled()).toBe(true);

		process.env.WATCH_POLLING = 'TRUE';
		expect(m.config.watchPollingEnabled()).toBe(true);

		process.env.WATCH_POLLING = '0';
		expect(m.config.watchPollingEnabled()).toBe(false);

		delete process.env.WATCH_POLLING;
		process.env.RESTAURANTEER_WATCH_POLLING = 'true';
		expect(m.config.watchPollingEnabled()).toBe(true);

		process.env.WATCH_POLL_INTERVAL_MS = '50';
		expect(m.config.watchPollIntervalMs()).toBe(250);

		process.env.WATCH_POLL_INTERVAL_MS = '999999';
		expect(m.config.watchPollIntervalMs()).toBe(30_000);

		process.env.WATCH_POLL_INTERVAL_MS = '2500';
		expect(m.config.watchPollIntervalMs()).toBe(2500);

		process.env.WATCH_POLL_INTERVAL_MS = 'not-a-number';
		expect(m.config.watchPollIntervalMs()).toBe(1000);
	});
});

describe('writer — cross-device (EXDEV) fallback & tmp cleanup', () => {
	beforeEach(() => {
		rmSync(path.join(vault, 'Restaurants'), { recursive: true, force: true });
		mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
		rmSync(path.join(stateRoot, 'tmp'), { recursive: true, force: true });
		mkdirSync(path.join(stateRoot, 'tmp'), { recursive: true });
	});

	function exdevError(): NodeJS.ErrnoException {
		const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
		err.code = 'EXDEV';
		return err;
	}

	it('writes exact text bytes on EXDEV and leaves zero temp files in tmpDir or target dir', async () => {
		let crossDeviceAttempts = 0;
		let sameDirRenames = 0;
		m.writer._setRenameForTesting(async (oldPath, newPath) => {
			if (path.dirname(oldPath) !== path.dirname(newPath)) {
				crossDeviceAttempts++;
				throw exdevError();
			}
			sameDirRenames++;
			await rename(oldPath, newPath);
		});

		const target = path.join(vault, 'Restaurants', 'Etta.md');
		const content = restaurantMarkdown('11111111-1111-1111-1111-111111111111', 'Etta');
		await m.writer.atomicWriteText(target, content);

		expect(crossDeviceAttempts).toBe(1);
		expect(sameDirRenames).toBe(1);
		expect(readFileSync(target, 'utf8')).toBe(content);
		expect(readdirSync(m.config.tmpDir())).toEqual([]);
		expect(
			readdirSync(path.dirname(target)).filter((n) => n.startsWith('.restauranteer-tmp'))
		).toEqual([]);
	});

	it('writes exact binary bytes on EXDEV and leaves zero temp files', async () => {
		m.writer._setRenameForTesting(async (oldPath, newPath) => {
			if (path.dirname(oldPath) !== path.dirname(newPath)) {
				throw exdevError();
			}
			await rename(oldPath, newPath);
		});

		const target = path.join(vault, 'Restaurants', '_attachments', 'photo.jpg');
		const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
		await m.writer.atomicWriteBytes(target, payload);

		expect(new Uint8Array(readFileSync(target))).toEqual(payload);
		expect(readdirSync(m.config.tmpDir())).toEqual([]);
		expect(
			readdirSync(path.dirname(target)).filter((n) => n.startsWith('.restauranteer-tmp'))
		).toEqual([]);
	});

	it('cleans up both temp files if the same-directory fallback rename also fails', async () => {
		m.writer._setRenameForTesting(async (oldPath, newPath) => {
			if (path.dirname(oldPath) !== path.dirname(newPath)) {
				throw exdevError();
			}
			const err = new Error('EIO: simulated disk error') as NodeJS.ErrnoException;
			err.code = 'EIO';
			throw err;
		});

		const target = path.join(vault, 'Restaurants', 'Broken.md');
		await expect(m.writer.atomicWriteText(target, 'hello')).rejects.toThrow('EIO');

		expect(readdirSync(m.config.tmpDir())).toEqual([]);
		expect(
			readdirSync(path.dirname(target)).filter((n) => n.startsWith('.restauranteer-tmp'))
		).toEqual([]);
	});

	it('cleanupOldTmpFiles removes stale temp files from tmpDir, restaurantsDir, and _Lists', async () => {
		const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);

		const staleInTmp = path.join(m.config.tmpDir(), 'old.tmp-1');
		const freshInTmp = path.join(m.config.tmpDir(), 'fresh.tmp-2');
		const staleInRestaurants = path.join(
			m.config.restaurantsDir(),
			'.restauranteer-tmp-stale-1'
		);
		const freshInRestaurants = path.join(
			m.config.restaurantsDir(),
			'.restauranteer-tmp-fresh-1'
		);
		const normalRestaurant = path.join(m.config.restaurantsDir(), 'Etta.md');
		const staleInLists = path.join(m.config.listsDir(), '.restauranteer-tmp-stale-2');

		for (const f of [
			staleInTmp,
			freshInTmp,
			staleInRestaurants,
			freshInRestaurants,
			normalRestaurant,
			staleInLists
		]) {
			writeFileSync(f, 'x');
		}
		for (const f of [staleInTmp, staleInRestaurants, normalRestaurant, staleInLists]) {
			utimesSync(f, twoHoursAgo, twoHoursAgo);
		}

		const cleaned = await m.writer.cleanupOldTmpFiles();
		expect(cleaned).toBe(3);

		expect(readdirSync(m.config.tmpDir())).toEqual(['fresh.tmp-2']);
		expect(readdirSync(m.config.restaurantsDir()).sort()).toEqual([
			'.restauranteer-tmp-fresh-1',
			'Etta.md',
			'_Lists'
		]);
		expect(readdirSync(m.config.listsDir())).toEqual([]);
	});
});

describe('watcher — cloud-sync & temp noise filtering', () => {
	it('ignores temp files, .restauranteer, .icloud, .DS_Store, and Thumbs.db', () => {
		const rootDir = m.config.restaurantsDir();
		expect(m.watcher.shouldIgnore(path.join(rootDir, '.restauranteer-tmp-123'), rootDir)).toBe(
			true
		);
		expect(
			m.watcher.shouldIgnore(path.join(rootDir, '.restauranteer', 'index.db-wal'), rootDir)
		).toBe(true);
		expect(m.watcher.shouldIgnore(path.join(rootDir, '.Etta.md.icloud'), rootDir)).toBe(true);
		expect(m.watcher.shouldIgnore(path.join(rootDir, 'Etta.icloud'), rootDir)).toBe(true);
		expect(m.watcher.shouldIgnore(path.join(rootDir, '.DS_Store'), rootDir)).toBe(true);
		expect(m.watcher.shouldIgnore(path.join(rootDir, 'Thumbs.db'), rootDir)).toBe(true);
		expect(m.watcher.shouldIgnore(path.join(rootDir, 'Etta.md'), rootDir)).toBe(false);
		expect(m.watcher.shouldIgnore(path.join(rootDir, '_Lists', 'Brunch.md'), rootDir)).toBe(
			false
		);
	});
});

describe('reconciler — H1 empty-scan & cloud-eviction safety guard', () => {
	beforeEach(() => {
		rmSync(path.join(vault, 'Restaurants'), { recursive: true, force: true });
		mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
		const db = m.schema.getDb();
		db.exec('DELETE FROM sync_tombstones');
		db.exec('DELETE FROM restaurants_fts');
		db.exec('DELETE FROM lists');
		db.exec('DELETE FROM tags');
		db.exec('DELETE FROM restaurants');
		m.schema.setMeta('reconcile_warning', '');
	});

	async function seedRestaurants(names: string[]) {
		const seeded: { uuid: string; filePath: string }[] = [];
		for (let i = 0; i < names.length; i++) {
			const uuid = `00000000-0000-4000-8000-00000000000${i + 1}`;
			const filePath = path.join(vault, 'Restaurants', `${names[i]}.md`);
			writeFileSync(filePath, restaurantMarkdown(uuid, names[i]));
			seeded.push({ uuid, filePath });
		}
		await m.reconciler.fullReconcile();
		return seeded;
	}

	it('skips orphan deletion & tombstones on empty scan when >= 3 restaurants were known', async () => {
		const seeded = await seedRestaurants(['Alpha', 'Beta', 'Gamma']);
		for (const s of seeded) rmSync(s.filePath);

		const result = await m.reconciler.fullReconcile();
		expect(result.removed).toBe(0);
		expect(result.skippedOrphanPruning).toBe(true);
		expect(result.warning).toBeTruthy();
		expect(m.schema.getMeta('reconcile_warning')).toBe(result.warning);
		expect(m.queries.listKnownPaths().size).toBe(3);
		expect(m.tombstones.listTombstones()).toEqual([]);
	});

	it('skips orphan deletion & tombstones when restaurantsDir is missing (ENOENT)', async () => {
		await seedRestaurants(['Solo']);
		rmSync(path.join(vault, 'Restaurants'), { recursive: true, force: true });

		const result = await m.reconciler.fullReconcile();
		expect(result.removed).toBe(0);
		expect(result.skippedOrphanPruning).toBe(true);
		expect(result.warning).toContain('missing or unmounted');
		expect(m.schema.getMeta('reconcile_warning')).toBe(result.warning);
		expect(m.queries.listKnownPaths().size).toBe(1);
		expect(m.tombstones.listTombstones()).toEqual([]);
	});

	it('skips orphan deletion & tombstones when .icloud placeholder files are present', async () => {
		const seeded = await seedRestaurants(['Alpha', 'Beta']);
		// Simulate iCloud evicting Beta.md and replacing it with .Beta.md.icloud
		rmSync(seeded[1].filePath);
		writeFileSync(path.join(vault, 'Restaurants', '.Beta.md.icloud'), 'placeholder');

		const result = await m.reconciler.fullReconcile();
		expect(result.removed).toBe(0);
		expect(result.skippedOrphanPruning).toBe(true);
		expect(result.icloudPlaceholders).toBe(1);
		expect(result.warning).toContain('iCloud');
		expect(m.schema.getMeta('reconcile_warning')).toBe(result.warning);
		expect(m.queries.getRestaurantByUuid(seeded[0].uuid)).not.toBeNull();
		expect(m.queries.getRestaurantByUuid(seeded[1].uuid)).not.toBeNull();
		expect(m.tombstones.listTombstones()).toEqual([]);
	});

	it('overrides the guard when fullReconcile({ force: true }) is called', async () => {
		const seeded = await seedRestaurants(['Alpha', 'Beta', 'Gamma']);
		for (const s of seeded) rmSync(s.filePath);

		const guarded = await m.reconciler.fullReconcile();
		expect(guarded.skippedOrphanPruning).toBe(true);
		expect(m.schema.getMeta('reconcile_warning')).toBeTruthy();

		const forced = await m.reconciler.fullReconcile({ force: true });
		expect(forced.skippedOrphanPruning).toBe(false);
		expect(forced.warning).toBeNull();
		expect(forced.removed).toBe(3);
		expect(m.queries.listKnownPaths().size).toBe(0);
		expect(m.tombstones.listTombstones()).toHaveLength(3);
		expect(m.schema.getMeta('reconcile_warning')).toBe('');
	});

	it('still removes and tombstones a normal single-file deletion when other files remain', async () => {
		const seeded = await seedRestaurants(['Alpha', 'Beta', 'Gamma']);
		m.schema.setMeta('reconcile_warning', 'stale previous warning');

		rmSync(seeded[1].filePath);
		const result = await m.reconciler.fullReconcile();

		expect(result.skippedOrphanPruning).toBe(false);
		expect(result.warning).toBeNull();
		expect(result.removed).toBe(1);
		expect(m.queries.getRestaurantByUuid(seeded[1].uuid)).toBeNull();
		expect(m.queries.listKnownPaths().size).toBe(2);
		expect(m.tombstones.getTombstone('Restaurants/Beta.md')).not.toBeNull();
		expect(m.schema.getMeta('reconcile_warning')).toBe('');
	});
});
