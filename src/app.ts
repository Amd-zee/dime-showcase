import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import { z } from 'zod';
import { ApiError, AuthService, type AppSession } from './auth.js';
import { Ledger, LedgerError } from './ledger.js';
import { formatPkr } from './money.js';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { verifiedWebClient } from './web-proxy.js';

export interface AppOptions {
  auth: AuthService;
  ledger: Ledger;
  origin: string;
  allowLocalHttp?: boolean;
  webDirectory?: string;
  trustedProxyCidrs?: string[];
  // Only for a dedicated Railway environment with no other services/TCP ingress.
  railwayIsolatedEdge?: boolean;
  apiPublicOrigin?: string;
  webProxySecret?: string;
  healthcheck?: () => Promise<void>;
  audit?: (event: { event: 'login' | 'device_removed' | 'request_denied' | 'server_error'; requestId: string; status: number; memberId?: string }) => void;
}
const loginBody = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(1024),
  code: z.string().regex(/^\d{6}$/).optional(),
  clientType: z.enum(['web', 'android']).default('web') }).strict();
// Money, dates, description and UUID semantics stay in the existing ledger validator.
const entryBody = z.object({ effectiveDate: z.string(), payerId: z.string(), amountPaisa: z.string(), description: z.string() }).strict();
const editBody = entryBody.extend({ expectedVersion: z.number().int() });
const uuid = z.uuid();
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const COOKIE_NAME = 'dime_session';

function session(res: Response): AppSession { return res.locals.session as AppSession; }
function param(req: Request, name: string): string { return z.string().parse(req.params[name]); }
function verdict(paisa: string): string {
  const amount = BigInt(paisa);
  if (amount === 0n) return 'Settled up.';
  return `${amount > 0n ? 'MemberTwo owes MemberOne' : 'MemberOne owes MemberTwo'} PKR ${formatPkr((amount < 0n ? -amount : amount).toString())}.`;
}

export function createApp(options: AppOptions) {
  const origin = new URL(options.origin);
  const ingress = new URL(options.apiPublicOrigin ?? options.origin);
  if (options.apiPublicOrigin && (ingress.origin !== options.apiPublicOrigin || ingress.protocol !== 'https:')) throw new Error('API public origin must be an exact HTTPS origin');
  if (options.webProxySecret !== undefined && Buffer.byteLength(options.webProxySecret) < 32) throw new Error('Web proxy key must contain at least 32 bytes');
  if (origin.origin !== options.origin) throw new Error('APP_ORIGIN must be an exact origin without a trailing slash');
  const localHttp = options.allowLocalHttp === true && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) && origin.protocol === 'http:';
  if (origin.protocol !== 'https:' && !localHttp) throw new Error('HTTPS is required except explicitly enabled loopback HTTP');
  const cookieOptions = { httpOnly: true, secure: !localHttp, sameSite: 'strict' as const, path: '/api/v1' };
  const app = express();
  if (options.railwayIsolatedEdge && (localHttp || options.trustedProxyCidrs?.length))
    throw new Error('Railway isolated-edge mode cannot be combined with local HTTP or proxy CIDRs');
  const clientAddresses = new WeakMap<Request, string>();
  const clientAddress = (req: Request) => clientAddresses.get(req) ?? req.ip ?? 'unknown';
  for (const cidr of options.trustedProxyCidrs ?? []) {
    const [address, prefix] = cidr.split('/');
    const version = isIP(address ?? '');
    if (!version || !/^\d+$/.test(prefix ?? '') || Number(prefix) < 1 || Number(prefix) > (version === 4 ? 32 : 128))
      throw new Error('Trusted proxies must be explicit non-global IP CIDRs');
  }
  app.disable('x-powered-by');
  app.set('trust proxy', options.trustedProxyCidrs?.length ? options.trustedProxyCidrs : false);
  // Railway probes the internal HTTP port. This exception exposes readiness only,
  // never credentials, proxy diagnostics or a ledger route.
  app.get('/healthz', async (_req,res) => {
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'"});
    try { await options.healthcheck?.(); res.status(200).json({status:'ok'}); }
    catch { res.status(503).json({status:'unavailable'}); }
  });
  app.use((req, res, next) => {
    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);
    res.on('finish', () => {
      const event = res.statusCode >= 500 ? 'server_error' : req.path === '/api/v1/auth/login' ? 'login'
        : req.method === 'DELETE' && /^\/api\/v1\/auth\/devices\/[a-f0-9-]{36}$/i.test(req.path) && res.statusCode === 204 ? 'device_removed'
        : res.statusCode >= 400 ? 'request_denied' : null;
      if (event) options.audit?.({ event, requestId, status: res.statusCode, ...(res.locals.session ? { memberId: session(res).member.id } : {}) });
    });
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': req.path.startsWith('/api/') ? "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" :
        "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' });
    if (!localHttp) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      if (options.railwayIsolatedEdge) {
        // Railway does not publish stable edge peer CIDRs. The deployment boundary
        // must be one trusted service, no TCP proxy, and public HTTPS edge only.
        // X-Forwarded-For/Forwarded are never used to select the client identity.
        const address = req.headers['x-real-ip'];
        const unique = ['x-real-ip','x-forwarded-proto','x-forwarded-host'].every(name =>
          req.rawHeaders.filter((value,index) => index % 2 === 0 && value.toLowerCase() === name).length === 1);
        if (!unique || typeof address !== 'string' || !isIP(address) ||
            req.headers['x-forwarded-proto'] !== 'https' || req.headers['x-forwarded-host'] !== ingress.host)
          throw new ApiError(400, 'HTTPS_REQUIRED', 'Verified HTTPS ingress is required');
        clientAddresses.set(req, address);
      } else if (!req.secure) throw new ApiError(400, 'HTTPS_REQUIRED', 'HTTPS is required');
    }
    // No CORS wildcard. Reject browser cross-origin reads and all cross-origin writes.
    if (req.headers.origin !== undefined && req.headers.origin !== options.origin) {
      throw new ApiError(403, 'ORIGIN_REJECTED', 'Origin is not allowed');
    }
    const signedProxy = Object.keys(req.headers).some(name => name.startsWith('x-dime-'));
    if (options.webProxySecret && (signedProxy || req.headers.origin !== undefined || req.headers.cookie !== undefined)) {
      clientAddresses.set(req, verifiedWebClient(req, options.webProxySecret));
    } else if (signedProxy) throw new ApiError(403, 'PROXY_REQUIRED', 'Verified web proxy required');
    next();
  });
  app.use(express.json({ limit: '16kb', strict: true }));
  app.use((req, _res, next) => {
    if (!SAFE_METHODS.has(req.method) && !req.is('application/json') && req.method !== 'DELETE') {
      throw new ApiError(415, 'JSON_REQUIRED', 'Send application/json');
    }
    next();
  });
  const api = express.Router();
  api.use(async (req, _res, next) => { await options.auth.throttle(clientAddress(req),'api-ip',600,60); next(); });
  api.get('/status', async (_req,res) => {
    try { await options.healthcheck?.(); res.json({status:'ok'}); }
    catch { res.status(503).json({status:'unavailable'}); }
  });
  api.post('/auth/login', async (req, res) => {
    await options.auth.throttle(clientAddress(req));
    const body = loginBody.parse(req.body);
    // Web login has no session CSRF token yet, so an exact Origin is mandatory.
    if (body.clientType === 'web' && req.headers.origin !== options.origin) throw new ApiError(403, 'ORIGIN_REJECTED', 'Origin is required');
    const result = await options.auth.login(body.username, body.password, body.clientType, body.code);
    const response = { member: result.session.member, sessionId: result.session.id,
      expiresAt: result.session.expiresAt, csrfToken: result.session.csrfToken };
    if (body.clientType === 'web') {
      res.cookie(COOKIE_NAME, result.token, { ...cookieOptions, expires: result.session.expiresAt });
      res.json(response);
    } else {
      res.json({ ...response, token: result.token, logoutTicket: options.auth.logoutTicket(result.session.id) });
    }
  });


  api.post('/auth/device/challenge', async (req,res) => {
    await options.auth.throttle(clientAddress(req));
    const body=z.object({deviceId:uuid}).strict().parse(req.body);
    await options.auth.throttle(body.deviceId,'device-challenge',20);
    res.json(await options.auth.deviceChallenge(body.deviceId));
  });
  api.post('/auth/device/verify', async (req,res) => {
    await options.auth.throttle(clientAddress(req));
    const body=z.object({deviceId:uuid,challengeId:uuid,signature:z.string().min(1).max(256)}).strict().parse(req.body);
    await options.auth.throttle(body.deviceId,'device-verify',20);
    const result=await options.auth.deviceLogin(body.deviceId,body.challengeId,body.signature);
    res.json({member:result.session.member,sessionId:result.session.id,expiresAt:result.session.expiresAt,
      csrfToken:result.session.csrfToken,token:result.token,logoutTicket:options.auth.logoutTicket(result.session.id)});
  });
  api.post('/auth/logout', async (req, res, next) => {
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith('DimeLogout ')) return next();
    if (req.headers.cookie) throw new ApiError(401, 'UNAUTHENTICATED', 'Use one session credential');
    await options.auth.redeemLogout(authorization.slice(11));
    res.status(204).end();
  });
  api.use(async (req, res, next) => {
    const cookies = (req.headers.cookie ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${COOKIE_NAME}=`));
    const authorization = req.headers.authorization;
    if (cookies.length > 1 || (cookies.length > 0 && authorization !== undefined)) {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Use one session credential');
    }
    const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (authorization !== undefined && !bearer) throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid session credential');
    const cookie = cookies[0]?.slice(COOKIE_NAME.length + 1);
    const token = bearer ?? cookie;
    if (!token) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    const current = await options.auth.authenticate(token);
    if ((bearer && current.clientType !== 'android') || (cookie && current.clientType !== 'web')) {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid session transport');
    }
    if (cookie && !SAFE_METHODS.has(req.method)) {
      if (req.headers.origin !== options.origin) throw new ApiError(403, 'ORIGIN_REJECTED', 'Origin is required');
      options.auth.verifyCsrf(current, req.get('X-CSRF-Token'));
    }
    res.locals.session = current;
    await options.auth.throttle(current.member.id,'member-work',300,60);
    next();
  });


  api.post('/auth/devices', async (req,res) => {
    const body=z.object({publicKey:z.string().min(1).max(512),label:z.string().min(1).max(80)}).strict().parse(req.body);
    res.status(201).json({deviceId:await options.auth.enrollDevice(session(res),body.publicKey,body.label)});
  });
  api.get('/auth/devices',async (_req,res)=>res.json({devices:await options.auth.devices(session(res).member.id)}));
  api.delete('/auth/devices/:id',async (req,res)=>{
    await options.auth.removeDevice(session(res).member.id,uuid.parse(param(req,'id')));
    res.status(204).end();
  });
  api.get('/auth/me', (_req, res) => {
    const current = session(res);
    res.json({ member: current.member, sessionId: current.id, clientType: current.clientType,
      expiresAt: current.expiresAt, csrfToken: current.csrfToken });
  });
  api.get('/auth/sessions', async (_req, res) => res.json({ sessions: await options.auth.sessions(session(res).member.id) }));
  api.delete('/auth/sessions/:id', async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const current = session(res);
    await options.auth.revoke(current.member.id, id);
    if (current.id === id && current.clientType === 'web') res.clearCookie(COOKIE_NAME, cookieOptions);
    res.status(204).end();
  });
  api.post('/auth/logout', async (_req, res) => {
    const current = session(res);
    await options.auth.revoke(current.member.id, current.id);
    if (current.clientType === 'web') res.clearCookie(COOKIE_NAME, cookieOptions);
    res.status(204).end();
  });
  api.get('/balance', async (_req, res) => {
    const balance = await options.ledger.currentBalance(session(res).member.id);
    res.json({ ...balance, currency: 'PKR', verdict: verdict(balance.balancePaisa) });
  });
  // One native/browser round trip; retain the ledger's membership checks,
  // bounded statements and calculations. Existing routes remain for installed APKs.
  api.get('/overview', async (_req, res) => {
    const actor = session(res).member.id;
    const balance = await options.ledger.currentBalance(actor);
    const [members, summaries, current] = await Promise.all([
      options.ledger.members(actor), options.ledger.monthSummaries(actor),
      options.ledger.statement(actor, balance.asOfDate.slice(0, 7)),
    ]);
    const activity = await Promise.all(summaries.slice(0, 2).map(row =>
      row.month === current.month ? current : options.ledger.statement(actor, row.month)));
    const recent = activity.flatMap(statement => statement.entries).sort((a, b) =>
      b.effective_date.localeCompare(a.effective_date) || (BigInt(a.sequence) < BigInt(b.sequence) ? 1 : -1)).slice(0, 5);
    res.json({ balance: { ...balance, currency: 'PKR', verdict: verdict(balance.balancePaisa) }, members, summaries, current, recent });
  });
  api.get('/members', async (_req, res) => res.json({ members: await options.ledger.members(session(res).member.id) }));
  api.get('/months', async (_req, res) => {
    const summaries = await options.ledger.monthSummaries(session(res).member.id);
    res.json({ months: summaries.map((row) => row.month), summaries });
  });
  api.get('/statements', async (_req, res) => {
    const memberId = session(res).member.id;
    const { asOfDate } = await options.ledger.currentBalance(memberId);
    res.json(await options.ledger.statement(memberId, asOfDate.slice(0, 7)));
  });
  api.get('/statements/:month', async (req, res) => res.json(await options.ledger.statement(session(res).member.id, param(req, 'month'))));
  api.post('/entries/preview', async (req, res) => {
    const { entryId, expectedVersion, ...body } = entryBody.extend({ entryId: z.string().optional(), expectedVersion: z.number().int().optional() }).parse(req.body);
    res.json(await options.ledger.previewEntry(session(res).member.id, body, entryId, expectedVersion));
  });
  api.post('/entries', async (req, res) => {
    const body = entryBody.parse(req.body);
    const key = req.get('Idempotency-Key') ?? '';
    res.status(201).json(await options.ledger.createEntry(session(res).member.id, key, body));
  });
  api.put('/entries/:id', async (req, res) => {
    const { expectedVersion, ...body } = editBody.parse(req.body);
    res.json(await options.ledger.editEntry(session(res).member.id, req.get('Idempotency-Key') ?? '', param(req, 'id'), expectedVersion, body));
  });
  api.get('/entries/:id/history', async (req, res) => res.json({ revisions: await options.ledger.history(session(res).member.id, param(req, 'id')) }));
  api.use((_req, _res) => { throw new ApiError(404, 'NOT_FOUND', 'Route not found'); });
  app.use('/api/v1', api);
  if (options.webDirectory) {
    const directory = resolve(options.webDirectory);
    app.use(express.static(directory, { index: false }));
    app.get('/', (_req, res) => { res.sendFile(resolve(directory, 'index.html')); });
  }
  app.use((_req, _res) => { throw new ApiError(404, 'NOT_FOUND', 'Route not found'); });

  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof LedgerError) {
      const statuses = { INVALID_INPUT: 400, FORBIDDEN: 403, NOT_FOUND: 404, STALE_EDIT: 409, IDEMPOTENCY_CONFLICT: 409, RESULT_LIMIT: 413 };
      res.status(statuses[error.code]).json({ error: { code: error.code, message: error.message } });
    } else if (error instanceof ApiError) {
      if (error.status === 429) res.setHeader('Retry-After', '900');
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
    } else if (error instanceof z.ZodError) {
      res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Invalid request fields' } });
    } else if ((error as { type?: string })?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Invalid JSON body' } });
    } else if ((error as { type?: string })?.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'BODY_TOO_LARGE', message: 'Request body is too large' } });
    } else {
      // Never serialize/log SQL errors, credentials, provider responses, or descriptions.
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Request could not be completed' } });
    }
  };
  app.use(errors);
  return app;
}
