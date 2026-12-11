import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { deleteRestaurant, RestaurantNotFoundError } from '$lib/server/vault/delete';
import { log } from '$lib/server/log';

export const DELETE: RequestHandler = async ({ params }) => {
	try {
		const result = await deleteRestaurant(params.uuid);
		return json({
			ok: true,
			uuid: result.uuid,
			name: result.name,
			removedAttachments: result.removedAttachments,
			removedDuplicates: result.removedDuplicates,
			affectedLists: result.affectedLists
		});
	} catch (e) {
		if (e instanceof RestaurantNotFoundError) {
			throw error(404, 'Restaurant not found');
		}
		const msg = e instanceof Error ? e.message : String(e);
		log.error('Delete restaurant failed', { uuid: params.uuid, error: msg });
		throw error(500, 'Failed to delete restaurant');
	}
};
