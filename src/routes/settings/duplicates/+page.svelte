<script lang="ts">
	import BackLink from '$lib/components/BackLink.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	function formatSize(bytes: number): string {
		if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
	}

	function formatDate(ms: number | null): string {
		if (!ms || ms <= 0) return 'Unknown date';
		try {
			return new Date(ms).toLocaleString(undefined, {
				dateStyle: 'medium',
				timeStyle: 'short'
			});
		} catch {
			return new Date(ms).toISOString();
		}
	}
</script>

<svelte:head>
	<title>Duplicate files — Restauranteer</title>
</svelte:head>

<header class="px-5 pt-6 pb-2">
	<BackLink href="/settings" label="Settings" />
	<h1 class="mt-2 text-2xl font-semibold text-primary">Duplicate files</h1>
	<p class="mt-1 text-xs text-tertiary">
		Extra copies carrying the same restaurant ID as an existing file. Your edits stay on the
		original until you compare and resolve them.
	</p>
</header>

<section class="mt-4 px-5 pb-12">
	{#if data.duplicates.length === 0}
		<div class="rounded-2xl border border-line bg-panel/60 px-6 py-10 text-center">
			<div
				class="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-success/15 text-success"
				aria-hidden="true"
			>
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-5 w-5">
					<path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
				</svg>
			</div>
			<h2 class="mt-3 text-base font-medium text-primary">No duplicate files</h2>
			<p class="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-tertiary">
				If Dropbox, Syncthing, Nextcloud, or iCloud ever resolves a sync conflict by keeping both
				copies, the extra file shows up here instead of quietly taking over your restaurant.
			</p>
		</div>
	{:else}
		<div class="space-y-3">
			{#each data.duplicates as dup (dup.relPath)}
				<div class="rounded-xl border border-line bg-panel/60 p-4">
					<div class="flex flex-wrap items-start justify-between gap-3">
						<div class="min-w-0 flex-1">
							<h2 class="text-base font-medium text-primary">
								{dup.restaurantName ?? dup.fileName}
							</h2>
							{#if dup.sourceHint}
								<p class="mt-1 inline-block rounded-full bg-warning/15 px-2.5 py-0.5 text-[11px] font-medium text-warning">
									{dup.sourceHint}
								</p>
							{/if}
						</div>
						<a
							href={`/settings/duplicates/compare?path=${encodeURIComponent(dup.relPath)}`}
							class="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition-opacity hover:opacity-90"
						>
							Compare &amp; resolve →
						</a>
					</div>

					<div class="mt-3 grid gap-2 border-t border-line pt-3 text-xs sm:grid-cols-2">
						<div class="rounded-lg bg-panel-2/60 px-3 py-2">
							<p class="text-[10px] font-semibold tracking-wider text-warning uppercase">Copy</p>
							<p class="mt-0.5 truncate font-mono text-primary" title={dup.relPath}>
								{dup.relPath}
							</p>
							<p class="mt-0.5 text-[11px] text-tertiary">
								{formatSize(dup.size)} · {formatDate(dup.mtime)}
							</p>
						</div>

						<div class="rounded-lg bg-panel-2/60 px-3 py-2">
							<p class="text-[10px] font-semibold tracking-wider text-accent uppercase">Original</p>
							<p
								class="mt-0.5 truncate font-mono text-primary"
								title={dup.canonicalRelPath ?? 'Unavailable'}
							>
								{dup.canonicalRelPath ?? 'Unavailable'}
							</p>
							<p class="mt-0.5 text-[11px] text-tertiary">
								{dup.canonicalMtime ? formatDate(dup.canonicalMtime) : 'Canonical file'}
							</p>
						</div>
					</div>
				</div>
			{/each}
		</div>

		<p class="mt-4 text-xs text-tertiary">
			Each copy above is inert in the index. Open any item to inspect what differs and either keep
			one side, merge line-by-line, or promote the copy while keeping both files.
		</p>
	{/if}
</section>
