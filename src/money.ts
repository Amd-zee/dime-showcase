const MAX_PAISA = 9223372036854775807n;

export function parsePkr(value: string): string {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(value)) {
    throw new Error('Amount must be a positive PKR decimal with at most two decimal places');
  }
  const [whole = '', fraction = ''] = value.split('.');
  return validatePaisa((BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))).toString());
}

export function validatePaisa(value: string): string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > MAX_PAISA) {
    throw new Error('amountPaisa must be a positive decimal integer string within Postgres bigint range');
  }
  return value;
}

export function formatPkr(paisa: string): string {
  const value = BigInt(paisa);
  const absolute = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, '0')}`;
}
