import type { PageServerLoad } from './$types';
import { getAllListSummaries, getListMetadata } from '$lib/server/vault/moc';

export const load: PageServerLoad = async ({ url }) => {
	const summaries = await getAllListSummaries();
	const lists = await Promise.all(
		summaries.map(async (l) => {
			const meta = await getListMetadata(l.name);
			return {
				...l,
				icon: meta?.icon ?? null
			};
		})
	);
	return {
		lists,
		create: url.searchParams.get('new') === '1'
	};
};
