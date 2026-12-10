import Database from 'better-sqlite3';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { config, dbPath } from '../config';
import { log } from '../log';

let db: Database.Database | null = null;

const MIGRATIONS: string[] = [
	// v1 — initial schema
	`
	CREATE TABLE IF NOT EXISTS restaurants (
		uuid TEXT PRIMARY KEY,
		file_path TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		lat REAL,
		lng REAL,
		phone TEXT,
		website TEXT,
		last_synced TEXT,
		mtime INTEGER NOT NULL,
		sha256 TEXT NOT NULL,
		frontmatter_json TEXT NOT NULL,
		body_excerpt TEXT,
		indexed_at INTEGER NOT NULL
	);

	CREATE INDEX IF NOT EXISTS idx_restaurants_name ON restaurants(name);
	CREATE INDEX IF NOT EXISTS idx_restaurants_geo ON restaurants(lat, lng);

	CREATE VIRTUAL TABLE IF NOT EXISTS restaurants_fts USING fts5(
		uuid UNINDEXED,
		name,
		aliases,
		address,
		tags,
		body,
		tokenize='unicode61'
	);

	CREATE TABLE IF NOT EXISTS tags (
		restaurant_uuid TEXT NOT NULL REFERENCES restaurants(uuid) ON DELETE CASCADE,
		tag TEXT NOT NULL,
		PRIMARY KEY (restaurant_uuid, tag)
	);

	CREATE INDEX IF NOT EXISTS idx_tags_tag ON tags(tag);

	CREATE TABLE IF NOT EXISTS lists (
		restaurant_uuid TEXT NOT NULL REFERENCES restaurants(uuid) ON DELETE CASCADE,
		list_name TEXT NOT NULL,
		PRIMARY KEY (restaurant_uuid, list_name)
	);

	CREATE INDEX IF NOT EXISTS idx_lists_name ON lists(list_name);

	CREATE TABLE IF NOT EXISTS api_cache (
		provider TEXT NOT NULL,
		cache_key TEXT NOT NULL,
		payload_json TEXT NOT NULL,
		fetched_at INTEGER NOT NULL,
		ttl_seconds INTEGER NOT NULL,
		PRIMARY KEY (provider, cache_key)
	);

	CREATE TABLE IF NOT EXISTS photo_url_cache (
		restaurant_uuid TEXT NOT NULL,
		source_id TEXT NOT NULL,
		signed_url TEXT NOT NULL,
		expires_at INTEGER NOT NULL,
		PRIMARY KEY (restaurant_uuid, source_id)
	);

	CREATE TABLE IF NOT EXISTS meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	`,
	// v2 — explicit google_place_id column for fast vault dedup on search
	`
	ALTER TABLE restaurants ADD COLUMN google_place_id TEXT;
	CREATE INDEX IF NOT EXISTS idx_restaurants_google_place_id ON restaurants(google_place_id);
	`,
	// v3 — denormalized article URLs for fast dedup when importing from sources
	`
	CREATE TABLE IF NOT EXISTS article_urls (
		restaurant_uuid TEXT NOT NULL REFERENCES restaurants(uuid) ON DELETE CASCADE,
		url TEXT NOT NULL,
		source TEXT NOT NULL,
		PRIMARY KEY (restaurant_uuid, url)
	);
	CREATE INDEX IF NOT EXISTS idx_article_urls_url ON article_urls(url);
	`,
	// v4 — link inbox for pending URLs that aren't attached to a restaurant yet
	`
	CREATE TABLE IF NOT EXISTS link_inbox (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		url TEXT NOT NULL UNIQUE,
		source TEXT NOT NULL,
		title TEXT NOT NULL,
		excerpt TEXT,
		image_url TEXT,
		suggested_uuid TEXT,
		created_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_inbox_created ON link_inbox(created_at DESC);
	`,
	// v5 — cached per-restaurant visit summary (latest/earliest/avg + first thumb)
	// so the vault list can show review state without re-parsing every body.
	`
	ALTER TABLE restaurants ADD COLUMN visit_summary_json TEXT;
	`,
	// v6 — per-visit index so a cross-restaurant visit feed can sort by date,
	// restaurant name, or any area rating without re-parsing every body. Rows
	// are (re)populated in upsertRestaurant, so the full-reconcile on boot
	// backfills existing vaults with no separate migration step.
	`
	CREATE TABLE IF NOT EXISTS visits (
		restaurant_uuid TEXT NOT NULL REFERENCES restaurants(uuid) ON DELETE CASCADE,
		visit_index INTEGER NOT NULL,
		date TEXT NOT NULL,
		meal TEXT,
		overall_rating REAL,
		vibe_rating REAL,
		food_rating REAL,
		quality_rating REAL,
		service_rating REAL,
		notes_excerpt TEXT,
		photo_path TEXT,
		PRIMARY KEY (restaurant_uuid, visit_index)
	);
	CREATE INDEX IF NOT EXISTS idx_visits_date ON visits(date);
	`,
	// v7 — deletion tombstones for the sync API. Without them "absent from the
	// manifest" is ambiguous between *deleted here* and *new on the client*.
	// `path` is vault-root-relative and POSIX-separated (e.g. Restaurants/Etta.md).
	//
	// Numbered *after* the visits table deliberately: this array's index is the
	// migration version, and any server that has already run v6 would skip
	// whatever sat at that slot. Appending is the only safe way to add one.
	`
	CREATE TABLE IF NOT EXISTS sync_tombstones (
		path TEXT PRIMARY KEY,
		deleted_at INTEGER NOT NULL,
		last_sha TEXT
	);
	CREATE INDEX IF NOT EXISTS idx_sync_tombstones_deleted_at ON sync_tombstones(deleted_at);
	`,
	// v8 — adopt the iOS app's synced inbox files ({vault}/Inbox/*.md).
	// `vault_file` maps a link_inbox row to the md file it was adopted from
	// (basename only), so triaging on the web consumes the file too and the
	// reconciler can drop rows whose file the phone already triaged.
	// Appended, never inserted: this array's index is the migration version.
	`
	ALTER TABLE link_inbox ADD COLUMN vault_file TEXT;
	CREATE INDEX IF NOT EXISTS idx_link_inbox_vault_file ON link_inbox(vault_file);
	`,
	// v9 — full-body search. The FTS `body` column held only the first 1000
	// characters of each file, which made everything below the fold — the
	// Visits section in every file — unsearchable: a dish note saying "the
	// pasta was perfect" found nothing. The column now holds the full body as
	// plain text, and `tags` gains list names.
	//
	// Dropping the table empties the index, which is safe here *only* because
	// `bootVault` runs `fullReconcile()` on every start and that re-upserts
	// every file unconditionally (no mtime/sha prefilter on this side — cf.
	// the iOS index, which needs `mtime = -1` to force the same thing). The
	// window is one boot, and migrations run inside it, before the reconcile.
	//
	// Appended, never inserted — this array's index is the version.
	`
	DROP TABLE IF EXISTS restaurants_fts;
	CREATE VIRTUAL TABLE restaurants_fts USING fts5(
		uuid UNINDEXED,
		name,
		aliases,
		address,
		tags,
		body,
		tokenize='unicode61'
	);
	`,
	// v10 — duplicate-id tracking (iOS parity §H3). When two Markdown files on
	// disk share one frontmatter `id:`, the canonical file keeps its row in
	// `restaurants` and the shadowed copy is recorded here for side-by-side
	// comparison and resolution in Settings.
	`
	CREATE TABLE IF NOT EXISTS duplicate_files (
		file_path TEXT PRIMARY KEY,
		uuid TEXT NOT NULL,
		detected_at INTEGER NOT NULL,
		mtime INTEGER NOT NULL DEFAULT 0,
		sha256 TEXT NOT NULL DEFAULT '',
		size INTEGER NOT NULL DEFAULT 0
	);
	CREATE INDEX IF NOT EXISTS idx_duplicate_files_uuid ON duplicate_files(uuid);
	`,
	// v11 — per-visit photo count for the home Visits chronological feed
	// (`×N` badge over visit thumbnails when a visit has multiple photos).
	`
	ALTER TABLE visits ADD COLUMN photo_count INTEGER NOT NULL DEFAULT 0;
	`
];

/**
 * If the configured `dbPath()` points outside the legacy vault-internal
 * location (`{vault}/.restauranteer/index.db`) and does not exist yet, while
 * the legacy database DOES exist, copy the legacy database safely via SQLite
 * `VACUUM INTO` so `sync_tombstones`, `link_inbox`, and conflict logs survive
 * upgrading to `RESTAURANTEER_STATE_DIR` / `RESTAURANTEER_INDEX_PATH`.
 * The legacy file is left untouched as a backup.
 */
function migrateLegacyDbIfNeeded(targetPath: string): void {
	const legacyPath = path.join(config.vaultPath, '.restauranteer', 'index.db');
	if (path.resolve(targetPath) === path.resolve(legacyPath)) return;
	if (existsSync(targetPath) || !existsSync(legacyPath)) return;

	let legacyHandle: Database.Database | null = null;
	try {
		legacyHandle = new Database(legacyPath);
		const escapedTarget = targetPath.replace(/'/g, "''");
		legacyHandle.exec(`VACUUM INTO '${escapedTarget}'`);
		log.info('Migrated legacy SQLite index to isolated state path', {
			from: legacyPath,
			to: targetPath
		});
	} catch (err) {
		log.warn('Failed to migrate legacy SQLite index — starting fresh at state path', {
			from: legacyPath,
			to: targetPath,
			error: String(err)
		});
		try {
			if (existsSync(targetPath)) unlinkSync(targetPath);
		} catch {
			// ignore partial file cleanup errors
		}
	} finally {
		legacyHandle?.close();
	}
}

export function getDb(): Database.Database {
	if (db) return db;
	const p = dbPath();
	mkdirSync(path.dirname(p), { recursive: true });
	migrateLegacyDbIfNeeded(p);
	const handle = new Database(p);
	handle.pragma('journal_mode = WAL');
	handle.pragma('foreign_keys = ON');
	applyMigrations(handle);
	db = handle;
	return handle;
}

function applyMigrations(d: Database.Database) {
	d.exec(`CREATE TABLE IF NOT EXISTS _migrations (
		version INTEGER PRIMARY KEY,
		applied_at INTEGER NOT NULL
	);`);
	const appliedRows = d.prepare('SELECT version FROM _migrations').all() as { version: number }[];
	const applied = new Set(appliedRows.map((r) => r.version));
	for (let i = 0; i < MIGRATIONS.length; i++) {
		const v = i + 1;
		if (applied.has(v)) continue;
		log.info('Applying DB migration', { version: v });
		d.transaction(() => {
			d.exec(MIGRATIONS[i]);
			d.prepare('INSERT INTO _migrations (version, applied_at) VALUES (?, ?)').run(v, Date.now());
		})();
	}
}

export function closeDb(): void {
	if (db) {
		db.close();
		db = null;
	}
}

export function setMeta(key: string, value: string): void {
	getDb().prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
}

export function getMeta(key: string): string | null {
	const row = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key) as
		| { value: string }
		| undefined;
	return row?.value ?? null;
}

export function deleteMeta(key: string): void {
	getDb().prepare('DELETE FROM meta WHERE key = ?').run(key);
}
