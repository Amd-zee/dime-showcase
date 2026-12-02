import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { AuthService, SupabasePasswordVerifier } from '../src/auth.js';
import { Ledger } from '../src/ledger.js';
import { migrate } from '../src/migrate.js';
import { androidTestPort, fixtureOwner, LOCAL_ACCOUNTS, LOCAL_AUTH_URL, provisionLocalAuth } from './local-auth.js';

export async function startAcceptanceServer(target: 'browser' | 'android') {
  const database = target === 'android' ? 'dime_android_test' : 'dime_browser_test';
  const port = target === 'android' ? androidTestPort : 3410;
  const admin = new pg.Pool({ connectionString: `${fixtureOwner}/dime` });
  try {
    if ((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount === 0) await admin.query(`CREATE DATABASE ${database}`);
  } finally { await admin.end(); }
  const connectionString = `${fixtureOwner}/${database}`;
  const owner = new pg.Pool({ connectionString });
  try { await migrate(owner); await owner.query(await readFile(resolve('db/grant-app-role.sql'), 'utf8')); await provisionLocalAuth(); }
  finally { await owner.end(); }
  const pool = new pg.Pool({ connectionString, options: '-c role=dime_app', max: 8 });
  const auth = new AuthService(pool, new SupabasePasswordVerifier(LOCAL_AUTH_URL, 'local-direct-auth-no-gateway'), {
    hmacSecret: `${target}-tests-only-session-hmac-secret-000000`,
    accounts: { MemberOne: LOCAL_ACCOUNTS.MemberOne.email, MemberTwo: LOCAL_ACCOUNTS.MemberTwo.email },
  });
  const app = createApp({ auth, ledger: new Ledger(pool), origin: `http://127.0.0.1:${port}`, allowLocalHttp: true, webDirectory: resolve('web-dist') });
  const server = app.listen(port, '127.0.0.1', () => console.log(`${target} acceptance stack ready on http://127.0.0.1:${port}`));
  // Removing adb reverse blocks new connections, but an established TCP stream
  // can still deliver logout. Make the installed-app outage fixture deterministic.
  if (target === 'android') server.maxRequestsPerSocket = 1;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { server.closeIdleConnections(); server.close(async () => { await pool.end(); }); });
  return server;
}
