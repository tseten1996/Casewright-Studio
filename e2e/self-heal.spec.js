import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { makeServer } from '../src/server.js';

test('keyboard review of a renamed target loads only an unapproved draft', async ({ page }) => {
  const servers = [];
  async function bind(server) {
    servers.push(server.listen(0, '127.0.0.1'));
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  try {
    const target = await bind(createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<button>Store &lt;img&gt;</button>');
    }));
    await page.goto(await bind(makeServer(':memory:', target)));
    await page.locator('#open').click();
    await page.locator('#source').fill(JSON.stringify({
      title: 'Save item', url: target + '/renamed', steps: [
        { action: 'click', locator: { by: 'role', role: 'button', name: 'Save' } },
        { action: 'text', locator: { by: 'testId', name: 'saved' }, value: 'Pear' },
      ],
    }));
    await page.locator('#submit').click();
    await page.locator('#approve').click();
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await page.locator('#run-local').click();
    await page.getByRole('checkbox').check();
    await page.locator('#submit').click();
    const report = page.locator('#report .fail');
    await expect(report).toContainText('Cause: target not found', { timeout: 12000 });
    const adapter = report.getByRole('combobox', { name: 'Repair adapter' });
    await expect(adapter).toBeVisible();
    await adapter.press('Home');
    await expect(adapter.locator('option:checked')).toHaveText('Offline mock');
    await adapter.press('Tab');
    const suggest = report.getByRole('button', { name: 'Suggest repair with agent' });
    await expect(suggest).toBeFocused();
    await suggest.press('Enter');
    const dialog = page.getByRole('dialog', { name: /step 1/ });
    await expect(dialog.getByRole('status')).toContainText(/Before.*Save.*After.*Store <img>/s);
    await expect(dialog.locator('img')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Dismiss' }).press('Enter');
    await expect(dialog).toBeHidden();
    await expect(page.locator('#badge')).toHaveText('Approved');
    await suggest.press('Enter');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Load repair as draft' }).press('Enter');
    await expect(page.locator('#badge')).toHaveText('Draft');
    await expect(page.locator('#preview')).toContainText('Store <img>');
    await expect(page.locator('#export')).toBeHidden();
    await expect(page.locator('#run-local')).toBeDisabled();
  } finally {
    for (const server of servers) server.close();
  }
});
