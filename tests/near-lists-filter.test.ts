import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { nearbySearchMock, hasGoogleKeyMock } = vi.hoisted(() => ({
	nearbySearchMock: vi.fn(),
	hasGoogleKeyMock: vi.fn(() => true)
}));

vi.mock('$lib/server/providers/google', () => ({
	hasGoogleKey: hasGoogleKeyMock,
	nearbySearch: nearbySearchMock
}));

type Modules = {
	queries: typeof import('../src/lib/server/db/queries');
	reconciler: typeof import('../src/lib/server/vault/reconciler');
	schema: typeof import('../src/lib/server/db/schema');
	nearData: typeof import('../src/lib/server/nearData');
	nearGet: typeof import('../src/routes/api/near/+server').GET;
	mapGet: typeof import('../src/routes/api/map/+server').GET;
};

const CENTER_LAT = -37.8136;
const CENTER_LNG = 144.9631;

let vault: string;
let m: Modules;

type FixtureOpts = {
	uuid: string;
	name: string;
	lat?: number;
	lng?: number;
	rating?: number;
	cuisine?: string[];
	lists?: string[];
	attributes?: Record<string, 'yes' | 'no'>;
};

function writeRestaurant(opts: FixtureOpts): void {
	const lines: string[] = [
		'---',
		`id: ${opts.uuid}`,
		'schema_version: 1',
		`name: ${opts.name}`,
		`lat: ${opts.lat ?? CENTER_LAT}`,
		`lng: ${opts.lng ?? CENTER_LNG}`
	];
	if (opts.rating !== undefined) lines.push(`rating: ${opts.rating}`);
	if (opts.cuisine && opts.cuisine.length > 0) {
		lines.push('cuisine:');
		for (const c of opts.cuisine) lines.push(`  - ${c}`);
	}
	if (opts.lists && opts.lists.length > 0) {
		lines.push('lists:');
		for (const l of opts.lists) lines.push(`  - ${l}`);
	}
	if (opts.attributes && Object.keys(opts.attributes).length > 0) {
		lines.push('attributes:');
		for (const [k, v] of Object.entries(opts.attributes)) {
			lines.push(`  ${k}: ${v}`);
		}
	}
	lines.push('---', '', '## Overview', '', 'Fixture entry.', '');
	writeFileSync(path.join(vault, 'Restaurants', `${opts.name}.md`), lines.join('\n'));
}

async function seedFixtures(): Promise<void> {
	writeRestaurant({
		uuid: '11111111-1111-4111-8111-111111111111',
		name: 'Tipo 00',
		lat: -37.8135,
		lng: 144.962,
		rating: 4.8,
		cuisine: ['Italian'],
		lists: ['Date Night', 'Special Occasion'],
		attributes: { walk_ins: 'no', pay_by_card: 'yes' }
	});
	writeRestaurant({
		uuid: '22222222-2222-4222-8222-222222222222',
		name: 'Shandong Mama',
		lat: -37.8128,
		lng: 144.966,
		rating: 4.3,
		cuisine: ['Chinese'],
		lists: ['Cheap Eats'],
		attributes: { walk_ins: 'yes', pay_by_card: 'yes' }
	});
	writeRestaurant({
		uuid: '33333333-3333-4333-8333-333333333333',
		name: 'Pellegrini',
		lat: -37.8118,
		lng: 144.9708,
		rating: 4.1,
		cuisine: ['Italian'],
		lists: ['Date Night', 'Cheap Eats'],
		attributes: { walk_ins: 'yes', pay_by_card: 'no' }
	});
	writeRestaurant({
		uuid: '44444444-4444-4444-8444-444444444444',
		name: 'Unlisted Bistro',
		lat: -37.814,
		lng: 144.964,
		rating: 4.9,
		cuisine: ['French'],
		attributes: { walk_ins: 'yes', pay_by_card: 'yes' }
	});
	await m.reconciler.fullReconcile();
}

beforeAll(async () => {
	vault = mkdtempSync(path.join(os.tmpdir(), 'restauranteer-near-lists-'));
	process.env.VAULT_PATH = vault;
	process.env.VAULT_SUBDIR = 'Restaurants';
	process.env.LOG_LEVEL = 'error';
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });

	const [queries, reconciler, schema, nearData, nearRoute, mapRoute] = await Promise.all([
		import('../src/lib/server/db/queries'),
		import('../src/lib/server/vault/reconciler'),
		import('../src/lib/server/db/schema'),
		import('../src/lib/server/nearData'),
		import('../src/routes/api/near/+server'),
		import('../src/routes/api/map/+server')
	]);
	m = {
		queries,
		reconciler,
		schema,
		nearData,
		nearGet: nearRoute.GET,
		mapGet: mapRoute.GET
	};
});

afterAll(() => {
	m?.schema.closeDb();
	rmSync(vault, { recursive: true, force: true });
});

beforeEach(async () => {
	rmSync(path.join(vault, 'Restaurants'), { recursive: true, force: true });
	mkdirSync(path.join(vault, 'Restaurants', '_Lists'), { recursive: true });
	nearbySearchMock.mockReset();
	hasGoogleKeyMock.mockReturnValue(true);
	nearbySearchMock.mockResolvedValue([
		{
			place_id: 'google-place-1',
			name: 'Google Nearby Cafe',
			address: '100 Bourke St, Melbourne',
			lat: -37.8132,
			lng: 144.9635,
			rating: 4.6,
			user_rating_count: 120,
			types: ['cafe'],
			price_level: 2,
			photo_name: null
		}
	]);
	await seedFixtures();
});

describe('findRestaurantsInBox lists filter', () => {
	const box = {
		minLat: -37.85,
		maxLat: -37.78,
		minLng: 144.92,
		maxLng: 145.01
	};

	it('uses case-insensitive OR semantics across selected lists', () => {
		const single = m.queries.findRestaurantsInBox({
			...box,
			lists: ['date night']
		});
		expect(single.map((r) => r.name).sort()).toEqual(['Pellegrini', 'Tipo 00']);

		const multi = m.queries.findRestaurantsInBox({
			...box,
			lists: ['SPECIAL OCCASION', 'cheap eats']
		});
		expect(multi.map((r) => r.name).sort()).toEqual(['Pellegrini', 'Shandong Mama', 'Tipo 00']);
	});

	it('ANDs lists with minRating, cuisines, and attributes', () => {
		const byRating = m.queries.findRestaurantsInBox({
			...box,
			lists: ['Date Night', 'Cheap Eats'],
			minRating: 4.5
		});
		expect(byRating.map((r) => r.name)).toEqual(['Tipo 00']);

		const byCuisine = m.queries.findRestaurantsInBox({
			...box,
			lists: ['Date Night', 'Cheap Eats'],
			cuisines: ['italian']
		});
		expect(byCuisine.map((r) => r.name).sort()).toEqual(['Pellegrini', 'Tipo 00']);

		const byAttributes = m.queries.findRestaurantsInBox({
			...box,
			lists: ['Date Night', 'Cheap Eats'],
			cuisines: ['Italian'],
			attributes: { walk_ins: 'yes', pay_by_card: 'no' }
		});
		expect(byAttributes.map((r) => r.name)).toEqual(['Pellegrini']);

		const impossible = m.queries.findRestaurantsInBox({
			...box,
			lists: ['Date Night'],
			minRating: 4.5,
			attributes: { walk_ins: 'yes' }
		});
		expect(impossible).toEqual([]);
	});
});

describe('GET /api/near list filtering & Google suppression', () => {
	async function callNear(query: string) {
		const url = new URL(`http://localhost/api/near?lat=${CENTER_LAT}&lng=${CENTER_LNG}&radius=5000${query}`);
		const res = await m.nearGet({ url } as Parameters<typeof m.nearGet>[0]);
		return (await res.json()) as {
			vault_count: number;
			google_count: number;
			results: Array<{ source: 'vault' | 'google'; name: string; lists?: string[] }>;
		};
	}

	it('includes Google results when no list filter is set', async () => {
		const body = await callNear('');
		expect(nearbySearchMock).toHaveBeenCalledTimes(1);
		expect(body.google_count).toBe(1);
		expect(body.vault_count).toBe(4);
		expect(body.results.some((r) => r.source === 'google' && r.name === 'Google Nearby Cafe')).toBe(true);
	});

	it('filters with repeated list= params using OR semantics and suppresses Google', async () => {
		const body = await callNear('&list=Special+Occasion&list=cheap+eats');
		expect(nearbySearchMock).not.toHaveBeenCalled();
		expect(body.google_count).toBe(0);
		expect(body.vault_count).toBe(3);
		expect(body.results.every((r) => r.source === 'vault')).toBe(true);
		expect(body.results.map((r) => r.name).sort()).toEqual([
			'Pellegrini',
			'Shandong Mama',
			'Tipo 00'
		]);
	});

	it('falls back to comma-separated lists= param and suppresses Google', async () => {
		const body = await callNear('&lists=Date+Night,Cheap+Eats');
		expect(nearbySearchMock).not.toHaveBeenCalled();
		expect(body.google_count).toBe(0);
		expect(body.vault_count).toBe(3);
		expect(body.results.map((r) => r.name).sort()).toEqual([
			'Pellegrini',
			'Shandong Mama',
			'Tipo 00'
		]);
	});

	it('prefers list= params over lists= when both are provided', async () => {
		const body = await callNear('&list=Special+Occasion&lists=Cheap+Eats');
		expect(nearbySearchMock).not.toHaveBeenCalled();
		expect(body.google_count).toBe(0);
		expect(body.results.map((r) => r.name)).toEqual(['Tipo 00']);
	});
});

describe('GET /api/map pins include lists', () => {
	it('returns lists: string[] on every pin with and without bbox', async () => {
		const allUrl = new URL('http://localhost/api/map');
		const allRes = await m.mapGet({ url: allUrl } as Parameters<typeof m.mapGet>[0]);
		const allBody = (await allRes.json()) as {
			pins: Array<{ name: string; lists: string[] }>;
		};
		const byName = new Map(allBody.pins.map((p) => [p.name, p.lists]));
		expect(byName.get('Tipo 00')).toEqual(['Date Night', 'Special Occasion']);
		expect(byName.get('Shandong Mama')).toEqual(['Cheap Eats']);
		expect(byName.get('Pellegrini')).toEqual(['Cheap Eats', 'Date Night']);
		expect(byName.get('Unlisted Bistro')).toEqual([]);

		const bboxUrl = new URL('http://localhost/api/map?bbox=-37.85,144.92,-37.78,145.01');
		const bboxRes = await m.mapGet({ url: bboxUrl } as Parameters<typeof m.mapGet>[0]);
		const bboxBody = (await bboxRes.json()) as {
			pins: Array<{ name: string; lists: string[] }>;
		};
		expect(bboxBody.pins).toHaveLength(4);
		for (const pin of bboxBody.pins) {
			expect(Array.isArray(pin.lists)).toBe(true);
		}
	});
});

describe('nearMapData', () => {
	it('returns distinct list names alongside cuisines', () => {
		const data = m.nearData.nearMapData();
		expect(data.lists).toEqual(['Cheap Eats', 'Date Night', 'Special Occasion']);
	});
});
