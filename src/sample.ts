import type { Pool } from 'pg';
import { Ledger } from './ledger.js';

export const MEMBER_ONE = '11111111-1111-4111-8111-111111111111';
export const MEMBER_TWO = '22222222-2222-4222-8222-222222222222';

/** Fake identities only. Production identities are provisioned separately by the owner. */
export async function seedMembers(pool: Pool): Promise<void> {
  await pool.query(`INSERT INTO dime.members(id, handle, display_name) VALUES
    ($1,'MemberOne','MemberOne (sample)'), ($2,'MemberTwo','MemberTwo (sample)') ON CONFLICT DO NOTHING`, [MEMBER_ONE, MEMBER_TWO]);
}

export async function seedSample(pool: Pool): Promise<void> {
  await seedMembers(pool);
  const ledger = new Ledger(pool);
  await ledger.createEntry(MEMBER_ONE, '10000000-0000-4000-8000-000000000001', {
    effectiveDate: '2023-12-20', payerId: MEMBER_ONE, amountPaisa: '100000', description: 'Sample amount owed',
  });
  await ledger.createEntry(MEMBER_TWO, '10000000-0000-4000-8000-000000000002', {
    effectiveDate: '2023-12-10', payerId: MEMBER_TWO, amountPaisa: '30000', description: 'Sample backdate',
  });
  await ledger.createEntry(MEMBER_ONE, '10000000-0000-4000-8000-000000000003', {
    effectiveDate: '2024-02-05', payerId: MEMBER_TWO, amountPaisa: '20000', description: 'Sample repayment',
  });
}
