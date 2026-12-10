import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {PGlite} from '@electric-sql/pglite';

// Fabricated records in an isolated PostgreSQL engine. No network/live writes.
const migration=fs.readFileSync(new URL('../supabase/ropower-dashboard-cash-summary.sql',import.meta.url),'utf8');
const helperModule={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(new URL('../lib/bank-cash-metrics.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{module:helperModule,exports:helperModule.exports});
const {buildBankCashRows,summarizeBankCash}=helperModule.exports;
const db=new PGlite();after(()=>db.close());
const uuid=index=>'00000000-0000-4000-8000-'+String(index).padStart(12,'0');
const users={admin:uuid(1),staff:uuid(2),other:uuid(3),blank:uuid(4),fallback:uuid(5),inactive:uuid(6),missing:uuid(7),wrongRole:uuid(8)};
const customers=[
  {id:uuid(101),name:'고객A 비공개',sales:' 홍길동 ',manager:'이전담당자'},
  {id:uuid(102),name:'고객B 비공개',sales:'',manager:'홍길동'},
  {id:uuid(103),name:'고객C 비공개',sales:null,manager:null},
  {id:uuid(104),name:'다른직원 고객 비공개',sales:'다른직원',manager:'홍길동'},
  {id:uuid(105),name:'삭제고객 비공개',sales:'홍길동',manager:'홍길동',deleted:'2026-11-01T00:00:00Z'},
  {id:uuid(106),name:'공백영업담당 고객',sales:'   ',manager:'홍길동'},
  {id:uuid(107),name:'공백이전담당 고객',sales:null,manager:'   '},
];
const [a,b,c,d,e,f,g]=customers.map(row=>row.id);
const ledger=[
  {date:'2026-12-01',amount:100.25,customer:a,source:'manual'},
  {date:'2026-12-01',amount:-30.25,customer:a,source:'manual'},
  {date:'2026-12-01',amount:200,customer:b,source:'payment'},
  {date:'2026-12-01',amount:300,customer:c,source:'recovery'},
  {date:'2026-12-01',amount:400,customer:d,source:'payment'},
  {date:'2026-12-01',amount:500,customer:e,source:'payment'},
  {date:'2026-12-01',amount:600,customer:null,source:'manual'},
  {date:'2026-12-01',amount:40,customer:f,source:'payment'},
  {date:'2026-12-01',amount:0,customer:g,source:'manual'},
  {date:'2026-12-01',amount:999,customer:a,deleted:'2026-12-02T00:00:00Z'},
  {date:'2026-12-01',amount:888,customer:a,hidden:true},
  {date:null,amount:777,customer:a},
  {date:'2026-12-02',amount:11,customer:a},
  {date:'2026-12-02',amount:-5,customer:d},
  {date:'2026-12-02',amount:-7,customer:null},
  {date:'2026-12-02',amount:13.5,customer:b,hidden:null},
  {date:'2026-12-02',amount:17,customer:c},
  {date:'2026-12-04',amount:0,customer:a},
];
const refunds=[
  {date:'2026-12-01',amount:25,customer:a},
  {date:'2026-12-01',amount:50,customer:d},
  {date:'2026-12-01',amount:5,customer:e},
  {date:'2026-12-01',amount:10,customer:b,hidden:null},
  {date:'2026-12-01',amount:999,customer:a,cancelled:'2026-12-02T00:00:00Z'},
  {date:'2026-12-01',amount:888,customer:a,hidden:true},
  {date:null,amount:777,customer:a},
  {date:'2026-12-02',amount:3,customer:b},
  {date:'2026-12-02',amount:2,customer:c},
  {date:'2026-12-03',amount:20.25,customer:a},
];
await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('test.uid',true),'')::uuid$$;
  GRANT USAGE ON SCHEMA auth,public TO anon,authenticated;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon,authenticated;
  CREATE TABLE public.profiles(id uuid PRIMARY KEY,name text,role text NOT NULL,is_active boolean NOT NULL DEFAULT true);
  CREATE TABLE public.customers(id uuid PRIMARY KEY,name text,sales_manager text,manager text,deleted_at timestamptz);
  CREATE TABLE public.settlement_entries(id uuid PRIMARY KEY,payment_date date,amount numeric,customer_id uuid,client_name text,memo text,entry_source text,deleted_at timestamptz,user_deleted boolean DEFAULT false);
  CREATE TABLE public.recovery_refunds(id uuid PRIMARY KEY,refund_date date,amount numeric,customer_id uuid,recipient_name text,memo text,cancelled_at timestamptz,settlement_hidden boolean DEFAULT false);
  CREATE TABLE public.cash_write_audit(table_name text,action text);
  CREATE FUNCTION public.is_app_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$SELECT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=auth.uid() AND p.role='ADMIN')$$;
  CREATE FUNCTION public.cash_write_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN INSERT INTO public.cash_write_audit VALUES(TG_TABLE_NAME,TG_OP);RETURN coalesce(NEW,OLD);END$$;
  ALTER TABLE public.settlement_entries ENABLE ROW LEVEL SECURITY;
  CREATE POLICY existing_ledger_admin_select ON public.settlement_entries FOR SELECT TO authenticated USING(public.is_app_admin());
  ALTER TABLE public.recovery_refunds ENABLE ROW LEVEL SECURITY;
  CREATE POLICY existing_refund_authenticated_select ON public.recovery_refunds FOR SELECT TO authenticated USING(true);
  ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
  CREATE POLICY existing_profile_select ON public.profiles FOR SELECT TO authenticated USING(true);
  ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
  CREATE POLICY existing_customer_select ON public.customers FOR SELECT TO authenticated USING(true);
  GRANT SELECT ON public.settlement_entries,public.recovery_refunds,public.profiles,public.customers TO authenticated;
  CREATE TRIGGER ledger_write_audit AFTER INSERT OR UPDATE OR DELETE ON public.settlement_entries FOR EACH ROW EXECUTE FUNCTION public.cash_write_audit();
  CREATE TRIGGER refund_write_audit AFTER INSERT OR UPDATE OR DELETE ON public.recovery_refunds FOR EACH ROW EXECUTE FUNCTION public.cash_write_audit();
`);
for(const [key,name,role,active] of [
  ['admin',' 최종관리자 ','ADMIN',true],['staff','  홍길동  ','STAFF',true],['other','다른직원','STAFF',true],['blank','   ','STAFF',true],['fallback','신홍규','STAFF',true],['inactive','홍길동','STAFF',false],['wrongRole','홍길동','MANAGER',true],
])await db.query('INSERT INTO public.profiles VALUES($1,$2,$3,$4)',[users[key],name,role,active]);
for(const row of customers)await db.query('INSERT INTO public.customers VALUES($1,$2,$3,$4,$5)',[row.id,row.name,row.sales,row.manager,row.deleted||null]);
for(const [index,row] of ledger.entries())await db.query('INSERT INTO public.settlement_entries VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[uuid(200+index),row.date,row.amount,row.customer,'비공개 거래명 '+index,'비공개 메모 '+index,row.source||'payment',row.deleted||null,row.hidden===undefined?false:row.hidden]);
for(const [index,row] of refunds.entries())await db.query('INSERT INTO public.recovery_refunds VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[uuid(300+index),row.date,row.amount,row.customer,'비공개 수취인 '+index,'비공개 환불메모 '+index,row.cancelled||null,row.hidden===undefined?false:row.hidden]);
async function state(){const result={};for(const name of ['profiles','customers','settlement_entries','recovery_refunds','cash_write_audit'])result[name]=(await db.query('SELECT to_jsonb(t) row FROM public.'+name+' t ORDER BY to_jsonb(t)::text')).rows;return result;}
async function protections(){return {
  policies:(await db.query("SELECT schemaname,tablename,policyname,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='public' ORDER BY tablename,policyname")).rows,
  grants:(await db.query("SELECT relname,relrowsecurity,relforcerowsecurity,relacl::text acl FROM pg_class WHERE oid IN ('public.profiles'::regclass,'public.customers'::regclass,'public.settlement_entries'::regclass,'public.recovery_refunds'::regclass) ORDER BY relname")).rows,
  triggers:(await db.query("SELECT tgname,tgenabled FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('public.settlement_entries'::regclass,'public.recovery_refunds'::regclass) ORDER BY tgname")).rows,
};}
const original=await state(),originalProtections=await protections();
await db.exec(migration);
async function as(user,fn,{role='authenticated'}={}){await db.query("SELECT set_config('test.uid',$1,false)",[user?users[user]:'']);await db.exec('SET ROLE '+role);try{return await fn();}finally{await db.exec('RESET ROLE');}}
async function summary(){return (await db.query('SELECT public.get_dashboard_cash_summary() result')).rows[0].result;}
function expectedRows(assignedName=null){
  const entries=ledger.map((row,index)=>({id:uuid(200+index),paidDate:row.date||'',amount:row.amount,customerId:row.customer,deletedAt:row.deleted||null,userDeleted:!!row.hidden}));
  const returns=refunds.map((row,index)=>({id:uuid(300+index),refundDate:row.date||'',amount:row.amount,customerId:row.customer,settlementHidden:!!row.hidden,cancelledAt:row.cancelled||null,paymentMethod:'계좌이체',recipientName:'비공개 수취인',memo:'비공개 환불메모'}));
  let rows=buildBankCashRows(entries,returns,customers).filter(row=>row.paidDate);
  if(assignedName!==null){const ids=new Set(customers.filter(row=>!row.deleted&&(row.sales||row.manager||'신홍규').trim()===assignedName).map(row=>row.id));rows=rows.filter(row=>ids.has(row.customerId));}
  return [...new Set(rows.map(row=>row.paidDate))].sort().map(date=>({paidDate:date,...summarizeBankCash(rows,date,date)}));
}

test('installation preserves all original financial rows, audit counts, raw-ledger RLS and privileges',async()=>{
  assert.deepEqual(await state(),original);assert.deepEqual(await protections(),originalProtections);
  await as('staff',async()=>{
    assert.equal((await db.query('SELECT count(*)::int count FROM public.settlement_entries')).rows[0].count,0);
    assert.equal((await db.query('SELECT count(*)::int count FROM public.recovery_refunds')).rows[0].count,refunds.length);
    await assert.rejects(db.query('UPDATE public.settlement_entries SET amount=1'),error=>error.code==='42501');
  });
  assert.equal(await as('admin',async()=>(await db.query('SELECT count(*)::int count FROM public.settlement_entries')).rows[0].count),ledger.length);
});

test('STAFF company totals match buildBankCashRows while assigned totals include only current matching live customers',async()=>{
  const result=await as('staff',summary);
  assert.deepEqual(result.company,expectedRows());assert.deepEqual(result.assigned,expectedRows('홍길동'));
  assert.deepEqual(result.company,[
    {paidDate:'2026-12-01',inflow:2140.25,outflow:120.25,net:2020},
    {paidDate:'2026-12-02',inflow:41.5,outflow:17,net:24.5},
    {paidDate:'2026-12-03',inflow:0,outflow:20.25,net:-20.25},
    {paidDate:'2026-12-04',inflow:0,outflow:0,net:0},
  ]);
  assert.deepEqual(result.assigned,[
    {paidDate:'2026-12-01',inflow:300.25,outflow:65.25,net:235},
    {paidDate:'2026-12-02',inflow:24.5,outflow:3,net:21.5},
    {paidDate:'2026-12-03',inflow:0,outflow:20.25,net:-20.25},
    {paidDate:'2026-12-04',inflow:0,outflow:0,net:0},
  ]);
});

test('ADMIN assigned aggregates remain global including unlinked transactions and soft-deleted-customer cash',async()=>{
  const result=await as('admin',summary);assert.deepEqual(result.company,expectedRows());assert.deepEqual(result.assigned,result.company);
});

test('manager fallback, trimmed names, blank names and another employee do not broaden assigned scope',async()=>{
  const other=await as('other',summary);assert.deepEqual(other.assigned,expectedRows('다른직원'));
  assert.deepEqual(other.assigned,[{paidDate:'2026-12-01',inflow:400,outflow:50,net:350},{paidDate:'2026-12-02',inflow:0,outflow:5,net:-5}]);
  const fallback=await as('fallback',summary);assert.deepEqual(fallback.assigned,expectedRows('신홍규'));
  assert.deepEqual(fallback.assigned,[{paidDate:'2026-12-01',inflow:300,outflow:0,net:300},{paidDate:'2026-12-02',inflow:17,outflow:2,net:15}]);
  const blank=await as('blank',summary);assert.deepEqual(blank.company,expectedRows());assert.deepEqual(blank.assigned,[]);
});

test('anonymous, expired, missing-profile, inactive and unsupported-role identities are denied',async()=>{
  await as('staff',()=>assert.rejects(summary(),error=>error.code==='42501'),{role:'anon'});
  for(const user of [null,'missing','inactive','wrongRole'])await as(user,()=>assert.rejects(summary(),error=>error.code==='42501'));
});

test('response contains only dated numeric aggregates without customer, ledger or refund identifiers',async()=>{
  for(const user of ['admin','staff','blank']){
    const result=await as(user,summary);assert.deepEqual(Object.keys(result).sort(),['assigned','company']);
    for(const row of [...result.company,...result.assigned]){
      assert.deepEqual(Object.keys(row).sort(),['inflow','net','outflow','paidDate']);
      assert.match(row.paidDate,/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
      for(const key of ['inflow','outflow','net'])assert.equal(typeof row[key],'number');
    }
    const serialized=JSON.stringify(result);assert.doesNotMatch(serialized,/비공개|홍길동|00000000-0000|customer|memo|recipient|entry_source/);
  }
});

test('definer is stable, has no inputs, uses a fixed empty search_path and resists temporary-table shadowing',async()=>{
  const definition=(await db.query("SELECT prosecdef,provolatile,pronargs,proconfig FROM pg_proc WHERE oid='public.get_dashboard_cash_summary()'::regprocedure")).rows[0];
  assert.equal(definition.prosecdef,true);assert.equal(definition.provolatile,'s');assert.equal(definition.pronargs,0);assert.ok(definition.proconfig.includes('search_path=""'));
  await db.exec('CREATE TEMP TABLE settlement_entries(payment_date date,amount numeric,customer_id uuid,deleted_at timestamptz,user_deleted boolean);');
  await db.exec("INSERT INTO settlement_entries VALUES('2026-12-01',999999,NULL,NULL,false);SET search_path=pg_temp,public;");
  try{assert.deepEqual((await as('staff',summary)).company,expectedRows());}finally{await db.exec('SET search_path=public');}
});

test('all aggregate calls and idempotent function reinstall leave business data and protections untouched',async()=>{
  assert.deepEqual(await state(),original);assert.deepEqual(await protections(),originalProtections);
  await db.exec(migration);await as('staff',summary);
  assert.deepEqual(await state(),original);assert.deepEqual(await protections(),originalProtections);
});
