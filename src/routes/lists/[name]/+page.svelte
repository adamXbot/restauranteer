<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import type { PageData } from './$types';
	import BackLink from '$lib/components/BackLink.svelte';
	import CopyMarkdownButton from '$lib/components/CopyMarkdownButton.svelte';
	import ListMemberPicker from '$lib/components/ListMemberPicker.svelte';
	import ListManageModals, { type ListModalMode } from '$lib/components/ListManageModals.svelte';
	import { connectivity, OFFLINE_WRITE_MESSAGE } from '$lib/connectivity.svelte';

	let { data }: { data: PageData } = $props();

	async function fetchBundle(): Promise<string> {
		const res = await fetch(`/api/lists/${encodeURIComponent(data.name)}/bundle`);
		if (!res.ok) throw new Error(`Failed to bundle list (${res.status})`);
		return await res.text();
	}

	type AddResult = { url: string; status: 'added' | 'skipped' | 'error'; reason?: string };

	let showPicker = $state(false);
	let showAddUrl = $state(false);
	let manageMode = $state<ListModalMode>(null);

	let pasteText = $state('');
	let adding = $state(false);
	let addResults = $state<AddResult[]>([]);

	let removingUuid = $state<string | null>(null);
	let removeErr = $state<string | null>(null);

	const memberUuids = $derived(data.restaurants.map((r) => r.uuid));

	async function importUrls() {
		const urls = pasteText
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter((s) => /^https?:\/\//i.test(s));
		if (urls.length === 0) return;

		adding = true;
		addResults = [];
		try {
			for (const url of urls) {
				try {
					const res = await fetch('/api/import', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ url, add_to_list: data.name, force_new: true })
					});
					if (!res.ok) {
						addResults = [
							...addResults,
							{ url, status: 'error', reason: (await res.text()) || `HTTP ${res.status}` }
						];
						continue;
					}
					const body = (await res.json()) as { type: string };
					if (body.type === 'candidates') {
						addResults = [
							...addResults,
							{ url, status: 'skipped', reason: 'Multiple vault matches — add manually' }
						];
					} else if (body.type === 'list_preview') {
						addResults = [
							...addResults,
							{ url, status: 'skipped', reason: 'Looks like a list URL, not a single place' }
						];
					} else {
						addResults = [...addResults, { url, status: 'added' }];
					}
				} catch (e) {
					addResults = [
						...addResults,
						{ url, status: 'error', reason: String(e instanceof Error ? e.message : e) }
					];
				}
			}
			if (addResults.some((r) => r.status === 'added')) {
				pasteText = '';
				await invalidateAll();
			}
		} finally {
			adding = false;
		}
	}

	async function removeFromList(uuid: string) {
		if (!connectivity.online) {
			removeErr = OFFLINE_WRITE_MESSAGE;
			return;
		}
		removingUuid = uuid;
		removeErr = null;
		try {
			const res = await fetch(
				`/api/lists/${encodeURIComponent(data.name)}/restaurants?uuid=${encodeURIComponent(uuid)}`,
				{ method: 'DELETE' }
			);
			if (!res.ok) {
				const text = await res.text().catch(() => '');
				try {
					const parsed = JSON.parse(text) as { message?: string };
					removeErr = parsed.message || text || `Failed: ${res.status}`;
				} catch {
					removeErr = text || `Failed: ${res.status}`;
				}
				return;
			}
			await invalidateAll();
		} catch (e) {
			removeErr = e instanceof Error ? e.message : String(e);
		} finally {
			removingUuid = null;
		}
	}
</script>

<header class="px-5 pt-6 pb-3">
	<BackLink href="/lists" label="All lists" />
	<div class="mt-2 flex items-start justify-between gap-3">
		<h1 class="min-w-0 break-words text-2xl font-semibold text-primary">
			{#if data.meta?.icon}<span class="mr-1.5" aria-hidden="true">{data.meta.icon}</span>{/if}{data.name}
		</h1>
		<CopyMarkdownButton
			text={null}
			fetch={fetchBundle}
			title={`${data.name} (restauranteer list)`}
			label="Copy markdown"
		/>
	</div>
	<p class="mt-1 text-sm text-secondary">
		{data.restaurants.length}
		{data.restaurants.length === 1 ? 'restaurant' : 'restaurants'}
	</p>
	{#if data.meta?.notes}
		<p class="mt-2 text-sm text-secondary">{data.meta.notes}</p>
	{/if}
	{#if data.meta?.source_url}
		<a
			href={data.meta.source_url}
			target="_blank"
			rel="noopener noreferrer"
			class="mt-1 inline-block text-[11px] text-tertiary underline decoration-line-strong underline-offset-2"
		>
			Imported from Google Maps ↗
		</a>
	{/if}

	<div class="mt-3 flex flex-wrap items-center gap-2">
		<button
			type="button"
			onclick={() => (manageMode = 'rename')}
			class="rounded-xl border border-line bg-panel/60 px-3 py-1.5 text-xs font-medium text-secondary hover:border-line-strong hover:text-primary"
		>
			Rename
		</button>
		<button
			type="button"
			onclick={() => (manageMode = 'icon')}
			class="rounded-xl border border-line bg-panel/60 px-3 py-1.5 text-xs font-medium text-secondary hover:border-line-strong hover:text-primary"
		>
			{data.meta?.icon ? `Icon ${data.meta.icon}` : 'Icon'}
		</button>
		<button
			type="button"
			onclick={() => (manageMode = 'delete')}
			class="rounded-xl border border-danger/40 bg-danger/10 px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger/15"
		>
			Delete list
		</button>
	</div>
</header>

<section class="space-y-2 px-5">
	<div class="flex flex-wrap gap-2">
		<button
			type="button"
			onclick={() => (showPicker = true)}
			class="flex-1 rounded-xl bg-accent px-4 py-2.5 text-center text-sm font-medium text-on-accent"
		>
			+ Pick from vault
		</button>
		<button
			type="button"
			onclick={() => (showAddUrl = !showAddUrl)}
			aria-expanded={showAddUrl}
			class="rounded-xl border border-line bg-panel/60 px-3.5 py-2.5 text-xs font-medium text-secondary hover:border-line-strong hover:text-primary"
		>
			{showAddUrl ? '− Hide URL' : '+ Add by URL'}
		</button>
	</div>

	{#if showAddUrl}
		<div class="rounded-2xl border border-line bg-panel/40 p-3">
			<p class="text-xs font-medium text-secondary">Add by URL</p>
			<p class="mt-0.5 text-[11px] text-tertiary">
				Google Maps, Apple Maps, review links, and articles.
			</p>
			<textarea
				bind:value={pasteText}
				rows="4"
				placeholder="https://maps.app.goo.gl/…&#10;https://maps.apple.com/…&#10;https://www.broadsheet.com.au/…"
				class="mt-2 w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-primary placeholder:text-tertiary focus:border-accent/60 focus:ring-2 focus:ring-accent-ring/30 focus:outline-none"
				autocomplete="off"
				autocapitalize="off"
				spellcheck="false"
			></textarea>
			<button
				type="button"
				onclick={importUrls}
				disabled={adding || pasteText.trim().length === 0}
				class="mt-2 w-full rounded-xl bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50"
			>
				{adding ? 'Adding…' : 'Add to list'}
			</button>
			{#if addResults.length > 0}
				<ul class="mt-3 space-y-1 text-[11px]">
					{#each addResults as r (r.url)}
						<li class="flex gap-2">
							<span
								class="shrink-0"
								class:text-success={r.status === 'added'}
								class:text-warning={r.status === 'skipped'}
								class:text-danger={r.status === 'error'}
							>
								{r.status === 'added' ? '✓' : r.status === 'skipped' ? '·' : '✕'}
							</span>
							<span class="min-w-0 flex-1 break-all text-secondary">
								{r.url}{#if r.reason}<span class="text-tertiary"> — {r.reason}</span>{/if}
							</span>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}

	{#if removeErr}
		<p class="text-xs text-danger">{removeErr}</p>
	{/if}
</section>

<section class="grid gap-3 px-5 pt-3 pb-10">
	{#if data.restaurants.length === 0}
		<div class="rounded-2xl border border-dashed border-line-strong bg-panel/30 p-6">
			<h2 class="text-base font-medium text-primary">No restaurants yet</h2>
			<p class="mt-1 text-sm text-secondary">
				Pick restaurants from your vault or paste a Maps/article URL.
			</p>
			<div class="mt-4 flex flex-wrap gap-2">
				<button
					type="button"
					onclick={() => (showPicker = true)}
					class="inline-flex rounded-xl bg-accent px-4 py-2 text-sm font-medium text-on-accent"
				>
					+ Pick from vault
				</button>
				<button
					type="button"
					onclick={() => (showAddUrl = true)}
					class="inline-flex rounded-xl border border-line bg-panel/60 px-4 py-2 text-sm font-medium text-secondary"
				>
					Add by URL
				</button>
			</div>
		</div>
	{:else}
		{#each data.restaurants as r (r.uuid)}
			<div class="flex min-w-0 items-center gap-2 rounded-2xl border border-line bg-panel/50 p-4">
				<a href={`/restaurant/${r.uuid}`} class="block min-w-0 flex-1">
					<div class="flex items-start justify-between gap-3">
						<div class="min-w-0 flex-1">
							<h2 class="truncate text-base font-medium text-primary">{r.name}</h2>
							{#if r.suburb || r.address}
								<p class="mt-0.5 truncate text-xs text-secondary">{r.suburb ?? r.address}</p>
							{/if}
							{#if r.listNote}
								<p class="mt-2 line-clamp-2 text-xs text-secondary">{r.listNote}</p>
							{/if}
						</div>
						{#if r.rating != null}
							<span class="shrink-0 text-sm text-rating">★ {r.rating}</span>
						{/if}
					</div>
				</a>
				<button
					type="button"
					onclick={() => removeFromList(r.uuid)}
					disabled={removingUuid === r.uuid || !connectivity.online}
					title={`Remove ${r.name} from ${data.name}`}
					aria-label={`Remove ${r.name} from ${data.name}`}
					class="shrink-0 rounded-xl border border-line bg-panel-2/60 px-2.5 py-1.5 text-xs text-tertiary hover:border-danger/40 hover:text-danger disabled:opacity-50"
				>
					{removingUuid === r.uuid ? '…' : 'Remove'}
				</button>
			</div>
		{/each}
	{/if}
</section>

{#if showPicker}
	<ListMemberPicker
		listName={data.name}
		vaultRestaurants={data.vaultRestaurants}
		{memberUuids}
		onChanged={() => void invalidateAll()}
		onClose={() => (showPicker = false)}
	/>
{/if}

<ListManageModals
	mode={manageMode}
	listName={data.name}
	currentIcon={data.meta?.icon ?? null}
	restaurantCount={data.restaurants.length}
	onRenamed={(newName) => {
		manageMode = null;
		void goto(`/lists/${encodeURIComponent(newName)}`, {
			replaceState: true,
			invalidateAll: true
		});
	}}
	onIconSaved={() => {
		manageMode = null;
		void invalidateAll();
	}}
	onDeleted={() => {
		manageMode = null;
		void goto('/lists', { invalidateAll: true });
	}}
	onClose={() => (manageMode = null)}
/>
