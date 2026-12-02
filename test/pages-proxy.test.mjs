import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import worker,{proxy} from '../pages/worker.mjs';
const origin='https://web.example';
const env={WEB_ORIGIN:'https://web.example',API_ORIGIN:'https://api.example',WEB_PROXY_SECRET:'disposable-proxy-test-key-not-for-production'};
const headers={'cf-connecting-ip':'198.51.100.7',Origin:origin};
test('fixed upstream, authenticated client identity and host-only cookie propagation',async()=>{
  let calls=0;const result=await proxy(new Request(origin+'/api/v1/auth/login',{method:'POST',headers:{...headers,'Content-Type':'application/json','x-dime-client-ip':'forged','x-dime-proxy-signature':'forged','X-Forwarded-For':'forged'},body:'{}'}),env,async(url,init)=>{
    calls++;assert.equal(url,'https://api.example/api/v1/auth/login');
    assert.equal(init.headers.get('x-forwarded-for'),null);
    assert.equal(init.headers.get('x-dime-client-ip'),'198.51.100.7');
    const payload=JSON.stringify([init.headers.get('x-dime-proxy-time'),'POST','/api/v1/auth/login','198.51.100.7',origin]);
    assert.equal(init.headers.get('x-dime-proxy-signature'),createHmac('sha256',env.WEB_PROXY_SECRET).update(payload).digest('hex'));
    assert.equal(init.redirect,'manual');
    return Response.json({ok:true},{headers:{'Set-Cookie':'dime_session=fixture; Path=/api/v1; HttpOnly; Secure; SameSite=Strict'}});
  });assert.equal(calls,1);assert.equal(result.status,200);assert.match(result.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Strict/);assert.equal(result.headers.get('cache-control'),'no-store');
});
for(const[name,path,init,status]of[
 ['non-API route','/',{headers},404],['traversal','/api/v1/../../other',{headers},404],
 ['foreign origin','/api/v1/auth/login',{method:'POST',headers:{...headers,Origin:'https://attacker.invalid'}},403],
 ['missing mutation Origin','/api/v1/auth/logout',{method:'POST',headers:{'cf-connecting-ip':'198.51.100.7'}},403],
 ['browser bearer','/api/v1/auth/me',{headers:{...headers,Authorization:'Bearer fixture'}},400],
 ['missing edge IP','/api/v1/auth/me',{headers:{Origin:origin}},400],
 ['disallowed method','/api/v1/auth/me',{method:'TRACE',headers},405],
 ['oversized body','/api/v1/auth/login',{method:'POST',headers,body:'x'.repeat(16385)},413],
])test(name+' does not reach upstream',async()=>{
  // Fetch's Request constructor itself forbids TRACE; emulate that method only.
  const request=name==='disallowed method'?{url:origin+path,method:'TRACE',headers:new Headers(headers)}:new Request(origin+path,init);
  const response=await proxy(request,env,()=>{throw Error('Upstream must not run');});assert.equal(response.status,status);
});
test('preview hostname cannot use production credentials',async()=>{
  const r=await proxy(new Request('https://preview.pages.dev/api/v1/auth/me',{headers}),env,()=>{throw Error('No upstream');});assert.equal(r.status,404);
});
test('redirects and domain-scoped upstream cookies fail closed',async()=>{
  for(const response of [new Response(null,{status:302,headers:{Location:'https://attacker.invalid'}}),new Response('{}',{headers:{'Set-Cookie':'dime_session=fixture; Domain=railway.app'}})]){
    const r=await proxy(new Request(origin+'/api/v1/auth/me',{headers}),env,async()=>response);assert.equal(r.status,502);
  }
});
test('deployment entrypoint ignores Workers execution context as an upstream fetch',async()=>{
  const r=await worker.fetch(new Request(origin+'/api/v1/auth/me',{headers}),{},{});assert.equal(r.status,503);
});

test('proxy configuration fails closed without explicit HTTPS origins', async()=>{
  for(const config of [{},{...env,API_ORIGIN:undefined},{...env,API_ORIGIN:'http://api.example'},{...env,API_ORIGIN:'https://user:pass@api.example'},{...env,WEB_ORIGIN:'https://web.example/path'}]){
    let calls=0;const response=await proxy(new Request(origin+'/api/v1/auth/me',{headers}),config,async()=>{calls++;return new Response();});
    assert.equal(response.status,503);assert.equal(calls,0);
  }
});
