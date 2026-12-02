import { createHmac, randomBytes, randomUUID, timingSafeEqual, createPublicKey, verify } from 'node:crypto';
import type { Pool } from 'pg';

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

export interface PasswordVerifier {
  verify(email: string, password: string, mfa?: { factorId: string; code: string }): Promise<string | null>;
}

/** Uses the Supabase Auth password grant. Provider tokens never become Dime sessions. */
export class SupabasePasswordVerifier implements PasswordVerifier {
  constructor(private readonly authUrl: string, private readonly apiKey: string) {}

  async verify(email: string, password: string, mfa?: { factorId: string; code: string }): Promise<string | null> {
    const signal = AbortSignal.timeout(8000);
    try {
      const response = await fetch(`${this.authUrl.replace(/\/$/, '')}/token?grant_type=password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: this.apiKey },
        body: JSON.stringify({ email, password }),
        signal,
        redirect: 'error',
      });
      if (response.status === 429) throw new ApiError(429, 'RATE_LIMITED', 'Too many sign-in attempts; try again later');
      if (response.status === 400 || response.status === 401 || response.status === 422) return null;
      if (!response.ok) throw new Error('Auth provider unavailable');
      const result: unknown = await response.json();
      const id = (result as { user?: { id?: unknown } } | null)?.user?.id;
      if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid auth response');
      if (mfa) {
        const access = (result as { access_token?: unknown }).access_token;
        if (typeof access !== 'string') throw new Error('Invalid auth response');
        const request = async (path: string, body?: unknown, token = access) => {
          const response = await fetch(`${this.authUrl.replace(/\/$/, '')}${path}`, {
            method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
            headers: { apikey: this.apiKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          if (response.status === 429) throw new ApiError(429,'RATE_LIMITED','Too many sign-in attempts; try again later');
          if (!response.ok) throw new ApiError(401,'MFA_REQUIRED','Enter the code from your approved authenticator');
          return response.json() as Promise<{ id?: string; access_token?: string; factors?: {id:string;status:string;factor_type:string}[] }>;
        };
        // Provider validates its JWT; Dime never trusts a decoded, unverified claim.
        // Only the owner-pinned factor may promote a password login.
        const user = await request('/user');
        if (user.id !== id || !user.factors?.some(f => f.id === mfa.factorId && f.status === 'verified' && f.factor_type === 'totp'))
          throw new ApiError(401,'MFA_REQUIRED','Use your approved authenticator or contact the owner');
        const challenge = await request(`/factors/${mfa.factorId}/challenge`, {});
        const verified = await request(`/factors/${mfa.factorId}/verify`, { challenge_id: challenge.id, code: mfa.code });
        if (!verified.access_token || (await request('/user', undefined, verified.access_token)).id !== id)
          throw new Error('Invalid MFA response');
      }
      return id.toLowerCase();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Sign-in is temporarily unavailable');
    }
  }
}

export interface Member { id: string; handle: 'MemberOne' | 'MemberTwo'; display_name: string }
export interface AppSession {
  id: string;
  member: Member;
  clientType: 'web' | 'android';
  expiresAt: Date;
  csrfToken: string;
}

export interface AuthOptions {
  hmacSecret: string;
  accounts: { MemberOne: string; MemberTwo: string };
  webSessionDays?: number;
  androidSessionDays?: number;
  loginLimit?: number;
  requireMfa?: boolean;
}

// Approved member policy, 27 November 2026. Administrator MFA is separate.
// Optional legacy MFA machinery is retained for compatibility, not enabled here.
export const MEMBER_AUTH_POLICY = Object.freeze({ requireMfa: false });

export class AuthService {
  constructor(private readonly pool: Pool, private readonly verifier: PasswordVerifier, private readonly options: AuthOptions) {
    if (Buffer.byteLength(options.hmacSecret) < 32) throw new Error('SESSION_HMAC_SECRET must contain at least 32 bytes');
    for (const days of [options.webSessionDays ?? 7, options.androidSessionDays ?? 30]) {
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('Invalid session lifetime');
    }
  }

  private hash(kind: string, value: string): string {
    return createHmac('sha256', this.options.hmacSecret).update(`${kind}:${value}`).digest('hex');
  }

  async throttle(ip: string, scope = 'login-ip', limit = this.options.loginLimit ?? 10, seconds = 900): Promise<void> {
    // One atomic counter per IP across workers/restarts; do not trust X-Forwarded-For.
    const key = this.hash(scope, ip);
    const { rows: [row] } = await this.pool.query<{ attempts: number }>(`INSERT INTO dime.auth_rate_limits(throttle_key, attempts, expires_at)
      VALUES ($1,1,clock_timestamp()+make_interval(secs=>$2))
      ON CONFLICT (throttle_key) DO UPDATE SET
        attempts=CASE WHEN auth_rate_limits.expires_at <= clock_timestamp() THEN 1 ELSE least(auth_rate_limits.attempts+1,1000000) END,
        expires_at=CASE WHEN auth_rate_limits.expires_at <= clock_timestamp() THEN clock_timestamp()+make_interval(secs=>$2) ELSE auth_rate_limits.expires_at END
      RETURNING attempts`, [key, seconds]);
    if (row!.attempts > limit) {
      throw new ApiError(429, 'RATE_LIMITED', 'Too many sign-in attempts; try again later');
    }
  }

  async login(username: string, password: string, clientType: 'web' | 'android', code?: string): Promise<{ token: string; session: AppSession }> {
    const handle = username.toLowerCase() === 'memberone' ? 'MemberOne' : username.toLowerCase() === 'membertwo' ? 'MemberTwo' : null;
    const denied = () => new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
    if (!handle) throw denied();
    await this.throttle(handle,'login-account',30);
    const { rows: [start] } = await this.pool.query('SELECT auth_epoch,mfa_factor_id FROM dime.members WHERE handle=$1 AND enabled', [handle]);
    if (!start) throw denied();
    const mfa = this.options.requireMfa === true;
    if (mfa && (!start.mfa_factor_id || !code || !/^\d{6}$/.test(code)))
      throw new ApiError(401,'MFA_REQUIRED','Enter your approved authenticator code; contact the owner if enrollment is needed');
    const id = await this.verifier.verify(this.options.accounts[handle], password,
      mfa ? { factorId: start.mfa_factor_id, code: code! } : undefined);
    if (!id) throw denied();
    const { rows: [member] } = await this.pool.query<Member>(
      'SELECT id, handle, display_name FROM dime.members WHERE id=$1 AND handle=$2 AND enabled', [id, handle]);
    if (!member) throw denied();
    const token = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    const days = clientType === 'web' ? (this.options.webSessionDays ?? 7) : (this.options.androidSessionDays ?? 30);
    const { rows: [row] } = await this.pool.query<{ expires_at: Date }>(`INSERT INTO dime.sessions(id,member_id,client_type,token_hash,created_at,expires_at,auth_epoch,mfa_verified)
      SELECT $1,id,$3,$4,statement_timestamp(),statement_timestamp()+make_interval(days => $5),auth_epoch,$7 FROM dime.members
      WHERE id=$2 AND enabled AND auth_epoch=$6 RETURNING expires_at`,
    [sessionId, member.id, clientType, this.hash('session', token), days, start.auth_epoch, mfa]);
    if (!row) throw denied();
    return { token, session: { id: sessionId, member, clientType, expiresAt: row!.expires_at, csrfToken: this.hash('csrf', token) } };
  }

  async authenticate(token: string): Promise<AppSession> {
    const denied = () => new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw denied();
    const { rows: [row] } = await this.pool.query<{
      id: string; client_type: 'web' | 'android'; expires_at: Date; member: Member;
    }>(`SELECT s.id,s.client_type,s.expires_at,
      jsonb_build_object('id',m.id,'handle',m.handle,'display_name',m.display_name) AS member
      FROM dime.sessions s JOIN dime.members m ON m.id=s.member_id
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND m.enabled AND s.auth_epoch=m.auth_epoch
      AND (NOT $2::boolean OR s.mfa_verified)
      AND (s.device_id IS NULL OR EXISTS (SELECT 1 FROM dime.devices d WHERE d.id=s.device_id AND d.revoked_at IS NULL AND d.auth_epoch=m.auth_epoch AND (NOT $2::boolean OR d.mfa_verified)))`,
    [this.hash('session', token), this.options.requireMfa === true]);
    if (!row) throw denied();
    return { id: row.id, member: row.member, clientType: row.client_type, expiresAt: row.expires_at, csrfToken: this.hash('csrf', token) };
  }

  verifyCsrf(session: AppSession, token: string | undefined): void {
    if (!token || !/^[0-9a-f]{64}$/.test(token) || !timingSafeEqual(Buffer.from(token), Buffer.from(session.csrfToken))) {
      throw new ApiError(403, 'CSRF_REJECTED', 'Reload your session before saving');
    }
  }

  async sessions(memberId: string): Promise<unknown[]> {
    const { rows } = await this.pool.query(`SELECT id,client_type,created_at,expires_at FROM dime.sessions
      WHERE member_id=$1 AND revoked_at IS NULL AND expires_at > clock_timestamp()
      AND auth_epoch=(SELECT auth_epoch FROM dime.members WHERE id=$1) ORDER BY created_at DESC,id`, [memberId]);
    return rows;
  }


  async enrollDevice(current: AppSession, publicKey: string, label: string): Promise<string> {
    let key;
    try { key = createPublicKey({key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki'}); }
    catch { throw new ApiError(400, 'INVALID_KEY', 'Invalid device key'); }
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
      throw new ApiError(400, 'INVALID_KEY', 'Use a P-256 device key');
    const id = randomUUID();
    const result = await this.pool.query(`INSERT INTO dime.devices(id,member_id,public_key,label,auth_epoch,mfa_verified)
      SELECT $1,m.id,$2,$3,m.auth_epoch,s.mfa_verified FROM dime.members m JOIN dime.sessions s ON s.member_id=m.id
      WHERE s.id=$4 AND s.client_type='android' AND s.authentication_method='password'
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.auth_epoch=m.auth_epoch AND m.enabled
      AND (NOT $5::boolean OR s.mfa_verified)
      AND s.created_at>clock_timestamp()-interval '10 minutes' RETURNING id`,
      [id, publicKey, label, current.id, this.options.requireMfa === true]);
    if (!result.rowCount) throw new ApiError(403,'PASSWORD_REQUIRED','Sign in with your password before enrolling this device');
    return id;
  }

  async devices(memberId: string): Promise<unknown[]> {
    return (await this.pool.query(`SELECT id,label,created_at FROM dime.devices
      WHERE member_id=$1 AND revoked_at IS NULL AND auth_epoch=(SELECT auth_epoch FROM dime.members WHERE id=$1)`,[memberId])).rows;
  }

  async removeDevice(memberId: string, deviceId: string): Promise<void> {
    await this.pool.query(`WITH removed AS (
      UPDATE dime.devices SET revoked_at=clock_timestamp() WHERE id=$1 AND member_id=$2 RETURNING id
    ) UPDATE dime.sessions SET revoked_at=clock_timestamp() WHERE device_id IN (SELECT id FROM removed) AND revoked_at IS NULL`,[deviceId,memberId]);
  }

  async deviceChallenge(deviceId: string): Promise<{id: string; message: string}> {
    const id = randomUUID();
    const nonce = randomBytes(32).toString('base64url');
    const result = await this.pool.query(`INSERT INTO dime.device_challenges(id,device_id,nonce,expires_at)
      SELECT $1,d.id,$2,clock_timestamp()+interval '90 seconds' FROM dime.devices d JOIN dime.members m ON m.id=d.member_id
      WHERE d.id=$3 AND d.revoked_at IS NULL AND d.auth_epoch=m.auth_epoch AND m.enabled
      AND (NOT $4::boolean OR d.mfa_verified) RETURNING device_id`,[id,nonce,deviceId,this.options.requireMfa === true]);
    if (!result.rowCount) throw new ApiError(401,'DEVICE_REMOVED','Use your password to enroll this device again');
    return {id,message:`Dime device sign-in v1
${deviceId}
${id}
${nonce}`};
  }

  async deviceLogin(deviceId: string, challengeId: string, signature: string): Promise<{token: string; session: AppSession}> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT dime.lock_device_member($1)',[deviceId]);
      // Serialize with member reset and device removal through the full issuance transaction.
      const {rows:[row]} = await client.query(`SELECT d.public_key,d.member_id,d.mfa_verified,m.handle,m.display_name,m.auth_epoch,c.nonce
        FROM dime.device_challenges c JOIN dime.devices d ON d.id=c.device_id JOIN dime.members m ON m.id=d.member_id
        WHERE c.id=$1 AND d.id=$2 AND c.used_at IS NULL AND c.expires_at>clock_timestamp()
        AND d.revoked_at IS NULL AND d.auth_epoch=m.auth_epoch AND m.enabled
        AND (NOT $3::boolean OR d.mfa_verified) FOR UPDATE OF d,c`,[challengeId,deviceId,this.options.requireMfa === true]);
      if (!row) throw new ApiError(401,'DEVICE_REJECTED','Fingerprint sign-in expired or device access was removed');
      await client.query('UPDATE dime.device_challenges SET used_at=clock_timestamp() WHERE id=$1',[challengeId]);
      const message = `Dime device sign-in v1
${deviceId}
${challengeId}
${row.nonce}`;
      const valid = verify('sha256', Buffer.from(message), createPublicKey({key:Buffer.from(row.public_key,'base64'),format:'der',type:'spki'}),Buffer.from(signature,'base64'));
      if (!valid) { await client.query('COMMIT'); throw new ApiError(401,'DEVICE_REJECTED','Fingerprint verification failed'); }
      const token = randomBytes(32).toString('base64url');
      const id = randomUUID();
      const {rows:[issued]} = await client.query(`INSERT INTO dime.sessions(id,member_id,client_type,token_hash,expires_at,auth_epoch,authentication_method,device_id,mfa_verified)
        VALUES($1,$2,'android',$3,clock_timestamp()+make_interval(days=>$4),$5,'device',$6,$7) RETURNING expires_at`,
        [id,row.member_id,this.hash('session',token),this.options.androidSessionDays ?? 30,row.auth_epoch,deviceId,row.mfa_verified]);
      await client.query('COMMIT');
      return {token,session:{id,member:{id:row.member_id,handle:row.handle,display_name:row.display_name},clientType:'android',expiresAt:issued.expires_at,csrfToken:this.hash('csrf',token)}};
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  logoutTicket(id: string): string { return id + '.' + this.hash('android-logout', id); }

  async redeemLogout(ticket: string): Promise<void> {
    const id = ticket.slice(0, 36);
    if (!/^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(ticket) || !timingSafeEqual(Buffer.from(ticket), Buffer.from(this.logoutTicket(id)))) {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid logout credential');
    }
    await this.pool.query("UPDATE dime.sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND client_type='android' AND revoked_at IS NULL", [id]);
  }

  async revoke(memberId: string, sessionId: string): Promise<void> {
    const result = await this.pool.query(`UPDATE dime.sessions SET revoked_at=clock_timestamp()
      WHERE member_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING id`, [memberId, sessionId]);
    if (result.rowCount === 0) throw new ApiError(404, 'NOT_FOUND', 'Session not found');
  }
}
