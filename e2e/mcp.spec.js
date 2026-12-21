import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import plan from '../examples/sample.json' with { type: 'json' };

test('MCP proposals are untrusted drafts and respect unsaved edits', async ({ page, baseURL }) => {
  const client = new Client({ name: 'test', version: '1.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/build/src/mcp.js'], env: { PORT: new URL(baseURL).port },
  }));
  const propose = changes => client.callTool({ name: 'propose_plan', arguments: { plan: { ...plan, ...changes } } });
  try {
    await page.goto('/');
    await page.locator('#approve').click();
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await expect(page.locator('#badge')).toHaveText('Approved');
    const invalid = await propose({ steps: plan.steps.slice(0, 1) });
    expect(invalid.isError).toBe(true);
    expect(/** @type {{text: string}} */ (invalid.content[0]).text).toContain('assertion');
    const secret = await propose({ title: 'token=abc' });
    expect(secret.isError).toBe(true);
    expect(JSON.stringify(secret)).not.toContain('token=abc');
    await expect(page.locator('#badge')).toHaveText('Approved');

    const requests = [];
    page.on('request', request => {
      if (request.method() === 'POST') requests.push(new URL(request.url()).pathname);
    });
    expect((await propose({ title: 'Agent suggestion' })).isError).toBeFalsy();
    await expect(page.locator('#name')).toHaveValue('Agent suggestion');
    await expect(page.locator('#notes')).toContainText('Proposed by an agent');
    await expect(page.locator('#badge')).toHaveText('Draft');
    await expect(page.locator('#export')).toBeHidden();
    await expect(page.locator('#good')).toBeDisabled();
    await page.locator('#name').fill('My edits');
    expect((await propose({ title: 'Second' })).isError).toBeFalsy();
    await expect(page.locator('#dialog')).toBeVisible();
    await page.locator('#cancel').click();
    await expect(page.locator('#name')).toHaveValue('My edits');
    expect((await propose({ title: 'Third' })).isError).toBeFalsy();
    await page.getByLabel('Discard my unsaved changes').check();
    await page.locator('#submit').click();
    await expect(page.locator('#name')).toHaveValue('Third');
    expect(requests.filter(path => !['/api/proposals/take', '/api/preview'].includes(path))).toEqual([]);
  } finally {
    await client.close();
  }
});
