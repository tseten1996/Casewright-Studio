import { test, expect } from '@playwright/test';

test('sample has no blockers and still requires review', async ({ page }) => {
  await page.goto('/');
  await page.locator('#approve').click();
  await expect(page.getByRole('dialog')).toContainText('No blockers');
  await page.locator('#reviewed').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await expect(page.locator('#export')).toBeVisible();
});

test('missing assertions require an explicit waiver and a written reason', async ({ page }) => {
  await page.goto('/');
  for (let step = 5; step >= 2; step--)
    await page.getByRole('button', { name: 'Delete step ' + step }).click();
  await page.locator('#approve').click();
  const submit = page.getByRole('button', { name: 'Approve version' });
  await expect(page.getByRole('dialog')).toContainText('plan/no-assertion');
  await page.locator('#reviewed').check();
  await expect(submit).toBeDisabled();
  const reason = page.getByLabel(/Waiver reason/);
  await reason.fill('Smoke test');
  await expect(submit).toBeDisabled();
  await page.getByLabel(/Waive plan/).check();
  await reason.fill('Too short ');
  await expect(submit).toBeDisabled();
  await reason.fill('Smoke test');
  await expect(page.locator('#export')).toBeHidden();
  await submit.click();
  await expect(page.locator('#preview')).toContainText('Add driver');
  await expect(page.locator('#export')).toBeVisible();
});

test('import summarizes warnings and info without blocking approval', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#source').fill(JSON.stringify({
    title: 'Confirm message', url: '/demo',
    steps: [{ action: 'visible', locator: { by: 'text', name: 'Done', position: 'first' } }],
  }));
  await page.locator('#submit').click();
  await expect(page.locator('#toast')).toContainText('0 blockers, 1 warning, 1 info');
  await page.locator('#approve').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading')).toHaveText(['Approve this version?', 'Warnings', 'Info']);
  await expect(dialog.getByRole('listitem').first()).toContainText('plan/positional-locator · Step 1');
  await expect(page.locator('#submit')).toBeEnabled();
});

test('409 replaces findings with safe text and requires fresh keyboard review', async ({ page }) => {
  const markup = '<img src=x onerror=alert(1)>';
  await page.route('**/api/approve', route => route.fulfill({
    status: 409, json: { lint: [
      { severity: 'info', rule: 'plan/text-locator', id: 'plan/text-locator@step:1', step: 1, message: 'Text' },
      ...[2, 5].map(line => ({
        severity: 'blocker', rule: 'spec/no-assertion', id: 'spec/no-assertion@line:' + line, line, message: markup,
      })),
    ] },
  }));
  await page.goto('/');
  await page.locator('#name').fill(markup);
  await expect(page.locator('#preview')).toContainText(markup);
  await page.locator('#approve').press('Enter');
  await page.locator('#reviewed').press('Space');
  await page.locator('#submit').press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading')).toHaveText(['Approve this version?', 'Blockers', 'Info']);
  await expect(dialog.getByRole('listitem').first()).toContainText(markup);
  await expect(page.locator('img[src=x]')).toHaveCount(0);
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#reviewed')).not.toBeChecked();
  await page.keyboard.press('Tab'); // Close
  for (const line of [2, 5]) {
    await expect(page.locator('#submit')).toBeDisabled();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('listitem').filter({ hasText: 'Line ' + line })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Waive spec/no-assertion@line:' + line)).toBeFocused();
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Waiver reason for spec/no-assertion@line:' + line)).toBeFocused();
    await page.keyboard.type('Navigation smoke test');
  }
  await expect(page.locator('#submit')).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('listitem').last()).toBeFocused();
});
