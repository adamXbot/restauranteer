import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	DuplicateError,
	resolveDuplicate,
	type DuplicateResolutionAction
} from '$lib/server/vault/duplicates';

const VALID_ACTIONS = new Set<DuplicateResolutionAction>([
	'keep_original',
	'keep_copy',
	'promote_only',
	'merge'
]);

export const POST: RequestHandler = async ({ request }) => {
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== 'object') {
		throw error(400, 'Invalid JSON body');
	}

	const duplicateRelPath = body.duplicateRelPath;
	if (typeof duplicateRelPath !== 'string' || !duplicateRelPath.trim()) {
		throw error(400, 'duplicateRelPath is required');
	}

	const action = body.action;
	if (typeof action !== 'string' || !VALID_ACTIONS.has(action as DuplicateResolutionAction)) {
		throw error(400, 'Invalid action');
	}

	let hunkChoices: Record<number, 'original' | 'copy'> | undefined;
	if (body.hunkChoices !== undefined) {
		if (!body.hunkChoices || typeof body.hunkChoices !== 'object' || Array.isArray(body.hunkChoices)) {
			throw error(400, 'hunkChoices must be an object');
		}
		hunkChoices = {};
		for (const [k, v] of Object.entries(body.hunkChoices as Record<string, unknown>)) {
			const id = Number(k);
			if (!Number.isInteger(id) || id < 0) {
				throw error(400, `Invalid hunk id: ${k}`);
			}
			if (v !== 'original' && v !== 'copy') {
				throw error(400, `Invalid choice for hunk ${k}`);
			}
			hunkChoices[id] = v;
		}
	}

	const expectedOriginalSha =
		typeof body.expectedOriginalSha === 'string' && body.expectedOriginalSha.trim()
			? body.expectedOriginalSha.trim()
			: undefined;
	const expectedDuplicateSha =
		typeof body.expectedDuplicateSha === 'string' && body.expectedDuplicateSha.trim()
			? body.expectedDuplicateSha.trim()
			: undefined;

	try {
		const result = await resolveDuplicate({
			duplicateRelPath,
			action: action as DuplicateResolutionAction,
			hunkChoices,
			expectedOriginalSha,
			expectedDuplicateSha
		});
		return json(result);
	} catch (err) {
		if (err instanceof DuplicateError) {
			throw error(err.status, err.message);
		}
		throw err;
	}
};
