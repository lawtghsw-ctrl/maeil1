const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript');

function compile(file,dependencies={},globals={}){
 const module={exports:{}};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText,{module,exports:module.exports,Promise,Error,RangeError,AbortController,setTimeout,clearTimeout,require:name=>{if(!(name in dependencies))throw Error('Unexpected dependency '+name);return dependencies[name]},...globals});
 return module.exports;
}
const deadline=compile('lib/supabase/read-deadline.ts');
const shortDeadline={...deadline,withReadDeadline:run=>deadline.withReadDeadline(run,15)};
const jsx={jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props})};
const plain=value=>JSON.parse(JSON.stringify(value));
function nodes(value){
 if(Array.isArray(value))return value.flatMap(nodes);
 if(!value||typeof value!=='object')return [];
 if(typeof value.type==='function')return nodes(value.type(value.props));
 return [value,...nodes(value.props?.children)];
}
function text(value){
 if(Array.isArray(value))return value.map(text).join('');
 if(value===null||value===undefined||value===false)return '';
 if(typeof value==='object')return typeof value.type==='function'?text(value.type(value.props)):text(value.props?.children);
 return String(value);
}
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};}
const success={data:{user:{id:'user-fixture'},session:{access_token:'fixture'}},error:null};

test('deadline settles one operation, handles sync failures and does not retry a timed-out operation',async()=>{
 let calls=0;
 assert.equal(await deadline.withReadDeadline(async()=>{calls++;return 42},100),42);assert.equal(calls,1);
 await assert.rejects(deadline.withReadDeadline(()=>{throw Error('sync fixture')},100),/sync fixture/);
 const held=deferred();calls=0;
 await assert.rejects(deadline.withReadDeadline(()=>{calls++;return held.promise},10),error=>error instanceof deadline.ReadDeadlineError&&error.code==='READ_DEADLINE_EXCEEDED');
 assert.equal(calls,1);held.resolve('late');await Promise.resolve();assert.equal(calls,1);
});

test('deadline consumes a late rejection after timeout instead of producing an unhandled rejection',async()=>{
 const held=deferred(),unhandled=[];const onUnhandled=error=>unhandled.push(error);
 process.on('unhandledRejection',onUnhandled);
 try{
  await assert.rejects(deadline.withReadDeadline(()=>held.promise,5),error=>error.code==='READ_DEADLINE_EXCEEDED');
  held.reject(Error('late network failure'));await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(unhandled,[]);
 }finally{process.off('unhandledRejection',onUnhandled);}
});

function layoutFixture({auth=()=>Promise.resolve({data:{user:{id:'user-fixture',email:'fixture@example.test'}},error:null}),profile=()=>Promise.resolve({data:{name:'정상 직원',role:'STAFF'},error:null}),createError,nested=false,section='settlements'}={}){
 const calls={profile:0,auth:0,redirect:[],signals:[],queries:[]};
 const query={select:value=>{calls.queries.push(['select',value]);return query},eq:(...args)=>{calls.queries.push(['eq',...args]);return query},abortSignal:signal=>{calls.signals.push(signal);return query},maybeSingle:()=>profile()};
 const supabase={auth:{getUser:()=>{calls.auth++;return auth()}},from:table=>{calls.profile++;calls.queries.push(['from',table]);return query}};
 const Layout=compile(nested?'app/(admin)/[section]/layout.tsx':'app/(admin)/layout.tsx',{
  'react/jsx-runtime':jsx,
  'next/navigation':{redirect:path=>{calls.redirect.push(path);throw Object.assign(Error('redirect'),{redirect:path})},notFound:()=>{throw Object.assign(Error('not found'),{notFound:true})}},
  '@/lib/supabase/server':{createClient:async()=>{if(createError)throw createError;return supabase}},
  '@/lib/supabase/read-deadline':shortDeadline,
  '@/components/sidebar':{Sidebar:'Sidebar'},'@/components/header':{Header:'Header'},'@/components/store':{AdminStoreProvider:'AdminStoreProvider'},
  '@/components/role-provider':{RoleProvider:'RoleProvider'},'@/components/access-guard':{AccessGuard:'AccessGuard'},
  '@/lib/rbac':compile('lib/rbac.ts'),
 }).default;
 return {calls,render:()=>Layout({children:'private-child-fixture',params:Promise.resolve({section})})};
}
function assertUnavailable(tree){
 assert.match(text(tree),/관리자 정보를 불러오지 못했습니다/);
 assert.equal(nodes(tree).some(node=>node.type==='RoleProvider'||node.type==='AdminStoreProvider'),false);
 assert.equal(text(tree).includes('private-child-fixture'),false);
 assert.ok(nodes(tree).some(node=>node.type==='a'&&node.props.href===''&&text(node)==='다시 시도'));
}

test('healthy ADMIN and STAFF keep their verified role and normal admin tree',async()=>{
 for(const role of ['ADMIN','STAFF']){
  const fixture=layoutFixture({profile:async()=>({data:{name:'검증 이름',role},error:null})});
  const tree=await fixture.render(),provider=nodes(tree).find(node=>node.type==='RoleProvider');
  assert.deepEqual(plain(provider.props.initialProfile),{name:'검증 이름',role});
  assert.match(text(tree),/private-child-fixture/);assert.equal(fixture.calls.auth,1);assert.equal(fixture.calls.profile,1);
  assert.deepEqual(fixture.calls.queries,[['from','profiles'],['select','name,role'],['eq','id','user-fixture']]);
 }
});

test('a hanging auth read ends in a retry screen and never starts profile loading',async()=>{
 const fixture=layoutFixture({auth:()=>new Promise(()=>{})});assertUnavailable(await fixture.render());
 assert.equal(fixture.calls.auth,1);assert.equal(fixture.calls.profile,0);assert.deepEqual(fixture.calls.redirect,[]);
});

test('hanging or failed profile reads fail closed, abort the request and never assume STAFF',async()=>{
 for(const profile of [()=>new Promise(()=>{}),async()=>({data:null,error:{code:'PGRST003',message:'secret server fixture'}}),async()=>{throw Error('transport fixture')},async()=>({data:null,error:null}),async()=>({data:{name:'invalid',role:'MANAGER'},error:null}),async()=>({data:{name:'missing'},error:null})]){
  const fixture=layoutFixture({profile});const tree=await fixture.render();assertUnavailable(tree);
  assert.equal(fixture.calls.signals.length,1);assert.equal(fixture.calls.signals[0].aborted,true);
  assert.doesNotMatch(text(tree),/secret server fixture|PGRST003|transport fixture/);
 }
});

test('auth connection failures show a retry screen while missing and expired sessions still redirect to login',async()=>{
 for(const fixture of [layoutFixture({auth:async()=>({data:{user:null},error:{status:503,name:'AuthRetryableFetchError'}})}),layoutFixture({auth:async()=>{throw TypeError('network fixture')}}),layoutFixture({createError:Error('invalid config fixture')})])assertUnavailable(await fixture.render());
 for(const auth of [async()=>({data:{user:null},error:null}),async()=>({data:{user:null},error:{name:'AuthSessionMissingError',status:400}}),async()=>({data:{user:null},error:{status:401}}),async()=>{throw {name:'AuthSessionMissingError'}}]){
  const fixture=layoutFixture({auth});await assert.rejects(fixture.render(),error=>error.redirect==='/login');assert.equal(fixture.calls.profile,0);
 }
});

test('nested restricted menus preserve verified ADMIN access and redirect verified STAFF to the dashboard',async()=>{
 for(const section of ['settlements','changes','analytics']){
  const admin=layoutFixture({nested:true,section,profile:async()=>({data:{role:'ADMIN'},error:null})});
  assert.equal(await admin.render(),'private-child-fixture');assert.equal(admin.calls.auth,1);assert.equal(admin.calls.profile,1);
  const staff=layoutFixture({nested:true,section,profile:async()=>({data:{role:'STAFF'},error:null})});
  await assert.rejects(staff.render(),error=>error.redirect==='/');assert.equal(staff.calls.profile,1);
 }
 const regular=layoutFixture({nested:true,section:'customers',auth:()=>new Promise(()=>{})});
 assert.equal(await regular.render(),'private-child-fixture');assert.equal(regular.calls.auth,0);
 const unknown=layoutFixture({nested:true,section:'does-not-exist'});
 await assert.rejects(unknown.render(),error=>error.notFound===true);assert.equal(unknown.calls.auth,0);
});

test('nested auth/profile hangs or failures end with a retry screen, abort profile fetch and reveal no restricted children',async()=>{
 for(const options of [
  {auth:()=>new Promise(()=>{})},
  {auth:async()=>({data:{user:null},error:{status:503}})},
  {profile:()=>new Promise(()=>{})},
  {profile:async()=>({data:{role:'ADMIN'},error:{code:'PGRST003'}})},
  {profile:async()=>{throw TypeError('failed fetch')}},
  {profile:async()=>({data:null,error:null})},
  {profile:async()=>({data:{role:'MANAGER'},error:null})},
 ]){
  const fixture=layoutFixture({nested:true,...options}),tree=await fixture.render();
  assert.match(text(tree),/메뉴 권한을 확인하지 못했습니다/);assert.doesNotMatch(text(tree),/private-child-fixture|PGRST003|failed fetch/);
  assert.deepEqual(fixture.calls.redirect,[]);assert.ok(nodes(tree).some(node=>node.type==='a'&&node.props.href===''));
  for(const signal of fixture.calls.signals)assert.equal(signal.aborted,true);
 }
 const expired=layoutFixture({nested:true,auth:async()=>({data:{user:null},error:{name:'AuthSessionMissingError'}})});
 await assert.rejects(expired.render(),error=>error.redirect==='/login');
});

function loginFixture(signIn,{createError}={}){
 let cursor=0,mounted=true;const hooks=[],cleanups=[],writesAfterUnmount=[];
 const react={
  useState(initial){const index=cursor++;if(!hooks[index])hooks[index]={value:initial};return [hooks[index].value,value=>{if(!mounted)writesAfterUnmount.push(value);hooks[index].value=typeof value==='function'?value(hooks[index].value):value}]},
  useRef(initial){const index=cursor++;return hooks[index]||(hooks[index]={current:initial})},
  useEffect(effect){const index=cursor++;if(!hooks[index]){hooks[index]={};cleanups.push(effect())}},
 };
 const calls={signIn:[],navigation:[],client:0,reload:0};
 const Page=compile('app/login/page.tsx',{
  react,'react/jsx-runtime':jsx,'next/navigation':{useRouter:()=>({replace:path=>calls.navigation.push(['replace',path]),refresh:()=>calls.navigation.push(['refresh'])})},
  '@/components/brand-logo':{BrandLogo:'BrandLogo'},'@/lib/supabase/read-deadline':shortDeadline,
  '@/lib/supabase/client':{createClient:()=>{
   calls.client++;if(createError)throw createError;
   return {auth:{signInWithPassword:credentials=>{calls.signIn.push(plain(credentials));return signIn(credentials,calls.signIn.length)}}};
  }},
 },{window:{location:{reload:()=>calls.reload++}}}).default;
 const render=()=>{cursor=0;return Page()};
 const fixture={calls,writesAfterUnmount,render,unmount(){mounted=false;for(const clean of cleanups)clean?.()},submit(){return nodes(render()).find(node=>node.type==='form').props.onSubmit({preventDefault(){}})},button(){return nodes(render()).find(node=>node.type==='button')},message(){return text(render())}};
 render();
 return fixture;
}

test('login network errors and synchronous client failures always release the button with a connection message',async()=>{
 for(const fixture of [loginFixture(async()=>{throw TypeError('network fixture')}),loginFixture(async()=>({data:{user:null,session:null},error:{status:503,name:'AuthRetryableFetchError'}})),loginFixture(async()=>success,{createError:Error('bad config fixture')})]){
  await fixture.submit();assert.equal(fixture.button().props.disabled,false);assert.match(fixture.message(),/로그인 서버에 연결하지 못했습니다/);assert.deepEqual(fixture.calls.navigation,[]);
 }
});

test('login retains the existing credential error and navigates once only on a valid successful session',async()=>{
 const invalid=loginFixture(async()=>({data:{user:null,session:null},error:{status:400,name:'AuthApiError',code:'invalid_credentials'}}));
 await invalid.submit();assert.match(invalid.message(),/이메일 또는 비밀번호를 확인해주세요/);assert.equal(invalid.button().props.disabled,false);assert.deepEqual(invalid.calls.navigation,[]);
 const valid=loginFixture(async()=>success);await valid.submit();assert.deepEqual(valid.calls.navigation,[['replace','/'],['refresh']]);assert.equal(valid.calls.signIn.length,1);assert.equal(valid.button().props.disabled,false);
});

test('a timed-out sign-in remains locked until reload so a late SDK session cannot race a second account',async()=>{
 const held=deferred(),fixture=loginFixture((_,index)=>index===1?held.promise:Promise.resolve(success));
 const first=fixture.submit();assert.equal(fixture.button().props.disabled,true);await first;
 assert.equal(fixture.calls.signIn.length,1);assert.equal(fixture.button().props.disabled,true);assert.match(fixture.message(),/새로고침 후 다시 로그인/);assert.deepEqual(fixture.calls.navigation,[]);
 await fixture.submit();assert.equal(fixture.calls.signIn.length,1);
 const reload=nodes(fixture.render()).find(node=>node.type==='button'&&node.props.type==='button');assert.ok(reload);assert.equal(reload.props.disabled,undefined);reload.props.onClick();assert.equal(fixture.calls.reload,1);
 held.resolve(success);await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(fixture.calls.navigation,[]);assert.equal(fixture.calls.signIn.length,1);
});

test('parallel submits share one attempt and unmounted pages ignore sign-in completion',async()=>{
 const held=deferred(),fixture=loginFixture(()=>held.promise);
 const first=fixture.submit(),second=fixture.submit();await second;
 assert.equal(fixture.calls.signIn.length,1);held.resolve(success);await first;assert.equal(fixture.calls.navigation.length,2);
 const unmounted=deferred(),page=loginFixture(()=>unmounted.promise);const pending=page.submit();page.unmount();unmounted.resolve(success);await pending;
 assert.deepEqual(page.calls.navigation,[]);assert.deepEqual(page.writesAfterUnmount,[]);
});
