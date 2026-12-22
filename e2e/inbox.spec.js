import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import plan from '../examples/sample.json' with { type: 'json' };

test('Review MCP proposals by keyboard in the approval inbox', async ({ page, baseURL }) => {
  const client = new Client({ name: 'test', version: '1.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/build/src/mcp.js'], env: { PORT: new URL(baseURL).port },
  }));
  const propose = changes => client.callTool({ name: 'propose_plan', arguments: { plan: { ...plan, ...changes } } });
  try {
    await page.goto('/');
    const inbox = page.getByRole('button', { name: /Approval inbox \d+/ });
    await inbox.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Approval inbox' });
    const title = '<img src=x onerror=alert(1)>';
    const first = dialog.getByRole('listitem').filter({ hasText: title });
    const second = dialog.getByRole('listitem').filter({ hasText: 'Another proposal' });
    const refresh = dialog.getByRole('button', { name: 'Refresh' });
    await expect(dialog.getByRole('status')).toContainText('0 pending');
    expect((await propose({ title })).isError).toBeFalsy();
    expect((await propose({ title: 'Another proposal' })).isError).toBeFalsy();
    await page.keyboard.press('Tab'); // Close
    await page.keyboard.press('Tab');
    await expect(refresh).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(first).toContainText('pending');
    await expect(second).toContainText('pending');
    await expect(first).toContainText('mcp');
    await expect(page.locator('#dialog img')).toHaveCount(0);
    await expect(page.locator('#inbox')).toHaveAccessibleName('Approval inbox 2');

    const open = first.getByRole('button', { name: 'Open as draft' });
    await expect(open).toBeVisible();
    await open.press('Enter');
    await expect(page.locator('#name')).toHaveValue(title);
    await expect(page.locator('#badge')).toHaveText('Draft');
    await expect(page.locator('#export')).toBeHidden();
    await expect(page.locator('#good')).toBeDisabled();
    await inbox.press('Enter');
    await expect(first).toContainText('loaded');

    const discard = second.getByRole('button', { name: 'Discard' });
    await expect(discard).toBeVisible();
    await discard.press('Space');
    await expect(second).toContainText('discarded');
    await expect(second.getByRole('button')).toHaveCount(0);
    await expect(dialog.getByRole('status')).toContainText('0 pending');

    await page.keyboard.press('Escape');
    await page.locator('#name').fill('My edits');
    await inbox.press('Enter');
    await open.press('Enter');
    const confirm = page.getByLabel('Discard my unsaved changes');
    await expect(confirm).toBeVisible();
    await page.locator('#submit').press('Enter');
    await expect(confirm).toBeFocused();
    await page.locator('#cancel').press('Enter');
    await expect(page.locator('#name')).toHaveValue('My edits');
    await inbox.press('Enter');
    await open.press('Enter');
    await confirm.press('Space');
    await page.locator('#submit').press('Enter');
    await expect(page.locator('#name')).toHaveValue(title);
  } finally {
    await client.close();
  }
});
