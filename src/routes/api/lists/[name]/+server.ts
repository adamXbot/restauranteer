import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	assertListExists,
	deleteList,
	ListCollisionError,
	ListNotFoundError,
	ListValidationError,
	renameList,
	setListIcon
} from '$lib/server/vault/lists';
import { setListMetadata } from '$lib/server/vault/moc';
import { LIST_NAME_REJECTION_MESSAGE, validateListName } from '$lib/server/vault/listName';
import { log } from '$lib/server/log';

const MAX_LIST_NOTES_LEN = 2000;
const MAX_LIST_ICON_LEN = 16;

export const PATCH: RequestHandler = async ({ params, request }) => {
	const body = (await request.json().catch(() => null)) as {
		newName?: unknown;
		icon?: unknown;
		notes?: unknown;
	} | null;
	if (!body || typeof body !== 'object') {
		throw error(400, 'invalid JSON');
	}

	const hasNewName = 'newName' in body && body.newName !== undefined;
	const hasIcon = 'icon' in body && body.icon !== undefined;
	const hasNotes = 'notes' in body && body.notes !== undefined;
	if (!hasNewName && !hasIcon && !hasNotes) {
		throw error(400, 'newName, icon, or notes required');
	}

	if (hasNewName && typeof body.newName !== 'string') {
		throw error(400, 'newName must be a string');
	}
	if (hasIcon && body.icon !== null && typeof body.icon !== 'string') {
		throw error(400, 'icon must be a string or null');
	}
	if (typeof body.icon === 'string' && body.icon.trim().length > MAX_LIST_ICON_LEN) {
		throw error(400, `icon too long (max ${MAX_LIST_ICON_LEN})`);
	}
	if (hasNotes && body.notes !== null && typeof body.notes !== 'string') {
		throw error(400, 'notes must be a string or null');
	}
	if (typeof body.notes === 'string' && body.notes.trim().length > MAX_LIST_NOTES_LEN) {
		throw error(400, `notes too long (max ${MAX_LIST_NOTES_LEN})`);
	}

	try {
		let currentName = params.name;
		let renamed = false;
		let updatedCount = 0;

		if (hasNewName) {
			const res = await renameList(currentName, body.newName as string);
			renamed = res.name !== currentName;
			currentName = res.name;
			updatedCount = res.updatedCount;
		} else {
			await assertListExists(currentName);
		}

		if (hasIcon) {
			await setListIcon(currentName, (body.icon as string | null) ?? null);
		}

		if (hasNotes) {
			const verdict = validateListName(currentName);
			if (!verdict.ok) {
				throw new ListValidationError(
					verdict.reason === 'empty'
						? 'list name cannot be empty'
						: LIST_NAME_REJECTION_MESSAGE[verdict.reason]
				);
			}
			const trimmedNotes =
				typeof body.notes === 'string' && body.notes.trim().length > 0
					? body.notes.trim()
					: null;
			await setListMetadata(verdict.name, { notes: trimmedNotes });
		}

		return json({ ok: true, name: currentName, renamed, updatedCount });
	} catch (e) {
		if (e instanceof ListValidationError) throw error(400, e.message);
		if (e instanceof ListCollisionError) throw error(409, e.message);
		if (e instanceof ListNotFoundError) throw error(404, e.message);
		const msg = e instanceof Error ? e.message : String(e);
		log.error('Update list failed', { list: params.name, error: msg });
		throw error(500, msg);
	}
};

export const DELETE: RequestHandler = async ({ params }) => {
	try {
		const result = await deleteList(params.name);
		return json({ ok: true, ...result });
	} catch (e) {
		if (e instanceof ListNotFoundError) throw error(404, e.message);
		const msg = e instanceof Error ? e.message : String(e);
		log.error('Delete list failed', { list: params.name, error: msg });
		throw error(500, 'Failed to delete list');
	}
};
