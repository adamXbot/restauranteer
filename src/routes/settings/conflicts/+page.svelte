<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import BackLink from '$lib/components/BackLink.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	let busyClear = $state(false);
	let errorMsg = $state<string | null>(null);

	const KIND_LABELS: Record<string, { label: string; tone: 'success' | 'warning' | 'accent' | 'neutral' }> = {
		merged: { label: 'Merged', tone: 'success' },
		conflict_copy: { label: 'Conflict copy', tone: 'warning' },
		kept_original: { label: 'Kept original', tone: 'neutral' },
		kept_copy: { label: 'Kept copy', tone: 'accent' },
		promoted: { label: 'Promoted', tone: 'accent' },
		deleted_copy: { label: 'Deleted copy', tone: 'neutral' }
	};

	function kindMeta(kind: string) {
		return KIND_LABELS[kind] ?? { label: kind, tone: 'neutral' as const };
	}

	function fallbackDetail(kind: string, copyRelPath?: string | null): string {
		switch (kind) {
			case 'merged':
				return 'Changes from both copies were merged cleanly.';
			case 'conflict_copy':
				return copyRelPath
					? `Both sides edited the file — the other version was saved as ${copyRelPath}.`
					: 'Both sides edited the file — a conflict copy was saved.';
			case 'kept_original':
				return 'Original file kept and duplicate copy removed.';
			case 'kept_copy':
				return 'Duplicate copy replaced the original file.';
			case 'promoted':
				return 'Duplicate copy promoted to canonical while keeping both files.';
			case 'deleted_copy':
				return 'Duplicate copy removed from the vault.';
			default:
				return 'Conflict resolved.';
		}
	}

	function formatDate(iso: string): string {
		try {
			const d = new Date(iso);
			if (Number.isNaN(d.getTime())) return iso;
			return d.toLocaleString(undefined, {
				dateStyle: 'medium',
				timeStyle: 'short'
			});
		} catch {
			return iso;
		}
	}

	async function clearLog() {
		if (!confirm('Clear the conflict log history? This does not change any vault files.')) return;
		busyClear = true;
		errorMsg = null;
		try {
			const res = await fetch('/api/vault/conflicts', { method: 'DELETE' });
			if (!res.ok) {
				errorMsg = `Failed to clear log (${res.status})`;
			} else {
				await invalidateAll();
			}
		} catch (e) {
			errorMsg = e instanceof Error ? e.message : String(e);
		} finally {
			busyClear = false;
		}
	}
</script>

<svelte:head>
	<title>Conflict log — Restauranteer</title>
</svelte:head>

<header class="px-5 pt-6 pb-2">
	<BackLink href="/settings" label="Settings" />
	<div class="mt-2 flex flex-wrap items-center justify-between gap-3">
		<div>
			<h1 class="text-2xl font-semibold text-primary">Conflict log</h1>
			<p class="mt-1 text-xs text-tertiary">
				Recent sync conflict and duplicate-file resolutions (latest 20 entries).
			</p>
		</div>
		{#if data.entries.length > 0}
			<button
				type="button"
				disabled={busyClear}
				onclick={clearLog}
				class="rounded-lg border border-line-strong bg-panel px-3 py-1.5 text-xs font-medium text-secondary hover:bg-panel-2 hover:text-primary disabled:opacity-50"
			>
				{busyClear ? 'Clearing…' : 'Clear log'}
			</button>
		{/if}
	</div>
</header>

{#if errorMsg}
	<div class="mx-5 mt-3 rounded-xl border border-danger/50 bg-danger/10 px-4 py-2.5 text-xs text-danger">
		{errorMsg}
	</div>
{/if}

<section class="mt-4 px-5 pb-12">
	{#if data.entries.length === 0}
		<div class="rounded-2xl border border-line bg-panel/60 px-6 py-10 text-center">
			<div
				class="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-success/15 text-success"
				aria-hidden="true"
			>
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-5 w-5">
					<path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
				</svg>
			</div>
			<h2 class="mt-3 text-base font-medium text-primary">No conflicts logged</h2>
			<p class="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-tertiary">
				When the same restaurant is edited in two places or you resolve duplicate files, each
				resolution is recorded here so nothing happens silently.
			</p>
		</div>
	{:else}
		<div class="space-y-2.5">
			{#each data.entries as entry, idx (`${entry.at}-${entry.relPath}-${idx}`)}
				{@const badge = kindMeta(entry.kind)}
				<div class="rounded-xl border border-line bg-panel/60 p-4">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<div class="flex min-w-0 items-center gap-2">
							<span
								class="shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-semibold uppercase {badge.tone === 'success'
									? 'bg-success/15 text-success'
									: badge.tone === 'warning'
										? 'bg-warning/15 text-warning'
										: badge.tone === 'accent'
											? 'bg-accent-soft text-accent'
											: 'bg-panel-2 text-secondary'}"
							>
								{badge.label}
							</span>
							<p class="truncate font-mono text-xs font-medium text-primary" title={entry.relPath}>
								{entry.relPath}
							</p>
						</div>
						<time class="text-[11px] text-tertiary" datetime={entry.at}>
							{formatDate(entry.at)}
						</time>
					</div>

					<p class="mt-1.5 text-xs text-secondary">
						{entry.detail ?? fallbackDetail(entry.kind, entry.copyRelPath)}
					</p>

					{#if entry.copyRelPath}
						<p class="mt-1 font-mono text-[11px] text-tertiary">
							Copy: {entry.copyRelPath}
						</p>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
</section>
