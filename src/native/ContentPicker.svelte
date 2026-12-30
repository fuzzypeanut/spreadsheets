<script lang="ts">
  // The page that the Shell opens in a dialog while a member inserts cells or a chart into another application (PRD 0101).
  // Nothing here may lead out of the dialog: the document behind it can have unsaved changes.
  import {onMount, tick} from 'svelte';
  import {normRect, rectName, type Rect} from '../engine/types';
  import {parseA1} from '../model/a1';
  import {MOST_COLUMNS, MOST_ROWS, shownTable, type Source} from '../model/shown';
  import {Workbook} from '../model/workbook';
  import {add, make, type Content} from './shown';
  import {api, loadWorkbook, type Request, type Summary} from './services';

  let {request,choose}:{request:Request; choose:(choice:{reference:string;name:string;live:boolean})=>void}=$props();
  let search=$state('');
  let found=$state<{items:Summary[];nextCursor:string|null}>({items:[],nextCursor:null});
  let pending=$state(true);
  let error=$state('');
  let book=$state.raw<{id:string;title:string;role:Summary['role'];revision:number;wb:Workbook}>();
  let sheet=$state('');
  let what=$state('cells');
  let range=$state('');
  let headerRow=$state(true);
  let headerColumn=$state(false);
  let storing=$state(false);
  let picture=$state<HTMLElement>();
  let unshown=$state('');
  let list=$state<HTMLElement>();
  let heading=$state<HTMLHeadingElement>();
  let timer:ReturnType<typeof setTimeout>;
  let latest=0;
  let closed=false;
  const time=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});

  async function load(after?:string) {
    const wanted=++latest;
    pending=true;
    error='';
    const query=new URLSearchParams({search,sort:'modified',view:'recent'});
    if (after) query.set('after',after);
    try {
      const next=await request<typeof found>(api+'?'+query);
      if (wanted===latest) found={items:after?[...found.items,...next.items]:next.items,nextCursor:next.nextCursor};
    } catch {
      if (wanted===latest) error='Could not load your spreadsheets. Search again to repeat it.';
    } finally {
      if (wanted===latest) pending=false;
    }
  }
  onMount(()=>{void load();return ()=>{closed=true;clearTimeout(timer);};});

  async function more() {
    if (pending || !found.nextCursor) return;
    const first=found.items.length;
    await load(found.nextCursor);
    await tick();
    // The button can be gone now.
    if (found.items.length>first) list?.querySelectorAll('button')[first]?.focus();
  }

  async function open(entry:{id:string},again=false) {
    const wanted=++latest;
    pending=true;
    error='';
    try {
      const saved=await loadWorkbook(request,api+'?id='+encodeURIComponent(entry.id));
      if (wanted!==latest) return;
      const wb=Workbook.fromJSON(saved.content);
      book={id:saved.id??entry.id,title:saved.title,role:saved.role,revision:saved.revision,wb};
      if (!again || !wb.hasSheet(sheet)) select(wb.sheets[0].id);
      else if (what!=='cells' && !wb.sheet(sheet).meta.charts.some(chart=>chart.id===what)) what='cells';
    } catch {
      if (wanted===latest) error='Could not open this spreadsheet.';
    } finally {
      if (wanted===latest) pending=false;
    }
    if (!again) {await tick();heading?.focus();}
  }

  /** Begins with everything that is written on the sheet, as far as it fits. */
  function select(id:string) {
    const wb=book!.wb;
    sheet=id;
    what='cells';
    let used:Rect|undefined;
    for (const [row,col,cell] of wb.sheet(id).toJSON().cells) {
      if ((cell.v===undefined || cell.v===null || cell.v==='') && cell.f===undefined) continue;
      used=used?{r1:Math.min(used.r1,row),c1:Math.min(used.c1,col),r2:Math.max(used.r2,row),c2:Math.max(used.c2,col)}:{r1:row,c1:col,r2:row,c2:col};
    }
    used??={r1:0,c1:0,r2:0,c2:0};
    range=rectName({...used,r2:Math.min(used.r2,used.r1+MOST_ROWS-1),c2:Math.min(used.c2,used.c1+MOST_COLUMNS-1)});
  }

  const charts=$derived(book?.wb.hasSheet(sheet)?book.wb.sheet(sheet).meta.charts:[]);
  const rect=$derived.by(()=>{
    const parsed=parseA1(range);
    if (!parsed || !book?.wb.hasSheet(sheet)) return null;
    const {rows,cols}=book.wb.sheet(sheet).meta.dims;
    const inside=normRect({r1:parsed.r1,c1:parsed.c1,r2:Math.min(parsed.r2,rows-1),c2:Math.min(parsed.c2,cols-1)});
    return parsed.r1<rows && parsed.c1<cols ? inside : null;
  });
  const source=$derived<Source|null>(what!=='cells'?{kind:'chart',sheet,chart:what}:rect?{kind:'range',sheet,...rect,headerRow,headerColumn}:null);
  const table=$derived(book && source?.kind==='range'?shownTable(book.wb,source):null);
  const problem=$derived(what!=='cells'?unshown
    :!rect?'Enter a range of this sheet, such as A1:D10.'
    :table==='large'?`Choose at most ${MOST_ROWS} rows and ${MOST_COLUMNS} columns, with less text.`
    :table==='later'?'This range has nothing to show: its cells are hidden or were not calculated.':'');

  $effect(()=>{
    const place=picture;
    unshown='';
    if (!place || !book || source?.kind!=='chart') return;
    let current=true;
    void make(book.wb,source).then(content=>{
      if (!current) return;
      if (typeof content==='string') {
        place.replaceChildren();
        unshown=content==='large'?'This chart is too large to be inserted.':'This chart has nothing to show.';
        return;
      }
      return drawn(content).then(canvas=>{if (current) place.replaceChildren(canvas);});
    }).catch(()=>{
      if (!current) return;
      place.replaceChildren();
      unshown='This chart cannot be shown.';
    });
    return ()=>{current=false;};
  });

  /** The policy of the workspace refuses pictures from data, so the preview is drawn. */
  async function drawn({alt,picture:{png,scale}={png:'',scale:1}}:Content) {
    const bitmap=await createImageBitmap(new Blob([Uint8Array.from(atob(png),letter=>letter.charCodeAt(0))],{type:'image/png'}));
    const canvas=document.createElement('canvas');
    canvas.width=bitmap.width;
    canvas.height=bitmap.height;
    canvas.style.maxWidth='100%';
    canvas.style.width=Math.min(1,270/(bitmap.height/scale))*bitmap.width/scale+'px';
    canvas.style.display='block';
    canvas.setAttribute('role','img');
    canvas.setAttribute('aria-label',alt);
    canvas.getContext('2d')!.drawImage(bitmap,0,0);
    bitmap.close();
    return canvas;
  }

  async function insert() {
    if (!book || !source || problem || storing || pending) return;
    storing=true;
    error='';
    const {id,role,revision,wb}=book;
    const live=role==='owner' || role==='editor';
    try {
      const content=await make(wb,source);
      if (typeof content==='string') throw new Error();
      const reference=await add(request,id,revision,source,content,live);
      if (!closed) choose({reference,name:content.name,live});
      return;
    } catch(reason) {
      const {status,code}=(reason??{}) as {status?:number;code?:string};
      if (closed) return;
      if (status===409) {
        await open({id},true);
        error='The spreadsheet has just been changed. Check the preview and insert it again.';
      } else error=code==='CONTENT_LIMIT'?'Other applications already show too much of this spreadsheet. Open it in Spreadsheets and remove some under Data.'
        :status===413 || status===422?'This content is too large to be inserted.'
        :'The content could not be inserted. Try again.';
    } finally {storing=false;}
  }
</script>

<section class="fp-library picker" aria-labelledby="picker-heading">
  {#if !book}
    <h2 id="picker-heading" tabindex="-1" bind:this={heading}>Choose a spreadsheet</h2>
    <input class="fp-input" type="search" aria-label="Search spreadsheets" placeholder="Search spreadsheets" maxlength="256" bind:value={search}
      oninput={()=>{clearTimeout(timer);timer=setTimeout(load,180);}}>
    <p role="status">{pending?'Loading spreadsheets…':found.items.length?(search?`${found.items.length}${found.nextCursor?' or more':''} ${found.items.length===1&&!found.nextCursor?'spreadsheet':'spreadsheets'} found.`:''):search?'No spreadsheet has this name.':'You have no spreadsheets yet.'}</p>
    <ul bind:this={list}>
      {#each found.items as entry (entry.id)}
        <li><button type="button" disabled={pending} onclick={()=>open(entry)}><strong>{entry.title}</strong><time datetime={entry.updatedAt}>{time.format(new Date(entry.updatedAt))}</time></button></li>
      {/each}
    </ul>
    {#if found.nextCursor}<button class="fp-button" type="button" aria-disabled={pending} onclick={more}>Show more</button>{/if}
  {:else}
    <h2 id="picker-heading" tabindex="-1" bind:this={heading}>{book.title}</h2>
    <form onsubmit={event=>{event.preventDefault();void insert();}}>
      <div class="fields">
        <label>Sheet <select class="fp-input" value={sheet} onchange={event=>select(event.currentTarget.value)}>
          {#each book.wb.sheets as one (one.id)}<option value={one.id}>{one.name}</option>{/each}
        </select></label>
        {#if charts.length}
          <label>What to insert <select class="fp-input" bind:value={what}><option value="cells">Cells</option>
            {#each charts as chart,index (chart.id)}<option value={chart.id}>Chart: {chart.title || 'without a title, number '+(index+1)}</option>{/each}
          </select></label>
        {/if}
        {#if what==='cells'}
          <label>Range <input class="fp-input range" bind:value={range} autocomplete="off" spellcheck="false" aria-invalid={!!problem} aria-describedby="picker-problem"></label>
          <label class="check"><input type="checkbox" bind:checked={headerRow}> First row has headings</label>
          <label class="check"><input type="checkbox" bind:checked={headerColumn}> First column has headings</label>
        {/if}
      </div>
      <p id="picker-problem" class="problem" role="status">{problem}</p>
      {#if what!=='cells'}<div class="preview picture" hidden={!!unshown} bind:this={picture}></div>
      {:else if table && typeof table==='object'}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="preview" role="region" aria-label="Preview" tabindex="0">
          <table><tbody>
            {#each table.rows as cells,row (row)}
              <tr>{#each cells as cell,index (index)}
                <svelte:element this={cell.header?'th':'td'} scope={cell.header==='column'?'col':cell.header==='row'?'row':undefined}
                  colspan={cell.colspan} rowspan={cell.rowspan} class={[cell.align,cell.bold&&'bold',cell.italic&&'italic']}>{cell.text}</svelte:element>
              {/each}</tr>
            {/each}
          </tbody></table>
        </div>
      {/if}
      {#if book.role!=='owner' && book.role!=='editor'}<p>You can view this spreadsheet but not change it, so only a fixed copy can be inserted.</p>{/if}
      <footer>
        <button class="fp-button" type="button" disabled={storing} onclick={async()=>{book=undefined;error='';await tick();heading?.focus();}}>Choose another spreadsheet</button>
        <button class="fp-button" data-variant="primary" type="submit" aria-disabled={storing || pending || !source || !!problem}>{storing?'Inserting…':'Insert'}</button>
      </footer>
    </form>
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
</section>

<style>
  .picker {color:var(--fp-color-text);font-family:var(--fp-font-ui);}
  h2 {margin:0 0 .75rem;font-size:1.12rem;overflow-wrap:anywhere;}
  h2:focus {outline:none;}
  ul {list-style:none;margin:0 0 1rem;padding:0;border:1px solid var(--divider);border-radius:var(--radius);}
  ul:empty {display:none;}
  li+li {border-top:1px solid var(--divider);}
  li button {display:flex;flex-wrap:wrap;gap:.25rem 1rem;justify-content:space-between;width:100%;min-height:var(--control-height);padding:.5rem .75rem;border:0;background:var(--surface);color:var(--text);font:inherit;text-align:start;cursor:pointer;}
  li button:hover {background:var(--selected);}
  strong {overflow-wrap:anywhere;}
  time {color:var(--muted);font-size:.83rem;}
  .fields {display:flex;flex-wrap:wrap;align-items:end;gap:.75rem 1rem;}
  label {display:grid;gap:.25rem;}
  .check {display:flex;align-items:center;gap:.4rem;min-height:var(--control-height);}
  .range {width:9rem;}
  .problem {min-height:1.4em;margin:.5rem 0;}
  .preview {max-height:18rem;overflow:auto;border:1px solid var(--divider);border-radius:var(--radius);background:#fff;color:#000;}
  .picture {max-height:none;}
  [aria-disabled=true] {opacity:.65;cursor:default;}
  table {border-collapse:collapse;}
  th,td {border:1px solid #c4c7c5;padding:.2rem .5rem;white-space:pre-wrap;font-weight:normal;text-align:left;vertical-align:top;}
  th {background:#edf2fa;font-weight:bold;}
  .center {text-align:center;}
  .right {text-align:right;}
  .bold {font-weight:bold;}
  .italic {font-style:italic;}
  footer {display:flex;flex-wrap:wrap;justify-content:end;gap:.65rem;margin-top:1rem;}
</style>
