import {createServerClient} from "@supabase/ssr";
import {NextResponse,type NextRequest} from "next/server";
import {withReadDeadline} from "@/lib/supabase/read-deadline";
export async function updateSession(request:NextRequest){
 if(request.nextUrl.pathname.startsWith("/api/meta/webhook")||request.nextUrl.pathname.startsWith("/api/google-sheet/lead"))return NextResponse.next();
 let response=NextResponse.next({request});
 const supabase=createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,{cookies:{getAll(){return request.cookies.getAll()},setAll(cookiesToSet){cookiesToSet.forEach(({name,value})=>request.cookies.set(name,value));response=NextResponse.next({request});cookiesToSet.forEach(({name,value,options})=>response.cookies.set(name,value,options))}}});
 let claimsResult:Awaited<ReturnType<typeof supabase.auth.getClaims>>;
 try{claimsResult=await withReadDeadline(()=>supabase.auth.getClaims(),10_000)}
 catch{return new NextResponse("로그인 서버 연결이 지연되고 있습니다. 잠시 후 새로고침해주세요.",{status:503,headers:{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store","Retry-After":"5"}})}
 const {data}=claimsResult;
 const hasUser=!!data?.claims;
 const isLogin=request.nextUrl.pathname.startsWith("/login");
 if(!hasUser&&!isLogin){const url=request.nextUrl.clone();url.pathname="/login";return NextResponse.redirect(url)}
 if(hasUser&&isLogin){const url=request.nextUrl.clone();url.pathname="/";return NextResponse.redirect(url)}
 return response;
}
