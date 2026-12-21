import { test, expect } from '@playwright/test';

test('review a page screenshot and scope it to an element before export', async ({ page }) => {
  await page.goto('/');
  await page.locator('#add').click();
  await page.locator('#action').selectOption('screenshot');
  await expect(page.locator('#by')).toBeHidden();
  await page.getByLabel('Snapshot name').fill('drivers.png');
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('expect(page).toHaveScreenshot("drivers.png")');
  await page.locator('[data-edit]').last().click();
  await expect(page.getByLabel('Snapshot name')).toHaveValue('drivers.png');
  await page.locator('#scan-scope').selectOption('locator');
  await page.locator('#role').selectOption('heading');
  await page.locator('#loc').fill('Drivers');
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('expect(page.getByRole("heading", { name: "Drivers", exact: true })).toHaveScreenshot("drivers.png")');
  await expect(page.locator('#export')).toBeHidden();
  await page.getByRole('button', { name: 'Approve test' }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await expect(page.locator('#export')).toBeVisible();
  await expect(page.locator('#good')).toBeDisabled();
});
