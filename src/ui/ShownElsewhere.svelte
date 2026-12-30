<script lang="ts">
  import type { App } from './state.svelte';
  import type { ShownElsewhere } from '../services/types';
  import { rectName } from '../engine/types';
  import Modal from './Modal.svelte';

  let { app, onclose }: { app: App; onclose: () => void } = $props();
  let entries = $state<ShownElsewhere[]>();
  let status = $state('Loading…');
  let busy = $state(false);
  let list = $state<HTMLElement>();

  $effect(() => {
    app.shownElsewhere().then((all) => { entries = all; status = ''; }, () => { status = 'The list could not be loaded.'; });
  });

  function place({ source }: ShownElsewhere) {
    if (!app.wb.hasSheet(source.sheet)) return 'on a deleted sheet';
    const sheet = app.wb.sheet(source.sheet);
    if (source.kind === 'range') return `${sheet.name}, ${rectName(source)}`;
    const chart = sheet.meta.charts.find((one) => one.id === source.chart);
    return `${sheet.name}, ${chart ? chart.title || 'chart without a title' : 'deleted chart'}`;
  }

  const selected = $derived(`${app.sheet.name}, ${rectName(app.primary)}`);

  async function choose(entry: ShownElsewhere) {
    if (busy) return;
    busy = true;
    status = '';
    try {
      const result = await app.showSelection(entry);
      status = result === 'stored' ? `Other applications now show ${selected}.`
        : result === 'large' ? 'The selected cells are too many. At most 200 rows and 50 columns can be shown.'
        : result === 'later' ? 'The selected cells are hidden or were not calculated.'
        : 'The spreadsheet is being changed. Try again.';
      if (result !== 'stored') return;
      entries = await app.shownElsewhere();
      list?.focus();
    } catch {
      status = 'This could not be changed. Try again.';
    } finally {
      busy = false;
    }
  }

  const notes = { ready: '', large: 'Too large to be shown.', gone: 'No longer in the spreadsheet.', unsure: 'Not up to date, because rows or columns may have moved.' };

  async function stop(entry: ShownElsewhere) {
    if (busy) return;
    busy = true;
    status = '';
    try {
      await app.stopShowing(entry.id);
      entries = entries!.filter((one) => one !== entry);
      status = `Other applications no longer show ${place(entry)}.`;
      list?.focus();
    } catch {
      status = 'This could not be changed. Try again.';
    } finally {
      busy = false;
    }
  }
</script>

<Modal title="Shown in other applications" {onclose} width={560}>
  <p>Documents and presentations can show these cells and charts. Their content follows this spreadsheet and is visible to people who can open it. Fixed copies that somebody inserted stay as they are.</p>
  <ul bind:this={list} tabindex="-1" aria-label="Cells and charts">
    {#each entries ?? [] as entry (entry.id)}
      <li><div>{place(entry)}{#if notes[entry.state]}<br />{notes[entry.state]}{/if}</div>
        {#if entry.source.kind === 'range' && entry.state !== 'ready'}<button class="btn" aria-disabled={busy} aria-label={`Use selected cells, ${selected}, instead of ${place(entry)}`} onclick={() => choose(entry)}>Use selected cells</button>{/if}
        <button class="btn" aria-disabled={busy} aria-label={'Stop showing ' + place(entry)} onclick={() => stop(entry)}>Stop showing</button></li>
    {/each}
  </ul>
  {#if entries && !entries.length}<p>No other application shows a part of this spreadsheet.</p>{/if}
  {#if entries?.some((entry) => entry.source.kind === 'range' && entry.state !== 'ready')}<p>Selected cells: {selected}. To use others, close this window, select them and open it again.</p>{/if}
  <p role="status">{status}</p>
  {#snippet actions()}<button class="btn primary" onclick={onclose}>Close</button>{/snippet}
</Modal>

<style>
  ul { list-style: none; margin: 0; padding: 0; flex-shrink: 0; }
  ul:focus { outline: none; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); padding: var(--space-2) 0; }
  [aria-disabled='true'] { opacity: 0.65; cursor: default; }
  li div { flex: 1 1 12rem; overflow-wrap: anywhere; }
</style>
