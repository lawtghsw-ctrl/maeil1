const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const root=path.resolve(__dirname,'..'),plain=value=>JSON.parse(JSON.stringify(value));

function harness(options={}){
 const reads=[];
 const tables={
  profiles:[{id:'actor',name:'가상 직원',role:options.role??'STAFF'},{id:'other',name:'다른 직원',role:'STAFF'}],
  customers:[{id:'customer-a',name:'가상 고객',sales_manager:'가상 직원',contract_date:'2026-10-01',contract_amount:3000000,deleted_at:null},{id:'customer-b',name:'다른 고객',sales_manager:'다른 직원',contract_date:'2026-10-02',contract_amount:2000000,deleted_at:null}],
  payment_schedules:[{id:'payment-a',customer_id:'customer-a',paid_date:'2026-11-10',paid_amount:100000,status:'완료',payment_method:'계좌이체',deleted_at:null},{id:'payment-b',customer_id:'customer-b',paid_date:'2026-11-11',paid_amount:200000,status:'완료',payment_method:'카드',deleted_at:null}],
  additional_contracts:[],recoveries:[],dowon_active_recovery_allocations:[],recovery_fee_splits:[],...options.tables,
 };
 const supabase={auth:{getUser:async()=>({data:{user:options.noUser?null:{id:'actor',email:'synthetic@example.invalid',user_metadata:{role:'ADMIN'}}},error:options.authError?{message:'expired'}:null})},from(table){
  const filters=[];let sorting='id';
  const query={select(){return this},eq(key,value){filters.push(row=>row[key]===value);return this},is(key,value){filters.push(row=>(row[key]??null)===value);return this},order(key){sorting=key;return this},async maybeSingle(){assert.equal(table,'profiles');return {data:options.noProfile?null:tables.profiles.find(row=>filters.every(filter=>filter(row)))??null,error:options.profileError?{message:'denied'}:null}},range(from,to){
   reads.push({table,from,to});if(options.readError===table)return {overrideTypes:()=>Promise.resolve({data:null,error:{message:'denied'}}),then:resolve=>Promise.resolve({data:null,error:{message:'denied'}}).then(resolve)};
   const rows=(tables[table]??[]).filter(row=>filters.every(filter=>filter(row))).sort((a,b)=>String(a[sorting]).localeCompare(String(b[sorting])));
   const result={data:rows.slice(from,Math.min(to+1,from+(options.pageCap??500))),count:options.noCount?null:rows.length,error:null};
   return {overrideTypes:()=>Promise.resolve(result),then:resolve=>Promise.resolve(result).then(resolve)};
  }};return query;
 }};
 const modules=new Map();
 function load(file){
  if(modules.has(file))return modules.get(file).exports;
  const module={exports:{}};modules.set(file,module);
  const code=ts.transpileModule(fs.readFileSync(path.join(root,file),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  vm.runInNewContext(`(function(require,module,exports){${code}\n})`,{console,Date,Map,Set,Math},{filename:file})(name=>{
   if(name==='next/server')return {NextResponse:{json:(body,init={})=>({body:plain(body),status:init.status??200,headers:init.headers})}};
   if(name==='@/lib/supabase/server')return {createClient:async()=>supabase};
   if(name.startsWith('@/')||name.startsWith('.'))return load((name.startsWith('@/')?name.slice(2):path.posix.join(path.posix.dirname(file),name))+'.ts');
   throw Error(`Unexpected external dependency ${name}`);
  },module,module.exports);return module.exports;
 }
 const route=load('app/api/contracts/ledger/route.ts');
 return {tables,reads,post:(body={start:'2026-11-01',end:'2026-12-03'})=>route.POST({json:async()=>body}),report:source=>load('lib/contract-ledger.ts').buildContractLedgerReport(source)};
}

test('ADMIN and STAFF ledger sources retain the existing whole-contract RLS scope without administrator-only statements',async()=>{
 for(const role of ['ADMIN','STAFF']){
  const h=harness({role}),result=await h.post();
  assert.equal(result.status,200);assert.equal(result.headers['Cache-Control'],'private, no-store');assert.equal(result.body.viewerRole,role);assert.equal(result.body.viewerName,'가상 직원');
  assert.equal(result.body.manager,true);assert.deepEqual(result.body.customers.map(row=>row.id),['customer-a','customer-b']);
  assert.deepEqual(result.body.staffNames,['가상 직원','다른 직원']);assert.equal(result.body.payments[0].paidAmount,100000);
  assert.ok(h.reads.every(read=>!['settlement_entries','recovery_refunds'].includes(read.table)));
  const rows=h.report(result.body).sheets[0].rows;assert.equal(rows.length,2);assert.equal(rows[0].balance,2900000);
 }
});

test('authentication and fresh recognized database profiles are required, regardless of request claims or user metadata',async()=>{
 for(const options of [{noUser:true},{authError:true},{noProfile:true},{profileError:true},{role:'owner'}]){
  const h=harness(options),result=await h.post({start:'2026-11-01',end:'2026-12-03',role:'ADMIN',manager:true});
  assert.equal(result.status,options.noUser||options.authError?401:403);assert.equal(h.reads.length,0);
 }
 const h=harness(),result=await h.post({start:'2026-11-01',end:'2026-12-03',role:'ADMIN',staff:'다른 직원'});assert.equal(result.body.viewerRole,'STAFF');
});

test('invalid periods and failed source reads never export partial financial data',async()=>{
 for(const body of [{start:'2026-02-30',end:'2026-12-03'},{start:'2026-12-04',end:'2026-12-03'},{start:0,end:'2026-12-03'}]){
  const h=harness(),result=await h.post(body);assert.equal(result.status,400);assert.equal(h.reads.length,0);
 }
 for(const table of ['customers','payment_schedules','additional_contracts','recoveries','dowon_active_recovery_allocations','recovery_fee_splits','profiles'])assert.equal((await harness({readError:table}).post()).status,500);
});

test('pagination includes all authorized rows beyond 1000 under a lower server cap',async()=>{
 const h=harness({pageCap:37,noCount:true});
 h.tables.customers=Array.from({length:1207},(_,index)=>({id:`customer-${String(index).padStart(5,'0')}`,name:'가상 고객',sales_manager:'가상 직원',contract_amount:1000000,deleted_at:null}));
 const result=await h.post();assert.equal(result.status,200);assert.equal(result.body.customers.length,1207);
 assert.ok(h.reads.filter(read=>read.table==='customers').length>30);assert.equal(result.body.customers.at(-1).id,'customer-01206');
});

test('soft-deleted and unlinked rows stay excluded and missing amounts remain unknown',async()=>{
 const h=harness();h.tables.customers.push({id:'deleted',name:'삭제 고객',contract_amount:999999,deleted_at:'2026-11-01'});
 h.tables.payment_schedules.push({id:'unlinked',customer_id:'deleted',paid_amount:999999,status:'완료',deleted_at:null},{id:'deleted-payment',customer_id:'customer-a',paid_amount:999999,deleted_at:'2026-11-01'},{id:'unknown',customer_id:'customer-a',paid_amount:null,status:'완료',paid_date:'2026-11-12',deleted_at:null});
 const result=await h.post();assert.equal(result.status,200);assert.equal(result.body.customers.length,2);
 assert.deepEqual(result.body.payments.map(row=>row.id),['payment-a','payment-b','unknown']);assert.equal(result.body.payments.at(-1).paidAmount,null);
});

test('ledger API excludes customer memos from its response while leaving the original records intact',async()=>{
 const h=harness();const secret='원장에 포함하면 안 되는 고객 상담 메모';h.tables.customers[0].memo=secret;
 const original=JSON.stringify(h.tables);const result=await h.post();
 assert.equal(result.status,200);assert.equal(result.body.customers[0].memo,undefined);
 assert.equal(JSON.stringify(result.body).includes(secret),false);assert.equal(JSON.stringify(h.tables),original);
});
