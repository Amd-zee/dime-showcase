import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import pg from 'pg';
import { seedMembers, MEMBER_ONE } from '../src/sample.js';
import { fixtureOwner, LOCAL_ACCOUNTS } from '../scripts/local-auth.js';

const pool = new pg.Pool({ connectionString: `${fixtureOwner}/dime_browser_test` });
test.beforeEach(async () => {
  await pool.query('TRUNCATE dime.sessions,dime.auth_rate_limits,dime.write_requests,dime.ledger_revisions,dime.ledger_entries,dime.members RESTART IDENTITY CASCADE');
  await seedMembers(pool);
  await mkdir('test-results/screenshots', { recursive: true });
});
test.afterAll(async () => { await pool.end(); });
test('approved logo loads and one Overview request makes balance and reporting usable',async({page})=>{
  await page.goto('/');
  const logo=page.locator('img[src="/brand/dime-logo.svg"]').filter({visible:true}).first();
  await expect(logo).toBeVisible();
  expect(await logo.evaluate((img:HTMLImageElement)=>img.complete&&img.naturalWidth>0)).toBe(true);
  const favicon=await page.request.get('/brand/favicon.svg');expect(favicon.status()).toBe(200);
  const paths:string[]=[];
  page.on('request',request=>{const path=new URL(request.url()).pathname;if(path.startsWith('/api/v1/'))paths.push(path);});
  await login(page,'MemberOne');
  await expect(page.locator('.hero-amount')).toBeVisible();
  await expect(page.locator('.position-action button')).toBeEnabled();
  expect(paths.filter(path=>path==='/api/v1/overview')).toHaveLength(1);
  expect(paths.some(path=>['/api/v1/balance','/api/v1/members','/api/v1/months','/api/v1/statements'].includes(path))).toBe(false);
});
async function login(page: Page, handle: 'MemberOne' | 'MemberTwo') {
  await page.goto('/');
  await page.getByLabel('Username', { exact: true }).selectOption(handle);
  await page.getByLabel('Password', { exact: true }).fill(LOCAL_ACCOUNTS[handle].password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await expect(page.getByText('Settled up', { exact: true }).first().or(page.getByText(/MemberTwo owes MemberOne|MemberOne owes MemberTwo/).first())).toBeVisible();
}
function nav(page: Page, label: string) { return page.getByRole('navigation', { name: /navigation/ }).getByRole('link', { name: label, exact: true }).filter({ visible: true }); }
async function report(page: Page, description: string, amount = '1000.00') {
  await page.getByRole('button', { name: 'Report transaction', exact: true }).filter({ visible: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'MemberOne', exact: true }).click();
  await dialog.getByLabel('Amount owed', { exact: true }).fill(amount);
  await dialog.getByLabel('Description', { exact: true }).fill(description);
  await dialog.getByRole('button', { name: 'Review transaction', exact: true }).click();
  await expect(dialog.getByText('If saved now', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Save transaction', exact: true }).click();
  await expect(dialog).not.toBeVisible();
}
async function openRecent(page: Page, description: string) { await page.getByRole('button').filter({ hasText: description }).filter({ visible: true }).first().click(); await expect(page.getByRole('dialog')).toBeVisible(); }
async function noOverflow(page: Page) { expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy(); }
async function saveScreenshot(page: Page, name: string) {
  const notification = page.getByRole('button', { name: 'Dismiss notification' });
  if (await notification.isVisible()) await notification.click();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `test-results/screenshots/${name}.png`, fullPage: !name.endsWith('-phone'), animations: 'disabled' });
}

test('descriptions remain literal text in a statement, edit dialog and history', async ({ page }) => {
  const original = '<img src=x onerror="window.dimeXss=1">';
  const edited = '<svg onload="window.dimeXss=1"></svg>';
  await login(page, 'MemberOne'); await report(page, original);
  await nav(page,'Statements').click();
  await expect(page.locator('.entry-description')).toContainText(original);
  await page.getByRole('button',{name:'View transaction: ' + original}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Description')).toHaveValue(original);
  await dialog.getByLabel('Description').fill(edited);
  await dialog.getByRole('button',{name:'Review transaction'}).click();
  await dialog.getByRole('button',{name:'Save changes'}).click();
  await page.getByRole('button',{name:'View transaction: ' + edited}).click();
  await expect(dialog.locator('.history-timeline')).toContainText(original);
  await expect(dialog.locator('.history-timeline')).toContainText(edited);
  await expect(dialog.locator('.history-timeline img,.history-timeline [onload]')).toHaveCount(0);
  expect(await page.evaluate(()=>Object.hasOwn(window,'dimeXss'))).toBe(false);
});

test('the actual page enforces CSP against injected inline script',async({page})=>{
  const response=await page.goto('/');
  expect(response?.headers()['content-security-policy']).toContain("script-src 'self'");
  await page.evaluate(()=>{const script=document.createElement('script');script.textContent='window.dimeInlineProbe=1';document.body.append(script);});
  expect(await page.evaluate(()=>Object.hasOwn(window,'dimeInlineProbe'))).toBe(false);
});

test('a late response for a signed-out session cannot clear the replacement session', async ({page}) => {
  await login(page,'MemberOne');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let arrived!: () => void;
  const pending = new Promise<void>(resolve => { arrived = resolve; });
  await page.route('**/api/v1/auth/sessions',async route => {
    arrived(); await held;
    await route.fulfill({status:401, contentType:'application/json',body:'{"error":{"code":"UNAUTHENTICATED"}}'});
  },{times:1});
  await nav(page,'Account').click(); await pending;
  await page.locator('.account-profile').getByRole('button',{name:'Sign out'}).click();
  await page.getByLabel('Username',{exact:true}).selectOption('MemberTwo');
  await page.getByLabel('Password',{exact:true}).fill(LOCAL_ACCOUNTS.MemberTwo.password);
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  await expect(page.locator('.hero-amount')).toBeVisible();
  const completed = page.waitForResponse(response => response.status() === 401 && response.url().endsWith('/auth/sessions'));
  release(); await completed;
  await nav(page,'Account').click();
  await expect(page.locator('.account-profile h2')).toHaveText('MemberTwo');
  await expect(page.getByText('Current session',{exact:true})).toBeVisible();
});

test('sign-in matches the brand, works with keyboard, and explains invalid credentials', async ({ page }, info) => {
  await page.goto('/');
  await expect(page.getByLabel('Authenticator code', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Sign in to your ledger.' })).toBeVisible();
  await expect(page.getByText(/Thoughtfully balanced\.|DIME \/ EMERALD VAULT|One ledger\. Every detail accounted for\.|Just the two of you\.|Private access\. No public sign-ups\./)).toHaveCount(0);
  await noOverflow(page);
  await saveScreenshot(page, `login-${info.project.name}`);
  await page.getByLabel('Password', { exact: true }).fill('incorrect-password');
  await page.getByRole('button', { name: 'Show password' }).click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('type', 'text');
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page.getByRole('alert')).toContainText('Invalid username or password');
  await page.getByRole('button', { name: 'Need help signing in?' }).click();
  await expect(page.getByRole('status')).toContainText('account owner');
});

test('MemberOne reports, MemberTwo edits, statements update, and history identifies both members', async ({ page, browser }, info) => {
  await login(page, 'MemberOne');
  await report(page, 'Dinner together');
  await expect(page.locator('.hero-amount')).toContainText('1,000.00');
  const second = await browser.newContext({ viewport: info.project.use.viewport ?? { width: 1440, height: 1000 }, isMobile: info.project.name === 'phone', hasTouch: info.project.name === 'phone' });
  try {
    const member_two = await second.newPage();
    await login(member_two, 'MemberTwo');
    await openRecent(member_two, 'Dinner together');
    const dialog = member_two.getByRole('dialog');
    await expect(dialog.getByText('The original entry and every change are kept.')).toHaveCount(0);
    await expect(dialog.getByText('Originally reported by', { exact: false })).toContainText('MemberOne');
    await dialog.getByLabel('Amount owed', { exact: true }).fill('700.00');
    await dialog.getByRole('button', { name: 'Review transaction' }).click();
    await expect(dialog.locator('.preview-position.after')).toContainText('700.00');
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(dialog).not.toBeVisible();
    await expect(member_two.locator('.hero-amount')).toContainText('700.00');
    await saveScreenshot(member_two, `dashboard-${info.project.name}`);
    await nav(member_two, 'Statements').click();
    await expect(member_two.locator('.entry-running')).toContainText('700.00');
    await expect(member_two.locator('.entry-people')).toContainText('Reported by MemberOne');
    await noOverflow(member_two);
    await saveScreenshot(member_two, `statements-${info.project.name}`);
    await member_two.getByRole('button', { name: 'View transaction: Dinner together' }).click();
    await expect(member_two.getByText('MemberTwo edited this transaction', { exact: true })).toBeVisible();
    await expect(member_two.getByText('MemberOne reported this transaction', { exact: true })).toBeVisible();
    await expect(member_two.locator('.change-list')).toContainText('1,000.00');
    await expect(member_two.locator('.change-list')).toContainText('700.00');
    if (info.project.name === 'phone') await member_two.getByText('MemberTwo edited this transaction', { exact: true }).scrollIntoViewIfNeeded();
    await expect(member_two.getByText('MemberTwo edited this transaction', { exact: true })).toBeInViewport();
    await expect(member_two.getByText('MemberOne reported this transaction', { exact: true })).toBeInViewport();
    await saveScreenshot(member_two, `history-${info.project.name}`);
    await page.getByRole('button', { name: 'Refresh ledger' }).click();
    await expect(page.locator('.hero-amount')).toContainText('700.00');
    const history = (await pool.query('SELECT editor_id, revision FROM dime.ledger_revisions ORDER BY revision')).rows;
    expect(history.map((row) => row.editor_id)).toEqual([LOCAL_ACCOUNTS.MemberOne.id, LOCAL_ACCOUNTS.MemberTwo.id]);
  } finally { await second.close(); }
});

test('a lost save response keeps the form and retries the same idempotency key', async ({ page }) => {
  await login(page, 'MemberOne');
  await page.getByRole('button', { name: 'Report transaction', exact: true }).filter({ visible: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Amount owed').fill('250.50');
  await dialog.getByLabel('Description').fill('Retry safely');
  await dialog.getByRole('button', { name: 'Review transaction' }).click();
  const keys: (string | undefined)[] = [];
  let interrupted = false;
  await page.route('**/api/v1/entries', async (route) => {
    keys.push(route.request().headers()['idempotency-key']);
    if (!interrupted) { interrupted = true; await route.fetch(); await route.abort('failed'); }
    else await route.continue();
  });
  await dialog.getByRole('button', { name: 'Save transaction', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Check your connection');
  await expect(dialog.getByLabel('Description')).toHaveValue('Retry safely');
  await dialog.getByRole('button', { name: 'Save transaction', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect(keys.length).toBe(2); expect(keys[0]).toBeTruthy(); expect(keys[0]).toBe(keys[1]);
  expect((await pool.query('SELECT count(*) FROM dime.ledger_entries')).rows[0].count).toBe('1');
});

test('stale edits preserve the draft and require reviewing the latest version', async ({ page, browser }, info) => {
  await login(page, 'MemberOne'); await report(page, 'Shared entry');
  const context = await browser.newContext({ viewport: info.project.use.viewport ?? { width: 1440, height: 1000 }, isMobile: info.project.name === 'phone', hasTouch: info.project.name === 'phone' });
  try {
    const other = await context.newPage(); await login(other, 'MemberTwo');
    await openRecent(page, 'Shared entry'); await openRecent(other, 'Shared entry');
    const first = page.getByRole('dialog'); const second = other.getByRole('dialog');
    await first.getByLabel('Amount owed').fill('800.00'); await first.getByRole('button', { name: 'Review transaction' }).click();
    await second.getByLabel('Amount owed').fill('600.00'); await second.getByRole('button', { name: 'Review transaction' }).click();
    await first.getByRole('button', { name: 'Save changes' }).click(); await expect(first).not.toBeVisible();
    await second.getByRole('button', { name: 'Save changes' }).click();
    await expect(second.getByRole('alert')).toContainText('changed while you were editing');
    await expect(second.getByLabel('Amount owed')).toHaveValue('600.00');
    await second.getByRole('button', { name: 'Review latest' }).click();
    await expect(second.getByLabel('Amount owed')).toHaveValue('800.00');
    await expect(second.getByText('MemberOne edited this transaction', { exact: true })).toBeVisible();
    expect((await pool.query('SELECT count(*) FROM dime.ledger_revisions')).rows[0].count).toBe('2');
  } finally { await context.close(); }
});

test('session survives reload, another session can be revoked, and sign-out returns to login', async ({ page, browser }, info) => {
  await login(page, 'MemberOne'); await page.reload(); await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  const context: BrowserContext = await browser.newContext({ viewport: info.project.use.viewport ?? { width: 1440, height: 1000 } });
  try {
    const other = await context.newPage(); await login(other, 'MemberOne');
    await nav(page, 'Account').click();
    await expect(page.getByRole('heading', { name: 'Active sessions', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Revoke', exact: true })).toHaveCount(0);
    await other.reload(); await expect(other.getByRole('heading', { name: 'Sign in to your ledger.' })).toBeVisible();
    await saveScreenshot(page, `account-${info.project.name}`);
    await page.locator('.account-profile').getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in to your ledger.' })).toBeVisible();
  } finally { await context.close(); }
});

test('layouts fit narrow and wide screens, future dates are unavailable, and dialog keyboard focus is contained', async ({ page }, info) => {
  await login(page, 'MemberOne');
  await expect(page.getByText(/Private by design\. Clear by Dime\.|PKR Â· Asia\/Karachi|A shared ledger, with a clear history\.|A complete picture of your month/)).toHaveCount(0);
  for (const width of info.project.name === 'phone' ? [320, 390, 600] : [768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 }); await noOverflow(page);
    await nav(page, 'Statements').click(); await expect(page.getByText('A quiet month. All in balance.')).toBeVisible(); await noOverflow(page);
    await expect(page.getByText('Balances calculated from your complete transaction history.')).toHaveCount(0);
    await nav(page, 'Account').click(); await expect(page.getByRole('heading', { name: 'Active sessions' })).toBeVisible(); await noOverflow(page);
    await expect(page.getByText('Your transaction history is kept, even when your password changes.')).toHaveCount(0);
    await nav(page, 'Overview').click();
  }
  await page.getByRole('button', { name: 'Report transaction', exact: true }).filter({ visible: true }).first().click();
  const dialog = page.getByRole('dialog');
  const max = await dialog.getByLabel('Transaction date').getAttribute('max');
  expect(max).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  await dialog.getByLabel('Transaction date').fill('9999-12-31');
  await dialog.getByLabel('Amount owed').fill('1'); await dialog.getByLabel('Description').fill('Future');
  await dialog.getByRole('button', { name: 'Review transaction' }).click();
  expect(await dialog.getByLabel('Transaction date').evaluate((input: HTMLInputElement) => input.validity.rangeOverflow)).toBeTruthy();
  await page.keyboard.press('Tab'); expect(await page.evaluate(() => document.querySelector('dialog')?.contains(document.activeElement))).toBeTruthy();
  await page.keyboard.press('Escape'); await expect(dialog).not.toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await page.getByRole('button', { name: 'Report transaction', exact: true }).filter({ visible: true }).first()
    .evaluate((button) => getComputedStyle(button).transitionDuration)).toBe('0s');
});
