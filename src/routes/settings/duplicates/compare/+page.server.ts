import type { PageServerLoad } from './$types';
import { compareDuplicate, DuplicateError } from '$lib/server/vault/duplicates';

export const load: PageServerLoad = async ({ url }) => {
	const duplicateRelPath = url.searchParams.get('path') ?? '';
	if (!duplicateRelPath.trim()) {
		return {
			duplicateRelPath: '',
			comparison: null,
			loadError: 'No duplicate file path was specified.'
		};
	}

	try {
		const comparison = await compareDuplicate(duplicateRelPath);
		return {
			duplicateRelPath,
			comparison,
			loadError: null
		};
	} catch (err) {
		const message =
			err instanceof DuplicateError
				? err.message
				: err instanceof Error
					? err.message
					: 'Could not compare these files.';
		return {
			duplicateRelPath,
			comparison: null,
			loadError: message
		};
	}
};
