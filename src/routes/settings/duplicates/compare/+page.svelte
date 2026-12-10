<script lang="ts">
	import { goto } from '$app/navigation';
	import BackLink from '$lib/components/BackLink.svelte';
	import type { DiffFinding, DiffSegment } from '$lib/vaultDiff';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type Side = 'original' | 'copy';
	type ResolutionAction = 'keep_original' | 'keep_copy' | 'promote_only' | 'merge';

	let hunkChoices = $state<Record<number, Side>>({});
	let expandedContexts = $state<Record<number, boolean>>({});
	let busy = $state(false);
	let actionError = $state<string | null>(null);
	let pendingConfirm = $state<{
		action: ResolutionAction;
		title: string;
		message: string;
		confirmLabel: string;
		destructive: boolean;
	} | null>(null);

	// Reset choices whenever a new comparison loads
	$effect(() => {
		const comp = data.comparison;
		if (!comp) {
			hunkChoices = {};
			expandedContexts = {};
			return;
		}
		const initial: Record<number, Side> = {};
		for (const seg of comp.summary.lineDiff.segments) {
			if (seg.type === 'hunk') initial[seg.id] = 'original';
		}
		hunkChoices = initial;
		expandedContexts = {};
	});

	const hunkIds = $derived.by(() => {
		const comp = data.comparison;
		if (!comp) return [] as number[];
		return comp.summary.lineDiff.segments
			.filter((s): s is Extract<DiffSegment, { type: 'hunk' }> => s.type === 'hunk')
			.map((s) => s.id);
	});

	const originalCount = $derived(
		hunkIds.filter((id) => (hunkChoices[id] ?? 'original') === 'original').length
	);
	const copyCount = $derived(
		hunkIds.filter((id) => (hunkChoices[id] ?? 'original') === 'copy').length
	);
	const isAllOriginal = $derived(hunkIds.length > 0 && copyCount === 0);
	const isAllCopy = $derived(hunkIds.length > 0 && originalCount === 0);

	const selectionSummary = $derived.by(() => {
		if (hunkIds.length === 0) return '';
		if (isAllOriginal) return `Keeping all ${hunkIds.length} change${hunkIds.length === 1 ? '' : 's'} from Original.`;
		if (isAllCopy) return `Taking all ${hunkIds.length} change${hunkIds.length === 1 ? '' : 's'} from Copy.`;
		return `Taking ${originalCount} from Original and ${copyCount} from Copy.`;
	});

	function selectAll(side: Side) {
		const next: Record<number, Side> = {};
		for (const id of hunkIds) next[id] = side;
		hunkChoices = next;
	}

	function selectHunk(id: number, side: Side) {
		hunkChoices = { ...hunkChoices, [id]: side };
	}

	function toggleContext(segIndex: number) {
		expandedContexts = { ...expandedContexts, [segIndex]: !expandedContexts[segIndex] };
	}

	function formatSize(bytes: number): string {
		if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
	}

	function formatDate(ms: number): string {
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

	function findingBadge(f: DiffFinding): string {
		switch (f.kind) {
			case 'fieldAdded':
			case 'visitsOneSided':
				return '+';
			case 'fieldRemoved':
				return '−';
			case 'unreadable':
				return '!';
			default:
				return '~';
		}
	}

	function openPrimaryConfirm() {
		const comp = data.comparison;
		if (!comp) return;
		if (isAllOriginal) {
			pendingConfirm = {
				action: 'keep_original',
				title: `Delete ${comp.duplicate.fileName}?`,
				message: `This deletes the copy (${comp.duplicate.relPath}). ${comp.original.fileName} is untouched.`,
				confirmLabel: 'Delete the copy',
				destructive: true
			};
			return;
		}
		pendingConfirm = {
			action: 'merge',
			title: `Save merged ${comp.original.fileName}?`,
			message: `${selectionSummary} ${comp.original.fileName} will be rewritten atomically, and ${comp.duplicate.fileName} will be deleted once the write succeeds.`,
			confirmLabel: isAllCopy ? 'Replace with copy' : 'Save merged file',
			destructive: false
		};
	}

	function openWholeFileConfirm(action: 'keep_original' | 'keep_copy' | 'promote_only') {
		const comp = data.comparison;
		if (!comp) return;
		if (action === 'keep_original') {
			pendingConfirm = {
				action: 'keep_original',
				title: `Delete ${comp.duplicate.fileName}?`,
				message: `This removes the copy from your vault. ${comp.original.fileName} is untouched.`,
				confirmLabel: 'Delete the copy',
				destructive: true
			};
		} else if (action === 'keep_copy') {
			pendingConfirm = {
				action: 'keep_copy',
				title: `Keep ${comp.duplicate.fileName} and delete original?`,
				message: `${comp.restaurantName} will switch to ${comp.duplicate.fileName}, and ${comp.original.fileName} will be deleted.`,
				confirmLabel: 'Keep copy & delete original',
				destructive: true
			};
		} else {
			pendingConfirm = {
				action: 'promote_only',
				title: `Promote ${comp.duplicate.fileName}?`,
				message: `${comp.restaurantName} will point at ${comp.duplicate.fileName}. Both files stay in your vault — nothing is deleted, and ${comp.original.fileName} becomes the duplicate.`,
				confirmLabel: 'Promote copy',
				destructive: false
			};
		}
	}

	async function executeResolution(action: ResolutionAction) {
		const comp = data.comparison;
		if (!comp || busy) return;
		pendingConfirm = null;
		actionError = null;
		busy = true;
		try {
			const payload: Record<string, unknown> = {
				duplicateRelPath: comp.duplicate.relPath,
				action,
				expectedOriginalSha: comp.originalSha ?? undefined,
				expectedDuplicateSha: comp.duplicateSha ?? undefined
			};
			if (action === 'merge') {
				payload.hunkChoices = hunkChoices;
			}
			const res = await fetch('/api/vault/duplicates/resolve', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			});
			if (!res.ok) {
				const errBody = (await res.json().catch(() => null)) as { message?: string } | null;
				actionError = errBody?.message ?? `Request failed (${res.status})`;
				return;
			}
			await goto('/settings/duplicates', { invalidateAll: true });
		} catch (e) {
			actionError = e instanceof Error ? e.message : String(e);
		} finally {
			busy = false;
		}
	}
</script>

<svelte:head>
	<title>
		{data.comparison ? `Compare ${data.comparison.restaurantName}` : 'Compare copies'} — Restauranteer
	</title>
</svelte:head>

<header class="px-5 pt-6 pb-2">
	<BackLink href="/settings/duplicates" label="Duplicate files" />
	{#if data.comparison}
		<h1 class="mt-2 text-2xl font-semibold text-primary">{data.comparison.restaurantName}</h1>
		<p class="mt-0.5 text-xs text-tertiary">Compare copies and choose how to resolve them</p>
	{:else}
		<h1 class="mt-2 text-2xl font-semibold text-primary">Compare copies</h1>
	{/if}
</header>

{#if actionError}
	<div class="mx-5 mt-3 rounded-xl border border-danger/50 bg-danger/10 px-4 py-3 text-xs text-danger">
		{actionError}
	</div>
{/if}

{#if data.loadError || !data.comparison}
	<section class="mt-4 px-5">
		<div class="rounded-2xl border border-line bg-panel/60 px-6 py-10 text-center">
			<h2 class="text-base font-medium text-primary">Can't compare these files</h2>
			<p class="mt-1.5 text-xs text-tertiary">
				{data.loadError ?? 'The duplicate record could not be loaded.'}
			</p>
			<a
				href="/settings/duplicates"
				class="mt-4 inline-block rounded-lg bg-panel-2 px-4 py-2 text-xs font-medium text-primary hover:bg-panel-3"
			>
				Back to duplicate files
			</a>
		</div>
	</section>
{:else}
	{@const comp = data.comparison}
	{@const summary = comp.summary}

	<div class="space-y-6 px-5 pt-3 pb-36">
		<!-- 1. Identity header -->
		<section class="grid gap-3 md:grid-cols-2">
			<div class="rounded-xl border border-accent/40 bg-panel/70 p-4">
				<span class="text-[11px] font-semibold tracking-wider text-accent uppercase">Original</span>
				<p class="mt-1 break-all text-sm font-medium text-primary">{comp.original.fileName}</p>
				<p class="mt-0.5 break-all font-mono text-[11px] text-tertiary">{comp.original.relPath}</p>
				<p class="mt-1.5 text-xs text-tertiary">
					{formatSize(comp.original.size)} · {formatDate(comp.original.mtime)}
				</p>
			</div>

			<div class="rounded-xl border border-line-strong bg-panel/70 p-4">
				<span class="text-[11px] font-semibold tracking-wider text-warning uppercase">This copy</span>
				<p class="mt-1 break-all text-sm font-medium text-primary">{comp.duplicate.fileName}</p>
				<p class="mt-0.5 break-all font-mono text-[11px] text-tertiary">{comp.duplicate.relPath}</p>
				<p class="mt-1.5 text-xs text-tertiary">
					{formatSize(comp.duplicate.size)} · {formatDate(comp.duplicate.mtime)}
				</p>
				{#if comp.duplicate.sourceHint}
					<p class="mt-2 text-xs text-secondary">{comp.duplicate.sourceHint}</p>
				{/if}
			</div>
		</section>

		<!-- 2. Semantic summary ("What's different") -->
		<section>
			<h2 class="text-xs font-semibold tracking-widest text-tertiary uppercase">What's different</h2>

			{#if summary.isByteIdentical}
				<div class="mt-2 rounded-xl border border-success/40 bg-panel/70 p-4">
					<p class="text-sm text-primary">
						The copy is identical to the original, byte for byte. Nothing will be lost by deleting it.
					</p>
					<button
						type="button"
						disabled={busy}
						onclick={() => executeResolution('keep_original')}
						class="mt-3 w-full rounded-lg bg-danger px-4 py-2.5 text-sm font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 sm:w-auto"
					>
						{busy ? 'Deleting…' : 'Delete the copy'}
					</button>
				</div>
			{:else}
				<p class="mt-1.5 text-sm text-secondary">{summary.headline}</p>

				{#if summary.findings.length > 0}
					<div class="mt-2 divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel/60">
						{#each summary.findings as finding, idx (`${finding.label}-${idx}`)}
							<div class="flex items-start gap-3 px-4 py-2.5">
								<span
									class="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold {finding.kind === 'unreadable'
										? 'bg-danger/15 text-danger'
										: finding.kind === 'framing'
											? 'bg-panel-2 text-tertiary'
											: 'bg-accent-soft text-accent'}"
									aria-hidden="true"
								>
									{findingBadge(finding)}
								</span>
								<div class="min-w-0 flex-1">
									<p class="text-sm font-medium text-primary">{finding.label}</p>
									<p class="text-xs text-secondary">{finding.detail}</p>
								</div>
								{#if finding.side}
									<span
										class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase {finding.side === 'copy'
											? 'bg-warning/15 text-warning'
											: 'bg-accent-soft text-accent'}"
									>
										{finding.side}
									</span>
								{/if}
							</div>
						{/each}
					</div>
				{/if}

				{#if comp.truncated}
					<div class="mt-3 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-warning">
						One of these files exceeded the 256 KB comparison limit, so per-hunk merging is disabled.
						You can still keep either whole file or promote the copy below.
					</div>
				{/if}
			{/if}
		</section>

		<!-- 3. Global shortcuts when mergeable -->
		{#if comp.canMerge}
			<section>
				<h2 class="text-xs font-semibold tracking-widest text-tertiary uppercase">
					Start from one side
				</h2>
				<div class="mt-2 grid grid-cols-2 gap-3">
					<button
						type="button"
						disabled={busy}
						onclick={() => selectAll('original')}
						class="rounded-xl border px-3 py-2.5 text-left transition-colors disabled:opacity-50 {isAllOriginal
							? 'border-accent bg-accent text-on-accent'
							: 'border-line bg-panel/70 text-primary'}"
					>
						<p class="text-xs font-semibold">
							{isAllOriginal ? '✓ ' : ''}Select all Original
						</p>
						<p class="mt-0.5 truncate text-[11px] opacity-80">{comp.original.fileName}</p>
					</button>

					<button
						type="button"
						disabled={busy}
						onclick={() => selectAll('copy')}
						class="rounded-xl border px-3 py-2.5 text-left transition-colors disabled:opacity-50 {isAllCopy
							? 'border-accent bg-accent text-on-accent'
							: 'border-line bg-panel/70 text-primary'}"
					>
						<p class="text-xs font-semibold">
							{isAllCopy ? '✓ ' : ''}Select all Copy
						</p>
						<p class="mt-0.5 truncate text-[11px] opacity-80">{comp.duplicate.fileName}</p>
					</button>
				</div>
				<p class="mt-2 text-xs text-secondary">{selectionSummary}</p>
			</section>
		{/if}

		<!-- 4. Interactive line diff -->
		{#if !summary.isByteIdentical}
			<section>
				<h2 class="text-xs font-semibold tracking-widest text-tertiary uppercase">
					{comp.canMerge ? 'Choose change by change' : 'Line by line'}
				</h2>

				{#if summary.lineDiff.differsOnlyByLineEndings || summary.lineDiff.differsOnlyByTrailingNewline}
					<p class="mt-2 rounded-xl border border-line bg-panel/60 p-4 text-xs text-secondary">
						Every line matches — the two files only disagree about invisible characters at the end
						of lines, so there are no line hunks to pick between.
					</p>
				{:else}
					{#if comp.canMerge}
						<p class="mt-1 text-xs text-tertiary">
							Pick Original or Copy for each change below. The side you keep stays solid; the side
							you drop fades.
						</p>
					{/if}

					<div class="mt-2 overflow-hidden rounded-xl border border-line bg-panel font-mono text-xs">
						{#each summary.lineDiff.segments as seg, segIdx (segIdx)}
							{#if seg.type === 'context'}
								{@const isLong = seg.lines.length > 6 && !expandedContexts[segIdx]}
								{#if isLong}
									{#each seg.lines.slice(0, 2) as line, i (i)}
										<div class="flex border-b border-line/40 px-3 py-0.5 text-tertiary">
											<span class="w-9 shrink-0 select-none text-right pr-2 opacity-60">
												{seg.originalStartLine + i}
											</span>
											<span class="min-w-0 flex-1 whitespace-pre-wrap break-words">{line || ' '}</span>
										</div>
									{/each}
									<button
										type="button"
										onclick={() => toggleContext(segIdx)}
										class="w-full border-b border-line/60 bg-panel-2/60 px-3 py-1.5 text-center font-sans text-[11px] text-secondary hover:bg-panel-2 hover:text-primary"
									>
										Show {seg.lines.length - 4} unchanged line{seg.lines.length - 4 === 1 ? '' : 's'}
									</button>
									{#each seg.lines.slice(-2) as line, i (i)}
										<div class="flex border-b border-line/40 px-3 py-0.5 text-tertiary">
											<span class="w-9 shrink-0 select-none text-right pr-2 opacity-60">
												{seg.originalStartLine + seg.lines.length - 2 + i}
											</span>
											<span class="min-w-0 flex-1 whitespace-pre-wrap break-words">{line || ' '}</span>
										</div>
									{/each}
								{:else}
									{#each seg.lines as line, i (i)}
										<div class="flex border-b border-line/40 px-3 py-0.5 text-tertiary">
											<span class="w-9 shrink-0 select-none text-right pr-2 opacity-60">
												{seg.originalStartLine + i}
											</span>
											<span class="min-w-0 flex-1 whitespace-pre-wrap break-words">{line || ' '}</span>
										</div>
									{/each}
								{/if}
							{:else}
								{@const picked = hunkChoices[seg.id] ?? 'original'}
								<div class="border-y border-line-strong bg-panel-2/40">
									<div class="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-1.5 font-sans">
										<span class="text-[11px] font-semibold text-secondary">
											Change #{seg.id + 1}
										</span>
										{#if comp.canMerge}
											<div class="inline-flex rounded-lg border border-line bg-panel p-0.5">
												<button
													type="button"
													disabled={busy}
													onclick={() => selectHunk(seg.id, 'original')}
													class="rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors"
													class:bg-accent={picked === 'original'}
													class:text-on-accent={picked === 'original'}
													class:text-secondary={picked !== 'original'}
												>
													Original
												</button>
												<button
													type="button"
													disabled={busy}
													onclick={() => selectHunk(seg.id, 'copy')}
													class="rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors"
													class:bg-accent={picked === 'copy'}
													class:text-on-accent={picked === 'copy'}
													class:text-secondary={picked !== 'copy'}
												>
													Copy
												</button>
											</div>
										{/if}
									</div>

									<!-- Side-by-side on desktop (md+) -->
									<div class="hidden md:grid md:grid-cols-2 md:divide-x md:divide-line">
										<div
											class="min-w-0 transition-opacity"
											class:opacity-40={comp.canMerge && picked !== 'original'}
										>
											{#if seg.originalLines.length === 0}
												<div class="px-3 py-1.5 font-sans text-[11px] italic text-tertiary">
													(no lines in original)
												</div>
											{:else}
												{#each seg.originalLines as line, i (i)}
													<div class="flex bg-danger/10 px-3 py-0.5 text-primary">
														<span class="w-8 shrink-0 select-none text-right pr-2 text-tertiary">
															{seg.originalStartLine + i}
														</span>
														<span class="w-4 shrink-0 select-none font-bold text-danger">−</span>
														<span class="min-w-0 flex-1 whitespace-pre-wrap break-words">{line || ' '}</span>
													</div>
												{/each}
											{/if}
										</div>

										<div
											class="min-w-0 transition-opacity"
											class:opacity-40={comp.canMerge && picked !== 'copy'}
										>
											{#if seg.copyLines.length === 0}
												<div class="px-3 py-1.5 font-sans text-[11px] italic text-tertiary">
													(removed in copy)
												</div>
											{:else}
												{#each seg.copyLines as line, i (i)}
													<div class="flex bg-success/10 px-3 py-0.5 text-primary">
														<span class="w-8 shrink-0 select-none text-right pr-2 text-tertiary">
															{seg.copyStartLine + i}
														</span>
														<span class="w-4 shrink-0 select-none font-bold text-success">+</span>
														<span class="min-w-0 flex-1 whitespace-pre-wrap break-words">{line || ' '}</span>
													</div>
												{/each}
											{/if}
										</div>
									</div>

									<!-- Unified view on narrow screens -->
									<div class="md:hidden">
										<div
											class="transition-opacity"
											class:opacity-40={comp.canMerge && picked !== 'original'}
										>
											{#each seg.originalLines as line, i (i)}
												<div class="flex bg-danger/10 px-3 py-0.5 text-primary">
													<span class="w-7 shrink-0 select-none text-right pr-1.5 text-tertiary">
														{seg.originalStartLine + i}
													</span>
													<span class="w-4 shrink-0 select-none font-bold text-danger">−</span>
													<span class="min-w-0 flex-1 whitespace-pre-wrap break-words">{line || ' '}</span>
												</div>
											{/each}
										</div>
										<div
											class="transition-opacity"
											class:opacity-40={comp.canMerge && picked !== 'copy'}
										>
											{#each seg.copyLines as line, i (i)}
												<div class="flex bg-success/10 px-3 py-0.5 text-primary">
													<span class="w-7 shrink-0 select-none text-right pr-1.5 text-tertiary">
														{seg.copyStartLine + i}
													</span>
													<span class="w-4 shrink-0 select-none font-bold text-success">+</span>
													<span class="min-w-0 flex-1 whitespace-pre-wrap break-words">{line || ' '}</span>
												</div>
											{/each}
										</div>
									</div>
								</div>
							{/if}
						{/each}
					</div>
				{/if}
			</section>
		{/if}
	</div>

	<!-- 5. Pinned resolution footer -->
	<div class="sticky bottom-0 z-20 border-t border-line-strong bg-canvas/95 px-5 py-3 backdrop-blur">
		{#if comp.canMerge}
			<div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
				<div class="min-w-0 text-xs text-secondary">
					{#if isAllOriginal}
						Deletes <span class="font-mono text-primary">{comp.duplicate.fileName}</span>.
						<span class="font-mono text-primary">{comp.original.fileName}</span> is untouched.
					{:else if isAllCopy}
						Rewrites <span class="font-mono text-primary">{comp.original.fileName}</span> with this copy, then deletes the copy.
					{:else}
						{selectionSummary} Rewrites <span class="font-mono text-primary">{comp.original.fileName}</span>, then deletes the copy.
					{/if}
				</div>
				<div class="flex flex-wrap items-center gap-2">
					<button
						type="button"
						disabled={busy}
						onclick={() => openWholeFileConfirm('promote_only')}
						class="rounded-lg border border-line-strong bg-panel px-3 py-2 text-xs font-medium text-secondary hover:bg-panel-2 hover:text-primary disabled:opacity-50"
					>
						Promote copy (keep both)
					</button>
					<button
						type="button"
						disabled={busy}
						onclick={openPrimaryConfirm}
						class="rounded-lg px-4 py-2 text-xs font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
						class:bg-danger={isAllOriginal}
						class:text-white={isAllOriginal}
						class:bg-accent={!isAllOriginal}
						class:text-on-accent={!isAllOriginal}
					>
						{#if busy}
							Working…
						{:else if isAllOriginal}
							Keep original
						{:else if isAllCopy}
							Replace with copy
						{:else}
							Save merged file
						{/if}
					</button>
				</div>
			</div>
		{:else}
			<div class="flex flex-wrap items-center justify-between gap-2">
				<button
					type="button"
					disabled={busy}
					onclick={() => openWholeFileConfirm('promote_only')}
					class="rounded-lg border border-line-strong bg-panel px-3 py-2 text-xs font-medium text-secondary hover:bg-panel-2 hover:text-primary disabled:opacity-50"
				>
					Promote copy (keep both)
				</button>
				<div class="flex flex-wrap items-center gap-2">
					<button
						type="button"
						disabled={busy}
						onclick={() => openWholeFileConfirm('keep_original')}
						class="rounded-lg border border-danger/50 bg-danger/10 px-3.5 py-2 text-xs font-semibold text-danger hover:bg-danger/20 disabled:opacity-50"
					>
						Keep original
					</button>
					<button
						type="button"
						disabled={busy}
						onclick={() => openWholeFileConfirm('keep_copy')}
						class="rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-on-accent hover:opacity-90 disabled:opacity-50"
					>
						Keep copy
					</button>
				</div>
			</div>
		{/if}
	</div>

	<!-- Confirmation modal -->
	{#if pendingConfirm}
		<div
			class="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4"
			role="dialog"
			aria-modal="true"
			aria-labelledby="confirm-title"
		>
			<div class="w-full max-w-md rounded-2xl border border-line-strong bg-panel p-5 shadow-xl">
				<h3 id="confirm-title" class="text-base font-semibold text-primary">
					{pendingConfirm.title}
				</h3>
				<p class="mt-2 text-xs leading-relaxed text-secondary">
					{pendingConfirm.message}
				</p>
				<div class="mt-5 flex justify-end gap-2">
					<button
						type="button"
						disabled={busy}
						onclick={() => (pendingConfirm = null)}
						class="rounded-lg border border-line-strong bg-panel-2 px-3.5 py-2 text-xs font-medium text-secondary hover:text-primary"
					>
						Cancel
					</button>
					<button
						type="button"
						disabled={busy}
						onclick={() => pendingConfirm && executeResolution(pendingConfirm.action)}
						class="rounded-lg px-4 py-2 text-xs font-semibold"
						class:bg-danger={pendingConfirm.destructive}
						class:text-white={pendingConfirm.destructive}
						class:bg-accent={!pendingConfirm.destructive}
						class:text-on-accent={!pendingConfirm.destructive}
					>
						{busy ? 'Working…' : pendingConfirm.confirmLabel}
					</button>
				</div>
			</div>
		</div>
	{/if}
{/if}
