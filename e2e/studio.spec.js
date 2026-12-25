import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, firefox, webkit } from '@playwright/test';
import { EventEmitter, once } from 'node:events';
import { makeServer } from '../src/server.js';
import { openMoreRuns, openScenario } from './helpers.js';
import { mkdir, mkdtemp, readdir, realpath, rm, readFile, writeFile, unlink } from 'node:fs/promises';

async function approve(page) {
  await page.getByRole('button', { name: 'Approve test' }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve version' }).click();
  await expect(page.locator('#badge')).toHaveText('Approved');
}

async function download(page, button) {
  const getting = page.waitForEvent('download');
  await page.getByRole('button', { name: button }).click();
  const file = await getting;
  return readFile(await file.path(), 'utf8');
}

test('approval waits for import and keeps the review checkbox after the dialog closes', async ({ page }) => {
  await page.goto('/');
  const button = page.locator('#approve');
  await expect(button).toBeEnabled();

  // Hold the import while the previous draft still has a valid preview.
  const release = Promise.withResolvers();
  await page.route('**/api/preview', async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await page.locator('#open').click();
  await page.locator('#source').fill(JSON.stringify({
    title: 'Check labels', url: '/demo', steps: [{ action: 'accessibility' }],
  }));
  const importing = page.waitForRequest('**/api/preview');
  await page.locator('#submit').click();
  await importing;
  const disabledDuringImport = await button.isDisabled();
  release.resolve();
  await button.click();
  const reviewed = page.locator('#reviewed');
  await expect(reviewed).toBeVisible();
  await reviewed.check();
  await expect(reviewed).toBeChecked();
  expect(disabledDuringImport).toBe(true);
});

test('step history restores edits, moves and deletions without restoring approval', async ({ page }) => {
  await page.goto('/');
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const redo = page.getByRole('button', { name: 'Redo', exact: true });
  const steps = page.locator('#steps .desc');
  await expect(steps).toHaveCount(5);
  const original = await steps.allTextContents();
  await expect(undo).toBeDisabled();
  await steps.first().click();
  await page.getByLabel('Target name').fill('New driver');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(steps.first()).toContainText('New driver');
  await approve(page);
  await undo.focus();
  await page.keyboard.press('Enter');
  await expect(redo).toBeFocused();
  await expect(steps).toHaveText(original);
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await approve(page);
  await redo.focus();
  await page.keyboard.press('Enter');
  await expect(undo).toBeFocused();
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#good')).toBeDisabled();
  await page.getByRole('button', { name: 'Move down step 1' }).click();
  await expect(steps.nth(1)).toContainText('New driver');
  await page.getByRole('button', { name: 'Delete step 2' }).click();
  await expect(steps).toHaveCount(4);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(steps.nth(1)).toContainText('New driver');
  await page.keyboard.press('Control+z');
  await expect(steps.first()).toContainText('New driver');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(steps.nth(1)).toContainText('New driver');
  await page.keyboard.press('Control+y');
  await expect(steps).toHaveCount(4);
  await undo.click();
  await page.getByRole('button', { name: 'Delete step 1' }).click();
  await expect(redo).toBeDisabled();
  await undo.click();
  await page.locator('#example').click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(steps).toHaveText(original);
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();
});

test('the exported spec matches the preview and catches the faulty build', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#steps li')).toHaveCount(5);
  await expect(page.locator('#good')).toBeDisabled();
  await approve(page);
  const preview = await page.locator('.line > span:last-child').allTextContents();
  const exported = await download(page, 'Export test');
  expect(exported).toEqual(preview.join('\n') + '\n');
  expect(exported).not.toContain('demoObserver');
  const healthy = page.waitForResponse('**/api/run');
  await page.locator('#good').click();
  const { stepChanges, browser } = await (await healthy).json();
  expect(browser).toBe('Chromium');
  expect(stepChanges.map(item => item.step)).toEqual([1, 2, 3, 4, 5]);
  expect(stepChanges[0]).toMatchObject({
    changes: [{ kind: 'alert', before: '', after: 'Enter a license number' }],
    listCounts: [{ name: 'Drivers', count: 0 }],
  });
  expect(stepChanges.slice(1).every(item => !item.changes.length)).toBe(true);
  await expect(page.locator('#report')).toContainText('Healthy · Passed', { timeout: 28000 });
  await expect(page.locator('.snapshots')).toHaveCount(0);
  await expect(page.locator('#report')).toContainText('Desktop (1280 × 720)');
  await page.getByLabel('Screen size').selectOption('mobile');
  const faulty = page.waitForResponse('**/api/run');
  await page.locator('#bad').click();
  const failed = await (await faulty).json();
  await expect(page.locator('#report')).toContainText('Mobile (390 × 844)');
  expect(failed.stepChanges.at(-1)).toMatchObject({ step: 5, changes: [] });
  expect(failed.stepChanges[0].changes).toContainEqual(
    expect.objectContaining({ kind: 'listCount', name: 'Drivers', before: 0, after: 1 }),
  );
  await expect(page.locator('#report')).toContainText('Expected 0 matching elements, received 1.', {
    timeout: 28000,
  });
  await expect(page.locator('#report')).toContainText('No matching pull request or issue found');
  await expect(page.locator('.snapshots pre')).toHaveText([/Missing license/, /Missing license/]);
  const links = page.getByRole('link', { name: 'Download trace' });
  await expect(links).toHaveCount(2);
  const urls = await links.evaluateAll(items => items.map(item => /** @type {HTMLAnchorElement} */ (item).href));
  expect(urls[0]).not.toBe(urls[1]);
  const foreign = await page.request.get(urls[1], { headers: { Origin: 'https://example.com' } });
  expect(foreign.status()).toBe(403);
  const downloading = page.waitForEvent('download');
  await links.last().click();
  const trace = await downloading;
  expect(trace.suggestedFilename()).toMatch(/^casewright-.*\.zip$/);
  const bytes = await readFile(await trace.path());
  expect(bytes.includes(Buffer.from('0-trace.trace'))).toBe(true);
  expect(bytes.includes(Buffer.from('.jpeg'))).toBe(true);
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#bad')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#report')).toBeEmpty();
});

test('a hidden check passes for an absent row and fails for a visible row', async ({ page }) => {
  await page.goto('/');
  await page.locator('[data-edit="4"]').click();
  await page.locator('#action').selectOption('hidden');
  await page.locator('#submit').click();
  await expect(page.locator('#steps li').last()).toContainText('Is hidden');
  await expect(page.locator('#good')).toBeDisabled();
  await approve(page);
  expect(await download(page, 'Export test')).toContain('getByRole("listitem")).toBeHidden()');
  await page.locator('#good').click();
  await expect(page.locator('#report')).toContainText('Healthy · Passed', { timeout: 28000 });
  await page.locator('#bad').click();
  await expect(page.locator('#report')).toContainText('Step 5 failed. The element was still visible.', {
    timeout: 28000,
  });
});

test('a codegen import can be extended and saved, then reopened without approval', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#file').setInputFiles('examples/recording.txt');
  await page.locator('#submit').click();
  await expect(page.locator('#steps li')).toHaveCount(2);
  const sources = page.locator('#steps .provenance');
  await expect(sources).toHaveCount(2);
  const original = await sources.allTextContents();
  expect(original[0]).toContain('http://127.0.0.1:4317');
  await page.locator('[data-edit="0"]').click();
  await page.locator('#loc').fill('Submit');
  await page.locator('#submit').click();
  await expect(sources).toHaveText(original);
  await page.locator('#add').click();
  await page.locator('#action').selectOption('count');
  await page.locator('#role').selectOption('listitem');
  await page.locator('#value').fill('0');
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('toHaveCount(0)');
  await openScenario(page);
  await page.locator('#goal').fill('Require a new count.');
  await page.locator('[data-up="2"]').click();
  await expect(page.locator('#steps li').nth(1)).toContainText('Has count');
  await page.locator('[data-edit="1"]').click();
  await page.locator('#value').fill('2');
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('toHaveCount(2)');
  await approve(page);
  const json = await download(page, 'Save plan');
  expect(json).not.toContain('token');
  await page.locator('#goal').fill('Edited after saving.');
  await page.locator('#open').click();
  await page.locator('#source').fill(json);
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('toHaveCount(2)');
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#goal')).toHaveValue('Require a new count.');
  await expect(sources).toHaveText(original);
  await expect(page.locator('#steps li').nth(1).locator('.provenance')).toHaveCount(0);
  await page.locator('[data-down="0"]').click();
  await page.locator('[data-down="1"]').click();
  await expect(sources).toHaveText([original[1], original[0]]);
  await page.locator('[data-trash="2"]').click();
  await expect(sources).toHaveText([original[1]]);
  await expect(page.locator('#runs')).toContainText('your own app');
});

test('hover and double-click import as editable draft steps', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#file').setInputFiles('examples/pointer-recording.txt');
  await page.locator('#submit').click();
  await expect(page.locator('#steps li')).toHaveCount(3);
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#good')).toBeDisabled();

  for (const [index, action] of ['hover', 'dblclick'].entries()) {
    await page.locator(`[data-edit="${index}"]`).click();
    await expect(page.locator('#action')).toHaveValue(action);
    await page.locator('#loc').fill('Add driver');
    await page.locator('#submit').click();
    await expect(page.locator('#preview')).toContainText(`name: "Add driver", exact: true }).${action}()`);
  }
  await expect(page.locator('#badge')).toHaveText('Draft');
});

test('unsupported imports and incomplete recordings stay unapproved', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#source').fill(`
const bad = "synthetic";
await page.getByRole('button').click();
await page.waitForTimeout(500);`);
  await page.locator('#submit').click();
  await expect(page.locator('#error')).toHaveText(/Line 2:.*\nLine 4:/);
  await expect(page.locator('#source')).toBeVisible();
  await page.locator('#source').fill("await page.goto('/demo'); await page.getByRole('button').click();");
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('assertion');
  await expect(page.locator('#approve')).toBeDisabled();
});

test('mobile users can start fresh and review model data before a request', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/info', async (route) => {
    const response = await route.fetch();
    const info = await response.json();
    info.provider = { enabled: true, model: 'mock', origin: 'http://localhost:11434' };
    await route.fulfill({ json: info });
  });
  let count = 0;
  await page.route('**/api/draft', async (route) => {
    count++;
    const { consent, steps, url } = route.request().postDataJSON();
    expect(consent).toBe(true);
    expect(steps).toEqual([]);
    await route.fulfill({
      json: {
        plan: {
          title: 'Verify drivers',
          url,
          steps: [{ action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } }],
        },
        questions: ['Is the list empty?'],
        warnings: ['Review the target.'],
      },
    });
  });
  await page.goto('/');
  await expect(page.locator('#preview')).toContainText('toHaveCount');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.locator('#new').click();
  await page.locator('#submit').click();
  await page.locator('#target').fill('/demo');
  await page.locator('#goal').fill('Verify the driver list.');
  await page.getByLabel('Login state path').fill('playwright/.auth/reviewer.json');
  await page.locator('#ai').click();
  await expect(page.locator('#payload')).toContainText('Verify the driver list.');
  expect(count).toBe(0);
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('toBeVisible');
  await expect(page.getByLabel('Login state path')).toHaveValue('playwright/.auth/reviewer.json');
  await expect(page.locator('#notes')).toContainText('Is the list empty?');
  await expect(page.locator('#badge')).toHaveText('Draft');
  expect(count).toBe(1);
});

test('compare, repair missed coverage offline, review again and detect the regression', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  const compare = page.locator('#compare');
  await expect(compare).toBeDisabled();
  await approve(page);
  const request = page.waitForRequest('**/api/compare');
  await compare.click();
  const report = page.locator('#report');
  await expect(report).toContainText('Both demo builds passed', { timeout: 55000 });
  const approved = (await request).postDataJSON();
  const revise = (consent) => page.request.post('/api/revise', {
    headers: { Origin: new URL(page.url()).origin, 'X-Casewright': 'studio' },
    data: { ...approved, consent, requirement: 'Keep the driver list empty.' },
  });
  expect((await revise(false)).status()).toBe(403);
  const disabled = await revise(true);
  expect(disabled.status()).toBe(400);
  expect(await disabled.json()).toMatchObject({
    error: expect.stringMatching(/^Planner disabled/), revisionConsumed: false,
  });
  await page.getByRole('button', { name: 'Review missing check', exact: true }).click();
  const count = page.getByLabel('After step 1 · List item count equals “0”');
  await expect(count).not.toBeChecked();
  await page.locator('#cancel').click();
  await expect(compare).toBeEnabled();
  await expect(page.locator('#preview')).not.toContainText('toHaveCount');
  await page.getByRole('button', { name: 'Review missing check', exact: true }).click();
  await count.check();
  await page.getByText('Add to draft', { exact: true }).click();
  await expect(report).toBeEmpty();
  await expect(compare).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#preview')).toContainText('toHaveCount(0)');
  await approve(page);
  await compare.click();
  await expect(report).toContainText('Only the faulty build failed', { timeout: 55000 });
  await expect(report.getByRole('link', { name: /Download trace/ })).toHaveCount(2);
  await expect(page.locator('#workflow-confidence')).toHaveText(
    'Confidence: 100% · 1 clean run · 0 failures · 1 expected faulty-build failure excluded');
  await expect(report).toContainText('Expected 0 matching elements, received 1.');
  await expect(report).toContainText('Cause: assertion did not match');
});

const projectTest = test.extend({
  baseURL: async ({}, use) => {
    const server = makeServer(':memory:').listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await use('http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
});

projectTest('leaving warns only while plan edits are unsaved', async ({ page }) => {
  await page.goto('/');
  const name = page.locator('#name');
  const prompts = [];
  page.on('dialog', async dialog => {
    prompts.push(dialog.type());
    await dialog.accept();
  });
  await name.click();
  await page.reload();
  expect(prompts).toEqual([]);

  await name.fill('Unsaved draft');
  await page.reload();
  expect(prompts).toEqual(['beforeunload']);

  await name.fill('Local draft');
  await page.locator('#save-revision').click();
  await page.locator('#submit').click();
  await expect(page.locator('#project-status')).toContainText('v1 · Saved');
  await page.reload();
  expect(prompts).toHaveLength(1);

  await name.fill('Downloaded draft');
  await download(page, 'Save plan');
  await page.reload();
  expect(prompts).toHaveLength(1);

  await page.getByRole('button', { name: 'Delete step 5' }).click();
  const closed = page.waitForEvent('close');
  await page.close({ runBeforeUnload: true });
  await closed;
  expect(prompts).toEqual(['beforeunload', 'beforeunload']);
});

projectTest('projects survive reload and rollback creates a reviewable revision without erasing edits', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const status = page.locator('#project-status');
  const submit = page.locator('#submit');
  const save = page.locator('#save-revision');
  const projects = page.locator('#projects');
  const history = page.locator('#revision-list');
  await page.locator('#name').fill('Drivers <draft>');
  await approve(page);
  await save.click();
  await submit.click();
  await expect(status).toContainText('v1 · Saved');
  await openScenario(page);
  await page.locator('#goal').fill('New requirement');
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await expect(status).toContainText('Unsaved changes');
  await save.click();
  await submit.click();
  await expect(status).toContainText('v2 · Saved');
  await page.reload();
  await projects.click();
  await expect(page.locator('#project-preview')).toContainText('New requirement');
  await expect(page.locator('#project-preview')).toContainText('Step 5');
  await submit.click();
  await expect(page.locator('#goal')).toHaveValue('New requirement');
  await expect(page.locator('#steps li')).toHaveCount(4);
  await approve(page);
  await projects.click();
  await history.selectOption('1');
  await expect(submit).toHaveText('Restore as new revision');
  await expect(page.locator('#project-info')).toContainText('creates v3');
  await submit.click();
  await expect(status).toContainText('Drivers <draft> · v3 · Saved');
  await expect(page.locator('#steps li')).toHaveCount(5);
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#compare')).toBeDisabled();
  await projects.click();
  await expect(history.locator('option')).toHaveCount(3);
  await expect(history.locator('option').first()).toContainText('v3 from v1');
  await expect(history.locator('option').last()).toContainText('Approved');
  await page.locator('#project-delete').click();
  await page.getByRole('checkbox').check();
  await submit.click();
  await expect(status).toHaveText('Unsaved scenario');
  await projects.click();
  await expect(page.locator('#content')).toContainText('No projects yet');
});

projectTest('a stale tab can keep its edits as a separate project', async ({ page, context }) => {
  const other = await context.newPage();
  await page.goto('/');
  await page.locator('#name').fill('Original');
  async function save(tab) {
    await tab.locator('#save-revision').click();
    await tab.locator('#submit').click();
  }
  await save(page);
  await expect(page.locator('#project-status')).toContainText('v1 · Saved');
  await other.goto('/');
  await other.locator('#projects').click();
  await expect(other.locator('#submit')).toHaveText('Open project');
  await other.locator('#submit').click();
  await page.locator('#name').fill('Latest');
  await save(page);
  await expect(page.locator('#project-status')).toContainText('v2 · Saved');
  await other.locator('#name').fill('My copy');
  await save(other);
  await expect(other.locator('#error')).toContainText('Project changed');
  await other.locator('#save-copy').check();
  await other.locator('#submit').click();
  await expect(other.locator('#project-status')).toContainText('My copy · v1 · Saved');
  await other.locator('#projects').click();
  await expect(other.locator('#project-list option')).toHaveCount(2);
  await expect(other.locator('#project-list')).toContainText('Latest');
});

test('AI assertion revision requires explicit consent and returns an unapproved draft', async ({ page }) => {
  await page.route('**/api/info', async route => {
    const info = await (await route.fetch()).json();
    info.provider = { enabled: true, model: 'mock', origin: 'https://mock.example.test' };
    await route.fulfill({ json: info });
  });
  let revisions = 0;
  await page.route('**/api/revise', async route => {
    revisions++;
    const { plan, consent, token } = route.request().postDataJSON();
    expect(consent).toBe(true);
    expect(token).toBeTruthy();
    expect(plan.steps).toHaveLength(4);
    delete plan.loginStatePath;
    plan.steps.push({ action: 'count', locator: { by: 'role', role: 'listitem', name: '' }, value: '0' });
    await route.fulfill({ json: { plan, questions: [], warnings: ['Verify the list count.'] } });
  });
  await page.goto('/');
  await openScenario(page);
  await page.getByLabel('Login state path').fill('playwright/.auth/reviewer.json');
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await approve(page);
  const comparing = page.waitForRequest('**/api/compare');
  await page.locator('#compare').click();
  expect((await comparing).postDataJSON()).not.toHaveProperty('faulty');
  const report = page.locator('#report');
  await expect(report.locator('.fail')).toContainText(/Healthy · Passed · \d+\.\ds/, { timeout: 55000 });
  await expect(report.getByRole('button')).toHaveCount(0);
  const suggest = page.getByRole('button', { name: 'Suggest assertions with AI' });
  await suggest.click();
  await expect(page.locator('#payload')).toContainText('The faulty build adds an invalid driver.');
  await expect(page.locator('#content')).toContainText('only append assertions');
  await page.locator('#cancel').click();
  expect(revisions).toBe(0);
  await suggest.click();
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('toHaveCount(0)');
  expect(revisions).toBe(1);
  await expect(page.getByLabel('Login state path')).toHaveValue('playwright/.auth/reviewer.json');
  await expect(page.locator('#notes')).toContainText('Verify the list count.');
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#compare')).toBeDisabled();
  await expect(suggest).toHaveCount(0);
  await expect(report).toBeEmpty();
});

projectTest('opening the same saved head revokes approval without a reload', async ({ page }) => {
  await page.goto('/');
  await page.locator('#save-revision').click();
  await page.locator('#submit').click();
  await expect(page.locator('#project-status')).toContainText('v1 · Saved');
  const approving = page.waitForResponse('**/api/approve');
  await approve(page);
  const response = await approving;
  const { plan } = response.request().postDataJSON();
  const { token } = await response.json();
  await page.locator('#projects').click();
  await expect(page.locator('#submit')).toHaveText('Open project');
  await page.locator('#submit').click();
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  for (const id of ['good', 'bad', 'compare']) await expect(page.locator('#' + id)).toBeDisabled();
  const replay = await page.request.post('/api/run', {
    headers: { Origin: new URL(page.url()).origin, 'X-Casewright': 'studio' },
    data: { plan, token },
  });
  expect(replay.status()).toBe(403);
});

projectTest('discard confirmation protects edits before both open and restore', async ({ page }) => {
  await page.goto('/');
  const submit = page.locator('#submit');
  for (const name of ['First', 'Second']) {
    await page.locator('#name').fill(name);
    await page.locator('#save-revision').click();
    await submit.click();
    await expect(page.locator('#project-status')).toContainText(name);
  }
  await page.locator('#name').fill('Unsaved');
  for (const revision of ['2', '1']) {
    await page.locator('#projects').click();
    await page.locator('#revision-list').selectOption(revision);
    await submit.click();
    await expect(page.locator('#discard-edits')).toBeVisible();
    await page.locator('#cancel').click();
    await expect(page.locator('#name')).toHaveValue('Unsaved');
  }
  await page.locator('#projects').click();
  await page.locator('#revision-list').selectOption('1');
  await page.locator('#discard-edits').check();
  await submit.click();
  await expect(page.locator('#project-status')).toContainText('First · v3 · Saved');
});

test('only a consumed revision removes the suggestion and asks for another comparison', async ({ page }) => {
  await page.route('**/api/info', async route => {
    const info = await (await route.fetch()).json();
    info.provider = { enabled: true, model: 'mock', origin: 'https://mock.example.test' };
    await route.fulfill({ json: info });
  });
  await page.route('**/api/compare', route => {
    const run = { passed: true, durationMs: 100, message: 'Passed' };
    return route.fulfill({ json: { healthy: run, faulty: run, outcome: 'missed', advice: 'Both demo builds passed.' } });
  });
  /** @type {[number, string, boolean][] } */
  const failures = [
    [403, 'Review consent first.', false],
    [409, 'Another model request is in progress.', false],
    [400, 'Enter a requirement.', false],
    [400, 'Provider failed.', true],
  ];
  let calls = 0;
  await page.route('**/api/revise', route => {
    const [status, error, revisionConsumed] = failures[calls++];
    return route.fulfill({ status, json: { error, revisionConsumed } });
  });
  await page.goto('/');
  await approve(page);
  await page.locator('#compare').click();
  const suggest = page.locator('#suggest-assertions');
  await suggest.click();
  for (const [, message, consumed] of failures) {
    await page.locator('#submit').click();
    await expect(page.locator('#error')).toHaveText(message +
      (consumed ? ' Compare both builds again to request another revision.' : ''));
    await expect(suggest).toHaveCount(consumed ? 0 : 1);
    await expect(page.locator('#submit')).toHaveText(consumed ? 'Done' : 'Send and draft');
  }
  await page.locator('#submit').click();
  expect(calls).toBe(failures.length);
});

test('a failed recording leaves the current steps available for review', async ({ page }) => {
  await page.goto('/');
  await page.locator('#record').click();
  await page.locator('#record-url').fill('invalid');
  await page.locator('#submit').click();
  await expect(page.locator('#error')).not.toBeEmpty();
  await expect(page.locator('#record-url')).toHaveValue('invalid');
  await page.locator('#cancel').click();
  await expect(page.locator('#record-status')).toHaveText('Not recording');
  await expect(page.locator('#steps li')).toHaveCount(5);
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await expect(page.locator('#steps li')).toHaveCount(4);
});

async function tabTo(page, target, reverse = false) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 75; i++) {
    if (await target.evaluate(el => el === document.activeElement)) return;
    await page.keyboard.press(reverse ? 'Shift+Tab' : 'Tab');
  }
  await expect(target).toBeFocused();
}

test('keyboard authoring, approval, export, run and saved workflow review', async ({ page }) => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  const press = key => page.keyboard.press(key);
  const button = name => page.getByRole('button', { name, exact: true });
  const activate = async (target, reverse) => {
    await tabTo(page, target, reverse);
    await press('Enter');
  };
  try {
    await page.goto('http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port);
    const edit = page.getByRole('button', { name: /^Edit step 1:/ });
    await activate(edit);
    await expect(page.getByRole('dialog', { name: 'Edit step 1' })).toBeVisible();
    await expect(page.locator('#dialog-title')).toBeFocused();
    await press('Shift+Tab');
    await expect(button('Save changes')).toBeFocused();
    await press('Tab');
    await expect(button('Close')).toBeFocused();
    await press('Shift+Tab');
    await expect(button('Save changes')).toBeFocused();
    await press('Escape');
    await expect(edit).toBeFocused();
    await press('Enter');
    await tabTo(page, page.getByLabel('Target name'));
    await press('ControlOrMeta+a');
    await page.keyboard.type('Add driver');
    await activate(button('Save changes'));
    await expect(edit).toBeFocused();
    await expect(page.getByRole('status', { name: 'Plan validation' })).toContainText('ready');
    await press('Tab');
    await expect(button('Line 5 in spec, for step 1')).toBeFocused();
    await activate(button('Line 6 in spec, for step 2'));
    await expect(page.locator('#dialog')).toBeHidden();
    await expect(page.locator('#steps [aria-current="true"]')).toContainText('Is visible');
    await expect(button('Run healthy build')).toBeDisabled();
    await activate(button('Approve test'));
    await tabTo(page, page.getByRole('checkbox', { name: /I reviewed/ }));
    await press('Space');
    await activate(button('Approve version'));
    await expect(button('Export test')).toBeFocused();
    const download = page.waitForEvent('download');
    await press('Enter');
    expect((await download).suggestedFilename()).toMatch(/\.spec\.ts$/);
    await activate(button('Run healthy build'));
    const results = page.getByRole('status', { name: 'Run results' });
    await expect(results).toBeFocused();
    await expect(results).toContainText('Healthy · Passed', { timeout: 28000 });
    await activate(button('Save to knowledge base'));
    await activate(button('Save workflow'));
    await expect(button('Knowledge base')).toBeFocused();
    const saved = page.getByRole('button', { name: /Approved · Knowledge base v1/ });
    await activate(saved);
    await expect(page.getByRole('status', { name: 'Workflow review' })).toContainText('Confidence');
    await tabTo(page, page.getByRole('dialog').getByRole('link', { name: /Download/ }));
    await press('Escape');
    await expect(saved).toBeFocused();
    await activate(button('Move down step 1'));
    await expect(button('Move down step 2')).toBeFocused();
    await expect(button('Export test')).toBeHidden();
    await activate(button('Delete step 2'));
    await expect(button('Delete step 2')).toBeFocused();
  } finally {
    server.close();
  }
});

test('cancel preserves approval and finishing the next recording loads a draft', async ({ page }) => {
  /** @type {EventEmitter & {kill?: (signal: string) => void}} */
  const first = new EventEmitter();
  const firstStarted = Promise.withResolvers();
  first.kill = (signal) => {
    if (signal === 'SIGTERM') queueMicrotask(() => first.emit('close', 0));
  };
  let firstFile;
  const child = new EventEmitter();
  const started = Promise.withResolvers();
  const server = makeServer(':memory:', undefined, undefined, (_, args) => {
    if (!firstFile) {
      firstFile = args[args.indexOf('-o') + 1];
      firstStarted.resolve();
      return first;
    }
    started.resolve(args[args.indexOf('-o') + 1]);
    return child;
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  let file;
  try {
    await page.goto(origin);
    await approve(page);
    const review = page.getByRole('region', { name: /Test steps/ });
    const status = review.getByRole('status');
    await expect(status).toHaveText('Not recording');
    await tabTo(page, page.getByRole('button', { name: 'Record actions' }), true);
    await page.keyboard.press('Enter');
    await tabTo(page, page.getByRole('button', { name: 'Start recording' }));
    await page.keyboard.press('Enter');
    await expect(status).toContainText('Recording in progress');
    await expect(status).toBeInViewport();
    await expect(page.locator('#dialog')).toBeHidden();
    await firstStarted.promise;
    await writeFile(firstFile, await readFile('examples/recording.txt'));
    const before = await review.locator('li').allTextContents();
    await expect(page.getByRole('button', { name: 'Cancel recording' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#record')).toBeFocused();
    await expect(status).toHaveText('Not recording');
    await expect(page.locator('#badge')).toHaveText('Approved');
    expect(await review.locator('li').allTextContents()).toEqual(before);
    await expect(page.locator('#dialog')).toBeHidden();
    await tabTo(page, page.getByRole('button', { name: 'Record actions' }), true);
    await page.keyboard.press('Enter');
    await tabTo(page, page.getByRole('button', { name: 'Start recording' }));
    await page.keyboard.press('Enter');
    file = await started.promise;
    await writeFile(file, (await readFile('examples/recording.txt', 'utf8')).replace('http://127.0.0.1:4317', origin));
    child.emit('close', 0);
    await expect(page.locator('#toast')).toContainText('imported as a draft');
    await expect(page.locator('#target')).toHaveValue('/demo');
    await expect(status).toHaveText('Not recording');
    await expect(review.locator('li')).toHaveCount(2);
    const session = file.match(/recording-([a-f0-9-]+)\.ts$/)[1];
    await expect(page.locator('#steps .provenance')).toContainText([
      'Recorded · /demo · Click · button #1 · Session ' + session,
      'Session ' + session,
    ]);
    await review.getByRole('button', { name: 'Move down step 1' }).click();
    await expect(review.locator('li').last()).toContainText('Add driver');
    await review.getByRole('button', { name: 'Delete step 2' }).click();
    await expect(review.locator('li')).toHaveCount(1);
    await expect(review.locator('li')).toContainText('Enter a license number');
    await expect(page.locator('#badge')).toHaveText('Draft');
    await expect(page.locator('#export')).toBeHidden();
    await expect(page.locator('#good')).toBeDisabled();
  } finally {
    first.emit('close', 1);
    child.emit('close', 1);
    server.close();
    if (firstFile) await unlink(firstFile);
    if (file) await unlink(file);
  }
});

test('save to folder shows the exact path and waits for confirmation', async ({ page }) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'studio-'));
  try {
    const folder = join(root, 'My project');
    await mkdir(folder);
    await page.goto('/');
    const save = page.getByRole('button', { name: 'Save to folder' });
    await expect(save).toBeHidden();
    await approve(page);
    const exported = await download(page, 'Export test');
    const path = join(folder, 'tests', 'reject-a-blank-license-number.spec.ts');
    async function review() {
      await save.click();
      const input = page.getByLabel('Destination folder');
      await input.fill(root);
      await page.getByRole('button', { name: 'Browse folders' }).click();
      await page.getByRole('button', { name: 'My project', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Review path' })).toBeDisabled();
      await page.getByRole('button', { name: 'Use this folder' }).click();
      await expect(input).toHaveValue(folder);
      await expect(page.locator('#destination')).toHaveCount(0);
      await page.getByRole('button', { name: 'Review path' }).click();
      await expect(page.locator('#destination')).toHaveText(path);
    }
    await review();
    await expect(page.locator('#content')).toContainText('package.json, playwright.config.ts, tests/');
    const workflow = page.getByLabel('Add a GitHub Actions workflow');
    await expect(workflow).not.toBeChecked();
    await workflow.check();
    const git = page.getByLabel('Initialize a Git repository in this folder');
    await expect(git).not.toBeChecked();
    await git.check();
    await page.locator('#cancel').click();
    expect(await readdir(folder)).toEqual([]);
    await review();
    await expect(workflow).not.toBeChecked();
    await workflow.check();
    const config = page.locator('#config-preview');
    await expect(config).not.toContainText('projects:');
    await page.locator('#project-browsers').getByLabel('WebKit').check();
    await page.locator('#project-browsers').getByLabel('Firefox').check();
    const configText = await config.textContent();
    expect(configText).toContain("name: 'firefox', use: { browserName: 'firefox' }");
    expect(configText).toContain("name: 'webkit', use: { browserName: 'webkit' }");
    expect(configText).not.toContain('chromium');
    const workflowPath = '.github/workflows/playwright.yml';
    await expect(page.locator('#workflow-path')).toHaveText(workflowPath);
    const preview = await page.locator('#workflow-preview').textContent();
    expect(preview).toContain('install --with-deps firefox webkit');
    expect(preview).toContain('npx playwright test');
    expect(await readdir(folder)).toEqual([]);
    await expect(git).not.toBeChecked();
    await git.check();
    await page.getByRole('button', { name: 'Create project and save', exact: true }).click();
    await expect(page.locator('#content')).toContainText('Save approved Playwright spec');
    for (const file of ['package.json', 'playwright.config.ts', 'tests/reject-a-blank-license-number.spec.ts'])
      await expect(page.locator('#content')).toContainText(file);
    await page.locator('#cancel').click();
    await expect(page.locator('#dialog')).toBeHidden();
    expect(await readFile(path, 'utf8')).toBe(exported);
    expect(await readFile(join(folder, 'playwright.config.ts'), 'utf8')).toBe(configText);
    expect(await readFile(join(folder, workflowPath), 'utf8')).toBe(preview);
    expect(await readFile(join(folder, '.git', 'HEAD'), 'utf8')).toMatch(/^ref: refs\/heads\//);
    expect(await readdir(join(folder, '.git', 'refs', 'heads'))).toEqual([]);
    expect(await readFile(join(folder, '.git', 'config'), 'utf8')).not.toContain('[remote');
    await page.getByRole('button', { name: 'Delete step 5' }).click();
    await expect(save).toBeHidden();
    await approve(page);
    const updated = await download(page, 'Export test');
    await review();
    await expect(git).toHaveCount(0);
    await expect(workflow).toHaveCount(0);
    await expect(page.locator('#spec-diff')).toContainText(/-.*toHaveCount/);
    expect(await readFile(path, 'utf8')).toBe(exported);
    await page.locator('#cancel').click();
    expect(await readFile(path, 'utf8')).toBe(exported);
    await review();
    await page.getByRole('button', { name: 'Replace spec', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Commit locally' })).toBeVisible();
    await expect(page.locator('#content')).not.toContainText('package.json');
    const localGit = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim();
    localGit('config', 'user.name', 'Reviewer');
    localGit('config', 'user.email', 'reviewer@example.test');
    await page.getByRole('button', { name: 'Commit locally' }).click();
    await expect(page.locator('#dialog')).toBeHidden();
    expect(localGit('ls-tree', '-r', '--name-only', 'HEAD')).toBe('tests/reject-a-blank-license-number.spec.ts');
    expect(await readFile(path, 'utf8')).toBe(updated);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed run links the verified GitHub change', async ({ page }) => {
  await page.goto('/');
  await approve(page);
  await page.route('**/api/run', route => route.fulfill({ json: {
    passed: false, message: 'Step 5 failed. <img src=x>', durationMs: 200,
    history: { repo: 'org/app', path: 'web/demo.html', pull: 22, issue: { repo: 'org/app', number: 13 } },
  } }));
  await page.locator('#bad').click();
  await expect(page.locator('#report')).toContainText('Step 5 failed. <img src=x> · Cause: unknown');
  await expect(page.locator('#report img')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Pull request #22' })).toHaveAttribute('href', 'https://github.com/org/app/pull/22');
  await expect(page.getByRole('link', { name: 'Issue #13' })).toHaveAttribute('href', 'https://github.com/org/app/issues/13');
});

test('the request form ends the scenario pane', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.line').first()).toBeVisible();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const form = await page.locator('#request-form').boundingBox();
    const pane = await page.locator('.scenario').boundingBox();
    const steps = await page.locator('.steps').boundingBox();
    expect(form.x).toBe(pane.x);
    expect(form.width).toBeCloseTo(pane.width, 0);
    expect(form.y).toBeCloseTo(steps.y + steps.height, 0);
  }
});

test('requests are received as plain text without changing the draft', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.line').first()).toBeVisible();
  const preview = await page.locator('.line').allTextContents();
  const requirement = await page.locator('#goal').inputValue();
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
  });
  const input = page.getByLabel('Test request');
  const status = page.locator('#request-status');
  for (const blank of ['', '   ']) {
    await input.fill(blank);
    await page.getByRole('button', { name: 'Submit request' }).click();
    await expect(status).toHaveText('Enter a request before submitting.');
  }
  const text = 'test the invoice approval flow <img src=x>';
  await input.fill(text);
  await input.press('Enter');
  await expect(status).toHaveText('Request received — ' + text);
  await expect(status.locator('img')).toHaveCount(0);
  expect(posts).toEqual(['/api/requests']);
  await expect(page.locator('#goal')).toHaveValue(requirement);
  expect(await page.locator('.line').allTextContents()).toEqual(preview);
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
});

test('browse earlier approved workflows and download their original spec', async ({ page }) => {
  await page.goto('/');
  const save = page.locator('#save-knowledge');
  await expect(save).toBeHidden();
  for (const version of [1, 2]) {
    if (version === 2) await page.getByRole('button', { name: 'Delete step 5' }).click();
    await approve(page);
    await save.click();
    const summary = page.getByLabel('Workflow summary');
    if (version === 2) await expect(summary).toHaveValue('Reconcile invoices');
    await summary.fill(version === 1 ? 'Reconcile invoices' : 'Review <b>payments</b>');
    await page.getByRole('button', { name: 'Save workflow' }).click();
    await expect(save).toBeHidden();
    if (version === 1) {
      for (const [button, outcome, score] of [
        ['good', 'Healthy · Passed', '100% · 1 clean run · 0 failures'],
        ['bad', 'Faulty · Failed', '50% · 1 clean run · 1 failure'],
      ]) {
        await page.locator('#' + button).click();
        await expect(page.locator('#report')).toContainText(outcome, { timeout: 28000 });
        await expect(page.locator('#workflow-confidence')).toHaveText('Confidence: ' + score);
        await page.locator('#knowledge').click();
        await expect(page.locator('#workflow-detail')).toContainText('Confidence: ' + score);
        await page.keyboard.press('Escape');
      }
    }
  }
  await page.route('**/api/knowledge/read', async route => {
    const response = await route.fetch();
    const json = await response.json();
    if (route.request().postDataJSON().version === 1)
      json.issue = { repo: 'org/app', number: 42, title: '<img src=x> Drivers' };
    await route.fulfill({ response, json });
  });
  await page.reload();
  const row = page.locator('#workflow-list button').filter({ hasText: 'Approved · Knowledge base' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('v2');
  await row.click();
  const detail = page.locator('#workflow-detail');
  await expect(detail).toContainText('Confidence: Not enough history');
  await expect(detail).toContainText('Review <b>payments</b>');
  await expect(detail).toContainText('Spec revision');
  await expect(detail).not.toContainText('listitem');
  await page.locator('#workflow-version').selectOption('1');
  await expect(detail).toContainText('Reconcile invoices');
  await expect(detail).toContainText('Confidence: 50%');
  await expect(detail).toContainText('listitem');
  await expect(detail).toContainText('Expected outcome');
  const getting = page.waitForEvent('download');
  await detail.getByRole('link').click();
  const code = await readFile(await (await getting).path(), 'utf8');
  expect(code).toContain('toHaveCount(0)');
  await expect(detail).toContainText(createHash('sha256').update(code).digest('hex'));
  const panel = page.getByRole('region', { name: 'Workflow details' });
  await page.getByRole('button', { name: 'Open as draft' }).click();
  await expect(panel).toContainText('org/app#42 · <img src=x> Drivers');
  await expect(panel.getByRole('link')).toHaveAttribute('href', 'https://github.com/org/app/issues/42');
  await expect(panel.locator('img')).toHaveCount(0);
  await expect(panel).toContainText('Confidence: 50%');
  await expect(panel).toContainText('toHaveCount(0)');
  await row.click();
  await expect(detail).toContainText('Not enough history');
  await page.locator('#content input[type=checkbox]').check();
  await page.getByRole('button', { name: 'Open as draft' }).click();
  await expect(panel).toContainText('No GitHub issue linked');
  await expect(panel).toContainText('Not enough history');
  await expect(panel.locator('.line').first()).toBeVisible();
  await expect(panel).not.toContainText('toHaveCount(0)');
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#badge')).toHaveText('Draft');
});

test('closing a step editor cannot clear a newly opened step', async ({ page }) => {
  await page.goto('/');
  await page.locator('[data-edit="0"]').click();
  await page.evaluate(async () => {
    const dialog = document.querySelector('#dialog');
    const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    /** @type {HTMLButtonElement} */ (document.querySelector('#cancel')).click();
    /** @type {HTMLButtonElement} */ (document.querySelector('#add')).click();
    await closed;
  });
  await expect(page.locator('#action')).toBeVisible();
});

test('request results show saved titles as text and clear on a new search', async ({ page }) => {
  await page.goto('/');
  await page.locator('#name').fill('Invoice rejection');
  await approve(page);
  await page.locator('#save-knowledge').click();
  await page.getByRole('button', { name: 'Save workflow' }).click();
  await expect(page.locator('#save-knowledge')).toBeHidden();
  await page.reload();
  const title = 'Invoice approval <img src=x>';
  await page.locator('#name').fill(title);
  await approve(page);
  await page.locator('#save-knowledge').click();
  await page.getByRole('button', { name: 'Save workflow' }).click();
  await expect(page.locator('#save-knowledge')).toBeHidden();
  await page.reload();
  await approve(page);
  const input = page.getByLabel('Test request');
  const results = page.locator('#request-matches');
  await input.fill('Check the invoice approval flow');
  await input.press('Enter');
  const compose = results.getByRole('button', { name: 'Compose draft' });
  const approval = results.getByRole('checkbox', { name: /Invoice approval/ });
  const rejection = results.getByRole('checkbox', { name: /Invoice rejection/ });
  await expect(results.getByRole('listitem')).toContainText([title + ' · v1', 'Invoice rejection']);
  await expect(compose).toBeDisabled();
  await expect(results.locator('img')).toHaveCount(0);
  await expect(page.locator('#badge')).toHaveText('Approved');
  await rejection.check();
  await approval.check();
  await rejection.uncheck();
  await compose.click();
  await expect(page.locator('#steps li')).toHaveCount(5);
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#name')).toHaveValue(title);
  await expect(page.locator('#notes')).toContainText(/Workflow [a-f0-9-]{36} · v1/);
  await expect(page.locator('#preview')).toContainText(title);
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#save-spec')).toBeHidden();
  await input.fill('Invoice again');
  await input.press('Enter');
  await approval.check();
  await compose.click();
  await expect(page.locator('#goal')).toHaveValue('Invoice again');
  await page.locator('#name').fill('Edited invoice');
  await expect(page.locator('#preview')).toContainText('Edited invoice');
  await approve(page);
  let submissions = 0;
  page.on('request', request => {
    if (request.url().endsWith('/api/requests')) submissions++;
  });
  await input.fill('Invoice review');
  await input.press('Enter');
  await rejection.check();
  await compose.click();
  await page.locator('#cancel').click();
  await expect(page.locator('#name')).toHaveValue('Edited invoice');
  await compose.click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('#goal')).toHaveValue('Invoice review');
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#name')).toHaveValue('Invoice rejection');
  expect(submissions).toBe(1);
  await input.fill('Renew subscription');
  await expect(results).toBeEmpty();
  await input.press('Enter');
  await expect(results).toHaveText('No knowledge-base workflows matched.');
});

for (const action of ['Open', 'Delete']) {
  projectTest(action + ' project keeps keyboard focus after a late workflow refresh', async ({ page }) => {
    await page.goto('/');
    const activate = async target => {
      await tabTo(page, target);
      await page.keyboard.press('Enter');
    };
    await expect(page.locator('#save-revision')).toBeEnabled();
    await activate(page.locator('#save-revision'));
    await activate(page.getByRole('button', { name: 'Create project' }));
    const entry = page.locator('#workflow-list button');
    await activate(entry);
    await expect(page.getByRole('button', { name: 'Open project' })).toBeEnabled();
    if (action === 'Delete') {
      await activate(page.locator('#project-delete'));
      await tabTo(page, page.getByRole('checkbox'));
      await page.keyboard.press('Space');
    }
    // Deliver the refreshed list only after native dialog focus restoration.
    await page.locator('#dialog').evaluate(dialog => {
      dialog.addEventListener('close', () => dialog.dataset.closed = 'true', { once: true });
    });
    await page.route('**/api/projects/list', async route => {
      await page.locator('#dialog[data-closed]').waitFor({ state: 'attached' });
      await route.continue();
    });
    const previous = await entry.elementHandle();
    await activate(page.getByRole('button', { name: action + ' project', exact: true }));
    await expect.poll(() => previous.evaluate(el => el.isConnected)).toBe(false);
    await expect(action === 'Delete' ? page.locator('#projects') : entry).toBeFocused();
  });
}

projectTest('request keyboard focus and distinct delete buttons', async ({ page }) => {
  await page.goto('/');
  const input = page.locator('#request');
  await tabTo(page, input, true);
  for (const text of ['Review invoices', 'Review orders']) {
    await page.keyboard.type(text);
    await page.keyboard.press('Tab');
    await expect(page.locator('#send-request')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#request-status')).toContainText(text);
    await expect(input).toBeFocused();
  }
  const summary = page.locator('#saved-requests summary');
  await tabTo(page, summary);
  await page.keyboard.press('Enter');
  const remove = page.getByRole('button', { name: /Delete request.*Review invoices/ });
  await tabTo(page, remove);
  page.once('dialog', dialog => dialog.accept());
  await page.keyboard.press('Enter');
  await expect(remove).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Delete request.*Review orders/ })).toBeVisible();
  await expect(summary).toBeFocused();
});

projectTest('saved workflows show literal titles and open the selected project for review only', async ({ page }) => {
  await page.route('**/api/projects/list', async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const project of json.projects)
      if (project.title.startsWith('Drivers'))
        project.issue = { repo: 'org/app', number: 17, title: '<img src=x> registration' };
    await route.fulfill({ response, json });
  });
  await page.goto('/');
  const list = page.locator('#workflow-list');
  await expect(list).toHaveText('No saved workflows yet.');
  for (const title of ['Drivers <b>test</b>', 'Other']) {
    await page.locator('#name').fill(title);
    await page.locator('#save-revision').click();
    if (title === 'Other') await page.locator('#save-copy').check();
    await page.locator('#submit').click();
    await expect(list).toContainText(title);
  }
  await expect(list.getByRole('button', { name: /Other/ })).toContainText('No GitHub issue linked');
  const row = list.getByRole('button', { name: /Drivers/ });
  await expect(row).toContainText('Draft');
  await expect(row).toContainText('org/app#17 · <img src=x> registration');
  await expect(row.locator('b, img')).toHaveCount(0);
  const requests = [];
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  await row.click();
  await expect(page.locator('#project-preview')).toContainText('Drivers <b>test</b>');
  await expect(page.locator('#name')).toHaveValue('Other');
  await expect(page.locator('#badge')).toHaveText('Draft');
  expect(requests).toEqual(['/api/projects/list', '/api/projects/history', '/api/projects/read']);
  await page.route('**/api/projects/open', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.issue = { repo: 'org/app', number: 17, title: '<img src=x> registration' };
    json.runs = { clean: 3, failures: 1 };
    await route.fulfill({ response, json });
  });
  await page.getByRole('button', { name: 'Open project' }).click();
  const panel = page.getByRole('region', { name: 'Workflow details' });
  await expect(panel).toContainText('org/app#17 · <img src=x> registration');
  await expect(panel).toContainText('Confidence: 75%');
  await expect(panel.locator('#preview')).toContainText('Drivers <b>test</b>');
  await expect(panel.locator('#preview b, img')).toHaveCount(0);
  await page.locator('#name').fill('Edited');
  await expect(panel).toContainText('No GitHub issue linked');
  await expect(panel).toContainText('Not enough history');
});

test('recorder checks and snapshot notes import as a draft', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#file').setInputFiles('examples/recorder-assertions.txt');
  await page.locator('#submit').click();
  await expect(page.locator('#steps li')).toContainText(['Is empty', 'Is unchecked']);
  await expect(page.locator('#notes')).toBeVisible();
  await expect(page.locator('#notes')).toContainText('toMatchAriaSnapshot needs review');
  await expect(page.locator('#preview')).toContainText('.toBeEmpty()');
  await expect(page.locator('#preview')).toContainText('.not.toBeChecked()');
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#good')).toBeDisabled();
});

for (const [fixture, action, preview] of [
  ['file-upload', 'setInputFiles', '.setInputFiles([{ name: "sample-1.txt"'],
  ['right-click', 'rightClick', '.click({"button":"right"})'],
  ['shift-click', 'shiftClick', '.click({"modifiers":["Shift"]})'],
]) {
  test(`${fixture} imports as an editable draft`, async ({ page }) => {
    await page.goto('/');
    await page.locator('#open').click();
    await page.locator('#file').setInputFiles(`examples/${fixture}.txt`);
    await page.locator('#submit').click();
    await expect(page.locator('#preview')).toContainText(preview);
    await expect(page.locator('#badge')).toHaveText('Draft');
    await expect(page.locator('#export')).toBeHidden();
    await expect(page.locator('#good')).toBeDisabled();
    await page.locator('[data-edit="0"]').click();
    await expect(page.locator('#action')).toHaveValue(action);
    await page.locator('#loc').fill('edited');
    await page.locator('#submit').click();
    await expect(page.locator('#preview')).toContainText('getByTestId("edited")' + preview);
  });
}

test('cancel keeps a raw capture and confirmation removes only that file without losing approval', async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), 'studio-recordings-'));
  const server = makeServer(':memory:', undefined, undefined, undefined, root).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const name = 'recording-12345678-1234-4321-8123-123456789abc.ts';
    const other = 'recording-aaaaaaaa.ts';
    await writeFile(join(root, name), 'private');
    await writeFile(join(root, other), 'keep');
    await page.goto('http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port);
    await approve(page);
    const before = await download(page, 'Export test');
    await page.locator('#record').click();
    await page.getByText('Manage raw recordings').click();
    const remove = page.getByRole('button', { name: 'Delete ' + name });
    page.once('dialog', dialog => dialog.dismiss());
    await remove.click();
    expect(await readFile(join(root, name), 'utf8')).toBe('private');
    page.once('dialog', dialog => dialog.accept());
    await remove.click();
    await expect(remove).toHaveCount(0);
    await expect(page.locator('#recordings')).toContainText(other);
    expect(await readdir(root)).toEqual([other]);
    await page.locator('#submit').click();
    await expect(page.locator('#badge')).toHaveText('Approved');
    expect(await download(page, 'Export test')).toEqual(before);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('saved requests display as text and delete locally across reloads', async ({ page, baseURL }) => {
  await page.goto('/');
  const text = 'Review synthetic order <img src=x>';
  await page.locator('#request').fill(text);
  await page.locator('#send-request').click();
  await expect(page.locator('#request-status')).toContainText(text);
  await page.reload();
  await expect(page.locator('.line').first()).toBeVisible();
  const calls = [];
  page.on('request', request => calls.push(request.url()));
  const summary = page.getByText('Saved requests', { exact: true });
  const list = page.locator('#request-history');
  await summary.click();
  const row = list.locator('.row').filter({ hasText: text });
  await expect(row).toBeVisible();
  await expect(row.locator('img')).toHaveCount(0);
  page.once('dialog', dialog => dialog.accept());
  await row.getByRole('button', { name: 'Delete request' }).click();
  await expect(row).toHaveCount(0);
  await expect(list).not.toContainText('Loading requests');
  expect(calls).toEqual(['list', 'delete', 'list'].map(action => baseURL + '/api/requests/' + action));
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
  await page.reload();
  await summary.click();
  await expect(list).not.toBeEmpty();
  await expect(list).not.toContainText('Loading requests');
  await expect(row).toHaveCount(0);
});

test('recorded shortcuts and positions remain editable drafts until approval', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#file').setInputFiles('examples/recording-positions.txt');
  await page.locator('#submit').click();
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
  await page.locator('[data-edit="0"]').click();
  await expect(page.locator('#value')).toHaveValue('ControlOrMeta+a');
  await page.locator('#value').fill('Shift+Tab');
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('.first().press("Shift+Tab")');
  await expect(page.locator('#preview')).toContainText('.nth(0)).toBeVisible()');
  await approve(page);
  const spec = await download(page, 'Export test');
  expect(spec).toContain('.first().press("Shift+Tab")');
  expect(spec).toContain('.nth(0)).toBeVisible()');
});

test('frame and popup operations remain visible as review notes in a draft', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#file').setInputFiles('examples/recorder-frames-popups.txt');
  await page.locator('#submit').click();
  const notes = page.locator('#notes');
  await expect(notes).toBeVisible();
  await expect(notes).toContainText('Frame step needs review');
  await expect(notes).toContainText('Popup step needs review');
  await expect(page.locator('#steps li')).toHaveCount(2);
  await expect(page.locator('#preview')).toContainText('receipt');
  await expect(page.locator('#preview')).toContainText('Done');
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#good')).toBeDisabled();
});

async function requestMockCheck(page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await approve(page);
  await page.locator('#compare').click();
  await page.getByText('Try mock agent').click();
  await page.getByRole('button', { name: 'Request draft' }).click();
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#preview')).toContainText('toHaveCount(0)');
}

test('approving without the deleted agent step preserves its discarded decision after reload', async ({ page }) => {
  await requestMockCheck(page);
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await approve(page);
  await page.reload();
  await page.locator('#agent-history').click();
  const record = page.locator('#content section').first();
  await expect(record).toContainText('mock · check · Accepted · discarded');
  await record.getByRole('button', { name: 'Delete record' }).click();
  await expect(record).toHaveCount(0);
});

test('mock agent revision clears approval until a person reviews the new draft', async ({ page }) => {
  await requestMockCheck(page);
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
  await page.locator('#undo').click();
  await expect(page.locator('#steps li')).toHaveCount(4);
  await page.locator('#redo').click();
  await expect(page.locator('#steps li')).toHaveCount(5);
  await page.getByRole('button', { name: 'Delete step 5' }).click();
  await page.locator('#undo').click();
  await expect(page.locator('#preview')).toContainText('toHaveCount(0)');
  await approve(page);
  await page.locator('#agent-history').click();
  await expect(page.locator('#content')).toContainText('Accepted · approved');
  await expect(page.locator('#content')).toContainText('appendEmptyDriverCheck');
  await page.getByRole('button', { name: 'Delete record' }).click();
  await expect(page.locator('#content')).toHaveText('No local proposals.');
  await page.locator('#submit').click();
  expect(await download(page, 'Export test')).toContain('toHaveCount(0)');
});

test('a reviewed redaction marker skips traces on passing and failing builds', async ({ page }) => {
  await page.goto('/');
  await page.locator('#name').fill('Synthetic [REDACTED] example');
  await approve(page);
  for (const [button, outcome] of [['#good', 'Healthy · Passed'], ['#bad', 'Expected 0 matching elements, received 1.']]) {
    await page.locator(button).click();
    await expect(page.locator('#report')).toContainText(outcome, { timeout: 28000 });
    await expect(page.locator('#report')).toContainText('Trace skipped because the plan may contain sensitive data.');
    await expect(page.getByRole('link', { name: 'Download trace' })).toHaveCount(0);
    await expect(page.locator('.snapshots')).toHaveCount(0);
  }
});

test('save approved workflows together, cancel, and review a conflict separately', async ({ page }) => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'suite-'));
  try {
    const titles = ['Suite alpha', 'Suite beta'];
    const specs = [];
    for (const title of titles) {
      await page.goto('/');
      await page.locator('#name').fill(title);
      await approve(page);
      specs.push(await download(page, 'Export test'));
      await page.locator('#save-knowledge').click();
      await page.getByRole('button', { name: 'Save workflow' }).click();
      await expect(page.locator('#save-knowledge')).toBeHidden();
    }
    const paths = ['suite-alpha', 'suite-beta'].map(name => join(folder, 'tests', name + '.spec.ts'));
    async function review() {
      await page.locator('#save-suite').click();
      for (const title of titles) await page.getByRole('checkbox', { name: new RegExp(title) }).check();
      await page.getByRole('button', { name: 'Choose folder' }).click();
      await page.getByLabel('Destination folder').fill(folder);
      await page.locator('#submit').click();
      for (const path of paths) await expect(page.locator('#content')).toContainText(path);
    }
    await review();
    await page.locator('#cancel').click();
    expect(await readdir(folder)).toEqual([]);
    await review();
    await page.locator('#submit').click();
    await expect(page.locator('#dialog')).toBeHidden();
    for (const [i, path] of paths.entries()) expect(await readFile(path, 'utf8')).toBe(specs[i]);
    await unlink(paths[1]);
    await writeFile(paths[0], '// old');
    await review();
    await page.getByRole('radio').check();
    await page.getByRole('button', { name: 'Review update' }).click();
    await page.locator('#submit').click();
    await expect(page.locator('#spec-diff')).toContainText('// old');
    await page.getByRole('button', { name: 'Replace spec' }).click();
    await expect(page.locator('#dialog')).toBeHidden();
    expect(await readFile(paths[0], 'utf8')).toBe(specs[0]);
    expect(await readdir(join(folder, 'tests'))).toEqual(['suite-alpha.spec.ts']);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('demo observations mask sensitive fields and messages and ignore hidden content', async ({ page }) => {
  const { demoObserver } = await import('../src/demo-changes.js');
  await page.setContent(`
    <label>Item<input></label><label>Token<input></label>
    <div role="status">Waiting</div><div role="alert" hidden></div>
    <ul><li>First</li></ul>`);
  const info = { annotations: [] };
  const capture = demoObserver(page, info);
  await capture(0);
  await page.getByLabel('Item').fill('Pear');
  await page.getByLabel('Token').fill('private-value');
  await page.evaluate(() => {
    document.querySelector('[role=status]').textContent = 'Saved user@example.org';
    document.querySelector('[role=alert]').textContent = 'Hidden warning';
    document.querySelector('ul').insertAdjacentHTML('beforeend', '<li hidden>Second</li>');
  });
  await capture(1);
  await page.getByLabel('Token').fill('');
  await capture(2);
  const [first, second] = info.annotations.map(item => JSON.parse(item.description));
  expect(first.changes).toMatchObject([
    { kind: 'status', before: 'Waiting', after: '[REDACTED]' },
    { kind: 'field', name: 'Item', after: 'Pear' },
    { kind: 'field', name: 'Token', after: '[REDACTED]' },
  ]);
  expect(first.listCounts).toEqual([{ name: '', count: 1 }]);
  expect(second.changes).toMatchObject([{ kind: 'field', before: '[REDACTED]' }]);
  expect(JSON.stringify(info)).not.toMatch(/private-value|user@example|Hidden warning/);
});

test('healthy run offers multiple checks and adds only the selected one as a draft', async ({ page }) => {
  await page.goto('/');
  for (const step of [5, 3])
    await page.getByRole('button', { name: 'Delete step ' + step }).click();
  await page.locator('[data-edit="1"]').click();
  await page.locator('#action').selectOption('noRequest');
  await page.locator('#request-method').selectOption('POST');
  await page.locator('#request-path').fill('/demo');
  await page.locator('#submit').click();
  await approve(page);
  await page.locator('#good').click();
  await page.getByRole('button', { name: 'Review missing checks' }).click();
  await expect(page.locator('#content input:checked')).toHaveCount(0);
  await expect(page.getByLabel(/List item count/)).toBeVisible();
  await page.getByLabel(/After step 2 · Alert text equals/).check();
  await page.getByText('Add to draft', { exact: true }).click();
  await expect(page.locator('#steps li')).toHaveCount(4);
  await expect(page.locator('#steps li').nth(1)).toContainText('POST /demo · not sent');
  await expect(page.locator('#steps li').nth(2)).toContainText('Enter a license number');
  await expect(page.locator('#preview')).toContainText(/page.on\('request'.*?\.click\(\).*?page.off\('request'/s);
  await expect(page.locator('#preview')).toContainText('toHaveText');
  await expect(page.locator('#preview')).not.toContainText('toHaveCount');
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
});

test('ranking requires separate consent and leaves selection and approval to the reviewer', async ({ page }) => {
  await showRankingControls(page);
  let requests = 0;
  await page.route('**/api/rank', async route => {
    requests++;
    const { consent, suggestions } = route.request().postDataJSON();
    expect(consent).toBe(true);
    if (requests === 1) return route.fulfill({ status: 409, json: { error: 'Planner busy' } });
    await route.fulfill({ json: { ranked: true, suggestions: [suggestions[1]] } });
  });
  await page.goto('/');
  for (const step of [5, 3])
    await page.getByRole('button', { name: 'Delete step ' + step }).click();
  await approve(page);
  await page.locator('#good').click();
  await page.getByText('Rank checks with model').click();
  await expect(page.locator('#content')).toContainText('https://mock.example.test');
  await expect(page.locator('#content')).toContainText('Enter a license number');
  expect(requests).toBe(0);
  await page.getByText('Send and rank').click();
  await expect(page.locator('#error')).toHaveText('Planner busy');
  await page.getByText('Send and rank').click();
  await expect(page.locator('#content input')).toHaveCount(1);
  expect(requests).toBe(2);
  await expect(page.getByLabel(/List item count/)).not.toBeChecked();
  await expect(page.locator('#badge')).toHaveText('Approved');
  await page.getByLabel(/List item count/).check();
  await page.getByText('Add to draft', { exact: true }).click();
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
});

async function showRankingControls(page) {
  await page.route('**/api/info', async route => {
    const response = await route.fetch();
    const provider = { enabled: true, origin: 'https://mock.example.test', model: 'mock' };
    await route.fulfill({ json: { ...await response.json(), provider } });
  });
}

test('repeated healthy runs and a faulty run keep one usable ranking action', async ({ page }) => {
  // Advertise a model in the UI but use the real offline server for validation and fallback.
  await showRankingControls(page);
  await page.goto('/');
  for (const step of [5, 3])
    await page.getByRole('button', { name: 'Delete step ' + step }).click();
  await approve(page);
  const rank = page.getByRole('button', { name: 'Rank checks with model' });
  for (const id of ['good', 'good', 'bad']) {
    await page.locator('#' + id).click();
    await expect(page.locator('#good')).toBeEnabled({ timeout: 28000 });
    await expect(rank).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Review missing checks' })).toHaveCount(1);
  }
  await rank.click();
  await page.getByText('Send and rank').click();
  await expect(page.locator('#content')).toContainText('Ranking was unavailable');
  await expect(page.locator('#content input')).toHaveCount(2);
  await expect(page.locator('#content input:checked')).toHaveCount(0);
});

test('pick a locator without running steps or changing other steps', async ({ page }) => {
  await page.goto('/');
  await approve(page);
  const steps = page.locator('#steps li');
  const before = await steps.allTextContents();
  await page.locator('[data-edit]').nth(1).click();
  const open = async () => {
    await page.locator('#pick').click();
    await expect(page.locator('#picker-page')).toBeVisible({ timeout: 15000 });
  };
  await open();
  await checkDialogExit(page.locator('#element-picker'), '#picker-page', 'button');
  await expect(page.locator('#element-picker')).toHaveCount(0);
  await expect(page.locator('#role')).toHaveValue('alert');
  await open();
  await page.locator('#picker-page').click({ position: { x: 5, y: 5 } });
  await expect(page.locator('#error')).toContainText('No supported locator');
  await expect(page.locator('#role')).toHaveValue('alert');
  await expect(page.locator('#badge')).toHaveText('Approved');

  await open();
  // Locate targets in the same viewport used by the picker.
  const demo = await page.context().newPage();
  await demo.setViewportSize({ width: 960, height: 800 });
  await demo.goto('/demo');
  const build = await demo.locator('#build').boundingBox();
  const button = await demo.getByRole('button').boundingBox();
  await demo.close();
  const canvas = page.locator('#picker-page');
  const scale = (await canvas.boundingBox()).width / 960;
  await canvas.click({ position: { x: (build.x + 10) * scale, y: (build.y + 5) * scale } });
  await expect(page.locator('#by')).toHaveValue('text');
  await expect(page.locator('#loc')).toHaveValue('Healthy build');
  await open();
  await canvas.click({ position: { x: (button.x + 20) * scale, y: (button.y + 10) * scale } });
  await expect(page.locator('#loc')).toHaveValue('Add driver');
  await expect(page.locator('#role')).toHaveValue('button');
  await page.locator('#submit').click();
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#good')).toBeDisabled();
  // An edit clears the line labels until the new preview arrives.
  await expect(steps.last()).toContainText('Line 9 in spec');
  const after = await steps.allTextContents();
  expect(after[1]).toContain('Add driver');
  expect(after.filter((_, i) => i !== 1)).toEqual(before.filter((_, i) => i !== 1));
});

test('replay confirms the destination and preserves the approved plan on failure', async ({ page, baseURL }) => {
  await page.goto('/');
  await expect(page.locator('#replay')).toBeDisabled();
  await approve(page);
  const calls = [];
  await page.route('**/api/replay', route => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({ json: { passed: false, message: 'Step 2 failed.' } });
  });
  await openMoreRuns(page);
  await page.locator('#replay').click();
  await expect(page.locator('#destination')).toHaveText(baseURL + '/demo');
  await page.locator('#before').selectOption('3');
  await page.locator('#submit').click();
  expect(calls).toHaveLength(0);
  await page.getByRole('checkbox').check();
  await page.locator('#submit').click();
  await expect(page.locator('#error')).toHaveText('Step 2 failed.');
  expect(calls).toMatchObject([{ before: 3, destination: baseURL + '/demo', confirm: true }]);
  await expect(page.locator('#before')).toHaveValue('3');
  await expect(page.locator('#badge')).toHaveText('Approved');
  await expect(page.locator('#steps li')).toHaveCount(5);
});

test('replay inserts a complete recording in order and requires fresh approval', async ({ page }) => {
  const actions = [
    "await page.getByLabel('License number').fill('ABC');",
    "await page.getByRole('button', { name: 'Add driver' }).click();",
  ];
  let source;
  const replay = async (_, origin, signal) => {
    if (source === undefined) await once(signal, 'abort');
    return { passed: true, source };
  };
  const server = makeServer(':memory:', undefined, undefined, undefined, undefined, replay).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await page.goto('http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port);
    await page.locator('#name').fill('Unsaved title');
    await page.locator('#record').click();
    await page.locator('#submit').click();
    await expect(page.getByLabel('Discard my unsaved changes')).toBeVisible();
    await page.locator('#cancel').click();
    await approve(page);
    const rows = page.locator('#steps .desc');
    const original = await rows.allTextContents();
    async function start() {
      await openMoreRuns(page);
      await page.locator('#replay').click();
      await page.locator('#before').selectOption('3');
      await page.getByRole('checkbox').check();
      await page.locator('#submit').click();
    }
    await start();
    await page.getByRole('button', { name: 'Cancel recording' }).click();
    await expect(page.locator('#record-status')).toHaveText('Not recording');
    expect(await rows.allTextContents()).toEqual(original);

    source = [actions[0], 'await page.reload();', actions[1], "await expect(page).toMatchAriaSnapshot('private');"].join('\n');
    await start();
    await expect(page.locator('#error')).toContainText(/Line 2:.*Line 4:/s);
    await expect(page.locator('#error')).not.toContainText('private');
    expect(await rows.allTextContents()).toEqual(original);
    await expect(page.locator('#badge')).toHaveText('Approved');
    await page.locator('#cancel').click();

    source = actions.join('\n');
    await start();
    await expect(rows).toHaveCount(7);
    const updated = await rows.allTextContents();
    expect(updated.splice(2, 2)).toEqual([expect.stringContaining('ABC'), expect.stringContaining('Add driver')]);
    expect(updated).toEqual(original);
    await expect(page.locator('#name')).toHaveValue('Unsaved title');
    await expect(page.locator('#badge')).toHaveText('Draft');
    await expect(page.locator('#export')).toBeHidden();
    await expect(page.locator('#good')).toBeDisabled();
    await expect(page.locator('#replay')).toBeDisabled();
    await approve(page);
  } finally {
    server.close();
  }
});

test('editing negated checks previews .not and keeps the plan in draft', async ({ page }) => {
  await page.goto('/');
  for (const [action, role, value, code] of [
    ['notText', 'alert', 'Saved', '.not.toHaveText("Saved")'],
    ['notValue', 'textbox', '', '.not.toHaveValue("")'],
    ['notCount', 'listitem', '1', '.not.toHaveCount(1)'],
  ]) {
    await page.locator('#add').click();
    await page.locator('#action').selectOption(action);
    await page.locator('#role').selectOption(role);
    await page.locator('#value').fill(value);
    await page.locator('#submit').click();
    await expect(page.locator('#preview')).toContainText(code);
  }
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
});

test('page URL path edits remain drafts until approval', async ({ page }) => {
  await page.goto('/');
  await page.locator('[data-edit="4"]').click();
  await page.locator('#action').selectOption('url');
  await expect(page.locator('#by')).toBeHidden();
  await expect(page.locator('#request-method')).toBeHidden();
  await page.getByLabel('Expected page path').fill('/demo');
  await page.locator('#submit').click();
  await expect(page.locator('#preview')).toContainText('toHaveURL(url => url.pathname === "/demo")');
  await expect(page.locator('#good')).toBeDisabled();
  await expect(page.locator('#export')).toBeHidden();
  await approve(page);
  await page.locator('#good').click();
  await expect(page.locator('#report')).toContainText('Healthy · Passed', { timeout: 15000 });
});

test('edit and review a container before export', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#source').fill(`await page.goto('/demo');
    await expect(page.getByRole('listitem').filter({ hasText: 'Pear' }).getByTestId('edit')).toBeVisible();`);
  await page.locator('#submit').click();
  await page.locator('[data-edit="0"]').click();
  await expect(page.locator('#container-role')).toHaveValue('listitem');
  await expect(page.locator('#container-text')).toHaveValue('Pear');
  await page.locator('#container-role').selectOption('row');
  await page.locator('#container-text').fill('Apple');
  await page.locator('#submit').click();
  await expect(page.locator('#steps')).toContainText('inside row containing "Apple"');
  await expect(page.locator('#export')).toBeHidden();
  await page.locator('#name').fill('Scoped edit');
  await approve(page);
  expect(await download(page, 'Export test')).toContain('getByRole("row").filter({ hasText: "Apple" }).getByTestId("edit")');
});

for (const [engine, label] of /** @type {const} */ ([[firefox, 'Firefox'], [webkit, 'WebKit']])) {
  test('approved demo reports ' + label + ' or explains how to install it', async ({ page }) => {
    await page.goto('/');
    const choice = page.getByLabel('Run browser');
    await expect(choice).toHaveValue('chromium');
    await choice.selectOption(engine.name());
    await expect(page.locator('#good')).toBeDisabled();
    await approve(page);
    await page.locator('#good').click();
    const report = page.locator('#report');
    if (existsSync(engine.executablePath())) {
      await expect(report).toContainText(/Healthy · Passed/, { timeout: 28000 });
      await expect(report).toContainText(label);
    } else {
      await expect(report).toContainText(label + ' is not installed', { timeout: 28000 });
      await expect(report).toContainText('npx playwright install ' + engine.name());
    }
  });
}

test('parameter and data row edits retire approval and preserve named columns', async ({ page }) => {
  await page.goto('/');
  await approve(page);
  const mark = async name => {
    await page.locator('[data-edit="2"]').click();
    await page.getByLabel('Parameter name').fill(name);
    await page.locator('#submit').click();
    await expect(page.locator('#steps')).toContainText('Parameter · ' + name);
    await expect(page.locator('#badge')).toHaveText('Draft');
  };
  await mark('Message');
  await approve(page);
  await page.locator('#add-row').click();
  await page.getByLabel('Row name').fill('Missing license');
  await page.getByLabel('Message', { exact: true }).fill('person@example.org');
  await page.locator('#submit').click();
  await expect(page.locator('#error')).toContainText('sensitive');
  await page.locator('#cell-0').fill('Required');
  await page.locator('#submit').click();
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await approve(page);
  const spec = await download(page, 'Export test');
  expect(spec).toContain('test("Missing license",');
  expect(spec).toContain('toHaveText("Required")');
  await mark('Alert');
  await page.locator('#undo').click();
  await expect(page.locator('#data-rows')).toContainText('Message = “Required”');
  await page.locator('#redo').click();
  await expect(page.locator('#data-rows')).toContainText('Alert = “Required”');
  await approve(page);
  await page.locator('[data-row="0"]').click();
  await page.locator('#cell-0').fill('Missing');
  await page.locator('#submit').click();
  await expect(page.locator('#data-rows')).toContainText('Alert = “Missing”');
  await expect(page.locator('#badge')).toHaveText('Draft');
  await approve(page);
  await page.getByRole('button', { name: 'Delete row Missing license' }).click();
  await expect(page.locator('#data-rows')).toBeEmpty();
  await expect(page.locator('#badge')).toHaveText('Draft');
});

test('composing saved workflows explains when original values replace data rows', async ({ page }) => {
  await page.goto('/');
  for (const title of ['Parcel pickup', 'Parcel delivery']) {
    await page.locator('#name').fill(title);
    await page.locator('[data-edit="2"]').click();
    await page.getByLabel('Parameter name').fill('Message');
    await page.locator('#submit').click();
    await page.locator('#add-row').click();
    await page.getByLabel('Row name').fill('Example');
    await page.locator('#submit').click();
    await approve(page);
    await page.locator('#save-knowledge').click();
    await page.getByRole('button', { name: 'Save workflow' }).click();
    await expect(page.locator('#save-knowledge')).toBeHidden();
    await page.reload();
  }
  const request = page.getByLabel('Test request');
  const results = page.locator('#request-matches');
  for (const count of [1, 2]) {
    await request.fill('Parcel');
    await request.press('Enter');
    for (let i = 0; i < count; i++) await results.getByRole('checkbox').nth(i).check();
    await results.getByRole('button', { name: 'Compose draft' }).click();
    await expect(page.locator('#steps li')).toHaveCount(5 * count);
    if (count === 1) await expect(page.locator('#data-rows')).toContainText('Example');
    else {
      await expect(page.locator('#data')).toBeHidden();
      await expect(page.locator('#notes')).toContainText('Parameters and data rows remain in the source workflows.');
    }
    await expect(page.locator('#badge')).toHaveText('Draft');
  }
});

test('a login state path survives plan download and resets approval on edit', async ({ page }) => {
  await page.goto('/');
  await approve(page);
  await openScenario(page);
  const field = page.getByLabel('Login state path');
  await field.fill('playwright/.auth/../user.json');
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#validation')).toContainText('Use a filename');
  await expect(page.locator('#save')).toBeDisabled();
  const path = 'playwright/.auth/reviewer.json';
  await field.fill(path);
  await approve(page);
  expect(await download(page, 'Export test')).toContain(`test.use({ storageState: "${path}" });`);
  await page.locator('#good').click();
  await expect(page.locator('#report')).toContainText('Healthy · Passed', { timeout: 28000 });
  const json = await download(page, 'Save plan');
  expect(JSON.parse(json).plan.loginStatePath).toBe(path);
  await field.clear();
  await expect(page.locator('#export')).toBeHidden();
  expect(JSON.parse(await download(page, 'Save plan')).plan).not.toHaveProperty('loginStatePath');
  await page.locator('#open').click();
  await page.locator('#source').fill(json);
  await page.locator('#submit').click();
  await expect(field).toHaveValue(path);
  await expect(page.locator('#badge')).toHaveText('Draft');
});

test('project creation requires review of an existing .gitignore edit', async ({ page }) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'studio-ignore-')));
  const path = join(folder, '.gitignore');
  try {
    await writeFile(path, 'dist/\n');
    await page.goto('/');
    await openScenario(page);
    await page.getByLabel('Login state path').fill('playwright/.auth/reviewer.json');
    await approve(page);
    await page.getByRole('button', { name: 'Save to folder' }).click();
    await page.getByLabel('Destination folder').fill(folder);
    await page.getByRole('button', { name: 'Review path' }).click();
    await expect(page.locator('#ignore-diff')).toContainText('+playwright/.auth/');
    const save = page.getByRole('button', { name: 'Create project and save', exact: true });
    await save.click();
    expect(await readFile(path, 'utf8')).toBe('dist/\n');
    await page.getByLabel('Apply these changes to .gitignore').check();
    await page.getByLabel('Initialize a Git repository in this folder').check();
    await save.click();
    await expect(page.locator('#content')).toContainText('commit its changes separately');
    await expect(page.locator('#content code')).not.toContainText(['.gitignore']);
    await page.locator('#cancel').click();
    await expect(page.locator('#dialog')).toBeHidden();
    expect(await readFile(path, 'utf8')).toBe('dist/\nplaywright/.auth/\n');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('duplicating a recorded step preserves its source and requires fresh approval', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  await page.locator('#file').setInputFiles('examples/recording.txt');
  await page.locator('#submit').click();
  const steps = page.locator('#steps .desc');
  await expect(steps).toHaveCount(2);
  const [first, last] = await steps.allTextContents();
  await approve(page);
  await page.getByRole('button', { name: 'Duplicate step 1' }).click();
  await expect(steps).toHaveText([first, first, last]);
  await expect(page.locator('#badge')).toHaveText('Draft');
  await expect(page.locator('#export')).toBeHidden();
  await expect(page.locator('#good')).toBeDisabled();
  await page.locator('#undo').click();
  await expect(steps).toHaveText([first, last]);
  await page.locator('#redo').click();
  await approve(page);
});

test('duplicate keeps distinct column and snapshot names and stops at 80 steps', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open').click();
  const city = { action: 'text', locator: { by: 'testId', name: 'city' }, value: 'Paris', parameter: 'City' };
  const plan = {
    title: 'Cities', url: '/demo',
    steps: [city, ...Array(76).fill({ action: 'url', path: '/demo' }), { action: 'screenshot', value: 'city.png' }],
    rows: [{ name: 'Example', values: { City: 'Rome' } }],
  };
  await page.locator('#source').fill(JSON.stringify(plan));
  await page.locator('#submit').click();
  const duplicate = page.getByRole('button', { name: /^Duplicate step / });
  await duplicate.first().click();
  await page.locator('#undo').click();
  await expect(page.locator('#steps li')).toHaveCount(78);
  await duplicate.first().click();
  await duplicate.last().click();
  await expect(duplicate).toHaveCount(80);
  await expect(page.locator('#steps [data-copy]:enabled')).toHaveCount(0);
  await expect(page.locator('#add')).toBeDisabled();
  const saved = JSON.parse(await download(page, 'Save plan')).plan;
  expect(saved.steps[1]).toEqual({ ...city, parameter: 'City-2' });
  expect(saved.rows[0].values).toEqual({ City: 'Rome', 'City-2': 'Rome' });
  expect(saved.steps.at(-1)).toEqual({ action: 'screenshot', value: 'city-2.png' });
});

async function checkDialogExit(dialog, bodySelector, cancelSelector) {
  // Hold the actual transition halfway through, independent of CI frame timing.
  const preserved = await dialog.evaluate(async (panel, { bodySelector, cancelSelector }) => {
    await Promise.all(panel.getAnimations().map(animation => animation.finished));
    const height = panel.offsetHeight;
    const body = panel.querySelector(bodySelector);
    const closed = new Promise(resolve => panel.addEventListener('close', resolve, { once: true }));
    panel.querySelector(cancelSelector).click();
    const fade = panel.getAnimations().find(animation => animation.transitionProperty === 'opacity');
    fade.pause();
    fade.currentTime = fade.effect.getTiming().duration / 2;
    await closed;
    const intact = panel.offsetHeight === height && body.isConnected;
    fade.play();
    return intact;
  }, { bodySelector, cancelSelector });
  expect(preserved).toBe(true);
}

test('closing the step editor preserves its contents and height through the fade', async ({ page }) => {
  await page.goto('/');
  await page.locator('#add').click();
  await checkDialogExit(page.locator('#dialog'), '#action', '#cancel');
  await expect(page.locator('#content')).toBeEmpty();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#add').click();
  await page.locator('#cancel').click();
  await expect(page.locator('#content')).toBeEmpty();
});
