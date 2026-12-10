/**
 * Recognizes the filenames third-party sync systems invent when they resolve a
 * conflict by keeping both sides (Dropbox, Nextcloud, Syncthing, iCloud,
 * Finder, Windows, and Restauranteer's own conflict copies).
 *
 * Ported faithfully from iOS `SyncConflictNamePattern.swift`.
 */

export type SyncConflictKind =
	| 'restauranteer'
	| 'conflictedCopy'
	| 'syncthing'
	| 'copySuffix'
	| 'numericSuffix';

export type SyncConflictMatch = {
	kind: SyncConflictKind;
	/** Stem left after removing the conflict marker (extension excluded). */
	baseStem: string;
};

export type CanonicalCandidate = {
	filePath: string;
	/** Modification time in milliseconds since the epoch. */
	mtime: number;
};

export type KnownStemLookup = ((stem: string) => boolean) | ReadonlySet<string>;

function toStemPredicate(isKnownStem?: KnownStemLookup): (stem: string) => boolean {
	if (!isKnownStem) return () => false;
	if (typeof isKnownStem === 'function') return isKnownStem;
	return (stem: string) => isKnownStem.has(stem);
}

function isAsciiDigitCode(code: number): boolean {
	return code >= 48 && code <= 57;
}

function isAsciiDigits(text: string): boolean {
	if (text.length === 0) return false;
	for (let i = 0; i < text.length; i++) {
		if (!isAsciiDigitCode(text.charCodeAt(i))) return false;
	}
	return true;
}

/**
 * Basename minus one trailing `.md` — the string every conflict-pattern rule
 * operates on.
 */
export function stemOfPath(filePath: string): string {
	const normalized = filePath.replace(/\\/g, '/');
	const slashIdx = normalized.lastIndexOf('/');
	const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
	if (base.endsWith('.md') && base !== '.md') {
		return base.slice(0, -3);
	}
	return base;
}

/** `<stem>.sync-conflict-YYYYMMDD-HHMMSS[-DEVICEID]` */
function syncthingMatch(stem: string): SyncConflictMatch | null {
	const marker = '.sync-conflict-';
	const idx = stem.lastIndexOf(marker);
	if (idx < 0) return null;
	const base = stem.slice(0, idx);
	if (!base) return null;
	const remainder = stem.slice(idx + marker.length);
	if (remainder.length < 15) return null;
	if (!isAsciiDigits(remainder.slice(0, 8))) return null;
	if (remainder[8] !== '-') return null;
	if (!isAsciiDigits(remainder.slice(9, 15))) return null;
	if (remainder.length > 15 && remainder[15] !== '-') return null;
	return { kind: 'syncthing', baseStem: base };
}

/**
 * A trailing ` (…)` group: Restauranteer's `(conflict YYYY-MM-DD)`, Dropbox /
 * Nextcloud `(…conflicted copy…)`, `(copy …)`, or a bare `(2)` gated by
 * `isKnownStem`.
 */
function parenthesizedMatch(
	stem: string,
	isKnownStem: (stem: string) => boolean
): SyncConflictMatch | null {
	if (!stem.endsWith(')')) return null;
	const openIdx = stem.lastIndexOf(' (');
	if (openIdx < 0) return null;
	const base = stem.slice(0, openIdx);
	const inner = stem.slice(openIdx + 2, -1);
	if (!base || !inner || inner.includes(')')) return null;
	const lowered = inner.toLowerCase();

	if (lowered.includes('conflicted copy') || lowered.includes('conflict copy')) {
		return { kind: 'conflictedCopy', baseStem: base };
	}
	if (lowered === 'conflict' || lowered.startsWith('conflict ')) {
		return { kind: 'restauranteer', baseStem: base };
	}
	if (lowered === 'copy' || lowered.startsWith('copy ')) {
		return { kind: 'copySuffix', baseStem: base };
	}
	if (isAsciiDigits(lowered) && isKnownStem(base)) {
		return { kind: 'numericSuffix', baseStem: base };
	}
	return null;
}

/**
 * A trailing `copy` token outside parentheses: `X copy`, `X copy 2`,
 * `X - Copy`, `X - Copy 2`.
 */
function copyTokenMatch(stem: string): SyncConflictMatch | null {
	let working = stem;
	const lastSpace = working.lastIndexOf(' ');
	if (lastSpace >= 0 && isAsciiDigits(working.slice(lastSpace + 1))) {
		working = working.slice(0, lastSpace);
	}
	const copySpace = working.lastIndexOf(' ');
	if (copySpace < 0) return null;
	if (working.slice(copySpace + 1).toLowerCase() !== 'copy') return null;

	let base = working.slice(0, copySpace);
	if (base.endsWith(' -')) {
		base = base.slice(0, -2);
	}
	if (!base) return null;
	return { kind: 'copySuffix', baseStem: base };
}

/**
 * A bare trailing number (`Etta 2`) — only recognized from 2 upward and only
 * when `isKnownStem` vouches for the remaining stem.
 */
function bareNumberMatch(
	stem: string,
	isKnownStem: (stem: string) => boolean
): SyncConflictMatch | null {
	const spaceIdx = stem.lastIndexOf(' ');
	if (spaceIdx < 0) return null;
	const suffix = stem.slice(spaceIdx + 1);
	const base = stem.slice(0, spaceIdx);
	if (!base || !isAsciiDigits(suffix)) return null;
	const num = Number.parseInt(suffix, 10);
	if (!Number.isFinite(num) || num < 2) return null;
	if (!isKnownStem(base)) return null;
	return { kind: 'numericSuffix', baseStem: base };
}

/**
 * Classifies one file path (relative, absolute, or bare filename).
 *
 * `isKnownStem` gates the ambiguous `numericSuffix` family so ordinary names
 * like `Table 2.md` are never misclassified unless `Table.md` exists.
 */
export function matchConflictPattern(
	filePath: string,
	isKnownStem?: KnownStemLookup
): SyncConflictMatch | null {
	const stem = stemOfPath(filePath);
	if (!stem) return null;
	const pred = toStemPredicate(isKnownStem);

	return (
		syncthingMatch(stem) ??
		parenthesizedMatch(stem, pred) ??
		copyTokenMatch(stem) ??
		bareNumberMatch(stem, pred)
	);
}

/** Convenience predicate over {@link matchConflictPattern}. */
export function looksLikeConflictCopy(
	filePath: string,
	isKnownStem?: KnownStemLookup
): boolean {
	return matchConflictPattern(filePath, isKnownStem) !== null;
}

/**
 * Picks the canonical winner among files sharing the same restaurant `id:`.
 *
 * Ordering:
 * 1. A name that does NOT look like a sync-conflict copy beats one that does;
 * 2. Earliest `mtime` wins;
 * 3. Lexicographically smallest `filePath` breaks remaining ties.
 */
export function pickCanonical<T extends CanonicalCandidate>(
	candidates: readonly T[],
	isKnownStem?: KnownStemLookup
): T | null {
	if (candidates.length === 0) return null;
	if (candidates.length === 1) return candidates[0];

	const externalPred = toStemPredicate(isKnownStem);
	const siblingStems = new Set(candidates.map((c) => stemOfPath(c.filePath)));
	const probe = (stem: string) => siblingStems.has(stem) || externalPred(stem);

	let best = candidates[0];
	let bestIsCopy = looksLikeConflictCopy(best.filePath, probe);

	for (let i = 1; i < candidates.length; i++) {
		const cand = candidates[i];
		const candIsCopy = looksLikeConflictCopy(cand.filePath, probe);

		let candBeatsBest = false;
		if (candIsCopy !== bestIsCopy) {
			candBeatsBest = !candIsCopy;
		} else if (cand.mtime !== best.mtime) {
			candBeatsBest = cand.mtime < best.mtime;
		} else {
			candBeatsBest = cand.filePath < best.filePath;
		}

		if (candBeatsBest) {
			best = cand;
			bestIsCopy = candIsCopy;
		}
	}

	return best;
}

/**
 * Human-readable hint explaining which sync system likely produced a duplicate
 * filename, or `null` for an ordinary filename.
 */
export function describeConflictSource(
	filePath: string,
	isKnownStem?: KnownStemLookup
): string | null {
	const match = matchConflictPattern(filePath, isKnownStem);
	if (!match) return null;
	switch (match.kind) {
		case 'conflictedCopy':
			return 'Looks like a Dropbox or Nextcloud conflict copy.';
		case 'syncthing':
			return 'Looks like a Syncthing conflict copy.';
		case 'restauranteer':
			return 'Restauranteer saved this when two devices edited the notes at once.';
		case 'copySuffix':
			return 'Looks like a Finder or Windows duplicate.';
		case 'numericSuffix':
			return 'Looks like a numbered duplicate — iCloud and Finder both name copies this way.';
	}
}
