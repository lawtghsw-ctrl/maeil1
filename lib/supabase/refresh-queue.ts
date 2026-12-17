// Serialize refreshes. Calls made during a fetch request one trailing fetch,
// so a save cannot be hidden by an older response finishing afterwards.
export function createRefreshQueue(run:(tables:ReadonlySet<string>|null)=>Promise<void>){
 let pending:Set<string>|null|undefined;
 let active:Promise<void>|undefined;
 return function refresh(tables?:readonly string[]):Promise<void>{
  if(!tables)pending=null;
  else if(pending!==null){pending??=new Set();for(const table of tables)pending.add(table)}
  if(!active)active=Promise.resolve().then(async()=>{
   while(pending!==undefined){const next=pending;pending=undefined;await run(next)}
  }).finally(()=>{active=undefined});
  return active;
 };
}

type RowsResult<T>={data:T[]|null;error:{message:string}|null};
export const READ_TIMEOUT_MS=30_000;
// Cache belongs to one mounted provider, never to a shared server/session.
export function createTableLoader({timeoutMs=READ_TIMEOUT_MS}:{timeoutMs?:number}={}){
 const cache=new Map<string,RowsResult<unknown>>();
 const requests=new Map<string,symbol>();
 return async function load<T>(table:string,reload:boolean,fetch:(signal:AbortSignal)=>PromiseLike<RowsResult<T>>):Promise<RowsResult<T>>{
  if(!reload&&cache.has(table))return cache.get(table) as RowsResult<T>;
  // A failed refresh must not reuse stale rows alongside newer related tables.
  cache.delete(table);
  const request=Symbol(table);requests.set(table,request);
  const controller=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  // The Promise deadline also covers SDK/auth waits which may ignore abort.
  const result=await new Promise<RowsResult<T>>(resolve=>{
   timer=setTimeout(()=>{
    resolve({data:null,error:{message:"데이터 조회 시간이 초과되었습니다. 잠시 후 다시 시도해주세요."}});
    controller.abort();
   },timeoutMs);
   Promise.resolve().then(()=>fetch(controller.signal)).then(resolve,failure=>{
    resolve({data:null,error:{message:failure instanceof Error?failure.message:String(failure)}});
   });
  }).finally(()=>{if(timer!==undefined)clearTimeout(timer)});
  // A superseded or expired request must never repopulate a newer table cache.
  if(requests.get(table)===request){
   requests.delete(table);
   if(!result.error&&!controller.signal.aborted)cache.set(table,result);
  }
  return result;
 };
}

// Avoid publishing a new store and resetting downstream memo/effect work when
// a fallback poll returned the same values (including nested contact lists).
export function reuseUnchangedRows<T>(previous:T[],next:T[]):T[]{
 return previous.length===next.length&&JSON.stringify(previous)===JSON.stringify(next)?previous:next;
}

export function groupBy<T>(rows:readonly T[],key:(row:T)=>string):Map<string,T[]>{
 const groups=new Map<string,T[]>();
 for(const row of rows){const id=key(row);const group=groups.get(id);if(group)group.push(row);else groups.set(id,[row])}
 return groups;
}
