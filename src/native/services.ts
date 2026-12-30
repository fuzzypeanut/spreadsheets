import type { WorkbookJSON } from '../model/types';
import type { AccessLevel, CollaborationHandlers, DiscussionThread, Presence, Revision, Services } from '../services/types';
import { files } from '../io/files';
import { workbookComments } from '../services/local';
import {transient,watched} from './availability';
import {LocalDraftJournal} from './drafts';
import {cellOnly,cellOps,disjoint,emptyDelta,headers,withCells,workbookDelta,type WorkbookDelta} from './delta';
import {ShownContent} from './shown';

export type Request = <T>(path: string, init?: RequestInit) => Promise<T>;
export interface Summary { id: string; title: string; revision: number; updatedAt: string; role: AccessLevel; starred: boolean; preview: string[][] }
interface Saved extends Summary { content: WorkbookJSON }
interface SyncState {
  role:AccessLevel; revision:number; reset:boolean;
  peers:{actor:string;selection:{sheetId:string;row:number;col:number;r2:number;c2:number}}[];
  edits:{revision:number;actor:string;delta:WorkbookDelta}[];
}
// One save asks at most this often for the edits of others. Each refused attempt asks at least once, so this also
// bounds the attempts. What was fetched is kept, and the next save continues from there.
const CATCH_UP_REQUESTS=60;
// `transient` accepts this status: the edit does not conflict, and the editor keeps its draft and saves again.
const busy=()=>Object.assign(new Error('Other members are changing this workbook. Your edits are kept and will be saved.'),{status:429});
interface WorkbookChunk extends Summary {offset:number; nextOffset:number|null; contentChunk:string}

const lists=['merges','condFormats','validations','charts','comments','rowSizes','colSizes','hiddenRows','hiddenCols'] as const;
/** The service stores only workbooks of this form. The editor would show another one in part, or as a blank workbook. */
function readable(saved:Saved):Saved {
  const sheets:unknown=saved.content?.sheets;
  if (!Array.isArray(sheets) || !sheets.length || !sheets.every(({meta,cells})=>
    lists.every(list=>meta[list]===undefined || Array.isArray(meta[list])) && meta.dims!==null && meta.frozen!==null &&
    Array.isArray(cells) && cells.every(cell=>Array.isArray(cell) && !!cell[2] && typeof cell[2]==='object'))) {
    throw new Error('The stored workbook cannot be read.');
  }
  return saved;
}

export async function loadWorkbook(request:Request,path:string):Promise<Saved> {
  try { return readable(await request<Saved>(path)); }
  catch(error) {
    if ((error as {status?:number})?.status!==413) throw error;
  }
  const route=path+'&operation=chunk';
  const first=await request<WorkbookChunk>(route);
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const fragments:string[]=[];
  let current=first;
  for (let count=0;count<48;count++) {
    const base64=current.contentChunk.replaceAll('-','+').replaceAll('_','/');
    const data=Uint8Array.from(atob(base64),letter=>letter.charCodeAt(0));
    fragments.push(decoder.decode(data,{stream:current.nextOffset!==null}));
    if (current.nextOffset===null) {
      return readable({...first,role:current.role,content:JSON.parse(fragments.join('')) as WorkbookJSON});
    }
    const offset=current.nextOffset;
    if (offset!==current.offset+data.length || data.length!==512*1024) break;
    const version=path.includes('&version=')?'':'&version='+first.revision;
    current=await request<WorkbookChunk>(route+version+'&offset='+offset);
    if (current.offset!==offset || current.revision!==first.revision || current.id!==first.id) break;
  }
  throw new Error('Could not read the complete workbook.');
}
const gatewayLimit=4*1024*1024;
const maxWorkbook=24*1024*1024;
const chunkSize=512*1024;

async function uploadWorkbook(request:Request,organization:string,actor:string,bytes:Uint8Array<ArrayBuffer>) {
  if (bytes.length>maxWorkbook) throw new Error('This workbook exceeds the current 24 MiB storage limit.');
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
  const scope=new TextEncoder().encode(JSON.stringify(['spreadsheet-import-v1',organization,actor,digest]));
  const key='fp.sheets.import.'+Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',scope)),byte=>byte.toString(16).padStart(2,'0')).join('');
  let id=crypto.randomUUID() as string;
  let known=false;
  try {
    const resumed=localStorage.getItem(key);
    if (resumed && /^[0-9a-f-]{36}$/i.test(resumed)) {id=resumed;known=true;}
    else localStorage.setItem(key,id);
  } catch { /* The authenticated upload API remains available without browser storage. */ }
  const route=(upload:string)=>api+'?operation=import&id='+encodeURIComponent(upload);
  let offset=0;
  if (known) {
    try {
      const saved=await request<{received:number;completed:boolean}>(route(id));
      offset=saved.received;
    } catch(error) {
      if ((error as {status?:number})?.status!==404) throw error;
    }
  }
  if (!Number.isSafeInteger(offset) || offset<0 || offset>bytes.length ||
      (offset!==bytes.length && offset%chunkSize!==0)) throw new Error('The saved import has an invalid upload position.');
  while (offset<bytes.length) {
    const end=Math.min(offset+chunkSize,bytes.length);
    let binary='';
    for (let cursor=offset;cursor<end;cursor+=4096) {
      binary+=String.fromCharCode(...bytes.subarray(cursor,Math.min(cursor+4096,end)));
    }
    const part=btoa(binary).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
    const received=await change<{received:number}>(request,route(id)+'&offset='+offset,'PUT',{data:part});
    if (received.received!==end) throw new Error('The workbook import did not confirm the uploaded part.');
    offset=end;
  }
  const created=await change<{id:string;revision:number}>(request,route(id)+'&offset='+bytes.length,'POST');
  try {localStorage.removeItem(key);} catch { /* The stored position contains no workbook content. */ }
  return created;
}
export const api = '/workbooks';

export function change<T>(request: Request, path: string, method: string, value?: unknown, revision?: number, operationId: string = crypto.randomUUID()) {
  const body=value === undefined ? undefined : JSON.stringify(value);
  if (body!==undefined && new Blob([body]).size>gatewayLimit) {
    throw new Error('This workbook exceeds the current 4 MiB save limit. Download a recovery copy.');
  }
  const headers = new Headers({'Idempotency-Key': operationId});
  if (value !== undefined) headers.set('Content-Type','application/json');
  if (revision !== undefined) headers.set('If-Match',`"${revision}"`);
  return request<T>(path,{method,headers,body});
}

/** The text for a refusal that trying again cannot change, or OTHERWISE. */
export const explained=(error:unknown,otherwise:string)=>{
  const code=(error as {code?:string})?.code;
  if (code==='STORAGE_LIMIT') return 'The space for your workbooks is full, so no new one can be stored. Deleting workbooks does not free space. An administrator can raise the limit.';
  if (code==='WORKBOOK_DENSE') return 'This workbook has too many cells with formats or other details to be stored. Remove some, or divide it into several workbooks.';
  return otherwise;
};

export class SaveConflict extends Error {}
export function hostedServices(request: Request, actor: string, organization:string, navigate: (path: string) => boolean): Services {
  request = watched(request);
  const revisions = new Map<string,number>();
  const roles = new Map<string,AccessLevel>();
  const savedWorkbooks = new Map<string,WorkbookJSON>();
  const open = new Map<string,CollaborationHandlers>();
  const shown = new Map<string,ShownContent>();
  /** Saves without a known result. Without a delta, the whole workbook is sent. The same key applies one at most once. */
  interface Operation {key:string;revision:number;delta?:WorkbookDelta;content:WorkbookJSON}
  const pending = new Map<string,Operation>();
  const path = (id: string) => api+'?id='+encodeURIComponent(id);
  const send = async (id:string,operation:Operation) => {
    const {key,revision,delta,content}=operation;
    pending.set(id,operation);
    try {
      const saved=delta
        ? await change<Summary>(request,path(id)+'&operation=edit','PUT',delta,revision,key)
        : await change<Summary>(request,path(id),'PUT',{title:content.title,content},revision,key);
      pending.delete(id);
      // The workbook may have been read again, with later changes of others, before this answer came. Never go back.
      if (saved.revision>(revisions.get(id)??0)) {
        revisions.set(id,saved.revision);
        savedWorkbooks.set(id,content);
      }
      return saved;
    } catch(error) {
      // Without a readable answer the save may be stored. It is then sent again unchanged.
      if ((error as {status?:number})?.status && !transient(error)) pending.delete(id);
      throw error;
    }
  };
  const snapshot = async (id: string, doc: WorkbookJSON) => {
    const revision = revisions.get(id);
    if (revision === undefined) throw new Error('Open the workbook before saving.');
    try {
      return await send(id,{key:crypto.randomUUID(),revision,content:doc});
    } catch (error) {
      if ((error as {status?:number})?.status===412) throw new SaveConflict('This workbook changed in another window.');
      throw error;
    }
  };
  // Applies the edits other members saved since the revision held here to the open workbook and its saved base.
  // False when one of them overlaps the pending edit or changes more than cells.
  const catchUp = async (id:string,delta:WorkbookDelta,budget:{requests:number}):Promise<boolean> => {
    const accept=(remote:WorkbookDelta,base:WorkbookJSON) =>
      disjoint(delta,remote) && !!open.get(id)?.rebaseCells?.(cellOps(remote),base);
    for (;;) {
      if (budget.requests--<=0) throw busy();
      const from=revisions.get(id)!;
      const base=savedWorkbooks.get(id)!;
      const state=await request<SyncState>(path(id)+'&operation=sync&since='+from);
      if (state.revision===from) return true;
      if (state.reset || !state.edits.length) {
        const fresh=await loadWorkbook(request,path(id));
        if (!accept(workbookDelta(base,fresh.content),base)) return false;
        revisions.set(id,fresh.revision);
        savedWorkbooks.set(id,fresh.content);
        shown.get(id)?.gap(fresh.revision);
        continue;
      }
      let current=base;
      for (const edit of state.edits) {
        if (!accept(edit.delta,current)) return false;
        current=withCells(current,edit.delta);
        savedWorkbooks.set(id,current);
        revisions.set(id,edit.revision);
      }
    }
  };
  const save = async (id:string,doc:WorkbookJSON,budget:{requests:number;repeated?:boolean}={requests:CATCH_UP_REQUESTS}):Promise<void> => {
    const previous=savedWorkbooks.get(id);
    const revision=revisions.get(id);
    if (!previous || revision===undefined) throw new Error('Open the workbook before saving.');
    const retry=pending.get(id);
    if (retry) {
      try { await send(id,retry); }
      catch(error) {
        // A refused edit was never saved: its cells are still part of doc.
        if ((error as {status?:number})?.status!==412) throw error;
      }
      return save(id,doc,{...budget,repeated:true});
    }
    const delta=workbookDelta(previous,doc);
    if (emptyDelta(delta)) return;
    // Rows that are inserted and deleted in one save can look like a change of cells only. Others must see that cells moved.
    if (budget.repeated) shown.get(id)?.unsure();
    if (shown.get(id)?.moving) delta.sheets??=headers(doc);
    if (delta.cells.reduce((count,sheet)=>count+sheet.entries.length,0)>50_000 ||
        new Blob([JSON.stringify(delta)]).size>2*1024*1024) {
      await snapshot(id,doc);
      return;
    }
    try {
      await send(id,{key:crypto.randomUUID(),revision,delta,content:doc});
    } catch(error) {
      if ((error as {status?:number})?.status!==412) throw error;
      if (await catchUp(id,delta,budget)) return save(id,withCells(savedWorkbooks.get(id)!,delta),budget);
      throw new SaveConflict('This workbook changed in another window. Download a recovery copy before reopening it.');
    }
  };
  return {
    native:true,
    transient,
    identity:{currentUser:async () => ({id:actor,name:'You'})},
    persistence:{
      async list() {
        const {items}=await request<{items:Summary[]}>(api);
        return items.map(item => ({...item,updatedAt:Date.parse(item.updatedAt)}));
      },
      async load(id) {
        const saved=await loadWorkbook(request,path(id));
        revisions.set(id,saved.revision);
        roles.set(id,saved.role);
        savedWorkbooks.set(id,saved.content);
        return saved.content;
      },
      async save(id,doc) {
        try { await save(id,doc); }
        catch(error) {
          const reason=explained(error,'');
          throw reason ? new Error(reason) : error;
        }
      },
      async remove(id) { await change(request,path(id),'DELETE',undefined,revisions.get(id)); },
    },
    async createWorkbook(doc) {
      const bytes=new TextEncoder().encode(JSON.stringify(doc));
      try {
        const created=bytes.length+1024<=gatewayLimit
          ? await change<Summary>(request,api,'POST',{title:doc.title,content:doc})
          : await uploadWorkbook(request,organization,actor,bytes);
        navigate('/workbook/'+created.id);
      } catch(error) {
        const reason=explained(error,'');
        throw reason ? new Error(reason) : error;
      }
    },
    navigateWorkbook: id => navigate('/workbook/'+id),
    returnToLibrary: () => navigate('/'),
    collaboration:{
      join(id,_user,handlers) {
        open.set(id,handlers);
        let closed=false;
        let timer:ReturnType<typeof setTimeout>;
        let position:Omit<Presence,'user'>|undefined;
        const refresh=async()=>{
          const from=revisions.get(id);
          let behind=false;
          try {
            if (closed || from===undefined) return;
            const route=path(id)+'&operation=sync&since='+from;
            const selection=position;
            const state=await request<SyncState>(route,selection?{method:'POST',headers:{'Content-Type':'application/json'},
              body:JSON.stringify({sheetId:selection.sheetId,row:selection.row,col:selection.col,
                r2:selection.range?.r2??selection.row,c2:selection.range?.c2??selection.col})}:undefined);
            if (closed) return;
            roles.set(id,state.role);
            handlers.onAccess?.(state.role);
            handlers.onPresence?.(state.peers.map(({actor,selection})=>({
              user:{id:actor,name:'Collaborator '+actor.slice(0,6),color:'#9334e6'},
              sheetId:selection.sheetId,row:selection.row,col:selection.col,
              range:{r1:selection.row,c1:selection.col,r2:selection.r2,c2:selection.c2},
            })));
            if (!handlers.canReceive?.() || revisions.get(id)!==from || state.revision===from) return;
            if (state.reset || state.edits.some(edit=>!cellOnly(edit.delta))) {
              const fresh=await loadWorkbook(request,path(id));
              if (closed || !handlers.canReceive?.() || revisions.get(id)!==from) return;
              handlers.onSnapshot?.(fresh.content);
              savedWorkbooks.set(id,fresh.content);
              revisions.set(id,fresh.revision);
              shown.get(id)?.reset(fresh.revision);
            } else {
              let current=savedWorkbooks.get(id);
              if (!current) return;
              for (const edit of state.edits) {
                handlers.onOps(cellOps(edit.delta),{id:edit.actor,name:'Collaborator'});
                current=withCells(current,edit.delta);
                revisions.set(id,edit.revision);
              }
              savedWorkbooks.set(id,current);
              // A reply holds a few edits. Fetch the rest at once, or a busy workbook falls further behind.
              behind=revisions.get(id)!<state.revision;
            }
          } catch(error) {
            const status=(error as {status?:number})?.status;
            if (!closed && (status===401 || status===403 || status===404)) {
              closed=true;
              open.delete(id);
              handlers.onAccess?.(null);
            }
          } finally {
            if (!closed) timer=setTimeout(refresh,behind?0:900);
          }
        };
        timer=setTimeout(refresh,0);
        return {
          send() {},
          updatePresence(next) {position=next;},
          leave() {closed=true;clearTimeout(timer);open.delete(id);},
        };
      },
    },
    revisions:{
      paused:false,
      more:false,
      async list(id,before) {
        const {items,before:next,paused}=await request<{items:{revision:number;actor:string;changedAt:string}[];before:number|null;paused?:boolean}>(
          path(id)+'&history=true'+(before?'&before='+encodeURIComponent(before):''));
        this.more=!!next;
        this.paused=!!paused;
        return items.map(item=>({id:String(item.revision),docId:id,label:'Revision '+item.revision,author:item.actor===actor?'You':item.actor,createdAt:Date.parse(item.changedAt)}));
      },
      async create(id,doc) {
        const changed=await snapshot(id,doc);
        const result:Revision={id:String(changed.revision),docId:id,label:'Revision '+changed.revision,author:'You',createdAt:Date.now()};
        return result;
      },
      async restore(id,version,ready) {
        await change<Summary>(request,path(id)+'&operation=restore&version='+encodeURIComponent(version),'PUT',undefined,revisions.get(id));
        const saved=await loadWorkbook(request,path(id));
        if (!ready()) return undefined;
        revisions.set(id,saved.revision);
        savedWorkbooks.set(id,saved.content);
        pending.delete(id);
        // The editor replaces its workbook first.
        setTimeout(()=>{shown.get(id)?.reset(saved.revision);void shown.get(id)?.renew();});
        return saved.content;
      },
      async get(id,version) { return (await loadWorkbook(request,path(id)+'&version='+encodeURIComponent(version))).content; },
    },
    sharing:{
      async access(id) {
        const known=roles.get(id);
        if (!known) throw new Error('Open the workbook before checking access.');
        return known;
      },
      async members(id) {
        const {entries}=await request<{entries:{recipient?:string;groupId?:string;role:AccessLevel}[]}>(path(id)+'&operation=sharing');
        return entries.map(entry=>({principal:entry.recipient??entry.groupId!,role:entry.role}));
      },
      async setMember(id,principal,role) {
        await change(request,path(id)+'&operation=sharing','PUT',{recipient:principal,role:role??'revoked'});
      },
    },
    shown(id,settled) {
      const content=new ShownContent(request,id,()=>{
        const wb=settled(),revision=revisions.get(id);
        return wb && revision!==undefined ? {wb,revision} : undefined;
      },revisions.get(id));
      shown.set(id,content);
      return {
        changed:event=>content.changed(event),
        saving:()=>content.saving(),
        saved:()=>content.saved(revisions.get(id)!),
        reset:()=>content.reset(),
        renew:()=>content.renew(),
        list:()=>content.list(),
        choose:(result,source)=>content.choose(result,source),
        remove:result=>content.remove(result),
        close:()=>{content.close();if (shown.get(id)===content) shown.delete(id);},
      };
    },
    localDraft(id,onError) {
      const journal=new LocalDraftJournal(request,organization,actor,id,onError);
      return {
        remember(snapshot) {
          const revision=revisions.get(id);
          if (revision!==undefined) journal.remember(()=>({revision,content:snapshot()}));
        },
        confirmed:()=>journal.confirmed(),
        close:()=>journal.close(),
        recovery:()=>journal.recovery(),
        revision:()=>revisions.get(id),
      };
    },
    discussions:{
      async list(id,sheet) {
        return (await request<{threads:DiscussionThread[]}>(path(id)+'&operation=comment&sheet='+encodeURIComponent(sheet))).threads;
      },
      async change(id,body) {
        await change(request,path(id)+'&operation=comment','POST',body);
      },
    },
    comments:wb=>workbookComments(wb,()=> "You"),
    files:{
      ...files,
      async importFile(file) {
        const result=await files.importFile(file);
        const bytes=new TextEncoder().encode(JSON.stringify(result.doc));
        if (bytes.length>maxWorkbook) throw new Error('This workbook exceeds the current 24 MiB storage limit.');
        if (bytes.length+1024<=gatewayLimit) {
          await change(request,api+'?operation=validate','POST',{title:result.doc.title,content:result.doc});
        }
        return result;
      },
    },
  };
}
