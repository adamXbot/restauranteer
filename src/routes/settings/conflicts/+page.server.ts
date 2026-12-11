import type { PageServerLoad } from './$types';
import { getConflictLog } from '$lib/server/vault/conflictLog';

export const load: PageServerLoad = () => {
	return {
		entries: getConflictLog()
	};
};
