import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import plan from '../examples/sample.json' with { type: 'json' };

// axe measures blended colors while a dialog is still fading in.
test.use({ contextOptions: { reducedMotion: 'reduce' } });

async function approve(page) {
  await page.locator('#approve').click();
  await page.locator('#reviewed').check();
  await page.locator('#submit').click();
  await expect(page.locator('#export')).toBeVisible();
}

async function propose(baseURL, title, steps) {
  const client = new Client({ name: 'test', version: '1.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/build/src/mcp.js'], env: { PORT: new URL(baseURL).port },
  }));
  try {
    const result = await client.callTool({ name: 'propose_plan', arguments: { plan: { ...plan, title, steps } } });
    expect(result.isError).toBeFalsy();
  } finally {
    await client.close();
  }
}

async function openProposal(page, baseURL, title, steps) {
  await page.locator('#inbox').press('Enter');
  await propose(baseURL, title, steps);
  await page.getByRole('button', { name: 'Refresh' }).press('Enter');
  await page.getByRole('listitem').filter({ hasText: title }).getByRole('button', { name: 'Open as draft' }).press('Enter');
}

test('review a removed assertion before replacing the approved sample', async ({ page, baseURL }) => {
  await page.goto('/');
  await approve(page);
  await openProposal(page, baseURL, 'Shorter plan', plan.steps.slice(0, -1));
  const table = page.getByRole('dialog').getByRole('table');
  await expect(table.getByRole('columnheader')).toHaveText(['Baseline', 'Proposed']);
  await expect(table.getByRole('row').filter({ hasText: 'count' })).toContainText('Weakened');
  await expect(page.locator('#name')).toHaveValue(plan.title);
  expect((await new AxeBuilder({ page }).include('#dialog').analyze()).violations.map(v => v.id)).toEqual([]);
  await page.locator('#submit').press('Enter');
  await expect(page.locator('#name')).toHaveValue('Shorter plan');
  await page.locator('#approve').click();
  const signOff = page.getByRole('checkbox', { name: 'I accept 1 weakened or removed assertions' });
  await expect(signOff).toBeVisible();
  await expect(page.getByRole('table')).toContainText('count');
  await expect(signOff).not.toBeChecked();
  await expect(page.locator('#submit')).toBeDisabled();
  expect((await new AxeBuilder({ page }).include('#dialog').analyze()).violations.map(v => v.id)).toEqual([]);
  await signOff.press('Space');
  await page.locator('#submit').press('Enter');
  await expect(page.locator('#export')).toBeVisible();
});

test('a renamed button is a notice and requires only normal review', async ({ page, baseURL }) => {
  await page.goto('/');
  await approve(page);
  const steps = structuredClone(plan.steps);
  steps[0].locator.name = '<b>Save driver</b>';
  const title = '<b>Rename button</b>';
  await openProposal(page, baseURL, title, steps);
  await expect(page.getByRole('dialog')).toContainText(title);
  const table = page.getByRole('dialog').getByRole('table');
  await expect(table).toContainText('Changed step');
  await expect(table).toContainText('<b>Save driver</b>');
  await expect(page.locator('#dialog b')).toHaveCount(0);
  await page.locator('#submit').press('Enter');
  await expect(page.locator('#name')).toHaveValue(title);
  await approve(page);
});

test('fresh Studio opens a proposal directly', async ({ page, baseURL }) => {
  await page.goto('/');
  await openProposal(page, baseURL, 'Fresh draft', plan.steps);
  await expect(page.locator('#name')).toHaveValue('Fresh draft');
  await expect(page.locator('#dialog')).toBeHidden();
});

test('edits retain the baseline until New starts a separate plan', async ({ page, baseURL }) => {
  await page.goto('/');
  await approve(page);
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await page.locator('#approve').click();
  await expect(page.getByLabel(/I accept 1 weakened/)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('#new').click();
  await page.locator('#submit').click();
  await openProposal(page, baseURL, 'Separate draft', plan.steps);
  await page.getByLabel('Discard my unsaved changes').check();
  await page.locator('#submit').click();
  await expect(page.locator('#name')).toHaveValue('Separate draft');
});

test('automatic MCP delivery also pauses for a removed assertion', async ({ page, baseURL }) => {
  await page.goto('/');
  await approve(page);
  await propose(baseURL, 'Automatic draft', plan.steps.slice(0, -1));
  await expect(page.getByRole('dialog').getByRole('table')).toContainText('Weakened');
  await page.keyboard.press('Escape');
  await expect(page.locator('#name')).toHaveValue(plan.title);
  await expect(page.locator('#export')).toBeVisible();
});

test('removed data rows appear alongside weakened steps', async ({ page }) => {
  await page.goto('/');
  await page.locator('[data-edit="2"]').click();
  await page.getByLabel('Parameter name').fill('Message');
  await page.locator('#submit').click();
  await page.locator('#add-row').click();
  await page.getByLabel('Row name').fill('Missing license');
  await page.getByLabel('Message', { exact: true }).fill('Required');
  await page.locator('#submit').click();
  await approve(page);
  await page.getByRole('button', { name: 'Delete row Missing license' }).click();
  await page.locator('#approve').click();
  await expect(page.getByRole('row').filter({ hasText: 'Data row 1' })).toContainText('Weakened');
});

test('an evicted baseline allows fresh review without discarding edits', async ({ page, baseURL }) => {
  await page.goto('/');
  await approve(page);
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  for (let i = 0; i < 64; i++) {
    const response = await page.request.post('/api/approve', {
      headers: { Origin: new URL(baseURL).origin, 'X-Casewright': 'studio' },
      data: { plan, reviewed: true },
    });
    expect(response.ok()).toBeTruthy();
  }
  await page.locator('#approve').click();
  await expect(page.getByRole('dialog')).toContainText('Comparison baseline expired');
  await expect(page.locator('#export')).toBeHidden();
  await page.locator('#reviewed').check();
  await page.locator('#submit').click();
  await expect(page.locator('#export')).toBeVisible();
  await expect(page.locator('#steps .desc')).toHaveCount(4);
});

for (const delivery of ['inbox', 'automatic']) {
  test(`expired baseline pauses ${delivery} delivery for confirmation`, async ({ page, baseURL }) => {
    await page.goto('/');
    await approve(page);
    await page.route('**/api/guard', route => route.fulfill({
      status: 404, json: { error: 'Approve the baseline version first.' },
    }));
    const deliver = delivery === 'inbox' ? (title, steps) => openProposal(page, baseURL, title, steps)
      : (title, steps) => propose(baseURL, title, steps);
    await deliver('Expired ' + delivery, plan.steps.slice(0, -1));
    await expect(page.getByRole('dialog')).toContainText('Comparison baseline expired');
    await expect(page.locator('#name')).toHaveValue(plan.title);
    await page.locator('#submit').click();
    await expect(page.locator('#name')).toHaveValue('Expired ' + delivery);
    await approve(page);
  });
}
