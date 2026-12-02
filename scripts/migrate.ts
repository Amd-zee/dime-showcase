import pg from 'pg';
import { migrate } from '../src/migrate.js';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL for the migration owner');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'All migrations already applied');
} finally {
  await pool.end();
}
