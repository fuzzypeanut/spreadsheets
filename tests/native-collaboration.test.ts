import {describe,expect,it} from 'vitest';
import {Workbook} from '../src/model/workbook';
import type {Op,WorkbookJSON} from '../src/model/types';
import {withCells,type WorkbookDelta} from '../src/native/delta';
import {hostedServices,type Request} from '../src/native/services';
const failure=(status:number)=>Object.assign(new Error('HTTP '+status),{status});
const cellsOf=(content:WorkbookJSON)=>Object.fromEntries(content.sheets[0].cells.map(([row,col,cell])=>[row+':'+col,cell.v]));
const put=(content:WorkbookJSON,row:number,v:string)=>
  withCells(content,{cells:[{sheet:content.sheets[0].id,entries:[[row,0,{v}]]}]});

// The API's revision rules: an edit needs the current revision, and one reply holds at most three edits.
function service() {
  let content=Workbook.blank().toJSON();
  const edits:{revision:number;actor:string;delta:WorkbookDelta}[]=[];
  const state={beforeEdit:()=>{},beforeSync:()=>{},attempts:0,syncs:[] as number[],outage:false};
  const revision=()=>edits.length+1;
  const commit=(actor:string,delta:WorkbookDelta)=>{
    content=withCells(content,delta);
    edits.push({revision:revision()+1,actor,delta});
  };
  const peer=(row:number,v:string)=>commit('peer',{cells:[{sheet:content.sheets[0].id,entries:[[row,0,{v}]]}]});
  const request=(async(path:string,init?:RequestInit)=>{
    const query=new URLSearchParams(path.split('?')[1]);
    if (state.outage) throw init?.method==='PUT'?failure(0):new TypeError('Failed to fetch');
    if (query.get('operation')==='sync') {
      state.beforeSync();
      const since=Number(query.get('since'));
      state.syncs.push(since);
      return {revision:revision(),role:'editor',peers:[],reset:false,edits:edits.slice(since-1,since+2)};
    }
    if (query.get('operation')==='edit') {
      state.attempts++;
      state.beforeEdit();
      if (new Headers(init?.headers).get('If-Match')!=='"'+revision()+'"') throw failure(412);
      commit('me',JSON.parse(String(init?.body)));
      return {revision:revision()};
    }
    return {id:'book',title:content.title,revision:revision(),role:'editor',content};
  }) as Request;
  return {state,peer,request,stored:()=>cellsOf(content)};
}

async function open(request:Request) {
  const services=hostedServices(request,'me','household',()=>true);
  let shown=(await services.persistence.load('book'))!;
  const session=services.collaboration!.join('book',{id:'me',name:'You'},{
    onOps:ops=>{for (const op of ops) if (op.t==='cell') shown=withCells(shown,{cells:[{sheet:op.s,entries:[[op.r,op.c,op.cell]]}]});},
    rebaseCells:()=>true,
    canReceive:()=>true,
  } as Parameters<NonNullable<typeof services.collaboration>['join']>[2]);
  return {services,session,shown:()=>cellsOf(shown),content:()=>shown};
}

describe('native workbook collaboration',()=>{
  it('saves an edit while several members keep saving other cells',async()=>{
    const server=service();
    const {services,session,content}=await open(server.request);
    session.leave();
    services.collaboration!.join('book',{id:'me',name:'You'},{onOps(){},rebaseCells:()=>true,canReceive:()=>false} as never);
    let others=0;
    server.state.beforeEdit=()=>{if (others<5) server.peer(10+others++,'peer');};
    await services.persistence.save('book',put(content(),1,'mine'));
    expect(server.state.attempts).toBe(6);
    expect(server.stored()).toEqual({'1:0':'mine',...Object.fromEntries([0,1,2,3,4].map(n=>[(10+n)+':0','peer']))});
  });

  it('still refuses an edit to a cell another member changed',async()=>{
    const server=service();
    const {services,content}=await open(server.request);
    server.state.beforeEdit=()=>{server.state.beforeEdit=()=>{};server.peer(1,'theirs');};
    await expect(services.persistence.save('book',put(content(),1,'mine'))).rejects.toThrow('changed in another window');
    expect(server.stored()).toEqual({'1:0':'theirs'});
  });

  it('saves an edit made during an outage after others saved theirs',async()=>{
    const server=service();
    const {services,content}=await open(server.request);
    server.state.outage=true;
    const mine=put(content(),1,'mine');
    const error=await services.persistence.save('book',mine).catch((problem:unknown)=>problem);
    expect(services.transient!(error)).toBe(true);
    expect(services.transient!(failure(412))).toBe(false);
    server.state.outage=false;
    server.peer(2,'theirs');
    await services.persistence.save('book',mine);
    expect(server.stored()).toEqual({'1:0':'mine','2:0':'theirs'});
  });

  it('stops catching up with members who never pause, and saves from there once they do',async()=>{
    const server=service();
    const {services,session,content}=await open(server.request);
    session.leave();
    let mine=put(content(),1,'mine');
    services.collaboration!.join('book',{id:'me',name:'You'},{onOps(){},canReceive:()=>false,rebaseCells:(ops:Op[])=>{
      for (const op of ops) if (op.t==='cell') mine=withCells(mine,{cells:[{sheet:op.s,entries:[[op.r,op.c,op.cell]]}]});
      return true;
    }} as never);
    let others=0;
    // Four edits for every reply that holds three: the editor falls further behind with each request.
    server.state.beforeSync=()=>{
      if (server.state.syncs.length>500) throw new Error('The catch-up has no bound.');
      for (let edit=0;edit<4;edit++) server.peer(10+others++%50,'peer '+others);
    };
    server.state.beforeEdit=()=>{server.state.beforeEdit=()=>{};server.peer(10,'first');};
    const error=await services.persistence.save('book',mine).catch((problem:unknown)=>problem);
    expect(services.transient!(error)).toBe(true);
    expect(server.stored()['1:0']).toBeUndefined();
    const reached=server.state.syncs.at(-1)!;
    server.state.beforeSync=()=>{};
    const before=server.state.syncs.length;
    for (let round=0;round<10 && server.stored()['1:0']===undefined;round++) {
      await services.persistence.save('book',mine).catch((problem:unknown)=>{if (!services.transient!(problem)) throw problem;});
    }
    expect(server.state.syncs[before]).toBeGreaterThan(reached);
    expect(server.stored()).toEqual(cellsOf(mine));
    expect(server.stored()['1:0']).toBe('mine');
  });

  it('fetches the rest at once when a reply does not hold every new edit',async()=>{
    const server=service();
    const {session,shown}=await open(server.request);
    for (let row=0;row<12;row++) server.peer(row,'peer');
    await new Promise(resolve=>setTimeout(resolve,400));
    session.leave();
    expect(Object.keys(shown())).toHaveLength(12);
    expect(server.state.syncs.slice(0,4)).toEqual([1,4,7,10]);
  });
});

describe('the limit of the stored workbooks',()=>{
  it('names the reason and the remedy when no workbook can be stored',async()=>{
    const refusal=(code:string)=>hostedServices((async()=>{throw Object.assign(new Error('Refused.'),{status:413,code});}) as Request,'me','household',()=>true);
    const doc=Workbook.blank().toJSON();
    await expect(refusal('STORAGE_LIMIT').createWorkbook!(doc)).rejects.toThrow(/space for your workbooks is full.*Deleting workbooks does not free space.*administrator/);
    await expect(refusal('WORKBOOK_DENSE').createWorkbook!(doc)).rejects.toThrow(/too many cells with formats.*divide it/);
    await expect(refusal('WORKBOOK_LIMIT').createWorkbook!(doc)).rejects.toThrow('Refused.');
  });
});
