import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { approve } from './helpers.js';
import example from '../examples/blueprint.json' with { type: 'json' };
import plan from '../examples/sample.json' with { type: 'json' };

test.use({ contextOptions: { reducedMotion: 'reduce' }, viewport: { width: 1440, height: 900 } });

let violations, offOrigin;

test.beforeEach(async ({ page, baseURL }) => {
  violations = [];
  offOrigin = [];
  await page.exposeFunction('reportViolation', violation => violations.push(violation));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', event =>
    window['reportViolation'](event.violatedDirective + ' ' + event.blockedURI)));
  page.on('request', request => {
    const url = new URL(request.url());
    if (!['data:', 'blob:'].includes(url.protocol) && url.origin !== new URL(baseURL).origin) offOrigin.push(url.href);
  });
  await page.goto('/');
  await expect(page.locator('#preview')).toContainText('toHaveCount');
});

test.afterEach(() => {
  expect(violations).toEqual([]);
  expect(offOrigin).toEqual([]);
});

const view = page => page.locator('#blueprint-view');
const badge = page => page.locator('#blueprint-badge');
const button = (page, name) => page.getByRole('button', { name, exact: true });

async function openView(page) {
  await button(page, 'Blueprint').click();
  await expect(view(page)).toBeVisible();
}

async function loadExample(page) {
  await openView(page);
  await button(page, 'Load example').click();
  await expect(button(page, 'Approve blueprint')).toBeEnabled();
}

async function importBlueprint(page, blueprint) {
  await button(page, 'Import blueprint').click();
  await page.locator('#blueprint-source').fill(JSON.stringify(blueprint));
  await page.locator('#submit').click();
}

async function approveBlueprint(page) {
  await button(page, 'Approve blueprint').click();
  await page.locator('#blueprint-reviewed').check();
  await page.locator('#submit').click();
  await expect(badge(page)).toHaveText('Approved');
}

/** Types into a labelled dialog field. */
const field = (page, name) => page.locator('#dialog').getByRole('textbox', { name, exact: true })
  .or(page.locator('#dialog').getByRole('combobox', { name, exact: true }));

async function readDownload(page, trigger) {
  const [download] = await Promise.all([page.waitForEvent('download'), trigger()]);
  return { name: download.suggestedFilename(), data: JSON.parse(await readFile(await download.path(), 'utf8')) };
}

/** Saves an approved test through the local API, as Save revision does. */
async function saveWorkflow(page, title) {
  const post = async (path, data) => {
    const response = await page.request.post(path, {
      headers: { Origin: new URL(page.url()).origin, 'X-Casewright': 'studio' }, data,
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const saved = { ...plan, title };
  const { token } = await post('/api/approve', { plan: saved, reviewed: true });
  return post('/api/projects/save', { plan: saved, notes: '', requirement: '', token });
}

async function connectModel(page) {
  await page.route('**/api/info', async route => {
    const info = await (await route.fetch()).json();
    await route.fulfill({ json: { ...info, provider: { enabled: true, model: 'mock-model', origin: 'http://localhost:11434' } } });
  });
}

const drafted = { ...example, title: 'Drafted assistant' };

/** Answers draft requests and records what each one sent. */
async function mockDraft(page, reply = {}) {
  const sent = [];
  await page.route('**/api/blueprint/draft', route => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: {
      blueprint: drafted, findings: [], digest: 'a'.repeat(64), markdown: '',
      questions: ['Who approves a new driver?'], warnings: ['The roster tool is assumed.'], ...reply,
    } });
  });
  return sent;
}

test('imports, edits, resolves, approves and exports with only the keyboard', async ({ page }) => {
  const press = async (locator, key = 'Enter') => {
    await locator.focus();
    await page.keyboard.press(key);
  };
  await press(button(page, 'Blueprint'));
  await expect(page.getByRole('heading', { name: 'Blueprint', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(page, 'Load example')).toBeFocused();

  await press(button(page, 'Import blueprint'));
  await page.locator('#blueprint-source').focus();
  await page.keyboard.insertText(JSON.stringify({ ...example, seams: example.seams.slice(1) }));
  await press(page.locator('#submit'));
  await expect(button(page, 'Import blueprint')).toBeFocused();
  await expect(page.locator('#blueprint-findings')).toContainText('agent/no-seam');
  await expect(page.locator('#blueprint-findings')).toContainText('intake-agent');
  await expect(button(page, 'Approve blueprint')).toBeDisabled();

  await press(button(page, 'Add seam'));
  for (const [label, value] of [['ID', 'intake-waits'], ['Given', 'No approval.'], ['When', 'Review ends.'], ['Then', 'Nothing changes.']]) {
    await field(page, label).focus();
    await page.keyboard.insertText(value);
  }
  await field(page, 'Covers').focus();
  await page.keyboard.type('intake-agent');
  await press(page.locator('#submit'));
  await expect(button(page, 'Add seam')).toBeFocused();
  await expect(page.locator('#blueprint-findings')).toContainText('No findings');

  await press(button(page, 'Approve blueprint'));
  await press(page.locator('#blueprint-reviewed'), 'Space');
  await press(page.locator('#submit'));
  await expect(badge(page)).toHaveText('Approved');
  await expect(button(page, 'Export blueprint')).toBeFocused();
  await expect(button(page, 'Approve blueprint')).toBeHidden();
  const { name, data } = await readDownload(page, () => page.keyboard.press('Enter'));
  expect(name).toBe('driver-entry-assistant.blueprint.json');
  expect(data.seams.at(-1)).toEqual({
    id: 'intake-waits', covers: 'intake-agent', kind: 'contract',
    given: 'No approval.', when: 'Review ends.', then: 'Nothing changes.',
  });
});

test('builds a blueprint from nothing and edits every section', async ({ page }) => {
  await openView(page);
  await expect(button(page, 'Save draft')).toBeDisabled();
  await button(page, 'New blueprint').click();
  await field(page, 'Title').fill('Refund assistant');
  await field(page, 'Target').fill('A synthetic\nrefund form.');
  await page.locator('#submit').click();
  await expect(page.locator('#blueprint-preview')).toHaveText('components must not be empty.');

  const add = async (noun, values, checks = []) => {
    await button(page, 'Add ' + noun).click();
    for (const [label, value] of Object.entries(values)) {
      const control = field(page, label);
      if (await control.evaluate(element => element.matches('select'))) await control.selectOption(value);
      else await control.fill(value);
    }
    for (const id of checks) await page.locator('#dialog').getByRole('checkbox', { name: id }).check();
    await page.locator('#submit').click();
    await expect(page.locator('#dialog')).toBeHidden();
  };
  await add('component', { ID: 'refund-form', Name: 'Refund form', Kind: 'interface', Summary: 'Takes a request.' });
  await add('server', { ID: 'refunds', Kind: 'scaffold' });
  await button(page, 'Add tool to refunds').click();
  await field(page, 'ID').fill('pay-refund');
  await field(page, 'Summary').fill('Pays one refund.');
  await field(page, 'Effect').selectOption('write');
  await field(page, 'Inputs').fill('amount: money');
  await page.locator('#submit').click();
  await expect(page.locator('#error')).toContainText('amount: money');
  await field(page, 'Inputs').fill('amount: number\nurgent: boolean');
  await page.locator('#submit').click();
  await add('skill', { ID: 'refund-review', Description: 'Reviews refunds.', Instructions: '1. Read.\n2. Ask.' });
  await add('guardrail', { ID: 'approve-refund', Kind: 'human-approval', Rule: 'A person approves.' });
  await add('agent', { ID: 'refund-agent', Role: 'Proposes refunds.' }, ['refund-form', 'pay-refund', 'refund-review', 'approve-refund']);
  await add('seam', { ID: 'agent-seam', Covers: 'refund-agent', Kind: 'behavior', Given: 'a', When: 'b', Then: 'c' });
  await add('seam', { ID: 'tool-seam', Covers: 'pay-refund', Kind: 'contract', Given: 'a', When: 'b', Then: 'c' });
  await expect(page.locator('#blueprint-findings')).toContainText('No findings');

  // Renaming follows every reference.
  await button(page, 'Edit tool: pay-refund write · Pays one refund.').click();
  await expect(field(page, 'Inputs')).toHaveValue('amount: number\nurgent: boolean');
  await field(page, 'ID').fill('refund-agent');
  await page.locator('#submit').click();
  await expect(page.locator('#error')).toContainText('already uses this ID');
  await field(page, 'ID').fill('send-refund');
  await page.locator('#submit').click();
  await expect(page.locator('[data-edit="send-refund"]')).toBeFocused();
  await expect(page.locator('#blueprint-findings')).toContainText('No findings');
  await expect(page.locator('#blueprint-mapping')).toContainText('send-refund');
  await expect(page.locator('#blueprint-mapping')).not.toContainText('pay-refund');

  await button(page, 'Edit title and target').click();
  await field(page, 'Title').fill('Refund desk');
  await page.locator('#submit').click();
  await expect(button(page, 'Save draft')).toBeEnabled();
  const { name, data } = await readDownload(page, () => button(page, 'Save draft').click());
  expect(name).toBe('refund-desk.draft.json');
  expect(data).toMatchObject({
    format: 'casewright-blueprint/v1', title: 'Refund desk', target: 'A synthetic refund form.',
    agents: [{ id: 'refund-agent', components: ['refund-form'], tools: ['send-refund'], skills: ['refund-review'], guardrails: ['approve-refund'] }],
    servers: [{ id: 'refunds', kind: 'scaffold', tools: [{
      id: 'send-refund', effect: 'write', inputs: [{ id: 'amount', type: 'number' }, { id: 'urgent', type: 'boolean' }],
    }] }],
    skills: [{ instructions: '1. Read.\n2. Ask.' }],
  });
});

test('shows the mapping from component to agent to its parts', async ({ page }) => {
  await loadExample(page);
  const form = page.locator('#blueprint-mapping > ul > li').first();
  await expect(form).toContainText('Driver form');
  await expect(form).toContainText('intake-agent');
  for (const [term, value] of [['Tools', 'check-license, add-driver'], ['Skills', 'license-review'],
    ['Guardrails', 'approve-new-driver, require-license'],
    ['Seams', 'intake-waits-for-approval, blank-license-fails-check, blank-license-adds-nothing']])
    await expect(form.locator('dt', { hasText: term }).locator('+ dd')).toHaveText(value);
});

test('deleting an item removes its references and moves focus to the nearest item', async ({ page }) => {
  await loadExample(page);
  await approveBlueprint(page);
  await button(page, 'Delete server driver-tools').click();
  await expect(page.locator('#dialog')).toContainText('2 tools');
  await expect(page.locator('#dialog')).toContainText('2 seams');
  await page.locator('#submit').click();
  await expect(page.locator('[data-edit="roster"]')).toBeFocused();
  await expect(badge(page)).toHaveText('Draft');
  await expect(page.locator('#blueprint-mapping')).not.toContainText('add-driver');
  await expect(page.locator('#blueprint-findings')).toContainText('No findings');
  await button(page, 'Delete skill license-review').click();
  await page.locator('#submit').click();
  await expect(button(page, 'Add skill')).toBeFocused();
});

test('an edit withdraws approval and export before the server responds', async ({ page }) => {
  await loadExample(page);
  await approveBlueprint(page);
  const { promise: held, resolve: release } = Promise.withResolvers();
  await page.route('**/api/blueprint/review', async route => {
    await held;
    await route.continue();
  });
  await button(page, 'Edit title and target').click();
  await field(page, 'Title').fill('Changed');
  await page.locator('#submit').click();
  await expect(badge(page)).toHaveText('Draft');
  await expect(button(page, 'Export blueprint')).toBeHidden();
  await expect(button(page, 'Approve blueprint')).toBeDisabled();
  await expect(page.locator('#blueprint-status')).toContainText('Changed · Unsaved changes');
  release(undefined);
  await expect(button(page, 'Approve blueprint')).toBeEnabled();
  await expect(badge(page)).toHaveText('Draft');
});

test('importing clears approval, and a rejected file changes nothing', async ({ page }) => {
  await loadExample(page);
  await approveBlueprint(page);
  await importBlueprint(page, { ...example, approved: true });
  await expect(page.locator('#error')).toContainText('has an unknown field');
  await expect(badge(page)).toHaveText('Approved');
  await page.locator('#blueprint-source').fill('{');
  await page.locator('#submit').click();
  await expect(page.locator('#error')).toHaveText('Could not read blueprint JSON.');
  const { data } = await readDownload(page, async () => {
    await page.locator('#cancel').click();
    await button(page, 'Export blueprint').click();
  });
  expect(data).toEqual(example);
  await button(page, 'Import blueprint').click();
  await page.locator('#blueprint-file').setInputFiles({
    name: 'saved.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)),
  });
  await page.locator('#submit').click();
  await expect(badge(page)).toHaveText('Draft');
  await expect(button(page, 'Export blueprint')).toBeHidden();
});

const status = page => page.getByRole('status', { name: 'Contract check results' });
const outcomes = (page, name) => page.getByRole('list', { name, exact: true }).getByRole('listitem');

async function previewScaffold(page) {
  await loadExample(page);
  await approveBlueprint(page);
  await button(page, 'Preview scaffold').click();
  await expect(page.getByRole('heading', { name: 'Scaffold preview' })).toBeFocused();
}

test('previews every generated file and runs its contract checks with only the keyboard', async ({ page }) => {
  const press = async (locator, key = 'Enter') => {
    await locator.focus();
    await page.keyboard.press(key);
  };
  const started = [];
  page.on('request', request => {
    if (request.url().includes('/api/blueprint/check')) started.push([new URL(request.url()).pathname, request.postDataJSON()]);
  });
  await loadExample(page);
  await expect(button(page, 'Preview scaffold')).toBeHidden();
  await approveBlueprint(page);
  await expect(page.locator('#blueprint-scaffold')).toBeHidden();
  const [response] = await Promise.all([
    page.waitForResponse('**/api/blueprint/scaffold'), press(button(page, 'Preview scaffold')),
  ]);
  const { files, digest } = await response.json();
  await expect(page.getByRole('heading', { name: 'Scaffold preview' })).toBeFocused();

  const list = page.getByRole('list', { name: 'Scaffold files' }).getByRole('button');
  await expect(list).toHaveText(files.map(({ path }) => path));
  await expect(list.first()).toHaveAttribute('aria-current', 'true');
  for (const { path, content } of files) {
    await press(button(page, path));
    await expect(button(page, path)).toBeFocused();
    await expect(page.locator('#scaffold-files [aria-current]')).toHaveText(path);
    expect(await page.getByRole('region', { name: path, exact: true }).textContent()).toBe(content);
  }
  await expect(outcomes(page, 'Contract checks')).toHaveText([/Not run$/, /Not run$/]);

  await press(button(page, 'Run contract checks'));
  await expect(page.locator('#dialog')).toContainText(files.length + ' previewed files');
  await expect(page.locator('#dialog')).toContainText(digest.slice(0, 12));
  await press(page.locator('#submit'));
  await expect(page.locator('#dialog')).toBeVisible();
  expect(started).toEqual([]);
  await press(page.getByRole('checkbox', { name: 'I reviewed these files and authorize this run.' }), 'Space');
  await press(page.locator('#submit'));

  await expect(status(page)).toHaveText('2 contract checks passed. 1 protocol check not run. 5 behavior tests to implement.');
  await expect(outcomes(page, 'Contract checks')).toHaveText([/^driver-tools.*Passed$/, /^driver-tools.*Passed$/]);
  await expect(outcomes(page, 'Protocol checks')).toHaveText([/^driver-tools.*Not run$/]);
  await expect(outcomes(page, 'Behavior tests')).toHaveText(example.seams.map(({ id }) => new RegExp('^' + id + '.*To implement$')));
  await expect(button(page, 'Run contract checks')).toBeFocused();
  expect(started.map(([path]) => path)).toEqual(['/api/blueprint/check-confirm', '/api/blueprint/check']);
  // The browser names a version and never sends a file, a path or a command.
  expect(Object.keys(started[0][1])).toEqual(['blueprint', 'token', 'manifest']);
  expect(Object.keys(started[1][1])).toEqual(['blueprint', 'token', 'confirmation', 'confirm']);
});

/** Holds a check until the page cancels it, then answers both requests as the server does. */
async function holdCheck(page) {
  const { promise: held, resolve: release } = Promise.withResolvers();
  const cancelled = [];
  await page.route('**/api/blueprint/check', async route => {
    await held;
    await route.fulfill({ status: 400, json: { error: 'Contract checks cancelled.' } });
  });
  await page.route('**/api/cancel', async route => {
    cancelled.push(route.request().postDataJSON());
    await route.fulfill({ json: { cancelled: true } });
    release(undefined);
  });
  return cancelled;
}

async function startChecks(page) {
  await button(page, 'Run contract checks').click();
  await page.locator('#dialog').getByRole('checkbox').check();
  const [request] = await Promise.all([page.waitForRequest('**/api/blueprint/check'), page.locator('#submit').click()]);
  return request.postDataJSON().token;
}

/** Creates an empty parent folder and removes everything in it after the test. */
async function saveFolder(run) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'casewright-e2e-'));
  try {
    await mkdir(join(root, 'My projects'));
    await run(root, join(root, 'My projects'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('an imported blueprint is edited, approved, checked and saved to a reviewed new folder', async ({ page }) => {
  await saveFolder(async (root, folder) => {
    const requests = [];
    page.on('request', request => {
      if (/\/api\/(blueprint\/(folders|save)|folders)/.test(request.url()))
        requests.push([new URL(request.url()).pathname, request.postDataJSON()]);
    });
    const save = button(page, 'Save scaffold');
    const dialog = page.locator('#dialog');
    await openView(page);
    await importBlueprint(page, example);
    await button(page, 'Edit title and target').click();
    await field(page, 'Title').fill('Fleet <b>helper</b>');
    await page.locator('#submit').click();
    await approveBlueprint(page);
    const [response] = await Promise.all([
      page.waitForResponse('**/api/blueprint/scaffold'), button(page, 'Preview scaffold').click(),
    ]);
    const { files, digest } = await response.json();
    await expect(save).toBeDisabled();
    await startChecks(page);
    await expect(status(page)).toContainText('2 contract checks passed.');
    await expect(save).toBeEnabled();

    const review = async () => {
      await save.click();
      await field(page, 'Parent folder').fill(root);
      await button(page, 'Browse folders').click();
      await button(page, 'My projects').click();
      await button(page, 'Use this folder').click();
      await expect(field(page, 'Parent folder')).toHaveValue(folder);
      await expect(page.locator('#destination')).toHaveCount(0);
      await button(page, 'Review destination').click();
    };
    const path = join(folder, 'fleet-b-helper-b');
    await review();
    await expect(page.locator('#destination')).toHaveText(path);
    await expect(dialog.getByRole('region', { name: 'Files to save' })).toHaveText(files.map(file => file.path).join('\n'));
    await expect(dialog).toContainText(digest.slice(0, 12));
    // The save waits for the review box, and Cancel writes nothing.
    await page.locator('#submit').click();
    await expect(page.locator('#destination')).toBeVisible();
    await page.locator('#cancel').click();
    await expect(save).toBeFocused();
    expect(await readdir(folder)).toEqual([]);

    await review();
    await dialog.getByRole('checkbox', { name: 'I reviewed the destination and every file.' }).check();
    await page.locator('#submit').click();
    await expect(page.locator('#dialog-title')).toHaveText('Scaffold saved');
    await expect(dialog).toContainText(path);
    await expect(page.locator('#save-commands')).toHaveText('npm install\nnpm test');
    await page.locator('#submit').click();
    await expect(save).toBeFocused();
    expect(await readdir(folder)).toEqual(['fleet-b-helper-b']);
    for (const file of files) expect(await readFile(join(path, file.path), 'utf8')).toBe(file.content);
    expect((await readdir(path, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())).toHaveLength(files.length);

    // The browser names a folder and a version, never a file to write.
    const sent = Object.fromEntries(requests.map(([route, data]) => [route, Object.keys(data)]));
    expect(sent).toEqual({
      '/api/blueprint/folders': ['blueprint', 'token', 'folder'],
      '/api/blueprint/save-path': ['blueprint', 'token', 'manifest', 'folder'],
      '/api/blueprint/save': ['blueprint', 'token', 'confirmation', 'confirm'],
    });

    await review();
    await expect(page.locator('#error')).toHaveText('This folder already exists. Nothing was overwritten.');
    await expect(field(page, 'Parent folder')).toHaveValue(folder);
  });
});

test('a refused save returns to the folder step and writes nothing', async ({ page }) => {
  await saveFolder(async (root, folder) => {
    await previewScaffold(page);
    await startChecks(page);
    await button(page, 'Save scaffold').click();
    await field(page, 'Parent folder').fill(folder);
    await button(page, 'Review destination').click();
    const path = await page.locator('#destination').textContent();
    await mkdir(path);
    await page.locator('#dialog').getByRole('checkbox').check();
    await page.locator('#submit').click();
    await expect(page.locator('#error')).toHaveText('This folder already exists. Nothing was overwritten.');
    await expect(field(page, 'Parent folder')).toHaveValue(folder);
    await expect(button(page, 'Review destination')).toBeEnabled();
    expect(await readdir(path)).toEqual([]);

    // The browse button works again after the step is redrawn.
    await field(page, 'Parent folder').fill(root);
    await button(page, 'Browse folders').click();
    await expect(button(page, 'My projects')).toBeVisible();
    await page.locator('#cancel').click();

    // An edit withdraws the approval and the save.
    await button(page, 'Edit title and target').click();
    await field(page, 'Title').fill('Edited');
    await page.locator('#submit').click();
    await expect(button(page, 'Save scaffold')).toBeHidden();
  });
});

test('failed and cancelled checks keep the save unavailable', async ({ page }) => {
  await previewScaffold(page);
  await startChecks(page);
  await expect(button(page, 'Save scaffold')).toBeEnabled();
  await holdCheck(page);
  await startChecks(page);
  await expect(button(page, 'Save scaffold')).toBeDisabled();
  await button(page, 'Cancel checks').click();
  await expect(status(page)).toHaveText('Contract checks cancelled.');
  await expect(button(page, 'Save scaffold')).toBeDisabled();
});

test('a running check can be cancelled and leaves no result', async ({ page }) => {
  await previewScaffold(page);
  const cancelled = await holdCheck(page);
  const token = await startChecks(page);
  await expect(status(page)).toHaveText('Running contract checks…');
  await expect(button(page, 'Cancel checks')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(status(page)).toHaveText('Contract checks cancelled.');
  await expect(status(page)).not.toHaveClass(/ok|fail/);
  await expect(button(page, 'Run contract checks')).toBeFocused();
  await expect(outcomes(page, 'Contract checks')).toHaveText([/Not run$/, /Not run$/]);
  expect(cancelled).toEqual([{ token }]);
});

test('an edit closes the scaffold preview and cancels its running check', async ({ page }) => {
  await previewScaffold(page);
  const cancelled = await holdCheck(page);
  const token = await startChecks(page);
  await button(page, 'Edit title and target').click();
  await field(page, 'Title').fill('Changed');
  await page.locator('#submit').click();
  await expect(page.locator('#blueprint-scaffold')).toBeHidden();
  await expect(button(page, 'Preview scaffold')).toBeHidden();
  await expect.poll(() => cancelled).toEqual([{ token }]);

  await approveBlueprint(page);
  await button(page, 'Preview scaffold').click();
  await expect(button(page, 'Run contract checks')).toBeEnabled();
  await expect(status(page)).toHaveText('');
});

test('failed checks and a run without a result are never shown as passed', async ({ page }) => {
  await previewScaffold(page);
  let reply;
  await page.route('**/api/blueprint/check', route => route.fulfill(reply));
  reply = { json: {
    passed: false,
    contract: [{ id: 'driver-tools/matches-blueprint', outcome: 'failed' }, { id: 'driver-tools/rejects-invalid-calls', outcome: 'passed' }],
    protocol: [{ id: 'driver-tools/protocol', outcome: 'not-run' }],
    behavior: example.seams.map(({ id }) => ({ id, outcome: 'todo' })),
  } };
  await startChecks(page);
  await expect(status(page)).toHaveText('1 of 2 contract checks failed. 1 protocol check not run. 5 behavior tests to implement.');
  await expect(outcomes(page, 'Contract checks')).toHaveText([/Failed$/, /Passed$/]);

  reply = { status: 400, json: { error: 'The contract checks timed out.' } };
  await startChecks(page);
  await expect(status(page)).toHaveText('The contract checks timed out.');
  await expect(page.locator('#blueprint-scaffold')).not.toContainText('Passed');
});

test('a blueprint without generated servers is never shown as passing contract checks', async ({ page }) => {
  await openView(page);
  await importBlueprint(page, { ...example, servers: example.servers.map(server => ({ ...server, kind: 'existing' })) });
  await approveBlueprint(page);
  await button(page, 'Preview scaffold').click();
  await startChecks(page);
  await expect(status(page)).toHaveText('No contract checks to run. 5 behavior tests to implement.');
  await expect(status(page)).not.toHaveClass(/ok|fail/);
  await expect(page.locator('#blueprint-scaffold')).not.toContainText('Passed');
});

test('a scaffold preview with an unknown token returns the blueprint to Draft', async ({ page }) => {
  await loadExample(page);
  await approveBlueprint(page);
  await page.route('**/api/blueprint/scaffold', route =>
    route.fulfill({ status: 403, json: { error: 'Review and approve this version first.' } }));
  await button(page, 'Preview scaffold').click();
  await expect(page.locator('#toast')).toContainText('approve this version first');
  await expect(badge(page)).toHaveText('Draft');
  await expect(button(page, 'Approve blueprint')).toBeFocused();
});

test('a token the server no longer knows returns the blueprint to Draft', async ({ page }) => {
  await loadExample(page);
  await approveBlueprint(page);
  await page.route('**/api/blueprint/export', route =>
    route.fulfill({ status: 403, json: { error: 'Review and approve this version first.' } }));
  await button(page, 'Export blueprint').click();
  await expect(page.locator('#toast')).toContainText('approve this version first');
  await expect(badge(page)).toHaveText('Draft');
  await expect(button(page, 'Approve blueprint')).toBeFocused();
});

test('a saved workflow opens as the same draft each time and clears an earlier approval', async ({ page }) => {
  await saveWorkflow(page, 'Blank license workflow');
  await loadExample(page);
  const versions = [];
  for (let i = 0; i < 2; i++) {
    await importBlueprint(page, example);
    await approveBlueprint(page);
    await button(page, 'From saved workflow').click();
    const workflows = page.locator('#dialog').getByRole('combobox', { name: 'Approved workflow' });
    const option = await workflows.locator('option', { hasText: 'Blank license workflow · Project v1' }).first().getAttribute('value');
    await workflows.selectOption(option);
    await page.locator('#submit').click();
    await expect(page.locator('#blueprint-status')).toHaveText('Blank license workflow');
    await expect(button(page, 'From saved workflow')).toBeFocused();
    await expect(badge(page)).toHaveText('Draft');
    await expect(button(page, 'Export blueprint')).toBeHidden();
    await expect(button(page, 'Approve blueprint')).toBeDisabled();
    await expect(page.locator('#blueprint-findings')).toContainText('component/no-agent');
    await expect(page.locator('[data-edit^="check-"]')).toHaveCount(4);
    versions.push(await page.locator('#blueprint-version').textContent());
  }
  expect(versions[0]).toMatch(/^Version [a-f0-9]{12}$/);
  expect(versions[1]).toBe(versions[0]);
});

test('a workflow that changed after it was listed is rejected and keeps the open blueprint', async ({ page }) => {
  const { id } = await saveWorkflow(page, 'Stale workflow');
  await loadExample(page);
  await approveBlueprint(page);
  await button(page, 'From saved workflow').click();
  const workflows = page.locator('#dialog').getByRole('combobox', { name: 'Approved workflow' });
  await workflows.selectOption(await workflows.locator('option', { hasText: 'Stale workflow' }).first().getAttribute('value'));
  const response = await page.request.post('/api/projects/save', {
    headers: { Origin: new URL(page.url()).origin, 'X-Casewright': 'studio' },
    data: { id, base: 1, plan: { ...plan, title: 'Stale workflow' }, notes: '', requirement: '' },
  });
  expect(response.ok()).toBe(true);
  await page.locator('#submit').click();
  await expect(page.locator('#error')).toContainText('Workflow changed');
  await expect(badge(page)).toHaveText('Approved');
  await expect(page.locator('#blueprint-status')).toHaveText(example.title);
});

test('explains how to save a workflow or connect a model when neither exists', async ({ page }) => {
  await page.route('**/api/save-choices', route => route.fulfill({ json: [] }));
  await openView(page);
  await button(page, 'From saved workflow').click();
  await expect(page.locator('#content')).toContainText('Approve a test');
  await page.locator('#submit').click();
  await button(page, 'Draft with AI').click();
  await expect(page.locator('#content')).toContainText('MODEL_BASE_URL');
  await expect(page.locator('#dialog').getByRole('textbox')).toHaveCount(0);
  await page.locator('#submit').click();
  await expect(button(page, 'Draft with AI')).toBeFocused();
});

test('a description is sent only after its exact text, provider and model are reviewed', async ({ page }) => {
  await connectModel(page);
  const sent = await mockDraft(page);
  await loadExample(page);
  await approveBlueprint(page);
  await button(page, 'Draft with AI').click();
  await expect(field(page, 'Description')).toHaveAttribute('maxlength', '4000');
  const description = 'Adds drivers.\n<b>A person</b> approves "each" one.';
  await field(page, 'Description').fill('  ' + description + '\n');
  await page.locator('#submit').click();
  await expect(page.locator('#dialog-title')).toHaveText('Review model request');
  expect(await page.getByRole('region', { name: 'Model request' }).textContent()).toBe(description);
  await expect(page.locator('#content')).toContainText('http://localhost:11434');
  await expect(page.locator('#content')).toContainText('mock-model');
  expect(sent).toEqual([]);

  // Cancelling sends nothing and keeps the text.
  await page.locator('#cancel').click();
  expect(sent).toEqual([]);
  await expect(badge(page)).toHaveText('Approved');
  await button(page, 'Draft with AI').click();
  await expect(field(page, 'Description')).toHaveValue(description);
  await page.locator('#submit').click();
  await page.locator('#submit').click();
  await expect(page.locator('#blueprint-status')).toHaveText('Drafted assistant · Unsaved changes');
  expect(sent).toEqual([{ description, consent: true }]);
  await expect(button(page, 'Draft with AI')).toBeFocused();
  await expect(badge(page)).toHaveText('Draft');
  await expect(button(page, 'Export blueprint')).toBeHidden();

  const notes = page.getByRole('region', { name: 'Model notes' });
  await expect(notes).toContainText('Who approves a new driver?');
  await expect(notes).toContainText('The roster tool is assumed.');
  await expect(page.locator('#blueprint-preview')).not.toContainText('Who approves');
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
  await page.unroute('**/api/blueprint/draft');
  await button(page, 'Edit title and target').click();
  await page.locator('#submit').click();
  await approveBlueprint(page);
  const { data } = await readDownload(page, () => button(page, 'Export blueprint').click());
  expect(data).toEqual(drafted);

  // Notes describe one draft, so another blueprint removes them.
  await button(page, 'Load example').click();
  await expect(notes).toBeHidden();
});

test('a rejected model draft changes nothing and is not retried', async ({ page }) => {
  await connectModel(page);
  let requests = 0;
  await page.route('**/api/blueprint/draft', route => {
    requests++;
    return route.fulfill({ status: 400, json: { error: 'The model returned an invalid blueprint.' } });
  });
  await loadExample(page);
  await approveBlueprint(page);
  await button(page, 'Draft with AI').click();
  await field(page, 'Description').fill('Adds drivers.');
  await page.locator('#submit').click();
  await page.locator('#submit').click();
  await expect(page.locator('#error')).toHaveText('The model returned an invalid blueprint.');
  await expect(page.locator('#submit')).toHaveText('Send and draft');
  expect(requests).toBe(1);
  await page.locator('#cancel').click();
  await expect(badge(page)).toHaveText('Approved');
  await expect(page.getByRole('region', { name: 'Model notes' })).toBeHidden();
});

test('unsaved edits need confirmation before a model draft replaces them', async ({ page }) => {
  await connectModel(page);
  const sent = await mockDraft(page);
  await loadExample(page);
  await button(page, 'Edit title and target').click();
  await field(page, 'Title').fill('Mine');
  await page.locator('#submit').click();
  await button(page, 'Draft with AI').click();
  await field(page, 'Description').fill('Adds drivers.');
  await page.locator('#submit').click();
  const discard = page.locator('#dialog').getByLabel('Discard my unsaved blueprint changes');
  await expect(discard).toHaveJSProperty('required', true);
  await page.locator('#submit').click();
  expect(sent).toEqual([]);
  await discard.check();
  await page.locator('#submit').click();
  await expect(page.locator('#blueprint-status')).toContainText('Drafted assistant');
});

test('unsaved edits need confirmation before they are replaced or the page closes', async ({ page }) => {
  await loadExample(page);
  const guarded = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await guarded()).toBe(false);
  await button(page, 'Edit title and target').click();
  await field(page, 'Title').fill('Mine');
  await page.locator('#submit').click();
  expect(await guarded()).toBe(true);
  await saveWorkflow(page, 'Guarded workflow');
  for (const name of ['New blueprint', 'Import blueprint', 'From saved workflow', 'Load example']) {
    await button(page, name).click();
    await expect(page.locator('#dialog').getByLabel('Discard my unsaved blueprint changes')).toHaveJSProperty('required', true);
    await page.keyboard.press('Escape');
    await expect(button(page, name)).toBeFocused();
  }
  await expect(page.locator('#blueprint-status')).toContainText('Mine');
  await expect(button(page, 'Save draft')).toBeEnabled();
  await readDownload(page, () => button(page, 'Save draft').click());
  expect(await guarded()).toBe(false);
});

for (const path of ['blueprint-sample.json', 'api/blueprint/review']) for (const first of ['edit', 'reply']) {
  test(`a delayed example keeps the open edit when ${path} is held and the ${first} lands first`, async ({ page }) => {
    await openView(page);
    const mine = structuredClone(example);
    mine.components[0].name = 'My own form';
    await importBlueprint(page, mine);
    await expect(button(page, 'Approve blueprint')).toBeEnabled();
    const { promise: held, resolve: release } = Promise.withResolvers();
    await page.route('**/' + path, async route => {
      await held;
      await route.continue();
    }, { times: 1 });
    const requested = page.waitForRequest('**/' + path);
    await button(page, 'Load example').click();
    await requested;
    await button(page, 'Edit title and target').click();
    await field(page, 'Title').fill('Keep my edit');
    const reply = async () => {
      const response = page.waitForResponse('**/' + path);
      release(undefined);
      await response;
      // Leave time for a stale reply to replace the draft.
      await page.waitForTimeout(300);
    };
    if (first === 'reply') await reply();
    await page.locator('#submit').click();
    if (first === 'edit') await reply();
    await expect(page.locator('#blueprint-status')).toHaveText('Keep my edit · Unsaved changes');
    await expect(page.locator('#blueprint-mapping')).toContainText('My own form');
    expect(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(true);
  });
}

test('switching views preserves the test, its undo history and its approval', async ({ page }) => {
  await page.getByRole('button', { name: 'Delete step 1' }).click();
  await approve(page);
  const steps = await page.locator('#steps').innerText();
  await loadExample(page);
  const workspace = page.locator('#test-view');
  await expect(workspace).toBeHidden();
  await expect(workspace).toHaveJSProperty('inert', true);
  for (const id of ['project-status', 'badge', 'guide', 'save-revision', 'new'])
    await expect(page.locator('#' + id)).toBeHidden();
  await page.locator('#blueprint-heading').focus();
  await page.keyboard.press('ControlOrMeta+z');
  await approveBlueprint(page);

  await page.locator('#active-scenario').click();
  await expect(view(page)).toBeHidden();
  await expect(view(page)).toHaveJSProperty('inert', true);
  await expect(page.locator('#name')).toBeFocused();
  expect(await page.locator('#steps').innerText()).toBe(steps);
  await expect(page.locator('#badge')).toHaveText('Approved');
  const download = page.waitForEvent('download');
  await page.locator('#export').click();
  await download;
  await page.locator('#good').click();
  await expect(page.locator('#blueprint')).toBeDisabled();
  await expect(page.locator('#report')).toContainText(/Passed|Failed/, { timeout: 28_000 });
  await expect(page.locator('#blueprint')).toBeEnabled();
  await page.locator('#undo').click();
  await expect(page.locator('#steps li')).toHaveCount(plan.steps.length);

  await openView(page);
  await expect(badge(page)).toHaveText('Approved');
  await page.locator('#blueprint-heading').focus();
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await page.locator('#active-scenario').click();
  await expect(page.locator('#steps li')).toHaveCount(plan.steps.length);
});

test('an MCP proposal waits while Blueprint is open', async ({ page, baseURL }) => {
  const client = new Client({ name: 'test', version: '1.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/build/src/mcp.js'], env: { PORT: new URL(baseURL).port },
  }));
  try {
    await approve(page);
    await openView(page);
    // Let a request that was already in flight finish before proposing.
    await page.waitForTimeout(500);
    let polls = 0;
    page.on('request', request => { if (request.url().endsWith('/api/proposals/take')) polls++; });
    const result = await client.callTool({ name: 'propose_plan', arguments: { plan: { ...plan, title: 'Agent suggestion' } } });
    expect(result.isError).toBeFalsy();
    await page.waitForTimeout(4500);
    expect(polls).toBe(0);
    await expect(page.locator('#name')).toHaveValue(plan.title);
    await expect(page.locator('#badge')).toHaveText('Approved');
    await page.locator('#active-scenario').click();
    await expect(page.locator('#name')).toHaveValue('Agent suggestion');
  } finally {
    await client.close();
  }
});

test('a draft composed before the switch does not replace the hidden test', async ({ page }) => {
  const { promise: held, resolve: release } = Promise.withResolvers();
  await page.route('**/api/requests', route => route.fulfill({ json: { matches: [{ id: 'w1', title: 'Drivers', version: 1 }], skipped: 0 } }));
  await page.route('**/api/requests/compose', async route => {
    await held;
    await route.fulfill({ json: { plan: { ...plan, title: 'Composed' }, sources: [{ id: 'w1', version: 1 }] } });
  });
  await page.locator('#request').fill('drivers');
  await page.locator('#send-request').click();
  await page.locator('#request-matches input').check();
  await button(page, 'Compose draft').click();
  await openView(page);
  release(undefined);
  await expect(page.locator('#toast')).toContainText('Compose draft');
  await expect(page.locator('#name')).toHaveValue(plan.title);
  await expect(view(page)).toBeVisible();
});

test('opening a saved test returns to the test view and keeps the blueprint', async ({ page }) => {
  await page.route('**/api/knowledge/list', route => route.fulfill({ json: [{ id: 'w1', title: 'Drivers', version: 1 }] }));
  await page.route('**/api/knowledge/read', route => route.fulfill({ json: {
    plan, expectedOutcome: [], spec: { file: 'drivers.spec.ts', code: '', revision: 'a' }, runs: {},
  } }));
  await loadExample(page);
  await page.locator('#knowledge').click();
  await page.locator('#submit').click();
  await expect(page.locator('#test-view')).toBeVisible();
  await expect(page.locator('#knowledge')).toBeFocused();
  await openView(page);
  await expect(page.locator('#blueprint-status')).toContainText(example.title);
});

test('hostile labels render as text', async ({ page }) => {
  const markup = '<img src=x onerror=alert(1)>';
  const hostile = structuredClone(example);
  hostile.title = hostile.target = hostile.components[0].name = hostile.components[0].summary = markup;
  hostile.agents[0].role = hostile.servers[0].tools[0].summary = hostile.guardrails[0].rule = markup;
  await openView(page);
  await importBlueprint(page, hostile);
  for (const id of ['blueprint-status', 'blueprint-mapping', 'blueprint-preview'])
    await expect(page.locator('#' + id)).toContainText(markup);
  await approveBlueprint(page);
  await button(page, 'Preview scaffold').click();
  await button(page, 'blueprint.json').click();
  await expect(page.locator('#scaffold-file')).toContainText(markup);
  await page.locator('[data-edit="driver-form"]').click();
  await expect(field(page, 'Name')).toHaveValue(markup);
  await page.locator('#cancel').click();
  await button(page, 'Delete component driver-form').click();
  await expect(page.locator('img[src=x]')).toHaveCount(0);
});

for (const width of [1440, 390, 320]) for (const theme of ['dark', 'light']) {
  test(`the ${theme} Blueprint view fits and has no axe violations at ${width}px`, async ({ page }) => {
    await page.evaluate(theme => window.casewrightTheme.set(theme), theme);
    await page.setViewportSize({ width, height: 900 });
    const expectAccessible = async () => {
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }))).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    };
    await openView(page);
    await expectAccessible();
    await loadExample(page);
    await approveBlueprint(page);
    await expectAccessible();
    if (width === 1440) await expect(button(page, 'Export blueprint')).toBeInViewport({ ratio: 1 });
    await button(page, 'Preview scaffold').click();
    await startChecks(page);
    await expect(status(page)).toContainText('2 contract checks passed.');
    await expectAccessible();
    await saveFolder(async (root, folder) => {
      await button(page, 'Save scaffold').click();
      await field(page, 'Parent folder').fill(folder);
      await expectAccessible();
      await button(page, 'Review destination').click();
      await expect(page.locator('#destination')).toBeVisible();
      await expectAccessible();
      await page.locator('#cancel').click();
    });
    await page.locator('[data-edit="intake-agent"]').click();
    await expectAccessible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-edit="intake-agent"]')).toBeFocused();
  });
}

test.describe('touch', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 812 } });

  test('Blueprint controls are at least 44px', async ({ page }) => {
    await loadExample(page);
    const small = () => page.evaluate(() => Array.from(document.querySelectorAll('button, input, select, textarea'))
      .filter(control => control.checkVisibility())
      .map(control => control.closest('label.inline') ?? control)
      .filter(control => {
        const { width, height } = control.getBoundingClientRect();
        return Math.min(width, height) < 43.5;
      }).map(control => control.id || control.textContent));
    expect(await small()).toEqual([]);
    await approveBlueprint(page);
    await button(page, 'Preview scaffold').click();
    await expect(page.locator('#blueprint-scaffold')).toBeVisible();
    expect(await small()).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await page.locator('[data-edit="intake-agent"]').click();
    expect(await small()).toEqual([]);
  });
});
