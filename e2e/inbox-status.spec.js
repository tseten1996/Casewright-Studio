import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import plan from '../examples/sample.json' with { type: 'json' };

test('MCP sees human approval and the Healthy result of its draft', async ({ page, baseURL }) => {
  const client = new Client({ name: 'test', version: '1.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/build/src/mcp.js'], env: { PORT: new URL(baseURL).port },
  }));
  try {
    await page.goto('/');
    const draft = { ...plan, title: 'Inbox results example' };
    const queued = await client.callTool({ name: 'propose_plan', arguments: { plan: draft } });
    const id = /** @type {{text: string}} */ (queued.content[0]).text.split('Inbox id: ')[1];
    async function status() {
      const result = await client.callTool({ name: 'inbox_status', arguments: { id } });
      return JSON.parse(/** @type {{text: string}} */ (result.content[0]).text);
    }
    await expect(page.locator('#name')).toHaveValue(draft.title);
    await page.locator('#approve').click();
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await expect(page.locator('#badge')).toHaveText('Approved');
    expect((await status()).status).toBe('approved');
    const finished = page.waitForResponse(response => response.url().endsWith('/api/run'));
    await page.locator('#good').click();
    await finished;
    expect((await status()).runs).toEqual([{ passed: true, browser: 'chromium', durationMs: expect.any(Number) }]);
  } finally {
    await client.close();
  }
});
