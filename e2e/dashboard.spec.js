import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { contrast, openMoreRuns } from './helpers.js';

const demo = {
  created: '2026-01-02T10:00:00.000Z', planDigest: 'a'.repeat(64), label: '<b>x</b>',
  k: 2, passes: 1, failures: 1, passRate: 0.5, passAtK: true, flaky: true, medianMs: 200, causes: /** @type {Record<string, number>} */ ({ 'timed out': 1 }),
};
const evals = [demo, {
  ...demo, created: '2026-01-01T10:00:00.000Z', planDigest: 'b'.repeat(64), label: null,
  passes: 0, failures: 2, passRate: 0, passAtK: false, flaky: false, medianMs: 100, causes: { unknown: 2 },
}];
const run = { created: demo.created, kind: 'demo', browser: 'chromium', passed: true };
const proposal = { kind: 'repair', provider: '<img src=x>', accepted: true, decision: 'added', count: 3 };
const activity = {
  runs: [run, { ...run, passed: false, cause: '<b>timeout</b>' },
    { ...run, created: '2026-01-01T10:00:00.000Z', kind: 'local', browser: 'firefox' }],
  repairs: { total: 6, groups: [proposal,
    { ...proposal, accepted: false, decision: 'discarded', count: 1 },
    { ...proposal, kind: 'check', provider: 'mock', decision: 'pending', count: 2 }] },
  proofs: { total: 3, byVerdict: { passed: 2, cancelled: 1 },
    recent: ['cancelled', 'passed', 'passed'].map(verdict => ({ created: demo.created, verdict })) },
};

const coverage = {
  coverage: 0.5,
  requirements: [
    { key: 'Accept at most 10 <b>items</b>.', scenarios: [{ key: 'project/a', confidence: 'verified' }], missing: [] },
    { key: 'Guests cannot read orders.', scenarios: [{ key: 'project/gone', confidence: 'inferred' }],
      unverified: 'no scenario', missing: ['negative', 'boundary'] },
  ],
  scenarios: [
    { key: 'project/a', title: '<img src=x>', version: 2, status: 'passing' },
    { key: 'project/b', title: 'Copy', version: 1, status: 'older than 7 days' },
    { key: 'project/gone', status: 'workflow missing' },
  ],
  duplicates: [['project/a', 'project/b']],
  dependencies: [{ kind: 'api_endpoint', key: 'GET /orders', scenarios: ['project/a'] },
    { kind: 'agent', key: 'planner', scenarios: [] }],
};

async function openSeeded(page, name, { evals: rows = evals, activity: data = activity, coverage: matrix = coverage } = {}) {
  await page.route('/api/dashboard/coverage', route => route.fulfill({ json: matrix }));
  await page.route('/api/dashboard/evals', route => route.fulfill({ json: { evals: rows } }));
  await page.route('/api/dashboard/activity', route => route.fulfill({ json: data }));
  await page.goto('/dashboard');
  await page.getByRole('tab', { name }).click();
  return page.getByRole('tabpanel', { name });
}

const tabs = ['Evals', 'Activity', 'Runs', 'Coverage', 'Connections'];
const themes = /** @type {const} */ (['dark', 'light']);
const themeToggle = page => page.getByRole('button', { name: 'Light theme', exact: true });
const saveTheme = (page, theme) => page.addInitScript(theme => localStorage.setItem('casewright-theme', theme), theme);

/** The computed value of a color variable on the open page. */
function token(page, name) {
  return page.evaluate(name => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = `var(${name})`;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, name);
}

/** The opaque color that results from painting the given colors over each other, bottom first. */
function composite(page, ...layers) {
  return page.evaluate(layers => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    for (const layer of layers) {
      context.fillStyle = layer;
      context.fillRect(0, 0, 1, 1);
    }
    return `rgb(${Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3).join(' ')})`;
  }, layers);
}

async function surface(page, glass, under) {
  return composite(page, await token(page, under), await token(page, glass));
}

/** Playwright's emulateMedia has no reduced transparency option. */
async function reduceTransparency(page) {
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
}

const style = (locator, property) => locator.evaluate((element, property) => getComputedStyle(element)[property], property);

test('dashboard tabs are accessible, local and CSP compliant', async ({ page, baseURL }) => {
  const external = [];
  const writes = [];
  page.on('request', request => { if (request.method() !== 'GET') writes.push(request.url()); });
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
  await page.route('/api/dashboard/coverage', route => route.fulfill({ json: {
    coverage: null, requirements: [], scenarios: [], duplicates: [], dependencies: [],
  } }));
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
  await expect(page.getByRole('tab')).toHaveText(tabs);
  await expect(page.getByRole('tab', { name: 'Evals', selected: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Evals' }).focus();
  for (const name of tabs) {
    if (name !== 'Evals') await page.keyboard.press('ArrowRight');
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
      await expect(panel.getByRole('status')).toHaveText('No evaluations recorded yet. Run Evaluate in Studio.');
    } else if (name === 'Runs') {
      await expect(panel).toContainText('No runs recorded');
    } else if (name === 'Coverage') {
      await expect(panel).toContainText('No requirements yet. Save a project with a requirement in Studio.');
      await expect(panel).toContainText('No duplicate scenarios.');
    } else {
      await expect(panel).toContainText('No repair proposals');
      await expect(panel).toContainText('No retained Proof Packs');
    }
    await expect(page).toHaveURL('/dashboard');
  }
  const fonts = await page.evaluate(() => Promise.all(['Host Grotesk', 'Atkinson Hyperlegible Mono']
    .map(async family => (await document.fonts.load('16px "' + family + '"')).map(face => face.status))));
  expect(fonts).toEqual([['loaded'], ['loaded']]);
  await expect(page.locator('body')).toHaveCSS('font-family', /^"?Host Grotesk"?, Inter,/);
  expect(await page.evaluate(() => window['violations'])).toEqual([]);
  expect(external).toEqual([]);
  expect(writes).toEqual([]);
  expect((await new AxeBuilder({ page }).analyze()).violations.map(v => v.id)).toEqual([]);
});

test('dashboard links the favicon and shows the mark beside the name', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/favicon.svg');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('type', 'image/svg+xml');
  const header = page.getByRole('banner');
  await expect(header).toContainText('Casewright Studio');
  await expect(header.locator('svg[viewBox="0 0 32 32"][aria-hidden="true"]')).toBeVisible();
  await expect(header.locator('svg[viewBox="0 0 32 32"] path')).toHaveCount(2);
});

test('dashboard renders on fallback fonts when the font files fail to load', async ({ page }) => {
  const aborted = new Set();
  await page.route('**/fonts/*.woff2', route => {
    aborted.add(new URL(route.request().url()).pathname);
    return route.abort();
  });
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Connections' }).click();
  const panel = page.getByRole('tabpanel', { name: 'Connections' });
  await expect(panel.getByRole('row')).toHaveCount(11);
  await expect(panel.locator('code').first()).toHaveCSS('font-family', /^"?Atkinson Hyperlegible Mono"?, ui-monospace,/);
  await expect.poll(() => [...aborted].sort()).toEqual(['/fonts/atkinson-hyperlegible-mono.woff2', '/fonts/host-grotesk.woff2']);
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
  let reads = 0;
  await page.route('/api/dashboard/evals', route => {
    reads++;
    return route.fulfill({ json: { evals } });
  });
  await page.goto('/dashboard');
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
  await openMoreRuns(page);
  await page.locator('#eval-k').fill('2');
  await page.locator('#evaluate').click();
  await expect(page.getByRole('status', { name: 'Run results' })).toContainText('Attempt 2: pass', { timeout: 28000 });
  await page.goto('/dashboard');
  const point = page.locator('[data-slot="chart"]').first().locator('circle');
  await expect(point).toHaveCount(1);
  await expect(point).toHaveAccessibleName('Pass@2 met, 2 of 2 completed attempts passed (100%)');
});

test('seeded Runs and Activity show read-only run, repair and proof counts', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    const violations = [];
    Object.assign(window, { violations });
    document.addEventListener('securitypolicyviolation', event => violations.push(event.violatedDirective));
  });
  const unexpected = [];
  page.on('request', request => {
    if (request.method() !== 'GET' || new URL(request.url()).origin !== baseURL) unexpected.push(request.url());
  });
  await page.route('/api/dashboard/activity', route => route.fulfill({ json: activity }));
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Runs' }).click();
  const charts = page.locator('[data-slot="chart"]');
  await expect(charts.locator('svg.recharts-surface')).toHaveCount(2);
  await expect(charts.first().locator('.recharts-bar-rectangle path')).toHaveCount(3);
  await expect(charts.nth(1)).toContainText('<b>timeout</b>');
  const row = name => page.getByRole('row', { name });
  await expect(row('demo chromium 1 1')).toBeVisible();
  await expect(row('local firefox 1 0')).toBeVisible();
  const inert = () => expect(page.getByRole('tabpanel').locator('img, b, button, a')).toHaveCount(0);
  await inert();
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(charts.locator('svg.recharts-surface')).toHaveCount(2);
  await expect(row('repair <img src=x> Yes added 3')).toBeVisible();
  await expect(row('repair <img src=x> No discarded 1')).toBeVisible();
  await expect(row('check mock Yes pending 2')).toBeVisible();
  await expect(charts.nth(0)).toContainText('pending');
  await expect(charts.nth(1)).toContainText('failed');
  await expect(page.getByText('passed 2', { exact: true })).toBeVisible();
  await expect(row(/cancelled/)).toHaveCount(1);
  await inert();
  expect(await page.evaluate(() => window['violations'])).toEqual([]);
  expect(unexpected).toEqual([]);
});

test('one approved healthy Studio run increases the Runs pass count by one', async ({ page }) => {
  await page.goto('/');
  const before = await (await page.request.get('/api/dashboard/activity')).json();
  const passed = before.runs.filter(run => run.passed).length;
  await page.locator('#approve').click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await page.getByRole('button', { name: 'Run healthy build' }).click();
  await expect(page.getByRole('status', { name: 'Run results' })).toContainText('Healthy · Passed', { timeout: 28000 });
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Runs' }).click();
  await expect(page.getByText(`Passed ${passed + 1}`, { exact: true })).toBeVisible();
});

test('Coverage shows the matrix as literal text with no controls', async ({ page }) => {
  const panel = await openSeeded(page, 'Coverage');
  await expect(panel.getByText('1 of 2 proven by a current passing scenario (50%)', { exact: true })).toBeVisible();
  const row = (table, name) => panel.getByRole('table', { name: table, exact: true }).getByRole('row', { name });
  await expect(row('Requirements', /Accept at most 10 <b>items<\/b>/)).toContainText('Verified');
  const open = row('Requirements', /Guests cannot read orders/);
  await expect(open).toContainText('Unverified: no scenario');
  await expect(open).toContainText('negative, boundary');
  await expect(row('Scenarios', /<img src=x>/)).toContainText('passing');
  await expect(row('Scenarios', /Copy/)).toContainText('older than 7 days');
  await expect(row('Scenarios', /project\/gone/)).toContainText('workflow missing');
  await expect(row('Duplicate scenarios', /<img src=x>.*Copy/)).toBeVisible();
  await expect(row('Dependencies', /GET \/orders/)).toContainText('<img src=x>');
  await expect(row('Dependencies', /planner/)).toContainText('None');
  await expect(panel.locator('img, b, button, a, input, select, textarea, form')).toHaveCount(0);
});

test('Coverage reports a failed read', async ({ page }) => {
  await page.route('/api/dashboard/coverage', route => route.fulfill({ status: 500, json: { error: 'private' } }));
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Coverage' }).click();
  await expect(page.getByRole('alert')).toHaveText('Could not load coverage.');
});

const tracker = panel => panel.getByRole('group', { name: /^Latest \d+ of \d+:/ });
const segments = panel => tracker(panel).getByRole('img');

const chartNames = {
  Evals: ['Pass rate', 'Flaky rate · trailing 10 evaluations', 'Failure causes'],
  Activity: ['Proposals by decision', 'Retained verdicts'],
  Runs: ['Daily runs in UTC', 'Top failure causes'],
};
for (const width of [1440, 390, 375, 320]) for (const theme of themes) {
  test(`seeded dashboard is accessible and full-bleed at ${width}px in the ${theme} theme`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await saveTheme(page, theme);
    const table = (await openSeeded(page, 'Connections')).locator('[data-slot="table-container"]');
    await expect(table.getByRole('row')).toHaveCount(11);
    expect(await table.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(width < 1440);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    for (const name of tabs) {
      await page.getByRole('tab', { name }).click();
      const names = chartNames[name] ?? [];
      const panel = page.getByRole('tabpanel', { name });
      const charts = panel.locator('[data-slot="chart"]');
      await expect(charts.locator('svg.recharts-surface')).toHaveCount(names.length);
      for (const [i, label] of names.entries()) {
        await expect(charts.nth(i)).toHaveRole('group');
        await expect(charts.nth(i)).toHaveAccessibleName(label);
      }
      await expect(panel.locator('[data-slot="card"]').first()).toBeVisible();
      const cards = await panel.locator('[data-slot="card"]').evaluateAll(cards => cards.map(card => {
        const { left, right } = card.getBoundingClientRect();
        return { left, right, radius: getComputedStyle(card).borderRadius };
      }));
      expect(Math.min(...cards.map(card => card.left)), name).toBe(0);
      expect(Math.max(...cards.map(card => card.right)), name).toBe(width);
      expect(new Set(cards.map(card => card.radius)), name).toEqual(new Set(['0px']));
      expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBe(width);
      expect((await new AxeBuilder({ page }).analyze()).violations.map(v => v.id), name).toEqual([]);
    }
  });
}

for (const theme of themes) {
  test(`arrow keys keep each focused tab on screen at 320px in the ${theme} theme`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await saveTheme(page, theme);
    await openSeeded(page, 'Evals');
    for (const name of tabs) {
      const tab = page.getByRole('tab', { name, selected: true });
      await expect(tab).toBeFocused();
      await expect(tab).toHaveCSS('outline-style', 'solid');
      const { left, right } = await tab.evaluate(element => element.getBoundingClientRect().toJSON());
      // Leave room for the outline.
      expect(left, name).toBeGreaterThanOrEqual(4);
      expect(right, name).toBeLessThanOrEqual(316);
      await page.keyboard.press('ArrowRight');
    }
  });
}

const evaluation = (passAtK, flaky, causes = {}) => ({ ...demo, passAtK, flaky, causes });
const verdicts = [
  { rows: [evaluation(true, false), evaluation(true, false)], verdict: 'All evaluations met pass@k',
    summary: '2 of 2 met pass@k (100%). 0 were flaky.', cause: 'No failure causes recorded.' },
  { rows: [evaluation(true, false), evaluation(true, true, { 'timed out': 1 })],
    verdict: 'All evaluations met pass@k, with flaky results',
    summary: '2 of 2 met pass@k (100%). 1 was flaky.', cause: 'Most frequent failure cause: timed out, 1 failed attempt.' },
  { rows: [evaluation(true, false), evaluation(false, false, { '<b>new</b>': 2 })], verdict: 'Some evaluations missed pass@k',
    summary: '1 of 2 met pass@k (50%). 0 were flaky.', cause: 'Most frequent failure cause: <b>new</b>, 2 failed attempts.' },
  { rows: [evaluation(false, false)], verdict: 'No evaluation met pass@k',
    summary: '0 of 1 met pass@k (0%). 0 were flaky.', cause: 'No failure causes recorded.' },
];
for (const { rows, verdict, summary, cause } of verdicts) {
  test(`the health banner says “${verdict}”`, async ({ page }) => {
    const panel = await openSeeded(page, 'Evals', { evals: rows });
    const banner = panel.getByRole('status', { name: 'Evaluation health' });
    await expect(banner.getByRole('heading', { name: verdict, exact: true })).toBeVisible();
    await expect(banner).toContainText(summary);
    await expect(banner).toContainText(cause);
    await expect(banner.locator('svg[aria-hidden="true"]')).toBeVisible();
    await expect(banner.locator('b')).toHaveCount(0);
  });
}

test('Activity, Runs and Connections lead with their answer', async ({ page }) => {
  await page.route('/api/dashboard/connections', route => route.fulfill({ json: { connections: [
    { id: 'a', label: 'Storage', status: 'configured', reason: 'In-memory', setup: 'None', envVars: [] },
    { id: 'b', label: '<b>Composio</b>', status: 'unavailable', reason: 'Invalid', setup: 'Fix it', envVars: [] },
  ] } }));
  const answers = {
    Activity: ['2 of 6 awaiting a decision', '2 of 3 passed'],
    Runs: ['2 of 3 passed (67%)'],
    Connections: ['1 of 2 configured'],
  };
  await openSeeded(page, 'Activity');
  for (const [name, lines] of Object.entries(answers)) {
    await page.getByRole('tab', { name }).click();
    const panel = page.getByRole('tabpanel', { name });
    for (const line of lines) await expect(panel.getByText(line, { exact: true })).toBeVisible();
    // Each answer comes before every chart and table in its card.
    expect(await panel.locator('[data-slot="card"]').evaluateAll((cards, lines) => cards.map((card, i) => {
      const answer = Array.from(card.querySelectorAll('p')).find(item => item.textContent === lines[i]);
      const first = card.querySelector('[data-slot="chart"], table');
      return Boolean(answer.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING);
    }), lines), name).toEqual(lines.map(() => true));
  }
  const connections = page.getByRole('tabpanel', { name: 'Connections' });
  await expect(connections).toContainText('Unavailable: <b>Composio</b>');
  await expect(connections.locator('b')).toHaveCount(0);
});

test('Evals summary shares one card and wraps to two columns', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals');
  const values = panel.locator('[data-slot="card"]').first().locator('[data-slot="card-content"]');
  await expect(values).toHaveText(['2', '50%', '50%', '150 ms']);
  const columns = () => values.evaluateAll(cells => new Set(cells.map(cell => cell.getBoundingClientRect().left)).size);
  expect(await columns()).toBe(4);
  for (const value of await values.all()) {
    await expect(value).toHaveCSS('font-family', /^"?Atkinson Hyperlegible Mono/);
    await expect(value).toHaveCSS('font-variant-numeric', 'tabular-nums');
  }
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await columns()).toBe(2);
});

test('Evals ticks show dates, or times within one day, with full tooltips', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals');
  const chart = panel.getByRole('group', { name: 'Pass rate', exact: true });
  const ticks = chart.locator('.recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value');
  await expect(ticks).toHaveText([/^Jan \d$/, /^Jan \d$/]);
  for (const tick of await chart.locator('.recharts-cartesian-axis-tick-value').all()) {
    await expect(tick).toHaveCSS('font-family', /^"?Atkinson Hyperlegible Mono/);
    await expect(tick).toHaveCSS('font-variant-numeric', 'tabular-nums');
    await expect(tick).toHaveCSS('fill', await token(page, '--color-muted-foreground'));
  }
  await chart.getByRole('img').first().hover();
  const full = await page.evaluate(value => new Date(value).toLocaleString(), evals[1].created);
  await expect(chart.locator('.recharts-tooltip-wrapper')).toContainText(full);
  await panel.getByRole('combobox', { name: 'Plan' }).selectOption(demo.planDigest);
  await expect(ticks).toHaveText([/^\d+:\d\d [AP]M$/]);
  const [label, surface] = [await ticks.boundingBox(), await chart.boundingBox()];
  expect(label.x + label.width).toBeLessThanOrEqual(surface.x + surface.width);
});

test('dashboard series use the pass, failure and neutral colors', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals');
  const color = name => token(page, name);
  const points = panel.getByRole('group', { name: 'Pass rate', exact: true }).locator('circle');
  await expect(points.nth(0)).toHaveCSS('fill', await color('--chart-5'));
  await expect(points.nth(1)).toHaveCSS('fill', await color('--chart-2'));
  await expect(panel.getByRole('group', { name: /^Flaky rate/ }).locator('.recharts-area-curve'))
    .toHaveCSS('stroke', await color('--chart-2'));
  await expect(panel.locator('[name="timed out"]').first()).toHaveCSS('fill', await color('--chart-cause-4'));
  await expect(panel.locator('[name="unknown"]').first()).toHaveCSS('fill', await token(page, '--color-muted-foreground'));
  await page.getByRole('tab', { name: 'Runs' }).click();
  const [passed, failed] = [await token(page, '--chart-1'), await token(page, '--chart-5')];
  const paths = name => page.getByRole('group', { name }).locator('.recharts-bar-rectangle path');
  await expect(paths('Daily runs in UTC')).toHaveCount(3);
  expect(await paths('Daily runs in UTC').evaluateAll(bars => bars.map(bar => getComputedStyle(bar).fill)))
    .toEqual([passed, passed, failed]);
  await expect(paths('Top failure causes')).toHaveCSS('fill', failed);
  await expect(page.getByText('Failed 1', { exact: true }).locator('[aria-hidden]')).toHaveCSS('background-color', failed);
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(paths('Proposals by decision')).toHaveCount(3);
  for (const bar of await paths('Proposals by decision').all()) await expect(bar).toHaveCSS('fill', await color('--color-primary'));
  await expect(paths('Retained verdicts').first()).toHaveCSS('fill', passed);
  await expect(paths('Retained verdicts').last()).toHaveCSS('fill', await token(page, '--color-muted-foreground'));
});

test('Evals charts share a compact grid and stack on phones', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const panel = await openSeeded(page, 'Evals');
  const boxes = () => panel.locator('[data-slot="chart"]').evaluateAll(charts => charts.map(chart => {
    const { left, right, top, bottom, width } = (chart.closest('[data-slot="card"]') ?? chart).getBoundingClientRect();
    return { left, right, top, bottom, width };
  }));
  await expect(panel.locator('svg.recharts-surface')).toHaveCount(3);
  const [pass, flaky, causes] = await boxes();
  expect(flaky.top).toBe(pass.top);
  expect(flaky.left).toBeGreaterThanOrEqual(pass.right);
  expect(pass.width).toBeGreaterThan(flaky.width);
  expect(causes.left).toBe(flaky.left);
  expect(causes.top).toBeGreaterThanOrEqual(flaky.bottom);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(900);
  await page.setViewportSize({ width: 390, height: 800 });
  const stacked = await boxes();
  expect(new Set(stacked.map(box => box.left)).size).toBe(1);
  expect(stacked[1].top).toBeGreaterThanOrEqual(stacked[0].bottom);
  expect(stacked[2].top).toBeGreaterThanOrEqual(stacked[1].bottom);
});

test('Runs and Activity panels share rows from 1024px and stack below it', async ({ page }) => {
  const top = item => item.evaluate(element => element.getBoundingClientRect().top);
  const heading = name => page.getByRole('heading', { name, exact: true });
  const layouts = {
    Runs: () => Promise.all([heading('Daily runs (UTC)'), heading('Top failure causes'),
      page.getByRole('table', { name: 'Runs by kind and browser' })].map(top)),
    Activity: () => Promise.all([heading('Agent Repairs'), heading('Proof Packs')].map(top)),
  };
  for (const [name, tops] of Object.entries(layouts)) {
    await page.setViewportSize({ width: 1024, height: 800 });
    await openSeeded(page, name);
    const row = await tops();
    expect(Math.max(...row) - Math.min(...row), name).toBeLessThan(20);
    await page.setViewportSize({ width: 1023, height: 800 });
    const stacked = await tops();
    expect(stacked, name).toEqual(stacked.toSorted((a, b) => a - b));
    expect(new Set(stacked).size, name).toBe(stacked.length);
  }
  await page.setViewportSize({ width: 390, height: 800 });
  const wide = page.getByRole('group', { name: 'Repair proposals' });
  expect(await wide.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await wide.focus();
  await expect(wide).toBeFocused();
});

test('Runs and Activity set counts and dates in mono and names in the reading font', async ({ page }) => {
  const mono = /^"?Atkinson Hyperlegible Mono/;
  const reading = /^"?Host Grotesk/;
  const activityPanel = await openSeeded(page, 'Activity');
  const proof = activityPanel.getByRole('table', { name: 'Recent verdicts' }).getByRole('row').nth(1);
  await expect(proof.locator('time')).toHaveCSS('font-family', mono);
  await expect(proof.getByRole('cell').nth(1)).toHaveCSS('font-family', reading);
  await page.getByRole('tab', { name: 'Runs' }).click();
  const panel = page.getByRole('tabpanel', { name: 'Runs' });
  const runs = panel.getByRole('table', { name: 'Runs by kind and browser' });
  await expect(runs.getByRole('cell').first()).toHaveCSS('font-family', reading);
  await expect(runs.getByRole('cell').nth(2)).toHaveCSS('font-family', mono);
  await expect(runs.getByRole('columnheader', { name: 'Passed' })).toHaveCSS('font-family', reading);
  await expect(panel.getByText('Passed 2', { exact: true }).locator('span').last()).toHaveCSS('font-family', mono);
  const ticks = panel.getByRole('group', { name: 'Top failure causes' }).locator('.recharts-cartesian-axis-tick-value');
  await expect(ticks.first()).toHaveCSS('font-family', mono);
  await expect(ticks.last()).toHaveCSS('font-family', reading);
});

test('the plan filter updates the banner, measures, charts and cause totals together', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals');
  const active = panel.getByRole('list', { name: 'Active causes' }).getByRole('listitem');
  const inactive = panel.getByRole('list', { name: 'Causes with no failures' }).getByRole('listitem');
  const banner = panel.getByRole('status', { name: 'Evaluation health' });
  await expect(banner).toContainText('Some evaluations missed pass@k');
  await expect(banner).toContainText('unknown, 2 failed attempts');
  await expect(active).toHaveText(['unknown 2', 'timed out 1']);
  await expect(inactive).toHaveText(['target not unique 0', 'target not found 0', 'assertion did not match 0', 'blocked network request 0']);
  await panel.getByRole('combobox', { name: 'Plan' }).selectOption(demo.planDigest);
  await expect(banner).toContainText('All evaluations met pass@k, with flaky results');
  await expect(banner).toContainText('timed out, 1 failed attempt.');
  await expect(panel.locator('[data-slot="card-content"]')).toHaveText(['1', '100%', '100%', '200 ms']);
  await expect(active).toHaveText(['timed out 1']);
  await expect(inactive).toHaveCount(5);
  await expect(panel.getByRole('group', { name: 'Pass rate', exact: true }).locator('circle')).toHaveCount(1);
});

test('unexpected causes appear as literal text and in the chart', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals', { evals: [{ ...demo, causes: { '<b>a.b</b>': 3, 'timed out': 1 } }] });
  await expect(panel.getByRole('list', { name: 'Active causes' }).getByRole('listitem')).toHaveText(['<b>a.b</b> 3', 'timed out 1']);
  await expect(panel.locator('b')).toHaveCount(0);
  const chart = panel.getByRole('group', { name: 'Failure causes' });
  const bars = chart.locator('.recharts-bar-rectangle path');
  await expect(bars).toHaveCount(2);
  await bars.first().hover();
  await expect(chart.locator('.recharts-tooltip-wrapper')).toContainText('<b>a.b</b> : 3');
});

test('pass rate points give the exact attempt counts in names and tooltips', async ({ page }) => {
  const third = { ...demo, k: 3, passes: 1, failures: 2, passRate: 1 / 3 };
  const cancelled = { ...third, created: '2026-01-03T10:00:00.000Z', passes: 0, failures: 0, passRate: 0, passAtK: false, flaky: false };
  const panel = await openSeeded(page, 'Evals', { evals: [cancelled, third] });
  const chart = panel.getByRole('group', { name: 'Pass rate', exact: true });
  const tooltip = chart.locator('.recharts-tooltip-wrapper');
  const points = chart.locator('circle');
  await expect(points.nth(0)).toHaveAccessibleName('Pass@3 met, 1 of 3 completed attempts passed (33%), flaky');
  await points.nth(0).hover();
  await expect(tooltip).toContainText('Pass rate : 1 of 3 completed attempts passed (33%)');
  await expect(points.nth(1)).toHaveAccessibleName('Pass@3 missed, no completed attempts');
  await points.nth(1).hover();
  await expect(tooltip).toContainText('Pass rate : no completed attempts');
});

test('a long unexpected cause wraps in its tooltip without widening the page', async ({ page }) => {
  const cause = 'x'.repeat(100);
  const panel = await openSeeded(page, 'Evals', { evals: [{ ...demo, causes: { [cause]: 1 } }] });
  const chart = panel.getByRole('group', { name: 'Failure causes' });
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.mouse.move(0, 0);
    await chart.locator('.recharts-bar-rectangle path').hover();
    await expect(chart.locator('.recharts-default-tooltip')).toBeVisible();
    await expect(chart.locator('.recharts-default-tooltip')).toContainText(cause);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test('failure cause segments keep a gap between them', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals', { evals: [{ ...demo, causes: { 'timed out': 2, unknown: 1 } }] });
  const bars = panel.getByRole('group', { name: 'Failure causes' }).locator('.recharts-bar-rectangle path');
  await expect(bars).toHaveCount(2);
  const [lower, upper] = [await bars.nth(0).boundingBox(), await bars.nth(1).boundingBox()];
  expect(lower.y - upper.y - upper.height).toBeCloseTo(1);
});

test('chart tooltips use readable panel colors', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals');
  const strong = await token(page, '--glass-strong');
  const card = await surface(page, '--glass-strong', '--ink');
  const check = async (chart, target) => {
    await target.hover();
    const tooltip = chart.locator('.recharts-default-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveCSS('background-color', strong);
    await expect(tooltip).toHaveCSS('box-shadow', 'none');
    for (const text of await tooltip.locator('.recharts-tooltip-label, .recharts-tooltip-item').all())
      expect(await contrast(page, await style(text, 'color'), card)).toBeGreaterThanOrEqual(4.5);
  };
  const evalsChart = panel.getByRole('group', { name: 'Pass rate', exact: true });
  await check(evalsChart, evalsChart.locator('circle').first());
  await page.getByRole('tab', { name: 'Runs' }).click();
  const runsChart = page.getByRole('group', { name: 'Daily runs in UTC' });
  await check(runsChart, runsChart.locator('.recharts-bar-rectangle path').first());
});

test('the last daily-runs date fits inside the chart', async ({ page }) => {
  const runs = Array.from({ length: 12 }, (_, i) => ({ ...run, created: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
  await page.setViewportSize({ width: 390, height: 800 });
  await openSeeded(page, 'Runs', { activity: { ...activity, runs } });
  const chart = page.getByRole('group', { name: 'Daily runs in UTC' });
  const last = chart.locator('.recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value').last();
  await expect(last).toHaveText('Jan 12');
  const [label, surface] = [await last.boundingBox(), await chart.boundingBox()];
  expect(label.x + label.width).toBeLessThanOrEqual(surface.x + surface.width);
});

test('a single failure stays visible among many passes', async ({ page }) => {
  const runs = [...Array(499).fill(run), { ...run, passed: false, cause: 'timed out' }];
  await openSeeded(page, 'Runs', { activity: { ...activity, runs } });
  const bars = page.getByRole('group', { name: 'Daily runs in UTC' }).locator('.recharts-bar-rectangle path');
  await expect(bars).toHaveCount(2);
  const [passed, failed] = [await bars.nth(0).boundingBox(), await bars.nth(1).boundingBox()];
  expect(failed.height).toBeGreaterThanOrEqual(2);
  expect(passed.y - failed.y - failed.height).toBeCloseTo(2);
});

test('daily runs keep both colors when many days narrow the bars', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const runs = Array.from({ length: 100 }, (_, i) => ({
    ...run, passed: i % 2 === 0, created: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
  }));
  await openSeeded(page, 'Runs', { activity: { ...activity, runs } });
  const chart = page.getByRole('group', { name: 'Daily runs in UTC' });
  await expect(chart.locator('.recharts-bar-rectangle path')).toHaveCount(100);
  const png = (await chart.screenshot()).toString('base64');
  // Decode on a blank page because the dashboard CSP blocks data: images.
  const blank = await context.newPage();
  const colors = await blank.evaluate(async png => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height);
    const draw = canvas.getContext('2d');
    if (!draw) throw new Error('Canvas unavailable');
    draw.drawImage(image, 0, 0);
    const { data } = draw.getImageData(0, 0, image.width, image.height);
    const counts = { passed: 0, failed: 0 };
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 1] - data[i] > 40) counts.passed++;
      if (data[i] - data[i + 1] > 60) counts.failed++;
    }
    return counts;
  }, png);
  // Each series has 50 bars, 2px wide and 42px tall. Require one solid pixel column per bar.
  expect(colors.passed).toBeGreaterThan(50 * 42);
  expect(colors.failed).toBeGreaterThan(50 * 42);
});

test('numeric Runs columns are right-aligned', async ({ page }) => {
  const panel = await openSeeded(page, 'Runs');
  const table = panel.getByRole('table', { name: 'Runs by kind and browser' });
  for (const name of ['Passed', 'Failed'])
    await expect(table.getByRole('columnheader', { name })).toHaveCSS('text-align', 'right');
  const cells = table.getByRole('row').nth(1).getByRole('cell');
  await expect(cells.nth(1)).toHaveCSS('text-align', /left|start/);
  for (const i of [2, 3]) {
    await expect(cells.nth(i)).toHaveCSS('text-align', 'right');
    await expect(cells.nth(i)).toHaveCSS('font-variant-numeric', 'tabular-nums');
  }
});

test('keyboard focus is visible on charts and the tab panel', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals');
  const surface = panel.locator('svg.recharts-surface').first();
  await expect(surface).toBeVisible();
  const ring = await token(page, '--color-ring');
  for (const surface of ['--color-background', '--color-card'])
    expect(await contrast(page, ring, await token(page, surface)), surface).toBeGreaterThanOrEqual(3);
  for (const target of [panel, panel.getByRole('combobox'), segments(panel).last(), surface]) {
    await page.keyboard.press('Tab');
    await expect(target).toBeFocused();
    await expect(target).toHaveCSS('outline-style', 'solid');
    await expect(target).toHaveCSS('outline-width', '2px');
    await expect(target).toHaveCSS('outline-color', ring);
  }
});

test('Dashboard shares the Studio bar, switcher and saved theme', async ({ page }) => {
  await page.goto('/');
  const studio = await page.locator('.bar').evaluate(bar => {
    const { height } = bar.getBoundingClientRect();
    const { borderBottomColor, paddingLeft } = getComputedStyle(bar);
    return { height, borderBottomColor, paddingLeft };
  });
  await page.goto('/dashboard');
  const bar = page.getByRole('banner');
  await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'false');
  expect(await bar.evaluate(bar => {
    const { height, width } = bar.getBoundingClientRect();
    const { borderBottomColor, paddingLeft } = getComputedStyle(bar);
    return { height, full: width === innerWidth, borderBottomColor, paddingLeft };
  })).toEqual({ ...studio, full: true });
  const views = bar.getByRole('navigation', { name: 'Views' });
  await expect(views.getByRole('link')).toHaveText(['Workspace']);
  await expect(views.getByRole('link')).toHaveAttribute('href', '/');
  await expect(views.getByText('Dashboard', { exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(bar.getByText('Guide')).toHaveCount(0);
});

test('Dashboard reads, changes and follows the shared theme', async ({ page, context }) => {
  await page.goto('/');
  await themeToggle(page).click();
  const dashboard = await context.newPage();
  await dashboard.route('/api/dashboard/evals', route => route.fulfill({ json: { evals } }));
  await dashboard.goto('/dashboard');
  await expect(themeToggle(dashboard)).toHaveAttribute('aria-pressed', 'true');
  await expect(dashboard.locator('html')).toHaveCSS('color-scheme', 'light');
  const point = dashboard.getByRole('group', { name: 'Pass rate', exact: true }).locator('circle').first();
  const fill = () => point.evaluate(circle => getComputedStyle(circle).fill);
  await expect(point).toBeVisible();
  const daylight = await fill();

  // An open chart follows Studio without a reload.
  await themeToggle(page).click();
  await expect(themeToggle(dashboard)).toHaveAttribute('aria-pressed', 'false');
  expect(await fill()).not.toBe(daylight);
  expect(await fill()).toBe(await token(dashboard, '--bad'));

  await themeToggle(dashboard).focus();
  await dashboard.keyboard.press('Space');
  await expect(themeToggle(dashboard)).toHaveAttribute('aria-pressed', 'true');
  await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('an invalid stored theme leaves Dashboard in Dark IDE', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('casewright-theme', 'sepia'));
  await page.goto('/dashboard');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'false');
});

test('the Dashboard theme works in memory when storage is blocked', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('Blocked', 'SecurityError'); },
  }));
  await page.goto('/dashboard');
  await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'false');
  await themeToggle(page).click();
  await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
});

for (const theme of themes) test(`text, controls and chart marks keep their contrast in the ${theme} theme`, async ({ page }) => {
  await saveTheme(page, theme);
  await openSeeded(page, 'Evals');
  const surfaces = await Promise.all([
    token(page, '--color-card'), token(page, '--color-background'), surface(page, '--glass', '--ground'),
    surface(page, '--glass-strong', '--ground'), surface(page, '--glass-strong', '--ink'),
  ]);
  const minimums = {
    4.5: ['--color-foreground', '--color-muted-foreground', '--color-primary', '--chart-1', '--chart-2', '--chart-5'],
    3: ['--color-input', '--color-ring'],
  };
  for (const [minimum, names] of Object.entries(minimums)) for (const name of names) for (const surface of surfaces)
    expect(await contrast(page, await token(page, name), surface), name).toBeGreaterThanOrEqual(Number(minimum));
  // Cause bars only appear on panels, never on the bar or in tooltips.
  for (const step of [1, 2, 3, 4, 5]) for (const surface of surfaces.slice(0, 3))
    expect(await contrast(page, await token(page, '--chart-cause-' + step), surface), `cause ${step}`).toBeGreaterThanOrEqual(3);
  const steps = await Promise.all([1, 2, 3, 4, 5].map(step => token(page, '--chart-cause-' + step)));
  for (const [i, step] of steps.slice(1).entries())
    expect(await contrast(page, steps[i], step), `steps ${i + 1} and ${i + 2}`).toBeGreaterThanOrEqual(1.25);
});

test('the system color scheme does not change the dashboard', async ({ page }) => {
  await page.route('/api/dashboard/connections', route => route.fulfill({ json: { connections:
    ['configured', 'not-configured', 'unavailable'].map(status =>
      ({ id: status, label: status, status, reason: 'Synthetic', setup: 'None', envVars: [] })) } }));
  const colors = [];
  for (const colorScheme of /** @type {const} */ (['light', 'dark'])) {
    await page.emulateMedia({ colorScheme });
    await page.goto('/dashboard');
    await page.getByRole('tab', { name: 'Connections' }).click();
    await expect(page.locator('[data-slot="badge"]')).toHaveCount(3);
    // The tab colors change over a short transition.
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    colors.push(await page.locator('[data-slot="tabs-trigger"], [data-slot="badge"], [data-slot="card"]')
      .evaluateAll(elements => elements.map(element => {
        const { color, backgroundColor, borderTopColor } = getComputedStyle(element);
        return [color, backgroundColor, borderTopColor];
      })));
  }
  expect(colors[0]).toHaveLength(9);
  expect(colors[1]).toEqual(colors[0]);
  const badge = name => page.locator('[data-slot="badge"]').filter({ hasText: name });
  await expect(badge(/^Configured/)).toHaveCSS('color', await token(page, '--chart-2'));
  await expect(badge('Unavailable')).toHaveCSS('color', await token(page, '--chart-5'));
  await expect(badge('Not configured')).toHaveCSS('color', await token(page, '--color-foreground'));
  const selected = page.getByRole('tab', { selected: true });
  await expect(selected).toHaveCSS('color', await token(page, '--color-foreground'));
  expect(await contrast(page, await style(selected, 'borderTopColor'), await token(page, '--color-card')))
    .toBeGreaterThanOrEqual(3);
});

test.describe('request states', () => {
  test.use({ contextOptions: { reducedMotion: 'reduce' } });

  for (const [name, path, noun] of [['Evals', 'evals', 'evaluations'], ['Activity', 'activity', 'activity'], ['Runs', 'activity', 'runs']]) {
    test(`${name} shows a still skeleton, then a load error`, async ({ page }) => {
      let respond = () => {};
      const ready = new Promise(resolve => { respond = () => resolve(undefined); });
      await page.route('/api/dashboard/' + path, async route => {
        await ready;
        await route.fulfill({ status: 500, json: {} });
      });
      await page.goto('/dashboard');
      await page.getByRole('tab', { name }).click();
      const skeleton = page.getByRole('status', { name: 'Loading ' + noun });
      await expect(skeleton).toHaveCSS('animation-name', 'none');
      respond();
      const alert = page.getByRole('alert');
      await expect(alert).toHaveText(`Could not load ${noun}.`);
      expect((await alert.boundingBox()).height).toBeLessThan(60);
    });
  }
});

const outcomeRows = [
  { ...demo, created: '2026-01-01T10:00:00.000Z', passes: 2, failures: 0, passRate: 1, flaky: false, causes: {} },
  { ...demo, created: '2026-01-02T10:00:00.000Z' },
  { ...evals[1], created: '2026-01-03T10:00:00.000Z' },
];
/** `count` passing evaluations a minute apart, newest first as the API returns them. */
const many = (count, change = _i => ({})) => Array.from({ length: count }, (_, i) => ({
  ...outcomeRows[0], created: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), ...change(i),
})).reverse();
const passRate = panel => panel.getByRole('group', { name: 'Pass rate', exact: true });

for (const theme of themes) {
  test(`panels, the bar and tooltips use glass, or opaque panels on request, in the ${theme} theme`, async ({ page }) => {
    await saveTheme(page, theme);
    const panel = await openSeeded(page, 'Evals');
    const cards = panel.locator('[data-slot="card"]');
    await expect(cards).toHaveCount(5);
    const verdict = panel.locator('.glass').filter({ has: page.getByRole('status', { name: 'Evaluation health' }) });
    const [glass, strong, opaque] = await Promise.all(['--glass', '--glass-strong', '--panel'].map(name => token(page, name)));
    for (const item of [verdict, ...await cards.all()]) {
      await expect(item).toHaveCSS('background-color', glass);
      await expect(item).toHaveCSS('backdrop-filter', /blur/);
    }
    await expect(page.getByRole('banner')).toHaveCSS('background-color', strong);
    await segments(panel).last().focus();
    await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCSS('background-color', strong);
    await reduceTransparency(page);
    for (const item of [verdict, ...await cards.all(), page.getByRole('banner'), page.locator('[data-slot="tooltip-content"]')]) {
      await expect(item).toHaveCSS('background-color', opaque);
      await expect(item).toHaveCSS('backdrop-filter', 'none');
    }
  });

  test(`the tracker shows each outcome by color and shape in the ${theme} theme`, async ({ page }) => {
    await saveTheme(page, theme);
    const panel = await openSeeded(page, 'Evals', { evals: outcomeRows.toReversed() });
    await expect(panel.getByText('Latest 3 of 3: 1 passed, 1 flaky, 1 failed', { exact: true })).toBeVisible();
    await expect(tracker(panel)).toHaveAccessibleName('Latest 3 of 3: 1 passed, 1 flaky, 1 failed');
    const dates = await page.evaluate(rows => rows.map(row => new Date(row).toLocaleString()), outcomeRows.map(row => row.created));
    const names = [
      `Passed, ${dates[0]}, <b>x</b> · aaaaaaaaaa, pass rate 100%, k = 2`,
      `Flaky, ${dates[1]}, <b>x</b> · aaaaaaaaaa, pass rate 50%, k = 2`,
      `Failed, ${dates[2]}, Plan · bbbbbbbbbb, pass rate 0%, k = 2`,
    ];
    await expect(segments(panel)).toHaveCount(3);
    for (const [i, name] of names.entries()) await expect(segments(panel).nth(i)).toHaveAccessibleName(name);
    const marks = await segments(panel).evaluateAll(items => items.map(item => Array.from(item.children, mark => ({
      color: getComputedStyle(mark).backgroundColor, height: mark.getBoundingClientRect().height,
    }))));
    const [pass, flaky, fail] = await Promise.all(['--chart-1', '--chart-2', '--chart-5'].map(name => token(page, name)));
    expect(marks.map(shape => shape.map(mark => mark.color))).toEqual([[pass], [flaky, flaky], [fail]]);
    expect(marks[1][0].height + marks[1][1].height).toBeLessThan(marks[0][0].height);
    expect(marks[2][0].height).toBeLessThan(marks[0][0].height / 2);
    const under = await surface(page, '--glass', '--ground');
    for (const color of [pass, flaky, fail]) expect(await contrast(page, color, under)).toBeGreaterThanOrEqual(3);

    await segments(panel).nth(1).hover();
    const tooltip = page.locator('[data-slot="tooltip-content"]');
    for (const text of ['Flaky', dates[1], '<b>x</b> · aaaaaaaaaa', 'Pass rate 50%, k = 2']) await expect(tooltip).toContainText(text);
    await expect(page.locator('b')).toHaveCount(0);
    expect((await new AxeBuilder({ page }).analyze()).violations.map(v => v.id)).toEqual([]);

    await panel.getByRole('combobox', { name: 'Plan' }).selectOption('b'.repeat(64));
    await expect(tracker(panel)).toHaveAccessibleName('Latest 1 of 1: 0 passed, 0 flaky, 1 failed');
    await expect(segments(panel)).toHaveCount(1);
  });

  test(`merged pull requests appear as amber lines and text in the ${theme} theme`, async ({ page }) => {
    await saveTheme(page, theme);
    const pulls = { 1: 41, 2: 41, 5: 42, 6: 43, 7: 0, 8: 1.5, 9: '44' };
    const panel = await openSeeded(page, 'Evals', { evals: many(40, i => i in pulls ? { pull: pulls[i] } : {}) });
    const lines = passRate(panel).locator('.recharts-reference-line-line');
    await expect(lines).toHaveCount(3);
    const accent = await token(page, '--accent');
    for (const line of await lines.all()) await expect(line).toHaveCSS('stroke', accent);
    expect(await contrast(page, accent, await surface(page, '--glass', '--ground'))).toBeGreaterThanOrEqual(3);
    // The first evaluation of each number anchors its line.
    const x = async item => { const box = await item.boundingBox(); return box.x + box.width / 2; };
    for (const [i, row] of [1, 5, 6].entries())
      expect(await x(lines.nth(i))).toBeCloseTo(await x(passRate(panel).locator('circle').nth(row)), 0);
    // PR 42 and PR 43 are one point apart, so only the newer label fits.
    const labels = passRate(panel).getByText(/^PR \d+$/);
    await expect(labels).toHaveText(['PR 41', 'PR 43']);
    const [left, right] = [await labels.nth(0).boundingBox(), await labels.nth(1).boundingBox()];
    expect(left.x + left.width).toBeLessThan(right.x);
    const created = await page.evaluate(dates => dates.map(date => new Date(date).toLocaleString()),
      [1, 5, 6].map(i => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()));
    await expect(panel.getByRole('list', { name: 'Merged pull requests' }).getByRole('listitem')).toHaveText(
      [41, 42, 43].map((pull, i) => `PR ${pull} first evaluated ${created[i]}`));
    expect((await new AxeBuilder({ page }).analyze()).violations.map(v => v.id)).toEqual([]);
  });
}

test('evaluations without a pull request number add nothing to the chart', async ({ page }) => {
  const versioned = { ...demo, workflowVersion: 7 };
  const panel = await openSeeded(page, 'Evals', { evals: [versioned, { ...versioned, pull: -1 }, { ...versioned, pull: null }] });
  await expect(passRate(panel).locator('circle')).toHaveCount(3);
  await expect(passRate(panel).locator('.recharts-reference-line')).toHaveCount(0);
  await expect(panel.getByRole('list', { name: 'Merged pull requests' })).toHaveCount(0);
  await expect(panel).not.toContainText(/PR \d|Merged/);
});

test('markers on the first and last points keep their lines and full labels on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const long = 1234567890123456;
  for (const [first, last] of [[42, 43], [42, long], [long, 43]]) {
    await page.unrouteAll();
    const panel = await openSeeded(page, 'Evals', { evals: many(60, i => ({ 0: { pull: first }, 59: { pull: last } })[i] ?? {}) });
    const lines = passRate(panel).locator('.recharts-reference-line-line');
    await expect(lines).toHaveCount(2);
    const x = async item => { const box = await item.boundingBox(); return box.x + box.width / 2; };
    for (const [line, point] of [[lines.first(), 'first'], [lines.last(), 'last']])
      expect(Math.abs(await x(line) - await x(passRate(panel).locator('circle')[point]()))).toBeLessThan(1);
    const labels = passRate(panel).getByText(/^PR \d+$/);
    await expect(labels).toHaveText([`PR ${first}`, `PR ${last}`]);
    const svg = await passRate(panel).locator('svg.recharts-surface').boundingBox();
    const [left, right] = [await labels.first().boundingBox(), await labels.last().boundingBox()];
    expect(left.x).toBeGreaterThanOrEqual(svg.x);
    expect(left.x + left.width).toBeLessThan(right.x);
    expect(right.x + right.width).toBeLessThanOrEqual(svg.x + svg.width);
  }
});

test('collision checks use the position of a label moved inside the chart edge', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const panel = await openSeeded(page, 'Evals', {
    evals: many(60, i => ({ 32: { pull: 42 }, 59: { pull: 1234567890123456 } })[i] ?? {}),
  });
  await expect(passRate(panel).locator('.recharts-reference-line-line')).toHaveCount(2);
  await expect(passRate(panel).getByText(/^PR \d+$/)).toHaveText(['PR 1234567890123456']);
});

test('pull request lines survive evaluations that share a timestamp', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals', { evals: [{ ...demo, pull: 43 }, { ...demo, pull: 42 }, demo] });
  await expect(passRate(panel).locator('.recharts-reference-line-line')).toHaveCount(2);
});

test('the tracker keeps only the latest 60 evaluations', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals', { evals: many(75, i => i < 15 ? evals[1] : {}) });
  await expect(tracker(panel)).toHaveAccessibleName('Latest 60 of 75: 60 passed, 0 flaky, 0 failed');
  await expect(segments(panel)).toHaveCount(60);
  const first = await page.evaluate(created => new Date(created).toLocaleString(), new Date(Date.UTC(2026, 0, 1, 0, 15)).toISOString());
  await expect(segments(panel).first()).toHaveAccessibleName(new RegExp(first));
  await page.setViewportSize({ width: 390, height: 800 });
  // The charts follow a resize on a later frame.
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const [strip, last] = [await tracker(panel).boundingBox(), await segments(panel).last().boundingBox()];
  expect(last.x + last.width).toBeLessThanOrEqual(strip.x + strip.width);
});

test('the tracker is one Tab stop with arrow, Home, End and Escape keys', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals', { evals: outcomeRows.toReversed() });
  const tooltip = page.locator('[data-slot="tooltip-content"]');
  await panel.getByRole('combobox', { name: 'Plan' }).focus();
  await page.keyboard.press('Tab');
  await expect(segments(panel).nth(2)).toBeFocused();
  await expect(tooltip).toContainText('Failed');
  for (const [key, i, text] of /** @type {const} */ ([
    ['ArrowRight', 2, 'Failed'], ['ArrowLeft', 1, 'Flaky'], ['ArrowLeft', 0, 'Passed'], ['ArrowLeft', 0, 'Passed'],
    ['ArrowRight', 1, 'Flaky'], ['End', 2, 'Failed'], ['Home', 0, 'Passed'],
  ])) {
    await page.keyboard.press(key);
    await expect(segments(panel).nth(i)).toBeFocused();
    await expect(tooltip).toHaveCount(1);
    await expect(tooltip).toContainText(text);
  }
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);
  await expect(segments(panel).first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(passRate(panel).locator('svg.recharts-surface')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(segments(panel).first()).toBeFocused();
});

test('the bar stays in view without covering a focused control', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 400 });
  const panel = await openSeeded(page, 'Evals');
  await panel.getByRole('group', { name: 'Failure causes' }).locator('svg.recharts-surface').focus();
  const bar = page.getByRole('banner');
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
  expect((await bar.boundingBox()).y).toBe(0);
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Shift+Tab');
    const [focused, edge] = await page.evaluate(() => {
      const { top, height } = document.activeElement.getBoundingClientRect();
      return [height < innerHeight / 2 ? top : Infinity, document.querySelector('header').getBoundingClientRect().bottom];
    });
    expect(focused).toBeGreaterThanOrEqual(edge);
  }
});

test('visiting every tab and using the tracker and charts sends only same-origin GET requests', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    const violations = [];
    Object.assign(window, { violations });
    document.addEventListener('securitypolicyviolation', event => violations.push(event.violatedDirective));
  });
  const requests = [];
  page.on('request', request => requests.push([request.method(), new URL(request.url()).origin]));
  const panel = await openSeeded(page, 'Evals', { evals: many(5, i => ({ pull: 40 + i, passRate: 0.5 })) });
  await panel.getByRole('combobox', { name: 'Plan' }).selectOption(demo.planDigest);
  await segments(panel).first().hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toBeVisible();
  await segments(panel).last().focus();
  await page.keyboard.press('Home');
  await passRate(panel).locator('circle').first().hover();
  await expect(passRate(panel).locator('.recharts-default-tooltip')).toBeVisible();
  for (const name of tabs) {
    await page.getByRole('tab', { name }).click();
    await expect(page.getByRole('tabpanel', { name }).locator('[data-slot="card"]').first()).toBeVisible();
  }
  expect(new Set(requests.map(String))).toEqual(new Set(['GET,' + baseURL]));
  expect(await page.evaluate(() => window['violations'])).toEqual([]);
});
