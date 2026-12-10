import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { hashContent, stringify } from './frontmatter';
import type { Frontmatter } from './types';
import { listsDir, restaurantsDir, tmpDir } from '../config';
import { clearVaultTombstone } from '../sync/tombstones';

const SELF_WRITE_TTL_MS = 10_000;
type SelfWriteEntry = { hash: string; expiresAt: number };
const selfWrites = new Map<string, SelfWriteEntry[]>();

function recordSelfWrite(filePath: string, sha: string) {
	const entries = selfWrites.get(filePath) ?? [];
	entries.push({ hash: sha, expiresAt: Date.now() + SELF_WRITE_TTL_MS });
	selfWrites.set(filePath, entries);
}

export function isSelfWrite(filePath: string, sha: string): boolean {
	const entries = selfWrites.get(filePath);
	if (!entries) return false;
	const now = Date.now();
	const fresh = entries.filter((e) => e.expiresAt > now);
	if (fresh.length === 0) {
		selfWrites.delete(filePath);
		return false;
	}
	const idx = fresh.findIndex((e) => e.hash === sha);
	if (idx < 0) {
		selfWrites.set(filePath, fresh);
		return false;
	}
	fresh.splice(idx, 1);
	if (fresh.length === 0) selfWrites.delete(filePath);
	else selfWrites.set(filePath, fresh);
	return true;
}

const SAME_DIR_TMP_PREFIX = '.restauranteer-tmp-';

type RenameFn = (oldPath: string, newPath: string) => Promise<void>;
let renameImpl: RenameFn = rename;

/** Test hook to simulate cross-device (`EXDEV`) renames. */
export function _setRenameForTesting(fn: RenameFn | null): void {
	renameImpl = fn ?? rename;
}

async function unlinkQuietly(filePath: string): Promise<void> {
	try {
		await unlink(filePath);
	} catch {
		// ignore ENOENT or already-renamed
	}
}

async function writeToPath(
	targetPath: string,
	write: (handle: Awaited<ReturnType<typeof open>>) => Promise<void>
): Promise<void> {
	const fh = await open(targetPath, 'w');
	try {
		await write(fh);
		await fh.sync();
	} finally {
		await fh.close();
	}
}

async function ensureTmp(): Promise<string> {
	const dir = tmpDir();
	await mkdir(dir, { recursive: true });
	return dir;
}

async function writeTempThenRename(
	finalPath: string,
	write: (handle: Awaited<ReturnType<typeof open>>) => Promise<void>
): Promise<void> {
	const tmpRoot = await ensureTmp();
	const finalDir = path.dirname(finalPath);
	await mkdir(finalDir, { recursive: true });
	const tmpName = `${path.basename(finalPath)}.tmp-${randomUUID()}`;
	const tmpPath = path.join(tmpRoot, tmpName);

	let movedTmp = false;
	try {
		await writeToPath(tmpPath, write);
		try {
			await renameImpl(tmpPath, finalPath);
			movedTmp = true;
			return;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') {
				throw err;
			}
		}

		// Cross-device rename (e.g. isolated tmp volume -> vault bind mount).
		// Fall back to a hidden temp file in the target directory so the final
		// rename remains atomic on the destination filesystem.
		const sameDirTmp = path.join(finalDir, `${SAME_DIR_TMP_PREFIX}${randomUUID()}`);
		let movedSameDir = false;
		try {
			await writeToPath(sameDirTmp, write);
			await renameImpl(sameDirTmp, finalPath);
			movedSameDir = true;
		} finally {
			if (!movedSameDir) {
				await unlinkQuietly(sameDirTmp);
			}
		}
	} finally {
		if (!movedTmp) {
			await unlinkQuietly(tmpPath);
		}
	}
}

export async function atomicWriteText(
	filePath: string,
	content: string
): Promise<{ sha: string; mtime: number }> {
	const sha = hashContent(content);
	recordSelfWrite(filePath, sha);
	await writeTempThenRename(filePath, async (fh) => {
		await fh.writeFile(content, 'utf8');
	});
	clearVaultTombstone(filePath);
	const stats = await stat(filePath);
	return { sha, mtime: stats.mtimeMs };
}

export async function atomicWriteBinary(filePath: string, data: Uint8Array): Promise<void> {
	await writeTempThenRename(filePath, async (fh) => {
		await fh.writeFile(data);
	});
	clearVaultTombstone(filePath);
}

/**
 * Atomic write of raw bytes, hashing the *bytes* (not a decoded string) so the
 * returned sha matches what a sync client computes over the same payload.
 *
 * For UTF-8 text the byte hash equals `hashContent()`'s string hash, so
 * registering it in the self-write table still suppresses the watcher's echo.
 * For genuine binaries (attachments) the watcher ignores the path anyway.
 */
export async function atomicWriteBytes(
	filePath: string,
	data: Uint8Array
): Promise<{ sha: string; mtime: number }> {
	const sha = createHash('sha256').update(data).digest('hex');
	recordSelfWrite(filePath, sha);
	await writeTempThenRename(filePath, async (fh) => {
		await fh.writeFile(data);
	});
	clearVaultTombstone(filePath);
	const stats = await stat(filePath);
	return { sha, mtime: stats.mtimeMs };
}

export async function writeMarkdownFile(
	filePath: string,
	frontmatter: Frontmatter,
	body: string
): Promise<{ sha: string; mtime: number; content: string }> {
	const content = stringify(frontmatter, body);
	const { sha, mtime } = await atomicWriteText(filePath, content);
	return { sha, mtime, content };
}

async function cleanupDirMatching(
	dir: string,
	oneHourAgo: number,
	predicate: (name: string) => boolean
): Promise<number> {
	try {
		const entries = await readdir(dir);
		let cleaned = 0;
		for (const name of entries) {
			if (!predicate(name)) continue;
			const full = path.join(dir, name);
			try {
				const s = await stat(full);
				if (s.isFile() && s.mtimeMs < oneHourAgo) {
					await unlink(full);
					cleaned++;
				}
			} catch {
				// ignore individual file errors
			}
		}
		return cleaned;
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === 'ENOENT') return 0;
		throw err;
	}
}

export async function cleanupOldTmpFiles(): Promise<number> {
	const oneHourAgo = Date.now() - 3600_000;
	let cleaned = 0;
	cleaned += await cleanupDirMatching(tmpDir(), oneHourAgo, () => true);
	cleaned += await cleanupDirMatching(restaurantsDir(), oneHourAgo, (name) =>
		name.startsWith(SAME_DIR_TMP_PREFIX)
	);
	cleaned += await cleanupDirMatching(listsDir(), oneHourAgo, (name) =>
		name.startsWith(SAME_DIR_TMP_PREFIX)
	);
	return cleaned;
}
