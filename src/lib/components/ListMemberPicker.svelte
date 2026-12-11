<script lang="ts">
	import { connectivity, OFFLINE_WRITE_MESSAGE } from '$lib/connectivity.svelte';

	export type PickerRestaurant = {
		uuid: string;
		name: string;
		suburb: string | null;
		address: string | null;
		rating: number | null;
		cuisine: string[];
		tags: string[];
	};

	type Props = {
		listName: string;
		vaultRestaurants: PickerRestaurant[];
		memberUuids: string[];
		onChanged?: () => void;
		onClose?: () => void;
	};

	let { listName, vaultRestaurants, memberUuids, onChanged, onClose }: Props = $props();

	let query = $state('');
	let note = $state('');
	// Optimistic mirror of member UUIDs so rapid multi-picking updates immediately.
	// svelte-ignore state_referenced_locally
	let localMembers = $state(new Set<string>(memberUuids));
	let busyUuids = $state(new Set<string>());
	let err = $state<string | null>(null);

	$effect(() => {
		localMembers = new Set(memberUuids);
	});

	const sortedVault = $derived(
		[...vaultRestaurants].sort((a, b) =>
			a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
		)
	);

	const filtered = $derived.by(() => {
		const trimmed = query.trim().toLowerCase();
		if (!trimmed) return sortedVault;
		const tokens = trimmed.split(/\s+/).filter(Boolean);
		return sortedVault.filter((r) => {
			const haystack = [
				r.name,
				r.suburb ?? '',
				r.address ?? '',
				...r.cuisine,
				...r.tags
			]
				.join(' ')
				.toLowerCase();
			return tokens.every((tok) => haystack.includes(tok));
		});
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

	async function toggleMember(r: PickerRestaurant) {
		if (!connectivity.online) {
			err = OFFLINE_WRITE_MESSAGE;
			return;
		}
		if (busyUuids.has(r.uuid)) return;

		const isMember = localMembers.has(r.uuid);
		const nextBusy = new Set(busyUuids);
		nextBusy.add(r.uuid);
		busyUuids = nextBusy;
		err = null;

		try {
			const encodedList = encodeURIComponent(listName);
			if (isMember) {
				const res = await fetch(
					`/api/lists/${encodedList}/restaurants?uuid=${encodeURIComponent(r.uuid)}`,
					{ method: 'DELETE' }
				);
				if (!res.ok) {
					err = await parseError(res);
					return;
				}
				const next = new Set(localMembers);
				next.delete(r.uuid);
				localMembers = next;
			} else {
				const trimmedNote = note.trim();
				const payload: { uuid: string; note?: string } = { uuid: r.uuid };
				if (trimmedNote) payload.note = trimmedNote;
				const res = await fetch(`/api/lists/${encodedList}/restaurants`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(payload)
				});
				if (!res.ok) {
					err = await parseError(res);
					return;
				}
				const next = new Set(localMembers);
				next.add(r.uuid);
				localMembers = next;
			}
			onChanged?.();
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			const nextBusy = new Set(busyUuids);
			nextBusy.delete(r.uuid);
			busyUuids = nextBusy;
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape' && busyUuids.size === 0) {
			onClose?.();
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<div
	class="fixed inset-0 z-40 flex flex-col justify-end bg-overlay sm:items-center sm:justify-center sm:p-4"
	role="dialog"
	aria-modal="true"
	aria-labelledby="list-member-picker-title"
>
	<button
		type="button"
		class="absolute inset-0 -z-10 h-full w-full cursor-default"
		aria-label="Close"
		disabled={busyUuids.size > 0}
		onclick={() => onClose?.()}
	></button>

	<section
		class="flex max-h-[85vh] w-full flex-col rounded-t-3xl border-t border-line bg-panel p-5 pb-6 sm:max-w-lg sm:rounded-3xl sm:border"
	>
		<header class="mb-3 flex items-center justify-between gap-3">
			<div class="min-w-0">
				<h2 id="list-member-picker-title" class="truncate text-base font-semibold text-primary">
					Add to {listName}
				</h2>
				<p class="text-xs text-tertiary">
					{localMembers.size}
					{localMembers.size === 1 ? 'restaurant' : 'restaurants'} in list
				</p>
			</div>
			<button
				type="button"
				onclick={() => onClose?.()}
				disabled={busyUuids.size > 0}
				class="shrink-0 rounded-xl bg-accent px-3.5 py-1.5 text-xs font-medium text-on-accent disabled:opacity-50"
			>
				Done
			</button>
		</header>

		<div class="space-y-2">
			<label for="picker-vault-search" class="sr-only">Filter vault restaurants</label>
			<!-- svelte-ignore a11y_autofocus — primary filter field in modal -->
			<input
				id="picker-vault-search"
				type="search"
				bind:value={query}
				autofocus
				placeholder="Filter by name, suburb, cuisine, or tag…"
				autocomplete="off"
				autocorrect="off"
				autocapitalize="off"
				spellcheck="false"
				class="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-primary placeholder:text-tertiary focus:border-accent/60 focus:ring-2 focus:ring-accent-ring/30 focus:outline-none"
			/>

			<label for="picker-list-note" class="sr-only">Optional note for newly added restaurants</label>
			<input
				id="picker-list-note"
				type="text"
				bind:value={note}
				maxlength="1000"
				placeholder="Optional note when adding (e.g. Great patio)…"
				class="w-full rounded-xl border border-line bg-canvas px-3 py-1.5 text-xs text-primary placeholder:text-tertiary focus:border-accent/60 focus:ring-2 focus:ring-accent-ring/30 focus:outline-none"
			/>
		</div>

		{#if err}
			<p class="mt-2 text-xs text-danger">{err}</p>
		{/if}

		<div class="mt-3 min-h-0 flex-1 overflow-y-auto">
			{#if sortedVault.length === 0}
				<div class="rounded-2xl border border-dashed border-line-strong bg-panel-2/30 p-6 text-center">
					<p class="text-sm font-medium text-primary">Your vault is empty</p>
					<p class="mt-1 text-xs text-tertiary">Add a restaurant to your vault first.</p>
				</div>
			{:else if filtered.length === 0}
				<div class="rounded-2xl border border-dashed border-line bg-panel-2/20 p-5 text-center">
					<p class="text-xs text-tertiary">No restaurants match “{query.trim()}”.</p>
				</div>
			{:else}
				<ul class="space-y-1.5">
					{#each filtered as r (r.uuid)}
						{@const isMember = localMembers.has(r.uuid)}
						{@const isBusy = busyUuids.has(r.uuid)}
						<li>
							<button
								type="button"
								onclick={() => toggleMember(r)}
								disabled={isBusy || !connectivity.online}
								aria-pressed={isMember}
								class="flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors disabled:opacity-50 {isMember
									? 'border-success/40 bg-success/5'
									: 'border-line bg-panel-2/40 hover:border-line-strong'}"
							>
								<div class="min-w-0 flex-1">
									<div class="flex items-baseline gap-2">
										<span class="truncate text-sm font-medium text-primary">{r.name}</span>
										{#if r.rating != null}
											<span class="shrink-0 text-xs text-rating">★ {r.rating}</span>
										{/if}
									</div>
									{#if r.suburb || r.address}
										<p class="mt-0.5 truncate text-xs text-tertiary">
											{r.suburb ?? r.address}
										</p>
									{/if}
									{#if r.cuisine.length > 0 || r.tags.length > 0}
										<p class="mt-0.5 truncate text-[11px] text-tertiary">
											{[...r.cuisine.slice(0, 2), ...r.tags.slice(0, 2).map((t) => `#${t}`)].join(' · ')}
										</p>
									{/if}
								</div>
								<span
									class="shrink-0 rounded-full px-2.5 py-1 text-xs font-medium {isMember
										? 'border border-success/40 bg-success/15 text-success'
										: 'border border-line-strong bg-panel-2 text-secondary'}"
								>
									{#if isBusy}
										…
									{:else if isMember}
										✓ In list
									{:else}
										+ Add
									{/if}
								</span>
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		</div>

		<footer class="mt-3 border-t border-line pt-3">
			<button
				type="button"
				onclick={() => onClose?.()}
				disabled={busyUuids.size > 0}
				class="w-full rounded-2xl bg-accent px-5 py-2.5 text-center text-sm font-medium text-on-accent disabled:opacity-50"
			>
				Done
			</button>
		</footer>
	</section>
</div>
