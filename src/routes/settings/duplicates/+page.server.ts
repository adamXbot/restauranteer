import type { PageServerLoad } from './$types';
import { listDuplicateRecords } from '$lib/server/vault/duplicates';

export const load: PageServerLoad = () => {
	return {
		duplicates: listDuplicateRecords()
	};
};
