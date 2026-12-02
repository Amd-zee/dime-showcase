export const uuid = () => crypto.randomUUID();
// Formatting only: all balances and running totals come from the API.
export function money(paisa: string, decimals = true): string {
  const value = BigInt(paisa); const absolute = value < 0n ? -value : value;
  const whole = (absolute / 100n).toLocaleString('en-PK');
  return `${value < 0n ? '−' : ''}${whole}${decimals ? `.${(absolute % 100n).toString().padStart(2, '0')}` : ''}`;
}
export function amountToPaisa(value: string): string {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error('Enter a PKR amount with at most two decimal places.');
  const [whole = '0', fraction = ''] = value.split('.');
  const result = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (result <= 0n || result > 9223372036854775807n) throw new Error('Enter a positive amount within the supported range.');
  return result.toString();
}
export function editableAmount(paisa: string): string { const value = BigInt(paisa); return `${value / 100n}.${(value % 100n).toString().padStart(2, '0')}`; }
export function dateLabel(value: string, options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }) {
  return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'Asia/Karachi' }).format(new Date(value.length === 10 ? `${value}T12:00:00+05:00` : value));
}
export function monthLabel(month: string) { return dateLabel(`${month}-01`, { month: 'long', year: 'numeric' }); }
