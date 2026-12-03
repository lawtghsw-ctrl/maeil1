import {NextResponse} from "next/server";
import {createClient} from "@/lib/supabase/server";
import {fetchAllRows} from "@/lib/supabase/fetch-all";
import {isScheduleDate} from "@/lib/schedule-plans";
import {ledgerDate,type ContractLedgerSource} from "@/lib/contract-ledger";

export const dynamic="force-dynamic";
export const revalidate=0;
export const maxDuration=60;
const headers={"Cache-Control":"private, no-store"};

function amount(value:unknown):number|null{
 const number=typeof value==="number"?value:typeof value==="string"&&value.trim()?Number(value):NaN;
 return Number.isFinite(number)&&number>=0?number:null;
}
const date=ledgerDate;

export async function POST(request:Request){
 try{
  const supabase=await createClient();
  const {data:{user},error:authError}=await supabase.auth.getUser();
  if(authError||!user)return NextResponse.json({error:"로그인이 필요합니다."},{status:401,headers});
  const {data:profile,error:profileError}=await supabase.from("profiles").select("name,role").eq("id",user.id).maybeSingle();
  const role=String(profile?.role||"").toUpperCase();
  if(profileError||!profile||!["ADMIN","STAFF"].includes(role))return NextResponse.json({error:"원장 조회 권한을 확인해주세요."},{status:403,headers});
  const body=await request.json().catch(()=>null);
  const start=body?.start,end=body?.end;
  if(typeof start!=="string"||typeof end!=="string"||!isScheduleDate(start)||!isScheduleDate(end)||date(start)!==start||date(end)!==end||start>end){
   return NextResponse.json({error:"입금내역 시작일과 종료일을 올바르게 선택해주세요."},{status:400,headers});
  }
  // Use the signed-in client's RLS scope, exactly like the contract list.
  // Do not read administrator-only settlement_entries or use a service key.
  async function rows(table:string,columns:string,softDelete=false){
   const result=await fetchAllRows<Record<string,unknown>>(first=>{
    let query=supabase.from(table).select(columns,first?{count:"exact"}:{}).order("id");
    if(softDelete)query=query.is("deleted_at",null);
    return {range:(from:number,to:number)=>query.range(from,to).overrideTypes<Record<string,unknown>[],{merge:false}>()};
   });
   if(result.error)throw new Error("원장 자료를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.");
   return result.data||[];
  }
  const [customers,payments,additionalContracts,recoveries,recoveryAllocations,staff,splitResult]=await Promise.all([
   rows("customers","id,name,sales_manager,manager,registered_at,contract_date,contract_amount,memo,is_accident,accident_contract_amount,accident_marked_at",true),
   rows("payment_schedules","id,customer_id,paid_date,paid_amount,status,payment_method,schedule_type,source_recovery_id",true),
   rows("additional_contracts","id,customer_id,contract_date,contract_amount",true),
   rows("recoveries","id,customer_id,recovery_date,amount,accounting_version,success_fee_amount,installment_amount",true),
   rows("dowon_active_recovery_allocations","id,recovery_id,customer_id,payment_schedule_id,amount"),
   rows("profiles","id,name,role"),
   fetchAllRows<Record<string,unknown>>(first=>supabase.from("recovery_fee_splits").select("recovery_id,customer_id,success_fee",first?{count:"exact"}:{}).order("recovery_id")),
  ]);
  // This table is keyed by recovery_id rather than id.
  if(splitResult.error)throw new Error("환수 충당 자료를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.");
  const customerIds=new Set(customers.map(row=>row.id));
  const linked=(row:Record<string,unknown>)=>customerIds.has(row.customer_id);
  const source:ContractLedgerSource={
   firmName:"로파워 사채",start,end,manager:true,
   staffNames:Array.from(new Set([...staff.map(row=>String(row.name||"").trim()),...customers.map(row=>String(row.sales_manager||row.manager||"신홍규").trim())].filter(Boolean))),
   customers:customers.map(row=>({id:String(row.id),name:String(row.name||""),manager:String(row.sales_manager||row.manager||"신홍규").trim(),createdAt:date(row.registered_at),contractDate:date(row.contract_date),contractAmount:amount(row.contract_amount),baseContractAmount:amount(row.contract_amount),memo:String(row.memo||""),isAccident:row.is_accident===true,accidentContractAmount:amount(row.accident_contract_amount),accidentMarkedAt:typeof row.accident_marked_at==="string"?row.accident_marked_at:""})),
   payments:payments.filter(linked).map(row=>({id:String(row.id),customerId:String(row.customer_id),paidDate:date(row.paid_date),paidAmount:amount(row.paid_amount),status:String(row.status||""),paymentMethod:String(row.payment_method||""),scheduleType:String(row.schedule_type||""),sourceRecoveryId:String(row.source_recovery_id||"")})),
   additionalContracts:additionalContracts.filter(linked).map(row=>({id:String(row.id),customerId:String(row.customer_id),contractDate:date(row.contract_date),contractAmount:amount(row.contract_amount)})),
   recoveries:recoveries.filter(linked).map(row=>({id:String(row.id),customerId:String(row.customer_id),recoveryDate:date(row.recovery_date),amount:amount(row.amount),accountingVersion:amount(row.accounting_version)??1,successFeeAmount:amount(row.success_fee_amount),installmentAmount:amount(row.installment_amount)})),
   recoveryAllocations:recoveryAllocations.filter(linked).map(row=>({id:String(row.id),recoveryId:String(row.recovery_id),customerId:String(row.customer_id),paymentId:String(row.payment_schedule_id||""),amount:amount(row.amount)})),
   recoverySplits:(splitResult.data||[]).filter(linked).map(row=>({recoveryId:String(row.recovery_id),customerId:String(row.customer_id),successFee:amount(row.success_fee)})),
  };
  return NextResponse.json({...source,viewerName:profile.name||user.email||"사용자",viewerRole:role},{headers});
 }catch{
  return NextResponse.json({error:"원장 자료를 불러오지 못했습니다. 잠시 후 다시 시도해주세요."},{status:500,headers});
 }
}
