import { open, readFile, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
	MAX_DIFF_BYTES,
	buildMergedDocument,
	computeLineDiff,
	summarizeMarkdownDiff,
	type MarkdownDiffSummary
} from '$lib/vaultDiff';
import { restaurantsDir } from '../config';
import {
	getDuplicateFileByPath,
	getDuplicateFiles,
	recordDuplicateFile,
	removeDuplicateFileByPath
} from '../db/duplicateQueries';
import { getRestaurantByUuid, listKnownPaths, upsertRestaurant } from '../db/queries';
import { recordVaultDeletion } from '../sync/tombstones';
import { appendConflictLog } from './conflictLog';
import { hashContent, parse } from './frontmatter';
import { writeMocForList } from './moc';
import { readRestaurant } from './reader';
import {
	describeConflictSource,
	matchConflictPattern,
	stemOfPath,
	type SyncConflictKind
} from './syncConflictPattern';
import type { Frontmatter } from './types';
import { atomicWriteText } from './writer';

export class DuplicateError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = 'DuplicateError';
		this.status = status;
	}
}

export type DuplicateRecord = {
	uuid: string;
	fileName: string;
	relPath: string;
	size: number;
	mtime: number;
	sha256: string;
	detectedAt: number;
	restaurantName: string | null;
	canonicalRelPath: string | null;
	canonicalFileName: string | null;
	canonicalMtime: number | null;
	sourceHint: string | null;
	conflictKind: SyncConflictKind | null;
};

export type DuplicateFileMeta = {
	fileName: string;
	relPath: string;
	size: number;
	mtime: number;
	sourceHint: string | null;
};

export type DuplicateComparison = {
	uuid: string;
	restaurantName: string;
	original: DuplicateFileMeta;
	duplicate: DuplicateFileMeta;
	summary: MarkdownDiffSummary;
	canMerge: boolean;
	truncated: boolean;
	originalSha: string | null;
	duplicateSha: string | null;
};

export type DuplicateResolutionAction =
	| 'keep_original'
	| 'keep_copy'
	| 'promote_only'
	| 'merge';

export type ResolveDuplicateInput = {
	duplicateRelPath: string;
	action: DuplicateResolutionAction;
	hunkChoices?: Record<number, 'original' | 'copy'>;
	expectedOriginalSha?: string | null;
	expectedDuplicateSha?: string | null;
};

export type ResolveDuplicateResult = {
	ok: true;
	action: DuplicateResolutionAction;
	canonicalRelPath: string;
	duplicateRelPath: string;
};

// ---------------------------------------------------------------------------
// Strict path containment strictly inside `restaurantsDir()`
// ---------------------------------------------------------------------------

/**
 * Validate a relative path strictly inside `restaurantsDir()`.
 * Rejects empty paths, NUL bytes, backslashes, absolute paths, drive letters,
 * `.`/`..` segments, dotfiles, `_Lists`/`_attachments`, and non-`.md` files.
 */
export function validateRestaurantRelPath(input: string): string {
	if (typeof input !== 'string') {
		throw new DuplicateError(400, 'Path must be a string');
	}
	const raw = input.trim();
	if (!raw) throw new DuplicateError(400, 'Path is required');
	if (raw.includes('\0')) throw new DuplicateError(400, 'Invalid path');
	if (raw.includes('\\')) throw new DuplicateError(400, 'Invalid path separator');
	if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
		throw new DuplicateError(400, 'Absolute paths are not allowed');
	}

	const segments = raw.split('/');
	for (const seg of segments) {
		if (!seg || seg === '.' || seg === '..') {
			throw new DuplicateError(400, 'Path traversal is not allowed');
		}
		if (seg.startsWith('.')) {
			throw new DuplicateError(400, 'Hidden files are not allowed');
		}
	}

	if (segments[0] === '_Lists' || segments[0] === '_attachments') {
		throw new DuplicateError(400, 'System vault directories are not allowed');
	}

	const fileName = segments[segments.length - 1];
	if (!fileName.endsWith('.md') || fileName === '.md') {
		throw new DuplicateError(400, 'Path must point to a Markdown (.md) file');
	}

	return segments.join('/');
}

async function isInsideRealDirectory(absPath: string, rootDir: string): Promise<boolean> {
	let realRoot: string;
	try {
		realRoot = await realpath(rootDir);
	} catch {
		realRoot = rootDir;
	}

	const tail: string[] = [];
	let cursor = absPath;
	for (;;) {
		try {
			const real = await realpath(cursor);
			const full = tail.length > 0 ? path.join(real, ...tail) : real;
			return full.startsWith(realRoot + path.sep);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== 'ENOENT' && code !== 'ENOTDIR') return false;
			const parent = path.dirname(cursor);
			if (parent === cursor) return false;
			tail.unshift(path.basename(cursor));
			cursor = parent;
		}
	}
}

/**
 * Resolves a relative path strictly inside `restaurantsDir()`, verifying both
 * lexical containment and realpath (symlink-resolved) containment.
 */
export async function resolveRestaurantRelPath(
	relPath: string
): Promise<{ relPath: string; absPath: string }> {
	const cleanRel = validateRestaurantRelPath(relPath);
	const root = path.resolve(restaurantsDir());
	const absPath = path.resolve(root, cleanRel);
	if (!absPath.startsWith(root + path.sep)) {
		throw new DuplicateError(400, 'Path escapes restaurants directory');
	}
	if (!(await isInsideRealDirectory(absPath, root))) {
		throw new DuplicateError(400, 'Path escapes restaurants directory');
	}
	return { relPath: cleanRel, absPath };
}

/**
 * Converts an absolute path inside `restaurantsDir()` to a POSIX-separated
 * relative path.
 */
export function toRestaurantRelPath(absPath: string): string {
	const root = path.resolve(restaurantsDir());
	const resolved = path.resolve(absPath);
	const rel = path.relative(root, resolved).split(path.sep).join('/');
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
		return path.basename(absPath);
	}
	return rel;
}

// ---------------------------------------------------------------------------
// Bounded file reading
// ---------------------------------------------------------------------------

type BoundedRead = {
	text: string;
	size: number;
	mtime: number;
	truncated: boolean;
	sha256: string | null;
};

async function readBoundedUtf8(absPath: string, maxBytes = MAX_DIFF_BYTES): Promise<BoundedRead> {
	let st;
	try {
		st = await stat(absPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') {
			throw new DuplicateError(404, `File not found: ${path.basename(absPath)}`);
		}
		throw new DuplicateError(500, `Could not read ${path.basename(absPath)}`);
	}

	if (st.size > maxBytes) {
		const fh = await open(absPath, 'r');
		try {
			const buf = Buffer.alloc(maxBytes);
			const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
			const slice = buf.subarray(0, bytesRead);
			const lastLf = slice.lastIndexOf(0x0a);
			const clipped = lastLf >= 0 ? slice.subarray(0, lastLf + 1) : slice;
			return {
				text: clipped.toString('utf8'),
				size: st.size,
				mtime: st.mtimeMs,
				truncated: true,
				sha256: null
			};
		} finally {
			await fh.close();
		}
	}

	const buf = await readFile(absPath);
	const text = buf.toString('utf8');
	return {
		text,
		size: st.size,
		mtime: st.mtimeMs,
		truncated: false,
		sha256: hashContent(text)
	};
}

// ---------------------------------------------------------------------------
// Public operations
// ---------------------------------------------------------------------------

function knownRestaurantStems(): Set<string> {
	const stems = new Set<string>();
	for (const filePath of listKnownPaths().keys()) {
		stems.add(stemOfPath(filePath));
	}
	return stems;
}

export function listDuplicateRecords(): DuplicateRecord[] {
	const rows = getDuplicateFiles();
	const stems = knownRestaurantStems();

	return rows.map((row) => {
		const relPath = toRestaurantRelPath(row.filePath);
		const canonicalRelPath = row.canonicalPath ? toRestaurantRelPath(row.canonicalPath) : null;
		const isKnownStem = (s: string) =>
			stems.has(s) || (row.canonicalPath ? stemOfPath(row.canonicalPath) === s : false);
		const match = matchConflictPattern(row.filePath, isKnownStem);

		return {
			uuid: row.uuid,
			fileName: path.basename(row.filePath),
			relPath,
			size: row.size,
			mtime: row.mtime,
			sha256: row.sha256,
			detectedAt: row.detectedAt,
			restaurantName: row.restaurantName,
			canonicalRelPath,
			canonicalFileName: row.canonicalPath ? path.basename(row.canonicalPath) : null,
			canonicalMtime: row.canonicalMtime,
			sourceHint: describeConflictSource(row.filePath, isKnownStem),
			conflictKind: match?.kind ?? null
		};
	});
}

export async function compareDuplicate(duplicateRelPath: string): Promise<DuplicateComparison> {
	const { relPath, absPath: duplicateAbsPath } =
		await resolveRestaurantRelPath(duplicateRelPath);

	const dup = getDuplicateFileByPath(duplicateAbsPath);
	if (!dup) {
		throw new DuplicateError(404, `No duplicate record found for ${relPath}`);
	}

	const canonical = getRestaurantByUuid(dup.uuid);
	if (!canonical) {
		throw new DuplicateError(404, 'The canonical restaurant for this duplicate no longer exists');
	}

	const canonicalRelPath = toRestaurantRelPath(canonical.file_path);
	const [originalRead, duplicateRead] = await Promise.all([
		readBoundedUtf8(canonical.file_path, MAX_DIFF_BYTES),
		readBoundedUtf8(duplicateAbsPath, MAX_DIFF_BYTES)
	]);

	const summary = summarizeMarkdownDiff(originalRead.text, duplicateRead.text);
	const truncated = originalRead.truncated || duplicateRead.truncated || summary.truncated;
	if (truncated) {
		summary.truncated = true;
		summary.lineDiff.truncated = true;
		summary.isByteIdentical = false;
		summary.lineDiff.isByteIdentical = false;
	}

	const originalStem = stemOfPath(canonical.file_path);
	const isKnownStem = (s: string) => s === originalStem;

	const canMerge =
		!summary.isByteIdentical && !truncated && summary.lineDiff.hunkCount > 0;

	return {
		uuid: dup.uuid,
		restaurantName: canonical.name || stemOfPath(canonical.file_path),
		original: {
			fileName: path.basename(canonical.file_path),
			relPath: canonicalRelPath,
			size: originalRead.size,
			mtime: originalRead.mtime,
			sourceHint: null
		},
		duplicate: {
			fileName: path.basename(duplicateAbsPath),
			relPath,
			size: duplicateRead.size,
			mtime: duplicateRead.mtime,
			sourceHint: describeConflictSource(duplicateAbsPath, isKnownStem)
		},
		summary,
		canMerge,
		truncated,
		originalSha: originalRead.sha256,
		duplicateSha: duplicateRead.sha256
	};
}

function extractLists(fm: Frontmatter): string[] {
	if (!Array.isArray(fm.lists)) return [];
	return fm.lists.map((item) => String(item).trim()).filter(Boolean);
}

async function regenerateMocsUnion(listGroups: string[][]): Promise<void> {
	const union = new Set<string>();
	for (const group of listGroups) {
		for (const name of group) {
			if (name) union.add(name);
		}
	}
	for (const listName of union) {
		await writeMocForList(listName);
	}
}

export async function resolveDuplicate(
	input: ResolveDuplicateInput
): Promise<ResolveDuplicateResult> {
	const { relPath: duplicateRelPath, absPath: duplicateAbsPath } =
		await resolveRestaurantRelPath(input.duplicateRelPath);

	const dup = getDuplicateFileByPath(duplicateAbsPath);
	if (!dup) {
		throw new DuplicateError(404, `No duplicate record found for ${duplicateRelPath}`);
	}

	const canonical = getRestaurantByUuid(dup.uuid);
	if (!canonical) {
		throw new DuplicateError(404, 'The canonical restaurant for this duplicate no longer exists');
	}

	const canonicalAbsPath = canonical.file_path;
	const canonicalRelPath = toRestaurantRelPath(canonicalAbsPath);

	// Always verify the canonical file still exists on disk before resolving
	// (prevents `keep_original` from deleting the only surviving copy if a
	// watcher unlink was dropped) and check optional staleness shas.
	let currentOriginalSha: string;
	try {
		const origText = await readFile(canonicalAbsPath, 'utf8');
		currentOriginalSha = hashContent(origText);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
			throw new DuplicateError(
				409,
				'The original file is no longer on disk — run reconcile before resolving'
			);
		}
		throw new DuplicateError(500, 'Could not read original file');
	}

	if (input.expectedOriginalSha && input.expectedOriginalSha !== currentOriginalSha) {
		throw new DuplicateError(
			409,
			'The original file changed since you opened this comparison — reload and try again'
		);
	}

	if (input.expectedDuplicateSha) {
		let currentDuplicateSha: string;
		try {
			const dupText = await readFile(duplicateAbsPath, 'utf8');
			currentDuplicateSha = hashContent(dupText);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
				throw new DuplicateError(404, 'The duplicate file is no longer on disk');
			}
			throw new DuplicateError(500, 'Could not read duplicate file');
		}
		if (input.expectedDuplicateSha !== currentDuplicateSha) {
			throw new DuplicateError(
				409,
				'The duplicate file changed since you opened this comparison — reload and try again'
			);
		}
	}

	if (input.action === 'keep_original') {
		try {
			await unlink(duplicateAbsPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw new DuplicateError(500, 'Could not delete duplicate file');
			}
		}
		recordVaultDeletion(duplicateAbsPath, dup.sha256 || null);
		removeDuplicateFileByPath(duplicateAbsPath);
		appendConflictLog({
			kind: 'kept_original',
			relPath: canonicalRelPath,
			copyRelPath: duplicateRelPath,
			detail: `Kept ${path.basename(canonicalAbsPath)} and deleted ${path.basename(duplicateAbsPath)}.`
		});
		return {
			ok: true,
			action: 'keep_original',
			canonicalRelPath,
			duplicateRelPath
		};
	}

	if (input.action === 'keep_copy' || input.action === 'promote_only') {
		let dupFile;
		try {
			dupFile = await readRestaurant(duplicateAbsPath);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			throw new DuplicateError(
				code === 'ENOENT' ? 404 : 422,
				`Could not read duplicate file ${path.basename(duplicateAbsPath)}`
			);
		}

		if (String(dupFile.frontmatter.id ?? '') !== dup.uuid) {
			throw new DuplicateError(
				409,
				`${path.basename(duplicateAbsPath)} no longer carries this restaurant's id`
			);
		}

		const oldLists = canonical.lists;
		const newLists = extractLists(dupFile.frontmatter);

		if (input.action === 'keep_copy') {
			upsertRestaurant(dupFile, { forcePromote: true });
			try {
				await unlink(canonicalAbsPath);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
					throw new DuplicateError(500, 'Could not delete old canonical file');
				}
			}
			recordVaultDeletion(canonicalAbsPath, canonical.sha256 || null);
			removeDuplicateFileByPath(duplicateAbsPath);
			removeDuplicateFileByPath(canonicalAbsPath);
			await regenerateMocsUnion([oldLists, newLists]);
			appendConflictLog({
				kind: 'kept_copy',
				relPath: duplicateRelPath,
				copyRelPath: canonicalRelPath,
				detail: `Kept ${path.basename(duplicateAbsPath)} and deleted ${path.basename(canonicalAbsPath)}.`
			});
			return {
				ok: true,
				action: 'keep_copy',
				canonicalRelPath: duplicateRelPath,
				duplicateRelPath: canonicalRelPath
			};
		}

		// promote_only: swap index ownership without deleting either file,
		// pinning the user's choice so future reconciles/watcher events respect it.
		let oldSize = 0;
		try {
			oldSize = (await stat(canonicalAbsPath)).size;
		} catch {
			oldSize = 0;
		}
		upsertRestaurant(dupFile, { forcePromote: true, pinPromoted: true });
		recordDuplicateFile({
			filePath: canonicalAbsPath,
			uuid: dup.uuid,
			mtime: canonical.mtime,
			sha256: canonical.sha256,
			size: oldSize
		});
		await regenerateMocsUnion([oldLists, newLists]);
		appendConflictLog({
			kind: 'promoted',
			relPath: duplicateRelPath,
			copyRelPath: canonicalRelPath,
			detail: `Promoted ${path.basename(duplicateAbsPath)}; ${path.basename(canonicalAbsPath)} kept as duplicate.`
		});
		return {
			ok: true,
			action: 'promote_only',
			canonicalRelPath: duplicateRelPath,
			duplicateRelPath: canonicalRelPath
		};
	}

	if (input.action === 'merge') {
		const [originalRead, duplicateRead] = await Promise.all([
			readBoundedUtf8(canonicalAbsPath, MAX_DIFF_BYTES),
			readBoundedUtf8(duplicateAbsPath, MAX_DIFF_BYTES)
		]);
		if (originalRead.truncated || duplicateRead.truncated) {
			throw new DuplicateError(400, 'One of the files is too large to merge safely');
		}

		const lineDiff = computeLineDiff(originalRead.text, duplicateRead.text);
		if (lineDiff.truncated) {
			throw new DuplicateError(400, 'Diff was truncated — files are too large to merge safely');
		}

		const mergedText = buildMergedDocument(lineDiff, input.hunkChoices ?? {});
		let parsedMerged;
		try {
			parsedMerged = parse(mergedText);
		} catch (err) {
			throw new DuplicateError(
				422,
				`Merged document has invalid frontmatter: ${err instanceof Error ? err.message : String(err)}`
			);
		}

		if (String(parsedMerged.frontmatter.id ?? '') !== dup.uuid) {
			throw new DuplicateError(
				422,
				'Merged document must keep the same restaurant id in frontmatter'
			);
		}

		const oldLists = canonical.lists;
		await atomicWriteText(canonicalAbsPath, mergedText);
		const updated = await readRestaurant(canonicalAbsPath);
		upsertRestaurant(updated, { forcePromote: true });

		try {
			await unlink(duplicateAbsPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw new DuplicateError(500, 'Merged file saved, but duplicate could not be deleted');
			}
		}
		recordVaultDeletion(duplicateAbsPath, duplicateRead.sha256 ?? (dup.sha256 || null));
		removeDuplicateFileByPath(duplicateAbsPath);

		await regenerateMocsUnion([oldLists, extractLists(updated.frontmatter)]);
		appendConflictLog({
			kind: 'merged',
			relPath: canonicalRelPath,
			copyRelPath: duplicateRelPath,
			detail: `Merged changes into ${path.basename(canonicalAbsPath)} and deleted ${path.basename(duplicateAbsPath)}.`
		});

		return {
			ok: true,
			action: 'merge',
			canonicalRelPath,
			duplicateRelPath
		};
	}

	throw new DuplicateError(400, `Unsupported resolution action: ${String(input.action)}`);
}
