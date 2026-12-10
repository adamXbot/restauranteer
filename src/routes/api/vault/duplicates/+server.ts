import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listDuplicateRecords } from '$lib/server/vault/duplicates';

export const GET: RequestHandler = () => {
	const duplicates = listDuplicateRecords();
	return json({ count: duplicates.length, duplicates });
};
