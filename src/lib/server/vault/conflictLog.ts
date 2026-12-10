import { deleteMeta, getMeta, setMeta } from '../db/schema';

export const CONFLICT_LOG_META_KEY = 'recent_conflicts';
export const MAX_CONFLICT_LOG_ENTRIES = 20;

export type ConflictLogKind =
	| 'merged'
	| 'conflict_copy'
	| 'kept_original'
	| 'kept_copy'
	| 'promoted'
	| 'deleted_copy';

export type ConflictLogEntry = {
	relPath: string;
	kind: ConflictLogKind;
	at: string;
	copyRelPath?: string | null;
	detail?: string | null;
};

const VALID_KINDS = new Set<ConflictLogKind>([
	'merged',
	'conflict_copy',
	'kept_original',
	'kept_copy',
	'promoted',
	'deleted_copy'
]);

function isValidEntry(value: unknown): value is ConflictLogEntry {
	if (!value || typeof value !== 'object') return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.relPath === 'string' &&
		typeof v.kind === 'string' &&
		VALID_KINDS.has(v.kind as ConflictLogKind) &&
		typeof v.at === 'string'
	);
}

export function getConflictLog(): ConflictLogEntry[] {
	const raw = getMeta(CONFLICT_LOG_META_KEY);
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(isValidEntry).map((e) => ({
			relPath: e.relPath,
			kind: e.kind,
			at: e.at,
			copyRelPath: typeof e.copyRelPath === 'string' ? e.copyRelPath : null,
			detail: typeof e.detail === 'string' ? e.detail : null
		}));
	} catch {
		return [];
	}
}

export function appendConflictLog(
	entry: Omit<ConflictLogEntry, 'at'> & { at?: string }
): ConflictLogEntry {
	const normalized: ConflictLogEntry = {
		relPath: entry.relPath,
		kind: entry.kind,
		at: entry.at ?? new Date().toISOString(),
		copyRelPath: entry.copyRelPath ?? null,
		detail: entry.detail ?? null
	};
	const current = getConflictLog();
	const next = [normalized, ...current].slice(0, MAX_CONFLICT_LOG_ENTRIES);
	setMeta(CONFLICT_LOG_META_KEY, JSON.stringify(next));
	return normalized;
}

export function clearConflictLog(): void {
	deleteMeta(CONFLICT_LOG_META_KEY);
}
