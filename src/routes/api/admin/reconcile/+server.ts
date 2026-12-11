import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { fullReconcile } from '$lib/server/vault/reconciler';
import { regenerateAllMocs } from '$lib/server/vault/moc';

export const POST: RequestHandler = async ({ url, request }) => {
	const queryForce = (url.searchParams.get('force') ?? '').trim().toLowerCase();
	let force = queryForce === '1' || queryForce === 'true';

	if (!force) {
		try {
			const body = await request.json();
			if (body && typeof body === 'object' && body.force === true) {
				force = true;
			}
		} catch {
			// Empty or non-JSON body — keep force = false
		}
	}

	const result = await fullReconcile({ force });
	if (!result.skippedOrphanPruning) {
		await regenerateAllMocs();
	}
	return json(result);
};
