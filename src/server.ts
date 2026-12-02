import pg from 'pg';
import { z } from 'zod';
import { createApp } from './app.js';
import { AuthService, SupabasePasswordVerifier, MEMBER_AUTH_POLICY } from './auth.js';
import { Ledger } from './ledger.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const config = z.object({
  APP_DATABASE_URL: z.url(), APP_ORIGIN: z.url(), SESSION_HMAC_SECRET: z.string().min(32),
  SUPABASE_AUTH_URL: z.url(), SUPABASE_ANON_KEY: z.string().min(1),
  MEMBER_ONE_EMAIL: z.email(), MEMBER_TWO_EMAIL: z.email(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3400),
  HOST: z.enum(['127.0.0.1','0.0.0.0','::']).default('127.0.0.1'),
  ALLOW_LOCAL_HTTP: z.enum(['true', 'false']).default('false'),
  TRUSTED_PROXY_CIDRS: z.string().default(''),
  RAILWAY_ISOLATED_EDGE: z.enum(['true','false']).default('false'),
  API_PUBLIC_ORIGIN: z.url().optional(),
  WEB_PROXY_SECRET: z.string().min(32).optional(),
}).parse(process.env);
if (config.RAILWAY_ISOLATED_EDGE === 'true' && (!process.env.RAILWAY_SERVICE_ID || !process.env.RAILWAY_ENVIRONMENT_ID))
  throw new Error('Railway isolated-edge mode requires a Railway service environment');
const authUrl = new URL(config.SUPABASE_AUTH_URL);
const appOrigin = new URL(config.APP_ORIGIN);
const localFixture = config.ALLOW_LOCAL_HTTP === 'true' && appOrigin.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(appOrigin.hostname);
if (authUrl.protocol !== 'https:' && !(config.ALLOW_LOCAL_HTTP === 'true' &&
  authUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(authUrl.hostname))) {
  throw new Error('Supabase Auth must use HTTPS, except for explicitly enabled local HTTP');
}
const databaseUrl = new URL(config.APP_DATABASE_URL);
if (!localFixture && databaseUrl.searchParams.has('sslmode') && databaseUrl.searchParams.get('sslmode') !== 'verify-full')
  throw new Error('Production database TLS must validate the server certificate and hostname');
const pool = new pg.Pool({ connectionString: config.APP_DATABASE_URL, ...(!localFixture ? { ssl: { rejectUnauthorized: true } } : {}), max: 5, idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000, statement_timeout: 8000, lock_timeout: 3000, idle_in_transaction_session_timeout: 10000 });
pool.on('error', () => console.error('An idle database connection was interrupted; the pool will reconnect on demand.'));
const role = (await pool.query('SELECT current_user, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname=current_user')).rows[0];
if (role.current_user !== 'dime_app' || role.rolsuper || role.rolbypassrls || role.rolcreaterole || role.rolcreatedb) throw new Error('API requires the restricted dime_app database role');
if (!localFixture) {
  const hooks = await pool.query(`SELECT count(*)::int AS installed FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='auth' AND t.tgenabled IN ('O','A') AND
    c.relname='users' AND t.tgname='dime_password_changed'`);
  if (hooks.rows[0].installed !== 1) throw new Error('Install and verify db/supabase-auth-boundaries.sql before production startup');
}
const auth = new AuthService(pool, new SupabasePasswordVerifier(config.SUPABASE_AUTH_URL, config.SUPABASE_ANON_KEY), {
  hmacSecret: config.SESSION_HMAC_SECRET, accounts: { MemberOne: config.MEMBER_ONE_EMAIL, MemberTwo: config.MEMBER_TWO_EMAIL },
  ...MEMBER_AUTH_POLICY,
});
const webDirectory = resolve('web-dist');
const app = createApp({ auth, ledger: new Ledger(pool), origin: config.APP_ORIGIN, allowLocalHttp: config.ALLOW_LOCAL_HTTP === 'true',
  healthcheck: async () => { await pool.query('SELECT 1'); },
  trustedProxyCidrs: config.TRUSTED_PROXY_CIDRS.split(',').map(value => value.trim()).filter(Boolean),
  railwayIsolatedEdge: config.RAILWAY_ISOLATED_EDGE === 'true',
  ...(config.API_PUBLIC_ORIGIN ? {apiPublicOrigin: config.API_PUBLIC_ORIGIN} : {}),
  ...(config.WEB_PROXY_SECRET ? {webProxySecret: config.WEB_PROXY_SECRET} : {}),
  audit: event => console.log(JSON.stringify(event)),
  ...(existsSync(resolve(webDirectory, 'index.html')) ? { webDirectory } : {}) });
const server = app.listen(config.PORT, config.HOST, (error?: Error) => {
  if (error) { console.error(`Dime could not listen on port ${config.PORT}: ${error.message}`); void pool.end(); process.exitCode = 1; return; }
  console.log(`Dime listening on ${config.HOST}:${config.PORT}`);
});
server.requestTimeout = 30000;
server.headersTimeout = 10000;
server.timeout = 30000;
async function shutdown() {
  server.closeIdleConnections();
  server.close(async () => { await pool.end(); });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
