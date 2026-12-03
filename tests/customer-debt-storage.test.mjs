import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

// Isolated fabricated Postgres data. No network or live Supabase calls.
const migration=fs.readFileSync(new URL('../supabase/ropower-customer-debts.sql',import.meta.url),'utf8');
const db=new PGlite();after(()=>db.close());
const uid={admin:'00000000-0000-4000-8000-000000000001',staff:'00000000-0000-4000-8000-000000000002',inactive:'00000000-0000-4000-8000-000000000003',missing:'00000000-0000-4000-8000-000000000004'};
const cid={a:'00000000-0000-4000-8000-000000000010',b:'00000000-0000-4000-8000-000000000011',deleted:'00000000-0000-4000-8000-000000000012',race:'00000000-0000-4000-8000-000000000013',direct:'00000000-0000-4000-8000-000000000014'};
await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('test.uid',true),'')::uuid$$;
  GRANT USAGE ON SCHEMA auth,public TO anon,authenticated,service_role;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon,authenticated,service_role;
  CREATE TABLE public.profiles(id uuid PRIMARY KEY,name text NOT NULL,role text NOT NULL,is_active boolean NOT NULL DEFAULT true);
  CREATE TABLE public.customers(id uuid PRIMARY KEY,name text NOT NULL,contract_amount numeric NOT NULL,monthly_net_salary numeric,salary_day integer,deleted_at timestamptz);
  CREATE TABLE public.payment_schedules(id integer PRIMARY KEY,customer_id uuid,expected_amount numeric,paid_amount numeric,memo text);
  CREATE TABLE public.repayment_schedules(id integer PRIMARY KEY,customer_id uuid,repayment_amount numeric,memo text);
  CREATE TABLE public.recoveries(id integer PRIMARY KEY,customer_id uuid,amount numeric,memo text);
  CREATE TABLE public.settlement_entries(id integer PRIMARY KEY,customer_id uuid,amount numeric,memo text);
  ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
  CREATE POLICY own_profile ON public.profiles FOR SELECT TO authenticated USING(id=(SELECT auth.uid()));
  ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
  CREATE POLICY existing_customer_read ON public.customers FOR SELECT TO authenticated USING(true);
  CREATE POLICY existing_customer_update ON public.customers FOR UPDATE TO authenticated USING(true) WITH CHECK(true);
  GRANT SELECT ON public.profiles TO authenticated;
  GRANT SELECT,UPDATE ON public.customers TO authenticated;
`);
for(const [role,id] of Object.entries(uid))if(role!=='missing')await db.query('INSERT INTO profiles VALUES($1,$2,$3,$4)',[id,'가상 '+role,role==='admin'?'ADMIN':'STAFF',role!=='inactive']);
for(const [key,id] of Object.entries(cid))await db.query('INSERT INTO customers VALUES($1,$2,1000000.25,2500000,25,$3)',[id,'가상 고객 '+key,key==='deleted'?'2026-12-01T00:00:00Z':null]);
for(const statement of ["INSERT INTO payment_schedules VALUES(1,$1,100000.25,50000.25,'기존 입금 원문')","INSERT INTO repayment_schedules VALUES(1,$1,300000.75,'기존 상환 원문')","INSERT INTO recoveries VALUES(1,$1,400000.25,'기존 환수 원문')","INSERT INTO settlement_entries VALUES(1,$1,50000.25,'기존 정산 원문')"])await db.query(statement,[cid.a]);
const oldTables=['profiles','customers','payment_schedules','repayment_schedules','recoveries','settlement_entries'];
async function existingState(){const state={};for(const table of oldTables)state[table]=(await db.query('SELECT to_jsonb(t) row FROM public.'+table+' t ORDER BY to_jsonb(t)::text')).rows;return state;}
const original=await existingState();
await db.exec(migration);
function debt(patch={}){return {id:'debt-1',kind1:'신용',kind2:'일반',lender:'가상 금융사',executedAt:'2026-12-03',balance:123456789,note:'가상 원문',source:'manual',...patch};}
async function as(role,fn,{dbRole='authenticated'}={}){await db.query("SELECT set_config('test.uid',$1,false)",[role?uid[role]:'']);await db.exec('SET ROLE '+dbRole);try{return await fn();}finally{await db.exec('RESET ROLE');}}
async function save(customer,rows,version){return (await db.query('SELECT public.save_customer_debts($1,$2::jsonb,$3) result',[customer,JSON.stringify(rows),version])).rows[0].result;}
async function read(customer){return (await db.query('SELECT rows,version FROM public.customer_debt_sheets WHERE customer_id=$1',[customer])).rows[0]||null;}
const errorCode=code=>error=>error.code===code;

test('install adds an empty independent collection and preserves every existing financial/customer field',async()=>{
  assert.deepEqual(await existingState(),original);
  assert.equal((await db.query('SELECT count(*)::int count FROM customer_debt_sheets')).rows[0].count,0);
  assert.equal(await as('staff',()=>read(cid.a)),null);
});

test('STAFF creates version 1 from empty version 0; ADMIN reads exact won amounts and separate customers',async()=>{
  const rows=[debt(),debt({id:'debt-2',kind1:'담보',executedAt:'',balance:0,interestRate:12.5,originalAmount:200000000})];
  assert.deepEqual(await as('staff',()=>save(cid.a,rows,0)),{rows,version:1});
  assert.deepEqual(await as('admin',()=>read(cid.a)),{rows,version:1});
  const other=[debt({id:'other',kind1:'개인',balance:1001})];
  assert.deepEqual(await as('admin',()=>save(cid.b,other,0)),{rows:other,version:1});
  assert.deepEqual(await as('staff',()=>read(cid.a)),{rows,version:1});
  assert.deepEqual(await as('staff',()=>read(cid.b)),{rows:other,version:1});
  assert.deepEqual(await existingState(),original);
});

test('same-payload lost-response retry acknowledges the committed version without a second increment',async()=>{
  const first=await read(cid.a);
  assert.deepEqual(await as('staff',()=>save(cid.a,first.rows,0)),first);
  const changed=[debt({balance:2000})];
  const committed=await as('staff',()=>save(cid.a,changed,1));assert.equal(committed.version,2);
  assert.deepEqual(await as('staff',()=>save(cid.a,changed,1)),committed);
  assert.equal((await read(cid.a)).version,2);
});

test('stale differing payload, missing initial version and out-of-date saves fail atomically with 40001',async()=>{
  const before=await read(cid.a);
  await as('staff',()=>assert.rejects(save(cid.a,[debt({balance:3000})],1),errorCode('40001')));
  await as('staff',()=>assert.rejects(save(cid.a,before.rows,0),errorCode('40001')));
  await as('staff',()=>assert.rejects(save(cid.direct,[debt()],7),errorCode('40001')));
  assert.deepEqual(await read(cid.a),before);assert.equal(await read(cid.direct),null);
});

test('competing first saves for one parent create only one sheet; differing loser gets 40001',async()=>{
  await db.query("SELECT set_config('test.uid',$1,false)",[uid.staff]);await db.exec('SET ROLE authenticated');
  try{
    const results=await Promise.allSettled([save(cid.race,[debt({id:'first'})],0),save(cid.race,[debt({id:'second'})],0)]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(results.filter(r=>r.status==='rejected'&&r.reason.code==='40001').length,1);
  }finally{await db.exec('RESET ROLE');}
  assert.equal((await read(cid.race)).version,1);
});

test('saving an empty list removes only that customer collection and retains version history',async()=>{
  const a=await read(cid.a);
  assert.deepEqual(await as('admin',()=>save(cid.b,[],1)),{rows:[],version:2});
  assert.deepEqual(await read(cid.a),a);
  assert.deepEqual(await existingState(),original);
});

test('anon, missing profile, inactive profile and missing authentication cannot read or mutate sheets',async()=>{
  await as('admin',()=>assert.rejects(read(cid.a),errorCode('42501')),{dbRole:'anon'});
  await as('admin',()=>assert.rejects(save(cid.a,[],2),errorCode('42501')),{dbRole:'anon'});
  for(const role of ['missing','inactive',null])await as(role,async()=>{
    assert.equal(await read(cid.a),null);
    await assert.rejects(save(cid.a,[],2),errorCode('42501'));
    await assert.rejects(db.query('INSERT INTO customer_debt_sheets(customer_id,rows,version) VALUES($1,$2::jsonb,1)',[cid.direct,JSON.stringify([debt()])]),errorCode('42501'));
  });
});

test('direct authorized writes obey schema validation and cannot reassign or physically delete a customer sheet',async()=>{
  await as('staff',async()=>{
    await db.query('INSERT INTO customer_debt_sheets(customer_id,rows,version) VALUES($1,$2::jsonb,1)',[cid.direct,JSON.stringify([debt()])]);
    await assert.rejects(db.query('UPDATE customer_debt_sheets SET rows=$1::jsonb WHERE customer_id=$2',[JSON.stringify([debt({balance:0.5})]),cid.direct]),errorCode('23514'));
    await assert.rejects(db.query('UPDATE customer_debt_sheets SET customer_id=$1 WHERE customer_id=$2',[cid.deleted,cid.direct]),errorCode('42501'));
    await assert.rejects(db.query('DELETE FROM customer_debt_sheets WHERE customer_id=$1',[cid.direct]),errorCode('42501'));
  });
});

test('soft-deleted or nonexistent customers reject saves and hide stored collections without erasing them',async()=>{
  await as('admin',()=>assert.rejects(save(cid.deleted,[debt()],0),errorCode('P0002')));
  await as('staff',()=>assert.rejects(save('00000000-0000-4000-8000-000000000099',[debt()],0),errorCode('P0002')));
  const before=await read(cid.direct);await db.query('UPDATE customers SET deleted_at=now() WHERE id=$1',[cid.direct]);
  await as('staff',async()=>{assert.equal(await read(cid.direct),null);await assert.rejects(save(cid.direct,[],1),errorCode('P0002'));});
  assert.deepEqual(await read(cid.direct),before);
});

test('required row shape, unique IDs, five kinds, actual ISO dates and safe integer won balances are enforced atomically',async()=>{
  const invalid=[null,{},[null],[{}],[debt({id:''})],[debt({id:3})],[debt(),debt()],
    [debt({kind1:'신용대출'})],[debt({kind1:null})],[debt({balance:-1})],[debt({balance:0.5})],[debt({balance:'1000'})],[debt({balance:Number.MAX_SAFE_INTEGER+1})],
    [debt({executedAt:'2026-02-29'})],[debt({executedAt:'2026-12-32'})],[debt({executedAt:'0000-01-01'})],[debt({executedAt:'2026-1-01'})],[debt({executedAt:'2026-01-01T00:00:00Z'})],
    [debt({originalAmount:1.25})],[debt({monthlyPayment:-1})],[debt({securedAmount:'10'})],[debt({source:'other'})]];
  const before=await read(cid.a);
  for(const rows of invalid){await as('staff',()=>assert.rejects(save(cid.a,rows,2),errorCode('23514')));assert.deepEqual(await read(cid.a),before);}
  const valid=['신용','담보','개인','보증','기타'].map((kind1,index)=>debt({id:'valid-'+index,kind1,executedAt:index?'':'2028-02-29',balance:index?0:Number.MAX_SAFE_INTEGER}));
  const saved=await as('staff',()=>save(cid.a,valid,2));assert.deepEqual(saved,{rows:valid,version:3});
});

test('individually safe balances must also have an exactly representable aggregate won total',async()=>{
  const before=await read(cid.a);
  const overflow=[debt({id:'sum-a',balance:Number.MAX_SAFE_INTEGER}),debt({id:'sum-b',balance:1})];
  assert.ok(overflow.every(row=>Number.isSafeInteger(row.balance)));
  await as('staff',async()=>{
    await assert.rejects(save(cid.a,overflow,3),errorCode('23514'));
    await assert.rejects(db.query('UPDATE customer_debt_sheets SET rows=$1::jsonb WHERE customer_id=$2',[JSON.stringify(overflow),cid.a]),errorCode('23514'));
  });
  assert.deepEqual(await read(cid.a),before);
  const boundary=[debt({id:'sum-a',balance:Number.MAX_SAFE_INTEGER-1}),debt({id:'sum-b',balance:1})];
  assert.equal(boundary.reduce((sum,row)=>sum+row.balance,0),Number.MAX_SAFE_INTEGER);
  assert.deepEqual(await as('staff',()=>save(cid.a,boundary,3)),{rows:boundary,version:4});
});
