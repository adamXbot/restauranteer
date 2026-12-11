<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import type { PageData } from './$types';
	import PhotoCarousel from '$lib/components/PhotoCarousel.svelte';
	import PhotoGrid from '$lib/components/PhotoGrid.svelte';
	import ActionRow from '$lib/components/ActionRow.svelte';
	import ReviewList from '$lib/components/ReviewList.svelte';
	import HoursList from '$lib/components/HoursList.svelte';
	import ListPicker from '$lib/components/ListPicker.svelte';
	import TagEditor from '$lib/components/TagEditor.svelte';
	import LinkArticleSheet from '$lib/components/LinkArticleSheet.svelte';
	import EnrichLocationSheet from '$lib/components/EnrichLocationSheet.svelte';
	import type { EnrichField } from '$lib/components/ActionRow.svelte';
	import EditNameSheet from '$lib/components/EditNameSheet.svelte';
	import DeleteRestaurantModal from '$lib/components/DeleteRestaurantModal.svelte';
	import ShareButton from '$lib/components/ShareButton.svelte';
	import VisitShareSheet from '$lib/components/VisitShareSheet.svelte';
	import BackLink from '$lib/components/BackLink.svelte';
	import CopyMarkdownButton from '$lib/components/CopyMarkdownButton.svelte';
	import ReviewSummary from '$lib/components/ReviewSummary.svelte';
	import DisclosureSection from '$lib/components/DisclosureSection.svelte';
	import RestaurantNotesSheet from '$lib/components/RestaurantNotesSheet.svelte';
	import AttributeEditorSheet from '$lib/components/AttributeEditorSheet.svelte';
	import VisitArticle from '$lib/components/VisitArticle.svelte';
	import VisitTimeline from '$lib/components/VisitTimeline.svelte';

	let { data }: { data: PageData } = $props();

	// Opened from the map (on /near or /discover) → send Back there (its search is
	// preserved) rather than home.
	const fromParam = $derived(page.url.searchParams.get('from'));
	const backHref = $derived(
		fromParam === 'near' ? '/near' : fromParam === 'discover' ? '/discover' : '/'
	);

	type ArticleRef = {
		source: string;
		url: string;
		title: string;
		excerpt: string | null;
		fetched_at: string;
	};
	const SOURCE_LABEL: Record<string, string> = {
		broadsheet: 'Broadsheet',
		goodfood: 'Good Food',
		agfg: 'AGFG',
		applemaps: 'Apple Maps',
		timeout: 'Time Out',
		instagram: 'Instagram',
		tiktok: 'TikTok',
		reddit: 'Reddit',
		tripadvisor: 'TripAdvisor',
		youtube: 'YouTube',
		facebook: 'Facebook',
		yelp: 'Yelp',
		urbanlist: 'The Urban List',
		concreteplayground: 'Concrete Playground'
	};
	// Only adapter-based sources can be re-extracted from their original page;
	// generic links don't have a structured /api/sources/{src}/extract route.
	const REFRESHABLE_SOURCES = new Set(['broadsheet', 'goodfood', 'agfg', 'applemaps']);
	function sourceLabel(source: string): string {
		if (SOURCE_LABEL[source]) return SOURCE_LABEL[source];
		return source.charAt(0).toUpperCase() + source.slice(1);
	}

	const fm = $derived(data.frontmatter);
	const phone = $derived(data.place?.phone ?? (fm.phone as string | undefined) ?? null);
	const website = $derived(data.place?.website ?? (fm.website as string | undefined) ?? null);
	const address = $derived(data.place?.address ?? (fm.address as string | undefined) ?? null);
	const cuisine = $derived((fm.cuisine as string[] | undefined) ?? []);
	const photos = $derived(data.place?.photos ?? []);
	const reviews = $derived(data.place?.reviews ?? []);
	const hours = $derived(data.place?.weekday_descriptions ?? []);
	const articles = $derived((fm.articles as ArticleRef[] | undefined) ?? []);
	const googlePlaceId = $derived(
		(fm.place_ids as Record<string, string> | undefined)?.google ?? null
	);
	const hasExternalSources = $derived(articles.length > 0 || !!googlePlaceId);
	const sourceCount = $derived(articles.length + (googlePlaceId ? 1 : 0));
	const latestVisit = $derived(
		data.bodySections.visits.length > 0
			? data.bodySections.visits[data.bodySections.visits.length - 1]
			: null
	);
	const olderVisits = $derived(data.bodySections.visits.slice(0, -1).reverse());
	// Once a place passes ~5 visits, older ones fold into a compact timeline so a
	// regular's page never runs away. Below that they stay as full write-ups.
	const useTimeline = $derived(data.bodySections.visits.length > 5);
	const listNotes = $derived(
		data.listMemberships
			.filter((m) => data.lists.includes(m.list) && typeof m.notes === 'string' && m.notes.trim())
			.map((m) => ({ list: m.list, notes: m.notes as string }))
	);

	const anyDishPhotos = $derived(data.bodySections.visits.some((v) => v.hasDishPhotos));

	// Per-dish photos also appear in "Your photos", so default to compact
	// thumbnails (set in Settings); the toggle overrides per device and sticks.
	const DISH_PHOTOS_STORAGE_KEY = 'dishPhotosCollapsed';
	const DETAIL_LAYOUT_STORAGE_KEY = 'restauranteer.detailLayout';
	// svelte-ignore state_referenced_locally
	let dishPhotosCollapsed = $state(data.preferences.collapse_dish_photos);
	// Two-column on desktop by default; overridable per device in Settings.
	let detailLayout = $state<'two' | 'stacked'>('two');
	let targetVisitIndex = $state<number | null>(null);
	const targetIsOlderVisit = $derived(
		targetVisitIndex !== null && olderVisits.some((v) => v.index === targetVisitIndex)
	);
	onMount(() => {
		try {
			const saved = localStorage.getItem(DISH_PHOTOS_STORAGE_KEY);
			if (saved === 'true' || saved === 'false') dishPhotosCollapsed = saved === 'true';
		} catch {
			// fall back to the settings default
		}
		try {
			const dl = localStorage.getItem(DETAIL_LAYOUT_STORAGE_KEY);
			if (dl === 'two' || dl === 'stacked') detailLayout = dl;
		} catch {
			// ignore
		}
		const hashMatch = window.location.hash.match(/^#visit-(\d+)$/);
		if (hashMatch) {
			const idx = Number(hashMatch[1]);
			if (Number.isInteger(idx)) {
				targetVisitIndex = idx;
				requestAnimationFrame(() => {
					document.getElementById(`visit-${idx}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
				});
			}
		}
	});
	function setDishPhotosCollapsed(next: boolean) {
		dishPhotosCollapsed = next;
		try {
			localStorage.setItem(DISH_PHOTOS_STORAGE_KEY, String(next));
		} catch {
			// ignore
		}
	}

	type SharedVisit = (typeof data.bodySections.visits)[number];
	let sharingVisit = $state<SharedVisit | null>(null);
	let showAllSources = $state(false);
	let expandedSourceUrls = $state<Set<string>>(new Set());
	const visibleArticles = $derived(showAllSources ? articles : articles.slice(0, 2));

	let editingLists = $state(false);
	let editingTags = $state(false);
	let editingName = $state(false);
	let deletingRestaurant = $state(false);
	let editingNotes = $state(false);
	let editingAttributes = $state(false);

	const visibleAttributes = $derived(
		data.applicableAttributes
			.map((def) => {
				const v = data.attributeAnswers[def.id];
				return v === 'yes' || v === 'no' ? { def, value: v } : null;
			})
			.filter((x): x is { def: (typeof data.applicableAttributes)[number]; value: 'yes' | 'no' } => x !== null)
	);
	let linkingArticle = $state(false);
	let enrichingField = $state<EnrichField | null>(null);
	let refreshing = $state(false);
	let refreshingArticle = $state<string | null>(null);
	let deletingArticle = $state<string | null>(null);

	async function onSaved() {
		editingLists = false;
		editingTags = false;
		editingNotes = false;
		editingAttributes = false;
		await invalidateAll();
	}

	async function deleteArticle(url: string) {
		if (!confirm('Remove this source from the restaurant?')) return;
		deletingArticle = url;
		try {
			const res = await fetch(
				`/api/restaurants/${data.uuid}/articles?url=${encodeURIComponent(url)}`,
				{ method: 'DELETE' }
			);
			if (!res.ok) {
				alert(`Failed to remove source (${res.status})`);
				return;
			}
			await invalidateAll();
		} finally {
			deletingArticle = null;
		}
	}

	async function onNameSaved(result: { name: string; filePath: string }) {
		editingName = false;
		// Filename may have changed — but the UUID-keyed route stays the same.
		await invalidateAll();
		void result;
	}

	async function refreshAll() {
		refreshing = true;
		try {
			// Visiting the page with ?refresh=1 re-runs the server load with forceRefresh.
			await goto('?refresh=1', { invalidateAll: true });
			history.replaceState({}, '', window.location.pathname);
		} finally {
			refreshing = false;
		}
	}

	async function refreshArticle(url: string, source: string) {
		refreshingArticle = url;
		try {
			await fetch(`/api/sources/${source}/extract`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url, refresh: true })
			});
			await invalidateAll();
		} finally {
			refreshingArticle = null;
		}
	}

	function isExpandableInstagramSource(article: ArticleRef): boolean {
		return article.source === 'instagram' && (article.title.length > 180 || article.title.includes('\n'));
	}

	function toggleSourceText(url: string) {
		const next = new Set(expandedSourceUrls);
		if (next.has(url)) next.delete(url);
		else next.add(url);
		expandedSourceUrls = next;
	}

	function shortVisitDate(iso: string): string {
		const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
		if (!match) return iso;
		const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
		return `${months[Number(match[2]) - 1]} ${Number(match[3])}`;
	}
</script>

<header class="px-5 pt-6 pb-3 lg:px-8">
	<div class="flex items-start justify-between gap-2">
		<BackLink href={backHref} />
		<button
			type="button"
			onclick={refreshAll}
			disabled={refreshing}
			title="Re-fetch cached external data for this restaurant"
			class="rounded-lg border border-line bg-panel/60 px-2 py-1 text-xs text-secondary disabled:opacity-50"
		>
			{refreshing ? '↻ Refreshing…' : '↻ Refresh'}
		</button>
	</div>
	<div class="mt-3 flex items-start justify-between gap-4">
		<div class="min-w-0 flex-1">
			<h1 class="text-2xl font-semibold break-words text-primary lg:text-3xl">{data.name}</h1>
			{#if address}
				<p class="mt-1 text-sm text-secondary">{address}</p>
			{/if}
			{#if cuisine.length > 0}
				<div class="mt-2 flex flex-wrap gap-1">
					{#each cuisine as c (c)}
						<span class="rounded-full bg-panel-2 px-2 py-0.5 text-xs text-secondary">{c}</span>
					{/each}
				</div>
			{/if}
		</div>
		{#if data.preferences.show_review_summary && data.visitSummary.count > 0}
			<ReviewSummary summary={data.visitSummary} />
		{/if}
	</div>
</header>

<div
	class="px-5 pb-8 lg:px-8 {detailLayout === 'two'
		? 'lg:grid lg:grid-cols-[minmax(0,1fr)_336px] lg:items-start lg:gap-8'
		: ''}"
>
	<!-- MAIN — the story -->
	<div class="min-w-0 space-y-6">
		{#if data.userPhotos.length > 0}
			<section>
				<h2 class="text-sm font-medium tracking-wide text-secondary uppercase">Your photos</h2>
				<PhotoGrid paths={data.userPhotos} />
			</section>
		{/if}

		{#if photos.length > 0}
			<section><PhotoCarousel {photos} /></section>
		{/if}

		{#if latestVisit}
			<section id="latest-visit" class="md-body">
				<div class="flex items-center justify-between gap-2">
					<h2>Latest visit</h2>
					{#if anyDishPhotos}
						<button
							type="button"
							onclick={() => setDishPhotosCollapsed(!dishPhotosCollapsed)}
							class="shrink-0 rounded-full border border-line bg-panel/60 px-2.5 py-1 text-xs text-secondary"
						>
							{dishPhotosCollapsed ? 'Expand dish photos' : 'Collapse dish photos'}
						</button>
					{/if}
				</div>
				<div id={`visit-${latestVisit.index}`} class="mt-4 scroll-mt-4">
					<VisitArticle
						visit={latestVisit}
						uuid={data.uuid}
						{dishPhotosCollapsed}
						onShare={() => (sharingVisit = latestVisit)}
					/>
				</div>
			</section>
		{/if}

		{#if olderVisits.length > 0}
			<section>
				{#if useTimeline}
					<h2 class="mb-3 text-sm font-medium tracking-wide text-secondary uppercase">
						Earlier visits · {olderVisits.length}
					</h2>
					<VisitTimeline
						visits={olderVisits}
						uuid={data.uuid}
						{dishPhotosCollapsed}
						initialExpandedIndex={targetVisitIndex}
						onShare={(v) => (sharingVisit = v)}
					/>
				{:else}
					<DisclosureSection title="Past visits" meta={`${olderVisits.length} older`} defaultOpen={targetIsOlderVisit}>
						<div class="space-y-6">
							{#each olderVisits as v (v.id)}
								<div id={`visit-${v.index}`} class="scroll-mt-4">
									<VisitArticle
										visit={v}
										uuid={data.uuid}
										{dishPhotosCollapsed}
										onShare={() => (sharingVisit = v)}
									/>
								</div>
							{/each}
						</div>
					</DisclosureSection>
				{/if}
			</section>
		{/if}

		<section>
			<div class="flex items-center justify-between gap-2">
				<h2 class="text-sm font-medium tracking-wide text-secondary uppercase">Notes</h2>
				<button type="button" onclick={() => (editingNotes = true)} class="text-xs text-accent">
					{data.notes.markdown ? 'Edit' : 'Add'}
				</button>
			</div>
			{#if data.notes.html}
				<div class="md-body mt-2 rounded-xl border border-line bg-panel/40 p-3">
					{@html data.notes.html}
				</div>
			{:else}
				<p class="mt-1 text-xs text-tertiary">No notes yet.</p>
			{/if}
		</section>

		<section>
			<div class="flex items-center justify-between gap-2">
				<h2 class="text-sm font-medium tracking-wide text-secondary uppercase">Sources ({sourceCount})</h2>
				<div class="flex items-center gap-3">
					{#if hasExternalSources}
						<a
							href={`/restaurant/${data.uuid}/compare`}
							class="text-xs text-secondary hover:text-primary"
							title="Compare info across linked sources"
						>
							Compare
						</a>
					{/if}
					<button type="button" onclick={() => (linkingArticle = true)} class="text-xs text-accent">
						Add
					</button>
				</div>
			</div>
			{#if sourceCount === 0}
				<div class="mt-2 rounded-xl border border-dashed border-line-strong bg-panel/30 p-3">
					<p class="text-xs text-secondary">No sources linked.</p>
					<p class="mt-1 text-[11px] text-tertiary">
						Paste Google Maps, Apple Maps, review pages, articles, or social links.
					</p>
					<button
						type="button"
						onclick={() => (linkingArticle = true)}
						class="mt-3 rounded-xl bg-accent px-4 py-2 text-xs font-medium text-on-accent"
					>
						Add source
					</button>
				</div>
			{:else}
				<ul class="mt-2 space-y-2">
					{#if googlePlaceId}
						<li class="rounded-xl border border-line bg-panel/40 p-3">
							<div class="flex items-center justify-between gap-2">
								<span class="text-xs text-tertiary">Google Maps</span>
								{#if data.place?.google_maps_uri}
									<a
										href={data.place.google_maps_uri}
										target="_blank"
										rel="noopener noreferrer"
										class="text-xs text-accent underline decoration-line-strong underline-offset-2"
									>
										Open ↗
									</a>
								{/if}
							</div>
							<p class="mt-1 text-sm font-medium text-primary">Place details linked</p>
						</li>
					{/if}
					{#each visibleArticles as a (a.url)}
						{@const isExpandableInstagram = isExpandableInstagramSource(a)}
						{@const isSourceExpanded = expandedSourceUrls.has(a.url)}
						<li class="rounded-xl border border-line bg-panel/40 p-3">
							<div class="flex items-baseline justify-between gap-2">
								<span class="text-xs text-tertiary">{sourceLabel(a.source)}</span>
								<div class="flex items-center gap-3">
									{#if REFRESHABLE_SOURCES.has(a.source)}
										<button
											type="button"
											onclick={() => refreshArticle(a.url, a.source)}
											disabled={refreshingArticle === a.url}
											title="Re-fetch article from the source"
											class="text-xs text-tertiary hover:text-secondary disabled:opacity-50"
										>
											{refreshingArticle === a.url ? '↻…' : '↻'}
										</button>
									{/if}
									<ShareButton url={a.url} title={`${data.name} — ${a.title}`} />
									<a
										href={a.url}
										target="_blank"
										rel="noopener noreferrer"
										class="text-xs text-accent underline decoration-line-strong underline-offset-2"
									>
										Read ↗
									</a>
									<button
										type="button"
										onclick={() => deleteArticle(a.url)}
										disabled={deletingArticle === a.url}
										title="Remove this source from the restaurant"
										aria-label="Remove source"
										class="text-xs text-tertiary hover:text-danger disabled:opacity-50"
									>
										{deletingArticle === a.url ? '…' : '✕'}
									</button>
								</div>
							</div>
							<p
								class="mt-1 whitespace-pre-line text-sm font-medium text-primary"
								class:line-clamp-3={isExpandableInstagram && !isSourceExpanded}
							>
								{a.title}
							</p>
							{#if isExpandableInstagram}
								<button
									type="button"
									onclick={() => toggleSourceText(a.url)}
									class="mt-1 text-xs text-accent"
									aria-expanded={isSourceExpanded}
								>
									{isSourceExpanded ? 'Show less' : 'Show more'}
								</button>
							{/if}
							{#if a.excerpt && !isExpandableInstagram}
								<p class="mt-1 line-clamp-2 text-sm text-secondary">{a.excerpt}</p>
							{/if}
						</li>
					{/each}
				</ul>
				{#if articles.length > 2}
					<button
						type="button"
						onclick={() => (showAllSources = !showAllSources)}
						class="mt-2 text-xs text-accent"
					>
						{showAllSources ? 'Show fewer' : `Show all ${articles.length}`}
					</button>
				{/if}
			{/if}
		</section>

		{#if reviews.length > 0}
			<section>
				<DisclosureSection title="Google reviews" meta={`${reviews.length} reviews`}>
					<ReviewList {reviews} />
				</DisclosureSection>
			</section>
		{/if}

		{#if data.bodySections.beforeVisitsHtml || data.bodySections.afterVisitsHtml}
			<section>
				<DisclosureSection title="Markdown" meta="Overview and extras">
					<div class="md-body">
						{#if data.bodySections.beforeVisitsHtml}
							{@html data.bodySections.beforeVisitsHtml}
						{/if}
						{#if data.bodySections.afterVisitsHtml}
							{@html data.bodySections.afterVisitsHtml}
						{/if}
					</div>
				</DisclosureSection>
			</section>
		{/if}
	</div>

	<!-- RAIL — facts + actions -->
	<aside
		class="mt-6 space-y-4 {detailLayout === 'two' ? 'lg:sticky lg:top-4 lg:mt-0' : ''}"
	>
		<div class="rounded-2xl border border-line bg-panel/50 p-4">
			<p class="text-[10px] tracking-widest text-tertiary uppercase">Visits</p>
			{#if data.visitSummary.count > 0 && data.visitSummary.latest}
				<p class="mt-1 text-sm text-primary">
					Latest {shortVisitDate(data.visitSummary.latest.date)}
					{#if data.visitSummary.latest.meal} · {data.visitSummary.latest.meal}{/if}
				</p>
				<p class="mt-0.5 text-xs text-tertiary">
					{data.visitSummary.count}
					{data.visitSummary.count === 1 ? 'visit' : 'visits'}
					{#if data.visitSummary.average != null}
						· Avg ★ {data.visitSummary.average}
					{/if}
				</p>
			{:else}
				<p class="mt-1 text-sm text-secondary">No visits yet.</p>
			{/if}
			<a
				href={`/restaurant/${data.uuid}/visit`}
				class="mt-3 block rounded-2xl bg-accent px-5 py-3 text-center text-sm font-medium text-on-accent"
			>
				Start visit
			</a>
			{#if latestVisit}
				<a
					href={`/restaurant/${data.uuid}/visit/${latestVisit.index}/edit`}
					class="mt-2 block rounded-2xl border border-line bg-panel/70 px-5 py-2.5 text-center text-sm font-medium text-secondary"
				>
					Edit latest
				</a>
			{:else}
				<button
					type="button"
					onclick={() => (editingNotes = true)}
					class="mt-2 block w-full rounded-2xl border border-line bg-panel/70 px-5 py-2.5 text-center text-sm font-medium text-secondary"
				>
					Add note
				</button>
			{/if}
		</div>

		<div>
			<h2 class="mb-1 text-sm font-medium tracking-wide text-secondary uppercase">Contact</h2>
			<ActionRow
				bare
				{phone}
				{website}
				mapsUri={data.place?.google_maps_uri ?? null}
				address={data.place?.address ?? (fm.address as string | undefined) ?? null}
				lat={data.place?.lat ?? data.lat}
				lng={data.place?.lng ?? data.lng}
				name={data.name}
				navigationApp={data.preferences.default_navigation_app}
				inVault={true}
				onEnrich={(field) => (enrichingField = field)}
			/>
		</div>

		<section>
			<div class="flex items-center justify-between gap-2">
				<h2 class="text-sm font-medium tracking-wide text-secondary uppercase">Organise</h2>
				<div class="flex items-center gap-3">
					<button type="button" onclick={() => (editingLists = true)} class="text-xs text-accent">
						Lists
					</button>
					<button type="button" onclick={() => (editingTags = true)} class="text-xs text-accent">
						Tags
					</button>
				</div>
			</div>
			<div class="mt-2 flex flex-wrap gap-1">
				{#each data.lists as list (list)}
					<span class="rounded-full bg-panel-2 px-2 py-0.5 text-xs text-secondary">{list}</span>
				{/each}
				{#each data.tags as tag (tag)}
					<span class="rounded-full bg-panel-2/60 px-2 py-0.5 text-xs text-secondary">#{tag}</span>
				{/each}
				{#if data.lists.length === 0 && data.tags.length === 0}
					<span class="text-xs text-tertiary">No lists or tags.</span>
				{/if}
			</div>
			{#if listNotes.length > 0}
				<ul class="mt-2 space-y-1">
					{#each listNotes as note (note.list)}
						<li class="text-xs text-secondary">
							<span class="font-medium text-primary">{note.list}:</span>
							<span>{note.notes}</span>
						</li>
					{/each}
				</ul>
			{/if}
		</section>

		{#if data.applicableAttributes.length > 0}
			<section>
				<div class="flex items-center justify-between gap-2">
					<h2 class="text-sm font-medium tracking-wide text-secondary uppercase">Attributes</h2>
					<button type="button" onclick={() => (editingAttributes = true)} class="text-xs text-accent">
						{visibleAttributes.length > 0 ? 'Edit' : 'Set'}
					</button>
				</div>
				{#if visibleAttributes.length > 0}
					<ul class="mt-2 flex flex-wrap gap-1.5">
						{#each visibleAttributes as item (item.def.id)}
							<li class="inline-flex items-center gap-1.5 rounded-full bg-panel-2 px-2.5 py-1 text-xs">
								<span
									aria-hidden="true"
									class:text-success={item.value === 'yes'}
									class:text-danger={item.value === 'no'}
									class="font-medium"
								>
									{item.value === 'yes' ? '✓' : '✕'}
								</span>
								<span class="text-secondary">{item.def.label}</span>
							</li>
						{/each}
					</ul>
				{:else}
					<p class="mt-1 text-xs text-tertiary">No attributes set.</p>
				{/if}
			</section>
		{/if}

		{#if hours.length > 0}
			<section>
				<DisclosureSection title="Hours" meta={`${hours.length} days`}>
					<HoursList lines={hours} />
				</DisclosureSection>
			</section>
		{/if}
	</aside>
</div>

<div class="flex flex-col gap-2 px-5 pb-2 sm:flex-row lg:px-8">
	<button
		type="button"
		onclick={() => (editingName = true)}
		class="block flex-1 rounded-2xl border border-line bg-panel/60 px-5 py-3 text-center text-sm font-medium text-secondary hover:border-line-strong"
	>
		Edit name
	</button>
	<button
		type="button"
		onclick={() => (deletingRestaurant = true)}
		class="block flex-1 rounded-2xl border border-danger/50 bg-danger/10 px-5 py-3 text-center text-sm font-medium text-danger hover:bg-danger/15"
	>
		Delete restaurant
	</button>
</div>

<footer class="mt-auto px-5 pt-4 pb-6 text-xs text-tertiary lg:px-8">
	<div class="mb-2 flex flex-wrap items-center gap-2">
		{#if data.obsidianUri}
			<a
				href={data.obsidianUri}
				class="inline-block rounded-xl border border-line bg-panel/60 px-3 py-1.5 text-xs text-secondary"
			>
				Open in Obsidian
			</a>
		{/if}
		<CopyMarkdownButton text={data.rawMarkdown} title={data.name} label="Copy markdown" />
	</div>
	<DisclosureSection title="Advanced" meta={data.filename}>
		<p class="text-[11px] text-tertiary">Copy markdown shares the full restaurant file.</p>
		<span class="mt-2 block font-mono break-all">{data.filePath}</span>
	</DisclosureSection>
</footer>

{#if editingLists}
	<ListPicker
		restaurantUuid={data.uuid}
		currentLists={data.lists}
		availableLists={data.availableLists}
		currentMemberships={data.listMemberships}
		onSaved={onSaved}
		onClose={() => (editingLists = false)}
	/>
{/if}

{#if editingTags}
	<TagEditor
		restaurantUuid={data.uuid}
		currentTags={data.tags}
		onSaved={onSaved}
		onClose={() => (editingTags = false)}
	/>
{/if}

{#if linkingArticle}
	<LinkArticleSheet
		restaurantUuid={data.uuid}
		restaurantName={data.name}
		onSaved={() => {
			linkingArticle = false;
			void invalidateAll();
		}}
		onClose={() => (linkingArticle = false)}
	/>
{/if}

{#if sharingVisit}
	<VisitShareSheet
		visit={sharingVisit}
		restaurantName={data.name}
		shareFormat={data.preferences.share_format}
		googlePlaceId={googlePlaceId}
		onClose={() => (sharingVisit = null)}
	/>
{/if}

{#if editingName}
	<EditNameSheet
		restaurantUuid={data.uuid}
		currentName={data.name}
		onSaved={onNameSaved}
		onClose={() => (editingName = false)}
	/>
{/if}

{#if deletingRestaurant}
	<DeleteRestaurantModal
		restaurantUuid={data.uuid}
		restaurantName={data.name}
		filename={data.filename}
		attachmentCount={data.attachmentCount}
		duplicateCount={data.duplicateCount}
		lists={data.lists}
		onDeleted={() => {
			deletingRestaurant = false;
			void goto('/');
		}}
		onClose={() => (deletingRestaurant = false)}
	/>
{/if}

{#if editingNotes}
	<RestaurantNotesSheet
		restaurantUuid={data.uuid}
		currentNotes={data.notes.markdown}
		onSaved={onSaved}
		onClose={() => (editingNotes = false)}
	/>
{/if}

{#if editingAttributes}
	<AttributeEditorSheet
		restaurantUuid={data.uuid}
		definitions={data.applicableAttributes}
		current={data.attributeAnswers}
		onSaved={onSaved}
		onClose={() => (editingAttributes = false)}
	/>
{/if}

{#if enrichingField}
	<EnrichLocationSheet
		restaurantUuid={data.uuid}
		restaurantName={data.name}
		missingField={enrichingField}
		onSaved={() => {
			enrichingField = null;
			void invalidateAll();
		}}
		onClose={() => (enrichingField = null)}
	/>
{/if}
