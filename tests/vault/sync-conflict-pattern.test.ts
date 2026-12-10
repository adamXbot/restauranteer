import { describe, expect, it } from 'vitest';
import {
	describeConflictSource,
	looksLikeConflictCopy,
	matchConflictPattern,
	pickCanonical,
	stemOfPath
} from '../../src/lib/server/vault/syncConflictPattern';

describe('stemOfPath', () => {
	it('strips directory and .md suffix', () => {
		expect(stemOfPath('Restaurants/Etta.md')).toBe('Etta');
		expect(stemOfPath('/vault/Restaurants/Sub/Etta Dining.md')).toBe('Etta Dining');
		expect(stemOfPath('Restaurants\\Etta.md')).toBe('Etta');
		expect(stemOfPath('Etta')).toBe('Etta');
		expect(stemOfPath('.md')).toBe('.md');
	});
});

describe('matchConflictPattern', () => {
	it('recognizes Restauranteer conflict copies', () => {
		expect(matchConflictPattern('Etta (conflict 2026-07-17).md')).toEqual({
			kind: 'restauranteer',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta (conflict).md')).toEqual({
			kind: 'restauranteer',
			baseStem: 'Etta'
		});
	});

	it('recognizes Dropbox and Nextcloud conflicted copies', () => {
		expect(matchConflictPattern('Etta (conflicted copy 2026-07-26).md')).toEqual({
			kind: 'conflictedCopy',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern("Etta (Adam's conflicted copy 2026-07-26).md")).toEqual({
			kind: 'conflictedCopy',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta (conflicted copy adam 2026-07-26 101112).md')).toEqual({
			kind: 'conflictedCopy',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta (conflict copy 2026-07-26).md')).toEqual({
			kind: 'conflictedCopy',
			baseStem: 'Etta'
		});
	});

	it('recognizes Syncthing conflict copies', () => {
		expect(matchConflictPattern('Etta.sync-conflict-20260726-101112-K3PLM7Q.md')).toEqual({
			kind: 'syncthing',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta.sync-conflict-20260726-101112.md')).toEqual({
			kind: 'syncthing',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta.sync-conflict-bad.md')).toBeNull();
		expect(matchConflictPattern('Etta.sync-conflict-20260726-101112X.md')).toBeNull();
	});

	it('recognizes Finder and Windows copy suffixes without false positives', () => {
		expect(matchConflictPattern('Etta copy.md')).toEqual({
			kind: 'copySuffix',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta copy 2.md')).toEqual({
			kind: 'copySuffix',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta - Copy.md')).toEqual({
			kind: 'copySuffix',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta - Copy 3.md')).toEqual({
			kind: 'copySuffix',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta (copy).md')).toEqual({
			kind: 'copySuffix',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta (copy 2).md')).toEqual({
			kind: 'copySuffix',
			baseStem: 'Etta'
		});

		// Leading or interior "copy" must NOT trigger
		expect(matchConflictPattern('Copy Kitchen.md')).toBeNull();
		expect(matchConflictPattern('Copy.md')).toBeNull();
	});

	it('gates numericSuffix on isKnownStem so ordinary numbered restaurants are safe', () => {
		expect(matchConflictPattern('Table 2.md')).toBeNull();
		expect(matchConflictPattern('Pho 79.md')).toBeNull();
		expect(matchConflictPattern('Etta (2).md')).toBeNull();

		const known = new Set(['Etta', 'Table']);
		expect(matchConflictPattern('Etta 2.md', known)).toEqual({
			kind: 'numericSuffix',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Etta (2).md', known)).toEqual({
			kind: 'numericSuffix',
			baseStem: 'Etta'
		});
		expect(matchConflictPattern('Table 2.md', (s) => known.has(s))).toEqual({
			kind: 'numericSuffix',
			baseStem: 'Table'
		});
		// " 1" is never treated as a copy suffix
		expect(matchConflictPattern('Etta 1.md', known)).toBeNull();
		expect(matchConflictPattern('Pho 79.md', known)).toBeNull();
	});
});

describe('pickCanonical', () => {
	it('prefers non-conflict names over conflict copies even when newer', () => {
		const winner = pickCanonical([
			{ filePath: '/vault/Etta (conflicted copy 2026-07-26).md', mtime: 1000 },
			{ filePath: '/vault/Etta.md', mtime: 5000 }
		]);
		expect(winner?.filePath).toBe('/vault/Etta.md');
	});

	it('uses sibling stems to recognize numbered copies like Etta 2.md', () => {
		const winner = pickCanonical([
			{ filePath: '/vault/Etta 2.md', mtime: 1000 },
			{ filePath: '/vault/Etta.md', mtime: 9000 }
		]);
		expect(winner?.filePath).toBe('/vault/Etta.md');
	});

	it('falls back to earliest mtime when neither or both look like copies', () => {
		const winner = pickCanonical([
			{ filePath: '/vault/A-Newer.md', mtime: 5000 },
			{ filePath: '/vault/Z-Older.md', mtime: 2000 }
		]);
		expect(winner?.filePath).toBe('/vault/Z-Older.md');
	});

	it('breaks exact mtime ties lexicographically by filePath', () => {
		const winner = pickCanonical([
			{ filePath: '/vault/B.md', mtime: 2000 },
			{ filePath: '/vault/A.md', mtime: 2000 }
		]);
		expect(winner?.filePath).toBe('/vault/A.md');
	});

	it('handles empty and single-element lists', () => {
		expect(pickCanonical([])).toBeNull();
		const single = { filePath: '/vault/Etta.md', mtime: 1000 };
		expect(pickCanonical([single])).toBe(single);
	});
});

describe('looksLikeConflictCopy & describeConflictSource', () => {
	it('returns source hints for each conflict family and null for plain names', () => {
		expect(looksLikeConflictCopy('Etta.md')).toBe(false);
		expect(describeConflictSource('Etta.md')).toBeNull();

		expect(describeConflictSource('Etta (conflicted copy 2026-07-26).md')).toContain('Dropbox');
		expect(describeConflictSource('Etta.sync-conflict-20260726-101112-ABC.md')).toContain(
			'Syncthing'
		);
		expect(describeConflictSource('Etta (conflict 2026-07-26).md')).toContain('Restauranteer');
		expect(describeConflictSource('Etta copy.md')).toContain('Finder');
		expect(describeConflictSource('Etta 2.md', new Set(['Etta']))).toContain('iCloud');
	});
});
