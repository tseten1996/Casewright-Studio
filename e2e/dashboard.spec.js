import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';

test('dashboard tabs are accessible, local and CSP compliant', async ({ page, baseURL }) => {
  const external = [];
  await page.route('**/*', route => {
    const url = route.request().url();
    if (new URL(url).origin === baseURL) return route.continue();
    external.push(url);
    return route.abort();
  });
  await page.addInitScript(() => {
    const violations = [];
    Object.assign(window, { violations });
    document.addEventListener('securitypolicyviolation', event => violations.push(event.violatedDirective));
  });
  await page.route('/api/dashboard/evals', route => route.fulfill({ json: { evals: [] } }));
  await page.route('/api/dashboard/activity', route => route.fulfill({ json: {
    runs: [], repairs: { total: 0, groups: [] }, proofs: { total: 0, byVerdict: {}, recent: [] },
  } }));
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to Studio' })).toHaveAttribute('href', '/');
  await page.getByRole('tab', { name: 'Connections' }).focus();
  for (const name of ['Connections', 'Evals', 'Activity']) {
    if (name !== 'Connections') await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name, selected: true })).toBeFocused();
    const panel = page.getByRole('tabpanel', { name });
    if (name === 'Connections') {
      await expect(panel.getByRole('row')).toHaveCount(11);
      await expect(panel.getByRole('row', { name: /Offline mock/ })).toContainText('Configured');
      await expect(panel.getByRole('row', { name: /Storage/ })).toContainText('in-memory');
      await expect(panel.getByRole('cell', { name: 'Not configured', exact: true })).toHaveCount(8);
      await expect(panel.locator('code').filter({ hasText: /^MODEL_NAME$/ })).toHaveCount(1);
      await expect(page.locator('body')).not.toContainText(/sk-|ghp_/);
    } else if (name === 'Evals') {
      await expect(panel.getByRole('alert')).toHaveText('No evaluations recorded yet. Run Evaluate in Studio.');
    } else {
      await expect(panel).toContainText('No runs recorded');
      await expect(panel).toContainText('No repair proposals');
      await expect(panel).toContainText('No retained Proof Packs');
    }
    await expect(page).toHaveURL('/dashboard');
  }
  expect(await page.evaluate(() => window['violations'])).toEqual([]);
  expect(external).toEqual([]);
  expect((await new AxeBuilder({ page }).analyze()).violations.map(v => v.id)).toEqual([]);
});

test('opening Dashboard preserves the unsaved Studio editor', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#steps li')).toHaveCount(5);
  await page.fill('#name', 'Unsaved draft');
  await expect(page.locator('#dashboard-link')).toBeVisible();
  const opened = page.waitForEvent('popup');
  await page.click('#dashboard-link');
  const popup = await opened;
  await expect(popup).toHaveURL('/dashboard');
  await expect(popup.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await expect(page).toHaveURL('/');
  await expect(page.locator('#steps li')).toHaveCount(5);
  await expect(page.locator('#name')).toHaveValue('Unsaved draft');
});

test('seeded evals filter locally and show untrusted labels literally', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    const violations = [];
    Object.assign(window, { violations });
    document.addEventListener('securitypolicyviolation', event => violations.push(event.violatedDirective));
  });
  const unexpected = [];
  page.on('request', request => {
    if (request.method() !== 'GET' || new URL(request.url()).origin !== baseURL) unexpected.push(request.url());
  });
  const demo = {
    created: '2026-01-02T10:00:00.000Z', planDigest: 'a'.repeat(64), label: '<b>x</b>',
    k: 2, passRate: 0.5, passAtK: true, flaky: true, medianMs: 200, causes: { 'timed out': 1 },
  };
  let reads = 0;
  await page.route('/api/dashboard/evals', route => {
    reads++;
    return route.fulfill({ json: { evals: [demo, {
      ...demo, created: '2026-01-01T10:00:00.000Z', planDigest: 'b'.repeat(64), label: null,
      passRate: 0, passAtK: false, flaky: false, medianMs: 100, causes: { unknown: 2 },
    }] } });
  });
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Evals' }).click();
  const cards = page.locator('[data-slot="card"]').first();
  await expect(cards).toContainText('Evaluations2');
  await expect(page.locator('[data-slot="card-content"]')).toHaveText(['2', '50%', '50%', '150 ms']);
  const plan = page.getByRole('combobox', { name: 'Plan' });
  await expect(plan.locator('option').nth(2)).toContainText('<b>x</b>');
  await expect(page.locator('b')).toHaveCount(0);
  const charts = page.locator('[data-slot="chart"]');
  await expect(charts.locator('svg.recharts-surface')).toHaveCount(3);
  const points = charts.nth(0).locator('circle');
  const flaky = charts.nth(1).locator('.recharts-dot');
  const bars = charts.nth(2).locator('.recharts-bar-rectangle path');
  for (const series of [points, flaky, bars]) await expect(series).toHaveCount(2);
  await plan.selectOption(demo.planDigest);
  await expect(page.locator('[data-slot="card-content"]')).toHaveText(['1', '100%', '100%', '200 ms']);
  for (const series of [points, flaky, bars]) await expect(series).toHaveCount(1);
  await page.setViewportSize({ width: 420, height: 800 });
  await expect.poll(async () => Number(await charts.first().locator('svg.recharts-surface').getAttribute('width'))).toBeLessThan(420);
  await points.hover();
  await expect(charts.first().locator('.recharts-tooltip-wrapper')).toContainText('50%');
  expect(await page.evaluate(() => window['violations'])).toEqual([]);
  expect(reads).toBe(1);
  expect(unexpected).toEqual([]);
});

test('approved Studio demo evaluation appears as a pass@2 point', async ({ page }) => {
  await page.goto('/');
  await page.locator('#approve').click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await expect(page.locator('#export')).toBeVisible();
  await page.locator('#eval-k').fill('2');
  await page.locator('#evaluate').click();
  await expect(page.getByRole('status', { name: 'Run results' })).toContainText('Attempt 2: pass', { timeout: 28000 });
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Evals' }).click();
  const point = page.locator('[data-slot="chart"]').first().locator('circle');
  await expect(point).toHaveCount(1);
  await expect(point).toHaveAccessibleName('Pass@2 met, 100% passed');
});

test('seeded Activity shows read-only run, repair and proof counts', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    const violations = [];
    Object.assign(window, { violations });
    document.addEventListener('securitypolicyviolation', event => violations.push(event.violatedDirective));
  });
  const unexpected = [];
  page.on('request', request => {
    if (request.method() !== 'GET' || new URL(request.url()).origin !== baseURL) unexpected.push(request.url());
  });
  const created = '2026-01-02T10:00:00.000Z';
  const run = { created, kind: 'demo', browser: 'chromium', passed: true };
  const proposal = { kind: 'repair', provider: '<img src=x>', accepted: true, decision: 'added', count: 3 };
  await page.route('/api/dashboard/activity', route => route.fulfill({ json: {
    runs: [run, { ...run, passed: false, cause: '<b>timeout</b>' },
      { ...run, created: '2026-01-01T10:00:00.000Z', kind: 'local', browser: 'firefox' }],
    repairs: { total: 6, groups: [proposal,
      { ...proposal, accepted: false, decision: 'discarded', count: 1 },
      { ...proposal, kind: 'check', provider: 'mock', decision: 'pending', count: 2 }] },
    proofs: { total: 3, byVerdict: { passed: 2, cancelled: 1 },
      recent: ['cancelled', 'passed', 'passed'].map(verdict => ({ created, verdict })) },
  } }));
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Activity' }).click();
  const charts = page.locator('[data-slot="chart"]');
  await expect(charts.locator('svg.recharts-surface')).toHaveCount(4);
  await expect(charts.first().locator('.recharts-bar-rectangle path')).toHaveCount(3);
  await expect(charts.nth(1)).toContainText('<b>timeout</b>');
  const row = name => page.getByRole('row', { name });
  await expect(row('demo chromium 1 1')).toBeVisible();
  await expect(row('local firefox 1 0')).toBeVisible();
  await expect(row('repair <img src=x> Yes added 3')).toBeVisible();
  await expect(row('repair <img src=x> No discarded 1')).toBeVisible();
  await expect(row('check mock Yes pending 2')).toBeVisible();
  await expect(charts.nth(2)).toContainText('pending');
  await expect(charts.nth(3)).toContainText('failed');
  await expect(page.getByText('passed 2', { exact: true })).toBeVisible();
  await expect(row(/cancelled/)).toHaveCount(1);
  await expect(page.locator('a[href^="/api/"]')).toHaveCount(0);
  await expect(page.getByRole('tabpanel').locator('img, b, button')).toHaveCount(0);
  expect(await page.evaluate(() => window['violations'])).toEqual([]);
  expect(unexpected).toEqual([]);
});

test('one approved healthy Studio run increases the Activity pass count by one', async ({ page }) => {
  await page.goto('/');
  const before = await (await page.request.get('/api/dashboard/activity')).json();
  const passed = before.runs.filter(run => run.passed).length;
  await page.locator('#approve').click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await page.getByRole('button', { name: 'Run healthy build' }).click();
  await expect(page.getByRole('status', { name: 'Run results' })).toContainText('Healthy · Passed', { timeout: 28000 });
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(page.getByText(`Passed ${passed + 1}`, { exact: true })).toBeVisible();
});
