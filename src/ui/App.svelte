<script lang="ts">
  import { onMount } from 'svelte';
  import { App } from './state.svelte';
  import Header from './Header.svelte';
  import Toolbar from './Toolbar.svelte';
  import FormulaBar from './FormulaBar.svelte';
  import Grid from './Grid.svelte';
  import BottomBar from './BottomBar.svelte';
  import SidePanel from './SidePanel.svelte';
  import Menu from './Menu.svelte';
  import Dialogs from './Dialogs.svelte';
  import Popups from './Popups.svelte';
  import { untilAvailable } from '../native/availability';
  import { localServices } from '../services/local';
  import type { Services } from '../services/types';
  import type { Source } from '../model/shown';

  let { services = localServices(), initialId, source }: { services?: Services; initialId?: string; source?: Source } = $props();
  const app = new App(services);
  let ready = $state(false);
  let problem = $state('Could not open this workbook.');
  /** Set after a failed attempt to load. The editor keeps trying by itself. */
  let tryNow = $state<(() => void) | undefined>();
  /** Set from a click on "Try again" until that attempt has failed. */
  let trying = $state(false);
  /** An attempt that the member asked for has failed. Without this, a quick refusal looks as if nothing had happened. */
  let stillAway = $state(false);
  const waiting = (now: () => void) => {
    tryNow = now;
    if (trying) stillAway = true;
    trying = false;
  };
  const tryAgain = () => {
    if (trying) return;
    trying = true;
    tryNow?.();
  };

  $effect(() => {
    if (!services.native) document.documentElement.dataset.theme = app.theme;
  });

  $effect(() => { if (ready) app.publishSelection(app.sheetId,$state.snapshot(app.primary)); });

  onMount(() => {
    if (!services.native) (window as unknown as { __fpSheets: App }).__fpSheets = app; // for automated browser tests
    const m = /#doc=([\w-]+)/.exec(location.hash);
    const params = new URLSearchParams(location.search);
    const example = params.get('example');
    let mounted = true;
    (async () => {
      try {
        // The page may have been reloaded because the service is away. Keep loading until it is back.
        if (initialId) await untilAvailable(() => app.openDocument(initialId), () => mounted, waiting);
        else if (example) await app.openExample(example);
        else if (m) await app.openDocument(m[1]);
        else {
          const docs = await app.services.persistence.list();
          if (docs.length) await app.openDocument(docs[0].id);
          else await app.newDocument();
        }
      } catch (e) {
        console.error(e);
        if (!services.native) app.notify('Storage is unavailable; changes will not be saved.', 'error');
        else if ((e as { status?: number })?.status === undefined) problem = 'This workbook could not be read. The stored workbook was not changed.';
      }
      if (source && app.docId === initialId) app.goToSource(source);
      ready = true;
    })();
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (app.editor) app.commitEdit('none');
      if (app.saving !== 'saved') {
        app.flushSave();
        e.preventDefault();
      }
    };
    const hash = () => {
      const mm = /#doc=([\w-]+)/.exec(location.hash);
      if (mm && mm[1] !== app.docId) app.flushSave().then(() => app.openDocument(mm[1]));
    };
    window.addEventListener('beforeunload', beforeUnload);
    if (!services.native) window.addEventListener('hashchange', hash);
    return () => {
      mounted = false;
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('hashchange', hash);
      app.dispose();
    };
  });
</script>

{#if services.native && !ready}
  <p role="status">{trying || !tryNow ? 'Loading workbook…' : stillAway ? 'The workbook still could not be loaded. Spreadsheets keeps trying.' : 'The workbook could not be loaded yet. Spreadsheets keeps trying.'}</p>
  {#if tryNow}<button class="retry" aria-disabled={trying} onclick={tryAgain}>Try again</button>{/if}
{:else if services.native && !app.docId}
  <p role="alert">{problem}</p><button onclick={()=>services.returnToLibrary?.()}>Return to Spreadsheets</button>
{:else}
<div class="app" data-ready={ready}>
  <Header {app} />
  {#if app.draftNotice}<p role="status">{app.draftNotice}</p>{/if}
  <p class="limited" role="status" hidden={!app.limitedNotice}>{app.limitedNotice}</p>
  {#if app.recoveredDraft && !app.readOnly}
    <div role="status">Unsaved workbook draft found.
      <button onclick={()=>app.recoverDraft()}>Restore draft</button>
      <button onclick={()=>app.downloadDraft()}>Download draft</button>
      <button onclick={()=>app.discardDraft()}>Discard draft</button>
    </div>
  {/if}
  <Toolbar {app} />
  {#if app.showFormulaBar}<FormulaBar {app} />{/if}
  <div class="work">
    <Grid {app} />
    <SidePanel {app} />
  </div>
  <BottomBar {app} />
</div>

{/if}

{#if app.menu}
  <Menu items={app.menu.items} x={app.menu.x} y={app.menu.y} onclose={() => { app.menu = null; app.focusGrid(); }} />
  <div class="menu-scrim" role="presentation" onpointerdown={() => (app.menu = null)}></div>
{/if}
<Popups {app} />
<Dialogs {app} />
<!-- Always there, and with a new element for each notice, so that a screen reader also reads the same text again. -->
<div role="status">
  {#key app.toast}
    {#if app.toast}
      <div class="toast" class:error={app.toast.kind === 'error'} data-testid="toast">{app.toast.text}</div>
    {/if}
  {/key}
</div>

<style>
  .retry[aria-disabled='true'] {opacity:.6;}
  .limited {margin:0;padding:6px 12px;background:var(--selected);}
  .app {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
  }
  .work {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .menu-scrim {
    position: fixed;
    inset: 0;
    z-index: 999;
  }
  .toast {
    position: fixed;
    left: 50%;
    bottom: 56px;
    transform: translateX(-50%);
    z-index: 1100;
    max-width: min(560px, calc(100vw - 24px));
    padding: var(--space-4) var(--space-6);
    border-radius: var(--radius-sm);
    background: #323232;
    color: #fff;
    box-shadow: var(--shadow-2);
    font-size: var(--text-md);
  }
  .toast.error {
    background: #8c1d18;
  }
</style>
