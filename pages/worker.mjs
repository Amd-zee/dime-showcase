function configuredOrigin(value) {
  try { const url = new URL(value); return url.protocol === "https:" && url.origin === value ? value : null; } catch { return null; }
}
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE']);
const FORWARD = ['content-type', 'accept', 'cookie', 'origin', 'x-csrf-token', 'idempotency-key'];
function failure(status, code) {
  return Response.json({error:{code,message:'Request could not be completed.'}}, {status,headers:{
    'Cache-Control':'no-store','Pragma':'no-cache','X-Content-Type-Options':'nosniff','Strict-Transport-Security':'max-age=31536000',
    'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",
  }});
}
async function boundedBody(request) {
  if (!request.body) return undefined;
  const reader=request.body.getReader();const parts=[];let size=0;
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
    if(size>16384){await reader.cancel();throw new Error('BODY_LIMIT');}parts.push(value);}
  const result=new Uint8Array(size);let offset=0;for(const part of parts){result.set(part,offset);offset+=part.byteLength;}return result;
}
export async function proxy(request, env, upstreamFetch=fetch) {
  const WEB_ORIGIN=configuredOrigin(env.WEB_ORIGIN), API_ORIGIN=configuredOrigin(env.API_ORIGIN);
  if(!WEB_ORIGIN || !API_ORIGIN)return failure(503,"PROXY_UNAVAILABLE");
  const url=new URL(request.url);
  if(url.origin!==WEB_ORIGIN || !url.pathname.startsWith('/api/v1/'))return failure(404,'NOT_FOUND');
  if(!METHODS.has(request.method))return failure(405,'METHOD_NOT_ALLOWED');
  if(request.headers.has('authorization') || request.headers.has('content-encoding'))return failure(400,'INVALID_REQUEST');
  if(request.headers.has('origin') && request.headers.get('origin')!==WEB_ORIGIN)return failure(403,'ORIGIN_REJECTED');
  if(!['GET','HEAD'].includes(request.method) && request.headers.get('origin')!==WEB_ORIGIN)return failure(403,'ORIGIN_REQUIRED');
  if(typeof env.WEB_PROXY_SECRET!=='string'||env.WEB_PROXY_SECRET.length<32)return failure(503,'PROXY_UNAVAILABLE');
  const ip=request.headers.get('cf-connecting-ip');
  if(!ip||!(/^[0-9a-fA-F:.]+$/).test(ip))return failure(400,'CLIENT_IDENTITY_REQUIRED');
  let body;try{body=await boundedBody(request);}catch{return failure(413,'BODY_LIMIT');}
  const headers=new Headers();for(const name of FORWARD){const value=request.headers.get(name);if(value!==null)headers.set(name,value);}
  const time=Date.now().toString();
  const payload=JSON.stringify([time,request.method,url.pathname+url.search,ip,request.headers.get('origin')??'']);
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.WEB_PROXY_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(payload));
  headers.set('x-dime-client-ip',ip);headers.set('x-dime-proxy-time',time);
  headers.set('x-dime-proxy-signature',[...new Uint8Array(signature)].map(b=>b.toString(16).padStart(2,'0')).join(''));
  try{
    const response=await upstreamFetch(API_ORIGIN+url.pathname+url.search,{method:request.method,headers,body,redirect:'manual',signal:AbortSignal.timeout(25000)});
    if(response.status>=300&&response.status<400){await response.body?.cancel();return failure(502,'UPSTREAM_REDIRECT');}
    const output=new Headers(response.headers);
    if(/;\s*domain=/i.test(output.get('set-cookie')??'')){await response.body?.cancel();return failure(502,'COOKIE_SCOPE');}
    output.set('Cache-Control','no-store');output.set('Pragma','no-cache');
    for(const name of [...output.keys()])if(name.startsWith('x-dime-')||name.startsWith('access-control-'))output.delete(name);
    return new Response(response.body,{status:response.status,headers:output});
  }catch{return failure(503,'UPSTREAM_UNAVAILABLE');}
}
export default {fetch(request,env){return proxy(request,env);}};
