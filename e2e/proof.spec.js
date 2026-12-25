import AxeBuilder from '@axe-core/playwright';
import { proofMarker } from '../src/proof.js';
import { test, expect } from '@playwright/test';
import { openMoreRuns } from './helpers.js';

// axe measures blended colors while a dialog is still fading in.
test.use({ contextOptions: { reducedMotion: 'reduce' } });

async function approve(page) {
  await page.locator('#approve').click();
  await page.locator('#reviewed').check();
  await page.locator('#submit').click();
  await expect(page.locator('#badge')).toHaveText('Approved');
}

test('only the approved version offers proof', async ({ page }) => {
  await page.goto('/');
  const request = page.getByRole('button', { name: 'Request proof' });
  await openMoreRuns(page);
  await expect(request).toBeHidden();
  await approve(page);
  await expect(request).toBeVisible();
  await page.locator('#name').fill('Changed');
  await expect(request).toBeHidden();
});

async function checkDialog(page) {
  expect((await new AxeBuilder({ page }).include('#dialog').analyze()).violations.map(v => v.id)).toEqual([]);
}

test('confirmation describes the run and cancellation writes nothing', async ({ page }) => {
  await page.goto('/');
  const list = () => page.evaluate(async () => {
    const response = await fetch('/api/proof/list', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Casewright': 'studio' }, body: '{}',
    });
    if (!response.ok) throw Error('Cannot list proofs');
    return response.json();
  });
  await page.locator('#name').fill('<b>Review</b>');
  await approve(page);
  const before = await list();
  await openMoreRuns(page);
  await page.locator('#request-proof').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('<b>Review</b>');
  await expect(dialog).toContainText(/127\.0\.0\.1:\d+\/demo.*[a-f0-9]{12}/s);
  for (const file of ['~/.casewright/proof/', 'summary.md', 'trace.zip', 'verdict.json', 'scrub-report.json', 'screenshots/'])
    await expect(dialog).toContainText(file);
  await checkDialog(page);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  expect(await list()).toEqual(before);
});

test('demo proof requires review before copying the literal summary', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await approve(page);
  await openMoreRuns(page);
  await page.locator('#request-proof').click();
  const dialog = page.getByRole('dialog');
  const names = dialog.getByLabel('Environment variable names', { exact: false });
  await names.fill('API_KEY=value');
  await page.locator('#submit').click();
  await expect(dialog).toContainText('Use up to 32 names');
  await names.fill('API_KEY, TEST_PASSWORD');
  const response = page.waitForResponse('**/api/proof');
  await page.locator('#submit').click();
  const run = await response;
  expect(run.request().postDataJSON().scrubEnv).toEqual(['API_KEY', 'TEST_PASSWORD']);
  const result = await run.json();
  expect(run.ok(), JSON.stringify(result.error)).toBeTruthy();
  await expect(dialog.getByText('Passed', { exact: true })).toBeVisible();
  await expect(dialog.locator('pre')).toContainText(proofMarker);
  expect(await dialog.locator('pre').textContent()).toBe(result.markdown);
  await expect(dialog.getByText(/^Redactions:/)).toBeVisible();
  for (const flag of result.scrub.flagged.filter(item => item.reason === 'screenshot'))
    await expect(dialog.getByRole('list')).toContainText(flag.path);
  const copy = dialog.getByRole('button', { name: 'Copy PR summary' });
  await expect(copy).toBeDisabled();
  const review = dialog.getByLabel('I reviewed every flagged screenshot');
  await review.check();
  await expect(copy).toBeEnabled();
  await review.uncheck();
  await expect(copy).toBeDisabled();
  await review.check();
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(result.markdown);
});

test('proof downloads and thumbnails stay within the bundle', async ({ page }) => {
  await page.goto('/');
  await approve(page);
  const markup = '<img src="/unexpected"> **review**';
  await page.route('**/api/proof', async route => {
    await expect(page.locator('#request-proof')).toBeDisabled();
    const response = await route.fetch();
    const json = await response.json();
    json.markdown += markup;
    json.verdict.files.push('../secret', 'screenshots/../../secret', 'https://example.org/');
    await route.fulfill({ response, json });
  });
  await openMoreRuns(page);
  await page.locator('#request-proof').click();
  await page.getByRole('button', { name: 'Run proof' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('pre')).toContainText(markup);
  await expect(dialog.locator('pre *')).toHaveCount(0);
  const links = dialog.getByRole('link');
  for (const file of ['summary.md', 'trace.zip', 'verdict.json', 'scrub-report.json'])
    await expect(dialog.getByRole('link', { name: file, exact: true })).toBeVisible();
  for (const link of await links.all())
    expect(await link.getAttribute('href')).toMatch(/^\/api\/proof\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/(summary\.md|trace\.zip|verdict\.json|scrub-report\.json|screenshots\/\d{2}\.(png|jpeg))$/);
  const image = dialog.locator('img').first();
  await expect(image).toHaveAttribute('src', /^\/api\/proof\/[a-f0-9-]+\/screenshots\//);
  await expect.poll(() => image.evaluate(img => img instanceof HTMLImageElement ? img.naturalWidth : 0)).toBeGreaterThan(0);
  await checkDialog(page);
});
