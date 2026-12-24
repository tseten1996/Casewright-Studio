import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';

const demo = {
  created: '2026-01-02T10:00:00.000Z', planDigest: 'a'.repeat(64), label: '<b>x</b>',
  k: 2, passRate: 0.5, passAtK: true, flaky: true, medianMs: 200, causes: { 'timed out': 1 },
};
const evals = [demo, {
  ...demo, created: '2026-01-01T10:00:00.000Z', planDigest: 'b'.repeat(64), label: null,
  passRate: 0, passAtK: false, flaky: false, medianMs: 100, causes: { unknown: 2 },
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

async function openSeeded(page, name, { evals: rows = evals, activity: data = activity } = {}) {
  await page.route('/api/dashboard/evals', route => route.fulfill({ json: { evals: rows } }));
  await page.route('/api/dashboard/activity', route => route.fulfill({ json: data }));
  await page.goto('/dashboard');
  await page.getByRole('tab', { name }).click();
  return page.getByRole('tabpanel', { name });
}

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

/** Contrast between two opaque computed colors. */
function contrast(page, ...colors) {
  return page.evaluate(colors => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Canvas unavailable');
    const [light, dark] = colors.map(color => {
      // Chromium returns oklch() as written, so let the canvas convert it to sRGB.
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }).sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  }, colors);
}

const style = (locator, property) => locator.evaluate((element, property) => getComputedStyle(element)[property], property);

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
      await expect(panel.getByRole('status')).toHaveText('No evaluations recorded yet. Run Evaluate in Studio.');
    } else {
      await expect(panel).toContainText('No runs recorded');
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
  await page.route('/api/dashboard/activity', route => route.fulfill({ json: activity }));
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

const chartNames = {
  Evals: ['Pass rate', 'Flaky rate · trailing 10 evaluations', 'Failure causes'],
  Activity: ['Daily runs in UTC', 'Top failure causes', 'Proposals by decision', 'Retained verdicts'],
};
for (const width of [1280, 390]) {
  test(`seeded dashboard is accessible without page scroll at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const panel = await openSeeded(page, 'Connections');
    const table = panel.locator('[data-slot="table-container"]');
    await expect(table.getByRole('row')).toHaveCount(11);
    const scrolls = () => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(await table.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(width === 390);
    for (const name of ['Connections', 'Evals', 'Activity']) {
      await page.getByRole('tab', { name }).click();
      const names = chartNames[name] ?? [];
      const charts = page.getByRole('tabpanel', { name }).locator('[data-slot="chart"]');
      await expect(charts.locator('svg.recharts-surface')).toHaveCount(names.length);
      for (const [i, label] of names.entries()) {
        await expect(charts.nth(i)).toHaveRole('group');
        await expect(charts.nth(i)).toHaveAccessibleName(label);
      }
      expect(await scrolls(), name).toBe(false);
      expect((await new AxeBuilder({ page }).analyze()).violations.map(v => v.id), name).toEqual([]);
    }
  });
}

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
  await page.getByRole('tab', { name: 'Activity' }).click();
  const [passed, failed] = [await token(page, '--chart-1'), await token(page, '--chart-5')];
  const paths = name => page.getByRole('group', { name }).locator('.recharts-bar-rectangle path');
  await expect(paths('Daily runs in UTC')).toHaveCount(3);
  expect(await paths('Daily runs in UTC').evaluateAll(bars => bars.map(bar => getComputedStyle(bar).fill)))
    .toEqual([passed, passed, failed]);
  await expect(paths('Top failure causes')).toHaveCSS('fill', failed);
  await expect(paths('Proposals by decision')).toHaveCount(3);
  for (const bar of await paths('Proposals by decision').all()) await expect(bar).toHaveCSS('fill', await color('--color-primary'));
  await expect(paths('Retained verdicts').first()).toHaveCSS('fill', passed);
  await expect(paths('Retained verdicts').last()).toHaveCSS('fill', await token(page, '--color-muted-foreground'));
  await expect(page.getByText('Failed 1', { exact: true }).locator('[aria-hidden]')).toHaveCSS('background-color', failed);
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

test('Activity panels share rows on desktop and stack on phones', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const panel = await openSeeded(page, 'Activity');
  const names = ['Daily runs (UTC)', 'Top failure causes', 'Agent Repairs', 'Proof Packs'];
  const tops = () => Promise.all([...names.map(name => panel.getByRole('heading', { name, exact: true })),
    panel.getByRole('table', { name: 'Runs by kind and browser' })]
    .map(item => item.evaluate(element => element.getBoundingClientRect().top)));
  const [daily, causes, repairs, proofs, breakdown] = await tops();
  expect(causes).toBe(daily);
  expect(Math.abs(breakdown - daily)).toBeLessThan(20);
  expect(proofs).toBe(repairs);
  expect(repairs).toBeGreaterThan(daily);
  await page.setViewportSize({ width: 390, height: 800 });
  const [dailyPhone, causesPhone, repairsPhone, proofsPhone, breakdownPhone] = await tops();
  const stacked = [dailyPhone, causesPhone, breakdownPhone, repairsPhone, proofsPhone];
  expect(stacked).toEqual(stacked.toSorted((a, b) => a - b));
  expect(new Set(stacked).size).toBe(5);
  const wide = panel.getByRole('group', { name: 'Repair proposals' });
  expect(await wide.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await wide.focus();
  await expect(wide).toBeFocused();
});

test('Activity sets counts and dates in mono and names in the reading font', async ({ page }) => {
  const panel = await openSeeded(page, 'Activity');
  const mono = /^"?Atkinson Hyperlegible Mono/;
  const reading = /^"?Host Grotesk/;
  const proof = panel.getByRole('table', { name: 'Recent verdicts' }).getByRole('row').nth(1);
  await expect(proof.locator('time')).toHaveCSS('font-family', mono);
  await expect(proof.getByRole('cell').nth(1)).toHaveCSS('font-family', reading);
  const runs = panel.getByRole('table', { name: 'Runs by kind and browser' });
  await expect(runs.getByRole('cell').first()).toHaveCSS('font-family', reading);
  await expect(runs.getByRole('cell').nth(2)).toHaveCSS('font-family', mono);
  await expect(runs.getByRole('columnheader', { name: 'Passed' })).toHaveCSS('font-family', reading);
  await expect(panel.getByText('Passed 2', { exact: true }).locator('span').last()).toHaveCSS('font-family', mono);
  const ticks = panel.getByRole('group', { name: 'Top failure causes' }).locator('.recharts-cartesian-axis-tick-value');
  await expect(ticks.first()).toHaveCSS('font-family', mono);
  await expect(ticks.last()).toHaveCSS('font-family', reading);
});

test('failure causes show totals that follow the plan filter', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals');
  await expect(panel.getByText('timed out 1', { exact: true })).toBeVisible();
  await expect(panel.getByText('unknown 2', { exact: true })).toBeVisible();
  await expect(panel.getByText('target not found 0', { exact: true })).toBeVisible();
  await panel.getByRole('combobox', { name: 'Plan' }).selectOption(demo.planDigest);
  await expect(panel.getByText('timed out 1', { exact: true })).toBeVisible();
  await expect(panel.getByText('unknown 0', { exact: true })).toBeVisible();
});

test('failure cause colors stay distinct on a panel, with a gap between segments', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals', { evals: [{ ...demo, causes: { 'timed out': 2, unknown: 1 } }] });
  const card = await token(page, '--color-card');
  const ramp = await Promise.all([1, 2, 3, 4, 5].map(i => token(page, '--chart-cause-' + i)));
  expect(new Set(ramp).size).toBe(5);
  for (const color of ramp) expect(await contrast(page, color, card), color).toBeGreaterThanOrEqual(3);
  const bars = panel.getByRole('group', { name: 'Failure causes' }).locator('.recharts-bar-rectangle path');
  await expect(bars).toHaveCount(2);
  const [lower, upper] = [await bars.nth(0).boundingBox(), await bars.nth(1).boundingBox()];
  expect(lower.y - upper.y - upper.height).toBeCloseTo(1);
});

test('chart tooltips use readable panel colors', async ({ page }) => {
  const panel = await openSeeded(page, 'Evals');
  const card = await token(page, '--color-card');
  const check = async (chart, target) => {
    await target.hover();
    const tooltip = chart.locator('.recharts-default-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveCSS('background-color', card);
    await expect(tooltip).toHaveCSS('box-shadow', 'none');
    for (const text of await tooltip.locator('.recharts-tooltip-label, .recharts-tooltip-item').all())
      expect(await contrast(page, await style(text, 'color'), card)).toBeGreaterThanOrEqual(4.5);
  };
  const evalsChart = panel.getByRole('group', { name: 'Pass rate', exact: true });
  await check(evalsChart, evalsChart.locator('circle').first());
  await page.getByRole('tab', { name: 'Activity' }).click();
  const runsChart = page.getByRole('group', { name: 'Daily runs in UTC' });
  await check(runsChart, runsChart.locator('.recharts-bar-rectangle path').first());
});

test('the last daily-runs date fits inside the chart', async ({ page }) => {
  const runs = Array.from({ length: 12 }, (_, i) => ({ ...run, created: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
  await page.setViewportSize({ width: 390, height: 800 });
  await openSeeded(page, 'Activity', { activity: { ...activity, runs } });
  const chart = page.getByRole('group', { name: 'Daily runs in UTC' });
  const last = chart.locator('.recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value').last();
  await expect(last).toHaveText('Jan 12');
  const [label, surface] = [await last.boundingBox(), await chart.boundingBox()];
  expect(label.x + label.width).toBeLessThanOrEqual(surface.x + surface.width);
});

test('a single failure stays visible among many passes', async ({ page }) => {
  const runs = [...Array(499).fill(run), { ...run, passed: false, cause: 'timed out' }];
  await openSeeded(page, 'Activity', { activity: { ...activity, runs } });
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
  await openSeeded(page, 'Activity', { activity: { ...activity, runs } });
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

test('numeric Activity columns are right-aligned', async ({ page }) => {
  const panel = await openSeeded(page, 'Activity');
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
  for (const target of [panel, panel.getByRole('combobox'), surface]) {
    await page.keyboard.press('Tab');
    await expect(target).toBeFocused();
    await expect(target).toHaveCSS('outline-style', 'solid');
    await expect(target).toHaveCSS('outline-width', '2px');
    await expect(target).toHaveCSS('outline-color', ring);
  }
});

test('Dashboard shares the Studio theme', async ({ page }) => {
  await page.goto('/');
  const studio = {};
  for (const name of ['--ground', '--panel', '--ink', '--line', '--focus']) studio[name] = await token(page, name);
  await page.goto('/dashboard');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'dark');
  await expect(page.locator('body')).toHaveCSS('background-color', studio['--ground']);
  await expect(page.locator('body')).toHaveCSS('color', studio['--ink']);
  const panel = page.locator('[data-slot="card"]');
  await expect(panel).toHaveCSS('background-color', studio['--panel']);
  await expect(panel).toHaveCSS('border-top-color', studio['--line']);
  await expect(panel).toHaveCSS('border-top-left-radius', '10px');
  expect(await token(page, '--color-ring')).toBe(studio['--focus']);
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toHaveCSS('font-weight', '500');
  const back = page.getByRole('link', { name: 'Back to Studio' });
  await expect(back).toHaveCSS('color', studio['--ink']);
  await expect(back).toHaveCSS('text-decoration-line', 'underline');
  await back.hover();
  await expect(back).toHaveCSS('color', await token(page, '--color-primary'));
});

test('the system color scheme does not change the dashboard', async ({ page }) => {
  await page.route('/api/dashboard/connections', route => route.fulfill({ json: { connections:
    ['configured', 'not-configured', 'unavailable'].map(status =>
      ({ id: status, label: status, status, reason: 'Synthetic', setup: 'None', envVars: [] })) } }));
  const colors = [];
  for (const colorScheme of /** @type {const} */ (['light', 'dark'])) {
    await page.emulateMedia({ colorScheme });
    await page.goto('/dashboard');
    await expect(page.locator('[data-slot="badge"]')).toHaveCount(3);
    colors.push(await page.locator('[data-slot="tabs-trigger"], [data-slot="badge"], [data-slot="card"]')
      .evaluateAll(elements => elements.map(element => {
        const { color, backgroundColor, borderTopColor } = getComputedStyle(element);
        return [color, backgroundColor, borderTopColor];
      })));
  }
  expect(colors[0]).toHaveLength(7);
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

  for (const [name, path, noun] of [['Evals', 'evals', 'evaluations'], ['Activity', 'activity', 'activity']]) {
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
