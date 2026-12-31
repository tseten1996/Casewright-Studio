import { once } from 'node:events';
import { resolve } from 'node:path';
import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { makeServer } from '../src/server.js';
import { approve, openMoreRuns, openScenario } from './helpers.js';
import plan from '../examples/sample.json' with { type: 'json' };

test.skip(process.env.CASEWRIGHT_DOCS_SCREENSHOTS !== '1', 'Opt in to refresh documentation images');
test.use({ contextOptions: { reducedMotion: 'reduce' }, locale: 'en-US', timezoneId: 'UTC' });

const now = '2026-12-22T12:00:00Z';

test.beforeEach(async ({ page }) => {
  // Tall enough to show both panes and every dialog without scrolling.
  await page.setViewportSize({ width: 1280, height: 1040 });
  await page.addInitScript(() => localStorage.setItem('casewright-theme', 'dark'));
  await page.clock.setFixedTime(now);
  await page.goto('/');
});

// Keep images small enough to load quickly in the docs. Pass a higher limit only with a reason.
async function save(target, file, { mask = [], limit = 60000 } = {}) {
  const { theme, line, fonts } = await target.evaluate(async () => {
    await document.fonts.ready;
    const root = document.documentElement;
    return {
      theme: root.dataset.theme,
      line: getComputedStyle(root).getPropertyValue('--line'),
      fonts: [...document.fonts].map(font => font.status),
    };
  });
  expect(theme, 'Captures must use Dark IDE').toBe('dark');
  expect(fonts, 'Bundled fonts must load before a capture').toEqual(['loaded', 'loaded']);
  const png = await target.screenshot({
    path: resolve(process.cwd(), 'docs', file),
    animations: 'disabled', caret: 'hide', scale: 'css', mask, maskColor: line,
  });
  expect(png.length).toBeLessThanOrEqual(limit);
}

async function capture(panel, name, options) {
  // Moving a dialog before its first paint can leave some text a pixel off.
  await panel.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  // Rounded corners, centering on a half pixel and part-pixel heights expose the page behind the dialog.
  const style = await panel.evaluate(element => {
    const before = element.getAttribute('style');
    element.style.borderRadius = '0';
    element.style.margin = '0';
    if (element.matches('dialog')) element.style.height = Math.ceil(element.getBoundingClientRect().height) + 'px';
    return before;
  });
  // A scrolling pane would cut off anything that does not fit. Allow for part-pixel edges.
  await panel.scrollIntoViewIfNeeded();
  await expect(panel, 'The whole panel must be in view').toBeInViewport({ ratio: 0.999 });
  expect(await overflow(panel), 'The panel must not scroll').toBeLessThanOrEqual(0);
  const page = panel.page();
  await page.mouse.move(0, 0);
  await expect(page.locator('#toast')).toBeHidden();
  await save(panel, 'screenshots/' + name + '.png', options);
  // Every modal reuses one dialog, so remove the capture styles before the next image.
  await panel.evaluate((element, style) => {
    if (style === null) element.removeAttribute('style');
    else element.setAttribute('style', style);
  }, style);
}

function overflow(locator) {
  return locator.evaluate(element => element.scrollHeight - element.clientHeight);
}

const region = (page, name) => page.getByRole('region', { name, exact: true });
const scenarioPane = page => page.locator('main > div').filter({ has: region(page, 'Scenario') });
const codePane = page => page.locator('main > div').filter({ has: region(page, 'Test runs') });
// The whole scenario pane holds more text than a dialog. The larger image measured 66,600 bytes.
const paneLimit = 70000;

for (const font of ['host-grotesk', 'atkinson-hyperlegible-mono']) {
  test(`capture is refused when ${font} has not loaded`, async ({ page }) => {
    await page.route(`**/fonts/${font}.woff2`, route => route.abort());
    await page.reload();
    await expect(save(page, 'studio.png')).rejects.toThrow('Bundled fonts');
  });
}

test('capture is refused in Crisp Daylight', async ({ page }) => {
  await page.getByRole('button', { name: 'Light theme', exact: true }).click();
  await expect(save(page, 'studio.png')).rejects.toThrow('Dark IDE');
});

test('main workspace with the sample loaded', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1040 });
  await expect(region(page, 'Human approval gate').getByRole('button', { name: 'Approve test' })).toBeEnabled();
  await expect(region(page, 'Saved workflows')).toContainText('No saved workflows yet.');
  // Select the final assertion, which finds the bug in the sample form.
  await page.getByRole('button', { name: 'Line 9 in spec' }).click();
  await expect(region(page, /^Test steps/).locator('li[aria-current]')).toContainText('Has count “0”');
  await expect(page.locator('#preview .active')).toContainText('toHaveCount(0)');
  await page.locator('#preview').blur();
  await page.mouse.move(0, 0);
  for (const pane of [scenarioPane(page), codePane(page)]) expect(await overflow(pane)).toBeLessThanOrEqual(0);
  // The full workspace includes every pane and the highlighted code. Measured at 222,000 bytes.
  await save(page, 'studio.png', { limit: 230000 });
});

test('example scenario and steps', async ({ page }) => {
  // End the image just below the pane's last control.
  await page.setViewportSize({ width: 1280, height: 980 });
  await page.getByRole('button', { name: 'Load example' }).click();
  await page.locator('#submit').click();
  const steps = region(page, /^Test steps/);
  await expect(steps.getByRole('listitem')).toHaveCount(5);
  // Each line label stays unavailable until the server has checked the plan.
  await expect(steps.getByRole('button', { name: /^Lines? .+ in spec/ })).toHaveCount(5);
  await capture(scenarioPane(page), 'example', { limit: paneLimit });
});

test('new test with a requirement and no steps', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 920 });
  await page.locator('#new').click();
  await page.locator('#submit').click();
  await openScenario(page);
  await page.getByLabel('Test name').fill(plan.title);
  await page.getByLabel('Start URL').fill('/demo');
  const requirement = page.getByLabel(/^Requirement/);
  await requirement.fill('Show a validation message and keep the driver list empty.');
  await requirement.blur();
  await expect(page.locator('#total')).toHaveText('0');
  await capture(scenarioPane(page), 'new-test', { limit: paneLimit });
});

test('recorder setup for the sample form', async ({ page }) => {
  await page.locator('#record').click();
  await expect(page.locator('#record-url')).toHaveValue('/demo');
  const dialog = page.getByRole('dialog');
  await capture(dialog, 'record');
  // Dialogs share one element, so a leftover style would change the next image.
  await expect(dialog).not.toHaveAttribute('style');
});

test('import with a recording selected', async ({ page }) => {
  await page.locator('#open').click();
  await page.locator('#file').setInputFiles('examples/recording.txt');
  await capture(page.getByRole('dialog'), 'import');
});

test('editing the count assertion', async ({ page }) => {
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

test('approved test ready to export', async ({ page }) => {
  await approve(page);
  // Highlighted code on a dark background compresses less than the other panels.
  await capture(region(page, 'Human approval gate').locator('..'), 'export', { limit: 80000 });
});

test('blueprint mapping and scaffold contract checks', async ({ page }) => {
  await page.getByRole('button', { name: 'Blueprint', exact: true }).click();
  await page.getByRole('button', { name: 'Load example', exact: true }).click();
  const approveButton = page.getByRole('button', { name: 'Approve blueprint', exact: true });
  await expect(approveButton).toBeEnabled();
  await expect(region(page, 'Findings')).toContainText('No findings.');
  await capture(region(page, 'Mapping'), 'blueprint-mapping');

  const dialog = page.getByRole('dialog');
  await approveButton.click();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Approve version', exact: true }).click();
  await page.getByRole('button', { name: 'Preview scaffold', exact: true }).click();
  await page.getByRole('button', { name: 'Run contract checks', exact: true }).click();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Run checks', exact: true }).click();
  // The worker can take up to 15 seconds.
  await expect(page.getByRole('status', { name: 'Contract check results' })).toHaveText(
    '2 contract checks passed. 1 protocol check not run. 5 behavior tests to implement.', { timeout: 20000 });
  const results = page.locator('#scaffold-results');
  // The results have no padding of their own, so their text would touch the image edge.
  await results.evaluate(element => { element.style.paddingInline = '16px'; });
  await capture(results, 'scaffold-checks');
});

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

// Pickers show the start of a random ID. Changing the ID itself would break later requests.
async function fixDisplayedId(picker) {
  await picker.locator('option').evaluate(option => {
    option.textContent = option.textContent.replace(/[0-9a-f]{6}$/, '1a2b3c');
  });
  await expect(picker.locator('option')).toHaveText(/ · 1a2b3c$/);
}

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
  await openMoreRuns(page);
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
  await openMoreRuns(page);
  await page.locator('#request-proof').click();
  await page.getByRole('button', { name: 'Run proof' }).click();
  await expect(page.getByRole('button', { name: 'Copy PR summary' })).toBeVisible();
  await capture(page.getByRole('dialog'), 'proof');
});

test('saved project, knowledge base entry and workflow list', async ({ page }) => {
  // A private server keeps saved entries out of the main workspace image.
  const studio = makeServer(':memory:');
  try {
    await page.goto(await listen(studio));
    await page.locator('#save-revision').click();
    await page.getByRole('button', { name: 'Create project' }).click();
    await expect(page.locator('#project-status')).toContainText('v1 · Saved');

    await page.route('**/api/projects/history', async route => {
      const response = await route.fetch();
      const json = await response.json();
      for (const revision of json.revisions) revision.saved = now;
      await route.fulfill({ response, json });
    });
    await page.locator('#projects').click();
    const projects = page.getByRole('dialog', { name: 'Local projects' });
    await expect(projects.locator('#project-info')).toHaveText('First revision · Draft');
    await expect(projects.getByRole('button', { name: 'Delete all local baselines…' })).toBeVisible();
    await fixDisplayedId(projects.locator('#project-list'));
    await capture(projects, 'projects');
    await projects.getByRole('button', { name: 'Cancel' }).click();

    await approve(page);
    // Record results first so the entry has a confidence score.
    await page.locator('#compare').click();
    await expect(page.getByRole('status', { name: 'Run results' }))
      .toContainText('Only the faulty build failed', { timeout: 45000 });
    await page.locator('#save-knowledge').click();
    const entry = page.getByRole('dialog', { name: 'Save to knowledge base' });
    const summary = entry.getByLabel(/^Workflow summary/);
    await summary.fill('Verify that submitting a blank license shows an error and leaves the driver list empty.');
    await summary.blur();
    await capture(entry, 'save-workflow');
    await entry.getByRole('button', { name: 'Save workflow' }).click();

    const workflows = region(page, 'Saved workflows');
    await expect(workflows).toContainText('Draft · v1');
    await expect(workflows).toContainText('Approved · Knowledge base v1');
    await expect(workflows.getByRole('button', { name: 'Save approved specs' })).toBeVisible();
    await capture(workflows, 'workflows');

    await page.locator('#knowledge').click();
    const knowledge = page.getByRole('dialog', { name: 'Knowledge base' });
    await expect(knowledge.locator('#workflow-status')).toHaveText(
      'Version 1 loaded. Confidence: 100% · 1 clean run · 0 failures · 1 expected faulty-build failure excluded');
    await fixDisplayedId(knowledge.locator('#workflow'));
    // The full plan, outcome and spec digest hold more text than the other dialogs.
    await capture(knowledge, 'knowledge', { limit: 80000 });
  } finally {
    studio.close();
  }
});

test('confirmation and passing run of a local app', async ({ page }) => {
  const app = makeServer(':memory:');
  let studio;
  try {
    // The images show this origin, so the port must stay the same.
    const target = await listen(app, 4390);
    studio = makeServer(':memory:', target);
    await page.goto(await listen(studio));
    await openScenario(page);
    await page.getByLabel('Start URL').fill(target + '/demo');
    await approve(page);
    await page.locator('#run-local').click();
    const dialog = page.getByRole('dialog', { name: 'Run against this local app?' });
    await expect(dialog.locator('#run-target')).toHaveText(target + '/demo');
    await capture(dialog, 'local-confirm');

    // Real run times vary, so show a fixed duration beside the real result.
    await page.route('**/api/local', async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.durationMs = 1000;
      await route.fulfill({ response, json });
    });
    await dialog.getByRole('checkbox').check();
    await dialog.getByRole('button', { name: 'Start run' }).click();
    const report = page.getByRole('status', { name: 'Run results' });
    await expect(report).toContainText('Local app · Passed · 1.0s', { timeout: 20000 });
    await expect(report).toContainText('Navigation · GET /demo · 200');
    await expect(report).not.toContainText('Loading');
    await capture(region(page, 'Test runs'), 'local');
  } finally {
    studio?.close();
    app.close();
  }
});

async function openDashboardTab(page, name) {
  // The panels sit side by side from 1024px.
  await page.setViewportSize({ width: 1040, height: 1040 });
  await page.goto('/dashboard');
  const tab = page.getByRole('tab', { name });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await tab.blur();
  // Keep chart tooltips hidden when the panel scrolls into view.
  await page.mouse.move(0, 0);
  // Include the tabs, so each image shows where Evals, Activity, Runs and Coverage are.
  return { view: page.getByRole('main'), panel: page.getByRole('tabpanel', { name }) };
}

test('Dashboard Evals for one plan', async ({ page }) => {
  const planDigest = 'a'.repeat(64);
  const evals = [0, 1, 0, 1, 2].map((failures, index) => ({
    created: `2026-12-${22 - index}T10:00:00.000Z`,
    planDigest, label: 'Reject a blank license number', k: 2,
    passes: 2 - failures, failures, passRate: (2 - failures) / 2, passAtK: failures < 2, flaky: failures === 1,
    medianMs: 200, causes: failures ? { 'timed out': failures } : {},
  }));
  await page.route('/api/dashboard/evals', route => route.fulfill({ json: { evals } }));
  const { view, panel } = await openDashboardTab(page, 'Evals');
  await panel.getByRole('combobox', { name: 'Plan' }).selectOption(planDigest);
  await expect(panel.locator('svg.recharts-surface')).toHaveCount(3);
  await expect(panel.getByRole('status', { name: 'Evaluation health' })).toContainText('Some evaluations missed pass@k');
  // The tabs, verdict, charts and cause list hold more detail than a single dialog. Measured at 85,600 bytes.
  await capture(view, 'dashboard-evals', { limit: 90000 });
});

test('Dashboard Activity for repairs and proof', async ({ page }) => {
  const created = '2026-12-22T10:00:00.000Z';
  const proposal = { kind: 'repair', provider: 'mock', accepted: true, decision: 'added', count: 3 };
  await page.route('/api/dashboard/activity', route => route.fulfill({ json: {
    runs: [],
    repairs: { total: 4, groups: [proposal,
      { ...proposal, accepted: false, decision: 'discarded', count: 1 }] },
    proofs: { total: 2, byVerdict: { passed: 1, cancelled: 1 },
      recent: [{ created, verdict: 'passed' }, { created: '2026-12-21T10:00:00.000Z', verdict: 'cancelled' }] },
  } }));
  const { view, panel } = await openDashboardTab(page, 'Activity');
  await expect(panel.locator('svg.recharts-surface')).toHaveCount(2);
  await capture(view, 'dashboard-activity');
});

test('Dashboard Coverage for two requirements', async ({ page }) => {
  await page.route('/api/dashboard/coverage', route => route.fulfill({ json: {
    coverage: 0.5,
    requirements: [
      { key: 'Reject a blank license number.', scenarios: [{ key: 'project/blank', confidence: 'verified' }], missing: [] },
      { key: 'Accept at most 10 drivers.', scenarios: [{ key: 'project/deleted', confidence: 'inferred' }],
        unverified: 'no scenario', missing: ['negative', 'boundary'] },
    ],
    scenarios: [
      { key: 'project/blank', title: 'Reject a blank license number', version: 2, status: 'passing' },
      { key: 'project/copy', title: 'Blank license copy', version: 1, status: 'older than 7 days' },
      { key: 'project/deleted', status: 'workflow missing' },
    ],
    duplicates: [['project/blank', 'project/copy']],
    dependencies: [{ kind: 'api_endpoint', key: 'POST /drivers', scenarios: ['project/blank'] }],
  } }));
  const { view, panel } = await openDashboardTab(page, 'Coverage');
  await expect(panel.getByText('1 of 2 proven by a current passing scenario (50%)', { exact: true })).toBeVisible();
  await expect(panel.getByText('Unverified: no scenario', { exact: true })).toBeVisible();
  await expect(panel.getByText('negative, boundary', { exact: true })).toBeVisible();
  // The tabs and four tables of text hold more detail than a single dialog. Measured at 71,147 bytes.
  await capture(view, 'dashboard-coverage', { limit: 75000 });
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
