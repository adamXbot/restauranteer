/**
 * Shared client + server Markdown diff & merge engine.
 *
 * Zero server-only or Node-only imports: safe in both SvelteKit client bundles
 * and server/vitest contexts.
 */

export const MAX_DIFF_BYTES = 256 * 1024;
export const DEFAULT_LINE_LIMIT = 3_000;

export type LineEndingStyle = 'none' | 'lf' | 'crlf' | 'cr' | 'mixed';

export type DiffContextSegment = {
	type: 'context';
	lines: string[];
	originalStartLine: number;
	copyStartLine: number;
};

export type DiffHunkSegment = {
	type: 'hunk';
	id: number;
	originalLines: string[];
	copyLines: string[];
	originalStartLine: number;
	copyStartLine: number;
};

export type DiffSegment = DiffContextSegment | DiffHunkSegment;

export type LineDiffResult = {
	segments: DiffSegment[];
	isByteIdentical: boolean;
	differsOnlyByLineEndings: boolean;
	differsOnlyByTrailingNewline: boolean;
	lineEndingsDiffer: boolean;
	trailingNewlineDiffers: boolean;
	originalLineEnding: LineEndingStyle;
	copyLineEnding: LineEndingStyle;
	originalHasTrailingNewline: boolean;
	copyHasTrailingNewline: boolean;
	truncated: boolean;
	insertedLineCount: number;
	removedLineCount: number;
	hunkCount: number;
};

export type DiffFindingKind =
	| 'fieldAdded'
	| 'fieldRemoved'
	| 'fieldChanged'
	| 'listChanged'
	| 'mapChanged'
	| 'visitsOneSided'
	| 'visitChanged'
	| 'bodyChanged'
	| 'framing'
	| 'unreadable';

export type DiffFinding = {
	label: string;
	detail: string;
	kind: DiffFindingKind;
	side?: 'original' | 'copy' | null;
};

export type MarkdownDiffSummary = {
	headline: string;
	findings: DiffFinding[];
	lineDiff: LineDiffResult;
	isByteIdentical: boolean;
	truncated: boolean;
};

export type DiffOptions = {
	maxBytes?: number;
	lineLimit?: number;
};

// ---------------------------------------------------------------------------
// Line splitting & normalization
// ---------------------------------------------------------------------------

type SplitResult = {
	lines: string[];
	lineEnding: LineEndingStyle;
	hasTrailingNewline: boolean;
};

const utf8Encoder = new TextEncoder();

function clipTextToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
	// Fast path: UTF-16 length * 3 is an upper bound on UTF-8 bytes
	if (text.length * 3 <= maxBytes) {
		return { text, truncated: false };
	}
	const bytes = utf8Encoder.encode(text);
	if (bytes.length <= maxBytes) {
		return { text, truncated: false };
	}
	// Cut at last LF within maxBytes so we never split a multi-byte char or mid-line
	let cut = maxBytes;
	while (cut > 0 && bytes[cut - 1] !== 0x0a) {
		cut--;
	}
	if (cut === 0) {
		// Single giant line: walk back to a valid UTF-8 start byte
		cut = maxBytes;
		while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) {
			cut--;
		}
	}
	const clipped = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, cut));
	return { text: clipped, truncated: true };
}

function splitLinesWithMetadata(content: string): SplitResult {
	if (content.length === 0) {
		return { lines: [], lineEnding: 'none', hasTrailingNewline: false };
	}

	const lines: string[] = [];
	let sawLF = false;
	let sawCRLF = false;
	let sawCR = false;
	let trailing = false;
	let start = 0;

	for (let i = 0; i < content.length; i++) {
		const ch = content.charCodeAt(i);
		if (ch === 0x0d) {
			lines.push(content.slice(start, i));
			if (i + 1 < content.length && content.charCodeAt(i + 1) === 0x0a) {
				sawCRLF = true;
				i++;
			} else {
				sawCR = true;
			}
			start = i + 1;
			trailing = true;
		} else if (ch === 0x0a) {
			lines.push(content.slice(start, i));
			sawLF = true;
			start = i + 1;
			trailing = true;
		} else {
			trailing = false;
		}
	}

	if (start < content.length) {
		lines.push(content.slice(start));
		trailing = false;
	}

	const styleCount = (sawLF ? 1 : 0) + (sawCRLF ? 1 : 0) + (sawCR ? 1 : 0);
	let lineEnding: LineEndingStyle = 'none';
	if (styleCount > 1) lineEnding = 'mixed';
	else if (sawCRLF) lineEnding = 'crlf';
	else if (sawCR) lineEnding = 'cr';
	else if (sawLF) lineEnding = 'lf';

	return { lines, lineEnding, hasTrailingNewline: trailing };
}

function lineEndingDisplayName(style: LineEndingStyle): string {
	switch (style) {
		case 'none':
			return 'no line breaks';
		case 'lf':
			return 'Unix (LF)';
		case 'crlf':
			return 'Windows (CRLF)';
		case 'cr':
			return 'classic Mac (CR)';
		case 'mixed':
			return 'mixed';
	}
}

function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// ---------------------------------------------------------------------------
// Hirschberg linear-space exact LCS
// ---------------------------------------------------------------------------

type EditOp =
	| { kind: 'equal'; left: number; right: number }
	| { kind: 'delete'; left: number }
	| { kind: 'insert'; right: number };

function lcsRow(
	a: Int32Array,
	aLo: number,
	aHi: number,
	b: Int32Array,
	bLo: number,
	bHi: number
): Int32Array {
	const m = bHi - bLo;
	let prev = new Int32Array(m + 1);
	let curr = new Int32Array(m + 1);
	for (let i = aLo; i < aHi; i++) {
		const val = a[i];
		curr[0] = 0;
		for (let j = 1; j <= m; j++) {
			if (val === b[bLo + j - 1]) {
				curr[j] = prev[j - 1] + 1;
			} else {
				const up = prev[j];
				const left = curr[j - 1];
				curr[j] = up >= left ? up : left;
			}
		}
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}
	return prev;
}

function lcsRowReversed(
	a: Int32Array,
	aLo: number,
	aHi: number,
	b: Int32Array,
	bLo: number,
	bHi: number
): Int32Array {
	const m = bHi - bLo;
	let prev = new Int32Array(m + 1);
	let curr = new Int32Array(m + 1);
	for (let i = aHi - 1; i >= aLo; i--) {
		const val = a[i];
		curr[0] = 0;
		for (let j = 1; j <= m; j++) {
			if (val === b[bHi - j]) {
				curr[j] = prev[j - 1] + 1;
			} else {
				const up = prev[j];
				const left = curr[j - 1];
				curr[j] = up >= left ? up : left;
			}
		}
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}
	return prev;
}

function hirschberg(
	a: Int32Array,
	aLo: number,
	aHi: number,
	b: Int32Array,
	bLo: number,
	bHi: number,
	ops: EditOp[]
): void {
	const n = aHi - aLo;
	const m = bHi - bLo;
	if (n === 0) {
		for (let j = bLo; j < bHi; j++) ops.push({ kind: 'insert', right: j });
		return;
	}
	if (m === 0) {
		for (let i = aLo; i < aHi; i++) ops.push({ kind: 'delete', left: i });
		return;
	}
	if (n === 1) {
		const val = a[aLo];
		let match = -1;
		for (let j = bLo; j < bHi; j++) {
			if (b[j] === val) {
				match = j;
				break;
			}
		}
		if (match >= 0) {
			for (let j = bLo; j < match; j++) ops.push({ kind: 'insert', right: j });
			ops.push({ kind: 'equal', left: aLo, right: match });
			for (let j = match + 1; j < bHi; j++) ops.push({ kind: 'insert', right: j });
		} else {
			ops.push({ kind: 'delete', left: aLo });
			for (let j = bLo; j < bHi; j++) ops.push({ kind: 'insert', right: j });
		}
		return;
	}

	const aMid = aLo + (n >> 1);
	const head = lcsRow(a, aLo, aMid, b, bLo, bHi);
	const tail = lcsRowReversed(a, aMid, aHi, b, bLo, bHi);

	let best = -1;
	let bestSplit = 0;
	for (let j = 0; j <= m; j++) {
		const score = head[j] + tail[m - j];
		if (score > best) {
			best = score;
			bestSplit = j;
		}
	}

	hirschberg(a, aLo, aMid, b, bLo, bLo + bestSplit, ops);
	hirschberg(a, aMid, aHi, b, bLo + bestSplit, bHi, ops);
}

function computeEditScript(left: string[], right: string[]): EditOp[] {
	const intern = new Map<string, number>();
	let nextId = 0;
	const encode = (line: string): number => {
		const existing = intern.get(line);
		if (existing !== undefined) return existing;
		const id = nextId++;
		intern.set(line, id);
		return id;
	};

	const a = new Int32Array(left.length);
	for (let i = 0; i < left.length; i++) a[i] = encode(left[i]);
	const b = new Int32Array(right.length);
	for (let j = 0; j < right.length; j++) b[j] = encode(right[j]);

	const ops: EditOp[] = [];
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
		ops.push({ kind: 'equal', left: prefix, right: prefix });
		prefix++;
	}

	let suffix = 0;
	while (
		suffix < a.length - prefix &&
		suffix < b.length - prefix &&
		a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
	) {
		suffix++;
	}

	hirschberg(a, prefix, a.length - suffix, b, prefix, b.length - suffix, ops);

	for (let offset = suffix - 1; offset >= 0; offset--) {
		ops.push({
			kind: 'equal',
			left: a.length - 1 - offset,
			right: b.length - 1 - offset
		});
	}
	return ops;
}

/**
 * Compute a line-by-line LCS diff returning ordered context and hunk segments.
 */
export function computeLineDiff(
	originalText: string,
	copyText: string,
	options: DiffOptions = {}
): LineDiffResult {
	const maxBytes = options.maxBytes ?? MAX_DIFF_BYTES;
	const lineLimit = Math.max(1, options.lineLimit ?? DEFAULT_LINE_LIMIT);

	const origClipped = clipTextToBytes(originalText, maxBytes);
	const copyClipped = clipTextToBytes(copyText, maxBytes);

	const origSplit = splitLinesWithMetadata(origClipped.text);
	const copySplit = splitLinesWithMetadata(copyClipped.text);

	const lineTruncated =
		origSplit.lines.length > lineLimit || copySplit.lines.length > lineLimit;
	const truncated = origClipped.truncated || copyClipped.truncated || lineTruncated;

	const origLines = lineTruncated ? origSplit.lines.slice(0, lineLimit) : origSplit.lines;
	const copyLines = lineTruncated ? copySplit.lines.slice(0, lineLimit) : copySplit.lines;

	const isByteIdentical = !truncated && originalText === copyText;
	const lineEndingsDiffer = origSplit.lineEnding !== copySplit.lineEnding;
	const trailingNewlineDiffers =
		origSplit.hasTrailingNewline !== copySplit.hasTrailingNewline;

	const segments: DiffSegment[] = [];
	let insertedLineCount = 0;
	let removedLineCount = 0;
	let hunkId = 0;

	if (isByteIdentical) {
		if (origLines.length > 0) {
			segments.push({
				type: 'context',
				lines: origLines,
				originalStartLine: 1,
				copyStartLine: 1
			});
		}
	} else {
		const ops = computeEditScript(origLines, copyLines);

		let ctxLines: string[] = [];
		let ctxOrigStart = 1;
		let ctxCopyStart = 1;

		let hunkOrig: string[] = [];
		let hunkCopy: string[] = [];
		let hunkOrigStart = 1;
		let hunkCopyStart = 1;
		let origCursor = 1;
		let copyCursor = 1;

		const flushContext = () => {
			if (ctxLines.length > 0) {
				segments.push({
					type: 'context',
					lines: ctxLines,
					originalStartLine: ctxOrigStart,
					copyStartLine: ctxCopyStart
				});
				ctxLines = [];
			}
		};

		const flushHunk = () => {
			if (hunkOrig.length > 0 || hunkCopy.length > 0) {
				segments.push({
					type: 'hunk',
					id: hunkId++,
					originalLines: hunkOrig,
					copyLines: hunkCopy,
					originalStartLine: hunkOrigStart,
					copyStartLine: hunkCopyStart
				});
				removedLineCount += hunkOrig.length;
				insertedLineCount += hunkCopy.length;
				hunkOrig = [];
				hunkCopy = [];
			}
		};

		for (const op of ops) {
			if (op.kind === 'equal') {
				flushHunk();
				if (ctxLines.length === 0) {
					ctxOrigStart = op.left + 1;
					ctxCopyStart = op.right + 1;
				}
				ctxLines.push(origLines[op.left]);
				origCursor = op.left + 2;
				copyCursor = op.right + 2;
			} else if (op.kind === 'delete') {
				flushContext();
				if (hunkOrig.length === 0 && hunkCopy.length === 0) {
					hunkOrigStart = op.left + 1;
					hunkCopyStart = copyCursor;
				}
				hunkOrig.push(origLines[op.left]);
				origCursor = op.left + 2;
			} else {
				flushContext();
				if (hunkOrig.length === 0 && hunkCopy.length === 0) {
					hunkOrigStart = origCursor;
					hunkCopyStart = op.right + 1;
				}
				hunkCopy.push(copyLines[op.right]);
				copyCursor = op.right + 2;
			}
		}

		flushContext();
		flushHunk();
	}

	const linesAreIdentical = insertedLineCount === 0 && removedLineCount === 0;
	const differsOnlyByLineEndings = !truncated && linesAreIdentical && lineEndingsDiffer;
	const differsOnlyByTrailingNewline =
		!truncated && linesAreIdentical && !lineEndingsDiffer && trailingNewlineDiffers;

	return {
		segments,
		isByteIdentical,
		differsOnlyByLineEndings,
		differsOnlyByTrailingNewline,
		lineEndingsDiffer,
		trailingNewlineDiffers,
		originalLineEnding: origSplit.lineEnding,
		copyLineEnding: copySplit.lineEnding,
		originalHasTrailingNewline: origSplit.hasTrailingNewline,
		copyHasTrailingNewline: copySplit.hasTrailingNewline,
		truncated,
		insertedLineCount,
		removedLineCount,
		hunkCount: hunkId
	};
}

/**
 * Reconstruct the final merged Markdown document from a LineDiffResult and
 * per-hunk side choices (defaulting any omitted hunk ID to `'original'`).
 */
export function buildMergedDocument(
	lineDiff: LineDiffResult,
	choices: Record<number, 'original' | 'copy'>
): string {
	const outLines: string[] = [];
	let allCopy = lineDiff.hunkCount > 0;

	for (const seg of lineDiff.segments) {
		if (seg.type === 'context') {
			for (const line of seg.lines) outLines.push(line);
		} else {
			const side = choices[seg.id] ?? 'original';
			if (side !== 'copy') allCopy = false;
			const chosen = side === 'copy' ? seg.copyLines : seg.originalLines;
			for (const line of chosen) outLines.push(line);
		}
	}

	if (outLines.length === 0) return '';

	const preferredStyle =
		allCopy && lineDiff.originalLineEnding === 'none'
			? lineDiff.copyLineEnding
			: lineDiff.originalLineEnding;
	const eol =
		preferredStyle === 'crlf' ? '\r\n' : preferredStyle === 'cr' ? '\r' : '\n';
	const trailing = allCopy
		? lineDiff.copyHasTrailingNewline
		: lineDiff.originalHasTrailingNewline;

	return outLines.join(eol) + (trailing ? eol : '');
}

// ---------------------------------------------------------------------------
// Lightweight pure-TS YAML frontmatter parser (browser + Node safe)
// ---------------------------------------------------------------------------

type ParsedFrontmatterResult =
	| { ok: true; frontmatter: Record<string, unknown>; keys: string[]; body: string }
	| { ok: false };

function parseYamlScalar(raw: string): unknown {
	const s = raw.trim();
	if (s === '' || s === 'null' || s === '~') return null;
	if (s === 'true') return true;
	if (s === 'false') return false;
	if (
		(s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
		(s.startsWith("'") && s.endsWith("'") && s.length >= 2)
	) {
		if (s.startsWith('"')) {
			try {
				return JSON.parse(s);
			} catch {
				return s.slice(1, -1);
			}
		}
		return s.slice(1, -1).replace(/''/g, "'");
	}
	if (/^-?\d+(?:\.\d+)?$/.test(s)) {
		const n = Number(s);
		if (Number.isFinite(n)) return n;
	}
	if (s.startsWith('[') && s.endsWith(']')) {
		const inner = s.slice(1, -1).trim();
		if (!inner) return [];
		return splitInlineItems(inner).map((item) => parseYamlScalar(item));
	}
	if (s.startsWith('{') && s.endsWith('}')) {
		const inner = s.slice(1, -1).trim();
		if (!inner) return {};
		const obj: Record<string, unknown> = {};
		for (const part of splitInlineItems(inner)) {
			const colon = part.indexOf(':');
			if (colon > 0) {
				const k = part.slice(0, colon).trim().replace(/^['"]|['"]$/g, '');
				const v = part.slice(colon + 1);
				obj[k] = parseYamlScalar(v);
			}
		}
		return obj;
	}
	return s;
}

function splitInlineItems(inner: string): string[] {
	const items: string[] = [];
	let current = '';
	let quote: string | null = null;
	let depth = 0;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (quote) {
			current += ch;
			if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
				current += inner[++i];
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
		} else if (ch === '[' || ch === '{') {
			depth++;
			current += ch;
		} else if (ch === ']' || ch === '}') {
			depth = Math.max(0, depth - 1);
			current += ch;
		} else if (ch === ',' && depth === 0) {
			items.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}
	if (current.trim().length > 0) items.push(current.trim());
	return items;
}

function parseFrontmatterLight(rawContent: string): ParsedFrontmatterResult {
	const normalized = normalizeToLF(rawContent);
	if (!normalized.startsWith('---\n') && normalized !== '---') {
		return { ok: true, frontmatter: {}, keys: [], body: normalized };
	}
	const lines = normalized.split('\n');
	let closeIdx = -1;
	for (let i = 1; i < lines.length; i++) {
		if (lines[i] === '---' || lines[i] === '...') {
			closeIdx = i;
			break;
		}
	}
	if (closeIdx < 0) return { ok: false };

	const yamlLines = lines.slice(1, closeIdx);
	const body = lines.slice(closeIdx + 1).join('\n');

	const frontmatter: Record<string, unknown> = {};
	const keys: string[] = [];

	let i = 0;
	while (i < yamlLines.length) {
		const line = yamlLines[i];
		if (!line.trim() || line.trimStart().startsWith('#')) {
			i++;
			continue;
		}
		const topMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!topMatch) {
			return { ok: false };
		}
		const key = topMatch[1];
		const rest = topMatch[2].trim();
		if (!(key in frontmatter)) keys.push(key);

		if (rest.length > 0 && rest !== '|' && rest !== '>') {
			frontmatter[key] = parseYamlScalar(rest);
			i++;
			continue;
		}

		// Block scalar (`|` or `>`)
		if (rest === '|' || rest === '>') {
			i++;
			const blockLines: string[] = [];
			while (i < yamlLines.length && (yamlLines[i].startsWith(' ') || yamlLines[i].startsWith('\t') || yamlLines[i] === '')) {
				blockLines.push(yamlLines[i].replace(/^ {1,2}/, ''));
				i++;
			}
			frontmatter[key] = blockLines.join(rest === '|' ? '\n' : ' ').trim();
			continue;
		}

		// Collect indented children (sequence or map)
		i++;
		const children: string[] = [];
		while (i < yamlLines.length) {
			const child = yamlLines[i];
			if (child.trim() === '') {
				children.push(child);
				i++;
				continue;
			}
			if (child.startsWith(' ') || child.startsWith('\t') || child.startsWith('- ')) {
				children.push(child);
				i++;
			} else {
				break;
			}
		}

		const nonEmpty = children.filter((c) => c.trim().length > 0 && !c.trimStart().startsWith('#'));
		if (nonEmpty.length === 0) {
			frontmatter[key] = null;
			continue;
		}

		if (nonEmpty[0].trimStart().startsWith('- ') || nonEmpty[0].trimStart() === '-') {
			const arr: unknown[] = [];
			let j = 0;
			while (j < nonEmpty.length) {
				const trimmed = nonEmpty[j].trimStart();
				if (trimmed.startsWith('- ')) {
					const itemText = trimmed.slice(2).trim();
					// Check for sequence of maps (`- key: val` followed by indented `key2: val2`)
					const kvMatch = itemText.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
					const itemIndent = nonEmpty[j].length - trimmed.length;
					if (kvMatch) {
						const obj: Record<string, unknown> = {
							[kvMatch[1]]: parseYamlScalar(kvMatch[2])
						};
						j++;
						while (j < nonEmpty.length) {
							const nextTrim = nonEmpty[j].trimStart();
							const nextIndent = nonEmpty[j].length - nextTrim.length;
							if (nextIndent <= itemIndent || nextTrim.startsWith('- ')) break;
							const subKv = nextTrim.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
							if (subKv) obj[subKv[1]] = parseYamlScalar(subKv[2]);
							j++;
						}
						arr.push(obj);
					} else {
						arr.push(parseYamlScalar(itemText));
						j++;
					}
				} else {
					j++;
				}
			}
			frontmatter[key] = arr;
		} else {
			const obj: Record<string, unknown> = {};
			for (const c of nonEmpty) {
				const trimmed = c.trimStart();
				const kv = trimmed.match(/^(['"]?[^:]+['"]?):\s*(.*)$/);
				if (kv) {
					const subKey = kv[1].trim().replace(/^['"]|['"]$/g, '');
					obj[subKey] = parseYamlScalar(kv[2]);
				}
			}
			frontmatter[key] = obj;
		}
	}

	return { ok: true, frontmatter, keys, body };
}

// ---------------------------------------------------------------------------
// Semantic Markdown diff summary
// ---------------------------------------------------------------------------

type FieldLabel = { title: string; singular: string; plural: string };

const KNOWN_LABELS: Record<string, FieldLabel> = {
	id: { title: 'ID', singular: 'ID', plural: 'IDs' },
	schema_version: { title: 'Schema version', singular: 'Schema version', plural: 'Schema versions' },
	name: { title: 'Name', singular: 'Name', plural: 'Names' },
	aliases: { title: 'Aliases', singular: 'Alias', plural: 'Aliases' },
	address: { title: 'Address', singular: 'Address', plural: 'Addresses' },
	suburb: { title: 'Suburb', singular: 'Suburb', plural: 'Suburbs' },
	lat: { title: 'Latitude', singular: 'Latitude', plural: 'Latitudes' },
	lng: { title: 'Longitude', singular: 'Longitude', plural: 'Longitudes' },
	phone: { title: 'Phone', singular: 'Phone', plural: 'Phones' },
	website: { title: 'Website', singular: 'Website', plural: 'Websites' },
	socials: { title: 'Socials', singular: 'Social link', plural: 'Social links' },
	cuisine: { title: 'Cuisine', singular: 'Cuisine', plural: 'Cuisines' },
	price_level: { title: 'Price level', singular: 'Price level', plural: 'Price levels' },
	hours: { title: 'Hours', singular: 'Day', plural: 'Days' },
	place_ids: { title: 'Place IDs', singular: 'Place ID', plural: 'Place IDs' },
	lists: { title: 'Lists', singular: 'List', plural: 'Lists' },
	tags: { title: 'Tags', singular: 'Tag', plural: 'Tags' },
	last_synced: { title: 'Last synced', singular: 'Last synced', plural: 'Last synced' },
	rating: { title: 'Rating', singular: 'Rating', plural: 'Ratings' },
	attributes: { title: 'Attributes', singular: 'Attribute', plural: 'Attributes' },
	featured_image: { title: 'Featured image', singular: 'Featured image', plural: 'Featured images' },
	list_memberships: { title: 'List notes', singular: 'List note', plural: 'List notes' },
	articles: { title: 'Articles', singular: 'Article', plural: 'Articles' }
};

function labelForKey(key: string): FieldLabel {
	if (KNOWN_LABELS[key]) return KNOWN_LABELS[key];
	const words = key.split('_').filter(Boolean).join(' ');
	const title = words ? words[0].toUpperCase() + words.slice(1) : key;
	return { title, singular: title, plural: title };
}

function clip(text: string, limit = 80): string {
	return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function displayValue(value: unknown): string {
	if (value === null || value === undefined) return 'empty';
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'number') return String(value);
	if (typeof value === 'string') return value.length === 0 ? 'empty' : value;
	if (Array.isArray(value)) {
		return value.length === 0 ? 'nothing' : value.map(displayValue).join(', ');
	}
	if (isPlainObject(value)) {
		const entries = Object.entries(value);
		if (entries.length === 0) return 'nothing';
		return entries.map(([k, v]) => `${k}: ${displayValue(v)}`).join(', ');
	}
	return String(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null || typeof a !== typeof b) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i])) return false;
		}
		return true;
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		if (keysA.length !== keysB.length) return false;
		for (const k of keysA) {
			if (!(k in b) || !deepEqual(a[k], b[k])) return false;
		}
		return true;
	}
	return false;
}

function frontmatterFindings(
	left: Record<string, unknown>,
	leftKeys: string[],
	right: Record<string, unknown>,
	rightKeys: string[]
): DiffFinding[] {
	const findings: DiffFinding[] = [];
	const seen = new Set<string>();
	const unionKeys: string[] = [];
	for (const k of [...leftKeys, ...rightKeys]) {
		if (!seen.has(k)) {
			seen.add(k);
			unionKeys.push(k);
		}
	}

	for (const key of unionKeys) {
		const hasLeft = key in left && left[key] !== undefined;
		const hasRight = key in right && right[key] !== undefined;
		const lv = left[key];
		const rv = right[key];
		if (hasLeft && hasRight && deepEqual(lv, rv)) continue;

		const lbl = labelForKey(key);
		if (!hasLeft && hasRight) {
			findings.push({
				kind: 'fieldAdded',
				label: lbl.title,
				detail: `only in the copy: ${clip(displayValue(rv))}`,
				side: 'copy'
			});
		} else if (hasLeft && !hasRight) {
			findings.push({
				kind: 'fieldRemoved',
				label: lbl.title,
				detail: `only in the original: ${clip(displayValue(lv))}`,
				side: 'original'
			});
		} else if (Array.isArray(lv) && Array.isArray(rv)) {
			const oldTexts = lv.map(displayValue);
			const newTexts = rv.map(displayValue);
			const remaining = [...oldTexts];
			const added: string[] = [];
			for (const t of newTexts) {
				const idx = remaining.indexOf(t);
				if (idx >= 0) remaining.splice(idx, 1);
				else added.push(t);
			}
			const stillNeeded = [...newTexts];
			const removed: string[] = [];
			for (const t of oldTexts) {
				const idx = stillNeeded.indexOf(t);
				if (idx >= 0) stillNeeded.splice(idx, 1);
				else removed.push(t);
			}

			if (added.length === 0 && removed.length === 0) {
				findings.push({
					kind: 'listChanged',
					label: lbl.title,
					detail: 'reordered'
				});
			} else {
				const parts = [
					...added.map((x) => `+${clip(x, 40)}`),
					...removed.map((x) => `−${clip(x, 40)}`)
				];
				findings.push({
					kind: 'listChanged',
					label: lbl.title,
					detail: clip(parts.join(' '), 120),
					side: removed.length === 0 ? 'copy' : added.length === 0 ? 'original' : null
				});
			}
		} else if (isPlainObject(lv) && isPlainObject(rv)) {
			const subKeys = Array.from(new Set([...Object.keys(lv), ...Object.keys(rv)]));
			const parts: string[] = [];
			for (const sk of subKeys) {
				const hasL = sk in lv && lv[sk] !== undefined;
				const hasR = sk in rv && rv[sk] !== undefined;
				if (hasL && hasR && deepEqual(lv[sk], rv[sk])) continue;
				if (!hasL && hasR) {
					parts.push(`+${sk}: ${clip(displayValue(rv[sk]), 30)}`);
				} else if (hasL && !hasR) {
					parts.push(`−${sk}: ${clip(displayValue(lv[sk]), 30)}`);
				} else {
					parts.push(
						`${sk}: ${clip(displayValue(lv[sk]), 24)} → ${clip(displayValue(rv[sk]), 24)}`
					);
				}
			}
			const shown = parts.slice(0, 3);
			let detail = shown.join(', ');
			if (parts.length > shown.length) detail += `, +${parts.length - shown.length} more`;
			findings.push({
				kind: 'mapChanged',
				label: lbl.title,
				detail: detail || 'changed'
			});
		} else {
			findings.push({
				kind: 'fieldChanged',
				label: lbl.title,
				detail: `${clip(displayValue(lv))} → ${clip(displayValue(rv))}`
			});
		}
	}

	return findings;
}

// Body + Visit splitting (pure client-safe mirror of visit.ts)
type SimpleBodySplit = { before: string; visitsSection: string; after: string };
type SimpleVisit = { headline: string; rawMarkdown: string };

function splitBodyAtVisitsLight(body: string): SimpleBodySplit {
	const headerMatch = body.match(/^## Visits\s*$/m);
	if (!headerMatch || headerMatch.index === undefined) {
		return { before: body, visitsSection: '', after: '' };
	}
	const start = headerMatch.index;
	const tail = body.slice(start + headerMatch[0].length);
	const nextHeading = tail.search(/^## \S/m);
	if (nextHeading < 0) {
		return { before: body.slice(0, start), visitsSection: body.slice(start), after: '' };
	}
	return {
		before: body.slice(0, start),
		visitsSection: body.slice(start, start + headerMatch[0].length + nextHeading),
		after: body.slice(start + headerMatch[0].length + nextHeading)
	};
}

function parseVisitsLight(visitsSection: string): SimpleVisit[] {
	if (!visitsSection.trim()) return [];
	const body = visitsSection.replace(/^## Visits\s*\n?/, '');
	const headers = [...body.matchAll(/^### (.+)$/gm)];
	const out: SimpleVisit[] = [];
	for (let i = 0; i < headers.length; i++) {
		const start = headers[i].index!;
		const end = i + 1 < headers.length ? headers[i + 1].index! : body.length;
		out.push({
			headline: headers[i][1].trim(),
			rawMarkdown: body.slice(start, end).trimEnd()
		});
	}
	return out;
}

function visitsPreamble(visitsSection: string): string {
	if (!visitsSection) return '';
	const kept: string[] = [];
	for (const line of visitsSection.split('\n')) {
		if (line.startsWith('### ')) break;
		kept.push(line);
	}
	return kept.join('\n');
}

function visitFindings(leftBody: string, rightBody: string): DiffFinding[] {
	const leftVisits = parseVisitsLight(splitBodyAtVisitsLight(leftBody).visitsSection);
	const rightVisits = parseVisitsLight(splitBodyAtVisitsLight(rightBody).visitsSection);
	if (leftVisits.length === 0 && rightVisits.length === 0) return [];

	const keyVisits = (visits: SimpleVisit[]) => {
		const counts = new Map<string, number>();
		return visits.map((visit) => {
			const seen = counts.get(visit.headline) ?? 0;
			counts.set(visit.headline, seen + 1);
			const key = seen === 0 ? visit.headline : `${visit.headline} #${seen + 1}`;
			return { key, visit };
		});
	};

	const leftKeyed = keyVisits(leftVisits);
	const rightKeyed = keyVisits(rightVisits);
	const leftByKey = new Map(leftKeyed.map((e) => [e.key, e.visit]));
	const rightByKey = new Map(rightKeyed.map((e) => [e.key, e.visit]));

	const findings: DiffFinding[] = [];

	const onlyInCopy = rightKeyed.filter((e) => !leftByKey.has(e.key));
	if (onlyInCopy.length > 0) {
		findings.push({
			kind: 'visitsOneSided',
			label: 'Visits',
			detail:
				onlyInCopy.length === 1
					? `1 only in the copy (${onlyInCopy[0].visit.headline})`
					: `${onlyInCopy.length} only in the copy`,
			side: 'copy'
		});
	}

	const onlyInOriginal = leftKeyed.filter((e) => !rightByKey.has(e.key));
	if (onlyInOriginal.length > 0) {
		findings.push({
			kind: 'visitsOneSided',
			label: 'Visits',
			detail:
				onlyInOriginal.length === 1
					? `1 only in the original (${onlyInOriginal[0].visit.headline})`
					: `${onlyInOriginal.length} only in the original`,
			side: 'original'
		});
	}

	for (const entry of leftKeyed) {
		const counterpart = rightByKey.get(entry.key);
		if (!counterpart) continue;
		if (entry.visit.rawMarkdown === counterpart.rawMarkdown) continue;
		const inner = computeLineDiff(entry.visit.rawMarkdown, counterpart.rawMarkdown);
		const changed = inner.insertedLineCount + inner.removedLineCount;
		findings.push({
			kind: 'visitChanged',
			label: `Visit ${entry.visit.headline}`,
			detail:
				changed === 0
					? 'whitespace only'
					: `${changed} line${changed === 1 ? '' : 's'} differ`
		});
	}

	return findings;
}

function bodyNotesFindings(leftBody: string, rightBody: string): DiffFinding[] {
	const left = splitBodyAtVisitsLight(leftBody);
	const right = splitBodyAtVisitsLight(rightBody);
	const leftNotes = left.before + visitsPreamble(left.visitsSection) + left.after;
	const rightNotes = right.before + visitsPreamble(right.visitsSection) + right.after;
	if (leftNotes === rightNotes) return [];

	const inner = computeLineDiff(leftNotes, rightNotes);
	const changed = inner.insertedLineCount + inner.removedLineCount;
	return [
		{
			kind: 'bodyChanged',
			label: 'Notes',
			detail:
				changed === 0
					? 'differ in whitespace'
					: `${changed} line${changed === 1 ? '' : 's'} differ`
		}
	];
}

function framingFindings(lineDiff: LineDiffResult): DiffFinding[] {
	const findings: DiffFinding[] = [];
	if (lineDiff.lineEndingsDiffer) {
		findings.push({
			kind: 'framing',
			label: 'Line endings',
			detail: `${lineEndingDisplayName(lineDiff.originalLineEnding)} → ${lineEndingDisplayName(lineDiff.copyLineEnding)}`
		});
	}
	if (lineDiff.trailingNewlineDiffers) {
		findings.push({
			kind: 'framing',
			label: 'Final newline',
			detail: lineDiff.copyHasTrailingNewline
				? 'added in the copy'
				: 'missing from the copy'
		});
	}
	return findings;
}

function buildHeadline(findings: DiffFinding[], lineDiff: LineDiffResult): string {
	if (lineDiff.differsOnlyByLineEndings) {
		return `Same content — only the line endings differ (${lineEndingDisplayName(lineDiff.originalLineEnding)} vs ${lineEndingDisplayName(lineDiff.copyLineEnding)}).`;
	}
	if (lineDiff.differsOnlyByTrailingNewline) {
		return 'Same content — only the final newline differs.';
	}
	const content = findings.filter((f) => f.kind !== 'framing');
	if (content.length === 0) {
		return 'The files differ, but only in invisible characters.';
	}
	return content.length === 1
		? '1 difference between the original and this copy.'
		: `${content.length} differences between the original and this copy.`;
}

/**
 * Produce a plain-English semantic summary + line-by-line LCS diff for two
 * restaurant Markdown files.
 */
export function summarizeMarkdownDiff(
	originalText: string,
	copyText: string,
	options: DiffOptions = {}
): MarkdownDiffSummary {
	const lineDiff = computeLineDiff(originalText, copyText, options);

	if (lineDiff.isByteIdentical) {
		return {
			headline: 'These two files are identical, byte for byte.',
			findings: [],
			lineDiff,
			isByteIdentical: true,
			truncated: false
		};
	}

	const findings: DiffFinding[] = [];
	const leftDoc = parseFrontmatterLight(originalText);
	const rightDoc = parseFrontmatterLight(copyText);

	if (!leftDoc.ok || !rightDoc.ok) {
		const broken: 'original' | 'copy' = !leftDoc.ok ? 'original' : 'copy';
		findings.push({
			kind: 'unreadable',
			label: 'Frontmatter',
			detail:
				broken === 'original'
					? 'unreadable in the original'
					: 'unreadable in the copy',
			side: broken
		});
	} else {
		findings.push(
			...frontmatterFindings(
				leftDoc.frontmatter,
				leftDoc.keys,
				rightDoc.frontmatter,
				rightDoc.keys
			)
		);
		findings.push(...visitFindings(leftDoc.body, rightDoc.body));
		findings.push(...bodyNotesFindings(leftDoc.body, rightDoc.body));
	}

	findings.push(...framingFindings(lineDiff));

	return {
		headline: buildHeadline(findings, lineDiff),
		findings,
		lineDiff,
		isByteIdentical: false,
		truncated: lineDiff.truncated
	};
}
