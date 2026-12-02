import { _android } from 'playwright';
import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { seedMembers, MEMBER_ONE } from '../dist/src/sample.js';
import { androidTestPort, fixtureOwner, LOCAL_ACCOUNTS, LOCAL_AUTH_URL } from '../dist/scripts/local-auth.js';
import { AuthService, SupabasePasswordVerifier, MEMBER_AUTH_POLICY } from '../dist/src/auth.js';
import { createApp } from '../dist/src/app.js';
import { Ledger } from '../dist/src/ledger.js';

const results = [];
const adb = process.env.ANDROID_HOME ? `${process.env.ANDROID_HOME}/platform-tools/${process.platform === 'win32' ? 'adb.exe' : 'adb'}` : 'adb';
const devices = await _android.devices();
const device = devices.find((item) => item.serial().startsWith('emulator-') && (!process.env.ANDROID_SERIAL || item.serial() === process.env.ANDROID_SERIAL));
if (!device) throw new Error('No emulator is available. Physical phones are intentionally not selected by this test.');
const serial = device.serial();
const shell = (...args) => execFileSync(adb, ['-s', serial, ...args], { encoding: 'utf8', timeout: 30000, windowsHide: true });
const pool = new pg.Pool({ connectionString: `${fixtureOwner}/dime_android_test` });
const check = async (name, action) => { await action(); results.push({ name, status: 'passed' }); console.log(`PASS ${name}`); };
let page;
let webViewPid;
// This API-37 emulator drops injected mouse taps under its System UI overlay.
// Drive the real WebView DOM controls; native transport and API responses remain unmocked.
const activity = 'app.dime.ledger/.MainActivity';
const startActivity = 'am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ' + activity;
async function stopProcess() {
  // Use Playwright's asynchronous shell so it refreshes its WebView PID cache after restart.
  // Synchronous adb install/start can otherwise leave a stale, dead CDP target in that cache.
  await device.shell('am force-stop app.dime.ledger');
  await expect.poll(() => device.webViews().filter((view) => view.pkg() === 'app.dime.ledger').length, { timeout: 20000 }).toBe(0);
}
async function attach() {
  const view = await device.webView({ pkg: 'app.dime.ledger' }, { timeout: 60000 });
  page = await view.page(); page.setDefaultTimeout(15000);
  webViewPid = view.pid();
}
async function launch() {
  await stopProcess();
  await device.shell(startActivity);
  await attach();
  await expect(page.getByRole('heading', { name: 'Sign in to your ledger.' })).toBeVisible({ timeout: 30000 });
}
async function login() {
  await page.getByLabel('Password', { exact: true }).fill(LOCAL_ACCOUNTS.MemberOne.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
  await expect(page.locator('.main-content')).toBeVisible({ timeout: 30000 });
  await page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('link', { name: 'Overview', exact: true }).evaluate(el => el.click());
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible({ timeout: 30000 });
  await expect(page.locator('.hero-amount')).toBeVisible();
}
const nativeStatus = () => page.evaluate(() => window.Capacitor.nativePromise('DimeNative', 'status', {}));
const nav = (name) => page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('link', { name, exact: true });
const heading = (name) => page.getByRole('heading', { name, exact: true });
const openTab = async (name) => {
  await nav(name).evaluate(el => el.click());
  // DOM rendering can precede Capacitor's navigation-save callback. The next
  // hardware event must target the settled native screen, not a queued DOM click.
  const id=await currentSession();
  const view=name==='Account'?'account':name.toLowerCase();
  await expect.poll(()=>page.evaluate(id=>window.Capacitor.nativePromise('DimeNavigation','restore',{sessionId:id}),id).then(route=>route.view)).toBe(view);
};
async function currentSession() {
  const result = await page.evaluate(() => window.Capacitor.nativePromise('DimeNative', 'request', { method: 'GET', path: '/auth/me' }));
  expect(result.status).toBe(200);
  return result.data.sessionId;
}
async function checkExpired(id) {
  await expect(heading('Sign in to your ledger.')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('.main-content')).toHaveCount(0);
  expect(await nativeStatus()).toMatchObject({ active: false });
  // The WebView DOM alone can't establish the native privacy cover was removed.
  // Check only whether the visible Android accessibility tree exposes the login form.
  await expect.poll(async () => {
    const tree = (await device.shell('uiautomator dump /proc/self/fd/1')).toString();
    return tree.includes('<hierarchy') && tree.includes('Sign in to your ledger.') && tree.includes('Password');
  }, { timeout: 18000 }).toBe(true);
  await expect.poll(async () => (await pool.query('SELECT revoked_at IS NOT NULL AS revoked FROM dime.sessions WHERE id=$1', [id])).rows[0]?.revoked,
    { timeout: 15000 }).toBe(true);
}
// Read only the elapsed-realtime timestamp. Never change the stored time or device clock.
async function readAway() {
  const output = await device.shell("run-as app.dime.ledger grep 'name=\"awayElapsed\"' shared_prefs/dime_away_session.xml");
  return Number(/value="(\d+)"/.exec(output.toString())?.[1] ?? 0);
}
async function backgroundAndReturn(seconds, relaunch = false) {
  if (relaunch) await device.shell('input keyevent KEYCODE_HOME');
  else await device.shell('am start -a android.settings.SETTINGS');
  await expect.poll(readAway, { timeout: 10000 }).toBeGreaterThan(0);
  const away = await readAway();
  if (relaunch) await stopProcess();
  // Schedule the launcher request on the device's elapsed-realtime clock. Return the
  // measured time immediately before launch, so host scheduling delay is observable.
  const deadline = away + seconds * 1000;
  const uptime = Number((await device.shell('cat /proc/uptime')).toString().split(' ')[0]) * 1000;
  await delay(Math.max(0, deadline - uptime - 1500));
  const launchAtDeadline = `now_ms() { cut -d' ' -f1 /proc/uptime | tr -d '.'; }
while [ $(( $(now_ms) * 10 )) -lt ${deadline} ]; do sleep 0.05; done
cat /proc/uptime
${startActivity}`;
  const launchOutput = (await device.shell(launchAtDeadline)).toString();
  const elapsed = Math.round(Number(launchOutput.split(/\s+/)[0]) * 1000) - away;
  expect(elapsed).toBeGreaterThanOrEqual(seconds * 1000);
  if (seconds < 60) expect(elapsed).toBeLessThan(60000);
  const previousPid = webViewPid;
  // Android may reclaim the background process even when this test did not kill it.
  // Always observe the current WebView, never the previous process's CDP target.
  await attach();
  console.log(`EMULATOR launcher requested after ${elapsed} ms away; requested ${relaunch ? 'cold' : 'warm'} return; PID ${previousPid} -> ${webViewPid}`);
}
try {
  await pool.query('TRUNCATE dime.sessions,dime.auth_rate_limits,dime.write_requests,dime.ledger_revisions,dime.ledger_entries,dime.members RESTART IDENTITY CASCADE');
  await seedMembers(pool);
  shell('reverse', 'tcp:3400', `tcp:${androidTestPort}`);
  console.log('EMULATOR checking installed APK');
  const packagePath = (await device.shell('pm path app.dime.ledger')).toString().trim().replace(/^package:/, '');
  const localHash = createHash('sha256').update(readFileSync((process.env.DIME_TEST_APK || 'android/app/build/outputs/apk/debug/app-debug.apk'))).digest('hex');
  let installedHash = '';
  if (/^\/data\/app\/[A-Za-z0-9_+\/~=.-]+\.apk$/.test(packagePath)) installedHash = (await device.shell(`sha256sum ${packagePath}`)).toString().trim().split(/\s+/)[0];
  if (installedHash !== localHash) shell('install', '-r', (process.env.DIME_TEST_APK || 'android/app/build/outputs/apk/debug/app-debug.apk'));
  console.log('EMULATOR launching verified APK');
  await launch();
  console.log('EMULATOR WebView ready');
  await check('Bundled bridge has no general HTTP, cookie, or content-root methods', async () => {
    const methods = await page.evaluate(() => window.Capacitor.PluginHeaders
      .filter(plugin => ['CapacitorHttp','CapacitorCookies','WebView'].includes(plugin.name))
      .flatMap(plugin => plugin.methods.map(method => method.name)));
    expect(methods).not.toContain('request');
    expect(methods).not.toContain('getCookies');
    expect(methods).not.toContain('setServerBasePath');
  });
  await check('Android password sign-in through the native API bridge', login);
  await check('Native session has 30-day expiry; WebView has no cookie or stored bearer', async () => {
    const row = (await pool.query('SELECT client_type,expires_at-created_at AS lifetime FROM dime.sessions WHERE revoked_at IS NULL')).rows[0];
    expect(row.client_type).toBe('android'); expect(row.lifetime.days).toBe(30);
    expect(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length, cookie: document.cookie }))).toEqual({ local: 0, session: 0, cookie: '' });
  });
  await check('Transaction reporting uses server preview and persists integer paisa', async () => {
    await page.getByRole('button', { name: 'Report transaction', exact: true }).filter({ visible: true }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Amount owed').fill('1000.00'); await dialog.getByLabel('Description').fill('Android emulator transaction');
    await dialog.getByRole('button', { name: 'Review transaction' }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
    await expect(dialog.locator('.preview-position.after')).toContainText('1,000.00');
    await dialog.getByRole('button', { name: 'Save transaction', exact: true }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
    await expect(dialog).not.toBeVisible(); await expect(page.locator('.hero-amount')).toContainText('1,000.00');
    const row = (await pool.query('SELECT amount_paisa::text,reporter_id FROM dime.ledger_entries')).rows[0];
    expect(row).toEqual({ amount_paisa: '100000', reporter_id: MEMBER_ONE });
  });
  await check('Monthly statement shows the Android entry and API running balance', async () => {
    await nav('Statements').evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); }); await expect(page.locator('.entry-running')).toContainText('1,000.00');
    await expect(page.locator('.entry-people')).toContainText('Reported by MemberOne');
  });
  await nav('Account').evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
  const status = await nativeStatus();
  if (status.available) {
    await check('Password enrollment creates a biometric signing identity', async () => {
      await page.getByRole('button', { name: 'Enable fingerprint sign-in', exact: true }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
      await page.waitForTimeout(1200); shell('emu', 'finger', 'touch', '1');
      await expect(page.getByRole('button', { name: 'Disable fingerprint on this device', exact: true })).toBeVisible({ timeout: 20000 });
      const stored = shell('shell', 'run-as', 'app.dime.ledger', 'cat', 'shared_prefs/dime_device_identity.xml');
      expect(stored).toContain('id'); expect(stored).not.toContain('token');
    });
    await check('Cancelling biometric unlock retains password fallback', async () => {
      await page.getByRole('button', { name: 'Lock Dime', exact: true }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
      await page.getByRole('button', { name: 'Sign in with fingerprint', exact: true }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
      await page.waitForTimeout(1000); shell('shell', 'input', 'keyevent', '4');
      await expect(page.getByRole('alert')).toContainText('password');
      await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    });
    await check('Sign out and reopen then fingerprint creates a fresh session', async () => {
      await login();
      const oldSession=await currentSession();
      await page.evaluate(()=>window.Capacitor.nativePromise('DimeNative','request',{path:'/auth/logout',method:'POST',body:{}}));
      await device.shell('input keyevent KEYCODE_HOME');
      await launch(); await page.getByRole('button', { name: 'Sign in with fingerprint', exact: true }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
      await page.waitForTimeout(1200); shell('emu', 'finger', 'touch', '1');
      await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible({ timeout: 20000 });
      await expect(page.locator('.hero-amount')).toContainText('1,000.00');
      expect(await currentSession()).not.toBe(oldSession);
      expect((await pool.query('SELECT revoked_at IS NOT NULL AS revoked FROM dime.sessions WHERE id=$1',[oldSession])).rows[0].revoked).toBe(true);
    });
  } else {
    for (const name of ['Device signing key enrollment', 'Biometric cancellation fallback', 'Sign out and reopen with fingerprint']) results.push({ name, status: 'skipped', reason: 'Strong biometric enrollment unavailable on the emulator' });
  }
  await check('Remote session revocation rejects Android and clears protected access', async () => {
    const current = (await pool.query('SELECT id FROM dime.sessions WHERE member_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1', [MEMBER_ONE])).rows[0];
    const loginResponse = await fetch(`http://127.0.0.1:${androidTestPort}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'MemberOne', password: LOCAL_ACCOUNTS.MemberOne.password, clientType: 'android' }) });
    const otherSession = await loginResponse.json();
    const revoked = await fetch(`http://127.0.0.1:${androidTestPort}/api/v1/auth/sessions/${current.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${otherSession.token}` } });
    expect(revoked.status).toBe(204);
    if (await page.getByRole('dialog').isVisible()) await page.getByRole('button', { name: 'Close transaction' }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
    // Account's in-flight session/device reads may already observe the revocation
    // and remove this button. Click atomically if it remains; either path must
    // produce the real sign-in screen and clear native access below.
    await page.evaluate(() => document.querySelector('button[aria-label="Refresh ledger"]')?.click());
    await expect(page.getByRole('heading', { name: 'Sign in to your ledger.' })).toBeVisible();
    expect(await nativeStatus()).toMatchObject({ active: false });
  });
  await check('Logout revokes the Android session and removes local access', async () => {
    await login(); await nav('Account').evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
    const current = (await pool.query('SELECT id FROM dime.sessions WHERE member_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1', [MEMBER_ONE])).rows[0];
    await page.locator('.account-profile').getByRole('button', { name: 'Sign out', exact: true }).evaluate(el => { el.scrollIntoView({ block: "center" }); el.click(); });
    await expect(page.getByRole('heading', { name: 'Sign in to your ledger.' })).toBeVisible();
    expect(await nativeStatus()).toMatchObject({ active: false });
    expect((await pool.query('SELECT revoked_at IS NOT NULL AS revoked FROM dime.sessions WHERE id=$1', [current.id])).rows[0].revoked).toBe(true);
  });
  await login();
  await check('Android Back goes straight Home after visiting multiple pages', async () => {
    for (const tab of ['Statements', 'Account', 'Statements']) await openTab(tab);
    await expect(heading('Statements')).toBeVisible();
    await device.shell('input keyevent KEYCODE_BACK');
    await expect(heading('Overview')).toBeVisible();
  });
  await check('Android Back from a transaction dialog returns directly Home', async () => {
    await openTab('Statements');
    await page.getByRole('button', { name: 'View transaction: Android emulator transaction' }).evaluate(el => el.click());
    await expect(page.getByRole('dialog')).toBeVisible();
    await device.shell('input keyevent KEYCODE_BACK');
    await expect(heading('Overview')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
  if ((await device.shell('settings get secure navigation_mode')).toString().trim() === '2') {
    await check('System edge-back gesture returns from Account to Home', async () => {
      await openTab('Statements'); await openTab('Account');
      await expect(heading('Account and security')).toBeVisible();
      const [width, height] = (await device.shell('wm size')).toString().trim().match(/(\d+)x(\d+)$/).slice(1).map(Number);
      const y = Math.floor(height / 2);
      await device.shell(`input touchscreen swipe 0 ${y} ${Math.floor(width * 0.7)} ${y} 360`);
      await expect(heading('Overview')).toBeVisible();
    });
  } else results.push({ name: 'System edge-back gesture', status: 'skipped', reason: 'Emulator uses button navigation' });
  await check('Back from Home leaves Dime through the system', async () => {
    const id = await currentSession();
    const previousPid = webViewPid;
    await device.shell('input keyevent KEYCODE_BACK');
    await expect.poll(async () => {
      const activities = (await device.shell('dumpsys activity activities')).toString();
      return /(?:topResumedActivity|mResumedActivity)=ActivityRecord\{[^\n]+? (?!app\.dime\.ledger\/)[\w.]+\//.test(activities);
    }).toBe(true);
    // A normal root Back can finish the Activity and leave its old WebView socket
    // cached briefly. Reopen from a fresh process to verify that a short exit resumes.
    await expect.poll(readAway, { timeout: 10000 }).toBeGreaterThan(0);
    const departure = await readAway();
    await stopProcess();
    const start = (await device.shell('cat /proc/uptime\n' + startActivity)).toString();
    const elapsedAtLaunchMs = Math.round(Number(start.split(/\s+/)[0]) * 1000) - departure;
    expect(elapsedAtLaunchMs).toBeGreaterThanOrEqual(0);
    expect(elapsedAtLaunchMs).toBeLessThan(60000);
    await attach();
    const attachedAt = Date.now();
    const currentPid = Number((await device.shell('pidof app.dime.ledger')).toString().trim());
    console.log('RELAUNCH', JSON.stringify({ at: Date.now(), elapsedAtLaunchMs, previousPid, webViewPid, currentPid }));
    expect(webViewPid).toBe(currentPid);
    expect(webViewPid).not.toBe(previousPid);
    try {
      // As on first launch, the new WebView must bootstrap and validate with the API.
      // Its rendering time is independent of the native departure-to-return interval.
      await expect(heading('Overview')).toBeVisible({ timeout: 30000 });
      console.log('RELAUNCH visible after attachment (ms)', Date.now() - attachedAt);
    } finally {
      // Emit only predefined screen names. Never persist raw device trees or page text.
      const dom = await page.evaluate(() => {
        const known = ['Overview', 'Account and security', 'Statements', 'Sign in to your ledger.'];
        return { screen: known.find(s => document.querySelector('h1')?.textContent === s)
          ?? (document.querySelector('.boot') ? 'boot' : 'other'), ready: document.readyState,
          alert: !!document.querySelector('[role=alert]'), nativeBridge: !!window.Capacitor?.nativePromise };
      });
      const tree = (await device.shell('uiautomator dump /proc/self/fd/1')).toString();
      console.log('RELAUNCH SCREEN', JSON.stringify({ at: Date.now(), dom, accessibleTree: tree.includes('<hierarchy'), dimeWindow: tree.includes('package="app.dime.ledger"'),
        overview: tree.includes('text="Overview"'), signIn: tree.includes('Sign in to your ledger.'),
        opening: tree.includes('Opening your ledger'), retry: tree.includes('Try again') }));
    }
    expect(await currentSession()).toBe(id);
  });
  await check('Reading a foreground statement for 61 seconds keeps the same session', async () => {
    await openTab('Statements');
    const id = await currentSession();
    await delay(61000);
    await expect(heading('Statements')).toBeVisible();
    expect(await currentSession()).toBe(id);
  });
  await check('Locking the emulator records time away and a short unlock restores the same statement', async () => {
    const id = await currentSession();
    const month = await page.locator('.statement-heading h2').innerText();
    await device.shell('input keyevent KEYCODE_SLEEP');
    try {
      await expect.poll(readAway, { timeout: 8000 }).toBeGreaterThan(0);
    } finally {
      await device.shell('input keyevent KEYCODE_WAKEUP');
      await device.shell('wm dismiss-keyguard');
    }
    await expect(heading('Statements')).toBeVisible();
    await expect(page.locator('.statement-heading h2')).toHaveText(month);
    expect(await currentSession()).toBe(id);
  });
  for (const relaunch of [false, true]) {
    const mode = relaunch ? 'after process death' : 'on warm resume';
    if (relaunch) { await login(); await openTab('Statements'); }
    const id = await currentSession();
    await page.getByRole('button', { name: 'Previous month' }).evaluate(el => el.click());
    const month = await page.locator('.statement-heading h2').innerText();
    await check(`Returning after 59 seconds keeps the session and selected statement ${mode}`, async () => {
      await backgroundAndReturn(59, relaunch);
      await expect(heading('Statements')).toBeVisible({ timeout: relaunch ? 30000 : 5000 });
      // The restored route title renders before the initial ledger requests finish.
      // Apply the existing cold-start allowance to data readiness too; the away
      // duration above still comes from the device clock and must stay below 60s.
      const dataStartedAt = Date.now();
      await expect(page.locator('.statement-heading h2')).toHaveText(month, { timeout: relaunch ? 30000 : 5000 });
      console.log(`EMULATOR statement data ready after ${Date.now() - dataStartedAt} ms; ${mode}`);
      expect(await currentSession()).toBe(id);
    });
    await check(`Returning after 60 seconds requires sign-in and revokes the session ${mode}`, async () => {
      await backgroundAndReturn(60, relaunch);
      await checkExpired(id);
    });
  }
  await check('Offline sign-out persists only a logout ticket and reconnect revokes only the old session', async () => {
    await login();
    const oldId = await currentSession();
    await openTab('Account');
    shell('reverse', '--remove', 'tcp:3400');
    try {
      await page.locator('.account-profile').getByRole('button', { name: 'Sign out', exact: true }).evaluate(el => el.click());
      await expect(heading('Sign in to your ledger.')).toBeVisible({timeout:30000});
      const prefs = shell('shell','run-as','app.dime.ledger','cat','shared_prefs/dime_away_session.xml');
      expect(prefs.includes('name="logout.'), 'An offline logout must leave a pending logout-only ticket').toBe(true);
      expect(prefs.includes('name="session"')).toBe(false);
      expect((await pool.query('SELECT revoked_at FROM dime.sessions WHERE id=$1',[oldId])).rows[0].revoked_at).toBeNull();
    } finally { shell('reverse','tcp:3400',`tcp:${androidTestPort}`); }
    await login();
    await expect.poll(async () => (await pool.query('SELECT revoked_at IS NOT NULL AS done FROM dime.sessions WHERE id=$1',[oldId])).rows[0].done).toBe(true);
    expect(await currentSession()).not.toBe(oldId);
    expect((await nativeStatus()).active).toBe(true);
  });
  await check('Android WebView renders hostile descriptions and history as text and blocks inline scripts',async()=>{
    const original='<img src=x onerror="window.dimeXss=1">', edited='<svg onload="window.dimeXss=1"></svg>';
    await page.getByRole('button',{name:'Report transaction',exact:true}).filter({visible:true}).evaluate(el=>el.click());
    const dialog=page.getByRole('dialog');
    await dialog.getByLabel('Amount owed').fill('1.00');
    await dialog.getByLabel('Description').fill(original);
    await dialog.getByRole('button',{name:'Review transaction'}).evaluate(el=>el.click());
    await dialog.getByRole('button',{name:'Save transaction',exact:true}).evaluate(el=>el.click());
    await expect(dialog).not.toBeVisible();
    await openTab('Statements');
    await page.getByRole('button',{name:'View transaction: '+original}).evaluate(el=>el.click());
    await dialog.getByLabel('Description').fill(edited);
    await dialog.getByRole('button',{name:'Review transaction'}).evaluate(el=>el.click());
    await dialog.getByRole('button',{name:'Save changes'}).evaluate(el=>el.click());
    await expect(dialog).not.toBeVisible();
    await page.getByRole('button',{name:'View transaction: '+edited}).evaluate(el=>el.click());
    await expect(dialog.locator('.history-timeline')).toContainText(original);
    await expect(dialog.locator('.history-timeline')).toContainText(edited);
    expect(await page.evaluate(()=>Object.hasOwn(window,'dimeXss'))).toBe(false);
    await page.evaluate(()=>{const s=document.createElement('script');s.textContent='window.dimeInlineProbe=1';document.body.append(s);});
    expect(await page.evaluate(()=>Object.hasOwn(window,'dimeInlineProbe'))).toBe(false);
  });
  if (process.env.DIME_REVIEW_FIXTURES === '1') await check('Both members use Android password fallback without TOTP under the production member policy',async()=>{
    const restricted=new pg.Pool({connectionString:fixtureOwner+'/dime_android_test',options:'-c role=dime_app',max:3});
    const auth=new AuthService(restricted,new SupabasePasswordVerifier(LOCAL_AUTH_URL,'local-direct-auth-no-gateway'),{
      hmacSecret:'android-policy-integration-test-only-secret-00000',...MEMBER_AUTH_POLICY,
      accounts:{MemberOne:LOCAL_ACCOUNTS.MemberOne.email,MemberTwo:LOCAL_ACCOUNTS.MemberTwo.email}});
    const api=createApp({auth,ledger:new Ledger(restricted),origin:'http://127.0.0.1:3430',allowLocalHttp:true});
    const server=api.listen(3430,'127.0.0.1');
    await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
    try {
      shell('reverse','tcp:3400','tcp:3430');
      for (const handle of ['MemberOne','MemberTwo']) {
        await launch();
        await expect(page.getByLabel('Authenticator code',{exact:true})).toHaveCount(0);
        await page.getByLabel('Username',{exact:true}).selectOption(handle);
        await page.getByRole('button',{name:'Use password',exact:true}).evaluate(el=>el.click());
        await page.getByLabel('Password',{exact:true}).fill(LOCAL_ACCOUNTS[handle].password);
        await page.getByRole('button',{name:'Sign in',exact:true}).evaluate(el=>el.click());
        await expect(heading('Overview')).toBeVisible({timeout:30000});
        const sessionId=await currentSession();
        const member=(await pool.query('SELECT member_id,mfa_verified FROM dime.sessions WHERE id=$1',[sessionId])).rows[0];
        expect(member.member_id).toBe(LOCAL_ACCOUNTS[handle].id);
        expect(member.mfa_verified).toBe(false);
        await page.evaluate(()=>window.Capacitor.nativePromise('DimeNative','request',{path:'/auth/logout',method:'POST',body:{}}));
      }
    } finally {
      shell('reverse','tcp:3400',`tcp:${androidTestPort}`);
      server.closeIdleConnections();await new Promise(resolve=>server.close(resolve));await restricted.end();
    }
  });
} catch (error) {
  results.push({ name: 'Android emulator verification', status: 'failed', message: error.message });
  console.error(error.message); process.exitCode = 1;
} finally {
  await mkdir('test-results', { recursive: true });
  const output = { emulator: serial, passed: results.filter((item) => item.status === 'passed').length,
    failed: results.filter((item) => item.status === 'failed').length, skipped: results.filter((item) => item.status === 'skipped').length, results };
  await writeFile(process.env.DIME_ANDROID_RESULTS || 'test-results/android-results.json', `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ passed: output.passed, failed: output.failed, skipped: output.skipped }));
  await pool.end(); await device.close();
}
