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
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to Studio' })).toHaveAttribute('href', '/');
  await page.getByRole('tab', { name: 'Connections' }).focus();
  for (const name of ['Connections', 'Evals', 'Activity']) {
    if (name !== 'Connections') await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name, selected: true })).toBeFocused();
    await expect(page.getByRole('tabpanel', { name })).toContainText('Coming soon');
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
