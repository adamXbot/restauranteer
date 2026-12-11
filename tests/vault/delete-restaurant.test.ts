import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

type Modules = {
	config: typeof import('../../src/lib/server/config');
	schema: typeof import('../../src/lib/server/db/schema');
	queries: typeof import('../../src/lib/server/db/queries');
	save: typeof import('../../src/lib/server/vault/save');
	moc: typeof import('../../src/lib/server/vault/moc');
	tombstones: typeof import('../../src/lib/server/sync/tombstones');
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
	tags?: string[];
	body?: string;
}): Promise<{ filePath: string; sha: string }> {
	const filePath = path.join(m.config.restaurantsDir(), opts.filename);
	const body =
		opts.body ??
		[
			`# ${opts.name}`,
			'',
			'## Visits',
			'',
			'### 2026-06-15 — Dinner',
			'',
			'**Rating:** 5/5  ',
			'',
			'Unforgettable handmade pasta and lively atmosphere.',
			''
		].join('\n');
	const { sha } = await m.save.saveRestaurant(
		filePath,
		{
			id: opts.uuid,
			schema_version: 1,
			name: opts.name,
			lists: opts.lists ?? [],
			tags: opts.tags ?? []
		},
		body,
		{ affectedLists: opts.lists ?? [] }
	);
	return { filePath, sha };
}

beforeAll(async () => {
	root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'restauranteer-delete-'));
	vault = path.join(root, 'vault');
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
	mkdirSync(path.join(vault, 'Restaurants', '_attachments'), { recursive: true });

	process.env.VAULT_PATH = vault;
	process.env.VAULT_SUBDIR = 'Restaurants';
	process.env.LOG_LEVEL = 'error';
	delete process.env.RESTAURANTEER_INDEX_PATH;

	const [config, schema, queries, save, moc, tombstones, del] = await Promise.all([
		import('../../src/lib/server/config'),
		import('../../src/lib/server/db/schema'),
		import('../../src/lib/server/db/queries'),
		import('../../src/lib/server/vault/save'),
		import('../../src/lib/server/vault/moc'),
		import('../../src/lib/server/sync/tombstones'),
		import('../../src/lib/server/vault/delete')
	]);
	m = { config, schema, queries, save, moc, tombstones, del };
});

afterAll(() => {
	m?.schema.closeDb();
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	// Reset vault contents and SQLite tables cleanly between tests.
	rmSync(m.config.restaurantsDir(), { recursive: true, force: true });
	mkdirSync(m.config.listsDir(), { recursive: true });
	mkdirSync(m.config.attachmentsDir(), { recursive: true });

	const db = m.schema.getDb();
	db.exec(`
		DELETE FROM restaurants_fts;
		DELETE FROM restaurants;
		DELETE FROM photo_url_cache;
		DELETE FROM sync_tombstones;
		DELETE FROM duplicate_files;
	`);
});

describe('deleteRestaurant', () => {
	it('deletes markdown, attachments, index, FTS, visits, regenerates MOCs, and records tombstones', async () => {
		const { filePath: ettaPath, sha: ettaSha } = await seedRestaurant({
			uuid: 'uuid-etta',
			filename: 'Etta.md',
			name: 'Etta',
			lists: ['Date Night', 'Solo List'],
			tags: ['wine', 'brunswick'],
			body: [
				'# Etta',
				'',
				'## Visits',
				'',
				'### 2026-06-15 — Dinner',
				'',
				'**Rating:** 5/5  ',
				'',
				'Unforgettable woodfired sourdough and lively atmosphere.',
				'',
				'![](_attachments/etta/20260615-190000-1.jpg)',
				''
			].join('\n')
		});
		await seedRestaurant({
			uuid: 'uuid-other',
			filename: 'Bar Lourinha.md',
			name: 'Bar Lourinha',
			lists: ['Date Night']
		});

		// Create restaurant attachments (photos + thumbnails) and another restaurant's folder.
		const ettaAttachDir = path.join(m.config.attachmentsDir(), 'etta');
		const otherAttachDir = path.join(m.config.attachmentsDir(), 'bar-lourinha');
		mkdirSync(ettaAttachDir, { recursive: true });
		mkdirSync(otherAttachDir, { recursive: true });
		const photo1 = path.join(ettaAttachDir, '20260615-190000-1.jpg');
		const thumb1 = path.join(ettaAttachDir, '20260615-190000-1.thumb.jpg');
		const otherPhoto = path.join(otherAttachDir, '20260615-190000-1.jpg');
		writeFileSync(photo1, 'jpeg-bytes');
		writeFileSync(thumb1, 'thumb-bytes');
		writeFileSync(otherPhoto, 'other-bytes');

		// Sanity checks before deletion.
		expect(await m.del.countRestaurantAttachments(ettaPath, 'uuid-etta')).toBe(2);
		expect(m.queries.searchVaultFts('woodfired')).toHaveLength(1);
		expect(m.queries.getAllVisits().filter((v) => v.restaurantUuid === 'uuid-etta')).toHaveLength(1);
		expect(existsSync(path.join(m.config.listsDir(), 'Date Night.md'))).toBe(true);
		expect(existsSync(path.join(m.config.listsDir(), 'Solo List.md'))).toBe(true);

		const result = await m.del.deleteRestaurant('uuid-etta');

		expect(result.uuid).toBe('uuid-etta');
		expect(result.name).toBe('Etta');
		expect(result.filePath).toBe(ettaPath);
		expect(result.attachmentsDir).toBe(path.resolve(ettaAttachDir));
		expect(result.removedAttachments).toBe(2);
		expect(result.affectedLists.sort()).toEqual(['Date Night', 'Solo List']);

		// Files removed; sibling restaurant and its attachments untouched.
		expect(existsSync(ettaPath)).toBe(false);
		expect(existsSync(ettaAttachDir)).toBe(false);
		expect(existsSync(otherPhoto)).toBe(true);

		// SQLite index, FTS, tags, lists, and visits cleaned up.
		expect(m.queries.getRestaurantByUuid('uuid-etta')).toBeNull();
		expect(m.queries.searchVaultFts('Etta')).toHaveLength(0);
		expect(m.queries.searchVaultFts('woodfired')).toHaveLength(0);
		expect(m.queries.getAllVisits().filter((v) => v.restaurantUuid === 'uuid-etta')).toHaveLength(0);
		const db = m.schema.getDb();
		expect(
			db.prepare('SELECT COUNT(*) AS n FROM tags WHERE restaurant_uuid = ?').get('uuid-etta')
		).toEqual({ n: 0 });
		expect(
			db.prepare('SELECT COUNT(*) AS n FROM lists WHERE restaurant_uuid = ?').get('uuid-etta')
		).toEqual({ n: 0 });

		// MOCs regenerated: Date Night keeps Bar Lourinha only; Solo List MOC removed.
		const dateNightMoc = readFileSync(path.join(m.config.listsDir(), 'Date Night.md'), 'utf8');
		expect(dateNightMoc).toContain('[[Bar Lourinha]]');
		expect(dateNightMoc).not.toContain('[[Etta]]');
		expect(existsSync(path.join(m.config.listsDir(), 'Solo List.md'))).toBe(false);

		// Sync tombstones recorded for markdown note, both attachments, and removed empty MOC.
		const mdTombstone = m.tombstones.getTombstone('Restaurants/Etta.md');
		expect(mdTombstone).not.toBeNull();
		expect(mdTombstone?.last_sha).toBe(ettaSha);
		expect(
			m.tombstones.getTombstone('Restaurants/_attachments/etta/20260615-190000-1.jpg')
		).not.toBeNull();
		expect(
			m.tombstones.getTombstone('Restaurants/_attachments/etta/20260615-190000-1.thumb.jpg')
		).not.toBeNull();
		expect(m.tombstones.getTombstone('Restaurants/_Lists/Solo List.md')).not.toBeNull();
	});

	it('throws RestaurantNotFoundError for unknown uuid', async () => {
		await expect(m.del.deleteRestaurant('does-not-exist')).rejects.toBeInstanceOf(
			m.del.RestaurantNotFoundError
		);
	});

	it('tolerates ENOENT when the markdown file was already deleted externally', async () => {
		const { filePath } = await seedRestaurant({
			uuid: 'uuid-gone',
			filename: 'Already Gone.md',
			name: 'Already Gone',
			lists: ['Gone List']
		});
		rmSync(filePath);
		expect(existsSync(filePath)).toBe(false);

		const result = await m.del.deleteRestaurant('uuid-gone');
		expect(result.uuid).toBe('uuid-gone');
		expect(m.queries.getRestaurantByUuid('uuid-gone')).toBeNull();
		expect(existsSync(path.join(m.config.listsDir(), 'Gone List.md'))).toBe(false);
		expect(m.tombstones.getTombstone('Restaurants/Already Gone.md')).not.toBeNull();
	});

	it('refuses path traversal when an indexed row points outside restaurantsDir', async () => {
		const outsideFile = path.join(root, 'do-not-delete.md');
		writeFileSync(outsideFile, 'precious data');

		// Plant an indexed row pointing outside `Restaurants/`.
		m.queries.upsertRestaurant({
			frontmatter: { id: 'uuid-escape', name: 'Escape' },
			body: '# Escape\n',
			rawContent: '---\nid: uuid-escape\nname: Escape\n---\n# Escape\n',
			filePath: outsideFile,
			mtime: Date.now(),
			sha256: 'deadbeef'
		});

		await expect(m.del.deleteRestaurant('uuid-escape')).rejects.toThrow(/outside restaurants/i);
		expect(existsSync(outsideFile)).toBe(true);
		expect(readFileSync(outsideFile, 'utf8')).toBe('precious data');
	});

	it('protects the shared _attachments/ root for non-Latin filenames like 寿司.md', async () => {
		const { filePath: sushiPath } = await seedRestaurant({
			uuid: 'uuid-sushi',
			filename: '寿司.md',
			name: '寿司'
		});

		// Plant another restaurant's attachment folder AND a loose file inside `_attachments/`.
		const siblingDir = path.join(m.config.attachmentsDir(), 'etta');
		mkdirSync(siblingDir, { recursive: true });
		const siblingPhoto = path.join(siblingDir, 'photo.jpg');
		const loosePhoto = path.join(m.config.attachmentsDir(), 'loose.jpg');
		writeFileSync(siblingPhoto, 'keep-me');
		writeFileSync(loosePhoto, 'keep-loose');

		expect(m.del.attachmentFolderForRestaurant(sushiPath, 'uuid-sushi')).toBeNull();
		expect(await m.del.countRestaurantAttachments(sushiPath, 'uuid-sushi')).toBe(0);

		const result = await m.del.deleteRestaurant('uuid-sushi');
		expect(result.attachmentsDir).toBeNull();
		expect(result.removedAttachments).toBe(0);
		expect(existsSync(sushiPath)).toBe(false);

		// Shared `_attachments/` directory and all its contents MUST survive untouched.
		expect(existsSync(m.config.attachmentsDir())).toBe(true);
		expect(existsSync(siblingPhoto)).toBe(true);
		expect(existsSync(loosePhoto)).toBe(true);
	});

	it('preserves another restaurant’s photos when two restaurants share an attachment slug', async () => {
		const sharedDir = path.join(m.config.attachmentsDir(), 'sushi');
		mkdirSync(sharedDir, { recursive: true });
		const photoA = path.join(sharedDir, 'photo-a.jpg');
		const thumbA = path.join(sharedDir, 'photo-a.thumb.jpg');
		const photoB = path.join(sharedDir, 'photo-b.jpg');
		const thumbB = path.join(sharedDir, 'photo-b.thumb.jpg');
		writeFileSync(photoA, 'a-bytes');
		writeFileSync(thumbA, 'a-thumb');
		writeFileSync(photoB, 'b-bytes');
		writeFileSync(thumbB, 'b-thumb');

		await seedRestaurant({
			uuid: 'uuid-sushi-a',
			filename: 'Sushi.md',
			name: 'Sushi',
			body: '# Sushi\n\n## Visits\n\n### 2026-06-01 — Lunch\n\n![](_attachments/sushi/photo-a.jpg)\n'
		});
		await seedRestaurant({
			uuid: 'uuid-sushi-b',
			filename: 'Sushi 寿司.md',
			name: 'Sushi 寿司',
			body: '# Sushi 寿司\n\n## Visits\n\n### 2026-06-02 — Dinner\n\n![](_attachments/sushi/photo-b.jpg)\n'
		});

		const result = await m.del.deleteRestaurant('uuid-sushi-a');
		expect(result.removedAttachments).toBe(2);
		expect(existsSync(photoA)).toBe(false);
		expect(existsSync(thumbA)).toBe(false);
		// Second restaurant's photos in the same slug folder MUST survive untouched.
		expect(existsSync(photoB)).toBe(true);
		expect(existsSync(thumbB)).toBe(true);
		expect(existsSync(sharedDir)).toBe(true);
	});

	it('deletes and tombstones duplicate-id copies so reconcile cannot resurrect the restaurant', async () => {
		const { filePath: origPath } = await seedRestaurant({
			uuid: 'uuid-dup-del',
			filename: 'Bar.md',
			name: 'Bar'
		});
		const copyPath = path.join(m.config.restaurantsDir(), 'Bar (conflicted copy 2026-07-26).md');
		writeFileSync(copyPath, readFileSync(origPath, 'utf8'));

		const reconciler = await import('../../src/lib/server/vault/reconciler');
		await reconciler.fullReconcile();
		expect(m.queries.getRestaurantByUuid('uuid-dup-del')?.file_path).toBe(origPath);

		const result = await m.del.deleteRestaurant('uuid-dup-del');
		expect(result.removedDuplicates).toBe(1);
		expect(existsSync(origPath)).toBe(false);
		expect(existsSync(copyPath)).toBe(false);
		expect(
			m.tombstones.getTombstone('Restaurants/Bar (conflicted copy 2026-07-26).md')
		).not.toBeNull();

		await reconciler.fullReconcile();
		expect(m.queries.getRestaurantByUuid('uuid-dup-del')).toBeNull();
	});
});
