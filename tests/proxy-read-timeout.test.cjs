const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript');

function load(file,requireModule){
 const module={exports:{}};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
  {module,exports:module.exports,require:requireModule,setTimeout,clearTimeout,Error,process:{env:{}}});
 return module.exports;
}
function fixture(getClaims){
 const calls={claims:0};
 class NextResponse{
  constructor(body='',options={}){this.body=body;this.status=options.status||200;this.headers=new Headers(options.headers);this.cookies={set(){}}}
  static next(){return new NextResponse()}
  static redirect(url){return new NextResponse('',{status:307,headers:{Location:String(url)}})}
 }
 const deadline=load('lib/supabase/read-deadline.ts',require);
 const {updateSession}=load('lib/supabase/proxy.ts',name=>{
  if(name==='next/server')return {NextResponse};
  if(name==='@/lib/supabase/read-deadline')return deadline;
  if(name==='@supabase/ssr')return {createServerClient:()=>({auth:{getClaims:()=>{calls.claims++;return getClaims()}}})};
  return require(name);
 });
 const request=path=>{
  const nextUrl=new URL('https://maeil1.vercel.app'+path);
  nextUrl.clone=()=>new URL(nextUrl);
  return {nextUrl,cookies:{getAll:()=>[],set(){}}};
 };
 return {updateSession,request,calls};
}

test('an unresolved session lookup returns a retryable 503 instead of hanging or granting access',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const screen=fixture(()=>new Promise(()=>{}));
 const pending=screen.updateSession(screen.request('/customers'));
 await Promise.resolve();
 t.mock.timers.tick(10_000);
 const response=await pending;
 assert.equal(response.status,503);
 assert.equal(response.headers.get('cache-control'),'no-store');
 assert.equal(response.headers.get('retry-after'),'5');
 assert.match(response.body,/새로고침/);
 assert.equal(response.headers.get('location'),null);
});

test('a session transport failure is contained and a later fresh request can recover',async()=>{
 let offline=true;
 const screen=fixture(()=>offline?Promise.reject(new Error('offline')):Promise.resolve({data:{claims:{sub:'known-user'}}}));
 assert.equal((await screen.updateSession(screen.request('/customers'))).status,503);
 offline=false;
 assert.equal((await screen.updateSession(screen.request('/customers'))).status,200);
});

test('normal signed-in, signed-out and expired-session redirects retain their destinations',async()=>{
 for(const [result,path,status,destination] of [
  [{data:{claims:{sub:'known-user'}}},'/customers',200,null],
  [{data:{claims:{sub:'known-user'}}},'/login',307,'/'],
  [{data:null},'/customers',307,'/login'],
  [{data:null,error:{message:'expired'}},'/customers',307,'/login'],
  [{data:null},'/login',200,null],
 ]){
  const screen=fixture(async()=>result),response=await screen.updateSession(screen.request(path));
  assert.equal(response.status,status);
  assert.equal(response.headers.get('location'),destination?'https://maeil1.vercel.app'+destination:null);
 }
});

test('external intake callbacks continue to bypass interactive session checks',async()=>{
 const screen=fixture(()=>{throw new Error('must not ask for an interactive session')});
 for(const path of ['/api/meta/webhook','/api/google-sheet/lead'])assert.equal((await screen.updateSession(screen.request(path))).status,200);
 assert.equal(screen.calls.claims,0);
});
