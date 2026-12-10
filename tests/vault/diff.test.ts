import { describe, expect, it } from 'vitest';
import {
	MAX_DIFF_BYTES,
	buildMergedDocument,
	computeLineDiff,
	summarizeMarkdownDiff
} from '../../src/lib/vaultDiff';

const BASE_DOC = [
	'---',
	'id: 11111111-2222-3333-4444-555555555555',
	'schema_version: 1',
	'name: Etta',
	'suburb: Brunswick East',
	'rating: 4',
	'cuisine:',
	'  - Modern Australian',
	'tags:',
	'  - wine',
	'  - date-night',
	'lists:',
	'  - Favourites',
	'attributes:',
	'  takes_bookings: yes',
	'  walk_ins: no',
	'---',
	'',
	'Great neighbourhood dining room.',
	'',
	'## Visits',
	'',
	'### 2026-05-01 — Dinner',
	'',
	'**Rating:** 4/5',
	'',
	'Loved the flatbread.',
	''
].join('\n');

describe('computeLineDiff', () => {
	it('identifies byte-identical files with zero hunks', () => {
		const diff = computeLineDiff(BASE_DOC, BASE_DOC);
		expect(diff.isByteIdentical).toBe(true);
		expect(diff.hunkCount).toBe(0);
		expect(diff.differsOnlyByLineEndings).toBe(false);
		expect(diff.differsOnlyByTrailingNewline).toBe(false);
		expect(diff.truncated).toBe(false);
		expect(diff.segments).toHaveLength(1);
		expect(diff.segments[0].type).toBe('context');
	});

	it('detects line-ending-only differences cleanly', () => {
		const crlf = BASE_DOC.replace(/\n/g, '\r\n');
		const diff = computeLineDiff(BASE_DOC, crlf);
		expect(diff.isByteIdentical).toBe(false);
		expect(diff.differsOnlyByLineEndings).toBe(true);
		expect(diff.differsOnlyByTrailingNewline).toBe(false);
		expect(diff.hunkCount).toBe(0);
	});

	it('detects trailing-newline-only differences cleanly', () => {
		const noTrailing = BASE_DOC.slice(0, -1);
		const diff = computeLineDiff(BASE_DOC, noTrailing);
		expect(diff.isByteIdentical).toBe(false);
		expect(diff.differsOnlyByLineEndings).toBe(false);
		expect(diff.differsOnlyByTrailingNewline).toBe(true);
		expect(diff.hunkCount).toBe(0);
	});

	it('produces accurate multi-hunk segments and reconstructs cleanly via buildMergedDocument', () => {
		const copy = BASE_DOC.replace('rating: 4', 'rating: 4.5').replace(
			'Loved the flatbread.',
			'Loved the flatbread and smoked trout.'
		);
		const diff = computeLineDiff(BASE_DOC, copy);
		expect(diff.isByteIdentical).toBe(false);
		expect(diff.hunkCount).toBe(2);

		const hunks = diff.segments.filter((s) => s.type === 'hunk');
		expect(hunks).toHaveLength(2);
		expect(hunks[0].id).toBe(0);
		expect(hunks[0].originalLines).toEqual(['rating: 4']);
		expect(hunks[0].copyLines).toEqual(['rating: 4.5']);
		expect(hunks[1].id).toBe(1);
		expect(hunks[1].originalLines).toEqual(['Loved the flatbread.']);
		expect(hunks[1].copyLines).toEqual(['Loved the flatbread and smoked trout.']);

		// All original reproduces original exactly
		expect(buildMergedDocument(diff, { 0: 'original', 1: 'original' })).toBe(BASE_DOC);
		// All copy reproduces copy exactly
		expect(buildMergedDocument(diff, { 0: 'copy', 1: 'copy' })).toBe(copy);
		// Cherry-pick rating from copy, notes from original
		const mixed = buildMergedDocument(diff, { 0: 'copy', 1: 'original' });
		expect(mixed).toContain('rating: 4.5');
		expect(mixed).toContain('Loved the flatbread.\n');
		expect(mixed).not.toContain('smoked trout');
	});

	it('marks diffs exceeding MAX_DIFF_BYTES as truncated', () => {
		const line = 'x'.repeat(200) + '\n';
		const big = line.repeat(Math.ceil(MAX_DIFF_BYTES / line.length) + 10);
		const diff = computeLineDiff(big, big + 'extra\n');
		expect(diff.truncated).toBe(true);
		expect(diff.isByteIdentical).toBe(false);
	});
});

describe('summarizeMarkdownDiff', () => {
	it('reports byte-identical files with a clear headline and no findings', () => {
		const summary = summarizeMarkdownDiff(BASE_DOC, BASE_DOC);
		expect(summary.isByteIdentical).toBe(true);
		expect(summary.findings).toEqual([]);
		expect(summary.headline).toContain('identical');
	});

	it('summarizes frontmatter scalars, lists, maps, visits, and body notes', () => {
		const copy = [
			'---',
			'id: 11111111-2222-3333-4444-555555555555',
			'schema_version: 1',
			'name: Etta',
			'suburb: Fitzroy North',
			'rating: 4.5',
			'phone: 03 9448 8233',
			'cuisine:',
			'  - Modern Australian',
			'tags:',
			'  - wine',
			'  - brunch',
			'lists:',
			'  - Favourites',
			'attributes:',
			'  takes_bookings: yes',
			'  walk_ins: yes',
			'---',
			'',
			'Great neighbourhood dining room with wood-fired oven.',
			'',
			'## Visits',
			'',
			'### 2026-05-01 — Dinner',
			'',
			'**Rating:** 4.5/5',
			'',
			'Loved the flatbread.',
			'',
			'### 2026-06-12 — Lunch',
			'',
			'**Rating:** 5/5',
			'',
			'Unbelievable lunch.',
			''
		].join('\n');

		const summary = summarizeMarkdownDiff(BASE_DOC, copy);
		expect(summary.isByteIdentical).toBe(false);
		expect(summary.truncated).toBe(false);

		const byLabel = new Map(summary.findings.map((f) => [f.label, f]));
		expect(byLabel.get('Suburb')?.detail).toBe('Brunswick East → Fitzroy North');
		expect(byLabel.get('Rating')?.detail).toBe('4 → 4.5');
		expect(byLabel.get('Phone')?.detail).toContain('only in the copy');
		expect(byLabel.get('Tags')?.detail).toContain('+brunch');
		expect(byLabel.get('Tags')?.detail).toContain('−date-night');
		expect(byLabel.get('Attributes')?.detail).toContain('walk_ins: no → yes');
		expect(byLabel.get('Visits')?.detail).toContain('1 only in the copy');
		expect(byLabel.get('Visits')?.detail).toContain('2026-06-12 — Lunch');
		expect(byLabel.get('Visit 2026-05-01 — Dinner')?.detail).toContain('differ');
		expect(byLabel.get('Notes')?.detail).toContain('differ');
	});

	it('handles unreadable frontmatter gracefully without throwing', () => {
		const broken = '---\nid: 111\nname: Etta\n(no closing delimiter\n';
		const summary = summarizeMarkdownDiff(BASE_DOC, broken);
		expect(summary.findings.some((f) => f.kind === 'unreadable')).toBe(true);
		expect(summary.lineDiff.hunkCount).toBeGreaterThan(0);
	});
});
