<script lang="ts">
	import { connectivity, OFFLINE_WRITE_MESSAGE } from '$lib/connectivity.svelte';

	export type ListModalMode = 'rename' | 'icon' | 'delete' | null;

	type Props = {
		mode: ListModalMode;
		listName: string;
		currentIcon: string | null;
		restaurantCount: number;
		onRenamed?: (newName: string) => void;
		onIconSaved?: (icon: string | null) => void;
		onDeleted?: () => void;
		onClose?: () => void;
	};

	const EMOJI_PALETTE = [
		'🍜', '🍕', '🍣', '🥟', '🌮', '🍔', '🥗', '🍝',
		'🍷', '🍸', '☕️', '🥐', '🎉', '❤️', '⭐️', '💸'
	];

	let {
		mode,
		listName,
		currentIcon,
		restaurantCount,
		onRenamed,
		onIconSaved,
		onDeleted,
		onClose
	}: Props = $props();

	let renameInput = $state('');
	let iconInput = $state('');
	let saving = $state(false);
	let err = $state<string | null>(null);
	let lastMode = $state<ListModalMode>(null);

	$effect(() => {
		if (mode === lastMode) return;
		lastMode = mode;
		if (mode === 'rename') {
			renameInput = listName;
			err = null;
			saving = false;
		} else if (mode === 'icon') {
			iconInput = currentIcon ?? '';
			err = null;
			saving = false;
		} else if (mode === 'delete') {
			err = null;
			saving = false;
		}
	});

	async function parseError(res: Response): Promise<string> {
		const text = await res.text().catch(() => '');
		try {
			const parsed = JSON.parse(text) as { message?: string };
			if (parsed?.message) return parsed.message;
		} catch {
			// plain text response
		}
		return text || `Failed: ${res.status}`;
	}

	async function submitRename() {
		if (!connectivity.online) {
			err = OFFLINE_WRITE_MESSAGE;
			return;
		}
		const trimmed = renameInput.trim();
		if (!trimmed) {
			err = 'List name cannot be empty';
			return;
		}
		if (trimmed === listName) {
			onClose?.();
			return;
		}
		saving = true;
		err = null;
		try {
			const res = await fetch(`/api/lists/${encodeURIComponent(listName)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ newName: trimmed })
			});
			if (!res.ok) {
				err = await parseError(res);
				saving = false;
				return;
			}
			const body = (await res.json()) as { name?: string };
			onRenamed?.(body.name ?? trimmed);
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
			saving = false;
		}
	}

	async function submitIcon(nextIcon: string | null) {
		if (!connectivity.online) {
			err = OFFLINE_WRITE_MESSAGE;
			return;
		}
		saving = true;
		err = null;
		try {
			const cleaned = nextIcon && nextIcon.trim().length > 0 ? nextIcon.trim() : null;
			const res = await fetch(`/api/lists/${encodeURIComponent(listName)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ icon: cleaned })
			});
			if (!res.ok) {
				err = await parseError(res);
				saving = false;
				return;
			}
			onIconSaved?.(cleaned);
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
			saving = false;
		}
	}

	async function submitDelete() {
		if (!connectivity.online) {
			err = OFFLINE_WRITE_MESSAGE;
			return;
		}
		saving = true;
		err = null;
		try {
			const res = await fetch(`/api/lists/${encodeURIComponent(listName)}`, {
				method: 'DELETE'
			});
			if (!res.ok) {
				err = await parseError(res);
				saving = false;
				return;
			}
			onDeleted?.();
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
			saving = false;
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape' && mode && !saving) {
			onClose?.();
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

{#if mode}
	<div
		class="fixed inset-0 z-40 flex flex-col justify-end bg-overlay sm:items-center sm:justify-center sm:p-4"
		role="dialog"
		aria-modal="true"
		aria-labelledby="list-manage-modal-title"
	>
		<button
			type="button"
			class="absolute inset-0 -z-10 h-full w-full cursor-default"
			aria-label="Close"
			disabled={saving}
			onclick={() => onClose?.()}
		></button>

		<section
			class="w-full rounded-t-3xl border-t border-line bg-panel p-5 pb-8 sm:max-w-md sm:rounded-3xl sm:border sm:pb-5"
		>
			{#if mode === 'rename'}
				<header class="mb-3 flex items-center justify-between gap-3">
					<h2 id="list-manage-modal-title" class="text-base font-semibold text-primary">
						Rename list
					</h2>
					<button
						type="button"
						onclick={() => onClose?.()}
						disabled={saving}
						class="text-xs text-secondary disabled:opacity-50"
					>
						Cancel
					</button>
				</header>

				<label for="rename-list-input" class="sr-only">New list name</label>
				<!-- svelte-ignore a11y_autofocus — single input dialog -->
				<input
					id="rename-list-input"
					type="text"
					bind:value={renameInput}
					maxlength="60"
					autofocus
					placeholder="List name"
					class="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-primary placeholder:text-tertiary focus:border-accent/60 focus:ring-2 focus:ring-accent-ring/30 focus:outline-none"
					onkeydown={(e) => {
						if (e.key === 'Enter') {
							e.preventDefault();
							void submitRename();
						}
					}}
				/>
				<p class="mt-2 text-xs text-tertiary">
					Updates the list name on every restaurant in it and renames the list file.
				</p>

				{#if err}
					<p class="mt-2 text-xs text-danger">{err}</p>
				{/if}

				<button
					type="button"
					onclick={submitRename}
					disabled={saving || renameInput.trim().length === 0 || !connectivity.online}
					class="mt-4 w-full rounded-2xl bg-accent px-5 py-3 text-center text-sm font-medium text-on-accent disabled:opacity-50"
				>
					{saving ? 'Renaming…' : 'Rename'}
				</button>
			{:else if mode === 'icon'}
				<header class="mb-3 flex items-center justify-between gap-3">
					<h2 id="list-manage-modal-title" class="text-base font-semibold text-primary">
						List icon
					</h2>
					<button
						type="button"
						onclick={() => onClose?.()}
						disabled={saving}
						class="text-xs text-secondary disabled:opacity-50"
					>
						Cancel
					</button>
				</header>

				<div class="grid grid-cols-8 gap-1.5">
					{#each EMOJI_PALETTE as emoji (emoji)}
						<button
							type="button"
							onclick={() => (iconInput = emoji)}
							disabled={saving}
							aria-label={`Select ${emoji}`}
							class="flex h-10 items-center justify-center rounded-xl border text-lg transition-colors {iconInput.trim() ===
							emoji
								? 'border-accent bg-accent-soft'
								: 'border-line bg-panel-2/60 hover:border-line-strong'}"
						>
							{emoji}
						</button>
					{/each}
				</div>

				<div class="mt-3 flex gap-2">
					<label for="list-icon-input" class="sr-only">Custom icon</label>
					<input
						id="list-icon-input"
						type="text"
						bind:value={iconInput}
						maxlength="16"
						placeholder="Custom emoji…"
						class="min-w-0 flex-1 rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-primary placeholder:text-tertiary focus:border-accent/60 focus:ring-2 focus:ring-accent-ring/30 focus:outline-none"
						onkeydown={(e) => {
							if (e.key === 'Enter') {
								e.preventDefault();
								void submitIcon(iconInput);
							}
						}}
					/>
					<button
						type="button"
						onclick={() => submitIcon(null)}
						disabled={saving || !connectivity.online}
						class="rounded-xl border border-line bg-panel-2 px-3 py-2 text-xs font-medium text-secondary hover:border-line-strong disabled:opacity-50"
					>
						Clear
					</button>
				</div>

				<p class="mt-2 text-xs text-tertiary">
					Shown beside “{listName}” in Lists and stored in the list file.
				</p>

				{#if err}
					<p class="mt-2 text-xs text-danger">{err}</p>
				{/if}

				<button
					type="button"
					onclick={() => submitIcon(iconInput)}
					disabled={saving || !connectivity.online}
					class="mt-4 w-full rounded-2xl bg-accent px-5 py-3 text-center text-sm font-medium text-on-accent disabled:opacity-50"
				>
					{saving ? 'Saving…' : 'Save icon'}
				</button>
			{:else if mode === 'delete'}
				<header class="mb-3 flex items-center justify-between gap-3">
					<h2 id="list-manage-modal-title" class="text-base font-semibold text-primary">
						Delete “{listName}”?
					</h2>
					<button
						type="button"
						onclick={() => onClose?.()}
						disabled={saving}
						class="text-xs text-secondary disabled:opacity-50"
					>
						Cancel
					</button>
				</header>

				<p class="text-sm text-secondary">
					Removes this list from
					{restaurantCount === 0
						? 'your vault'
						: restaurantCount === 1
							? '1 restaurant'
							: `${restaurantCount} restaurants`}
					and deletes the list file.
				</p>
				<p class="mt-2 rounded-xl border border-line bg-panel-2/60 px-3 py-2 text-xs text-primary">
					No restaurants are deleted — only the list label is removed.
				</p>

				{#if err}
					<p class="mt-3 text-xs text-danger">{err}</p>
				{/if}

				<div class="mt-4 flex gap-2">
					<button
						type="button"
						onclick={() => onClose?.()}
						disabled={saving}
						class="flex-1 rounded-2xl border border-line bg-panel-2 px-4 py-3 text-center text-sm font-medium text-secondary disabled:opacity-50"
					>
						Cancel
					</button>
					<button
						type="button"
						onclick={submitDelete}
						disabled={saving || !connectivity.online}
						class="flex-1 rounded-2xl bg-danger px-4 py-3 text-center text-sm font-medium text-white disabled:opacity-50"
					>
						{saving ? 'Deleting…' : 'Delete list'}
					</button>
				</div>
			{/if}
		</section>
	</div>
{/if}
