import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { makeServer } from '../src/server.js';
import { runDemo } from '../src/runner.js';
import { runLocal } from '../src/local-runner.js';
import { openScenario } from './scenario.js';

/** @returns {{title: string, url: string, rows?: object[], steps: Array<{action: string, locator?: {name: string, by: string, role?: string}, [key: string]: unknown}>}} */
const plan = url => ({
  title: 'Local application', url,
  steps: [
    { action: 'fill', locator: { by: 'label', name: 'Item' }, value: 'Pear' },
    { action: 'click', locator: { by: 'role', role: 'button', name: 'Save' } },
    { action: 'text', locator: { by: 'testId', name: 'saved' }, value: 'Pear' },
  ],
});

async function fixture(fn) {
  const servers = [];
  async function bind(server) {
    servers.push(server.listen(0, '127.0.0.1'));
    await once(server, 'listening');
    return 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  }
  const hits = [], visits = [];
  try {
    const other = await bind(createServer((req, res) => {
      hits.push(req.url);
      res.end('Unexpected request');
    }));
    const target = await bind(createServer((req, res) => {
      visits.push(req.url);
      if (req.url === '/wait') return;
      if (req.url === '/batch' && visits.filter(path => path === '/batch').length === 2) return;
      if (req.url === '/redirect') return res.writeHead(302, { location: other + '/away' }).end();
      if (req.url === '/save?key=query-private') {
        res.setHeader('Set-Cookie', 'session=cookie-private');
        return res.writeHead(201).end('Pear');
      }
      if (req.url === '/token/path-private') return res.writeHead(404).end('response-private');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/labelled' || req.url === '/unlabelled') {
        const fields = req.url === '/labelled' ? '<label>Item<input></label>' : '<input><input><button></button>';
        return res.end(`<!doctype html><html lang="en"><title>Items</title><main><h1>Items</h1>${fields}</main></html>`);
      }
      if (req.url === '/demo') return res.end(`
        <label>Item<input oninput="fetch('/save', {method:'POST'})"></label>
        <button onclick="location.assign('/form')">Save</button>`);
      if (req.url === '/rows') return res.end(`
        <ul>
          <li>Apple <button onclick="this.textContent='Saved'">Save</button></li>
          <li>Pear <button onclick="this.textContent='Saved'">Save</button></li>
        </ul>`);
      const extras = {
        '/mobile': '<script>if (innerWidth !== 390 || innerHeight !== 844) button.remove()</script>',
        '/renamed': '<script>button.textContent = "Store <img src=x onerror=alert(1)>"</script>',
        '/duplicate': '<button>Save</button>',
        '/disabled': '<script>button.disabled = true</script>',
        '/failure': `<script>
          button.onclick = () => {
            const saved = document.querySelector('div');
            saved.textContent = 'Saving…';
            setTimeout(() => { saved.textContent = '<img src=x onerror=alert(1)>'; }, 600);
          };
        </script>`,
        '/errors': `<img src="/token/path-private"><script>
          document.querySelector('input').oninput = () => console.error('input-private');
          console.error('console-private');
          console.warn('warning-private');
          throw new Error('exception-private');
        </script>`,
        '/noisy': `<script>
          setTimeout(() => { for (let i = 0; i < 60; i++) console.error('later-private'); });
          for (let i = 0; i < 60; i++) console.error('console-private');
          throw new Error('exception-private');
        </script>`,
        '/shared': '<script>new SharedWorker("/worker.js")</script>',
        '/rtc': '<script>new RTCPeerConnection()</script>',
        '/image': '<img src="' + other + '/pixel">',
        '/socket': '<script>new WebSocket("' + other.replace('http:', 'ws:') + '/ws")</script>',
        '/fetch': '<script>fetch("' + other + '/data")</script>',
      };
      res.end(`<label>Item<input></label><label>Email<input></label><button>Save</button><div data-testid="saved"></div>
        <script>
        const button = document.querySelector('button');
        if (localStorage.seen) button.remove();
        localStorage.seen = '1';
        button.onclick = async () => {
          const answer = await fetch('/save?key=query-private', {
            method:'POST', headers:{'X-Test':'header-private'}, body:'body-private'
          });
          await fetch('/token/path-private');
          document.querySelector('div').textContent = await answer.text();
        };
        </script>${extras[req.url] || ''}`);
    }));
    const studio = await bind(makeServer(':memory:', target));
    await fn({ target, studio, hits, visits });
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  }
}

test('approved local scans list violations as text and pass a labelled page', async ({ page }) => {
  await fixture(async ({ studio, target, hits, visits }) => {
    const scan = { action: 'accessibility' };
    const draft = { title: 'Check labels', url: target + '/unlabelled', steps: [scan] };
    await page.goto(studio);
    await page.locator('#open').click();
    await page.locator('#source').fill(JSON.stringify(draft));
    await page.locator('#submit').click();
    await page.locator('#approve').click();
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await page.locator('#run-local').click();
    await page.getByRole('checkbox').check();
    expect(visits).toEqual([]);
    const markup = '<img src=x onerror=alert(1)>';
    await page.route('**/api/local', async route => {
      const response = await route.fetch();
      const json = await response.json();
      expect(json).toMatchObject({ passed: false, failedStep: 1 });
      expect(json.violations).toContainEqual({ rule: 'label', impact: 'critical', count: 2 });
      json.violations.push({ rule: markup, impact: 'unknown', count: 1 });
      await route.fulfill({ response, json });
    });
    await page.locator('#submit').click();
    const report = page.locator('#report');
    await expect(report).toContainText('label · critical · 2 elements');
    await expect(report).toContainText('button-name · critical · 1 element');
    await expect(report).toContainText(markup);
    await expect(report.locator('img')).toHaveCount(0);

    const run = path => runLocal({ ...draft, url: target + path }, target, new AbortController().signal);
    expect(await run('/labelled')).toMatchObject({ passed: true });
    expect(await run('/image')).toMatchObject({ passed: false, cause: 'blocked network request' });
    expect(hits).toEqual([]);
  });
});

test('one local confirmation runs named rows in order and counts completed rows', async ({ page }) => {
  await fixture(async ({ studio, target, visits }) => {
    const draft = plan(target + '/form');
    draft.steps[2].parameter = 'expected';
    draft.rows = [
      { name: 'Mismatch', values: { expected: 'Apple' } },
      { name: 'Match', values: { expected: 'Pear' } },
    ];
    await page.goto(studio);
    await page.locator('#open').click();
    await page.locator('#source').fill(JSON.stringify(draft));
    await page.locator('#submit').click();
    await page.locator('#approve').click();
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await page.locator('#run-local').click();
    await expect(page.locator('#run-target')).toContainText('All 2 data rows');
    await page.getByRole('checkbox').check();
    const response = page.waitForResponse('**/api/local');
    await page.locator('#submit').click();
    const result = await (await response).json();
    expect(result.rows).toMatchObject([
      { name: 'Mismatch', passed: false, failedStep: 3 },
      { name: 'Match', passed: true },
    ]);
    expect(result.runs).toMatchObject({ clean: 1, failures: 1 });
    await expect(page.locator('#report .fail')).toContainText('Mismatch · Failed');
    await expect(page.locator('#report .fail')).toContainText('Step 3 failed');
    await expect(page.locator('#report .ok')).toContainText('Match · Passed');
    expect(visits.filter(path => path === '/form')).toHaveLength(2);
  });
});

test('cancelling a batch keeps completed results and skips remaining rows', async ({ request }) => {
  await fixture(async ({ studio, target, visits }) => {
    const draft = plan(target + '/batch');
    draft.steps[0].parameter = 'item';
    draft.rows = ['Pear', 'Apple', 'Orange'].map(item => ({ name: item, values: { item } }));
    async function post(path, data) {
      const response = await request.post(studio + '/api/' + path, {
        headers: { Origin: studio, 'X-Casewright': 'studio' }, data,
      });
      expect(response.ok()).toBe(true);
      return response.json();
    }
    const { token } = await post('approve', { plan: draft, reviewed: true });
    const input = { plan: draft, token, confirm: true };
    const confirmation = await post('local-confirm', input);
    const running = post('local', { ...input, ...confirmation });
    const navigations = () => visits.filter(path => path === '/batch').length;
    await expect.poll(navigations).toBe(2);
    await post('cancel', { token });
    expect(await running).toMatchObject({
      cancelled: true, rows: [{ name: 'Pear', passed: true }], runs: { clean: 1, failures: 0 },
    });
    expect(navigations()).toBe(2);
  });
});

test('explicit local run, cancellation and clean browser state on rerun', async ({ page }) => {
  await fixture(async ({ studio, target, visits }) => {
    await page.goto(studio);
    await page.locator('#open').click();
    await page.locator('#source').fill(JSON.stringify(plan(target + '/wait')));
    await page.locator('#submit').click();
    await expect(page.locator('#run-local')).toBeDisabled();
    async function approve() {
      await expect(page.locator('#dialog')).toBeHidden();
      await expect(page.locator('#validation')).toHaveText('Preview ready for review.');
      await page.locator('#approve').click();
      await page.locator('#reviewed').check();
      await page.locator('#submit').click();
    }
    async function run() {
      await page.locator('#run-local').click();
      await expect(page.locator('#run-target')).toContainText(target);
      await page.getByRole('checkbox').check();
      await page.locator('#submit').click();
    }
    await approve();
    await expect(page.locator('#run-browser')).toBeDisabled();
    await expect(page.locator('#browser-limit')).toBeVisible();
    async function checkSavedRuns(expected) {
      await page.locator('#save-knowledge').click();
      await page.getByRole('button', { name: 'Save workflow' }).click();
      await expect(page.locator('#save-knowledge')).toBeHidden();
      await page.locator('#knowledge').click();
      await expect(page.locator('#workflow-detail')).toContainText(expected);
      await page.keyboard.press('Escape');
    }
    expect(visits).toEqual([]);
    const starting = page.waitForRequest('**/api/local');
    await run();
    const original = (await starting).postDataJSON();
    await expect.poll(() => visits.includes('/wait')).toBe(true);
    await page.locator('#cancel-local').click();
    await expect(page.locator('#report')).toContainText('Run cancelled');
    const replay = await page.request.post(studio + '/api/local', {
      headers: { Origin: studio, 'X-Casewright': 'studio' }, data: original,
    });
    expect(replay.status()).toBe(403);
    await checkSavedRuns('Confidence: Not enough history');
    await openScenario(page);
    await page.locator('#target').fill(target + '/mobile');
    await expect(page.locator('#run-local')).toBeDisabled();
    await approve();
    await page.getByLabel('Screen size').selectOption('mobile');
    for (let i = 1; i <= 2; i++) {
      const response = page.waitForResponse('**/api/local');
      await run();
      const result = await (await response).json();
      expect(result.requests).toEqual([
        { method: 'GET', path: '/mobile', step: null, status: 200 },
        { method: 'POST', path: '/save', step: 2, status: 201 },
        // This follow-up waits for /save and can start during the next step.
        { method: 'GET', path: '[redacted]', step: expect.any(Number), status: 404 },
      ]);
      expect(JSON.stringify(result)).not.toContain('private');
      await expect(page.locator('#report .ok')).toHaveCount(i, { timeout: 12000 });
      const link = page.getByRole('link', { name: 'Download trace' }).last();
      const trace = await page.request.get(studio + await link.getAttribute('href'));
      expect(trace.headers()['content-type']).toBe('application/zip');
      expect((await trace.body()).includes(Buffer.from('trace.trace'))).toBe(true);
    }
    const requests = page.locator('#report .ok').last();
    await expect(requests).toContainText('Mobile (390 × 844)');
    await expect(requests).toContainText('Navigation · GET /mobile · 200');
    await expect(requests).toContainText('Step 2 · POST /save · 201');
    expect(visits.filter(url => url === '/save?key=query-private')).toHaveLength(2);
    await checkSavedRuns('Confidence: 100% · 2 clean runs · 0 failures');

    await page.locator('#target').fill(target + '/failure');
    await approve();
    await run();
    await expect(page.locator('#report .fail').last()).toContainText('Cause: assertion did not match', { timeout: 12000 });
    const snapshots = page.locator('#report .snapshots');
    await expect(snapshots.locator('pre')).toHaveText(
      [/Saving…/, /<img src=x onerror=alert\(1\)>/], { timeout: 12000 },
    );
    await expect(snapshots.locator('img')).toHaveCount(0);
    await expect(snapshots.locator('ol')).toHaveCount(0);

    await page.locator('#target').fill(target + '/renamed');
    await approve();
    await run();
    const report = page.locator('#report .fail').last();
    await expect(report).toContainText('Cause: target not found', { timeout: 12000 });
    const candidate = report.locator('.snapshots li').first();
    await expect(candidate).toHaveText(JSON.stringify({
      by: 'role', role: 'button', name: 'Store <img src=x onerror=alert(1)>',
    }));
    await expect(report.locator('img')).toHaveCount(0);
    const repair = report.getByRole('button', { name: 'Ask mock agent for a repair' });
    await repair.click();
    await expect(page.locator('#dialog pre')).toContainText('Store <img');
    await expect(page.locator('#dialog img')).toHaveCount(0);
    await page.locator('#cancel').click();
    await expect(page.locator('#badge')).toHaveText('Approved');
    await expect(page.locator('#run-local')).toBeEnabled();
    // The dismissed candidate is skipped, and the next one keeps its place in the list.
    await repair.click();
    await expect(page.locator('#dialog pre')).toContainText('To candidate 2');
    await expect(page.locator('#dialog pre')).toContainText('"name":"Item"');
    await page.getByRole('button', { name: 'Load repair as draft' }).click();
    await expect(page.locator('#badge')).toHaveText('Draft');
    const repaired = /getByLabel\("Item".*\)\.click/;
    await expect(page.locator('#preview')).toContainText(repaired);
    await page.locator('#undo').click();
    await expect(page.locator('#preview')).not.toContainText(repaired);
    await page.locator('#redo').click();
    await expect(page.locator('#preview')).toContainText(repaired);
    await page.locator('#agent-history').click();
    const entries = page.locator('#content section');
    await expect(entries).toHaveCount(2);
    await expect(entries.first()).toContainText('repair · Accepted · added');
    await expect(entries.last()).toContainText('repair · Accepted · discarded');
    await expect(entries.first()).toContainText('{"choice":1}');
    await expect(entries.first()).not.toContainText('Item');
    await page.locator('#submit').click();
    await expect(page.locator('#export')).toBeHidden();
    await expect(page.locator('#run-local')).toBeDisabled();
    // A new edit after undo makes the repair unreachable.
    await page.locator('#undo').click();
    await page.getByRole('button', { name: 'Delete step 1', exact: true }).click();
    await expect(page.locator('#redo')).toBeDisabled();
    await page.locator('#agent-history').click();
    await expect(entries.first()).toContainText('repair · Accepted · discarded');
  });
});

test('rejects redirects, cross-port requests, sockets, SharedWorkers and WebRTC without contacting the other app', async () => {
  await fixture(async ({ target, hits }) => {
    for (const path of ['/redirect', '/image', '/fetch', '/socket', '/shared', '/rtc']) {
      const result = await runLocal(plan(target + path), target, new AbortController().signal);
      expect(result.requests).toEqual([{ method: 'GET', path, step: null, status: path === '/redirect' ? 302 : 200 }]);
      expect(result.passed, path).toBe(false);
      expect(result.cause, path).toBe('blocked network request');
      expect(result.message, path).toContain('Blocked network');
    }
    expect(hits).toEqual([]);
  });
});

test('distinguishes missing, duplicate and disabled controls from other errors', async () => {
  await fixture(async ({ target }) => {
    for (const [path, cause] of [
      ['/missing', 'target not found'],
      ['/duplicate', 'target not unique'],
      ['/disabled', 'timed out'],
      ['/unsupported', 'unknown'],
    ]) {
      const input = plan(target + path);
      if (path === '/missing') input.steps[1].locator.name = 'Missing';
      if (path === '/unsupported') input.steps[1].action = 'check';
      const result = await runLocal(input, target, new AbortController().signal);
      expect(result, path).toMatchObject({ passed: false, cause, message: expect.stringContaining('Step 2 failed.') });
    }
  });
});

test('the worker keeps only the kind and step of app errors, up to 50', async () => {
  await fixture(async ({ target }) => {
    const input = plan(target + '/errors');
    input.steps[2].locator.name = 'missing';
    const result = await runLocal(input, target, new AbortController().signal);
    expect(result).toMatchObject({ passed: false, failedStep: 3, cause: 'target not found' });
    expect(result.errors).toContainEqual({ kind: 'console', step: 0 });
    expect(result.errors).toContainEqual({ kind: 'page', step: 0 });
    // The fixture requests a missing file, which Chromium also logs to the console.
    expect(result.errors.filter(({ step }) => step === 0)).toHaveLength(2);
    // Fill logs one error, so it cannot come from the click.
    expect(result.errors).toContainEqual({ kind: 'console', step: 1 });
    expect(JSON.stringify(result)).not.toContain('private');

    const noisy = await runLocal({ ...input, url: target + '/noisy' }, target, new AbortController().signal);
    expect(noisy.errors).toHaveLength(50);
    expect(noisy.errors.filter(({ kind }) => kind === 'page'), 'console noise must not hide a page error')
      .toEqual([{ kind: 'page', step: 0 }]);
  });
});

test('worker deadline and failure messages stay bounded', async () => {
  await fixture(async ({ target }) => {
    const signal = new AbortController().signal;
    await expect(runLocal(plan(target + '/wait'), target, signal, 250)).rejects.toThrow('timed out');
    const slow = plan(target + '/form');
    slow.steps[1].locator.name = 'Nonexistent';
    await expect(runLocal(slow, target, signal, 3000)).rejects.toThrow('timed out during step 2');
    const invalid = plan(target + '/form');
    invalid.steps.at(-1).value = 'private expected value';
    const result = await runLocal(invalid, target, signal);
    expect(result.passed).toBe(false);
    expect(result.message).toBe('Step 3 failed. Check the locator and expected result.');
  });
});

test('flagged fields and literal placeholders run without saving a local trace', async () => {
  await fixture(async ({ target }) => {
    for (const [name, value] of [['Email', 'synthetic'], ['Item', '[REDACTED]']]) {
      const locator = { by: 'label', name };
      const input = { ...plan(target), steps: [
        { action: 'fill', locator, value },
        { action: 'value', locator, value },
      ] };
      let saves = 0;
      const result = await runLocal(input, target, new AbortController().signal, undefined, {
        async save() { saves++; },
      });
      expect(result.passed).toBe(true);
      expect(result.traceSkipReason).toBe('Trace skipped because the plan may contain sensitive data.');
      expect(result.trace).toBeUndefined();
      expect(saves).toBe(0);
    }
  });
});

test('reviewed request check catches fast, missing and unexpected responses', async ({ page }) => {
  await fixture(async ({ target, studio }) => {
    const input = plan(target + '/form');
    await page.goto(studio);
    await page.locator('#open').click();
    await page.locator('#source').fill(JSON.stringify(input));
    await page.locator('#submit').click();
    input.steps.pop();
    await page.locator('[data-trash="2"]').click();
    await page.locator('#add').click();
    await page.locator('#action').selectOption('request');
    await page.locator('#request-method').selectOption('POST');
    await page.locator('#request-path').fill('/save');
    await page.locator('#expected-status').fill('201');
    await page.locator('#submit').click();
    await expect(page.locator('#steps')).toContainText('POST /save → 201');
    await expect(page.locator('#run-local')).toBeDisabled();
    await page.locator('#approve').click();
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await expect(page.locator('#run-local')).toBeEnabled();
    await page.locator('[data-edit="2"]').click();
    await expect(page.locator('#request-path')).toHaveValue('/save');
    await page.locator('#expected-status').fill('202');
    await page.locator('#submit').click();
    await expect(page.locator('#run-local')).toBeDisabled();

    const check = { action: 'request', method: 'POST', path: '/save', status: 201 };
    for (const [change, passed] of /** @type {const} */ ([[{}, true], [{ status: 202 }, false], [{ method: 'GET' }, false]])) {
      const result = await runLocal({ ...input, steps: [...input.steps, { ...check, ...change }] },
        target, new AbortController().signal);
      expect(result.passed).toBe(passed);
      if (!passed) expect(result.failedStep).toBe(3);
      expect(JSON.stringify(result)).not.toContain('private');
    }
  });
});

test('generated TypeScript observes navigation and reports the failing request step', async ({ baseURL }) => {
  const navigation = { action: 'request', method: 'GET', path: '/demo', status: 200 };
  const input = { title: 'Demo navigation', url: '/demo', steps: [navigation] };
  expect((await runDemo(input, baseURL)).passed).toBe(true);
  input.steps.push({ ...navigation, status: 201 });
  expect(await runDemo(input, baseURL)).toMatchObject({ passed: false, failedStep: 2 });
});

test('request not sent checks the preceding click and requires fresh approval', async ({ page }) => {
  await fixture(async ({ target, studio }) => {
    const input = plan(target + '/form');
    const absent = { action: 'noRequest', method: 'POST', path: '/save' };
    input.steps[2] = { ...absent, action: 'request', status: 201 };
    await page.goto(studio);
    await page.locator('#open').click();
    await page.locator('#source').fill(JSON.stringify(input));
    await page.locator('#submit').click();
    await page.locator('#approve').click();
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await expect(page.locator('#run-local')).toBeEnabled();
    await page.locator('[data-edit="2"]').click();
    await page.locator('#action').selectOption('noRequest');
    await expect(page.locator('#expected-status')).toBeHidden();
    await page.locator('#submit').click();
    await expect(page.locator('#steps')).toContainText('POST /save · not sent');
    await expect(page.locator('#run-local')).toBeDisabled();

    input.steps[2] = absent;
    for (const [path, passed] of [['/form', false], ['/failure', true]]) {
      const result = await runLocal({ ...input, url: target + path }, target, new AbortController().signal);
      expect(result.passed).toBe(passed);
      if (!passed) expect(result.failedStep).toBe(3);
      expect(JSON.stringify(result)).not.toContain('private');
    }
  });
});

test('exported no-request assertion shares the navigation trigger with request status', async ({ baseURL }) => {
  const absent = { action: 'noRequest', method: 'POST', path: '/demo' };
  const input = { title: 'Navigation', url: '/demo', steps: [
    { action: 'request', method: 'GET', path: '/demo', status: 200 }, absent,
  ] };
  expect((await runDemo(input, baseURL)).passed).toBe(true);
  absent.method = 'GET';
  expect(await runDemo(input, baseURL)).toMatchObject({ passed: false, failedStep: 2 });
});

test('a synchronous input fetch fails noRequest after fill in exported and local tests', async () => {
  await fixture(async ({ target, visits }) => {
    const [fill] = plan('/demo').steps;
    const input = { title: 'Autosave', url: '/demo', steps: [
      { action: 'visible', locator: fill.locator },
      fill,
      { action: 'noRequest', method: 'POST', path: '/save' },
      { ...fill, action: 'value' },
    ] };
    const exported = await runDemo(input, target);
    expect(visits).toContain('/save');
    expect(exported).toMatchObject({ passed: false, failedStep: 3 });
    const local = await runLocal({ ...input, url: target + '/demo' }, target, new AbortController().signal);
    expect(local).toMatchObject({ passed: false, failedStep: 3 });
  });
});

test('noRequest survives a click that navigates to another document', async () => {
  await fixture(async ({ target, visits }) => {
    const click = plan('/demo').steps[1];
    const input = { title: 'Navigate', url: '/demo', steps: [
      click, { action: 'noRequest', method: 'POST', path: '/save' },
    ] };
    expect((await runDemo(input, target)).passed).toBe(true);
    expect(visits).toContain('/form');
    const local = await runLocal({ ...input, url: target + '/demo' }, target, new AbortController().signal);
    expect(local.passed).toBe(true);
  });
});

test('recorder opens only after the chosen prefix passes', async ({ baseURL }) => {
  test.skip(process.platform === 'linux' && !process.env.DISPLAY, 'Inspector needs a display');
  const { fork } = await import('node:child_process');
  const input = {
    title: 'Replay boundary', url: baseURL + '/demo',
    steps: [
      { action: 'click', locator: { by: 'role', role: 'button', name: 'Add driver' } },
      { action: 'text', locator: { by: 'role', role: 'alert', name: '' }, value: 'Wrong message' },
      { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
    ],
  };
  for (const before of [1, 2, 3]) {
    const child = fork(new URL('../src/local-worker.js', import.meta.url), [], { execArgv: [] });
    const messages = [];
    child.on('message', message => {
      messages.push(message);
      if (/** @type {{recording?: boolean}} */ (message).recording) child.send({ stop: true });
    });
    const limit = setTimeout(() => child.kill(), 12000);
    try {
      child.send({ plan: input, origin: baseURL, replay: { before, demo: true } });
      await once(child, 'close');
    } finally {
      clearTimeout(limit);
    }
    expect(messages.filter(m => m.step).map(m => m.step)).toEqual([1, 2].slice(0, before - 1));
    expect(messages.some(m => m.recording)).toBe(before < 3);
    if (before === 3) expect(messages.at(-1)).toMatchObject({ passed: false, failedStep: 2 });
  }
});

test('negated checks fail when the fixture matches the excluded text, value or count', async () => {
  await fixture(async ({ target }) => {
    const input = plan(target + '/form');
    const [field, button, saved] = input.steps;
    const checks = [
      { action: 'notText', locator: saved.locator, value: 'Pear' },
      { action: 'notValue', locator: field.locator, value: 'Pear' },
      { action: 'notCount', locator: button.locator, value: '1' },
    ];
    const run = steps => runLocal({ ...input, steps: [...input.steps, ...steps] }, target, new AbortController().signal);
    expect((await run(checks.map((check, i) => ({ ...check, value: i === 2 ? '0' : 'Apple' })))).passed).toBe(true);
    for (const check of checks) {
      expect(await run([check]), check.action).toMatchObject({
        passed: false, failedStep: 4, cause: 'assertion did not match',
      });
    }
  });
});

test('page URL check follows Save and fails on a different path', async () => {
  await fixture(async ({ target }) => {
    const input = plan(target + '/demo');
    input.steps = [input.steps[1], { action: 'url', path: '/form' }];
    const run = () => runLocal(input, target, new AbortController().signal);
    expect(await run()).toMatchObject({ passed: true });
    input.steps[1].path = '/for';
    expect(await run()).toMatchObject({ passed: false, failedStep: 2, message: expect.stringContaining('URL path') });
  });
});

test('a scoped click changes only the named list item', async () => {
  await fixture(async ({ target }) => {
    const button = hasText => ({ by: 'role', role: 'button', name: '', container: { role: 'listitem', hasText } });
    const input = { title: 'Save Pear', url: target + '/rows', steps: [
      { action: 'click', locator: { ...button('Pear'), name: 'Save' } },
      { action: 'text', locator: button('Pear'), value: 'Saved' },
      { action: 'text', locator: button('Apple'), value: 'Save' },
    ] };
    const result = await runLocal(input, target, new AbortController().signal);
    expect(result.passed, result.message).toBe(true);
  });
});
