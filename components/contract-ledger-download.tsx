"use client";

import {useEffect,useRef,useState} from "react";
import {Download} from "lucide-react";
import {Button,Modal} from "@/components/ui";
import {useRole} from "@/components/role-provider";
import {isScheduleDate} from "@/lib/schedule-plans";
import type {ContractLedgerSource} from "@/lib/contract-ledger";

type LedgerResponse=ContractLedgerSource&{viewerName:string;viewerRole:string};
function currentPeriod(){
 const today=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
 return {start:`${today.slice(0,7)}-01`,end:today};
}

export function ContractLedgerDownload(){
 const viewer=useRole();
 const scope=JSON.stringify([viewer.name,viewer.role]);
 const [open,setOpen]=useState(false),[period,setPeriod]=useState(currentPeriod),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const pending=useRef<AbortController|null>(null),context=useRef(scope);
 context.current=scope;
 useEffect(()=>{
  setOpen(false);setBusy(false);setError("");setPeriod(currentPeriod());
  return ()=>{pending.current?.abort();pending.current=null};
 },[scope]);

 async function download(){
  if(pending.current)return;
  if(!isScheduleDate(period.start)||!isScheduleDate(period.end)||period.start>period.end){setError("입금내역 시작일과 종료일을 올바르게 선택해주세요.");return}
  const request=new AbortController();pending.current=request;setBusy(true);setError("");
  const current=()=>pending.current===request&&context.current===scope;
  try{
   const response=await fetch("/api/contracts/ledger",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(period),signal:request.signal});
   const source=await response.json() as LedgerResponse&{error?:string};
   if(!current())return;
   if(!response.ok)throw new Error(source.error||"원장 자료를 불러오지 못했습니다.");
   if(source.start!==period.start||source.end!==period.end||source.viewerName!==viewer.name||source.viewerRole!==viewer.role)throw new Error("원장 조회 계정이나 기간이 변경되었습니다. 새로고침 후 다시 시도해주세요.");
   const {downloadContractLedger}=await import("@/lib/contract-ledger-excel");
   if(!current())return;
   await downloadContractLedger(source,current);
   if(current())setOpen(false);
  }catch(failure){if(current())setError(failure instanceof Error?failure.message:"원장을 다운로드하지 못했습니다.")}
  finally{if(pending.current===request){pending.current=null;setBusy(false)}}
 }
 return <>
  <Button variant="secondary" onClick={()=>{setError("");setOpen(true)}}><Download size={15}/>원장 다운</Button>
  <Modal open={open} title="입금내역 원장 다운로드" busy={busy} onClose={()=>{if(!busy)setOpen(false)}}>
   <div className="space-y-4">
    <p className="text-sm leading-6 text-slate-600">선택 기간의 완료된 실입금 내역을 고객별 한 줄로 집계합니다. 미수금은 종료일까지의 입금과 환수 분납 충당금을 반영하고, 미수 경과일은 마지막 납부일부터 계산합니다.</p>
    <div className="grid gap-3 sm:grid-cols-2">
     <label className="text-xs font-semibold text-slate-600">입금 시작일<input aria-label="원장 입금 시작일" type="date" value={period.start} disabled={busy} onChange={event=>setPeriod(value=>({...value,start:event.target.value}))} className="mt-1 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm"/></label>
     <label className="text-xs font-semibold text-slate-600">입금 종료일<input aria-label="원장 입금 종료일" type="date" value={period.end} disabled={busy} onChange={event=>setPeriod(value=>({...value,end:event.target.value}))} className="mt-1 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm"/></label>
    </div>
    <p className="text-xs leading-5 text-slate-500">현재 계약 조회 범위의 전체 원장과 담당자별 원장을 각각의 시트로 다운로드합니다. 추가수임과 환수 성공보수는 해당 항목에 표시하며, 환수 충당금을 새로운 입금으로 중복 계산하지 않습니다.</p>
    {error&&<p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    <div className="flex justify-end gap-2"><Button variant="secondary" disabled={busy} onClick={()=>setOpen(false)}>취소</Button><Button disabled={busy} onClick={download}>{busy?"원장 생성 중…":"엑셀 다운로드"}</Button></div>
   </div>
  </Modal>
 </>;
}
