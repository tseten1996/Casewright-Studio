import { resolve } from 'node:path';
import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import plan from '../examples/sample.json' with { type: 'json' };

test.skip(process.env.CASEWRIGHT_DOCS_SCREENSHOTS !== '1', 'Opt in to refresh documentation images');
test.use({ contextOptions: { reducedMotion: 'reduce' }, locale: 'en-US', timezoneId: 'UTC' });

const now = '2026-12-22T12:00:00Z';
const wide = { width: 1440, height: 1030 };

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.clock.setFixedTime(now);
  await page.goto('/');
});

// Keep images small enough to load quickly in the docs. Pass a higher limit only with a reason.
async function save(target, file, { mask = [], limit = 60000 } = {}) {
  const fonts = await target.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].map(font => font.status);
  });
  expect(fonts, 'Bundled fonts must load before a capture').toEqual(['loaded', 'loaded']);
  const png = await target.screenshot({
    path: resolve(process.cwd(), 'docs', file),
    animations: 'disabled', caret: 'hide', scale: 'css', mask,
    // Matches --line in web/style.css.
    maskColor: 'oklch(31% 0.01 250)',
  });
  expect(png.length).toBeLessThanOrEqual(limit);
}

async function capture(panel, name, options) {
  // Rounded corners, centering on a half pixel and part-pixel heights expose the page behind the dialog.
  await panel.evaluate(element => {
    element.style.borderRadius = '0';
    element.style.margin = '0';
    if (element.matches('dialog')) element.style.height = Math.ceil(element.getBoundingClientRect().height) + 'px';
  });
  const page = panel.page();
  await page.mouse.move(0, 0);
  await expect(page.locator('#toast')).toBeHidden();
  await save(panel, 'screenshots/' + name + '.png', options);
}

for (const font of ['host-grotesk', 'atkinson-hyperlegible-mono']) {
  test(`capture is refused when ${font} has not loaded`, async ({ page }) => {
    await page.route(`**/fonts/${font}.woff2`, route => route.abort());
    await page.reload();
    await expect(save(page, 'studio.png')).rejects.toThrow('Bundled fonts');
  });
}

test('main workspace with the sample loaded', async ({ page }) => {
  await page.setViewportSize(wide);
  await expect(page.locator('#approve')).toBeEnabled();
  await expect(page.locator('#total')).toHaveText('5');
  await expect(page.locator('#workflow-list')).toHaveText('No saved workflows yet.');
  // End the image between two buttons so neither is cut off.
  await expect(page.locator('#compare')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#replay')).not.toBeInViewport();
  // The full workspace includes every card and the highlighted code, so it needs more than one panel.
  await save(page, 'studio.png', { limit: 220000 });
});

test('example scenario and steps', async ({ page }) => {
  await page.locator('#example').click();
  await page.locator('#submit').click();
  await expect(page.locator('#total')).toHaveText('5');
  const panels = page.locator('.stack').first();
  // Fit both cards within the PNG budget.
  await panels.evaluate(element => { element.style.zoom = '0.9'; });
  await capture(panels, 'example');
});

test('new test with a requirement and no steps', async ({ page }) => {
  await page.locator('#new').click();
  await page.locator('#submit').click();
  await page.getByLabel('Test name').fill(plan.title);
  await page.getByLabel('Start URL').fill('/demo');
  const requirement = page.getByLabel(/^Requirement/);
  await requirement.fill('Show a validation message and keep the driver list empty.');
  await requirement.blur();
  await expect(page.locator('#total')).toHaveText('0');
  await capture(page.locator('.stack').first(), 'new-test');
});

test('recorder setup for the sample form', async ({ page }) => {
  await page.locator('#record').click();
  await expect(page.locator('#record-url')).toHaveValue('/demo');
  await capture(page.getByRole('dialog'), 'record');
});

test('import with a recording selected', async ({ page }) => {
  await page.locator('#open').click();
  await page.locator('#file').setInputFiles('examples/recording.txt');
  await capture(page.getByRole('dialog'), 'import');
});

test('editing the count assertion', async ({ page }) => {
  // Show the whole form and its buttons without scrolling the dialog.
  await page.setViewportSize(wide);
  await page.locator('[data-edit="4"]').click();
  const dialog = page.getByRole('dialog', { name: 'Edit step 5' });
  await expect(dialog.getByLabel('Value', { exact: true })).toHaveValue('0');
  await capture(dialog, 'edit');
});

test('approval review before confirmation', async ({ page }) => {
  await page.locator('#approve').click();
  await expect(page.locator('#reviewed')).not.toBeChecked();
  await capture(page.getByRole('dialog'), 'approval');
});

test('drift-lint waiver before approval', async ({ page }) => {
  for (let step = 5; step >= 2; step--)
    await page.getByRole('button', { name: 'Delete step ' + step }).click();
  await page.locator('#approve').click();
  await page.getByLabel(/Waive plan/).check();
  const reason = page.getByLabel(/Waiver reason/);
  await reason.fill('Demo smoke test.');
  await reason.blur();
  await capture(page.getByRole('dialog'), 'drift-lint');
});

async function approve(page) {
  await page.locator('#approve').click();
  await page.locator('#reviewed').check();
  await page.locator('#submit').click();
  await expect(page.locator('#export')).toBeVisible();
}

test('approved test ready to export', async ({ page }) => {
  await page.setViewportSize(wide);
  await approve(page);
  // Highlighted code on a dark background compresses less than the other panels.
  await capture(page.locator('.output'), 'export', { limit: 80000 });
});

test('comparison of the healthy and faulty demo builds', async ({ page }) => {
  await approve(page);
  // Real run times vary, so show fixed durations beside the real results.
  await page.route('**/api/compare', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.healthy.durationMs = 1000;
    json.faulty.durationMs = 2800;
    await route.fulfill({ response, json });
  });
  await page.locator('#compare').click();
  const report = page.getByRole('status', { name: 'Run results' });
  await expect(report).toContainText('Only the faulty build failed', { timeout: 55000 });
  await expect(report).not.toContainText('Loading');
  await capture(report, 'demo');
});

test('weakened assertion sign-off', async ({ page }) => {
  await approve(page);
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await page.locator('#approve').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('table')).toContainText('Weakened');
  await expect(dialog.getByRole('checkbox', { name: /I accept 1 weakened/ })).toBeVisible();
  await capture(dialog, 'weakened');
});

test('evaluate three healthy demo runs', async ({ page }) => {
  await approve(page);
  await page.getByLabel('Attempts (k)').fill('3');
  await page.getByRole('button', { name: 'Evaluate' }).click();
  const report = page.getByRole('status', { name: 'Run results' });
  await expect(report).toContainText('pass@k: yes · Flaky: no', { timeout: 28000 });
  await expect(report).toContainText('3 passes');
  // Longer durations can wrap and change the height even under a mask.
  const timing = report.getByText(/^(Duration|Slow attempts)/);
  await timing.evaluateAll(rows => {
    for (const row of rows) {
      row.style.whiteSpace = 'nowrap';
      row.style.overflow = 'hidden';
    }
  });
  await capture(report, 'eval', { mask: [timing] });
});

test('proof review before copying the PR summary', async ({ page }) => {
  await approve(page);
  await page.route('**/api/proof', route => route.fulfill({ json: {
    id: '00000000-0000-4000-8000-000000000001',
    markdown: 'Passed: Reject a blank license number',
    scrub: { flagged: [{ reason: 'screenshot', path: 'screenshots/01.png' }] },
    verdict: { verdict: 'passed', redactions: {}, files: ['summary.md'] },
  } }));
  await page.locator('#request-proof').click();
  await page.getByRole('button', { name: 'Run proof' }).click();
  await expect(page.getByRole('button', { name: 'Copy PR summary' })).toBeVisible();
  await capture(page.getByRole('dialog'), 'proof');
});

async function openDashboardTab(page, name) {
  // The panels sit side by side from 1024px.
  await page.setViewportSize({ width: 1040, height: 720 });
  await page.goto('/dashboard');
  await page.getByRole('tab', { name }).click();
  // Keep chart tooltips hidden when the panel scrolls into view.
  await page.mouse.move(0, 0);
  return page.getByRole('tabpanel', { name });
}

test('Dashboard Evals for one plan', async ({ page }) => {
  const planDigest = 'a'.repeat(64);
  const evals = [0, 1, 0, 1, 2].map((failures, index) => ({
    created: `2026-12-${22 - index}T10:00:00.000Z`,
    planDigest, label: 'Reject a blank license number', k: 2,
    passRate: (2 - failures) / 2, passAtK: failures < 2, flaky: failures === 1,
    medianMs: 200, causes: failures ? { 'timed out': failures } : {},
  }));
  await page.route('/api/dashboard/evals', route => route.fulfill({ json: { evals } }));
  const panel = await openDashboardTab(page, 'Evals');
  await panel.getByRole('combobox', { name: 'Plan' }).selectOption(planDigest);
  await expect(panel.locator('svg.recharts-surface')).toHaveCount(3);
  // The side-by-side charts hold more detail than a single dialog.
  await capture(panel, 'dashboard-evals', { limit: 70000 });
});

test('Dashboard Activity for runs, repairs and proof', async ({ page }) => {
  const created = '2026-12-22T10:00:00.000Z';
  const run = { created, kind: 'demo', browser: 'chromium', passed: true };
  const proposal = { kind: 'repair', provider: 'mock', accepted: true, decision: 'added', count: 3 };
  await page.route('/api/dashboard/activity', route => route.fulfill({ json: {
    runs: [run, { ...run, passed: false, cause: 'timed out' },
      { ...run, created: '2026-12-21T10:00:00.000Z', kind: 'local', browser: 'firefox' }],
    repairs: { total: 4, groups: [proposal,
      { ...proposal, accepted: false, decision: 'discarded', count: 1 }] },
    proofs: { total: 2, byVerdict: { passed: 1, cancelled: 1 },
      recent: [{ created, verdict: 'passed' }, { created: '2026-12-21T10:00:00.000Z', verdict: 'cancelled' }] },
  } }));
  const panel = await openDashboardTab(page, 'Activity');
  await expect(panel.locator('svg.recharts-surface')).toHaveCount(4);
  await capture(panel, 'dashboard-activity');
});

// Queue proposals last so later page loads cannot pick up a pending draft.
test('pending proposals in the approval inbox', async ({ page, baseURL }) => {
  await page.locator('#inbox').click();
  const dialog = page.getByRole('dialog', { name: 'Approval inbox' });
  await expect(dialog.getByRole('status')).toHaveText('0 pending');
  const client = new Client({ name: 'docs', version: '1.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/build/src/mcp.js'], env: { PORT: new URL(baseURL).port },
  }));
  try {
    for (const draft of [plan, { ...plan, title: 'Check the license alert', steps: plan.steps.slice(0, 3) }]) {
      const result = await client.callTool({ name: 'propose_plan', arguments: { plan: draft } });
      expect(result.isError).toBeFalsy();
    }
  } finally {
    await client.close();
  }
  // The browser clock does not control the MCP server's timestamps.
  await page.route('**/api/inbox/list', async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const item of json.items) item.created = now;
    await route.fulfill({ response, json });
  });
  await dialog.getByRole('button', { name: 'Refresh' }).click();
  await expect(dialog.getByRole('status')).toHaveText('2 pending');
  await capture(dialog, 'inbox');
});
