import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { validatePaisa } from './money.js';

export class LedgerError extends Error {
  constructor(public readonly code: 'INVALID_INPUT' | 'FORBIDDEN' | 'NOT_FOUND' | 'STALE_EDIT' | 'IDEMPOTENCY_CONFLICT' | 'RESULT_LIMIT', message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

export interface EntryInput {
  effectiveDate: string;
  payerId: string;
  amountPaisa: string;
  description: string;
}

export interface Entry {
  id: string;
  sequence: string;
  effective_date: string;
  payer_id: string;
  amount_paisa: string;
  description: string;
  reporter_id: string;
  created_at: string;
  updated_at: string;
  version: number;
}

export interface StatementEntry extends Entry {
  payer: 'MemberOne' | 'MemberTwo';
  reporter: 'MemberOne' | 'MemberTwo';
  movement_paisa: string;
  running_balance_paisa: string;
}

export interface Revision {
  entry_id: string;
  revision: number;
  editor_id: string;
  edited_at: Date;
  changed_fields: string[];
  before_values: Entry | null;
  after_values: Entry;
}

function uuid(value: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new LedgerError('INVALID_INPUT', 'Expected a UUID');
  }
  return value.toLowerCase();
}

function calendarDate(value: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0001-01-01') {
    throw new LedgerError('INVALID_INPUT', 'Expected a valid YYYY-MM-DD date');
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new LedgerError('INVALID_INPUT', 'Invalid calendar date');
  }
  return value;
}

function inputValues(input: EntryInput): EntryInput {
  try {
    if (typeof input.description !== 'string') throw new Error('Description is required');
    const description = input.description.trim();
    if ([...description].length < 1 || [...description].length > 1000) throw new Error('Description must contain 1–1000 characters');
    return {
      effectiveDate: calendarDate(input.effectiveDate),
      payerId: uuid(input.payerId),
      amountPaisa: validatePaisa(input.amountPaisa),
      description,
    };
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError('INVALID_INPUT', (error as Error).message);
  }
}

const SIGNED_ENTRIES = 'SELECT * FROM dime.signed_entries';

/** Internal application service. actorId MUST come from a verified server session, never a request body. */
export class Ledger {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(actorId: string, readOnly: boolean, work: (client: PoolClient, actor: string) => Promise<T>): Promise<T> {
    const actor = uuid(actorId);
    const client = await this.pool.connect();
    try {
      await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      await client.query("SET LOCAL statement_timeout='8s'");
      await client.query("SET LOCAL lock_timeout='3s'");
      const member = await client.query('SELECT id FROM dime.members WHERE id=$1 AND enabled', [actor]);
      if (member.rowCount !== 1) throw new LedgerError('FORBIDDEN', 'Enabled member required');
      if (!readOnly) await client.query("SELECT set_config('dime.actor_id', $1, true)", [actor]);
      const result = await work(client, actor);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      const code = (error as { code?: string }).code;
      if (['22007', '22008', '23514', '23503', '22003'].includes(code ?? '')) {
        throw new LedgerError('INVALID_INPUT', 'Invalid date, payer, amount, or entry values');
      }
      if (code === '42501') throw new LedgerError('FORBIDDEN', 'Enabled member required');
      throw error;
    } finally {
      client.release();
    }
  }

  private async write(actorId: string, operation: 'create' | 'edit', requestId: string, payload: unknown,
    work: (client: PoolClient, actor: string) => Promise<Entry>): Promise<Entry> {
    const key = uuid(requestId);
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    return this.transaction(actorId, false, async (client, actor) => {
      // ON CONFLICT waits for an in-flight duplicate. Failed writes roll back this reservation too.
      await client.query(`INSERT INTO dime.write_requests(member_id, operation, request_id, payload_hash)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [actor, operation, key, hash]);
      const { rows: [request] } = await client.query<{ payload_hash: string; response: Entry | null }>(
        `SELECT payload_hash, response FROM dime.write_requests
         WHERE member_id=$1 AND operation=$2 AND request_id=$3 FOR UPDATE`, [actor, operation, key]);
      if (!request || request.payload_hash !== hash) throw new LedgerError('IDEMPOTENCY_CONFLICT', 'Request key was already used with another payload');
      if (request.response) return request.response;
      const result = await work(client, actor);
      await client.query(`UPDATE dime.write_requests SET response=$4::jsonb
        WHERE member_id=$1 AND operation=$2 AND request_id=$3`, [actor, operation, key, JSON.stringify(result)]);
      return result;
    });
  }

  async createEntry(actorId: string, requestId: string, input: EntryInput): Promise<Entry> {
    const values = inputValues(input);
    return this.write(actorId, 'create', requestId, values, async (client, actor) => {
      const { rows: [row] } = await client.query<{ entry: Entry }>(`WITH inserted AS (
        INSERT INTO dime.ledger_entries(id, effective_date, payer_id, amount_paisa, description, reporter_id)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING *
      ) SELECT dime.entry_json(inserted::dime.ledger_entries) AS entry FROM inserted`,
      [randomUUID(), values.effectiveDate, values.payerId, values.amountPaisa, values.description, actor]);
      return row!.entry;
    });
  }

  async editEntry(actorId: string, requestId: string, entryId: string, expectedVersion: number, input: EntryInput): Promise<Entry> {
    const values = inputValues(input);
    const id = uuid(entryId);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || expectedVersion >= 2147483647) {
      throw new LedgerError('INVALID_INPUT', 'Expected a positive entry version');
    }
    return this.write(actorId, 'edit', requestId, { id, expectedVersion, ...values }, async (client) => {
      const { rows: [row] } = await client.query<{ entry: Entry }>(`WITH edited AS (
        UPDATE dime.ledger_entries SET effective_date=$1, payer_id=$2, amount_paisa=$3,
          description=$4, version=version+1 WHERE id=$5 AND version=$6 RETURNING *
      ) SELECT dime.entry_json(edited::dime.ledger_entries) AS entry FROM edited`,
      [values.effectiveDate, values.payerId, values.amountPaisa, values.description, id, expectedVersion]);
      if (!row) {
        const existing = await client.query('SELECT id FROM dime.ledger_entries WHERE id=$1', [id]);
        if (existing.rowCount === 0) throw new LedgerError('NOT_FOUND', 'Entry not found');
        throw new LedgerError('STALE_EDIT', 'Entry changed; reload it before saving again');
      }
      return row.entry;
    });
  }

  async currentBalance(actorId: string): Promise<{ balancePaisa: string; effectiveDate: string | null; asOfDate: string }> {
    return this.transaction(actorId, true, async (client) => {
      const { rows: [row] } = await client.query(`WITH signed AS (${SIGNED_ENTRIES})
        SELECT coalesce(sum(movement),0)::text AS balance,
        to_char(max(effective_date),'YYYY-MM-DD') AS effective_date,
        to_char(clock_timestamp() AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD') AS today FROM signed`);
      return { balancePaisa: row.balance, effectiveDate: row.effective_date, asOfDate: row.today };
    });
  }

  async statement(actorId: string, month: string): Promise<{ month: string; openingPaisa: string; closingPaisa: string; entries: StatementEntry[] }> {
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new LedgerError('INVALID_INPUT', 'Expected YYYY-MM');
    calendarDate(`${month}-01`);
    return this.transaction(actorId, true, async (client) => {
      const size = await client.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM dime.ledger_entries
        WHERE effective_date >= $1::date AND effective_date < $1::date + interval '1 month' LIMIT 2001) bounded`,[`${month}-01`]);
      if (size.rows[0].n > 2000) throw new LedgerError('RESULT_LIMIT','This statement exceeds the display limit; contact the owner for an export');
      const { rows: [row] } = await client.query(`WITH signed AS (${SIGNED_ENTRIES}),
        opening AS (SELECT coalesce(sum(movement),0) AS amount FROM signed WHERE effective_date < $1::date),
        lines AS (SELECT s.*, (SELECT amount FROM opening) + sum(movement) OVER (
          ORDER BY effective_date, sequence ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running
          FROM signed s WHERE effective_date >= $1::date AND effective_date < $1::date + interval '1 month')
        SELECT (SELECT amount::text FROM opening) AS opening,
          ((SELECT amount FROM opening) + coalesce((SELECT sum(movement) FROM lines),0))::text AS closing,
          coalesce((SELECT jsonb_agg(dime.entry_json(e) || jsonb_build_object(
            'payer', lines.payer, 'reporter', lines.reporter, 'movement_paisa', lines.movement::text,
            'running_balance_paisa', lines.running::text) ORDER BY lines.effective_date, lines.sequence)
            FROM lines JOIN dime.ledger_entries e ON e.id=lines.id), '[]'::jsonb) AS entries`,
      [`${month}-01`]);
      return { month, openingPaisa: row.opening, closingPaisa: row.closing, entries: row.entries };
    });
  }

  async recordedMonths(actorId: string): Promise<string[]> {
    return this.transaction(actorId, true, async (client) => {
      const result = await client.query<{ month: string }>(
        "SELECT DISTINCT to_char(effective_date, 'YYYY-MM') AS month FROM dime.ledger_entries ORDER BY month DESC");
      return result.rows.map((row) => row.month);
    });
  }

  async members(actorId: string): Promise<{ id: string; handle: string; display_name: string; enabled: boolean }[]> {
    return this.transaction(actorId, true, async (client) => (await client.query(
      'SELECT id,handle,display_name,enabled FROM dime.members ORDER BY handle')).rows);
  }

  async previewEntry(actorId: string, input: EntryInput, entryId?: string, expectedVersion?: number): Promise<{ beforePaisa: string; afterPaisa: string }> {
    const values = inputValues(input);
    const id = entryId === undefined ? null : uuid(entryId);
    if ((entryId === undefined) !== (expectedVersion === undefined) || (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1))) {
      throw new LedgerError('INVALID_INPUT', 'Entry and expected version must be provided together');
    }
    return this.transaction(actorId, true, async (client) => {
      const { rows: [row] } = await client.query(`WITH total AS (SELECT coalesce(sum(movement),0) AS amount FROM dime.signed_entries),
        payer AS (SELECT handle FROM dime.members WHERE id=$1 AND enabled),
        previous AS (SELECT movement,version FROM dime.signed_entries WHERE id=$2)
        SELECT (SELECT amount::text FROM total) AS before,
          ((SELECT amount FROM total)-coalesce((SELECT movement FROM previous),0)+
            CASE (SELECT handle FROM payer) WHEN 'MemberOne' THEN $3::numeric ELSE -$3::numeric END)::text AS after,
          EXISTS(SELECT 1 FROM payer) AS valid_payer, (SELECT version FROM previous) AS previous_version,
          to_char(clock_timestamp() AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD') AS today`,
      [values.payerId, id, values.amountPaisa]);
      if (!row.valid_payer || values.effectiveDate > row.today) throw new LedgerError('INVALID_INPUT', 'Choose an enabled payer and a date through today');
      if (id && row.previous_version == null) throw new LedgerError('NOT_FOUND', 'Entry not found');
      if (id && row.previous_version !== expectedVersion) throw new LedgerError('STALE_EDIT', 'Entry changed; reload it before saving again');
      return { beforePaisa: row.before, afterPaisa: row.after };
    });
  }

  async monthSummaries(actorId: string): Promise<{ month: string; entryCount: string; openingPaisa: string; closingPaisa: string }[]> {
    return this.transaction(actorId, true, async (client) => {
      const { rows } = await client.query<{ month: string; entryCount: string; openingPaisa: string; closingPaisa: string }>(
        `WITH months AS (SELECT to_char(effective_date,'YYYY-MM') AS month, count(*) AS entries, sum(movement) AS movement
          FROM dime.signed_entries GROUP BY 1)
         SELECT month, entries::text AS "entryCount",
           coalesce(sum(movement) OVER (ORDER BY month ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)::text AS "openingPaisa",
           sum(movement) OVER (ORDER BY month ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)::text AS "closingPaisa"
         FROM months ORDER BY month DESC`);
      return rows;
    });
  }

  async history(actorId: string, entryId: string): Promise<Revision[]> {
    const id = uuid(entryId);
    return this.transaction(actorId, true, async (client) => {
      const { rows } = await client.query<Revision>(
        'SELECT * FROM dime.ledger_revisions WHERE entry_id=$1 ORDER BY revision LIMIT 1001', [id]);
      if (rows.length > 1000) throw new LedgerError('RESULT_LIMIT','This history exceeds the display limit; contact the owner for an export');
      if (rows.length === 0) throw new LedgerError('NOT_FOUND', 'Entry not found');
      return rows;
    });
  }
}
