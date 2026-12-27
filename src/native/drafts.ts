import type {WorkbookJSON} from '../model/types';
import {untilAvailable} from './availability';

type Request = <T>(path:string,options?:RequestInit)=>Promise<T>;
export type Draft = {revision:number; content:WorkbookJSON};
type Stored = {slot:string; scope:string; updated:number; iv:Uint8Array<ArrayBuffer>; cipher:ArrayBuffer};

function result<T>(request:IDBRequest<T>):Promise<T> {
  return new Promise((resolve,reject) => {
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}

function database():Promise<IDBDatabase> {
  const request=indexedDB.open('fp.spreadsheets.encrypted-drafts',1);
  request.onupgradeneeded=()=>{
    request.result.createObjectStore('drafts',{keyPath:'slot'}).createIndex('scope','scope');
  };
  return result(request);
}

function write(db:IDBDatabase, operation:(store:IDBObjectStore)=>void):Promise<void> {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('drafts','readwrite',{durability:'strict'});
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error);
    operation(tx.objectStore('drafts'));
  });
}

export interface RecoveredDraft extends Draft { discard():Promise<void> }

const writing=new Set<Promise<void>>();
/** Resolves when every edit made so far is in its draft. */
export async function draftsWritten() {
  while (writing.size) await Promise.all(writing);
}

export class LocalDraftJournal {
  private id=crypto.randomUUID();
  private storage:Promise<{db:IDBDatabase; key:CryptoKey; scope:string; aad:Uint8Array<ArrayBuffer>}> | undefined;
  private queued:(()=>Draft) | null | undefined;
  private worker:Promise<void> | undefined;
  private dirty=false;
  private failing=false;
  private closed=false;
  private delay=1000;
  private timer:ReturnType<typeof setTimeout> | undefined;
  private offered=new Set<string>();

  constructor(private request:Request, private organization:string, private actor:string, private document:string,
              private onError:(failed:boolean)=>void) {}

  private open() {
    this.storage ??= this.connect().catch(error=>{
      this.storage=undefined;
      throw error;
    });
    return this.storage;
  }

  private async authorizeRecovery() {
    return this.request<{key:string}>('/workbooks?id='+encodeURIComponent(this.document)+'&operation=draft-key');
  }

  private async connect() {
    const aad=new TextEncoder().encode(JSON.stringify(['spreadsheets-draft-v1',this.organization,this.actor,this.document]));
    const scope=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',aad)),byte=>byte.toString(16).padStart(2,'0')).join('');
    const response=await this.authorizeRecovery();
    const key=await crypto.subtle.importKey('raw',
      Uint8Array.from(atob(response.key.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0)),
      'AES-GCM',false,['encrypt','decrypt']);
    return {db:await database(),key,scope,aad};
  }

  remember(snapshot:()=>Draft) {
    this.dirty=true;
    this.queue(snapshot);
  }

  confirmed() {
    if (!this.dirty) return;
    this.dirty=false;
    this.queue(null);
  }

  /** The editor is going away. A pending draft is written once more, and stored drafts stay for the next visit. */
  close() {
    this.closed=true;
    clearTimeout(this.timer);
    if (this.queued!==undefined) this.start();
  }

  private queue(operation:(()=>Draft) | null) {
    this.queued=operation;
    this.start();
  }

  private start() {
    if (this.worker) return;
    clearTimeout(this.timer);
    const worker=this.flush().then(done=>{
      writing.delete(worker);
      this.worker=undefined;
      if (done && this.queued!==undefined) this.start();
    });
    this.worker=worker;
    writing.add(worker);
  }

  /** Writes the newest snapshot. After a failure it stays queued and is tried again, also without another edit. */
  private async flush():Promise<boolean> {
    while (this.queued!==undefined) {
      const operation=this.queued;
      this.queued=undefined;
      try {
        const {db,key,scope,aad}=await this.open();
        const slot=scope+'/'+this.id;
        if (operation) {
          const entry=operation();
          const iv=crypto.getRandomValues(new Uint8Array(12));
          const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,
            new TextEncoder().encode(JSON.stringify(entry)));
          await write(db,store=>store.put({slot,scope,iv,cipher,updated:Date.now()} satisfies Stored));
        } else await write(db,store=>store.delete(slot));
        this.delay=1000;
        if (this.failing) this.onError(this.failing=false);
      } catch {
        if (this.queued===undefined) this.queued=operation;
        if (operation && this.dirty) this.onError(this.failing=true);
        if (!this.closed) this.timer=setTimeout(()=>this.start(),this.delay);
        this.delay=Math.min(this.delay*2,15_000);
        return false;
      }
    }
    return true;
  }

  /** The newest draft of an earlier visit that this journal has not returned yet. */
  async recovery():Promise<RecoveredDraft | undefined> {
    // A reload often happens because the service is away. The draft must still be offered when it is back.
    const until=Date.now()+120_000;
    const {db,key,scope,aad}=await untilAvailable(()=>this.open(),()=>Date.now()<until);
    const entries: Stored[]=await result(db.transaction('drafts').objectStore('drafts').index('scope').getAll(scope));
    for (const entry of entries.sort((a,b)=>b.updated-a.updated)) {
      if (entry.slot===scope+'/'+this.id || this.offered.has(entry.slot)) continue;
      try {
        const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:entry.iv,additionalData:aad},key,entry.cipher);
        const draft:Draft=JSON.parse(new TextDecoder().decode(clear));
        if (!Number.isSafeInteger(draft.revision) || !draft.content) continue;
        this.offered.add(entry.slot);
        return {...draft,discard:()=>write(db,store=>store.delete(entry.slot))};
      } catch { /* Invalid or unrelated ciphertext grants no access. */ }
    }
    return undefined;
  }
}
