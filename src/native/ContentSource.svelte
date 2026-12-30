<script lang="ts">
  // The page that the Shell opens when a member asks for the source of content in another application (PRD 0101).
  import {onMount} from 'svelte';
  import {change,type Request} from './services';
  import type {Source} from '../model/shown';

  let {request,reference,found,base}:{request:Request; reference:string; found:(book:string,source:Source|undefined)=>void; base:string}=$props();
  let missing=$state(false);
  let failed=$state(false);

  async function look() {
    failed=false;
    try {
      const {workbook,source,current}=await change<{workbook:string;source:Source;current:boolean}>(request,'/source','POST',{reference});
      // Rows may have moved since. Then only the workbook is opened.
      found(workbook,current?source:undefined);
    } catch(error) {
      const status=(error as {status?:number})?.status;
      missing=status===404 || status===400 || status===422;
      failed=!missing;
    }
  }
  onMount(()=>{void look();});
</script>

<section class="fp-library" aria-labelledby="source-heading">
  <h1 id="source-heading">Spreadsheets</h1>
  {#if missing}<p role="alert">The source is not available. It may have been deleted, or you do not have access to it.</p>
    <p><a href={base}>Show your spreadsheets</a></p>
  {:else if failed}<p role="alert">The source could not be opened. <button class="fp-button" type="button" onclick={look}>Try again</button></p>
  {:else}<p role="status">Opening the source…</p>{/if}
</section>
