import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync, sign, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { ApiError, AuthService, SupabasePasswordVerifier, MEMBER_AUTH_POLICY } from '../src/auth.js';
import { Ledger, type Entry, type Revision } from '../src/ledger.js';
import { migrate } from '../src/migrate.js';
import { MEMBER_ONE, MEMBER_TWO, seedMembers } from '../src/sample.js';
import { LOCAL_ACCOUNTS, LOCAL_AUTH_URL, provisionLocalAuth, resetReviewPassword, enrollReviewTotp } from '../scripts/local-auth.js';

const connectionString = process.env.API_TEST_DATABASE_URL;
if (!connectionString) throw new Error('API_TEST_DATABASE_URL is required (separate disposable local Postgres database)');
const database = new URL(connectionString);
if (!['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) || database.pathname !== '/dime_api_test') {
  throw new Error('API tests require local dime_api_test; they must not share the ledger fixture database');
}
const owner = new pg.Pool({ connectionString });
const pool = new pg.Pool({ connectionString, options: '-c role=dime_app', max: 12 });
const verifier = new SupabasePasswordVerifier(LOCAL_AUTH_URL, 'local-direct-auth-no-gateway');
const authOptions = { hmacSecret: 'local-test-hmac-secret-at-least-32-bytes-long',
  accounts: { MemberOne: LOCAL_ACCOUNTS.MemberOne.email, MemberTwo: LOCAL_ACCOUNTS.MemberTwo.email } };
const auth = new AuthService(pool, verifier, {...authOptions, ...MEMBER_AUTH_POLICY});
const ledger = new Ledger(pool);
const origin = 'http://127.0.0.1:3400';
let server: Server;
let base: string;
const entryBody = (overrides = {}) => ({ effectiveDate: '2023-12-20', payerId: MEMBER_ONE,
  amountPaisa: '100000', description: 'API sample amount owed', ...overrides });
interface Client { cookie?: string; token?: string; logoutTicket?: string; csrfToken: string; sessionId: string; member: { id: string }; expiresAt: string }

async function call(path: string, options: { method?: string; body?: unknown; client?: Client; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Origin: origin, ...options.headers };
  if (options.client?.cookie) headers.Cookie = options.client.cookie;
  if (options.client?.token) headers.Authorization = `Bearer ${options.client.token}`;
  if (options.client) headers['X-CSRF-Token'] = options.client.csrfToken;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method: options.method ?? 'GET', headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
  const body = response.status === 204 ? null : await response.json();
  return { response, body };
}
async function login(handle: 'MemberOne' | 'MemberTwo', clientType: 'web' | 'android' = 'web'): Promise<Client> {
  const { response, body } = await call('/auth/login', { method: 'POST', body: {
    username: handle, password: LOCAL_ACCOUNTS[handle].password, clientType,
  } });
  assert.equal(response.status, 200, JSON.stringify(body));
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  return { ...body, ...(cookie ? { cookie } : {}) } as Client;
}
async function create(client: Client, changes = {}, key = randomUUID()) {
  return call('/entries', { method: 'POST', client, headers: { 'Idempotency-Key': key }, body: entryBody(changes) });
}
async function edit(client: Client, entry: Entry, changes = {}, key = randomUUID()) {
  return call(`/entries/${entry.id}`, { method: 'PUT', client, headers: { 'Idempotency-Key': key },
    body: { ...entryBody(changes), expectedVersion: entry.version } });
}
async function counts(): Promise<string[]> {
  return (await owner.query(`SELECT (SELECT count(*)::text FROM dime.ledger_entries) AS entries,
    (SELECT count(*)::text FROM dime.ledger_revisions) AS revisions,
    (SELECT count(*)::text FROM dime.write_requests) AS requests`)).rows.flatMap((row) => [row.entries, row.revisions, row.requests]);
}
async function listen(app: ReturnType<typeof createApp>): Promise<{ server: Server; base: string }> {
  const current = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { current.once('listening', resolve); current.once('error', reject); });
  return { server: current, base: `http://127.0.0.1:${(current.address() as AddressInfo).port}` };
}
async function close(current: Server) {
  current.closeIdleConnections();
  await new Promise<void>((resolve, reject) => current.close((error) => error ? reject(error) : resolve()));
}

describe('Express API with real local Postgres and Supabase Auth', { concurrency: false }, () => {
  test('Overview reuses ledger balances and history for both members and rejects revoked sessions',async()=>{
    await ledger.createEntry(MEMBER_ONE,randomUUID(),entryBody());
    for(const handle of ['MemberOne','MemberTwo'] as const){
      const client=await login(handle,'android');
      const result=await call('/overview',{client});
      assert.equal(result.response.status,200);
      assert.deepEqual(result.body.balance,{...await ledger.currentBalance(client.member.id),currency:'PKR',verdict:'MemberTwo owes MemberOne PKR 1000.00.'});
      assert.deepEqual(result.body.current,await ledger.statement(client.member.id,result.body.balance.asOfDate.slice(0,7)));
      assert.equal(result.body.members.length,2);assert.equal(result.body.recent.length,1);
      await call('/auth/logout',{method:'POST',client,body:{}});
      assert.equal((await call('/overview',{client})).response.status,401);
    }
    assert.equal((await call('/overview')).response.status,401);
  });

  test('Pages signature binds client identity, method, path and Origin while cookie CSRF remains enforced',async()=>{
    const webOrigin='https://dime.example',apiOrigin='https://api.example',secret='disposable-proxy-secret-at-least-32-bytes';
    const edge=await listen(createApp({auth,ledger,origin:webOrigin,apiPublicOrigin:apiOrigin,webProxySecret:secret,railwayIsolatedEdge:true}));
    const ingress={'X-Real-IP':'192.0.2.9','X-Forwarded-Proto':'https','X-Forwarded-Host':'api.example'};
    function signed(method:string,path:string,time=Date.now().toString()){
      const ip='198.51.100.42';return {...ingress,Origin:webOrigin,'X-Dime-Client-IP':ip,'X-Dime-Proxy-Time':time,
        'X-Dime-Proxy-Signature':createHmac('sha256',secret).update(JSON.stringify([time,method,'/api/v1'+path,ip,webOrigin])).digest('hex')};
    }
    try{
      const response=await fetch(edge.base+'/api/v1/auth/login',{method:'POST',headers:{...signed('POST','/auth/login'),'Content-Type':'application/json'},body:JSON.stringify({username:'MemberOne',password:LOCAL_ACCOUNTS.MemberOne.password,clientType:'web'})});
      assert.equal(response.status,200);const client=await response.json();const setCookie=response.headers.get('set-cookie')!;const cookie=setCookie.split(';')[0]!;
      assert.match(setCookie,/HttpOnly/);assert.match(setCookie,/Secure/);assert.match(setCookie,/SameSite=Strict/);assert.match(setCookie,/Path=\/api\/v1/);assert.doesNotMatch(setCookie,/Domain=/i);
      const get=(headers:Record<string,string>)=>fetch(edge.base+'/api/v1/auth/me',{headers:{...headers,Cookie:cookie}});
      assert.equal((await get(signed('GET','/auth/me'))).status,200);
      assert.equal((await get({...ingress,Origin:webOrigin})).status,403);
      for(const headers of [
        {...signed('GET','/auth/me'),'X-Dime-Client-IP':'198.51.100.43'},
        signed('GET','/overview'),signed('POST','/auth/me'),signed('GET','/auth/me',String(Date.now()-31000)),
        {...signed('GET','/auth/me'),Origin:'https://evil.example'},
      ])assert.equal((await get(headers)).status,403);
      const logoutHeaders={...signed('POST','/auth/logout'),Cookie:cookie,'Content-Type':'application/json'};
      assert.equal((await fetch(edge.base+'/api/v1/auth/logout',{method:'POST',headers:logoutHeaders,body:'{}'})).status,403);
      assert.equal((await fetch(edge.base+'/api/v1/auth/logout',{method:'POST',headers:{...logoutHeaders,'X-CSRF-Token':client.csrfToken},body:'{}'})).status,204);
      const native=await login('MemberTwo','android');
      assert.equal((await fetch(edge.base+'/api/v1/overview',{headers:{...ingress,Authorization:`Bearer ${native.token}`}})).status,200);
    }finally{await close(edge.server);}
  });

  test('Pages client rate limits cannot be evaded by changing untrusted forwarding headers',async()=>{
    const secret='disposable-proxy-secret-at-least-32-bytes',webOrigin='https://dime.example';
    const limited=new AuthService(pool,verifier,{...authOptions,loginLimit:2});
    const edge=await listen(createApp({auth:limited,ledger,origin:webOrigin,apiPublicOrigin:'https://api.example',webProxySecret:secret,railwayIsolatedEdge:true}));
    try{for(let i=0;i<3;i++){
      const time=String(Date.now()),ip='198.51.100.77';
      const signature=createHmac('sha256',secret).update(JSON.stringify([time,'POST','/api/v1/auth/login',ip,webOrigin])).digest('hex');
      const response=await fetch(edge.base+'/api/v1/auth/login',{method:'POST',headers:{Origin:webOrigin,'Content-Type':'application/json',
        'X-Real-IP':`192.0.2.${i+1}`,'X-Forwarded-For':`203.0.113.${i+1}`,'X-Forwarded-Host':'api.example','X-Forwarded-Proto':'https',
        'X-Dime-Client-IP':ip,'X-Dime-Proxy-Time':time,'X-Dime-Proxy-Signature':signature},body:JSON.stringify({username:'unknown',password:'invalid',clientType:'web'})});
      assert.equal(response.status,i===2?429:401);
    }}finally{await close(edge.server);}
  });

  test('startup readiness endpoint is read-only and reveals only availability',async()=>{
    const response=await call('/status');assert.equal(response.response.status,200);assert.deepEqual(response.body,{status:'ok'});
    assert.equal(response.response.headers.get('cache-control'),'no-store');assert.equal((await call('/status',{method:'POST',body:{}})).response.status,401);
  });

  test('API-only deployment exposes neither the website nor frontend assets',async()=>{
    const apiOnly=await listen(createApp({auth,ledger,origin,allowLocalHttp:true}));
    try {
      for(const path of ['/','/overview','/index.html','/assets/index.js','/brand/dime-logo.svg']) {
        const response=await fetch(apiOnly.base+path);
        assert.equal(response.status,404);
        assert.match(response.headers.get('content-type')??'',/application\/json/);
        assert.equal((await response.json()).error.code,'NOT_FOUND');
      }
      assert.equal((await fetch(apiOnly.base+'/api/v1/balance')).status,401);
      assert.equal((await fetch(apiOnly.base+'/healthz')).status,200);
    }finally{await close(apiOnly.server);}
  });

  test('internal health probe reveals only readiness and never weakens HTTPS on private routes',async()=>{
    let available=true;
    const health=await listen(createApp({auth,ledger,origin:'https://dime.example',healthcheck:async()=>{
      if(!available)throw new Error('private diagnostic must not leave the server');await pool.query('SELECT 1');
    }}));
    try {
      const response=await fetch(health.base+'/healthz');assert.equal(response.status,200);
      assert.deepEqual(await response.json(),{status:'ok'});assert.equal(response.headers.get('cache-control'),'no-store');
      assert.equal((await fetch(health.base+'/api/v1/balance')).status,400);
      available=false;const unavailable=await fetch(health.base+'/healthz');assert.equal(unavailable.status,503);
      assert.deepEqual(await unavailable.json(),{status:'unavailable'});
    }finally{await close(health.server);}
  });

  for (const handle of ['MemberOne','MemberTwo'] as const) test(`${handle}: approved password-only policy preserves enrollment on logout and rejects removed devices`, async () => {
    assert.equal(MEMBER_AUTH_POLICY.requireMfa,false);
    const web = await login(handle);
    const android = await login(handle,'android');
    assert.equal((await call('/auth/me',{client:web})).response.status,200);
    const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const publicKey=keys.publicKey.export({format:'der',type:'spki'}).toString('base64');
    const enrollment=await call('/auth/devices',{method:'POST',client:android,body:{publicKey,label:'Disposable password enrollment'}});
    assert.equal(enrollment.response.status,201);
    const deviceId=enrollment.body.deviceId as string;
    await owner.query("UPDATE dime.sessions SET created_at=clock_timestamp()-interval '11 minutes' WHERE id=$1",[android.sessionId]);
    assert.equal((await call('/auth/devices',{method:'POST',client:android,body:{publicKey,label:'Requires fresh password'}})).response.status,403);
    assert.equal((await call('/auth/logout',{method:'POST',client:android,body:{}})).response.status,204);
    assert.equal((await call('/auth/me',{client:android})).response.status,401);
    assert.equal((await owner.query('SELECT revoked_at FROM dime.devices WHERE id=$1',[deviceId])).rows[0].revoked_at,null);
    const challenge=await auth.deviceChallenge(deviceId);
    const proof=sign('sha256',Buffer.from(challenge.message),keys.privateKey).toString('base64');
    const fresh=await auth.deviceLogin(deviceId,challenge.id,proof);
    assert.notEqual(fresh.session.id,android.sessionId);
    assert.equal((await auth.authenticate(fresh.token)).member.id,web.member.id);
    await assert.rejects(auth.authenticate(android.token!));
    await assert.rejects(auth.enrollDevice(fresh.session,publicKey,'No enrollment from fingerprint session'));
    const pending=await auth.deviceChallenge(deviceId);
    assert.equal((await call(`/auth/devices/${deviceId}`,{method:'DELETE',client:web})).response.status,204);
    await assert.rejects(auth.deviceChallenge(deviceId));
    await assert.rejects(auth.deviceLogin(deviceId,pending.id,sign('sha256',Buffer.from(pending.message),keys.privateKey).toString('base64')));
    await assert.rejects(auth.authenticate(fresh.token));
    assert.equal((await call('/auth/me',{client:web})).response.status,200);
  });

  test('legacy optional MFA mode remains isolated from the approved member policy', {skip:process.env.DIME_REVIEW_FIXTURES !== '1'}, async () => {
    const secure = new AuthService(pool,verifier,{...authOptions,requireMfa:true});
    const old = await auth.login('MemberOne',LOCAL_ACCOUNTS.MemberOne.password,'android');
    await assert.rejects(secure.authenticate(old.token), (e:unknown)=>e instanceof ApiError && e.status===401);
    const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const publicKey=keys.publicKey.export({format:'der',type:'spki'}).toString('base64');
    const legacyDevice=await auth.enrollDevice(old.session,publicKey,'legacy test');
    await assert.rejects(secure.deviceChallenge(legacyDevice));
    await assert.rejects(secure.enrollDevice(old.session,publicKey,'not approved'));
    await assert.rejects(secure.login('MemberOne',LOCAL_ACCOUNTS.MemberOne.password,'web','123456'));
    const factor=await enrollReviewTotp('MemberOne');
    try {
      assert.deepEqual(await factor.passwordOnlyMutationStatuses(),{enroll:403,remove:422});
      await owner.query('UPDATE dime.members SET mfa_factor_id=$1 WHERE id=$2',[factor.factorId,MEMBER_ONE]);
      await assert.rejects(secure.login('MemberOne',LOCAL_ACCOUNTS.MemberOne.password,'web'));
      await assert.rejects(secure.login('MemberOne',LOCAL_ACCOUNTS.MemberOne.password,'web','not-a-code'));
      // Enrollment itself used a TOTP. Wait for the next real time step rather than
      // weakening replay controls or adjusting the provider clock.
      await new Promise(resolve=>setTimeout(resolve,31000-Date.now()%30000));
      const fresh=await secure.login('MemberOne',LOCAL_ACCOUNTS.MemberOne.password,'android',factor.code());
      assert.equal((await secure.authenticate(fresh.token)).member.id,MEMBER_ONE);
      assert.equal((await owner.query('SELECT mfa_verified FROM dime.sessions WHERE id=$1',[fresh.session.id])).rows[0].mfa_verified,true);
      const device=await secure.enrollDevice(fresh.session,publicKey,'approved test');
      await secure.revoke(MEMBER_ONE,fresh.session.id);
      const c=await secure.deviceChallenge(device);
      const signed=await secure.deviceLogin(device,c.id,sign('sha256',Buffer.from(c.message),keys.privateKey).toString('base64'));
      assert.notEqual(signed.session.id,fresh.session.id);
      await assert.rejects(secure.authenticate(fresh.token));
      assert.equal((await secure.authenticate(signed.token)).member.id,MEMBER_ONE);
      // A replacement factor cannot be selected by the caller, nor can an old
      // pinned factor remain usable after owner recovery changes the pin.
      await owner.query('UPDATE dime.members SET mfa_factor_id=$1 WHERE id=$2',[randomUUID(),MEMBER_ONE]);
      await assert.rejects(secure.login('MemberOne',LOCAL_ACCOUNTS.MemberOne.password,'web',factor.code()));
      await assert.rejects(secure.authenticate(signed.token));
      await assert.rejects(secure.deviceChallenge(device));
    } finally { await factor.cleanup(); }
  });

  test('every cookie mutation requires exact Origin and CSRF, including device management',async()=>{
    const client=await login('MemberOne');
    const routes:[string,string][]=[['POST','/entries'],['POST','/entries/preview'],['PUT',`/entries/${randomUUID()}`],
      ['POST','/auth/devices'],['DELETE',`/auth/devices/${randomUUID()}`],['DELETE',`/auth/sessions/${randomUUID()}`],['POST','/auth/logout']];
    for(const [method,path] of routes) for(const headers of [{},{Origin:origin},{Origin:origin+'/', 'X-CSRF-Token':client.csrfToken},
      {Origin:'null','X-CSRF-Token':client.csrfToken},{'X-CSRF-Token':client.csrfToken}]) {
      const response=await fetch(`${base}/api/v1${path}`,{method,headers:{Cookie:client.cookie!,'Content-Type':'application/json',...headers},...(method==='DELETE'?{}:{body:'{}'})});
      assert.equal(response.status,403,method+' '+path);
    }
    assert.equal((await call('/auth/me',{client})).response.status,200);
  });

  test('device ownership and challenge binding cannot cross members or devices',async()=>{
    const a=await login('MemberOne','android'), b=await login('MemberTwo','android');
    const key=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const body={publicKey:key.publicKey.export({format:'der',type:'spki'}).toString('base64'),label:'disposable'};
    const da=(await call('/auth/devices',{method:'POST',client:a,body})).body.deviceId;
    const db=(await call('/auth/devices',{method:'POST',client:b,body})).body.deviceId;
    assert.deepEqual((await call('/auth/devices',{client:a})).body.devices.map((d:{id:string})=>d.id),[da]);
    await call('/auth/devices/'+db,{method:'DELETE',client:a});
    assert.equal((await owner.query('SELECT revoked_at FROM dime.devices WHERE id=$1',[db])).rows[0].revoked_at,null);
    const c=(await call('/auth/device/challenge',{method:'POST',body:{deviceId:da}})).body;
    const signature=sign('sha256',Buffer.from(c.message),key.privateKey).toString('base64');
    assert.equal((await call('/auth/device/verify',{method:'POST',body:{deviceId:db,challengeId:c.id,signature}})).response.status,401);
    assert.equal((await call('/auth/device/verify',{method:'POST',body:{deviceId:da,challengeId:c.id,signature}})).response.status,200);
  });

  test('web document CSP and safe audit events do not reflect secrets or arbitrary paths',async()=>{
    const events:unknown[]=[];
    const isolated=await listen(createApp({auth,ledger,origin,allowLocalHttp:true,webDirectory:resolve('web-dist'),audit:event=>events.push(event)}));
    try {
      const home=await fetch(isolated.base+'/');
      assert.equal(home.status,200);
      assert.match(home.headers.get('content-security-policy')!,/script-src 'self'/);
      assert.match(home.headers.get('content-security-policy')!,/frame-ancestors 'none'/);
      assert.equal(home.headers.get('cache-control'),'no-store');
      assert.equal(home.headers.get('x-frame-options'),'DENY');
      const marker='SENSITIVE_TEST_MARKER';
      const bad=await fetch(isolated.base+'/api/v1/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:marker,password:marker})});
      assert.equal(bad.status,401);
      const reflected=await fetch(isolated.base+'/'+encodeURIComponent('<script>'+marker+'</script>'));
      assert.ok(!(await reflected.text()).includes(marker));
      assert.ok(!JSON.stringify(events).includes(marker));
      assert.ok(events.some(event=>(event as {event:string}).event==='login'));
    } finally { await close(isolated.server); }
  });

  test('RLS denies accidental client grants and app cannot rewrite device keys or challenges',async()=>{
    for(const sql of ["UPDATE dime.devices SET public_key='changed'","UPDATE dime.device_challenges SET nonce='changed'",
      "UPDATE dime.device_challenges SET expires_at=clock_timestamp()","UPDATE dime.members SET mfa_factor_id=NULL",
      'ALTER TABLE dime.devices DISABLE ROW LEVEL SECURITY'])
      await assert.rejects(pool.query(sql),(e:unknown)=>(e as {code:string}).code==='42501');
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE ROLE dime_review_untrusted NOLOGIN');
      await client.query("CREATE FUNCTION dime.review_future_function() RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'");
      await client.query('GRANT USAGE ON SCHEMA dime TO dime_review_untrusted');
      await client.query('GRANT SELECT ON dime.members,dime.signed_entries TO dime_review_untrusted');
      await client.query('SET LOCAL ROLE dime_review_untrusted');
      assert.equal((await client.query("SELECT has_function_privilege(current_user,'dime.review_future_function()','EXECUTE') AS allowed")).rows[0].allowed,false);
      assert.equal((await client.query('SELECT count(*) FROM dime.members')).rows[0].count,'0');
      await assert.rejects(client.query('SELECT * FROM dime.signed_entries'),(e:unknown)=>(e as {code:string}).code==='42501');
    } finally {await client.query('ROLLBACK');client.release();}
  });

  test('HTTPS forwarding is ignored by default and accepted only from configured proxy peers',async()=>{
    assert.throws(()=>createApp({auth,ledger,origin:'https://dime.example',trustedProxyCidrs:['0.0.0.0/0']}));
    const direct=await listen(createApp({auth,ledger,origin:'https://dime.example'}));
    const proxy=await listen(createApp({auth,ledger,origin:'https://dime.example',trustedProxyCidrs:['127.0.0.1/32','::1/128']}));
    const init={method:'POST',headers:{Origin:'https://dime.example','Content-Type':'application/json','X-Forwarded-Proto':'https','X-Forwarded-For':'192.0.2.10'},
      body:JSON.stringify({username:'MemberOne',password:LOCAL_ACCOUNTS.MemberOne.password})};
    try {
      assert.equal((await fetch(direct.base+'/api/v1/auth/login',init)).status,400);
      const response=await fetch(proxy.base+'/api/v1/auth/login',init);
      assert.equal(response.status,200);
      assert.match(response.headers.get('set-cookie')!,/Secure/);
      assert.match(response.headers.get('set-cookie')!,/HttpOnly/);
      assert.match(response.headers.get('set-cookie')!,/SameSite=Strict/);
      assert.equal(response.headers.get('strict-transport-security'),'max-age=31536000');
    } finally {await close(direct.server);await close(proxy.server);}
  });

  test('isolated Railway ingress requires complete HTTPS metadata and ignores spoofable forwarding chains for throttling',async()=>{
    assert.throws(()=>createApp({auth,ledger,origin,allowLocalHttp:true,railwayIsolatedEdge:true}));
    assert.throws(()=>createApp({auth,ledger,origin:'https://dime.example',railwayIsolatedEdge:true,trustedProxyCidrs:['127.0.0.1/32']}));
    const edge=await listen(createApp({auth,ledger,origin:'https://dime.example',railwayIsolatedEdge:true}));
    const headers={'X-Real-IP':'192.0.2.40','X-Forwarded-Proto':'https','X-Forwarded-Host':'dime.example'};
    try {
      assert.equal((await fetch(edge.base+'/api/v1/balance')).status,400);
      for(const changes of [{'X-Real-IP':'192.0.2.40, 198.51.100.1'},{'X-Forwarded-Proto':'http'},{'X-Forwarded-Host':'attacker.example'}])
        assert.equal((await fetch(edge.base+'/api/v1/balance',{headers:{...headers,...changes}})).status,400);
      assert.equal((await fetch(edge.base+'/api/v1/balance',{headers})).status,401);
      assert.equal((await fetch(edge.base+'/api/v1/balance',{headers:{...headers,Origin:'https://attacker.example'}})).status,403);
      for(let i=0;i<11;i++) {
        const response=await fetch(edge.base+'/api/v1/auth/login',{method:'POST',headers:{...headers,'Content-Type':'application/json',
          'X-Forwarded-For':`198.51.100.${i+1}`,Forwarded:`for=198.51.100.${i+1};proto=https`},
          body:JSON.stringify({username:'unknown',password:'disposable-password',clientType:'android'})});
        assert.equal(response.status,i<10?401:429);
      }
    }finally{await close(edge.server);}
  });

  test('isolated Railway web sessions retain secure cookies and exact Origin/CSRF requirements',async()=>{
    const edge=await listen(createApp({auth,ledger,origin:'https://dime.example',railwayIsolatedEdge:true}));
    const headers={'X-Real-IP':'192.0.2.41','X-Forwarded-Proto':'https','X-Forwarded-Host':'dime.example','Content-Type':'application/json'};
    try {
      const body=JSON.stringify({username:'MemberOne',password:LOCAL_ACCOUNTS.MemberOne.password,clientType:'web'});
      assert.equal((await fetch(edge.base+'/api/v1/auth/login',{method:'POST',headers,body})).status,403);
      const response=await fetch(edge.base+'/api/v1/auth/login',{method:'POST',headers:{...headers,Origin:'https://dime.example'},body});
      assert.equal(response.status,200);
      const setCookie=response.headers.get('set-cookie')!;
      assert.match(setCookie,/Secure/);assert.match(setCookie,/HttpOnly/);assert.match(setCookie,/SameSite=Strict/);
      const session=await response.json();const Cookie=setCookie.split(';')[0]!;
      assert.equal((await fetch(edge.base+'/api/v1/auth/logout',{method:'POST',headers:{...headers,Origin:'https://dime.example',Cookie},body:'{}'})).status,403);
      assert.equal((await fetch(edge.base+'/api/v1/auth/logout',{method:'POST',headers:{...headers,Origin:'https://dime.example',Cookie,'X-CSRF-Token':session.csrfToken},body:'{}'})).status,204);
    }finally{await close(edge.server);}
  });

  test('cost and device throttle buckets persist across service instances independently',async()=>{
    const second=new AuthService(pool,verifier,authOptions);
    for(const scope of ['member-work','device-challenge','device-verify']) {
      const outcomes=await Promise.allSettled(Array.from({length:7},(_,i)=>(i%2?second:auth).throttle(MEMBER_ONE,scope,5,60)));
      assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,5);
      assert.equal(outcomes.filter(o=>o.status==='rejected' && o.reason instanceof ApiError && o.reason.status===429).length,2);
    }
  });

  test('restore quarantine prevents backed-up sessions and devices from regaining access',async()=>{
    const client=await login('MemberOne','android');
    const key=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const device=(await call('/auth/devices',{method:'POST',client,body:{publicKey:key.publicKey.export({format:'der',type:'spki'}).toString('base64'),label:'restore fixture'}})).body.deviceId;
    await create(client);
    const before=await counts();
    await owner.query(await readFile('db/restore-quarantine.sql','utf8'));
    assert.deepEqual(await counts(),before);
    assert.equal((await call('/auth/me',{client})).response.status,401);
    assert.equal((await call('/auth/device/challenge',{method:'POST',body:{deviceId:device}})).response.status,401);
  });

  test('same-database Supabase password and pinned-factor hooks disable Dime access',async()=>{
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE SCHEMA auth');
      await client.query('CREATE TABLE auth.users(id uuid PRIMARY KEY,encrypted_password text)');
      await client.query('CREATE TABLE auth.mfa_factors(id uuid PRIMARY KEY,user_id uuid,status text,factor_type text)');
      const hooks=(await readFile('db/supabase-auth-boundaries.sql','utf8')).replace(/^BEGIN;$/m,'').replace(/^COMMIT;$/m,'');
      await client.query(hooks);
      const factor=randomUUID();
      await client.query('INSERT INTO auth.users VALUES($1,$2)',[MEMBER_ONE,'disposable-old-hash-marker']);
      await client.query('INSERT INTO auth.mfa_factors VALUES($1,$2,$3,$4)',[factor,MEMBER_ONE,'verified','totp']);
      const approval=(await readFile('db/approve-member-mfa.sql','utf8')).replace(/^BEGIN;$/m,'').replace(/^COMMIT;$/m,'').replaceAll(":'member_id'",'$1').replaceAll(":'factor_id'",'$2');
      await client.query('UPDATE dime.members SET enabled=false WHERE id=$1',[MEMBER_ONE]);
      await client.query(approval,[MEMBER_ONE,randomUUID()]);
      assert.equal((await client.query('SELECT enabled FROM dime.members WHERE id=$1',[MEMBER_ONE])).rows[0].enabled,false);
      await client.query(approval,[MEMBER_ONE,factor]);
      assert.equal((await client.query('SELECT enabled FROM dime.members WHERE id=$1',[MEMBER_ONE])).rows[0].enabled,true);
      await client.query('UPDATE auth.users SET encrypted_password=$1 WHERE id=$2',['disposable-new-hash-marker',MEMBER_ONE]);
      assert.equal((await client.query('SELECT enabled FROM dime.members WHERE id=$1',[MEMBER_ONE])).rows[0].enabled,false);
      await client.query('UPDATE dime.members SET enabled=true,mfa_factor_id=$1 WHERE id=$2',[factor,MEMBER_ONE]);
      await client.query('DELETE FROM auth.mfa_factors WHERE id=$1',[factor]);
      assert.equal((await client.query('SELECT enabled FROM dime.members WHERE id=$1',[MEMBER_ONE])).rows[0].enabled,false);
      const epoch=(await client.query('SELECT auth_epoch FROM dime.members WHERE id=$1',[MEMBER_ONE])).rows[0].auth_epoch;
      const completion=(await readFile('db/finish-password-reset.sql','utf8')).replaceAll(":'member_id'",'$1');
      assert.equal((await client.query(completion,[MEMBER_ONE])).rows[0].handle,'MemberOne');
      const recovered=(await client.query('SELECT enabled,auth_epoch,mfa_factor_id FROM dime.members WHERE id=$1',[MEMBER_ONE])).rows[0];
      assert.equal(recovered.enabled,true);
      assert.equal(recovered.mfa_factor_id,null);
      assert.ok(recovered.auth_epoch>epoch);
    } finally {await client.query('ROLLBACK');client.release();}
  });

  test('device enrollment creates fresh sessions after logout and rejects replay, expiry, removal and reset', async () => {
    const password = await login('MemberOne','android');
    const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const enrollment=await call('/auth/devices',{method:'POST',client:password,body:{
      publicKey:keys.publicKey.export({format:'der',type:'spki'}).toString('base64'),label:'Disposable Honor test'}});
    assert.equal(enrollment.response.status,201);
    const deviceId=enrollment.body.deviceId;
    const challenge=async()=>call('/auth/device/challenge',{method:'POST',body:{deviceId}});
    const proof=(c: {id:string;message:string})=>({deviceId,challengeId:c.id,signature:sign('sha256',Buffer.from(c.message),keys.privateKey).toString('base64')});
    await call('/auth/logout',{method:'POST',client:password,body:{}});
    assert.equal((await call('/auth/me',{client:password})).response.status,401);
    const c=await challenge();
    const body=proof(c.body);
    const fresh=await call('/auth/device/verify',{method:'POST',body});
    assert.equal(fresh.response.status,200);
    assert.notEqual(fresh.body.sessionId,password.sessionId);
    assert.equal((await call('/auth/device/verify',{method:'POST',body})).response.status,401);
    await call('/auth/logout',{method:'POST',headers:{Authorization:'DimeLogout '+password.logoutTicket},body:{}});
    assert.equal((await call('/auth/me',{client:fresh.body})).response.status,200);
    const cancelled=await challenge();
    assert.equal((await owner.query('SELECT count(*) FROM dime.sessions WHERE device_id=$1',[deviceId])).rows[0].count,'1');
    await owner.query("UPDATE dime.device_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[cancelled.body.id]);
    assert.equal((await call('/auth/device/verify',{method:'POST',body:proof(cancelled.body)})).response.status,401);
    await owner.query("UPDATE dime.sessions SET revoked_at=clock_timestamp() WHERE id=$1",[fresh.body.sessionId]);
    const next=await challenge();
    const renewed=await call('/auth/device/verify',{method:'POST',body:proof(next.body)});
    assert.equal(renewed.response.status,200);
    await owner.query("TRUNCATE dime.auth_rate_limits");
    const pending=await challenge();
    await call('/auth/devices/'+deviceId,{method:'DELETE',client:await login('MemberOne')});
    assert.equal((await call('/auth/device/verify',{method:'POST',body:proof(pending.body)})).response.status,401);
    assert.equal((await call('/auth/me',{client:renewed.body})).response.status,401);
    assert.equal((await challenge()).response.status,401);
  });

  test('device proof is bound to the key and challenge and concurrent replay issues exactly one session',async()=>{
    const client=await login('MemberOne','android');
    const key=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const other=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const deviceId=(await call('/auth/devices',{method:'POST',client,body:{publicKey:key.publicKey.export({format:'der',type:'spki'}).toString('base64'),label:'Race test'}})).body.deviceId;
    const challenge=async()=>(await call('/auth/device/challenge',{method:'POST',body:{deviceId}})).body;
    const invalid=await challenge();
    const invalidBody={deviceId,challengeId:invalid.id,signature:sign('sha256',Buffer.from(invalid.message),other.privateKey).toString('base64')};
    assert.equal((await call('/auth/device/verify',{method:'POST',body:invalidBody})).response.status,401);
    assert.equal((await owner.query('SELECT used_at IS NOT NULL AS consumed FROM dime.device_challenges WHERE id=$1',[invalid.id])).rows[0].consumed,true);
    const c=await challenge();
    const body={deviceId,challengeId:c.id,signature:sign('sha256',Buffer.from(c.message),key.privateKey).toString('base64')};
    const results=await Promise.all([call('/auth/device/verify',{method:'POST',body}),call('/auth/device/verify',{method:'POST',body})]);
    assert.deepEqual(results.map(x=>x.response.status).sort(),[200,401]);
    const fresh=results.find(x=>x.response.status===200)!.body;
    assert.equal((await call('/auth/devices',{method:'POST',client:fresh,body:{publicKey:key.publicKey.export({format:'der',type:'spki'}).toString('base64'),label:'Rejected'}})).response.status,403);
    await owner.query("UPDATE dime.sessions SET created_at=clock_timestamp()-interval '2 days', expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[fresh.sessionId]);
    assert.equal((await call('/auth/me',{client:fresh})).response.status,401);
    await owner.query('TRUNCATE dime.auth_rate_limits');
    const c2=await challenge();
    assert.equal((await call('/auth/device/verify',{method:'POST',body:{deviceId,challengeId:c2.id,signature:sign('sha256',Buffer.from(c2.message),key.privateKey).toString('base64')}})).response.status,200);
  });
  test('device enrollment requires Android password verification and reset invalidates enrollment',async()=>{
    const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const body={publicKey:keys.publicKey.export({format:'der',type:'spki'}).toString('base64'),label:'Disposable'};
    assert.equal((await call('/auth/devices',{method:'POST',client:await login('MemberOne'),body})).response.status,403);
    const client=await login('MemberOne','android');
    const device=(await call('/auth/devices',{method:'POST',client,body})).body.deviceId;
    await owner.query('UPDATE dime.members SET auth_epoch=auth_epoch+1 WHERE id=$1',[MEMBER_ONE]);
    assert.equal((await call('/auth/device/challenge',{method:'POST',body:{deviceId:device}})).response.status,401);
    const renewed=await login('MemberOne','android');
    const device2=(await call('/auth/devices',{method:'POST',client:renewed,body})).body.deviceId;
    await owner.query('UPDATE dime.members SET enabled=false WHERE id=$1',[MEMBER_ONE]);
    await owner.query('UPDATE dime.members SET enabled=true WHERE id=$1',[MEMBER_ONE]);
    assert.equal((await call('/auth/device/challenge',{method:'POST',body:{deviceId:device2}})).response.status,401);
  });
  test('logout-only ticket cannot read, can be retried and only retires its original Android session', async () => {
    const old = await login('MemberOne','android'), fresh = await login('MemberOne','android');
    const headers = { Authorization: `DimeLogout ${old.logoutTicket}` };
    assert.equal((await call('/balance',{ headers })).response.status,401);
    for (let i=0; i<2; i++) assert.equal((await call('/auth/logout',{ method:'POST',body:{},headers })).response.status,204);
    assert.equal((await call('/auth/me',{client:old})).response.status,401);
    assert.equal((await call('/auth/me',{client:fresh})).response.status,200);
  });

  test('owner reset invalidates old web and Android sessions and the old password', {skip: process.env.DIME_REVIEW_FIXTURES !== '1'}, async () => {
    const web = await login('MemberOne'), android = await login('MemberOne','android'), other = await login('MemberTwo');
    const reset = (await readFile('db/begin-password-reset.sql','utf8')).replaceAll(":'member_id'", '$1');
    await owner.query(reset,[MEMBER_ONE]);
    const password = randomUUID() + 'aA1!';
    try {
      await resetReviewPassword(password);
      await owner.query('UPDATE dime.members SET enabled=true WHERE id=$1',[MEMBER_ONE]);
      for (const client of [web,android]) assert.equal((await call('/auth/me',{client})).response.status,401);
      assert.equal((await call('/auth/me',{client:other})).response.status,200);
      assert.equal(await verifier.verify(LOCAL_ACCOUNTS.MemberOne.email,LOCAL_ACCOUNTS.MemberOne.password),null);
      assert.equal((await auth.login('MemberOne',password,'web')).session.member.id,MEMBER_ONE);
    } finally { await resetReviewPassword(LOCAL_ACCOUNTS.MemberOne.password); }
  });
  before(async () => {
    await migrate(owner);
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dime_app') THEN CREATE ROLE dime_app NOLOGIN; END IF;
    END $$`);
    await owner.query(await readFile(resolve('db/grant-app-role.sql'), 'utf8'));
    await provisionLocalAuth();
    assert.equal((await pool.query('SELECT current_user')).rows[0].current_user, 'dime_app');
    ({ server, base } = await listen(createApp({ auth, ledger, origin, allowLocalHttp: true })));
  });
  beforeEach(async () => {
    await owner.query('TRUNCATE dime.sessions, dime.auth_rate_limits, dime.write_requests, dime.ledger_revisions, dime.ledger_entries, dime.members RESTART IDENTITY CASCADE');
    await seedMembers(owner);
  });
  after(async () => {
    if (server) await close(server);
    await pool.end();
    await owner.end();
  });

  test('every ledger/session endpoint rejects unauthenticated requests and caller-supplied member IDs', async () => {
    for (const [method, path] of [
      ['GET', '/auth/me'], ['GET', '/auth/sessions'], ['GET', '/balance'], ['GET', '/members'], ['GET', '/months'],
      ['GET', '/statements'], ['GET', '/statements/2023-12'], ['GET', `/entries/${randomUUID()}/history`],
      ['POST', '/entries'], ['POST', '/entries/preview'], ['PUT', `/entries/${randomUUID()}`], ['POST', '/auth/logout'],
      ['DELETE', `/auth/sessions/${randomUUID()}`],
    ]) {
      const result = await call(path!, { method: method!, body: method === 'POST' || method === 'PUT' ? entryBody() : undefined,
        headers: { 'X-Member-Id': MEMBER_ONE } });
      assert.equal(result.response.status, 401, `${method} ${path}`);
      assert.equal(result.body.error.code, 'UNAUTHENTICATED');
    }
    assert.deepEqual(await counts(), ['0', '0', '0']);
  });

  test('MemberOne and MemberTwo sign in using real passwords and web cookies with HMAC-only session storage', async () => {
    for (const handle of ['MemberOne', 'MemberTwo'] as const) {
      const client = await login(handle);
      assert.equal(client.member.id, LOCAL_ACCOUNTS[handle].id);
      assert.equal(client.token, undefined, 'web token must only be in HttpOnly cookie');
      assert.match(client.cookie!, /^dime_session=[A-Za-z0-9_-]{43}$/);
      const me = await call('/auth/me', { client });
      assert.equal(me.response.status, 200);
      assert.equal(me.body.member.handle, handle);
      assert.equal(me.body.csrfToken, client.csrfToken);
      const stored = (await owner.query('SELECT token_hash,expires_at-created_at AS lifetime FROM dime.sessions WHERE id=$1', [client.sessionId])).rows[0];
      assert.match(stored.token_hash, /^[a-f0-9]{64}$/);
      assert.notEqual(stored.token_hash, client.cookie!.split('=')[1]);
      assert.equal(stored.lifetime.days, 7);
    }
  });

  test('web cookie security and response privacy headers are set; tokens/provider credentials never appear in JSON', async () => {
    const { response, body } = await call('/auth/login', { method: 'POST', body: { username: 'MemberOne', password: LOCAL_ACCOUNTS.MemberOne.password } });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Path=\/api\/v1/);
    assert.match(cookie, /Expires=/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy')!, /default-src 'none'/);
    assert.equal(response.headers.get('x-powered-by'), null);
    assert.equal(body.token, undefined);
    assert.equal(body.access_token, undefined);
    assert.equal(body.refresh_token, undefined);
    assert.ok(!JSON.stringify(body).includes(LOCAL_ACCOUNTS.MemberOne.password));
  });

  test('bad passwords, unknown usernames and disabled identities use generic login errors; signup is disabled', async () => {
    const wrong = await call('/auth/login', { method: 'POST', body: { username: 'MemberOne', password: 'incorrect' } });
    const unknown = await call('/auth/login', { method: 'POST', body: { username: 'stranger', password: 'incorrect' } });
    assert.equal(wrong.response.status, 401);
    assert.deepEqual(wrong.body, unknown.body);
    await owner.query('UPDATE dime.members SET enabled=false WHERE id=$1', [MEMBER_ONE]);
    const disabled = await call('/auth/login', { method: 'POST', body: { username: 'MemberOne', password: LOCAL_ACCOUNTS.MemberOne.password } });
    assert.equal(disabled.response.status, 401);
    assert.deepEqual(disabled.body, wrong.body);
    const signup = await fetch(`${LOCAL_AUTH_URL}/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'uninvited@dime.example', password: 'Uninvited-test-only-123!' }) });
    assert.equal(signup.status, 422);
    assert.equal((await signup.json() as { error_code: string }).error_code, 'signup_disabled');
    assert.equal((await owner.query('SELECT count(*) FROM dime.sessions')).rows[0].count, '0');
  });

  test('a valid provider password cannot sign in under a different provisioned member UUID', async () => {
    const mismatched = new AuthService(pool, verifier, { ...authOptions, accounts: { ...authOptions.accounts, MemberOne: LOCAL_ACCOUNTS.MemberTwo.email } });
    await assert.rejects(mismatched.login('MemberOne', LOCAL_ACCOUNTS.MemberTwo.password, 'web'),
      (error: unknown) => (error as { code: string }).code === 'INVALID_CREDENTIALS');
    assert.equal((await owner.query('SELECT count(*) FROM dime.sessions')).rows[0].count, '0');
  });

  test('both users see the same current position, empty-month carryover, default current month and recorded month list', async () => {
    const member_one = await login('MemberOne');
    const member_two = await login('MemberTwo');
    assert.equal((await call('/balance', { client: member_two })).body.verdict, 'Settled up.');
    assert.deepEqual((await call('/members', { client: member_two })).body.members.map((member: { handle: string }) => member.handle), ['MemberOne', 'MemberTwo']);
    assert.deepEqual((await call('/entries/preview', { method: 'POST', client: member_one, body: entryBody() })).body, { beforePaisa: '0', afterPaisa: '100000' });
    assert.deepEqual(await counts(), ['0', '0', '0']);
    assert.equal((await create(member_one)).response.status, 201);
    assert.equal((await create(member_two, { payerId: MEMBER_TWO, amountPaisa: '30000', effectiveDate: '2023-12-10' })).response.status, 201);
    for (const client of [member_one, member_two]) {
      const balance = await call('/balance', { client });
      assert.equal(balance.body.balancePaisa, '70000');
      assert.equal(balance.body.verdict, 'MemberTwo owes MemberOne PKR 700.00.');
      assert.equal(balance.body.effectiveDate, '2023-12-20');
      const statement = await call('/statements/2023-12', { client });
      assert.equal(statement.body.entries[0].reporter, 'MemberTwo');
      assert.equal(statement.body.closingPaisa, '70000');
      const january = await call('/statements/2024-01', { client });
      assert.equal(january.body.openingPaisa, '70000');
      assert.equal(january.body.closingPaisa, '70000');
      assert.deepEqual(january.body.entries, []);
      assert.deepEqual((await call('/months', { client })).body, {
        months: ['2023-12'], summaries: [{ month: '2023-12', entryCount: '2', openingPaisa: '0', closingPaisa: '70000' }],
      });
      const current = await call('/statements', { client });
      assert.equal(current.body.month, balance.body.asOfDate.slice(0, 7));
    }
    await create(member_two, { payerId: MEMBER_TWO, amountPaisa: '20000', effectiveDate: '2024-02-05' });
    assert.deepEqual((await call('/months', { client: member_one })).body.summaries, [
      { month: '2024-02', entryCount: '1', openingPaisa: '70000', closingPaisa: '50000' },
      { month: '2023-12', entryCount: '2', openingPaisa: '0', closingPaisa: '70000' },
    ]);
  });

  test('reporter is derived from the session, payer is independent, and either user can edit the other’s entries', async () => {
    const member_one = await login('MemberOne');
    const member_two = await login('MemberTwo');
    const original = (await create(member_one, { payerId: MEMBER_TWO })).body as Entry;
    assert.equal(original.reporter_id, MEMBER_ONE);
    assert.equal(original.payer_id, MEMBER_TWO);
    const corrected = await edit(member_two, original, { effectiveDate: '2024-02-01', amountPaisa: '20000' });
    assert.equal(corrected.response.status, 200);
    assert.equal(corrected.body.reporter_id, MEMBER_ONE);
    assert.equal(corrected.body.created_at, original.created_at);
    const history = await call(`/entries/${original.id}/history`, { client: member_one });
    const revisions = history.body.revisions as Revision[];
    assert.deepEqual(revisions.map((row) => row.editor_id), [MEMBER_ONE, MEMBER_TWO]);
    assert.deepEqual(revisions[1]!.before_values, original);
    assert.deepEqual(revisions[1]!.after_values, corrected.body);
    const other = (await create(member_two)).body as Entry;
    assert.equal((await edit(member_one, other, { description: 'MemberOne corrected MemberTwo entry' })).response.status, 200);
    assert.equal((await call(`/entries/${other.id}/history`, { client: member_two })).body.revisions[1].editor_id, MEMBER_ONE);
  });

  test('HTTP duplicate creates and edits reuse original responses and mismatched payloads conflict', async () => {
    const member_one = await login('MemberOne');
    const member_two = await login('MemberTwo');
    const key = randomUUID();
    const submitted = await Promise.all(Array.from({ length: 5 }, () => create(member_one, {}, key)));
    assert.ok(submitted.every((result) => result.response.status === 201));
    assert.ok(submitted.every((result) => result.body.id === submitted[0]!.body.id));
    assert.deepEqual(await counts(), ['1', '1', '1']);
    const mismatch = await create(member_one, { amountPaisa: '1' }, key);
    assert.equal(mismatch.response.status, 409);
    assert.equal(mismatch.body.error.code, 'IDEMPOTENCY_CONFLICT');
    const original = submitted[0]!.body as Entry;
    const editKey = randomUUID();
    const edits = await Promise.all(Array.from({ length: 4 }, () => edit(member_two, original, { amountPaisa: '70000' }, editKey)));
    assert.ok(edits.every((result) => result.response.status === 200 && result.body.version === 2));
    await edit(member_one, edits[0]!.body, { amountPaisa: '60000' });
    assert.deepEqual((await create(member_one, {}, key)).body, original);
    assert.deepEqual((await edit(member_two, original, { amountPaisa: '70000' }, editKey)).body, edits[0]!.body);
    assert.deepEqual(await counts(), ['1', '3', '3']);
  });

  test('stale HTTP edits return 409 and simultaneous edits produce one winner without extra history', async () => {
    const member_one = await login('MemberOne');
    const member_two = await login('MemberTwo');
    const original = (await create(member_one)).body as Entry;
    const preview = await call('/entries/preview', { method: 'POST', client: member_two,
      body: { ...entryBody({ amountPaisa: '50000' }), entryId: original.id, expectedVersion: 1 } });
    assert.deepEqual(preview.body, { beforePaisa: '100000', afterPaisa: '50000' });
    assert.deepEqual(await counts(), ['1', '1', '1']);
    const results = await Promise.all([edit(member_one, original, { amountPaisa: '50000' }), edit(member_two, original, { amountPaisa: '70000' })]);
    assert.deepEqual(results.map((result) => result.response.status).sort(), [200, 409]);
    assert.equal(results.find((result) => result.response.status === 409)!.body.error.code, 'STALE_EDIT');
    const stale = await edit(member_two, original);
    assert.equal(stale.response.status, 409);
    assert.equal(stale.body.error.code, 'STALE_EDIT');
    assert.match(stale.body.error.message, /reload/i);
    const stalePreview = await call('/entries/preview', { method: 'POST', client: member_two,
      body: { ...entryBody(), entryId: original.id, expectedVersion: 1 } });
    assert.equal(stalePreview.response.status, 409);
    assert.equal(stalePreview.body.error.code, 'STALE_EDIT');
    assert.deepEqual(await counts(), ['1', '2', '2']);
  });

  test('ledger validation is reused for money/dates and HTTP envelopes reject spoofed fields', async () => {
    const client = await login('MemberOne');
    const { rows: [dates] } = await owner.query("SELECT to_char((clock_timestamp() AT TIME ZONE 'Asia/Karachi')::date+1,'YYYY-MM-DD') AS tomorrow");
    for (const fields of [{ amountPaisa: '1.5' }, { amountPaisa: '0' }, { amountPaisa: 100 },
      { effectiveDate: dates.tomorrow }, { effectiveDate: '2023-02-29' }, { payerId: randomUUID() },
      { reporterId: MEMBER_TWO }, { actorId: MEMBER_TWO }, { description: '' }]) {
      const result = await create(client, fields);
      assert.equal(result.response.status, 400, JSON.stringify(fields));
      assert.equal(result.body.error.code, 'INVALID_INPUT');
      const preview = await call('/entries/preview', { method: 'POST', client, body: entryBody(fields) });
      assert.equal(preview.response.status, 400, `preview: ${JSON.stringify(fields)}`);
      assert.equal(preview.body.error.code, 'INVALID_INPUT');
    }
    const missingKey = await call('/entries', { method: 'POST', client, body: entryBody() });
    assert.equal(missingKey.response.status, 400);
    assert.equal((await call('/statements/2024-13', { client })).response.status, 400);
    assert.equal((await call(`/entries/${randomUUID()}/history`, { client })).response.status, 404);
    assert.deepEqual(await counts(), ['0', '0', '0']);
  });

  test('cookie mutations and login reject absent/foreign origins or missing/wrong CSRF tokens', async () => {
    const client = await login('MemberOne');
    const request = (headers: Record<string, string>) => fetch(`${base}/api/v1/entries`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: client.cookie!, 'Idempotency-Key': randomUUID(), ...headers }, body: JSON.stringify(entryBody()) });
    assert.equal((await request({ Origin: origin })).status, 403);
    assert.equal((await request({ Origin: origin, 'X-CSRF-Token': '0'.repeat(64) })).status, 403);
    assert.equal((await request({ 'X-CSRF-Token': client.csrfToken })).status, 403);
    assert.equal((await request({ Origin: 'https://evil.example', 'X-CSRF-Token': client.csrfToken })).status, 403);
    const missingOrigin = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'MemberOne', password: LOCAL_ACCOUNTS.MemberOne.password }) });
    assert.equal(missingOrigin.status, 403);
    assert.equal((await call('/balance', { client, headers: { Origin: 'https://evil.example' } })).response.status, 403);
    assert.deepEqual(await counts(), ['0', '0', '0']);
  });

  test('session listing and revocation are member-scoped, and logout invalidates the cookie immediately', async () => {
    const member_one = await login('MemberOne');
    const secondMemberOne = await login('MemberOne');
    const member_two = await login('MemberTwo');
    const listed = await call('/auth/sessions', { client: member_one });
    assert.deepEqual(new Set(listed.body.sessions.map((row: { id: string }) => row.id)), new Set([member_one.sessionId, secondMemberOne.sessionId]));
    assert.ok(!JSON.stringify(listed.body).includes('token_hash'));
    assert.equal((await call(`/auth/sessions/${member_two.sessionId}`, { method: 'DELETE', client: member_one })).response.status, 404);
    assert.equal((await call(`/auth/sessions/${secondMemberOne.sessionId}`, { method: 'DELETE', client: member_one })).response.status, 204);
    assert.equal((await call('/auth/me', { client: secondMemberOne })).response.status, 401);
    assert.equal((await call('/auth/me', { client: member_two })).response.status, 200);
    const logout = await call('/auth/logout', { method: 'POST', client: member_one, body: {} });
    assert.equal(logout.response.status, 204);
    assert.match(logout.response.headers.get('set-cookie')!, /Expires=Thu, 01 Jan 1970/);
    assert.equal((await call('/balance', { client: member_one })).response.status, 401);
  });

  test('expired, disabled-member, forged and malformed sessions are rejected', async () => {
    const member_one = await login('MemberOne');
    await owner.query("UPDATE dime.sessions SET created_at=clock_timestamp()-interval '8 days',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [member_one.sessionId]);
    assert.equal((await call('/balance', { client: member_one })).response.status, 401);
    const member_two = await login('MemberTwo');
    await owner.query('UPDATE dime.members SET enabled=false WHERE id=$1', [MEMBER_TWO]);
    assert.equal((await call('/balance', { client: member_two })).response.status, 401);
    assert.equal((await call('/balance', { headers: { Cookie: 'dime_session=invalid' } })).response.status, 401);
    assert.equal((await call('/balance', { headers: { Cookie: `dime_session=${'A'.repeat(43)}` } })).response.status, 401);
    assert.equal((await call('/balance', { headers: { Authorization: `Bearer ${MEMBER_ONE}` } })).response.status, 401);
  });

  test('Android opaque bearer sessions last 30 days and cannot be confused with web cookies', async () => {
    const android = await login('MemberTwo', 'android');
    assert.match(android.token!, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(android.cookie, undefined);
    assert.equal((await call('/balance', { client: android })).response.status, 200);
    assert.equal((await create(android, { payerId: MEMBER_TWO, amountPaisa: '20000' })).response.status, 201);
    const stored = (await owner.query('SELECT expires_at-created_at AS lifetime FROM dime.sessions WHERE id=$1', [android.sessionId])).rows[0];
    assert.equal(stored.lifetime.days, 30);
    assert.equal((await call('/balance', { headers: { Cookie: `dime_session=${android.token}` } })).response.status, 401);
    const web = await login('MemberOne');
    assert.equal((await call('/balance', { headers: { Authorization: `Bearer ${web.cookie!.split('=')[1]}` } })).response.status, 401);
    assert.equal((await call('/balance', { client: web, headers: { Authorization: `Bearer ${android.token}` } })).response.status, 401);
    assert.equal((await call('/auth/logout', { method: 'POST', client: android, body: {} })).response.status, 204);
    assert.equal((await call('/balance', { client: android })).response.status, 401);
  });

  test('persistent login throttles are atomic and shared across API instances, with a new window after expiry', async () => {
    const second = await listen(createApp({ auth: new AuthService(pool, verifier, authOptions), ledger, origin, allowLocalHttp: true }));
    const originalBase = base;
    try {
      const attempts = await Promise.all(Array.from({ length: 12 }, (_, index) => fetch(`${index % 2 ? second.base : base}/api/v1/auth/login`, {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${index}` },
        body: JSON.stringify({ username: 'stranger', password: 'wrong' }),
      })));
      assert.equal(attempts.filter((response) => response.status === 401).length, 10);
      assert.equal(attempts.filter((response) => response.status === 429).length, 2);
      assert.equal(attempts.find((response) => response.status === 429)!.headers.get('retry-after'), '900');
      const rows = (await owner.query('SELECT throttle_key,attempts FROM dime.auth_rate_limits')).rows;
      assert.equal(rows.length, 2);
      assert.equal(rows[0].attempts, 12);
      assert.match(rows[0].throttle_key, /^[a-f0-9]{64}$/);
      await owner.query("UPDATE dime.auth_rate_limits SET expires_at=clock_timestamp()-interval '1 second'");
      base = second.base;
      assert.equal((await login('MemberOne')).member.id, MEMBER_ONE);
    } finally { base = originalBase; await close(second.server); }
  });

  test('malformed/oversized JSON and wrong content type have safe predictable errors', async () => {
    for (const [body, status] of [['{', 400], [JSON.stringify({ description: 'x'.repeat(17000) }), 413]] as const) {
      const response = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body });
      assert.equal(response.status, status);
      assert.ok(!JSON.stringify(await response.json()).includes('stack'));
    }
    const response = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(response.status, 415);
  });

  test('neutral account handles retain case-insensitive password sign-in', async()=> {
    for(const username of ['memberone','mEmBeRoNe','MEMBERTWO']) {
      const member=username.toLowerCase()==='memberone'?'MemberOne':'MemberTwo';
      const response=await fetch(base+'/api/v1/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username,password:LOCAL_ACCOUNTS[member].password})});
      assert.equal(response.status,200);
      assert.equal((await response.json()).member.handle,member);
    }
  });

  test('auth outage returns a sanitized 503 and never creates an app session', async () => {
    const offline = new AuthService(pool, new SupabasePasswordVerifier('http://127.0.0.1:1', 'not-a-real-key'), authOptions);
    const app = await listen(createApp({ auth: offline, ledger, origin, allowLocalHttp: true }));
    try {
      const response = await fetch(`${app.base}/api/v1/auth/login`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'MemberOne', password: LOCAL_ACCOUNTS.MemberOne.password }) });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: { code: 'AUTH_UNAVAILABLE', message: 'Sign-in is temporarily unavailable' } });
      assert.equal((await owner.query('SELECT count(*) FROM dime.sessions')).rows[0].count, '0');
    } finally { await close(app.server); }
  });
});
