import { test, expect } from '@playwright/test';
import { openMoreRuns } from './helpers.js';

const destination = 'acme/store/issues/3';
const proofId = '01234567-1234-4567-8901-0123456789ab';
const importButton = page => page.getByRole('button', { name: 'Import from connected app' });
const sendButton = page => page.getByRole('button', { name: 'Send summary' });

async function configure(page, destinations = [destination]) {
  await page.route('**/api/info', async route => {
    const response = await route.fetch();
    const integration = { provider: 'fake', label: 'Fake', destinations };
    await route.fulfill({ response, json: { ...await response.json(), integration } });
  });
  await page.goto('/');
}

async function openProof(page) {
  await page.route('**/api/proof', route => route.fulfill({ json: {
    id: proofId, markdown: 'Proof', scrub: { flagged: [] },
    verdict: { verdict: 'passed', redactions: {}, files: ['summary.md'] },
  } }));
  await page.locator('#approve').click();
  await page.locator('#reviewed').check();
  await page.locator('#submit').click();
  await openMoreRuns(page);
  await page.locator('#request-proof').click();
  await page.getByRole('button', { name: 'Run proof' }).click();
  await expect(page.getByRole('button', { name: 'Copy PR summary' })).toBeVisible();
}

test('connected app controls are hidden by default even with a proof', async ({ page }) => {
  await page.goto('/');
  await openProof(page);
  await expect(sendButton(page)).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('#request')).toBeVisible();
  await expect(importButton(page)).toBeHidden();
});

test('configured import supports keyboard navigation and returns focus', async ({ page }) => {
  await configure(page);
  const opener = importButton(page);
  await expect(opener).toBeVisible();
  await opener.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Import from connected app' });
  await expect(dialog.getByLabel('Issue reference')).toBeFocused();
  await expect(dialog.locator('#issue-ref')).toHaveAttribute('placeholder', 'acme/store/issues/12, ENG-12 or jira:PROJ-12');
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Fetch' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

const ref = 'acme/store/issues/12';

async function fetchIssue(page) {
  await configure(page);
  await importButton(page).click();
  const dialog = page.getByRole('dialog', { name: 'Import from connected app' });
  await dialog.getByLabel('Issue reference').fill(ref);
  await dialog.getByRole('button', { name: 'Fetch' }).click();
  return dialog;
}

test('import shows literal text and only fills the request', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/requests', route => {
    requests++;
    return route.abort();
  });
  const text = '<img src=x onerror=alert(1)> Cart total';
  await page.route('**/api/integrations/intake', route => {
    expect(route.request().postDataJSON()).toEqual({ source: ref });
    return route.fulfill({ json: { source: { kind: 'github', ref }, text } });
  });
  const dialog = await fetchIssue(page);
  await expect(dialog.getByRole('heading', { name: ref })).toBeVisible();
  await expect(dialog.getByRole('region', { name: 'Untrusted text from connected app' })).toHaveText(text);
  await expect(dialog.locator('img')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Use as request' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#request')).toBeFocused();
  await expect(page.locator('#request')).toHaveValue(text);
  await expect(page.locator('#request-status')).toHaveText('Imported from ' + ref + '. Review, then submit.');
  expect(requests).toBe(0);
});

test('intake rejection shows the server alert', async ({ page }) => {
  const error = 'The external item may contain credentials. Edit it at the source before importing.';
  await page.route('**/api/integrations/intake', route => route.fulfill({ status: 400, json: { error } }));
  const dialog = await fetchIssue(page);
  await expect(dialog.getByRole('alert')).toHaveText(error);
  await expect(dialog.getByRole('button', { name: 'Use as request' })).toBeHidden();
});

const summary = 'Proof  summary\n<img src=x>\n';
const confirmation = '12345678-1234-4567-8901-123456789abc';

async function reviewSummary(page, destinations = [destination]) {
  const deliveries = [];
  await page.route('**/api/integrations/deliver', route => {
    deliveries.push(route.request().postDataJSON());
    return route.fulfill({ json: { destination } });
  });
  await page.route('**/api/integrations/deliver-confirm', route => {
    expect(route.request().postDataJSON()).toEqual({ proofId, destination });
    return route.fulfill({ json: { confirmation, destination, text: summary } });
  });
  await configure(page, destinations);
  await openProof(page);
  await expect(sendButton(page)).toBeDisabled();
  await page.getByLabel('I reviewed every flagged screenshot').check();
  await expect(sendButton(page)).toBeEnabled();
  await sendButton(page).click();
  const dialog = page.getByRole('dialog', { name: 'Send PR summary' });
  const select = dialog.getByLabel('Destination');
  await expect(select).toBeFocused();
  await expect(select.locator('option')).toHaveText(destinations);
  const send = dialog.getByRole('button', { name: 'Send to ' + destination });
  await expect(send).toBeHidden();
  await dialog.getByRole('button', { name: 'Review' }).click();
  await expect(send).toBeVisible();
  expect(await dialog.locator('pre').textContent()).toBe(summary);
  await expect(dialog.locator('pre *')).toHaveCount(0);
  expect(deliveries).toHaveLength(0);
  return { dialog, send, deliveries, select };
}

test('only explicit Send delivers the reviewed summary once', async ({ page }) => {
  const { dialog, send, deliveries } = await reviewSummary(page);
  await send.click();
  await expect(dialog.getByRole('status')).toHaveText('Sent to ' + destination + '.');
  await expect(send).toBeHidden();
  expect(deliveries).toEqual([{ confirmation, proofId, destination, confirm: true }]);
  await page.keyboard.press('Escape');
  await expect(sendButton(page)).toBeFocused();
  await page.getByLabel('I reviewed every flagged screenshot').uncheck();
  await expect(sendButton(page)).toBeDisabled();
});

test('changing destination discards the review even when switching back', async ({ page }) => {
  const other = 'acme/store/issues/4';
  const { dialog, select, deliveries } = await reviewSummary(page, [destination, other]);
  await select.selectOption(other);
  await expect(dialog.getByRole('button', { name: /^Send to / })).toBeHidden();
  await select.selectOption(destination);
  await expect(dialog.locator('pre')).toBeHidden();
  expect(deliveries).toHaveLength(0);
});

test('a rejected delivery consumes the confirmation and shows the server error', async ({ page }) => {
  const { dialog, send } = await reviewSummary(page);
  const error = 'Review and confirm this delivery again.';
  await page.route('**/api/integrations/deliver', async route => {
    await expect(send).toBeDisabled();
    await route.fulfill({ status: 403, json: { error } });
  });
  await send.click();
  await expect(dialog.getByRole('alert')).toHaveText(error);
  await expect(send).toBeHidden();
  await expect(dialog.getByRole('button', { name: 'Review' })).toBeEnabled();
});

test('reopening import starts fresh while a previous fetch is pending', async ({ page }) => {
  const pending = Promise.withResolvers();
  await page.route('**/api/integrations/intake', async route => {
    await pending.promise;
    await route.fulfill({ json: { source: { kind: 'github', ref }, text: 'Old issue' } });
  });
  const dialog = await fetchIssue(page);
  await page.keyboard.press('Escape');
  await importButton(page).click();
  const response = page.waitForResponse('**/api/integrations/intake');
  pending.resolve(undefined);
  await (await response).finished();
  await expect(dialog.getByLabel('Issue reference')).toBeEditable();
  await expect(dialog.getByRole('button', { name: 'Use as request' })).toBeHidden();
});
