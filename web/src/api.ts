import { isAndroid, native } from './native';

export interface Member { id: string; handle: 'MemberOne' | 'MemberTwo'; display_name: string }
export interface Session { member: Member; sessionId: string; expiresAt: string; csrfToken: string }
export interface Balance { balancePaisa: string; effectiveDate: string | null; asOfDate: string; currency: string; verdict: string }
export interface Entry {
  id: string; sequence: string; effective_date: string; payer_id: string; amount_paisa: string;
  description: string; reporter_id: string; created_at: string; updated_at: string; version: number;
  payer?: string; reporter?: string; movement_paisa?: string; running_balance_paisa?: string;
}
export interface Statement { month: string; openingPaisa: string; closingPaisa: string; entries: Entry[] }
export interface Revision { revision: number; editor_id: string; edited_at: string; changed_fields: string[]; before_values: Entry | null; after_values: Entry }
export interface DeviceSession { id: string; client_type: string; created_at: string; expires_at: string }
export interface MonthSummary { month: string; entryCount: string; openingPaisa: string; closingPaisa: string }
export interface EntryInput { effectiveDate: string; payerId: string; amountPaisa: string; description: string }
export class ApiError extends Error {
  constructor(public code: string, message: string, public status: number) { super(message); }
}
let csrfToken = '';
let generation = 0;
export function setSession(session: Session | null) { generation++; csrfToken = session?.csrfToken ?? ''; }
export async function api<T>(path: string, options: { method?: string; body?: unknown; key?: string; signal?: AbortSignal } = {}): Promise<T> {
  const started = generation;
  const checkSession = () => {
    if (started !== generation) throw new ApiError('STALE_REQUEST', 'The session changed.', 409);
  };
  if (isAndroid) {
    try {
      const response = path === '/auth/login'
        ? await native.signIn(options.body as { username: string; password: string })
        : await native.request({ path, method: options.method ?? 'GET', ...(options.body !== undefined ? { body: options.body } : {}), ...(options.key ? { key: options.key } : {}) });
      checkSession();
      if (response.status >= 400) {
        const result = response.data as { error?: { code?: string; message?: string } };
        if (response.status === 401 && path !== '/auth/login' && path !== '/auth/me') window.dispatchEvent(new Event('dime:expired'));
        throw new ApiError(result.error?.code ?? 'REQUEST_FAILED', result.error?.message ?? 'Request could not be completed.', response.status);
      }
      return (response.status === 204 ? undefined : response.data) as T;
    } catch (error) {
      if (started === generation && (error as { code?: string }).code === 'SESSION_LOCKED') window.dispatchEvent(new Event('dime:expired'));
      throw error;
    }
  }
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = csrfToken;
  if (options.key) headers['Idempotency-Key'] = options.key;
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, { method: options.method ?? 'GET', credentials: 'same-origin', headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}), signal: options.signal });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError('NETWORK_ERROR', 'We couldn’t reach Dime. Check your connection and try again.', 0);
  }
  checkSession();
  if (response.status === 204) return undefined as T;
  const result = await response.json();
  checkSession();
  if (!response.ok) {
    if (response.status === 401 && path !== '/auth/login' && path !== '/auth/me') window.dispatchEvent(new Event('dime:expired'));
    throw new ApiError(result.error?.code ?? 'REQUEST_FAILED', result.error?.message ?? 'Something went wrong. Please try again.', response.status);
  }
  return result as T;
}
export {uuid, money, amountToPaisa, editableAmount, dateLabel, monthLabel} from './format';
