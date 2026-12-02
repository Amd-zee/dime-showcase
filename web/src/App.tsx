import { memberLabel, workspaceName, positionLabel } from './identity';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDownLeft, ArrowRight, ArrowUpRight, CalendarDays, Check, CheckCheck, ChevronDown, ChevronLeft, ChevronRight, Clock3, Eye, EyeOff, FileText, History, House, Laptop, LoaderCircle, LockKeyhole, LogOut, Plus, RefreshCw, ShieldCheck, Smartphone, Sparkles, UserRound, Wallet, X } from 'lucide-react';
import { api, ApiError, amountToPaisa, dateLabel, editableAmount, money, monthLabel, setSession as setApiSession, uuid,
  type Balance, type DeviceSession, type Entry, type EntryInput, type Member, type MonthSummary, type Revision, type Session, type Statement } from './api';
import { isAndroid, native, nativeNavigation, nativeUnlock, type AndroidScreen, type NativeStatus } from './native';

type View = AndroidScreen['view'];
type Modal = { type: 'report' } | { type: 'entry'; entry: Entry } | null;
type LedgerMember = Member & { enabled: boolean };
interface Data { balance: Balance; members: LedgerMember[]; current: Statement; summaries: MonthSummary[]; recent: Entry[] }
const message = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong. Please try again.';
const viewFromHash = (): View => location.hash === '#statements' ? 'statements' : location.hash === '#account' ? 'account' : 'overview';
function replaceRoute(view: View) {
  history.replaceState(history.state, '', location.pathname + location.search + (view === 'overview' ? '' : `#${view}`));
}
async function restoreAndroidScreen(sessionId: string) {
  const route = await nativeNavigation.restore({ sessionId });
  let modal: Modal = null;
  let warning = '';
  if (route.dialog === 'report') modal = { type: 'report' };
  else if (route.dialog) {
    try {
      const { revisions } = await api<{ revisions: Revision[] }>(`/entries/${route.dialog}/history`);
      const entry = revisions.at(-1)?.after_values;
      if (entry) modal = { type: 'entry', entry };
    } catch (cause) { warning = message(cause); }
  }
  return { view: route.view ?? 'overview', month: route.month ?? '', modal, warning };
}
const initials = (name: string) => name.slice(0, 1).toUpperCase();
function Brand({ large = false }: { large?: boolean }) { return <span className={`brand ${large ? 'brand-large' : ''}`}><img src={`${import.meta.env.BASE_URL}brand/dime-logo.svg`} alt="" /><span>Dime<span className="brand-dot">.</span></span></span>; }
function Spinner() { return <LoaderCircle className="spinner" size={18} aria-hidden="true" />; }
function ErrorMessage({ children, action }: { children: ReactNode; action?: ReactNode }) { return <div className="error-message" role="alert"><span>{children}</span>{action}</div>; }
function Empty({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) { return <div className="empty-state"><span className="empty-icon"><FileText size={25} /></span><h3>{title}</h3><p>{children}</p>{action}</div>; }
function Position({ paisa }: { paisa: string }) { return <>{positionLabel(paisa)}</>; }
function AbsoluteMoney({ paisa }: { paisa: string }) { return <>{money((BigInt(paisa) < 0n ? -BigInt(paisa) : BigInt(paisa)).toString())}</>; }
function VaultPattern() { return <div className="vault-pattern" aria-hidden="true"><i /><i /><i /><i /><i /><i /><span>◆</span></div>; }

export default function App() {
  const [session, updateSession] = useState<Session | null | undefined>(undefined);
  const currentSessionId = useRef<string | undefined>(undefined);
  useLayoutEffect(() => { currentSessionId.current = session?.sessionId; }, [session]);
  const [signOutEpoch, setSignOutEpoch] = useState(0);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const [data, setData] = useState<Data | null>(null);
  const [view, setView] = useState<View>(() => isAndroid ? 'overview' : viewFromHash());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modal, setModal] = useState<Modal>(null);
  const [selectedMonth, setSelectedMonth] = useState('');
  const generation = useRef(0);
  const clearSession = useCallback((reason = '') => {
    ++generation.current;
    setApiSession(null);
    updateSession(null);
    setSignOutEpoch((epoch) => epoch + 1);
    setData(null);
    setModal(null);
    setSelectedMonth('');
    setView('overview');
    history.replaceState(history.state, '', location.pathname + location.search);
    setBusy(false);
    setError('');
    setNotice(reason);
  }, []);
  const sync = useCallback(async () => {
    if (!session) return;
    const currentGeneration = ++generation.current;
    setBusy(true); setError('');
    try {
      const overview = await api<Data>('/overview');
      if (currentGeneration !== generation.current) return;
      setData(overview);
      setSelectedMonth((old) => old || overview.current.month);
    } catch (cause) { if (currentGeneration === generation.current) setError(message(cause)); }
    finally { if (currentGeneration === generation.current) setBusy(false); }
  }, [session]);
  useEffect(() => {
    let active = true;
    const started = generation.current;
    api<Session>('/auth/me').then(async (value) => {
      if (!active || started !== generation.current) return;
      if (isAndroid) {
        const restored = await restoreAndroidScreen(value.sessionId);
        if (!active || started !== generation.current) return;
        setView(restored.view); replaceRoute(restored.view);
        setSelectedMonth(restored.month); setModal(restored.modal);
        if (restored.warning) setNotice(restored.warning);
      }
      setApiSession(value); updateSession(value);
    }).catch(async (cause) => {
      if (!active || started !== generation.current) return;
      const signedOut = cause instanceof ApiError && cause.status === 401;
      if (isAndroid && !signedOut) {
        const status = await native.status().catch(() => null);
        if (!active || started !== generation.current) return;
        // A short relaunch still belongs to this session when the API is temporarily offline.
        if (status?.active) { setError(message(cause)); return; }
      }
      updateSession(null);
      if (!signedOut) setError(message(cause));
    });
    return () => { active = false; };
  }, [bootstrapAttempt]);
  useEffect(() => {
    if (!isAndroid) return;
    let cancelled = false;
    const subscription = native.addListener('locked', () => window.dispatchEvent(new Event('dime:expired')));
    void subscription.then((listener) => { if (cancelled) void listener.remove(); });
    return () => { cancelled = true; void subscription.then((listener) => listener.remove()); };
  }, []);
  useEffect(() => {
    const navigate = () => setView(viewFromHash());
    const expired = () => clearSession('Your session ended. Sign in to continue.');
    window.addEventListener('hashchange', navigate); window.addEventListener('dime:expired', expired);
    return () => { window.removeEventListener('hashchange', navigate); window.removeEventListener('dime:expired', expired); };
  }, [clearSession]);
  useLayoutEffect(() => {
    if (!isAndroid || session === undefined) return;
    const saved = session ? nativeNavigation.save({ sessionId: session.sessionId, view,
      month: selectedMonth, dialog: modal?.type === 'entry' ? modal.entry.id : modal?.type ?? '' }) : nativeNavigation.clear();
    void saved.catch((cause) => setError(message(cause)));
  }, [session, view, selectedMonth, modal]);
  useEffect(() => {
    if (!isAndroid) return;
    const home = () => { setModal(null); setView('overview'); replaceRoute('overview'); window.scrollTo(0, 0); };
    window.addEventListener('dime:home', home);
    return () => window.removeEventListener('dime:home', home);
  }, []);
  useEffect(() => { void sync(); }, [sync]);
  useEffect(() => { if (!notice) return; const timeout = setTimeout(() => setNotice(''), 6000); return () => clearTimeout(timeout); }, [notice]);
  async function logout() {
    const signingOut = session?.sessionId;
    try { await api('/auth/logout', { method: 'POST', body: {} }); if (currentSessionId.current === signingOut) clearSession(); }
    catch (cause) { if (currentSessionId.current === signingOut) setError(message(cause)); }
  }
  function navigate(next: View) {
    setView(next);
    if (isAndroid) replaceRoute(next);
    else location.hash = next === 'overview' ? '' : next;
  }
  const androidLink = (next: View) => isAndroid ? (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    navigate(next);
  } : undefined;
  const report = () => setModal({ type: 'report' });
  if (session === undefined) return <div className="boot"><Brand large />{error
    ? <ErrorMessage action={<button className="button secondary" onClick={() => { setError(''); setBootstrapAttempt((value) => value + 1); }}>Try again</button>}>{error}</ErrorMessage>
    : <><Spinner /><p>Opening your ledger…</p></>}</div>;
  if (!session) return <Login key={signOutEpoch} initialError={error || notice} onLogin={(value) => { setApiSession(value); updateSession(value); setError(''); setNotice(''); }} />;
  const title = view === 'overview' ? 'Overview' : view === 'statements' ? 'Statements' : 'Account and security';
  const nav = [{ view: 'overview' as const, label: 'Overview', icon: House }, { view: 'statements' as const, label: 'Statements', icon: FileText }, { view: 'account' as const, label: 'Account', icon: UserRound }];
  return <div className="app-shell">
    <a className="skip-link" href="#main-content" onClick={isAndroid ? (event) => {
      event.preventDefault(); document.getElementById('main-content')?.focus();
    } : undefined}>Skip to content</a>
    <aside className="sidebar">
      <a className="brand-link" href="#" onClick={androidLink('overview')} aria-label="Dime overview"><Brand /></a>
      <div className="sidebar-label">YOUR WORKSPACE</div>
      <nav aria-label="Main navigation">{nav.map(({ view: next, label, icon: Icon }) => <a key={next} href={next === 'overview' ? '#' : `#${next}`} onClick={androidLink(next)} className={view === next ? 'nav-item active' : 'nav-item'} aria-current={view === next ? 'page' : undefined}><Icon size={19} />{label}{view === next && <span className="nav-indicator" />}</a>)}</nav>
      <div className="shared-note"><span className="mini-avatars"><i>{initials(memberLabel('MemberOne'))}</i><i>{initials(memberLabel('MemberTwo'))}</i></span><strong>One ledger. Two people.</strong><span>{workspaceName}</span><span className="private-badge"><LockKeyhole size={11} /> Private workspace</span></div>
      <div className="sidebar-bottom"><button className="profile-button" onClick={() => navigate('account')}><span className="avatar">{initials(memberLabel(session.member.handle))}</span><span><strong>{memberLabel(session.member.handle)}</strong><small>Your account</small></span><ChevronRight size={16} /></button><button className="text-button signout" onClick={() => void logout()}><LogOut size={16} />Sign out</button></div>
    </aside>
    <header className="mobile-header"><a href="#" onClick={androidLink('overview')} aria-label="Dime overview"><Brand /></a><button className="avatar" onClick={() => navigate('account')} aria-label="Open your account">{initials(memberLabel(session.member.handle))}</button></header>
    <div className="workspace">
      <header className="workspace-bar"><span><span className="desktop-only">Workspace <ChevronRight size={12} /> </span>{title}</span><button className="sync-button" onClick={() => void sync()} disabled={busy} aria-label="Refresh ledger"><span className="status-dot" />{busy ? 'Refreshing…' : error ? 'Refresh needed' : 'Ledger synced'}<RefreshCw size={13} className={busy ? 'spinner' : ''} /></button></header>
      <main id="main-content" className="main-content" tabIndex={-1}>
        <div className="page-heading">
          <div>
            {view !== 'overview' && <p className="eyebrow">MEMBER_ONE & MEMBER_TWO’S SHARED LEDGER</p>}
            <h1>{title}</h1>
            {view !== 'overview' && <p>{view === 'statements' ? 'Every month, every entry. All accounted for.' : 'Your access. Your peace of mind.'}</p>}
          </div>
          {view === 'statements' && <button className="button primary desktop-report" onClick={report} disabled={!data}><Plus size={17} />Report transaction</button>}
        </div>
        {error && <ErrorMessage action={<button className="text-button" onClick={() => void sync()}>Try again</button>}>{error}</ErrorMessage>}
        {!data ? <div className="loading-panel surface"><Spinner /><p>Loading your ledger…</p></div> : view === 'overview' ? <Overview data={data} report={report} openEntry={(entry) => setModal({ type: 'entry', entry })} openStatement={(month) => { setSelectedMonth(month); navigate('statements'); }} /> : view === 'statements' ? <Statements data={data} month={selectedMonth || data.current.month} changeMonth={setSelectedMonth} openEntry={(entry) => setModal({ type: 'entry', entry })} report={report} /> : <Account session={session} onLogout={logout} />}
      </main>
    </div>
    <nav className="bottom-nav" aria-label="Mobile navigation">{nav.map(({ view: next, label, icon: Icon }) => <a key={next} href={next === 'overview' ? '#' : `#${next}`} onClick={androidLink(next)} className={view === next ? 'active' : ''} aria-current={view === next ? 'page' : undefined}><Icon size={20} /><span>{label}</span></a>)}</nav>
    {notice && <div className="toast" role="status"><CheckCheck size={18} />{notice}<button aria-label="Dismiss notification" onClick={() => setNotice('')}><X size={16} /></button></div>}
    {modal && data && <EntryDialog session={session} members={data.members} balance={data.balance} entry={modal.type === 'entry' ? modal.entry : undefined} close={() => setModal(null)} onSaved={async (entry) => { setModal(null); setSelectedMonth(entry.effective_date.slice(0, 7)); await sync(); setNotice(entry.version === 1 ? 'Transaction recorded.' : 'Changes saved.'); }} />}
  </div>;
}

function Login({ onLogin, initialError }: { onLogin: (session: Session) => void; initialError: string }) {
  const [username, setUsername] = useState('MemberOne'); const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [help, setHelp] = useState(false);
  const [biometric, setBiometric] = useState<NativeStatus | null>(null);
  useLayoutEffect(() => {
    if (isAndroid) void native.signedOutScreenReady();
  }, []);
  useEffect(() => { if (isAndroid) void native.status().then(setBiometric).catch(() => setBiometric(null)); }, []);
  async function unlock() {
    setBusy(true); setError('');
    try { onLogin(await nativeUnlock()); }
    catch (cause) { setError(message(cause)); if (isAndroid) void native.status().then(setBiometric); }
    finally { setBusy(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try { onLogin(await api<Session>('/auth/login', { method: 'POST', body: { username, password, clientType: 'web' } })); }
    catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  return <div className="login-page"><header className="login-header"><Brand /><span><LockKeyhole size={13} />Your private ledger</span></header><main className="login-layout">
    <section className="login-art"><span className="eyebrow">THE EMERALD VAULT</span><div className="login-emblem"><VaultPattern /><img src={`${import.meta.env.BASE_URL}brand/dime-logo.svg`} alt="Dime Emerald Vault mark" /></div><div><h1>A little clarity.<br /><em>A perfect balance.</em></h1><p>A shared ledger for two people.<br />Keep track. Stay in balance.</p></div></section>
    <section className="login-form-panel"><div className="mobile-login-brand"><Brand large /></div><span className="eyebrow">WELCOME BACK</span><h2>Sign in to your ledger.</h2><p className="muted">Your shared finances, thoughtfully kept.</p>
      {(error || initialError) && <ErrorMessage>{error || initialError}</ErrorMessage>}
      <form onSubmit={(event) => void submit(event)}><label htmlFor="username">Username</label><div className="input-icon"><UserRound size={17} /><select id="username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username"><option value="MemberOne">{memberLabel('MemberOne')}</option><option value="MemberTwo">{memberLabel('MemberTwo')}</option></select><ChevronDown size={15} /></div>
        <label htmlFor="password">Password</label><div className="password-input"><LockKeyhole size={17} /><input id="password" type={showPassword ? 'text' : 'password'} value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required placeholder="Enter your password" /><button type="button" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button></div>
        <button className="button primary login-submit" disabled={busy}>{busy ? <Spinner /> : <>Sign in<ArrowRight size={17} /></>}</button></form>
      {isAndroid && biometric?.enabled && <button className="button secondary biometric-unlock" disabled={busy} onClick={() => void unlock()}><ShieldCheck size={18} />Sign in with fingerprint</button>}
      {isAndroid && <button className="text-button" onClick={() => document.getElementById("password")?.focus()}>Use password</button>}
      {isAndroid && <p className="native-signin-note">Password sign-in is always available. You can enable fingerprint unlock after signing in.</p>}
      <button className="text-button login-help" onClick={() => setHelp(!help)}>Need help signing in?</button>{help && <p className="help-copy" role="status">Ask the account owner to reset your password and revoke old sessions. Your ledger history stays safe.</p>}
    </section></main></div>;
}

function Overview({ data, report, openEntry, openStatement }: { data: Data; report: () => void; openEntry: (entry: Entry) => void; openStatement: (month: string) => void }) {
  const { balance, current, recent } = data;
  return <><div className="overview-grid">
      <section className="balance-card surface" aria-labelledby="overview-position">
        <div className="position-heading">
          <p>Current balance</p>
          <h2 id="overview-position"><Position paisa={balance.balancePaisa} /></h2>
          <VaultPattern />
        </div>
        <div className={`hero-amount ${balance.balancePaisa.length > 12 ? 'long-amount' : ''}`}>
          <span>PKR</span><strong><AbsoluteMoney paisa={balance.balancePaisa} /></strong>
        </div>
        <p className="balance-date"><CalendarDays size={16} aria-hidden="true" />As of {dateLabel(balance.effectiveDate ?? balance.asOfDate)}</p>
        <div className="position-action">
          <button className="button primary" onClick={report}><Plus size={18} aria-hidden="true" />Report transaction</button>
        </div>
      </section>
      <section className="activity-card surface"><div className="section-title"><h2>Recent activity</h2><span className="small-icon"><Clock3 size={17} /></span></div>{recent.length ? <div className="activity-list">{recent.map((entry) => <button className="activity-row" key={entry.id} onClick={() => openEntry(entry)}><span className={`movement-icon ${entry.payer === 'MemberOne' ? 'jade' : 'brass'}`}>{entry.payer === 'MemberOne' ? <ArrowUpRight size={18} /> : <ArrowDownLeft size={18} />}</span><span className="activity-description"><strong>{entry.description}</strong><small>{dateLabel(entry.effective_date, { day: 'numeric', month: 'short' })}<i />{memberLabel(entry.payer ?? '')} paid</small></span><span className="activity-amount">PKR {money(entry.amount_paisa)}<ChevronRight size={13} /></span></button>)}</div> : <Empty title="A fresh start">Your first transaction starts the story.</Empty>}<button className="text-button all-activity" onClick={() => openStatement(recent[0]?.effective_date.slice(0, 7) ?? current.month)}>View statements<ArrowRight size={14} /></button></section></div>
    <section className="statement-banner surface"><span className="statement-icon"><FileText size={23} /></span><div className="statement-banner-title"><p className="eyebrow">THIS MONTH, AT A GLANCE</p><h2>{monthLabel(current.month)}</h2><span>{current.entries.length} {current.entries.length === 1 ? 'transaction' : 'transactions'}</span></div><div className="banner-balance"><span>Opening balance</span><strong>PKR <AbsoluteMoney paisa={current.openingPaisa} /></strong></div><div className="banner-balance"><span>Closing balance</span><strong>PKR <AbsoluteMoney paisa={current.closingPaisa} /></strong></div><button className="button secondary" onClick={() => openStatement(current.month)}>View statement<ArrowRight size={16} /></button></section>
    </>;
}

function Statements({ data, month, changeMonth, openEntry, report }: { data: Data; month: string; changeMonth: (month: string) => void; openEntry: (entry: Entry) => void; report: () => void }) {
  const [statement, setStatement] = useState<Statement | null>(null); const [error, setError] = useState('');
  useEffect(() => { let active = true; setStatement(null); setError(''); api<Statement>(`/statements/${month}`).then((result) => { if (active) setStatement(result); }).catch((cause) => { if (active) setError(message(cause)); }); return () => { active = false; }; }, [month, data]);
  const yearGroups = [...new Set(data.summaries.map((row) => row.month.slice(0, 4)))];
  function shiftMonth(delta: number) { const value = new Date(`${month}-15T12:00:00Z`); value.setUTCMonth(value.getUTCMonth() + delta); changeMonth(value.toISOString().slice(0, 7)); }
  return <div className="statements-layout"><aside className="month-sidebar surface"><p className="eyebrow">YOUR STATEMENTS</p>{yearGroups.map((year) => <div className="year-group" key={year}><h2>{year}</h2>{data.summaries.filter((row) => row.month.startsWith(year)).map((row) => <button className={row.month === month ? 'month-link selected' : 'month-link'} key={row.month} onClick={() => changeMonth(row.month)}>{monthLabel(row.month).replace(` ${year}`, '')}<span>{row.entryCount}</span></button>)}</div>)}{yearGroups.length === 0 && <p className="muted">Your recorded months will appear here.</p>}<label htmlFor="month-picker"><CalendarDays size={15} />Jump to month</label><input type="month" id="month-picker" value={month} min="0001-01" max="9999-12" onChange={(event) => { if (/^\d{4}-(0[1-9]|1[0-2])$/.test(event.target.value)) changeMonth(event.target.value); }} /></aside>
    <section className="statement-detail surface"><header className="statement-heading"><div><p className="eyebrow">MONTHLY STATEMENT</p><h2>{monthLabel(month)}</h2></div><div className="month-stepper"><button aria-label="Previous month" onClick={() => shiftMonth(-1)} disabled={month === '0001-01'}><ChevronLeft size={18} /></button><button aria-label="Next month" onClick={() => shiftMonth(1)} disabled={month === '9999-12'}><ChevronRight size={18} /></button></div></header>
      {error ? <ErrorMessage>{error}</ErrorMessage> : !statement ? <div className="loading-panel"><Spinner /><p>Loading statement…</p></div> : <><div className="statement-totals">{[{ label: 'OPENING BALANCE', value: statement.openingPaisa }, { label: 'CLOSING BALANCE', value: statement.closingPaisa }].map(({ label, value }) => <div key={label}><span className="eyebrow">{label}</span><strong>PKR <AbsoluteMoney paisa={value} /></strong><span><Position paisa={value} /></span></div>)}</div>
        <div className="transactions-heading"><h3>Transactions</h3><span>{statement.entries.length} {statement.entries.length === 1 ? 'entry' : 'entries'}</span></div>{statement.entries.length ? <div className="entry-table"><div className="entry-table-head"><span>Date / Description</span><span>Payer / Reporter</span><span>Amount owed</span><span>Running balance</span><span /></div>{statement.entries.map((entry) => <article className="entry-row" key={entry.id}><div className="entry-description"><small>{dateLabel(entry.effective_date, { day: 'numeric', month: 'short' })}</small><strong>{entry.description}</strong></div><div className="entry-people"><span>{memberLabel(entry.payer ?? '')} paid</span><small>Reported by {memberLabel(entry.reporter ?? '')}</small></div><div className="entry-amount">PKR {money(entry.amount_paisa)}</div><div className="entry-running"><small className="mobile-only">Running balance</small><strong>PKR {money(entry.running_balance_paisa!)}</strong></div><button className="entry-view" onClick={() => openEntry(entry)} aria-label={`View transaction: ${entry.description}`}><span>View entry</span><ArrowUpRight size={16} /></button></article>)}</div> : <Empty title="A quiet month. All in balance." action={<button className="button secondary" onClick={report}><Plus size={16} />Report transaction</button>}>No transactions in {monthLabel(month)}. Your opening balance carries through unchanged.</Empty>}
        </>}
    </section></div>;
}

function Account({ session, onLogout }: { session: Session; onLogout: () => Promise<void> }) {
  const [devices, setDevices] = useState<{id:string;label:string}[]>([]);
  const [sessions, setSessions] = useState<DeviceSession[]>([]); const [loading, setLoading] = useState(true); const [error, setError] = useState(''); const [revoking, setRevoking] = useState('');
  const load = useCallback(async () => { setLoading(true); try { setDevices((await api<{devices:{id:string;label:string}[]}>("/auth/devices")).devices); setSessions((await api<{ sessions: DeviceSession[] }>('/auth/sessions')).sessions); } catch (cause) { setError(message(cause)); } finally { setLoading(false); } }, []);
  useEffect(() => { void load(); }, [load]);
  async function revoke(id: string) { setRevoking(id); setError(''); try { await api(`/auth/sessions/${id}`, { method: 'DELETE' }); await load(); } catch (cause) { setError(message(cause)); } finally { setRevoking(''); } }
  return <div className="account-layout"><section className="account-profile surface"><span className="profile-avatar">{initials(memberLabel(session.member.handle))}</span><p className="eyebrow">YOUR DIME ACCOUNT</p><h2>{memberLabel(session.member.handle)}</h2><p>One half of a balanced partnership.</p><span className="private-badge"><LockKeyhole size={12} />Private member</span><div className="profile-details"><span>Workspace<strong>{workspaceName}</strong></span><span>Sign-in method<strong>Password</strong></span></div><button className="button secondary" onClick={() => void onLogout()}><LogOut size={16} />Sign out</button></section>
    <div className="security-sections">{isAndroid && <BiometricSettings />}<section className="surface security-card"><div className="section-title"><h2>Active sessions</h2><ShieldCheck size={19} /></div><p className="muted">You’re in control of where you’re signed in.</p>{error && <ErrorMessage>{error}</ErrorMessage>}{loading ? <div className="loading-panel"><Spinner /></div> : sessions.map((device) => <div className="device-row" key={device.id}><span className="device-icon">{device.client_type === 'android' ? <Smartphone size={21} /> : <Laptop size={21} />}</span><div><strong>{device.id === session.sessionId ? (isAndroid ? 'This Android device' : 'This browser') : device.client_type === 'android' ? 'Android device' : 'Another browser'}</strong><span>{device.id === session.sessionId ? 'Current session' : `Signed in ${dateLabel(device.created_at)}`}</span><small>Expires {dateLabel(device.expires_at)}</small></div>{device.id === session.sessionId ? <span className="current-session"><span className="status-dot" />Active</span> : <button className="button secondary small" disabled={!!revoking} onClick={() => void revoke(device.id)}>{revoking === device.id ? <Spinner /> : 'Revoke'}</button>}</div>)}</section>
      <section className="surface security-card"><div className="section-title"><h2>Fingerprint devices</h2></div>{devices.length === 0 ? <p>No devices enrolled</p> : devices.map(device => <div className="device-row" key={device.id}><strong>{device.label}</strong><button className="button secondary" onClick={async () => { try { await api("/auth/devices/"+device.id,{method:"DELETE"}); await load(); } catch(cause) { setError(message(cause)); } }}>Remove device access</button></div>)}</section>
      <section className="surface security-card"><div className="section-title"><h2>Password sign-in</h2><LockKeyhole size={19} /></div><p>Your account is protected with a password. For help resetting access, contact the account owner.</p></section></div></div>;
}

function BiometricSettings() {
  const [status, setStatus] = useState<NativeStatus | null>(null); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { void native.status().then(setStatus).catch((cause) => setError(message(cause))); }, []);
  async function toggle() {
    setBusy(true); setError('');
    try { if (status?.enabled) await native.disableBiometric(); else await native.enableBiometric(); setStatus(await native.status()); }
    catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  return <section className="surface security-card"><div className="section-title"><h2>Fingerprint unlock</h2><ShieldCheck size={19} /></div>
    <p>Opt in after password sign-in. Android protects this device’s session with a biometric-required Keystore key. Your password stays available as a fallback.</p>
    {error && <ErrorMessage>{error}</ErrorMessage>}
    {status && !status.available && <p className="muted">Enroll a strong fingerprint in Android settings to enable unlock.</p>}
    <div className="biometric-actions"><button className="button secondary" onClick={() => void toggle()} disabled={busy || !status || (!status.available && !status.enabled)}>{busy ? <Spinner /> : status?.enabled ? 'Disable fingerprint on this device' : 'Enable fingerprint sign-in'}</button>
    <button className="text-button" onClick={() => void native.lock()}>Lock Dime</button></div>
  </section>;
}

function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const reference = useRef<HTMLDialogElement>(null); const id = useId();
  useEffect(() => { const dialog = reference.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={reference} className="entry-dialog" aria-labelledby={id} onCancel={(event) => { event.preventDefault(); if (isAndroid) window.dispatchEvent(new Event('dime:home')); else close(); }}><header className="dialog-header"><div><span className="eyebrow">YOUR SHARED LEDGER</span><h2 id={id}>{title}</h2></div><button className="icon-button" onClick={close} aria-label="Close transaction"><X size={20} /></button></header>{children}</dialog>;
}

function EntryDialog({ session, members, balance, entry, close, onSaved }: { session: Session; members: LedgerMember[]; balance: Balance; entry?: Entry; close: () => void; onSaved: (entry: Entry) => Promise<void> }) {
  const [current, setCurrent] = useState(entry); const [payer, setPayer] = useState(entry?.payer_id ?? session.member.id);
  const [date, setDate] = useState(entry?.effective_date ?? balance.asOfDate); const [amount, setAmount] = useState(entry ? editableAmount(entry.amount_paisa) : '');
  const [description, setDescription] = useState(entry?.description ?? ''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ beforePaisa: string; afterPaisa: string } | null>(null); const [confirmed, setConfirmed] = useState(false);
  const [history, setHistory] = useState<Revision[]>([]); const [historyError, setHistoryError] = useState(''); const [stale, setStale] = useState(false);
  const pending = useRef<{ payload: string; key: string } | null>(null);
  const person = (id: string) => memberLabel(members.find((member) => member.id === id)?.handle ?? 'Member');
  const changedImpact = current && (date !== current.effective_date || payer !== current.payer_id);
  const loadHistory = useCallback(async () => { if (!entry) return; try { setHistory((await api<{ revisions: Revision[] }>(`/entries/${entry.id}/history`)).revisions); setHistoryError(''); } catch (cause) { setHistoryError(message(cause)); } }, [entry]);
  useEffect(() => { void loadHistory(); }, [loadHistory]);
  function change(action: () => void) { action(); setPreview(null); setConfirmed(false); setError(''); }
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      if (date > balance.asOfDate) throw new Error('Choose a date through today in Asia/Karachi.');
      const input: EntryInput = { effectiveDate: date, payerId: payer, amountPaisa: amountToPaisa(amount), description: description.trim() };
      if (!preview) {
        setPreview(await api('/entries/preview', { method: 'POST', body: { ...input, ...(current ? { entryId: current.id, expectedVersion: current.version } : {}) } }));
      } else {
        if (changedImpact && !confirmed) throw new Error('Please confirm the date or payer change before saving.');
        const body = { ...input, ...(current ? { expectedVersion: current.version } : {}) };
        const payload = JSON.stringify(body);
        if (pending.current?.payload !== payload) pending.current = { payload, key: uuid() };
        const saved = await api<Entry>(current ? `/entries/${current.id}` : '/entries', { method: current ? 'PUT' : 'POST', body, key: pending.current.key });
        await onSaved(saved);
      }
    } catch (cause) { setError(message(cause)); if (cause instanceof ApiError && cause.code === 'STALE_EDIT') setStale(true); }
    finally { setBusy(false); }
  }
  async function reviewLatest() {
    if (!current) return; setBusy(true); setError('');
    try { const result = await api<{ revisions: Revision[] }>(`/entries/${current.id}/history`); const latest = result.revisions.at(-1)!.after_values;
      setCurrent(latest); setPayer(latest.payer_id); setDate(latest.effective_date); setAmount(editableAmount(latest.amount_paisa)); setDescription(latest.description);
      setHistory(result.revisions); setStale(false); setPreview(null); setConfirmed(false); pending.current = null;
    } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  return <Dialog title={current ? 'Edit transaction' : 'Report transaction'} close={() => { if (!busy) close(); }}><div className="dialog-layout"><form className="transaction-form" onSubmit={(event) => void submit(event)}>
    <p className="form-intro">{current ? <>Originally reported by <strong>{person(current.reporter_id)}</strong> · Version {current.version}</> : 'Choose who paid and enter the full amount owed.'}</p>
    <fieldset className="payer-fieldset" disabled={busy}><legend>Who paid?</legend><div className="payer-options">{members.map((member) => <button type="button" key={member.id} disabled={!member.enabled} className={payer === member.id ? 'payer-option selected' : 'payer-option'} aria-label={memberLabel(member.handle)} aria-pressed={payer === member.id} onClick={() => change(() => setPayer(member.id))}><span className="avatar small-avatar" aria-hidden="true">{initials(memberLabel(member.handle))}</span>{memberLabel(member.handle)}{payer === member.id && <Check size={16} />}</button>)}</div></fieldset>
    <label htmlFor="transaction-date">Transaction date</label><div className="input-icon"><CalendarDays size={17} /><input id="transaction-date" type="date" min="0001-01-01" max={balance.asOfDate} value={date} onChange={(event) => change(() => setDate(event.target.value))} required disabled={busy} /></div><span className="field-hint">Any date through today · Asia/Karachi</span>
    <label htmlFor="amount">Amount owed</label><div className="amount-input"><span>PKR</span><input id="amount" inputMode="decimal" type="text" value={amount} onChange={(event) => change(() => setAmount(event.target.value))} placeholder="0.00" required pattern="[0-9]+([.][0-9]{1,2})?" maxLength={24} disabled={busy} /></div>
    <label htmlFor="description">Description</label><textarea id="description" value={description} onChange={(event) => change(() => setDescription(event.target.value))} placeholder="What was this for?" required maxLength={1000} rows={3} disabled={busy} />
    {preview && <div className="review-summary"><span className="eyebrow"><CheckCheck size={14} />READY TO SAVE</span><p><strong>{person(payer)}</strong> paid <strong>PKR {money(amountToPaisa(amount))}</strong> on {dateLabel(date)}.</p><p>{description}</p>{changedImpact && <label className="confirmation"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />I’ve reviewed the date or payer change.</label>}</div>}
    {error && <ErrorMessage action={stale ? <button type="button" className="button secondary" onClick={() => void reviewLatest()} disabled={busy}>Review latest</button> : undefined}>{stale ? 'This entry changed while you were editing. Review the latest values before saving.' : error}</ErrorMessage>}
    <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={close}>Cancel</button><button className="button primary" disabled={busy || stale || (!!changedImpact && !!preview && !confirmed)}>{busy ? <Spinner /> : preview ? <><Check size={17} />{current ? 'Save changes' : 'Save transaction'}</> : <>Review transaction<ArrowRight size={17} /></>}</button></div>
    {!current && <span className="save-note"><ShieldCheck size={13} />This entry will be reported by {memberLabel(session.member.handle)}.</span>}
  </form><aside className="transaction-aside"><section className="preview-card"><span className="eyebrow">BALANCE PREVIEW</span><span className="preview-icon"><Wallet size={23} /></span><h3>{preview ? 'A clear picture, before you save.' : 'Every entry finds its balance.'}</h3><div className="preview-position"><span>Current position</span><strong>PKR <AbsoluteMoney paisa={preview?.beforePaisa ?? balance.balancePaisa} /></strong><small><Position paisa={preview?.beforePaisa ?? balance.balancePaisa} /></small></div>{preview && <><ArrowDownLeft className="preview-arrow" size={18} /><div className="preview-position after"><span>If saved now</span><strong>PKR <AbsoluteMoney paisa={preview.afterPaisa} /></strong><small><Position paisa={preview.afterPaisa} /></small></div></>}<p>For a repayment, choose the person who sent the money as the payer.</p></section>
    {current && <section className="history-section"><div className="section-title"><h3><History size={16} />Edit history</h3><span>{history.length}</span></div>{historyError ? <ErrorMessage action={<button className="text-button" onClick={() => void loadHistory()}>Try again</button>}>{historyError}</ErrorMessage> : history.length === 0 ? <p className="muted">Loading history…</p> : <ol className="history-timeline">{history.toReversed().map((revision) => <li key={revision.revision}><span className="timeline-dot" /><strong>{person(revision.editor_id)} {revision.before_values ? 'edited this transaction' : 'reported this transaction'}</strong><time>{dateLabel(revision.edited_at, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })}</time>{revision.before_values ? <div className="change-list">{revision.changed_fields.includes('amount_paisa') && <p>Amount: PKR {money(revision.before_values.amount_paisa)} <ArrowRight size={12} /> PKR {money(revision.after_values.amount_paisa)}</p>}{revision.changed_fields.includes('effective_date') && <p>Date: {dateLabel(revision.before_values.effective_date)} <ArrowRight size={12} /> {dateLabel(revision.after_values.effective_date)}</p>}{revision.changed_fields.includes('payer_id') && <p>Payer: {person(revision.before_values.payer_id)} <ArrowRight size={12} /> {person(revision.after_values.payer_id)}</p>}{revision.changed_fields.includes('description') && <p>Description: “{revision.before_values.description}” <ArrowRight size={12} /> “{revision.after_values.description}”</p>}{revision.changed_fields.length === 0 && <p>Saved without changes.</p>}</div> : <p>PKR {money(revision.after_values.amount_paisa)} · {person(revision.after_values.payer_id)} paid</p>}</li>)}</ol>}</section>}
  </aside></div></Dialog>;
}
