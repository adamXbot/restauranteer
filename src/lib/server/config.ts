import { env } from '$env/dynamic/private';
import { statSync } from 'node:fs';
import path from 'node:path';

export const config = {
	vaultPath: env.VAULT_PATH ?? './data',
	vaultSubdir: env.VAULT_SUBDIR ?? 'Restaurants',
	logLevel: env.LOG_LEVEL ?? 'info',
	obsidianVaultName: env.OBSIDIAN_VAULT_NAME ?? ''
};

export function restaurantsDir(): string {
	return path.join(config.vaultPath, config.vaultSubdir);
}

export function listsDir(): string {
	return path.join(restaurantsDir(), '_Lists');
}

export function attachmentsDir(): string {
	return path.join(restaurantsDir(), '_attachments');
}

export type DerivedStateStatus = {
	dbPath: string;
	tmpDir: string;
	dbIsolated: boolean;
	tmpIsolated: boolean;
	allIsolated: boolean;
};

function stateDir(): string {
	return (env.RESTAURANTEER_STATE_DIR ?? '').trim();
}

export function isPathOutsideVault(targetPath: string): boolean {
	const vaultResolved = path.resolve(config.vaultPath);
	const targetResolved = path.resolve(targetPath);
	if (targetResolved === vaultResolved) return false;
	const prefix = vaultResolved.endsWith(path.sep) ? vaultResolved : vaultResolved + path.sep;
	return !targetResolved.startsWith(prefix);
}

export function tmpDir(): string {
	const tmpOverride = (env.RESTAURANTEER_TMP_PATH ?? '').trim();
	if (tmpOverride) return tmpOverride;

	const state = stateDir();
	if (state) return path.join(state, 'tmp');

	const indexOverride = (env.RESTAURANTEER_INDEX_PATH ?? '').trim();
	if (indexOverride && isPathOutsideVault(indexOverride)) {
		return path.join(path.dirname(indexOverride), '.restauranteer-tmp');
	}

	return path.join(restaurantsDir(), '.restauranteer-tmp');
}

export function dbPath(): string {
	// The index is rebuildable, so it has no business inside a *synced*
	// vault: SQLite's WAL churns on every write, and when the vault lives in
	// iCloud Drive (the iOS app's shared-folder topology) that churn becomes
	// endless sync traffic. RESTAURANTEER_INDEX_PATH or RESTAURANTEER_STATE_DIR
	// points it somewhere local; the default stays put for existing deployments.
	const override = (env.RESTAURANTEER_INDEX_PATH ?? '').trim();
	if (override) return override;

	const state = stateDir();
	if (state) return path.join(state, 'index.db');

	return path.join(config.vaultPath, '.restauranteer', 'index.db');
}

function areOnDifferentDevices(a: string, b: string): boolean {
	try {
		return statSync(a).dev !== statSync(b).dev;
	} catch {
		return false;
	}
}

export function derivedStateStatus(): DerivedStateStatus {
	const db = dbPath();
	const tmp = tmpDir();
	const dbIsolated = isPathOutsideVault(db);
	// If `tmpDir()` is on a different filesystem from the vault, POSIX rename
	// hits EXDEV and writes fall back to same-directory temp files inside the
	// vault — report `tmpIsolated` truthfully as false in that case.
	const tmpIsolated =
		isPathOutsideVault(tmp) && !areOnDifferentDevices(tmp, restaurantsDir());
	return {
		dbPath: db,
		tmpDir: tmp,
		dbIsolated,
		tmpIsolated,
		allIsolated: dbIsolated && tmpIsolated
	};
}

export function watchPollingEnabled(): boolean {
	const raw = (
		(env.WATCH_POLLING ?? '').trim() ||
		(env.RESTAURANTEER_WATCH_POLLING ?? '').trim()
	).toLowerCase();
	return raw === '1' || raw === 'true';
}

export function watchPollIntervalMs(): number {
	const raw = (env.WATCH_POLL_INTERVAL_MS ?? '').trim();
	if (!raw) return 1000;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed)) return 1000;
	return Math.min(30_000, Math.max(250, parsed));
}

export function preferencesFilePath(): string {
	// Shared with the iOS app (its `PreferencesStore.fileName`): the vault
	// root's `.restauranteer-settings.json`, deliberately *not* inside
	// `.restauranteer/` — that directory is this server's local index home,
	// while the settings file is part of the vault and travels with it.
	return path.join(config.vaultPath, '.restauranteer-settings.json');
}

export function inboxDir(): string {
	// The synced inbox convention the iOS share extension writes
	// (`{vault}/Inbox/*.md`, `kind: restauranteer_inbox`). Outside
	// `Restaurants/`, so the vault scanner never mistakes one for a
	// restaurant.
	return path.join(config.vaultPath, 'Inbox');
}
