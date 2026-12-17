export class ReadDeadlineError extends Error {
 readonly code="READ_DEADLINE_EXCEEDED";
 constructor(readonly timeoutMs:number){
  super("서버 응답 시간이 초과되었습니다.");
  this.name="ReadDeadlineError";
 }
}

/** Bound one operation without retrying it. APIs supporting AbortSignal should
 * also be cancelled by the caller. Late resolution/rejection is consumed. */
export function withReadDeadline<T>(run:()=>PromiseLike<T>,timeoutMs=10_000):Promise<T>{
 if(!Number.isFinite(timeoutMs)||timeoutMs<0)throw new RangeError("timeoutMs must be a finite nonnegative number");
 return new Promise<T>((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new ReadDeadlineError(timeoutMs)),timeoutMs);
  Promise.resolve().then(run).then(
   value=>{clearTimeout(timer);resolve(value)},
   error=>{clearTimeout(timer);reject(error)},
  );
 });
}
