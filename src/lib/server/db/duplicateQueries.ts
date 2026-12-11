import { deleteMeta, getDb, getMeta, setMeta } from './schema';

export type DuplicateFileInput = {
	filePath: string;
	uuid: string;
	mtime: number;
	sha256: string;
	size: number;
	detectedAt?: number;
};

export type DuplicateFileRecord = {
	filePath: string;
	uuid: string;
	detectedAt: number;
	mtime: number;
	sha256: string;
	size: number;
	restaurantName: string | null;
	canonicalPath: string | null;
	canonicalMtime: number | null;
};

type DuplicateJoinRow = {
	file_path: string;
	uuid: string;
	detected_at: number;
	mtime: number;
	sha256: string;
	size: number;
	restaurant_name: string | null;
	canonical_path: string | null;
	canonical_mtime: number | null;
};

function mapRow(r: DuplicateJoinRow): DuplicateFileRecord {
	return {
		filePath: r.file_path,
		uuid: r.uuid,
		detectedAt: r.detected_at,
		mtime: r.mtime,
		sha256: r.sha256,
		size: r.size,
		restaurantName: r.restaurant_name ?? null,
		canonicalPath: r.canonical_path ?? null,
		canonicalMtime: r.canonical_mtime ?? null
	};
}

export function recordDuplicateFile(input: DuplicateFileInput): void {
	const db = getDb();
	const detectedAt = input.detectedAt ?? Date.now();
	db.prepare(
		`INSERT INTO duplicate_files (file_path, uuid, detected_at, mtime, sha256, size)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(file_path) DO UPDATE SET
		   uuid = excluded.uuid,
		   detected_at = CASE
		     WHEN duplicate_files.uuid != excluded.uuid THEN excluded.detected_at
		     ELSE duplicate_files.detected_at
		   END,
		   mtime = excluded.mtime,
		   sha256 = excluded.sha256,
		   size = excluded.size`
	).run(input.filePath, input.uuid, detectedAt, input.mtime, input.sha256, input.size);
}

export function removeDuplicateFileByPath(filePath: string): boolean {
	const db = getDb();
	const result = db.prepare('DELETE FROM duplicate_files WHERE file_path = ?').run(filePath);
	return result.changes > 0;
}

export function removeDuplicateFilesByUuid(uuid: string): number {
	const db = getDb();
	const result = db.prepare('DELETE FROM duplicate_files WHERE uuid = ?').run(uuid);
	return result.changes;
}

export function getDuplicateFiles(): DuplicateFileRecord[] {
	const db = getDb();
	const rows = db
		.prepare(
			`SELECT d.file_path,
			        d.uuid,
			        d.detected_at,
			        d.mtime,
			        d.sha256,
			        d.size,
			        r.name AS restaurant_name,
			        r.file_path AS canonical_path,
			        r.mtime AS canonical_mtime
			 FROM duplicate_files d
			 LEFT JOIN restaurants r ON r.uuid = d.uuid
			 ORDER BY d.detected_at DESC, d.file_path ASC`
		)
		.all() as DuplicateJoinRow[];
	return rows.map(mapRow);
}

export function getDuplicateFileByPath(filePath: string): DuplicateFileRecord | null {
	const db = getDb();
	const row = db
		.prepare(
			`SELECT d.file_path,
			        d.uuid,
			        d.detected_at,
			        d.mtime,
			        d.sha256,
			        d.size,
			        r.name AS restaurant_name,
			        r.file_path AS canonical_path,
			        r.mtime AS canonical_mtime
			 FROM duplicate_files d
			 LEFT JOIN restaurants r ON r.uuid = d.uuid
			 WHERE d.file_path = ?`
		)
		.get(filePath) as DuplicateJoinRow | undefined;
	return row ? mapRow(row) : null;
}

export function getDuplicateFilesForUuid(uuid: string): DuplicateFileRecord[] {
	const db = getDb();
	const rows = db
		.prepare(
			`SELECT d.file_path,
			        d.uuid,
			        d.detected_at,
			        d.mtime,
			        d.sha256,
			        d.size,
			        r.name AS restaurant_name,
			        r.file_path AS canonical_path,
			        r.mtime AS canonical_mtime
			 FROM duplicate_files d
			 LEFT JOIN restaurants r ON r.uuid = d.uuid
			 WHERE d.uuid = ?
			 ORDER BY d.detected_at ASC, d.file_path ASC`
		)
		.all(uuid) as DuplicateJoinRow[];
	return rows.map(mapRow);
}

const PROMOTED_META_PREFIX = 'promoted_canonical:';

export function setPromotedCanonical(uuid: string, filePath: string): void {
	setMeta(`${PROMOTED_META_PREFIX}${uuid}`, filePath);
}

export function getPromotedCanonical(uuid: string): string | null {
	return getMeta(`${PROMOTED_META_PREFIX}${uuid}`);
}

export function clearPromotedCanonical(uuid: string): void {
	deleteMeta(`${PROMOTED_META_PREFIX}${uuid}`);
}

export function getDuplicateFileCount(): number {
	const db = getDb();
	const row = db.prepare('SELECT COUNT(*) AS c FROM duplicate_files').get() as { c: number };
	return row.c;
}

export function listKnownDuplicatePaths(): Set<string> {
	const db = getDb();
	const rows = db.prepare('SELECT file_path FROM duplicate_files').all() as {
		file_path: string;
	}[];
	return new Set(rows.map((r) => r.file_path));
}

export function pruneMissingDuplicatePaths(seenPaths: Set<string>): number {
	const db = getDb();
	const existing = listKnownDuplicatePaths();
	const toDelete: string[] = [];
	for (const p of existing) {
		if (!seenPaths.has(p)) toDelete.push(p);
	}
	if (toDelete.length === 0) return 0;

	const del = db.prepare('DELETE FROM duplicate_files WHERE file_path = ?');
	let removed = 0;
	db.transaction(() => {
		for (const p of toDelete) {
			removed += del.run(p).changes;
		}
	})();
	return removed;
}
