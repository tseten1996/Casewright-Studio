import { once } from 'node:events';
import { makeServer } from '../src/server.js';
import { test, expect } from '@playwright/test';
import { openMoreRuns, openScenario } from './helpers.js';

async function approve(page) {
  await page.locator('#approve').click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await expect(page.locator('#export')).toBeVisible();
}

test('evaluation requires approval of a supported plan', async ({ page }) => {
  await page.goto('/');
  await openMoreRuns(page);
  const evaluate = page.getByRole('button', { name: 'Evaluate' });
  await expect(evaluate).toBeDisabled();
  await approve(page);
  await expect(evaluate).toBeEnabled();
  await page.locator('[data-edit="2"]').click();
  await page.getByLabel('Parameter name').fill('Message');
  await page.locator('#submit').click();
  await page.locator('#add-row').click();
  await page.getByLabel('Row name').fill('Missing license');
  await page.locator('#submit').click();
  await approve(page);
  await expect(evaluate).toBeDisabled();
});

test('keyboard evaluation announces demo results until a step changes', async ({ page }) => {
  await page.goto('/');
  await approve(page);
  await openMoreRuns(page);
  const k = page.getByLabel('Attempts (k)');
  await k.fill('3');
  await k.press('Tab');
  const target = page.getByLabel('Evaluation target');
  await expect(target).toBeFocused();
  await target.press('Home');
  await expect(target.locator('option:checked')).toHaveText('Demo');
  await target.press('Tab');
  await expect(page.locator('#evaluate')).toBeFocused();
  await page.keyboard.press('Enter');
  const report = page.getByRole('status', { name: 'Run results' });
  await expect(report).toContainText('pass@k: yes', { timeout: 28000 });
  for (const n of [1, 2, 3]) await expect(report).toContainText('Attempt ' + n + ': pass');
  await expect(report).toContainText('3 passes · 0 failures · Pass rate: 100%');
  await expect(report).toContainText('Flaky: no');
  await expect(report).toContainText(/Duration.*min.*median.*max.*mean/);
  await expect(report).toContainText('HTTP errors: 0 · Page errors: 0');
  await page.locator('[data-edit="0"]').click();
  await page.locator('#loc').fill('Submit');
  await page.locator('#submit').click();
  await expect(report).toBeEmpty();
  await expect(page.locator('#evaluate')).toBeDisabled();
});

test('invalid attempt counts never submit an evaluation', async ({ page }) => {
  await page.goto('/');
  await approve(page);
  const requests = [];
  page.on('request', request => {
    if (request.url().endsWith('/api/eval')) requests.push(request);
  });
  await openMoreRuns(page);
  const input = page.locator('#eval-k');
  for (const value of ['0', '11', '2.5']) {
    await input.fill(value);
    await page.locator('#evaluate').click();
    await expect(input).toBeFocused({ timeout: 1000 });
  }
  expect(requests).toHaveLength(0);
});

test('cancelling a ten-attempt evaluation reports partial results', async ({ page }) => {
  await page.goto('/');
  await approve(page);
  await openMoreRuns(page);
  await page.locator('#eval-k').fill('10');
  await page.locator('#evaluate').click();
  await expect(page.locator('#evaluate')).toBeDisabled();
  await page.locator('#cancel-local').click();
  const report = page.locator('#report');
  await expect(report).toContainText('cancelled');
  await expect(report).toContainText(/\b[0-9] attempts?/);
  await expect(page.locator('#evaluate')).toBeEnabled();
});

test('local evaluation requires explicit confirmation', async ({ page, baseURL }) => {
  const studio = makeServer(':memory:', baseURL).listen(0, '127.0.0.1');
  try {
    await once(studio, 'listening');
    const address = /** @type {import('node:net').AddressInfo} */ (studio.address());
    await page.goto('http://127.0.0.1:' + address.port);
    await openScenario(page);
    await page.locator('#target').fill(baseURL + '/demo');
    await approve(page);
    await expect(page.locator('#eval-target option')).toHaveText(['Local app']);
    await openMoreRuns(page);
    await page.locator('#eval-k').fill('1');
    await page.locator('#evaluate').click();
    const consent = page.getByRole('checkbox', { name: /I control this test app/ });
    await expect(consent).toBeVisible();
    await page.locator('#submit').click();
    await expect(consent).toBeVisible();
    await consent.check();
    await page.locator('#submit').click();
    await expect(page.locator('#report')).toContainText('Attempt 1: pass', { timeout: 28000 });
  } finally {
    studio.close();
  }
});
