import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { approve, openMoreRuns, openScenario } from './helpers.js';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

const sizes = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
let violations, offOrigin;

test.beforeEach(async ({ page, baseURL }) => {
  violations = [];
  offOrigin = [];
  await page.exposeFunction('reportViolation', violation => violations.push(violation));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', event =>
    window['reportViolation'](event.violatedDirective + ' ' + event.blockedURI)));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.protocol !== 'data:' && url.origin !== new URL(baseURL).origin) offOrigin.push(url.href);
  });
  await page.setViewportSize(sizes[0]);
  await page.goto('/');
  await expect(page.locator('#preview')).toContainText('toHaveCount');
});

test.afterEach(() => {
  expect(violations).toEqual([]);
  expect(offOrigin).toEqual([]);
});

async function openBlockedReview(page) {
  for (let step = 5; step >= 2; step--)
    await page.getByRole('button', { name: 'Delete step ' + step }).click();
  await page.locator('#approve').click();
  await expect(page.locator('.findings')).toContainText('plan/no-assertion');
}

async function openInbox(page) {
  await page.route('**/api/inbox/list', route => route.fulfill({ json: { items: [
    { id: '1', created: '2026-12-20T10:00:00Z', source: 'mcp', status: 'pending', title: '<b>Expired license</b>' },
    { id: '2', created: '2026-12-20T09:00:00Z', source: 'mcp', status: 'discarded', title: 'Duplicate driver' },
  ] } }));
  await page.locator('#inbox').click();
  await expect(page.locator('#dialog').getByRole('listitem')).toHaveCount(2);
}

async function expectAccessible(page, scope = 'html') {
  const { violations } = await new AxeBuilder({ page }).include(scope).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }))).toEqual([]);
}

/** Contrast of a computed color against the surface painted next to it. */
function paint(locator, property) {
  return locator.evaluate((element, property) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    // Chromium returns oklch() as written, so let the canvas convert it to sRGB.
    const pixel = color => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data;
    };
    const luminance = color => {
      const [r, g, b] = Array.from(pixel(color), value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const style = getComputedStyle(element);
    // An inset outline is painted over the element. Anything else borders its container.
    let surface = property === 'outlineColor' && parseFloat(style.outlineOffset) < 0 ? element : element.parentElement;
    while (pixel(getComputedStyle(surface).backgroundColor)[3] === 0) surface = surface.parentElement;
    const [light, dark] = [style[property], getComputedStyle(surface).backgroundColor]
      .map(luminance).sort((a, b) => b - a);
    return { contrast: (light + 0.05) / (dark + 0.05), style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  }, property);
}

/** The computed value of a color variable from web/theme.css. */
function token(page, name) {
  return page.evaluate(name => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = `var(${name})`;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, name);
}

async function expectColors(locator, text, background) {
  await expect(locator).toHaveCSS('color', await token(locator.page(), text));
  await expect(locator).toHaveCSS('background-color', await token(locator.page(), background));
}

async function expectFlat(page) {
  expect(await page.evaluate(() => [...document.querySelectorAll('*')]
    .filter(element => element.checkVisibility())
    .flatMap(element => [undefined, '::before', '::after'].map(pseudo => getComputedStyle(element, pseudo)))
    .filter(style => style.boxShadow !== 'none' || style.backgroundImage.includes('gradient')).length)).toBe(0);
}

test('the page links the favicon and shows the mark beside the name', async ({ page }) => {
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/favicon.svg');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('type', 'image/svg+xml');
  const brand = page.locator('.brand');
  await expect(brand).toHaveText(/Casewright\s+Studio/);
  await expect(brand.locator('svg[aria-hidden="true"]')).toBeVisible();
  await expect(brand.locator('svg path')).toHaveCount(2);
});

test('surfaces use the graphite tokens without shadows or gradients', async ({ page }) => {
  await expect(page.locator('html')).toHaveCSS('background-color', 'oklch(0.15 0.005 285)');
  await expect(page.locator('.scenario')).toHaveCSS('background-color', 'oklch(0.18 0.006 285)');
  await expect(page.locator('.editor')).toHaveCSS('background-color', 'oklch(0.13 0.004 285)');
  await expect(page.locator('#preview')).toHaveCSS('background-color', 'oklch(0.13 0.004 285)');
  await expectFlat(page);
  await page.locator('#new').hover();
  await expectFlat(page);
  await page.getByRole('button', { name: /^Edit step 1:/ }).click();
  await expect(page.locator('#dialog')).toHaveCSS('background-color', 'oklch(0.18 0.006 285)');
  await expectFlat(page);
});

test('sections in a pane join with one hairline', async ({ page }) => {
  const [setup, steps] = await Promise.all(['.setup', '.steps'].map(section => page.locator(section).boundingBox()));
  expect(steps.y).toBeCloseTo(setup.y + setup.height, 0);
  await expect(page.locator('.scenario')).toHaveCSS('border-radius', '0px');
  await expect(page.locator('.steps')).toHaveCSS('border-top', '1px solid ' + await token(page, '--line'));
  await expect(page.locator('#runs > div').nth(1)).toHaveCSS('border-top', '1px solid ' + await token(page, '--line'));
  const selected = page.locator('#steps [aria-current="true"]');
  await expect(selected).toHaveCSS('background-color', await token(page, '--line'));
  await expect(selected).toHaveCSS('border-left-width', '0px');
});

test('approve, then export, is the only amber control', async ({ page }) => {
  const amber = async () => {
    await page.mouse.move(0, 0);
    const accent = await token(page, '--accent');
    return page.locator('a, button').evaluateAll((controls, accent) => controls
      .filter(control => !control.closest('dialog') && control.checkVisibility()
        && getComputedStyle(control).backgroundColor === accent)
      .map(control => control.id), accent);
  };
  await expect.poll(amber).toEqual(['approve']);
  await expect(page.locator('#approve')).toHaveCSS('color', await token(page, '--accent-ink'));
  await approve(page);
  await expect.poll(amber).toEqual(['export']);
});

test('amber marks approval, cool marks a run, green and crimson mark its outcome', async ({ page }) => {
  await expect(page.locator('#badge')).toHaveCSS('color', await token(page, '--ink-2'));
  await approve(page);
  await expectColors(page.locator('#badge'), '--accent', '--accent-soft');
  const { promise: held, resolve: release } = Promise.withResolvers();
  await page.route('**/api/run', async route => {
    await held;
    await route.continue();
  });
  const result = page.locator('#report .result').last();
  await page.locator('#good').click();
  await expect(result).toContainText('Launching');
  await expectColors(result, '--cool', '--cool-soft');
  release(undefined);
  await expect(result).toContainText('Passed', { timeout: 28_000 });
  await expectColors(result, '--ok', '--ok-soft');
  await page.locator('#bad').click();
  await expect(result).toContainText('Failed', { timeout: 28_000 });
  await expectColors(result, '--bad', '--bad-soft');
  await expect(result.locator('.snapshots')).not.toContainText('Loading', { timeout: 28_000 });
  // Page snapshots scroll without a tab stop, so this checks contrast only.
  const { violations } = await new AxeBuilder({ page }).include('#report').withRules('color-contrast').analyze();
  expect(violations).toEqual([]);
});

test('the operating system theme does not change page colors', async ({ page }) => {
  const colors = () => page.evaluate(() => [...document.querySelectorAll('html, body, body *')]
    .filter(element => element.checkVisibility())
    .map(element => {
      const { color, backgroundColor, borderTopColor } = getComputedStyle(element);
      return [color, backgroundColor, borderTopColor];
    }));
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  const light = await colors();
  await page.emulateMedia({ colorScheme: 'dark' });
  expect(await colors()).toEqual(light);
});

test('the editor starts near the top and mobile has no horizontal scroll', async ({ page }) => {
  expect((await page.locator('.scenario').boundingBox()).y).toBeLessThanOrEqual(56);
  await page.setViewportSize(sizes[1]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

for (const size of sizes) {
  test(`the whole page has no axe violations at ${size.width}px`, async ({ page }) => {
    await page.setViewportSize(size);
    await expectAccessible(page);
    await page.locator('#steps li').first().hover();
    await expectAccessible(page, '#steps');
    await approve(page);
    await expectAccessible(page);
  });
}

test('step editor, inbox and blocked review have no axe violations', async ({ page }) => {
  await page.getByRole('button', { name: /^Edit step 1:/ }).click();
  await expectAccessible(page, '#dialog');
  await page.keyboard.press('Escape');
  await openInbox(page);
  await expectAccessible(page, '#dialog');
  await page.keyboard.press('Escape');
  await openBlockedReview(page);
  await expectAccessible(page, '#dialog');
});

test('a blocker stacks its rule, message and waiver fields', async ({ page }) => {
  await openBlockedReview(page);
  const finding = page.locator('.findings li');
  const [rule, message, reason] = await Promise.all(
    ['strong', 'p', 'input[type=text]'].map(selector => finding.locator(selector).boundingBox()));
  expect(message.y).toBeGreaterThanOrEqual(rule.y + rule.height);
  expect(reason.y).toBeGreaterThanOrEqual(message.y + message.height);
});

test('inbox actions align right and wrap below the title on mobile', async ({ page }) => {
  await openInbox(page);
  const row = page.locator('#dialog').getByRole('listitem').first();
  const title = row.getByText('<b>Expired license</b>');
  const box = async locator => {
    const { x, y, width, height } = await locator.boundingBox();
    return { top: y, right: x + width, bottom: y + height };
  };
  const discard = row.getByRole('button', { name: 'Discard' });
  expect((await box(discard)).right).toBeCloseTo((await box(row)).right, 0);
  expect((await box(discard)).top).toBeLessThan((await box(row.locator('p'))).bottom);
  await page.setViewportSize(sizes[1]);
  expect((await box(discard)).top).toBeGreaterThanOrEqual((await box(title)).bottom);
  expect((await box(discard)).right).toBeLessThanOrEqual((await box(row)).right);
});

test('dialog output is compact while the preview keeps its minimum height', async ({ page }) => {
  await approve(page);
  await openMoreRuns(page);
  await page.locator('#request-proof').click();
  await page.locator('#submit').click();
  await expect(page.locator('#proof-summary')).toBeVisible({ timeout: 28_000 });
  await page.locator('#content').evaluate(content => content.append(document.createElement('pre')));
  for (const output of await page.locator('#dialog pre').all())
    await expect(output).toHaveCSS('min-height', '0px');
  await expect(page.locator('#preview')).toHaveCSS('min-height', '260px');
});

test('keyboard focus and field borders stand out from their surfaces', async ({ page }) => {
  await approve(page);
  await openScenario(page);
  // Keyboard modality makes programmatic focus match :focus-visible.
  await page.keyboard.press('Tab');
  for (const id of ['name', 'new', 'copy', 'preview', 'export', 'steps [data-select="1"]']) {
    const control = page.locator('#' + id);
    await control.focus();
    const outline = await paint(control, 'outlineColor');
    expect(outline.style, id).toBe('solid');
    expect(outline.width, id).toBeGreaterThanOrEqual(2);
    expect(outline.contrast, id).toBeGreaterThanOrEqual(3);
  }
  for (const id of ['name', 'goal', 'run-browser'])
    expect((await paint(page.locator('#' + id), 'borderTopColor')).contrast, id).toBeGreaterThanOrEqual(3);
});

test('editing an approved plan withdraws export and execution', async ({ page }) => {
  const gated = ['#good', '#bad', '#compare', '#replay', '#evaluate', '#copy'];
  for (const control of gated) await expect(page.locator(control)).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
  await approve(page);
  for (const control of gated) await expect(page.locator(control)).toBeEnabled();
  await expect(page.locator('#export')).toBeVisible();
  const markup = '<img src=x onerror=alert(1)>';
  await page.locator('#name').fill(markup);
  await expect(page.locator('#preview')).toContainText(markup);
  await expect(page.locator('img[src=x]')).toHaveCount(0);
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  for (const control of gated) await expect(page.locator(control)).toBeDisabled();
});

test('the workspace loads and uses the bundled fonts', async ({ page }) => {
  const statuses = await page.evaluate(() => Promise.all(['Host Grotesk', 'Atkinson Hyperlegible Mono']
    .map(async family => (await document.fonts.load('16px "' + family + '"')).map(face => face.status))));
  expect(statuses).toEqual([['loaded'], ['loaded']]);
  await expect(page.locator('body')).toHaveCSS('font-family', /^"Host Grotesk", Inter,/);
  for (const selector of ['h2', 'label', 'button']) {
    const text = page.locator(selector).first();
    await expect(text).toHaveCSS('font-family', /^"Host Grotesk", Inter,/);
    await expect(text).toHaveCSS('font-weight', '500');
  }
  for (const selector of ['#preview', '#steps .idx', '#steps .desc small', '#total', '.num', '#filename'])
    await expect(page.locator(selector).first()).toHaveCSS('font-family', /^"Atkinson Hyperlegible Mono", ui-monospace,/);
});

test('approval works on fallback fonts when the font files fail to load', async ({ page }) => {
  const aborted = new Set();
  await page.route('**/fonts/*.woff2', route => {
    aborted.add(new URL(route.request().url()).pathname);
    return route.abort();
  });
  await page.reload();
  await expect(page.locator('#preview')).toContainText('toHaveCount');
  await expect(page.locator('#export')).toBeHidden();
  await approve(page);
  await expect(page.locator('#export')).toBeVisible();
  await expect.poll(() => [...aborted].sort()).toEqual(['/fonts/atkinson-hyperlegible-mono.woff2', '/fonts/host-grotesk.woff2']);
});

const passed = {
  passed: true, message: 'All <b>checks</b> passed.', durationMs: 1234,
  browser: 'chromium', viewport: { width: 1280, height: 720 }, screenSize: 'desktop',
};
const failed = { ...passed, passed: false, message: '<img src=x> not found', cause: 'target not found', durationMs: 65_432 };

/** Every value is measured, and its container keeps the prose face. */
async function expectMeasured(container, values) {
  const measured = container.locator('.measured');
  await expect(measured).toHaveText(values);
  const cool = await token(container.page(), '--cool');
  for (const value of await measured.all()) {
    await expect(value).toHaveCSS('font-family', /^"Atkinson Hyperlegible Mono", ui-monospace,/);
    await expect(value).toHaveCSS('font-variant-numeric', 'tabular-nums');
    await expect(value).toHaveCSS('color', cool);
  }
  await expect(container).toHaveCSS('font-family', /^"Host Grotesk", Inter,/);
}

const fullText = locator => locator.evaluate(element => element.textContent);
const localTime = (page, date) => page.evaluate(date => new Date(date).toLocaleString(), date);

test('run results set durations apart without changing the text', async ({ page }) => {
  await page.route('**/api/run', route => route.fulfill({ json: route.request().postDataJSON().faulty ? failed : passed }));
  await page.route('**/api/compare', route => route.fulfill({ json: {
    ...passed, outcome: 'difference', advice: 'Keep the <i>count</i> check.', healthy: passed, faulty: failed,
  } }));
  await approve(page);
  const report = page.getByRole('status', { name: 'Run results' });
  const result = report.locator('.result').last();
  for (const [button, text, duration] of [
    ['#good', 'Healthy · Passed · 1.2s · chromium · Desktop (1280 × 720)\nAll <b>checks</b> passed.', '1.2s'],
    ['#bad', 'Faulty · Failed · 65.4s · chromium · Desktop (1280 × 720)\n<img src=x> not found · Cause: target not found', '65.4s'],
  ]) {
    await page.locator(button).click();
    await expect(result).toContainText(duration);
    expect(await fullText(result)).toBe(text);
    await expectMeasured(result, [duration]);
    await expectAccessible(page, '#report');
  }
  await page.locator('#compare').click();
  await expect(result).toContainText('Keep the');
  expect(await fullText(result)).toBe('chromium · Desktop (1280 × 720)\nHealthy · Passed · 1.2s · All <b>checks</b> passed.\n' +
    'Faulty · Failed · 65.4s · <img src=x> not found · Cause: target not found\nKeep the <i>count</i> check.');
  await expectMeasured(result, ['1.2s', '65.4s']);
  await expect(report.locator('b, i, img')).toHaveCount(0);
});

test('local run results set the duration apart when there is one', async ({ page }) => {
  let durationMs = passed.durationMs;
  await page.route('**/api/local-confirm', route => route.fulfill({ json: { confirmation: 'synthetic' } }));
  await page.route('**/api/local', route => route.fulfill({ json: { ...passed, durationMs, requests: [] } }));
  await page.route('**/api/info', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), target: 'http://127.0.0.1:4999' } });
  });
  await page.reload();
  await expect(page.locator('#preview')).toContainText('toHaveCount');
  await openScenario(page);
  await page.locator('#target').fill('http://127.0.0.1:4999/');
  await approve(page);
  for (const [i, [duration, values]] of [[' · 1.2s', ['1.2s']], ['', []]].entries()) {
    const result = page.locator('#report .result').nth(i);
    await page.locator('#run-local').click();
    await page.locator('#content input').check();
    await page.locator('#submit').click();
    await expect(result).toContainText('Passed');
    expect(await fullText(result)).toBe('Local app · Passed' + duration +
      ' · chromium · Desktop (1280 × 720)\nAll <b>checks</b> passed.');
    await expectMeasured(result, values);
    durationMs = undefined;
  }
});

test('evaluation reports set durations and attempt numbers apart', async ({ page }) => {
  const report = {
    attempts: [{ attempt: 1, passed: true }, { attempt: 2, passed: false, failedStep: 3, cause: '<b>timeout</b>' }],
    passes: 1, failures: 1, passRate: 0.5, passAtK: true, flaky: true,
    durationMs: { min: 900, median: 1000, max: 1100, mean: 1001 }, slowAttempts: [1, 2],
    httpErrors: { responses: 4 }, pageErrors: { total: 5 },
  };
  await page.route('**/api/eval', route => route.fulfill({ json: { report } }));
  await approve(page);
  await openMoreRuns(page);
  await page.locator('#evaluate').click();
  const result = page.locator('#report .result');
  await expect(result).toContainText('Attempt 2');
  expect(await result.locator('> div').allTextContents()).toEqual([
    '2 attempts',
    '1 pass · 1 failure · Pass rate: 50%',
    'pass@k: yes · Flaky: yes',
    'Duration (ms): min 900 · median 1000 · max 1100 · mean 1001',
    'Slow attempts: 1, 2',
    'HTTP errors: 4 · Page errors: 5',
    'Attempt 1: pass',
    'Attempt 2: fail · Failed step: 3 · Cause: <b>timeout</b>',
  ]);
  await expectMeasured(result, ['900', '1000', '1100', '1001', '1', '2', '1', '2']);
  await expect(result.locator('b')).toHaveCount(0);
  await expectAccessible(page, '#report');
});

test('saved requests, agent history and saved workflows set dates and versions apart', async ({ page }) => {
  const received = '2026-12-20T10:00:00Z', created = '2026-12-19T09:30:00Z';
  await page.route('**/api/requests/list', route => route.fulfill({ json: { requests: [
    { id: 1, body: '<b>Check</b> the license', received },
  ] } }));
  await page.route('**/api/agent-history', route => route.fulfill({ json: { records: [
    { id: '1', created, provider: '<i>mock</i>', kind: 'repair', accepted: true, decision: 'approved', proposal: { note: '<img src=x>' } },
  ] } }));
  await page.route('**/api/projects/list', route => route.fulfill({ json: { projects: [
    { id: 'p1', title: '<b>Drivers</b>', review: 'Draft', revision: 12 },
  ] } }));
  await page.route('**/api/knowledge/list', route => route.fulfill({ json: [
    { id: 'k1', title: 'Licenses', version: 3 },
  ] }));
  await page.reload();

  const workflows = page.locator('#workflow-list button');
  await expect(workflows).toHaveCount(2);
  expect(await workflows.allTextContents()).toEqual([
    '<b>Drivers</b>Draft · v12No GitHub issue linked',
    'LicensesApproved · Knowledge base v3No GitHub issue linked',
  ]);
  await expect(workflows.first()).toHaveAccessibleName('<b>Drivers</b> Draft · v12 No GitHub issue linked');
  await expectMeasured(workflows.first(), ['v12']);
  await expectMeasured(workflows.last(), ['v3']);

  await page.locator('#saved-requests summary').click();
  const request = page.locator('#request-history .row');
  await expect(request).toHaveCount(1);
  const date = await localTime(page, received);
  expect(await fullText(request)).toBe('<b>Check</b> the license' + date + 'Delete request');
  await expectMeasured(request, [date]);
  await expect(page.locator('#workflow-list b, #request-history b')).toHaveCount(0);
  await expectAccessible(page);

  await page.locator('#agent-history').click();
  const record = page.locator('#content section');
  await expect(record).toHaveCount(1);
  const time = await localTime(page, created);
  expect(await fullText(record.locator('p'))).toBe(time + ' · <i>mock</i> · repair · Accepted · approved');
  await expect(record.locator('pre')).toHaveText('{"note":"<img src=x>"}');
  await expectMeasured(record.locator('p'), [time]);
  await expect(record.locator('i, img')).toHaveCount(0);
});

test('amber marks pending proposals and a count above zero', async ({ page }) => {
  let pending = 2;
  await page.route('**/api/proposals/take', route => route.fulfill({ json: { pending } }));
  const count = page.locator('#inbox-count');
  await expect(count).toHaveText('2');
  await expectColors(count, '--accent', '--accent-soft');
  await expect(page.locator('#inbox')).toHaveAccessibleName('Approval inbox 2');

  await openInbox(page);
  const details = page.locator('#dialog').getByRole('listitem').locator('p');
  const times = [await localTime(page, '2026-12-20T10:00:00Z'), await localTime(page, '2026-12-20T09:00:00Z')];
  expect(await details.allTextContents()).toEqual([times[0] + ' · mcp · pending', times[1] + ' · mcp · discarded']);
  await expectMeasured(details.first(), [times[0]]);
  await expectColors(details.first().getByText('pending', { exact: true }), '--accent', '--accent-soft');
  await expect(details.last().locator('.awaiting-review')).toHaveCount(0);
  await expect(page.locator('#dialog').getByRole('status')).toHaveText('1 pending');
  await expect(page.locator('#dialog li b')).toHaveCount(0);
  await expect(count).toHaveText('1');
  await expectColors(count, '--accent', '--accent-soft');
  await expectAccessible(page, '#dialog');

  pending = 0;
  await page.keyboard.press('Escape');
  await page.mouse.move(0, 0);
  await expect(count).toHaveText('0');
  await expect(count).toHaveCSS('color', await token(page, '--ink-2'));
  await expect(count).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('the project status sets its revision apart and announces only real changes', async ({ page }) => {
  await page.route('**/api/projects/save', route => {
    const { plan } = route.request().postDataJSON();
    return route.fulfill({ json: { id: 'p1', revision: 7, plan } });
  });
  const status = page.getByRole('status', { name: 'Local project' });
  await expect(status).toHaveText('Unsaved scenario');
  await status.evaluate(element => {
    window['changes'] = [];
    new MutationObserver(() => window['changes'].push(element.textContent))
      .observe(element, { childList: true, characterData: true, subtree: true });
  });
  const changes = () => page.evaluate(() => window['changes']);

  await page.locator('#name').fill('');
  await page.locator('#name').pressSequentially('<b>Drivers</b>');
  await expect(page.locator('#preview')).toContainText('<b>Drivers</b>');
  expect(await changes()).toEqual([]);

  await page.locator('#save-revision').click();
  await page.locator('#submit').click();
  await expect(status).toContainText('Saved');
  expect(await fullText(status)).toBe('<b>Drivers</b> · v7 · Saved');
  await expectMeasured(status, ['v7']);

  await openScenario(page);
  await page.locator('#goal').pressSequentially('Reject expired licenses');
  expect(await fullText(status)).toBe('<b>Drivers</b> · v7 · Unsaved changes');
  await expectMeasured(status, ['v7']);
  expect(await changes()).toEqual(['<b>Drivers</b> · v7 · Saved', '<b>Drivers</b> · v7 · Unsaved changes']);
  await expect(status.locator('b')).toHaveCount(0);
});

test('a project comparison tints added and removed lines', async ({ page }) => {
  const step = { action: 'click', locator: { by: 'label', name: 'Save' } };
  const revisions = [
    { id: 'p1', revision: 2, review: 'Draft', saved: '2026-12-20T10:00:00Z', requirement: 'New <b>rule</b>\nTwo lines', notes: '',
      plan: { title: 'Drivers', url: '/demo', steps: [step, step] } },
    { id: 'p1', revision: 1, review: 'Draft', saved: '2026-12-19T10:00:00Z', requirement: 'Old', notes: '',
      plan: { title: 'Drivers', url: '/demo', steps: [step] } },
  ];
  await page.route('**/api/projects/list', route => route.fulfill({ json: { projects: [{ ...revisions[0], title: 'Drivers' }] } }));
  await page.route('**/api/projects/history', route => route.fulfill({ json: { revisions } }));
  await page.route('**/api/projects/read', route => route.fulfill({
    json: revisions.find(({ revision }) => revision === route.request().postDataJSON().revision),
  }));
  await page.locator('#projects').click();
  const preview = page.getByRole('region', { name: 'Project preview' });
  await expect(preview).toContainText('Step 2');
  const removed = '− "Old"', added = ['+ "New <b>rule</b>\\nTwo lines"', '+ ' + JSON.stringify(step)];
  expect(await fullText(preview)).toBe(['Requirement', removed, added[0], 'Step 2', added[1]].join('\n'));
  expect(await preview.locator('.diff-removed').allTextContents()).toEqual([removed]);
  expect(await preview.locator('.diff-added').allTextContents()).toEqual(added);
  await expectColors(preview.locator('.diff-removed'), '--bad', '--bad-soft');
  await expectColors(preview.locator('.diff-added').first(), '--ok', '--ok-soft');
  await expect(preview.locator('b')).toHaveCount(0);
  await expectAccessible(page, '#dialog');

  await page.locator('#revision-list').selectOption('1');
  await expect(page.locator('#submit')).toHaveText('Restore as new revision');
  expect(await preview.locator('.diff-added').allTextContents()).toEqual(['+ "Old"']);
});
