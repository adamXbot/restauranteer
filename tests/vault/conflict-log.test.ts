import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

type Modules = {
	schema: typeof import('../../src/lib/server/db/schema');
	conflictLog: typeof import('../../src/lib/server/vault/conflictLog');
};

let vault: string;
let m: Modules;

beforeAll(async () => {
	vault = mkdtempSync(path.join(os.tmpdir(), 'restauranteer-conflictlog-'));
	process.env.VAULT_PATH = vault;
	process.env.VAULT_SUBDIR = 'Restaurants';
	process.env.LOG_LEVEL = 'error';
	mkdirSync(path.join(vault, 'Restaurants'), { recursive: true });

	const [schema, conflictLog] = await Promise.all([
		import('../../src/lib/server/db/schema'),
		import('../../src/lib/server/vault/conflictLog')
	]);
	m = { schema, conflictLog };
});

afterAll(() => {
	m?.schema.closeDb();
	rmSync(vault, { recursive: true, force: true });
});

beforeEach(() => {
	const db = m.schema.getDb();
	db.exec('DELETE FROM meta');
});

describe('conflictLog', () => {
	it('returns an empty list when nothing has been logged', () => {
		expect(m.conflictLog.getConflictLog()).toEqual([]);
	});

	it('appends entries newest-first and persists them in meta', () => {
		m.conflictLog.appendConflictLog({
			relPath: 'Etta.md',
			kind: 'kept_original',
			copyRelPath: 'Etta copy.md',
			detail: 'First entry',
			at: '2026-07-01T10:00:00.000Z'
		});
		m.conflictLog.appendConflictLog({
			relPath: 'Tipo 00.md',
			kind: 'merged',
			copyRelPath: 'Tipo 00 (conflicted copy).md',
			detail: 'Second entry',
			at: '2026-07-02T10:00:00.000Z'
		});

		const log = m.conflictLog.getConflictLog();
		expect(log).toHaveLength(2);
		expect(log[0].relPath).toBe('Tipo 00.md');
		expect(log[0].kind).toBe('merged');
		expect(log[1].relPath).toBe('Etta.md');
		expect(log[1].kind).toBe('kept_original');
	});

	it('caps the log at 20 newest entries', () => {
		for (let i = 1; i <= 25; i++) {
			m.conflictLog.appendConflictLog({
				relPath: `Place-${i}.md`,
				kind: 'deleted_copy',
				at: new Date(1_700_000_000_000 + i * 1000).toISOString()
			});
		}

		const log = m.conflictLog.getConflictLog();
		expect(log).toHaveLength(20);
		expect(log[0].relPath).toBe('Place-25.md');
		expect(log[19].relPath).toBe('Place-6.md');
	});

	it('clears the log cleanly', () => {
		m.conflictLog.appendConflictLog({
			relPath: 'Etta.md',
			kind: 'promoted'
		});
		expect(m.conflictLog.getConflictLog()).toHaveLength(1);
		m.conflictLog.clearConflictLog();
		expect(m.conflictLog.getConflictLog()).toEqual([]);
	});

	it('recovers gracefully if meta contains corrupt JSON', () => {
		m.schema.setMeta('recent_conflicts', '{not valid json');
		expect(m.conflictLog.getConflictLog()).toEqual([]);
	});
});
