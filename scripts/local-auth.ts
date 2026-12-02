import { createHmac } from 'node:crypto';
import { MEMBER_ONE, MEMBER_TWO } from '../src/sample.js';
import {localConfig} from './local-config.js';

// Public, disposable fixtures. These credentials must never be used outside local development.
const review = process.env.DIME_REVIEW_FIXTURES === '1';
export const androidTestPort = 3420;
export const LOCAL_AUTH_URL = localConfig.SUPABASE_AUTH_URL!;
export const fixtureOwner = localConfig.DATABASE_URL!.replace(/\/dime$/, '');
const LOCAL_AUTH_JWT_SECRET = localConfig.LOCAL_AUTH_JWT_SECRET!;
export const LOCAL_ACCOUNTS = {
  MemberOne: { id: MEMBER_ONE, email: 'member-one@dime.example', password: localConfig.DEMO_MEMBER_ONE_PASSWORD! },
  MemberTwo: { id: MEMBER_TWO, email: 'member-two@dime.example', password: localConfig.DEMO_MEMBER_TWO_PASSWORD! },
};

function adminHeaders() {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ role: 'service_role', aud: 'authenticated', iat: now, exp: now + 300 })).toString('base64url');
  const signature = createHmac('sha256', LOCAL_AUTH_JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return { Authorization: `Bearer ${header}.${payload}.${signature}`, 'Content-Type': 'application/json' };
}

export async function resetReviewPassword(password: string) {
  if (!review) throw new Error('Password reset tests require the isolated review Auth instance');
  const response = await fetch(`${LOCAL_AUTH_URL}/admin/users/${LOCAL_ACCOUNTS.MemberOne.id}`, {
    method: 'PUT', headers: adminHeaders(), body: JSON.stringify({ password }), redirect: 'error',
  });
  if (!response.ok) throw new Error(`Review password reset failed (${response.status})`);
}

/** Disposable integration fixture only. Never prints its TOTP seed or provider JWT. */
export async function enrollReviewTotp(handle: 'MemberOne' | 'MemberTwo') {
  if (!review) throw new Error('TOTP fixtures require the isolated review Auth instance');
  const account = LOCAL_ACCOUNTS[handle];
  const grant = await fetch(`${LOCAL_AUTH_URL}/token?grant_type=password`, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({email:account.email,password:account.password}) });
  if (!grant.ok) throw new Error('Disposable password grant failed');
  const login = await grant.json() as {access_token:string};
  const headers = {'Content-Type':'application/json',Authorization:`Bearer ${login.access_token}`};
  const enrollment = await fetch(`${LOCAL_AUTH_URL}/factors`,{method:'POST',headers,body:JSON.stringify({factor_type:'totp',friendly_name:`review-${Date.now()}`})});
  if (!enrollment.ok) throw new Error(`Disposable TOTP enrollment failed (${enrollment.status})`);
  const factor = await enrollment.json() as {id:string;totp:{secret:string}};
  const code = () => {
    let bits='';
    for (const ch of factor.totp.secret.replace(/=/g,'')) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch.toUpperCase()).toString(2).padStart(5,'0');
    const key=Buffer.from(bits.match(/.{8}/g)!.map(byte=>parseInt(byte,2)));
    const counter=Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
    const h=createHmac('sha1',key).update(counter).digest(), offset=h[19]! & 15;
    return ((h.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0');
  };
  const challenge=await fetch(`${LOCAL_AUTH_URL}/factors/${factor.id}/challenge`,{method:'POST',headers,body:'{}'});
  if (!challenge.ok) throw new Error('Disposable TOTP challenge failed');
  const challengeBody=await challenge.json() as {id:string};
  const verified=await fetch(`${LOCAL_AUTH_URL}/factors/${factor.id}/verify`,{method:'POST',headers,body:JSON.stringify({challenge_id:challengeBody.id,code:code()})});
  if (!verified.ok) throw new Error(`Disposable TOTP verification failed (${verified.status})`);
  return {factorId:factor.id,code,passwordOnlyMutationStatuses:async()=>{
    const grant=await fetch(`${LOCAL_AUTH_URL}/token?grant_type=password`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:account.email,password:account.password})});
    if(!grant.ok) throw new Error('Disposable password grant failed');
    const token=(await grant.json() as {access_token:string}).access_token;
    const headers={'Content-Type':'application/json',Authorization:`Bearer ${token}`};
    const enroll=await fetch(`${LOCAL_AUTH_URL}/factors`,{method:'POST',headers,body:JSON.stringify({factor_type:'totp',friendly_name:'unauthorized-test'})});
    const remove=await fetch(`${LOCAL_AUTH_URL}/factors/${factor.id}`,{method:'DELETE',headers});
    return {enroll:enroll.status,remove:remove.status};
  },cleanup:async()=>{
    const response=await fetch(`${LOCAL_AUTH_URL}/admin/users/${account.id}/factors/${factor.id}`,{method:'DELETE',headers:adminHeaders()});
    if (!response.ok) throw new Error('Disposable TOTP cleanup failed');
  }};
}

export async function provisionLocalAuth(): Promise<void> {
  const headers = adminHeaders();
  for (const account of Object.values(LOCAL_ACCOUNTS)) {
    const existing = await fetch(`${LOCAL_AUTH_URL}/admin/users/${account.id}`, { headers, signal: AbortSignal.timeout(5000) });
    if (existing.status === 404) {
      const created = await fetch(`${LOCAL_AUTH_URL}/admin/users`, { method: 'POST', headers,
        body: JSON.stringify({ ...account, email_confirm: true }), signal: AbortSignal.timeout(10000) });
      if (!created.ok) throw new Error(`Local Auth fixture creation failed (${created.status}); inspect the local Auth container`);
    } else if (!existing.ok) {
      throw new Error(`Local Auth fixture lookup failed (${existing.status})`);
    } else {
      const user = await existing.json() as { email?: string };
      if (user.email !== account.email) throw new Error('Local fixture UUID is already assigned to another identity');
    }
  }
}
