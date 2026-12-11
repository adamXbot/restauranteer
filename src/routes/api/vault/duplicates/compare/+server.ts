import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { compareDuplicate, DuplicateError } from '$lib/server/vault/duplicates';

export const GET: RequestHandler = async ({ url }) => {
	const relPath = url.searchParams.get('path');
	if (!relPath) {
		throw error(400, 'path query parameter is required');
	}
	try {
		const comparison = await compareDuplicate(relPath);
		return json(comparison);
	} catch (err) {
		if (err instanceof DuplicateError) {
			throw error(err.status, err.message);
		}
		throw err;
	}
};
