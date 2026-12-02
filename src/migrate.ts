import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool } from 'pg';

export async function migrate(pool: Pool, directory = resolve('migrations')): Promise<string[]> {
  const files = (await readdir(directory)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
  if (files.length === 0) throw new Error('No migrations found');
  const versions = files.map((file) => Number(file.slice(0, 3)));
  if (versions.some((version, index) => version !== index + 1)) {
    throw new Error('Migration versions must be unique and contiguous from 001');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('dime:migrations'))");
    await client.query(`CREATE TABLE IF NOT EXISTS public.dime_schema_migrations (
      version integer PRIMARY KEY, filename text NOT NULL, checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await client.query('REVOKE ALL ON public.dime_schema_migrations FROM PUBLIC');
    const applied = await client.query<{ version: number; filename: string; checksum: string }>(
      'SELECT version, filename, checksum FROM public.dime_schema_migrations ORDER BY version',
    );
    if (applied.rows.some((row, index) => row.version !== index + 1 || !files.includes(row.filename))) {
      throw new Error('Database migration history does not match this checkout');
    }
    const installed: string[] = [];
    for (const [index, file] of files.entries()) {
      const sql = await readFile(resolve(directory, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const old = applied.rows.find((row) => row.version === index + 1);
      if (old) {
        if (old.filename !== file || old.checksum !== checksum) throw new Error(`Migration changed: ${file}`);
        continue;
      }
      await client.query(sql);
      await client.query('INSERT INTO public.dime_schema_migrations(version, filename, checksum) VALUES ($1, $2, $3)',
        [index + 1, file, checksum]);
      installed.push(file);
    }
    await client.query('COMMIT');
    return installed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
