import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

type Modules = {
	config: typeof import('../../src/lib/server/config');
	schema: typeof import('../../src/lib/server/db/schema');
	queries: typeof import('../../src/lib/server/db/queries');
	save: typeof import('../../src/lib/server/vault/save');
	reader: typeof import('../../src/lib/server/vault/reader');
	moc: typeof import('../../src/lib/server/vault/moc');
	importGoogleList: typeof import('../../src/lib/server/vault/importGoogleList');
	tombstones: typeof import('../../src/lib/server/sync/tombstones');
	lists: typeof import('../../src/lib/server/vault/lists');
	del: typeof import('../../src/lib/server/vault/delete');
};

let root: string;
let vault: string;
let m: Modules;

async function seedRestaurant(opts: {
	uuid: string;
	filename: string;
	name: string;
	lists?: string[];
	list_memberships?: { list: string; notes?: string }[];
}): Promise<string> {
	const filePath = path.join(m.config.restaurantsDir(), opts.filename);
	await m.save.saveRestaurant(
		filePath,
		{
			id: opts.uuid,
			schema_version: 1,
			name: opts.name,
			lists: opts.lists ?? [],
			...(opts.list_memberships ? { list_memberships: opts.list_memberships } : {})
		},
		`# ${opts.name}\n`,
		{ affectedLists: opts.lists ?? [] }
	);
	return filePath;
}

beforeAll(async () => {
	root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'restauranteer-lists-'));
	vault = path.join(root, 'vault');
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
	mkdirSync(path.join(vault, 'Restaurants', '_attachments'), { recursive: true });

	process.env.VAULT_PATH = vault;
	process.env.VAULT_SUBDIR = 'Restaurants';
	process.env.LOG_LEVEL = 'error';
	delete process.env.RESTAURANTEER_INDEX_PATH;

	const [config, schema, queries, save, reader, moc, importGoogleList, tombstones, lists, del] =
		await Promise.all([
			import('../../src/lib/server/config'),
			import('../../src/lib/server/db/schema'),
			import('../../src/lib/server/db/queries'),
			import('../../src/lib/server/vault/save'),
			import('../../src/lib/server/vault/reader'),
			import('../../src/lib/server/vault/moc'),
			import('../../src/lib/server/vault/importGoogleList'),
			import('../../src/lib/server/sync/tombstones'),
			import('../../src/lib/server/vault/lists'),
			import('../../src/lib/server/vault/delete')
		]);
	m = { config, schema, queries, save, reader, moc, importGoogleList, tombstones, lists, del };
});

afterAll(() => {
	m?.schema.closeDb();
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	rmSync(m.config.restaurantsDir(), { recursive: true, force: true });
	mkdirSync(m.config.listsDir(), { recursive: true });
	mkdirSync(m.config.attachmentsDir(), { recursive: true });

	const db = m.schema.getDb();
	db.exec(`
		DELETE FROM restaurants_fts;
		DELETE FROM restaurants;
		DELETE FROM sync_tombstones;
	`);
});

describe('add / remove restaurant membership', () => {
	it('adds and removes a restaurant from a list (case-insensitively) and cleans up membership notes', async () => {
		const ettaPath = await seedRestaurant({
			uuid: 'uuid-etta',
			filename: 'Etta.md',
			name: 'Etta',
			lists: ['Favourites']
		});

		await m.importGoogleList.addRestaurantToList('uuid-etta', 'Date Night', 'Book the bar seats');
		let rf = await m.reader.readRestaurant(ettaPath);
		expect(rf.frontmatter.lists).toEqual(['Favourites', 'Date Night']);
		expect(rf.frontmatter.list_memberships).toEqual([
			{ list: 'Date Night', notes: 'Book the bar seats' }
		]);
		expect(existsSync(path.join(m.config.listsDir(), 'Date Night.md'))).toBe(true);

		// Case-insensitive removal removes both list and list_memberships entry.
		const removed = await m.lists.removeRestaurantFromList('uuid-etta', 'date night');
		expect(removed).toBe(true);

		rf = await m.reader.readRestaurant(ettaPath);
		expect(rf.frontmatter.lists).toEqual(['Favourites']);
		expect(rf.frontmatter.list_memberships).toBeUndefined();
		expect(rf.frontmatter.last_synced).toBeTruthy();
		expect(existsSync(path.join(m.config.listsDir(), 'Date Night.md'))).toBe(false);

		// Removing again is a no-op returning false.
		expect(await m.lists.removeRestaurantFromList('uuid-etta', 'Date Night')).toBe(false);
	});

	it('throws RestaurantNotFoundError when removing from an unknown restaurant', async () => {
		await expect(m.lists.removeRestaurantFromList('missing', 'Date Night')).rejects.toBeInstanceOf(
			m.del.RestaurantNotFoundError
		);
	});
});

describe('renameList', () => {
	it('rewrites all members preserving per-restaurant notes, migrates MOC metadata, and tombstones old MOC', async () => {
		const ettaPath = await seedRestaurant({
			uuid: 'uuid-etta',
			filename: 'Etta.md',
			name: 'Etta',
			lists: ['Date Night', 'Favourites'],
			list_memberships: [
				{ list: 'Date Night', notes: 'Sit near the wood oven' },
				{ list: 'Favourites', notes: 'Always order the bread' }
			]
		});
		const barPath = await seedRestaurant({
			uuid: 'uuid-bar',
			filename: 'Bar Lourinha.md',
			name: 'Bar Lourinha',
			lists: ['Date Night']
		});

		await m.moc.setListMetadata('Date Night', {
			notes: 'Special occasion spots',
			icon: '🍷',
			source_url: 'https://maps.google.com/?cid=123',
			imported_at: '2026-01-10T00:00:00.000Z'
		});

		const result = await m.lists.renameList('Date Night', 'Anniversary');
		expect(result).toEqual({ name: 'Anniversary', updatedCount: 2 });

		// Member frontmatter updated and notes preserved under new list name.
		const etta = await m.reader.readRestaurant(ettaPath);
		expect(etta.frontmatter.lists).toEqual(['Anniversary', 'Favourites']);
		expect(etta.frontmatter.list_memberships).toEqual([
			{ list: 'Anniversary', notes: 'Sit near the wood oven' },
			{ list: 'Favourites', notes: 'Always order the bread' }
		]);

		const bar = await m.reader.readRestaurant(barPath);
		expect(bar.frontmatter.lists).toEqual(['Anniversary']);

		// Old MOC removed + tombstoned; new MOC carries all metadata and member links.
		expect(existsSync(path.join(m.config.listsDir(), 'Date Night.md'))).toBe(false);
		expect(m.tombstones.getTombstone('Restaurants/_Lists/Date Night.md')).not.toBeNull();

		const newMocPath = path.join(m.config.listsDir(), 'Anniversary.md');
		expect(existsSync(newMocPath)).toBe(true);
		const newMocContent = readFileSync(newMocPath, 'utf8');
		expect(newMocContent).toContain('[[Bar Lourinha]]');
		expect(newMocContent).toContain('[[Etta]]');

		const migratedMeta = await m.moc.getListMetadata('Anniversary');
		expect(migratedMeta).toEqual({
			notes: 'Special occasion spots',
			icon: '🍷',
			source_url: 'https://maps.google.com/?cid=123',
			imported_at: '2026-01-10T00:00:00.000Z'
		});
	});

	it('handles a pure case-only rename safely without losing the MOC file', async () => {
		await seedRestaurant({
			uuid: 'uuid-etta',
			filename: 'Etta.md',
			name: 'Etta',
			lists: ['date night'],
			list_memberships: [{ list: 'date night', notes: 'Cozy corner' }]
		});
		await m.lists.setListIcon('date night', '🎉');

		const res = await m.lists.renameList('date night', 'Date Night');
		expect(res).toEqual({ name: 'Date Night', updatedCount: 1 });

		const mocPath = path.join(m.config.listsDir(), 'Date Night.md');
		expect(existsSync(mocPath)).toBe(true);
		const meta = await m.moc.getListMetadata('Date Night');
		expect(meta?.icon).toBe('🎉');
		const indexed = m.queries.getRestaurantByUuid('uuid-etta');
		expect(indexed?.lists).toEqual(['Date Night']);
	});

	it('rejects invalid names and case-insensitive collisions', async () => {
		await m.moc.createEmptyListMoc('Date Night');
		await m.moc.createEmptyListMoc('Cheap Eats');

		await expect(m.lists.renameList('Date Night', '')).rejects.toBeInstanceOf(
			m.lists.ListValidationError
		);
		await expect(m.lists.renameList('Date Night', '../escape')).rejects.toBeInstanceOf(
			m.lists.ListValidationError
		);
		await expect(m.lists.renameList('Date Night', '.hidden')).rejects.toBeInstanceOf(
			m.lists.ListValidationError
		);
		await expect(m.lists.renameList('Date Night', 'cheap eats')).rejects.toBeInstanceOf(
			m.lists.ListCollisionError
		);
	});
});

describe('setListIcon', () => {
	it('sets, updates, and clears a list icon on the MOC', async () => {
		await m.moc.createEmptyListMoc('Ramen');

		await m.lists.setListIcon('Ramen', '🍜');
		expect((await m.moc.getListMetadata('Ramen'))?.icon).toBe('🍜');

		await m.lists.setListIcon('Ramen', '🥟');
		expect((await m.moc.getListMetadata('Ramen'))?.icon).toBe('🥟');

		await m.lists.setListIcon('Ramen', null);
		expect(await m.moc.getListMetadata('Ramen')).toBeNull();
	});
});

describe('deleteList', () => {
	it('removes list membership and MOC while leaving all restaurants intact', async () => {
		const ettaPath = await seedRestaurant({
			uuid: 'uuid-etta',
			filename: 'Etta.md',
			name: 'Etta',
			lists: ['Date Night', 'Favourites'],
			list_memberships: [
				{ list: 'Date Night', notes: 'Nice wine list' },
				{ list: 'Favourites', notes: 'Top pick' }
			]
		});
		const barPath = await seedRestaurant({
			uuid: 'uuid-bar',
			filename: 'Bar Lourinha.md',
			name: 'Bar Lourinha',
			lists: ['Date Night']
		});
		await m.lists.setListIcon('Date Night', '🍷');

		const res = await m.lists.deleteList('Date Night');
		expect(res).toEqual({ removedFromCount: 2 });

		// Both restaurant files and index rows MUST still exist intact.
		expect(existsSync(ettaPath)).toBe(true);
		expect(existsSync(barPath)).toBe(true);
		expect(m.queries.getRestaurantByUuid('uuid-etta')).not.toBeNull();
		expect(m.queries.getRestaurantByUuid('uuid-bar')).not.toBeNull();

		// List membership removed from both restaurants, preserving other lists & notes.
		const etta = await m.reader.readRestaurant(ettaPath);
		expect(etta.frontmatter.lists).toEqual(['Favourites']);
		expect(etta.frontmatter.list_memberships).toEqual([
			{ list: 'Favourites', notes: 'Top pick' }
		]);

		const bar = await m.reader.readRestaurant(barPath);
		expect(bar.frontmatter.lists).toEqual([]);
		expect(bar.frontmatter.list_memberships).toBeUndefined();

		// MOC file deleted and tombstoned.
		expect(existsSync(path.join(m.config.listsDir(), 'Date Night.md'))).toBe(false);
		expect(m.tombstones.getTombstone('Restaurants/_Lists/Date Night.md')).not.toBeNull();
	});

	it('deletes an empty manually-created list shell', async () => {
		await m.moc.createEmptyListMoc('Empty Shell');
		const mocPath = path.join(m.config.listsDir(), 'Empty Shell.md');
		expect(existsSync(mocPath)).toBe(true);

		const res = await m.lists.deleteList('Empty Shell');
		expect(res).toEqual({ removedFromCount: 0 });
		expect(existsSync(mocPath)).toBe(false);
		expect(m.tombstones.getTombstone('Restaurants/_Lists/Empty Shell.md')).not.toBeNull();
	});
});
