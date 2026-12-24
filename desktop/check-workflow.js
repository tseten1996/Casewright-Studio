// Exercise the packaged server from a second window without enabling remote debugging.
import { chromium, expect } from '@playwright/test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const [origin, profile] = process.argv.slice(2);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(origin);
  await expect(page.locator('#steps li')).toHaveCount(5);
  const fonts = await page.evaluate(() => Promise.all(['Host Grotesk', 'Atkinson Hyperlegible Mono']
    .map(async family => (await document.fonts.load('16px "' + family + '"')).map(face => face.status))));
  expect(fonts).toEqual([['loaded'], ['loaded']]);
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
  await page.locator('#approve').click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await expect(page.locator('#badge')).toHaveText('Approved');
  await expect(page.locator('#export')).toBeVisible();

  await page.locator('#record').click();
  await page.locator('#submit').click();
  const dir = join(profile, '.casewright', 'recordings');
  await expect.poll(async () => {
    const files = await readdir(dir).catch(() => []);
    if (files.length !== 1) return false;
    const source = await readFile(join(dir, files[0]), 'utf8');
    return source.includes(origin + '/demo');
  }, { timeout: 30000 }).toBe(true);
  await page.getByRole('button', { name: 'Cancel recording' }).click();
  await expect(page.locator('#record-status')).toHaveText('Not recording');
  await expect(page.locator('#badge')).toHaveText('Approved');

  const dashboard = await browser.newPage();
  await dashboard.addInitScript(() => {
    const violations = [];
    Object.assign(window, { violations });
    document.addEventListener('securitypolicyviolation', event => violations.push(event.violatedDirective));
  });
  await dashboard.goto(origin + '/dashboard');
  await expect(dashboard.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await dashboard.getByRole('tab', { name: 'Activity' }).click();
  await expect(dashboard.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  expect(await dashboard.evaluate(() => window['violations'])).toEqual([]);
} finally {
  await browser.close();
}
