import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { clearConflictLog, getConflictLog } from '$lib/server/vault/conflictLog';

export const GET: RequestHandler = () => {
	const entries = getConflictLog();
	return json({ count: entries.length, entries });
};

export const DELETE: RequestHandler = () => {
	clearConflictLog();
	return json({ ok: true });
};
