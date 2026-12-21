import { createServer } from 'node:http';
import { once } from 'node:events';
import { runDemo } from '../src/runner.js';
import { test, expect } from '@playwright/test';
import { performStep } from '../src/plan.js';

test('edit a page scan to scope it before approving the export', async ({ page }) => {
  await page.goto('/');
  await page.locator('#add').click();
  await page.locator('#action').selectOption('accessibility');
  await expect(page.locator('#by')).toBeHidden();
  await page.locator('#submit').click();
  await expect(page.locator('#steps li').last()).toContainText('Whole page');
  await expect(page.locator('#preview')).toContainText('AxeBuilder');
  await page.locator('[data-edit]').last().click();
  await page.locator('#scan-scope').selectOption('locator');
  await page.locator('#role').selectOption('heading');
  await page.locator('#loc').fill('Drivers');
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('getByRole("heading", { name: "Drivers", exact: true }).elementHandle()');
  await expect(page.locator('#export')).toBeHidden();
  await page.getByRole('button', { name: 'Approve test' }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await expect(page.locator('#export')).toBeVisible();
  await page.locator('#good').click();
  await expect(page.locator('#report')).toContainText('Healthy · Passed', { timeout: 28000 });
});

test('scoped axe checks exclude outside violations and clean up after failure', async ({ page }) => {
  await page.setContent('<main><h1>Checkout</h1><button></button></main>');
  const scan = { action: 'accessibility' };
  const scoped = role => ({ ...scan, locator: { by: 'role', role, name: '' } });
  await performStep(page, expect, scoped('heading'));
  await expect(performStep(page, expect, scoped('button'))).rejects.toThrow(/button-name/);
  await expect(performStep(page, expect, scan)).rejects.toThrow(/button-name/);
  expect(await page.locator('main').innerHTML()).toBe('<h1>Checkout</h1><button></button>');
});

test('demo failures identify the scan or the later step that needs repair', async ({ baseURL }) => {
  const scan = { action: 'accessibility' };
  const heading = name => ({ by: 'role', role: 'heading', name });
  const drivers = { action: 'visible', locator: heading('Drivers') };
  const missing = { action: 'visible', locator: heading('Missing') };
  const scoped = { ...scan, locator: drivers.locator };
  const run = (steps, origin = baseURL) => runDemo({ title: 'Scan', url: '/demo', steps }, origin);
  const repair = { failedStep: 2, cause: 'target not found' };
  expect(await run([scan, missing])).toMatchObject(repair);
  expect(await run([scoped, missing])).toMatchObject(repair);
  expect(await run([drivers, { ...scan, locator: missing.locator }])).toMatchObject(repair);

  // Exercise axe assertion failures after a successful lookup in both scan forms.
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<main><h1>Drivers</h1><button></button></main>');
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    for (const step of [scan, { ...scan, locator: { by: 'role', role: 'button', name: '' } }]) {
      const result = await run([drivers, step], origin);
      expect(result.failedStep).toBe(2);
      expect(result.message).toMatch(/^Step 2 failed\./);
    }
  } finally {
    server.close();
  }
});
