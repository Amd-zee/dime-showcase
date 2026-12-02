import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { Ledger, LedgerError, type EntryInput } from '../src/ledger.js';
import { migrate } from '../src/migrate.js';
import { MEMBER_ONE, MEMBER_TWO, seedMembers } from '../src/sample.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required; tests must run against real local Postgres');
const url = new URL(databaseUrl);
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !/^\/dime[_a-z0-9]*_test$/.test(url.pathname)) {
  throw new Error('Tests require a local, disposable database named dime*_test');
}
const owner = new pg.Pool({ connectionString: databaseUrl });
// Authenticate as the local test owner, then use exactly the production application privileges.
const app = new pg.Pool({ connectionString: databaseUrl, options: '-c role=dime_app', max: 12 });
const ledger = new Ledger(app);
const input = (overrides: Partial<EntryInput> = {}): EntryInput => ({
  effectiveDate: '2023-12-20', payerId: MEMBER_ONE, amountPaisa: '100000', description: 'Sample amount owed', ...overrides,
});
const hasCode = (code: LedgerError['code']) => (error: unknown) => error instanceof LedgerError && error.code === code;
async function count(table: 'ledger_entries' | 'ledger_revisions' | 'write_requests'): Promise<number> {
  return Number((await owner.query(`SELECT count(*) FROM dime.${table}`)).rows[0].count);
}

describe('real Postgres ledger', { concurrency: false }, () => {
  before(async () => {
    await migrate(owner);
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dime_app') THEN CREATE ROLE dime_app NOLOGIN; END IF;
    END $$`);
    await owner.query(await readFile(resolve('db/grant-app-role.sql'), 'utf8'));
    assert.equal((await app.query('SELECT current_user')).rows[0].current_user, 'dime_app');
  });
  beforeEach(async () => {
    await owner.query('TRUNCATE dime.write_requests, dime.ledger_revisions, dime.ledger_entries, dime.members RESTART IDENTITY CASCADE');
    await seedMembers(owner);
  });
  after(async () => {
    await app.end();
    await owner.end();
  });

  test('versioned migrations apply, are rerunnable, and concurrent runners serialize', async () => {
    const applied = await owner.query('SELECT version, filename FROM public.dime_schema_migrations ORDER BY version');
    assert.deepEqual(applied.rows.map((row) => row.version), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(await Promise.all([migrate(owner), migrate(owner)]), [[], []]);
    assert.equal(await count('ledger_entries'), 0, 'migrations must leave the ledger empty');
    assert.equal((await owner.query("SELECT count(*) FROM information_schema.columns WHERE table_schema='dime' AND column_name LIKE '%balance%'")).rows[0].count, '0');
  });

  test('oversized statement and revision responses are bounded without changing balances',async()=>{
    const client=await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dime.actor_id',$1,true)",[MEMBER_ONE]);
      await client.query(`INSERT INTO dime.ledger_entries(id,effective_date,payer_id,amount_paisa,description,reporter_id)
        SELECT gen_random_uuid(),'2023-12-20',$1,1,'disposable load fixture',$1 FROM generate_series(1,2001)`,[MEMBER_ONE]);
      await client.query('COMMIT');
    } finally {client.release();}
    await assert.rejects(ledger.statement(MEMBER_ONE,'2023-12'),hasCode('RESULT_LIMIT'));
    assert.equal((await ledger.currentBalance(MEMBER_ONE)).balancePaisa,'2001');
    const id=(await owner.query('SELECT id FROM dime.ledger_entries LIMIT 1')).rows[0].id;
    await owner.query(`INSERT INTO dime.ledger_revisions SELECT entry_id,n,editor_id,edited_at,changed_fields,before_values,after_values
      FROM dime.ledger_revisions CROSS JOIN generate_series(2,1001) n WHERE entry_id=$1`,[id]);
    await assert.rejects(ledger.history(MEMBER_ONE,id),hasCode('RESULT_LIMIT'));
  });

  test('migration drift is rejected and a failed migration rolls back its DDL and version', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dime-migrations-'));
    try {
      await cp(resolve('migrations'), directory, { recursive: true });
      const first = join(directory, '001_ledger.sql');
      const original = await readFile(first, 'utf8');
      await writeFile(first, `${original}\n-- unexpected edit`);
      await assert.rejects(migrate(owner, directory), /Migration changed/);
      await writeFile(first, original);
      await writeFile(join(directory, '008_broken.sql'), "CREATE TABLE dime.must_rollback(id int); SELECT 1/0;");
      await assert.rejects(migrate(owner, directory), /division by zero/);
      assert.equal((await owner.query("SELECT to_regclass('dime.must_rollback') AS relation")).rows[0].relation, null);
      assert.equal((await owner.query('SELECT count(*) FROM public.dime_schema_migrations')).rows[0].count, '7');
    } finally {
      assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
      assert.ok(basename(directory).startsWith('dime-migrations-'));
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('an empty ledger and empty statement start at exact zero', async () => {
    const balance = await ledger.currentBalance(MEMBER_ONE);
    assert.equal(balance.balancePaisa, '0');
    assert.equal(balance.effectiveDate, null);
    assert.deepEqual(await ledger.statement(MEMBER_TWO, '2024-01'), {
      month: '2024-01', openingPaisa: '0', closingPaisa: '0', entries: [],
    });
    assert.deepEqual(await ledger.recordedMonths(MEMBER_ONE), []);
  });

  test('backdates recalculate the latest balance and statements in chronological order', async () => {
    const latest = await ledger.createEntry(MEMBER_ONE, randomUUID(), input());
    const backdated = await ledger.createEntry(MEMBER_TWO, randomUUID(), input({ effectiveDate: '2023-12-10', payerId: MEMBER_TWO, amountPaisa: '30000' }));
    const balance = await ledger.currentBalance(MEMBER_TWO);
    assert.equal(balance.balancePaisa, '70000');
    assert.equal(balance.effectiveDate, '2023-12-20');
    const statement = await ledger.statement(MEMBER_ONE, '2023-12');
    assert.equal(statement.openingPaisa, '0');
    assert.equal(statement.closingPaisa, '70000');
    assert.deepEqual(statement.entries.map((entry) => entry.id), [backdated.id, latest.id]);
    assert.deepEqual(statement.entries.map((entry) => entry.running_balance_paisa), ['-30000', '70000']);
  });

  test('same-day entries use the server sequence and preserve their order after editing', async () => {
    const one = await ledger.createEntry(MEMBER_ONE, randomUUID(), input());
    const two = await ledger.createEntry(MEMBER_TWO, randomUUID(), input({ payerId: MEMBER_TWO, amountPaisa: '10000' }));
    assert.ok(BigInt(one.sequence) < BigInt(two.sequence));
    const edited = await ledger.editEntry(MEMBER_TWO, randomUUID(), one.id, 1, input({ amountPaisa: '50000' }));
    assert.equal(edited.sequence, one.sequence);
    const statement = await ledger.statement(MEMBER_ONE, '2023-12');
    assert.deepEqual(statement.entries.map((entry) => entry.id), [one.id, two.id]);
    assert.deepEqual(statement.entries.map((entry) => entry.running_balance_paisa), ['50000', '40000']);
  });

  test('carryover survives year boundaries, several empty months, and very old entries', async () => {
    await ledger.createEntry(MEMBER_ONE, randomUUID(), input({ effectiveDate: '1999-12-31', amountPaisa: '70000' }));
    for (const month of ['2000-01', '2000-02', '2024-01']) {
      const statement = await ledger.statement(MEMBER_TWO, month);
      assert.equal(statement.openingPaisa, '70000');
      assert.equal(statement.closingPaisa, '70000');
      assert.deepEqual(statement.entries, []);
    }
    assert.deepEqual(await ledger.recordedMonths(MEMBER_ONE), ['1999-12']);
  });

  test('both members edit each other’s entries, retaining reporter/time and complete before/after history', async () => {
    const original = await ledger.createEntry(MEMBER_ONE, randomUUID(), input({ payerId: MEMBER_TWO }));
    const edited = await ledger.editEntry(MEMBER_TWO, randomUUID(), original.id, 1, input({ effectiveDate: '2024-01-01', amountPaisa: '12345', description: 'Corrected' }));
    assert.equal(edited.reporter_id, MEMBER_ONE);
    assert.equal(edited.created_at, original.created_at);
    assert.equal(edited.sequence, original.sequence);
    assert.equal(edited.version, 2);
    const history = await ledger.history(MEMBER_ONE, original.id);
    assert.deepEqual(history.map((revision) => revision.editor_id), [MEMBER_ONE, MEMBER_TWO]);
    assert.equal(history[0]!.before_values, null);
    assert.deepEqual(history[1]!.before_values, original);
    assert.deepEqual(history[1]!.after_values, edited);
    assert.deepEqual(history[1]!.changed_fields, ['amount_paisa', 'description', 'effective_date', 'payer_id']);
    const second = await ledger.createEntry(MEMBER_TWO, randomUUID(), input());
    const correction = await ledger.editEntry(MEMBER_ONE, randomUUID(), second.id, 1, input({ description: 'MemberOne correction' }));
    assert.equal(correction.reporter_id, MEMBER_TWO);
    assert.equal((await ledger.history(MEMBER_TWO, second.id))[1]!.editor_id, MEMBER_ONE);
    assert.equal((await ledger.statement(MEMBER_ONE, '2024-01')).entries[0]!.reporter, 'MemberOne');
  });

  test('moving an entry across months recalculates both statements and later openings', async () => {
    await ledger.createEntry(MEMBER_ONE, randomUUID(), input());
    const original = await ledger.createEntry(MEMBER_TWO, randomUUID(), input({ payerId: MEMBER_TWO, amountPaisa: '30000' }));
    assert.equal((await ledger.statement(MEMBER_ONE, '2024-01')).openingPaisa, '70000');
    await ledger.editEntry(MEMBER_ONE, randomUUID(), original.id, 1, input({ payerId: MEMBER_TWO, amountPaisa: '30000', effectiveDate: '2024-02-01' }));
    assert.equal((await ledger.statement(MEMBER_ONE, '2023-12')).closingPaisa, '100000');
    assert.equal((await ledger.statement(MEMBER_ONE, '2024-01')).closingPaisa, '100000');
    const february = await ledger.statement(MEMBER_TWO, '2024-02');
    assert.equal(february.openingPaisa, '100000');
    assert.equal(february.closingPaisa, '70000');
    assert.equal(february.entries[0]!.running_balance_paisa, '70000');
    assert.equal((await ledger.statement(MEMBER_ONE, '2024-03')).openingPaisa, '70000');
    // Move backward across the year boundary as well.
    await ledger.editEntry(MEMBER_TWO, randomUUID(), original.id, 2, input({ payerId: MEMBER_TWO, amountPaisa: '30000', effectiveDate: '2023-11-30' }));
    assert.equal((await ledger.statement(MEMBER_ONE, '2023-12')).openingPaisa, '-30000');
    assert.equal((await ledger.statement(MEMBER_ONE, '2024-02')).entries.length, 0);
    assert.deepEqual(await ledger.recordedMonths(MEMBER_ONE), ['2023-12', '2023-11']);
  });

  test('regular repayment entries partially settle, fully settle, and reverse the debt when overpaid', async () => {
    await ledger.createEntry(MEMBER_ONE, randomUUID(), input());
    const repayment = (amountPaisa: string) => ledger.createEntry(MEMBER_TWO, randomUUID(), input({ payerId: MEMBER_TWO, amountPaisa, description: 'Repayment' }));
    await repayment('30000');
    assert.equal((await ledger.currentBalance(MEMBER_ONE)).balancePaisa, '70000');
    await repayment('70000');
    assert.equal((await ledger.currentBalance(MEMBER_ONE)).balancePaisa, '0');
    await repayment('1');
    assert.equal((await ledger.currentBalance(MEMBER_ONE)).balancePaisa, '-1');
  });

  test('concurrent duplicate creates return one original result and create one history record', async () => {
    const request = randomUUID();
    const entries = await Promise.all(Array.from({ length: 8 }, () => ledger.createEntry(MEMBER_ONE, request, input())));
    assert.ok(entries.every((entry) => entry.id === entries[0]!.id));
    assert.equal(await count('ledger_entries'), 1);
    assert.equal(await count('ledger_revisions'), 1);
    assert.equal(await count('write_requests'), 1);
    await assert.rejects(ledger.createEntry(MEMBER_ONE, request, input({ amountPaisa: '1' })), hasCode('IDEMPOTENCY_CONFLICT'));
    assert.equal((await ledger.currentBalance(MEMBER_ONE)).balancePaisa, '100000');
  });

  test('retry responses remain immutable after later edits and keys are scoped per member and operation', async () => {
    const request = randomUUID();
    const original = await ledger.createEntry(MEMBER_ONE, request, input());
    const edited = await ledger.editEntry(MEMBER_TWO, request, original.id, 1, input({ amountPaisa: '50000' }));
    await ledger.editEntry(MEMBER_ONE, request, original.id, 2, input({ amountPaisa: '60000' }));
    assert.deepEqual(await ledger.createEntry(MEMBER_ONE, request, input()), original);
    assert.deepEqual(await ledger.editEntry(MEMBER_TWO, request, original.id, 1, input({ amountPaisa: '50000' })), edited);
    await assert.rejects(ledger.editEntry(MEMBER_TWO, request, original.id, 1, input()), hasCode('IDEMPOTENCY_CONFLICT'));
    await ledger.createEntry(MEMBER_TWO, request, input());
    assert.equal(await count('ledger_entries'), 2);
    assert.equal((await ledger.history(MEMBER_ONE, original.id)).length, 3);
  });

  test('duplicate edit submissions increment the version exactly once', async () => {
    const original = await ledger.createEntry(MEMBER_ONE, randomUUID(), input());
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 6 }, () => ledger.editEntry(MEMBER_TWO, key, original.id, 1, input({ amountPaisa: '12345' }))));
    assert.ok(results.every((entry) => entry.version === 2));
    assert.equal((await ledger.history(MEMBER_ONE, original.id)).length, 2);
    assert.equal((await ledger.currentBalance(MEMBER_ONE)).balancePaisa, '12345');
  });

  test('stale and simultaneous edits conflict without losing the winning edit or appending history', async () => {
    const original = await ledger.createEntry(MEMBER_ONE, randomUUID(), input());
    const outcomes = await Promise.allSettled([
      ledger.editEntry(MEMBER_ONE, randomUUID(), original.id, 1, input({ amountPaisa: '50000' })),
      ledger.editEntry(MEMBER_TWO, randomUUID(), original.id, 1, input({ amountPaisa: '70000' })),
    ]);
    const winner = outcomes.find((outcome) => outcome.status === 'fulfilled');
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
    const loser = outcomes.find((outcome) => outcome.status === 'rejected');
    assert.ok(loser?.status === 'rejected' && hasCode('STALE_EDIT')(loser.reason));
    await assert.rejects(ledger.editEntry(MEMBER_TWO, randomUUID(), original.id, 1, input()), hasCode('STALE_EDIT'));
    assert.equal((await ledger.history(MEMBER_ONE, original.id)).length, 2);
    assert.equal(await count('write_requests'), 2, 'failed request reservations must roll back');
    assert.equal((await ledger.currentBalance(MEMBER_ONE)).balancePaisa, winner!.status === 'fulfilled' ? winner!.value.amount_paisa : '');
  });

  test('today is accepted and tomorrow is rejected on both create and edit using Karachi, independent of session timezone', async () => {
    const { rows: [dates] } = await owner.query(`SELECT
      to_char(clock_timestamp() AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD') AS today,
      to_char((clock_timestamp() AT TIME ZONE 'Asia/Karachi')::date+1,'YYYY-MM-DD') AS tomorrow`);
    const otherZone = new pg.Pool({ connectionString: databaseUrl!, options: '-c role=dime_app -c timezone=Pacific/Honolulu' });
    try {
      const zoned = new Ledger(otherZone);
      const today = await zoned.createEntry(MEMBER_ONE, randomUUID(), input({ effectiveDate: dates.today }));
      await assert.rejects(zoned.createEntry(MEMBER_TWO, randomUUID(), input({ effectiveDate: dates.tomorrow })), hasCode('INVALID_INPUT'));
      await assert.rejects(zoned.editEntry(MEMBER_TWO, randomUUID(), today.id, 1, input({ effectiveDate: dates.tomorrow })), hasCode('INVALID_INPUT'));
      assert.equal((await ledger.history(MEMBER_ONE, today.id)).length, 1);
      assert.equal(await count('write_requests'), 1);
    } finally { await otherZone.end(); }
  });

  test('invalid calendar dates, versions, IDs, descriptions, and amounts leave no ledger state', async () => {
    for (const effectiveDate of ['2023-02-29', '2024-02-30', '2024-13-01', '2024-2-01', '0000-01-01', 'infinity', '2023-01-01T00:00:00Z']) {
      await assert.rejects(ledger.createEntry(MEMBER_ONE, randomUUID(), input({ effectiveDate })), hasCode('INVALID_INPUT'));
    }
    for (const amountPaisa of ['0', '-1', '1.2', '9223372036854775808']) {
      await assert.rejects(ledger.createEntry(MEMBER_ONE, randomUUID(), input({ amountPaisa })), hasCode('INVALID_INPUT'));
    }
    for (const description of ['', '  ', 'x'.repeat(1001)]) {
      await assert.rejects(ledger.createEntry(MEMBER_ONE, randomUUID(), input({ description })), hasCode('INVALID_INPUT'));
    }
    await assert.rejects(ledger.createEntry(MEMBER_ONE, 'invalid', input()), hasCode('INVALID_INPUT'));
    await assert.rejects(ledger.createEntry(MEMBER_ONE, randomUUID(), input({ payerId: randomUUID() })), hasCode('INVALID_INPUT'));
    await assert.rejects(ledger.editEntry(MEMBER_ONE, randomUUID(), randomUUID(), 0, input()), hasCode('INVALID_INPUT'));
    await assert.rejects(ledger.statement(MEMBER_ONE, '2024-13'), hasCode('INVALID_INPUT'));
    assert.equal(await count('ledger_entries'), 0);
    assert.equal(await count('ledger_revisions'), 0);
    assert.equal(await count('write_requests'), 0);
    // Leap day is valid.
    await ledger.createEntry(MEMBER_ONE, randomUUID(), input({ effectiveDate: '2024-02-29' }));
  });

  test('integer money remains exact in entries, history, retries, sums and running balances beyond bigint totals', async () => {
    const amountPaisa = '9223372036854775807';
    const key = randomUUID();
    const one = await ledger.createEntry(MEMBER_ONE, key, input({ amountPaisa }));
    await ledger.createEntry(MEMBER_TWO, randomUUID(), input({ amountPaisa }));
    assert.equal(one.amount_paisa, amountPaisa);
    assert.equal((await ledger.history(MEMBER_TWO, one.id))[0]!.after_values.amount_paisa, amountPaisa);
    assert.deepEqual(await ledger.createEntry(MEMBER_ONE, key, input({ amountPaisa })), one);
    const total = (BigInt(amountPaisa) * 2n).toString();
    assert.equal((await ledger.currentBalance(MEMBER_ONE)).balancePaisa, total);
    const statement = await ledger.statement(MEMBER_ONE, '2023-12');
    assert.equal(statement.entries[1]!.running_balance_paisa, total);
    assert.equal(statement.closingPaisa, total);
  });

  test('unknown or disabled actors cannot read, create, edit, replay or view history', async () => {
    const key = randomUUID();
    const entry = await ledger.createEntry(MEMBER_ONE, key, input());
    await owner.query('UPDATE dime.members SET enabled=false WHERE id=$1', [MEMBER_ONE]);
    for (const actor of [MEMBER_ONE, randomUUID()]) {
      await assert.rejects(ledger.currentBalance(actor), hasCode('FORBIDDEN'));
      await assert.rejects(ledger.statement(actor, '2023-12'), hasCode('FORBIDDEN'));
      await assert.rejects(ledger.recordedMonths(actor), hasCode('FORBIDDEN'));
      await assert.rejects(ledger.monthSummaries(actor), hasCode('FORBIDDEN'));
      await assert.rejects(ledger.history(actor, entry.id), hasCode('FORBIDDEN'));
      await assert.rejects(ledger.createEntry(actor, key, input()), hasCode('FORBIDDEN'));
      await assert.rejects(ledger.editEntry(actor, randomUUID(), entry.id, 1, input()), hasCode('FORBIDDEN'));
    }
    await assert.rejects(ledger.createEntry(MEMBER_TWO, randomUUID(), input()), hasCode('INVALID_INPUT'), 'disabled payer');
    assert.equal((await ledger.currentBalance(MEMBER_TWO)).balancePaisa, '100000', 'disabling a member must not erase old entries');
  });

  test('app database role cannot rewrite reporting metadata, audit history, members, migrations or delete entries', async () => {
    const entry = await ledger.createEntry(MEMBER_ONE, randomUUID(), input());
    for (const sql of [
      `UPDATE dime.ledger_entries SET reporter_id='${MEMBER_TWO}'`,
      'UPDATE dime.ledger_entries SET created_at=clock_timestamp()',
      'UPDATE dime.ledger_entries SET sequence=DEFAULT',
      'DELETE FROM dime.ledger_entries',
      'UPDATE dime.ledger_revisions SET revision=99',
      'DELETE FROM dime.ledger_revisions',
      'INSERT INTO dime.ledger_revisions SELECT * FROM dime.ledger_revisions',
      'UPDATE dime.members SET enabled=false',
      'DELETE FROM public.dime_schema_migrations',
      'CREATE TABLE dime.forbidden(id int)',
    ]) {
      await assert.rejects(app.query(sql), (error: unknown) => (error as { code: string }).code === '42501', sql);
    }
    assert.equal((await ledger.history(MEMBER_ONE, entry.id)).length, 1);
    await assert.rejects(app.query(`INSERT INTO dime.ledger_entries(id,effective_date,payer_id,amount_paisa,description,reporter_id)
      VALUES ($1,'2023-12-20',$2,1,'No actor',$2)`, [randomUUID(), MEMBER_ONE]), /Enabled member required/);
  });

  test('database guards reject reporter tampering and skipped versions even for a privileged writer', async () => {
    const entry = await ledger.createEntry(MEMBER_ONE, randomUUID(), input());
    const client = await owner.connect();
    try {
      for (const change of [`reporter_id='${MEMBER_TWO}',version=2`, 'version=3', 'sequence=DEFAULT,version=2']) {
        await client.query('BEGIN');
        await client.query("SELECT set_config('dime.actor_id',$1,true)", [MEMBER_TWO]);
        await assert.rejects(client.query(`UPDATE dime.ledger_entries SET ${change} WHERE id=$1`, [entry.id]),
          (error: unknown) => (error as { code: string }).code === '23514');
        await client.query('ROLLBACK');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    assert.equal((await ledger.history(MEMBER_ONE, entry.id)).length, 1);
  });

  test('a failure after entry and audit insertion rolls back the entire save and the same key can retry', async () => {
    await owner.query(`CREATE FUNCTION dime.test_interrupt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated interrupted save'; END $$;
      CREATE TRIGGER test_interrupt BEFORE UPDATE ON dime.write_requests FOR EACH ROW EXECUTE FUNCTION dime.test_interrupt()`);
    const key = randomUUID();
    try {
      await assert.rejects(ledger.createEntry(MEMBER_ONE, key, input()), /simulated interrupted save/);
      assert.equal(await count('ledger_entries'), 0);
      assert.equal(await count('ledger_revisions'), 0);
      assert.equal(await count('write_requests'), 0);
    } finally {
      await owner.query('DROP TRIGGER test_interrupt ON dime.write_requests; DROP FUNCTION dime.test_interrupt()');
    }
    await ledger.createEntry(MEMBER_ONE, key, input());
    assert.equal(await count('ledger_entries'), 1);
    assert.equal(await count('ledger_revisions'), 1);
  });

  test('missing entries return a distinct not-found error', async () => {
    await assert.rejects(ledger.editEntry(MEMBER_ONE, randomUUID(), randomUUID(), 1, input()), hasCode('NOT_FOUND'));
    await assert.rejects(ledger.history(MEMBER_ONE, randomUUID()), hasCode('NOT_FOUND'));
    assert.equal(await count('write_requests'), 0);
  });
});
