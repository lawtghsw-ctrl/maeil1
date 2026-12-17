import {redirect} from "next/navigation";
import {Sidebar} from "@/components/sidebar";
import {Header} from "@/components/header";
import {AdminStoreProvider} from "@/components/store";
import {createClient} from "@/lib/supabase/server";
import {RoleProvider} from "@/components/role-provider";
import {AccessGuard} from "@/components/access-guard";
import {withReadDeadline} from "@/lib/supabase/read-deadline";

function expiredSession(error:unknown){
 const value=error as {status?:number;name?:string;code?:string}|null;
 return value?.name==="AuthSessionMissingError"||value?.status===401||value?.status===403
  ||["bad_jwt","session_not_found","refresh_token_not_found","refresh_token_already_used"].includes(value?.code||"");
}
function AdminUnavailable(){
 return <main className="grid min-h-screen place-items-center bg-slate-100 p-4"><section role="alert" className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-7 shadow-sm"><h1 className="text-lg font-bold text-slate-900">관리자 정보를 불러오지 못했습니다.</h1><p className="mt-3 text-sm leading-6 text-slate-600">서버 연결 또는 계정 권한을 확인할 수 없습니다. 잠시 후 다시 시도해주세요.</p><div className="mt-6 flex flex-wrap gap-3"><a href="" className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white">다시 시도</a><a href="/login" className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-700">로그인 화면</a></div></section></main>;
}
async function readAuth(){
 const supabase=await createClient();
 return {supabase,result:await supabase.auth.getUser()};
}
export default async function AdminLayout({children}:{children:React.ReactNode}){
 let context:Awaited<ReturnType<typeof readAuth>>;
 try{context=await withReadDeadline(readAuth)}catch(error){if(expiredSession(error))redirect("/login");return <AdminUnavailable/>}
 const {supabase,result:{data:{user},error:authError}}=context;
 if(authError){if(expiredSession(authError))redirect("/login");return <AdminUnavailable/>}
 if(!user)redirect("/login");
 const controller=new AbortController();
 let profile:{name:string;role:string}|null;
 try{
  const result=await withReadDeadline(()=>supabase.from("profiles").select("name,role").eq("id",user.id).abortSignal(controller.signal).maybeSingle());
  if(result.error)return <AdminUnavailable/>;
  profile=result.data;
 }catch{return <AdminUnavailable/>}finally{controller.abort()}
 if(!profile||(profile.role!=="ADMIN"&&profile.role!=="STAFF"))return <AdminUnavailable/>;
 const initialProfile={name:profile.name||user.email||"사용자",role:profile.role};
 return <RoleProvider initialProfile={initialProfile}><AdminStoreProvider><Sidebar/><div className="min-h-screen lg:pl-[248px]"><Header/><main className="min-w-0 max-w-full overflow-x-hidden p-3 sm:p-4 lg:p-7"><AccessGuard>{children}</AccessGuard></main></div></AdminStoreProvider></RoleProvider>
}
