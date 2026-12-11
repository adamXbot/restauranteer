<script lang="ts">
	import { connectivity, OFFLINE_WRITE_MESSAGE } from '$lib/connectivity.svelte';

	type Props = {
		restaurantUuid: string;
		restaurantName: string;
		filename: string;
		attachmentCount: number;
		duplicateCount?: number;
		lists: string[];
		onDeleted?: () => void;
		onClose?: () => void;
	};

	let {
		restaurantUuid,
		restaurantName,
		filename,
		attachmentCount,
		duplicateCount = 0,
		lists,
		onDeleted,
		onClose
	}: Props = $props();

	let deleting = $state(false);
	let err = $state<string | null>(null);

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

	async function confirmDelete() {
		if (!connectivity.online) {
			err = OFFLINE_WRITE_MESSAGE;
			return;
		}
		deleting = true;
		err = null;
		try {
			const res = await fetch(`/api/restaurants/${encodeURIComponent(restaurantUuid)}`, {
				method: 'DELETE'
			});
			if (!res.ok) {
				err = await parseError(res);
				deleting = false;
				return;
			}
			onDeleted?.();
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
			deleting = false;
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape' && !deleting) {
			onClose?.();
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<div
	class="fixed inset-0 z-40 flex flex-col justify-end bg-overlay sm:items-center sm:justify-center sm:p-4"
	role="dialog"
	aria-modal="true"
	aria-labelledby="delete-restaurant-title"
>
	<button
		type="button"
		class="absolute inset-0 -z-10 h-full w-full cursor-default"
		aria-label="Close"
		disabled={deleting}
		onclick={() => onClose?.()}
	></button>

	<section
		class="w-full rounded-t-3xl border-t border-line bg-panel p-5 pb-8 sm:max-w-md sm:rounded-3xl sm:border sm:pb-5"
	>
		<header class="mb-3 flex items-center justify-between gap-3">
			<h2 id="delete-restaurant-title" class="text-base font-semibold text-primary">
				Delete “{restaurantName}”?
			</h2>
			<button
				type="button"
				onclick={() => onClose?.()}
				disabled={deleting}
				class="text-xs text-secondary disabled:opacity-50"
			>
				Cancel
			</button>
		</header>

		<p class="text-sm text-secondary">
			This permanently removes the restaurant from your vault and cannot be undone.
		</p>

		<ul class="mt-3 space-y-1.5 rounded-xl border border-line bg-panel-2/60 p-3 text-xs text-secondary">
			<li class="flex items-baseline gap-2">
				<span class="shrink-0 text-tertiary">Note:</span>
				<span class="min-w-0 break-all font-mono text-primary">{filename}</span>
			</li>
			{#if attachmentCount > 0}
				<li class="flex items-baseline gap-2">
					<span class="shrink-0 text-tertiary">Attachments:</span>
					<span class="text-primary">
						{attachmentCount}
						{attachmentCount === 1 ? 'file' : 'files'} (photos &amp; thumbnails)
					</span>
				</li>
			{/if}
			{#if duplicateCount > 0}
				<li class="flex items-baseline gap-2">
					<span class="shrink-0 text-tertiary">Duplicates:</span>
					<span class="text-primary">
						{duplicateCount} duplicate {duplicateCount === 1 ? 'copy' : 'copies'} sharing this ID
					</span>
				</li>
			{/if}
			{#if lists.length > 0}
				<li class="flex items-baseline gap-2">
					<span class="shrink-0 text-tertiary">Lists:</span>
					<span class="text-primary">Removed from {lists.join(', ')}</span>
				</li>
			{/if}
		</ul>

		{#if err}
			<p class="mt-3 text-xs text-danger">{err}</p>
		{/if}

		<div class="mt-4 flex gap-2">
			<button
				type="button"
				onclick={() => onClose?.()}
				disabled={deleting}
				class="flex-1 rounded-2xl border border-line bg-panel-2 px-4 py-3 text-center text-sm font-medium text-secondary disabled:opacity-50"
			>
				Cancel
			</button>
			<button
				type="button"
				onclick={confirmDelete}
				disabled={deleting || !connectivity.online}
				class="flex-1 rounded-2xl bg-danger px-4 py-3 text-center text-sm font-medium text-white disabled:opacity-50"
			>
				{deleting ? 'Deleting…' : 'Delete'}
			</button>
		</div>
	</section>
</div>
