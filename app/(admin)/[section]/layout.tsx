import type {ReactNode} from "react";
import {notFound,redirect} from "next/navigation";
import {createClient} from "@/lib/supabase/server";
import {isAdminOnlyPath,normalizeRole} from "@/lib/rbac";
import {withReadDeadline} from "@/lib/supabase/read-deadline";

function SectionUnavailable(){
 return <section role="alert" className="mx-auto max-w-md rounded-xl border border-slate-200 bg-white p-6"><h1 className="text-lg font-bold">메뉴 권한을 확인하지 못했습니다.</h1><p className="mt-3 text-sm leading-6 text-slate-600">서버 연결이 지연되고 있습니다. 잠시 후 다시 시도해주세요.</p><a href="" className="mt-5 inline-block rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white">다시 시도</a></section>;
}
function expiredSession(error:unknown){
 const value=error as {status?:number;name?:string;code?:string}|null;
 return value?.name==="AuthSessionMissingError"||value?.status===401||value?.status===403
  ||["bad_jwt","session_not_found","refresh_token_not_found","refresh_token_already_used"].includes(value?.code||"");
}
async function readAuth(){const supabase=await createClient();return {supabase,result:await supabase.auth.getUser()}}

export default async function SectionLayout({children,params}:{children:ReactNode;params:Promise<{section:string}>}){
 const {section}=await params;
 if(!["changes","analytics","leads","accidents","customers","db","contracts","payments","repayments","settlements","lenders","board"].includes(section))notFound();
 if(!isAdminOnlyPath(`/${section}`))return children;

 let context:Awaited<ReturnType<typeof readAuth>>;
 try{context=await withReadDeadline(readAuth)}catch(error){if(expiredSession(error))redirect("/login");return <SectionUnavailable/>}
 const {supabase,result:{data,error:authError}}=context;
 const user=data?.user;
 if(authError){if(expiredSession(authError))redirect("/login");return <SectionUnavailable/>}
 if(!user)redirect("/login");

 const controller=new AbortController();
 let profile:{role:string}|null;
 try{
  const result=await withReadDeadline(()=>supabase.from("profiles").select("role").eq("id",user.id).abortSignal(controller.signal).maybeSingle());
  if(result.error)return <SectionUnavailable/>;
  profile=result.data;
 }catch{return <SectionUnavailable/>}finally{controller.abort()}
 if(!profile||(profile.role!=="ADMIN"&&profile.role!=="STAFF"))return <SectionUnavailable/>;
 if(normalizeRole(profile.role)!=="ADMIN")redirect("/");
 return children;
}
