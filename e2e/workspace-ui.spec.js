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
  // axe cannot resolve text contrast over the header texture and skips it page-wide.
  await page.evaluate(() => {
    document.styleSheets[0].insertRule('body::before { content: none; }', document.styleSheets[0].cssRules.length);
  });
  const { violations } = await new AxeBuilder({ page }).include(scope).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }))).toEqual([]);
}

/** Contrast of a computed color against the surface painted next to it. */
function paint(locator, property) {
  return locator.evaluate((element, property) => {
    const channels = color => color.match(/[\d.]+/g).map(Number);
    const luminance = color => {
      const [r, g, b] = channels(color).map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const style = getComputedStyle(element);
    // An inset outline is painted over the element. Anything else borders its container.
    let surface = property === 'outlineColor' && parseFloat(style.outlineOffset) < 0 ? element : element.parentElement;
    while (channels(getComputedStyle(surface).backgroundColor)[3] === 0) surface = surface.parentElement;
    const [light, dark] = [style[property], getComputedStyle(surface).backgroundColor]
      .map(luminance).sort((a, b) => b - a);
    return { contrast: (light + 0.05) / (dark + 0.05), style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  }, property);
}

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
  for (const id of ['name', 'new', 'copy', 'preview']) {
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
  await expect(page.locator('#preview')).toHaveCSS('font-family', /^"Atkinson Hyperlegible Mono", ui-monospace,/);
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
