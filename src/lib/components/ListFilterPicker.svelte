<script lang="ts">
	type Props = {
		all: string[];
		selected: string[];
		onApply?: (selected: string[]) => void;
		onClose?: () => void;
	};
	let { all, selected: incoming, onApply, onClose }: Props = $props();

	// svelte-ignore state_referenced_locally
	let selected = $state<Set<string>>(new Set(incoming));
	let search = $state('');

	const filtered = $derived.by(() => {
		const q = search.trim().toLowerCase();
		if (!q) return all;
		return all.filter((name) => name.toLowerCase().includes(q));
	});

	function toggle(name: string) {
		const next = new Set(selected);
		if (next.has(name)) next.delete(name);
		else next.add(name);
		selected = next;
	}

	function clear() {
		selected = new Set();
	}

	function apply() {
		onApply?.([...selected].sort((a, b) => a.localeCompare(b)));
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			onClose?.();
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<div
	class="fixed inset-0 z-40 flex flex-col justify-end bg-overlay"
	role="dialog"
	aria-modal="true"
	aria-labelledby="list-filter-picker-title"
>
	<button
		type="button"
		class="absolute inset-0 -z-10 h-full w-full cursor-default"
		aria-label="Close"
		onclick={() => onClose?.()}
	></button>
	<section class="rounded-t-3xl border-t border-line bg-panel p-5 pb-8">
		<header class="mb-1 flex items-center justify-between">
			<h2 id="list-filter-picker-title" class="text-base font-medium text-primary">Your lists</h2>
			<button type="button" onclick={() => onClose?.()} class="text-xs text-secondary">Cancel</button>
		</header>
		<p class="mb-3 text-xs text-tertiary">Show saved places in any selected list</p>

		{#if all.length > 0}
			<input
				type="search"
				bind:value={search}
				placeholder="Filter lists…"
				aria-label="Filter lists"
				class="mb-3 w-full rounded-xl border border-line bg-panel-2 px-3 py-2 text-sm text-primary placeholder:text-tertiary focus:border-accent/60 focus:ring-2 focus:ring-accent-ring/30 focus:outline-none"
			/>
		{/if}

		{#if all.length === 0}
			<p class="rounded-xl border border-dashed border-line px-3 py-3 text-xs text-tertiary">
				No lists yet.
			</p>
		{:else if filtered.length === 0}
			<p class="rounded-xl border border-dashed border-line px-3 py-3 text-xs text-tertiary">
				No lists match “{search.trim()}”.
			</p>
		{:else}
			<ul class="max-h-[50vh] space-y-1.5 overflow-y-auto">
				{#each filtered as name (name)}
					{@const on = selected.has(name)}
					<li>
						<button
							type="button"
							onclick={() => toggle(name)}
							aria-pressed={on}
							class="flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left text-sm transition-colors"
							class:border-accent={on}
							class:bg-accent-soft={on}
							class:text-primary={on}
							class:border-line={!on}
							class:bg-panel-2={!on}
							class:text-secondary={!on}
						>
							<span class="min-w-0 truncate">{name}</span>
							<span
								class="shrink-0 rounded-full px-2 py-0.5 text-xs font-medium"
								class:bg-accent={on}
								class:text-on-accent={on}
								class:bg-panel={!on}
								class:text-tertiary={!on}
							>
								{on ? '✓' : '+'}
							</span>
						</button>
					</li>
				{/each}
			</ul>
		{/if}

		<div class="mt-4 flex gap-2">
			<button
				type="button"
				onclick={clear}
				disabled={selected.size === 0}
				class="rounded-xl border border-line bg-panel px-3 py-2 text-sm text-secondary disabled:opacity-50"
			>
				Clear
			</button>
			<button
				type="button"
				onclick={apply}
				class="flex-1 rounded-xl bg-accent px-3 py-2 text-sm font-medium text-on-accent"
			>
				Apply
			</button>
		</div>
	</section>
</div>
