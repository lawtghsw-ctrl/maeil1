export type DashboardCashDay={paidDate:string;inflow:number;outflow:number;net:number};
export type DashboardCashSummary={company:DashboardCashDay[];assigned:DashboardCashDay[]};

function parseDays(value:unknown):DashboardCashDay[]{
 if(!Array.isArray(value))throw new Error("입출금 집계 응답을 확인하지 못했습니다.");
 const dates=new Set<string>();
 return value.map(item=>{
  if(!item||typeof item!=="object")throw new Error("입출금 집계 응답을 확인하지 못했습니다.");
  const {paidDate,inflow,outflow,net}=item;
  if(typeof paidDate!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(paidDate)||dates.has(paidDate)
   ||![inflow,outflow,net].every(n=>typeof n==="number"&&Number.isFinite(n))
   ||inflow<0||outflow<0||Math.abs(inflow-outflow-net)>0.000001)
   throw new Error("입출금 집계 응답을 확인하지 못했습니다.");
  const date=new Date(`${paidDate}T00:00:00Z`);
  if(paidDate.startsWith("0000")||!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==paidDate)
   throw new Error("입출금 집계 날짜를 확인하지 못했습니다.");
  dates.add(paidDate);
  return {paidDate,inflow,outflow,net};
 });
}

export function parseDashboardCashSummary(value:unknown):DashboardCashSummary{
 if(!value||typeof value!=="object")throw new Error("입출금 집계 응답을 확인하지 못했습니다.");
 const summary=value as Record<string,unknown>;
 return {company:parseDays(summary.company),assigned:parseDays(summary.assigned)};
}

export async function loadDashboardCashSummary(rpc:()=>PromiseLike<{data:unknown;error:{message:string}|null}>){
 try{
  const result=await rpc();
  if(result.error)return {data:null,error:result.error};
  return {data:[parseDashboardCashSummary(result.data)],error:null};
 }catch(failure){
  return {data:null,error:{message:failure instanceof Error?failure.message:"입출금 합계를 불러오지 못했습니다."}};
 }
}

export function summarizeDashboardCash(rows:readonly DashboardCashDay[],start="",end=""){
 const totals={inflow:0,outflow:0,net:0};
 for(const row of rows){
  if((start&&row.paidDate<start)||(end&&row.paidDate>end))continue;
  totals.inflow+=row.inflow;totals.outflow+=row.outflow;totals.net+=row.net;
 }
 return totals;
}
