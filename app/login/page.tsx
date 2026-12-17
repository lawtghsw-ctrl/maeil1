"use client";
import {FormEvent,useEffect,useRef,useState} from "react";
import {useRouter} from "next/navigation";
import {BrandLogo} from "@/components/brand-logo";
import {createClient} from "@/lib/supabase/client";
import {ReadDeadlineError,withReadDeadline} from "@/lib/supabase/read-deadline";

const connectionError="로그인 서버에 연결하지 못했습니다. 잠시 후 로그인 버튼을 다시 눌러주세요.";
export default function LoginPage(){
 const router=useRouter();
 const [email,setEmail]=useState("");const [password,setPassword]=useState("");
 const [loading,setLoading]=useState(false);const [error,setError]=useState("");
 const [needsReload,setNeedsReload]=useState(false);
 const mounted=useRef(true);const inFlight=useRef(false);const attempt=useRef(0);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;attempt.current+=1;inFlight.current=false}},[]);
 async function submit(e:FormEvent){
  e.preventDefault();
  if(inFlight.current)return;
  const request=++attempt.current;
  let timedOut=false;
  inFlight.current=true;setLoading(true);setError("");
  try{
   // Session creation is attempted once. A timeout never starts another sign-in.
   const result=await withReadDeadline(()=>createClient().auth.signInWithPassword({email,password}));
   if(!mounted.current||attempt.current!==request)return;
   if(result.error){
    const network=result.error.name==="AuthRetryableFetchError"||result.error.name==="AuthInvalidTokenResponseError"
     ||!result.error.status||result.error.status>=500||result.error.status===408||result.error.status===429;
    setError(network?connectionError:"이메일 또는 비밀번호를 확인해주세요.");
    return;
   }
   if(!result.data.session||!result.data.user){setError(connectionError);return}
   router.replace("/");router.refresh();
  }catch(error){
   timedOut=error instanceof ReadDeadlineError;
   if(mounted.current&&attempt.current===request){
    setNeedsReload(timedOut);
    setError(timedOut?"로그인 응답 시간이 초과되었습니다. 새로고침 후 다시 로그인해주세요.":connectionError);
   }
  }finally{
   // The SDK may still write a session after timeout. Keep this attempt locked
   // until a full reload; a second sign-in here could race that late response.
   if(attempt.current===request){if(!timedOut)inFlight.current=false;if(mounted.current)setLoading(false)}
  }
 }
 return <main className="grid min-h-screen place-items-center bg-slate-100 p-4"><form onSubmit={submit} className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-7 shadow-xl"><div className="mb-7"><h1><BrandLogo variant="login"/></h1><p className="mt-2 text-xs text-slate-400">통합 업무관리 시스템</p></div><label className="text-sm font-semibold">이메일<input type="email" required value={email} onChange={e=>setEmail(e.target.value)} className="mt-2 h-11 w-full rounded-lg border border-slate-200 px-3 outline-none focus:border-blue-400 focus:ring-blue-100" placeholder="name@example.com"/></label><label className="mt-4 block text-sm font-semibold">비밀번호<input type="password" required value={password} onChange={e=>setPassword(e.target.value)} className="mt-2 h-11 w-full rounded-lg border border-slate-200 px-3 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" placeholder="비밀번호"/></label>{error&&<div role="alert" className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}<button disabled={loading||needsReload} className="mt-6 h-11 w-full rounded-lg bg-blue-600 font-semibold text-white hover:bg-blue-700 disabled:opacity-50">{loading?"로그인 중...":"로그인"}</button>{needsReload&&<button type="button" onClick={()=>window.location.reload()} className="mt-3 h-11 w-full rounded-lg border border-blue-200 text-sm font-semibold text-blue-700">새로고침 후 다시 로그인</button>}</form></main>;
}
