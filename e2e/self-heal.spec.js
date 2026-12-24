import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { makeServer } from '../src/server.js';

test('keyboard review skips a dismissed repair and reuses an approved one as an unapproved draft', async ({ page }) => {
  test.setTimeout(60_000);
  const servers = [];
  async function bind(server) {
    servers.push(server.listen(0, '127.0.0.1'));
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  try {
    const target = await bind(createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<button>Store &lt;img&gt;</button><button>Keep</button>' +
        '<output data-testid="saved">Pear</output>');
    }));
    await page.goto(await bind(makeServer(':memory:', target)));
    async function approve() {
      await page.locator('#approve').click();
      await page.locator('#reviewed').check();
      await page.locator('#submit').click();
      await expect(page.locator('#badge')).toHaveText('Approved');
    }
    const report = page.locator('#report .fail').last();
    async function runMissingTarget() {
      await page.locator('#run-local').click();
      await page.getByRole('checkbox').check();
      await page.locator('#submit').click();
      await expect(report).toContainText('Cause: target not found', { timeout: 12000 });
    }
    await page.locator('#open').click();
    await page.locator('#source').fill(JSON.stringify({
      title: 'Save item', url: target + '/renamed', steps: [
        { action: 'click', locator: { by: 'role', role: 'button', name: 'Save' } },
        { action: 'text', locator: { by: 'testId', name: 'saved' }, value: 'Pear' },
      ],
    }));
    await page.locator('#submit').click();
    await approve();
    await runMissingTarget();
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
    await expect(dialog.getByRole('status')).toContainText(/Before.*Save.*After.*Keep/s);
    async function loadDraft() {
      await dialog.getByRole('button', { name: 'Load repair as draft' }).press('Enter');
      await expect(page.locator('#badge')).toHaveText('Draft');
      await expect(page.locator('#preview')).toContainText('Keep');
      await expect(page.locator('#export')).toBeHidden();
      await expect(page.locator('#run-local')).toBeDisabled();
    }
    await loadDraft();

    // Approve the repair, then return to the broken plan and run it again.
    await approve();
    await page.locator('#undo').click();
    await expect(page.locator('#preview')).not.toContainText('Keep');
    await approve();
    await runMissingTarget();
    await suggest.press('Enter');
    await expect(dialog.getByRole('status')).toContainText(/Before.*Save.*After.*Keep/s);
    await loadDraft();
    await page.locator('#agent-history').click();
    await expect(page.locator('#content section').first()).toContainText('memory');
  } finally {
    for (const server of servers) server.close();
  }
});
