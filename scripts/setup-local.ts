import {localConfig} from './local-config.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { migrate } from '../src/migrate.js';
import { seedSample } from '../src/sample.js';
import { provisionLocalAuth } from './local-auth.js';

// Fixed loopback targets keep this fixture/bootstrap script away from hosted databases.
const owner = new pg.Pool({connectionString:localConfig.DATABASE_URL});
try {
  const applied = await migrate(owner);
  await owner.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dime_app') THEN CREATE ROLE dime_app NOLOGIN; END IF;
  END $$`);
  const { rows: [statement] } = await owner.query("SELECT format('ALTER ROLE dime_app LOGIN PASSWORD %L', $1::text) AS sql", [localConfig.LOCAL_APP_PASSWORD]);
  await owner.query(statement.sql);
  await owner.query(await readFile(resolve('db/grant-app-role.sql'), 'utf8'));
  await seedSample(owner);
  for (const database of ['dime_test', 'dime_api_test']) {
    if ((await owner.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount === 0) {
      // Names are compile-time constants, never user input.
      await owner.query(`CREATE DATABASE ${database}`);
    }
  }
  await provisionLocalAuth();
  console.log(`Local setup complete. Migrations: ${applied.join(', ') || 'already applied'}. Fake MemberOne/MemberTwo accounts ready.`);
  console.log('Run npm run start:local. Use the generated demo passwords in .env.local.');
} finally { await owner.end(); }
