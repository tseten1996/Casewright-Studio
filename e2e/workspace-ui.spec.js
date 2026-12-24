import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';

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

async function approve(page) {
  await page.locator('#approve').click();
  await page.locator('#reviewed').check();
  await page.locator('#submit').click();
  await expect(page.locator('#badge')).toHaveText('Approved');
}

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

/** The computed value of a color variable from web/style.css. */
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

test('surfaces use the graphite tokens without shadows or gradients', async ({ page }) => {
  await expect(page.locator('html')).toHaveCSS('background-color', 'oklch(0.17 0.008 250)');
  await expect(page.locator('.setup')).toHaveCSS('background-color', 'oklch(0.21 0.009 250)');
  await expect(page.locator('.editor')).toHaveCSS('background-color', 'oklch(0.135 0.007 250)');
  await expect(page.locator('#preview')).toHaveCSS('background-color', 'oklch(0.135 0.007 250)');
  await expectFlat(page);
  await page.locator('#new').hover();
  await expectFlat(page);
  await page.getByRole('button', { name: /^Edit step 1:/ }).click();
  await expect(page.locator('#dialog')).toHaveCSS('background-color', 'oklch(0.21 0.009 250)');
  await expectFlat(page);
});

test('cards in a column join into one panel', async ({ page }) => {
  const [setup, steps] = await Promise.all(['.setup', '.steps'].map(card => page.locator(card).boundingBox()));
  expect(steps.y).toBeCloseTo(setup.y + setup.height, 0);
  await expect(page.locator('.stack').first()).toHaveCSS('border-radius', '10px');
  await expect(page.locator('.steps')).toHaveCSS('border-top', '1px solid ' + await token(page, '--line'));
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
  expect((await page.locator('.layout').boundingBox()).y).toBeLessThanOrEqual(210);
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
  // Keyboard modality makes programmatic focus match :focus-visible.
  await page.keyboard.press('Tab');
  for (const id of ['name', 'new', 'copy', 'preview', 'export']) {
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
  for (const selector of ['h1', 'h2', 'label', 'button']) {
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
