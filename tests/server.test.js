import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { chmod, stat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { trustedOrigin } from '../src/trusted-origin.js';
import { makeServer } from '../src/server.js';

// Use a fresh loopback port and approval store per test. Model calls stay disabled
// even when the process running the suite has real provider settings.
/**
 * @param {import('node:test').TestContext} t
 * @param {string} [target]
 * @param {{runner?: Parameters<typeof makeServer>[2], provider?: object, launch?: Parameters<typeof makeServer>[3], recordingsDir?: string, trusted?: string, agent?: boolean}} [options]
 */
async function workspace(t, target, { runner, provider, launch, recordingsDir, trusted, agent = false } = {}) {
  const previous = { ...process.env };
  delete process.env.CASEWRIGHT_GITHUB_REPO;
  delete process.env.COMPOSIO_API_KEY;
  delete process.env.CASEWRIGHT_COMPOSIO_USER_ID;
  delete process.env.MODEL_BASE_URL;
  delete process.env.CASEWRIGHT_AGENT_PROVIDER;
  if (agent) {
    process.env.CASEWRIGHT_AGENT_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'fake-agent-credential';
  }
  if (provider) {
    process.env.MODEL_BASE_URL = 'https://mock.example.test/v1';
    process.env.MODEL_NAME = 'mock';
    delete process.env.MODEL_API_KEY;
  }
  const outbound = t.mock.method(globalThis, 'fetch', provider ?? (() => {
    throw new Error('Unexpected fetch');
  }));
  t.after(() => {
    for (const key of ['CASEWRIGHT_AGENT_PROVIDER', 'OPENAI_API_KEY', 'MODEL_BASE_URL', 'MODEL_NAME', 'MODEL_API_KEY', 'CASEWRIGHT_GITHUB_REPO', 'COMPOSIO_API_KEY', 'CASEWRIGHT_COMPOSIO_USER_ID']) {
      if (key in previous) process.env[key] = previous[key];
      else delete process.env[key];
    }
    assert.equal(outbound.mock.callCount(), provider ? 1 : 0);
  });

  const server = makeServer(':memory:', target, runner, launch, recordingsDir, undefined, trusted).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  if (trusted) assert.equal(address.address, '127.0.0.1');
  const port = address.port;
  const origin = 'http://127.0.0.1:' + port;

  // node:http lets the Host header vary without changing the connection target.
  async function send(method, path, expected, body, overrides = {}) {
    const headers =
      method === 'POST'
        ? { origin, 'x-casewright': 'studio', 'content-type': 'application/json; charset=utf-8' }
        : {};
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) delete headers[key];
      else headers[key] = value;
    }
    const req = request({ hostname: '127.0.0.1', port, path, method, headers, agent: false });
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
    const [res] = await once(req, 'response');
    const text = await res.setEncoding('utf8').toArray();
    assert.equal(res.statusCode, expected, method + ' ' + path);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin');
    if (expected === 200 && (path === '/' || path === '/app.js')) return text.join('');
    assert.match(res.headers['content-type'], /^application\/json/);
    const result = JSON.parse(text.join(''));
    if (expected >= 400) assert.equal(typeof result.error, 'string');
    return result;
  }
  return {
    origin,
    get: (path, status = 200, headers) => send('GET', path, status, undefined, headers),
    post: (path, body, status = 200, headers) => send('POST', path, status, body, headers),
  };
}

test('server rejects incorrect host and missing or foreign request headers', async (t) => {
  const { get, post } = await workspace(t);
  await get('/api/info', 403, { host: 'other.example.test' });
  const body = { source: 'await page.goto("/demo");' };
  for (const headers of [
    { host: 'other.example.test' },
    { origin: 'https://other.example.test' },
    { origin: null },
    { 'x-casewright': null },
    { 'x-casewright': 'other' },
    { 'content-type': 'text/plain' },
  ])
    await post('/api/import', body, 403, headers);
  await post('/api/import', body);
});

test('info reports disabled planning, and drafting requires explicit consent', async (t) => {
  const { get, post } = await workspace(t);
  const info = await get('/api/info');
  assert.deepEqual(info.provider, { enabled: false, model: '', origin: '' });
  assert.ok(info.roles.includes('button'));
  const draft = { url: '/demo', requirement: 'Expect the Drivers list.' };
  await post('/api/draft', draft, 403);
  await post('/api/draft', { ...draft, consent: 'true' }, 403);
  const result = await post('/api/draft', { ...draft, consent: true }, 400);
  assert.match(result.error, /disabled/i);
});

test('reviewed imports use literal placeholders and never recover masked values', async (t) => {
  const { post } = await workspace(t);
  const source = `await page.goto('/demo');
    await page.getByLabel('Password', { exact: true }).fill('synthetic-only');
    await expect(page.getByRole('alert')).toBeVisible();`;
  const result = await post('/api/import', { source });
  assert.equal(result.url, '/demo');
  assert.deepEqual(
    result.steps.map((s) => s.action),
    ['fill', 'visible'],
  );
  assert.equal(result.steps[0].value, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(result), /synthetic-only/);
  const plan = { title: 'Review imported inputs', url: result.url, steps: result.steps };
  await post('/api/approve', { plan, reviewed: false }, 400);
  const approval = await post('/api/approve', { plan, reviewed: true });
  assert.match(approval.code, /\[REDACTED\]/);
  assert.doesNotMatch(approval.code, /synthetic-only/);
  await post('/api/import', { source: 'await page.evaluate("unsupported")' }, 400);
});

test('preview is separate from approval, and a token cannot authorize a changed plan', async (t) => {
  const { get, post } = await workspace(t);
  const plan = await get('/sample.json');
  const preview = await post('/api/preview', { plan });
  assert.match(preview.code, /toHaveCount\(0\)/);
  assert.ok(!Object.hasOwn(preview, 'token'));
  await post('/api/approve', { plan, reviewed: 'true' }, 400);
  const { code, token } = await post('/api/approve', { plan, reviewed: true });
  assert.equal(code, preview.code);
  assert.ok(typeof token === 'string' && token.length > 0);
  await post('/api/run', { plan }, 403);
  await post('/api/run', { plan, token: 'incorrect' }, 403);
  await post('/api/run', { plan: { ...plan, loginStatePath: 'playwright/.auth/user.json' }, token }, 403);
  const edited = structuredClone(plan);
  edited.steps.at(-1).value = '1';
  await post('/api/run', { plan: edited, token }, 403);

  plan.steps.at(-1).parameter = 'Matches';
  await post('/api/run', { plan, token }, 403);
  plan.rows = [{ name: 'Empty list', values: { Matches: '0' } }];
  const approval = await post('/api/approve', { plan, reviewed: true });
  plan.rows[0].values.Matches = '1';
  await post('/api/run', { plan, token: approval.token }, 403);
  plan.rows[0].name = 'person@example.org';
  await post('/api/approve', { plan, reviewed: true }, 400);
});

test('an approved external plan is exportable but cannot run on the server', async (t) => {
  const { get, post } = await workspace(t);
  const plan = { ...(await get('/sample.json')), url: 'https://qa.example.test/form' };
  const { code, token } = await post('/api/approve', { plan, reviewed: true });
  assert.ok(code.includes(plan.url));
  await post('/api/local', { plan, token, confirm: true }, 403);
  const result = await post('/api/run', { plan, token }, 403);
  assert.match(result.error, /bundled|demo/i);
});

test('invalid request bodies and unlisted paths fail without exposing source files', async (t) => {
  const { get, post } = await workspace(t);
  await get('/src/server.js', 404);
  await post('/api/invalid', {}, 404);
  await post('/api/import', '{', 400);
  await post('/api/import', [], 400);
  await post('/api/import', { source: 'x'.repeat(256 * 1024) }, 413);
  await get('/api/info');
});

test('comparison and revision require the exact approved demo and real comparison evidence', async (t) => {
  const { post } = await workspace(t);
  const plan = { title: 'Demo', url: '/demo', steps: [
    { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
  ] };
  const { token } = await post('/api/approve', { plan, reviewed: true });
  await post('/api/run', { plan, browser: 'firefox' }, 403);
  for (const path of ['/api/run', '/api/compare'])
    for (const browser of ['constructor', ['chromium'], null])
      await post(path, { plan, token, browser }, 400);
  for (const path of ['/api/run', '/api/compare'])
    for (const screenSize of ['constructor', ['mobile'], null, { width: 390 }])
      await post(path, { plan, token, screenSize }, 400);
  await post('/api/compare', { plan }, 403);
  await post('/api/compare', { plan: { ...plan, title: 'Edit' }, token }, 403);
  await post('/api/revise', { plan, token, consent: true, missed: true }, 403);
  const external = { ...plan, url: 'https://example.org/' };
  const approval = await post('/api/approve', { plan: external, reviewed: true });
  await post('/api/compare', { plan: external, token: approval.token }, 403);
});

test('project snapshots keep review metadata without persisting authority or arbitrary input', async t => {
  const { post, get } = await workspace(t);
  const plan = { title: 'Demo', url: '/demo', steps: [
    { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
  ] };
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const save = { plan, notes: '', requirement: 'List', token, report: 'private data' };
  await post('/api/projects/save', save, 403, { origin: null });
  await get('/api/projects/list', 404);
  const saved = await post('/api/projects/save', save);
  assert.equal(saved.review, 'Approved');
  const read = await post('/api/projects/read', { id: saved.id, revision: 1 });
  assert.deepEqual(read, saved);
  assert.ok(!('token' in read || 'report' in read));
  await post('/api/run', read, 403);
  const edited = await post('/api/projects/save', {
    ...save, id: saved.id, base: 1, plan: { ...plan, title: 'Edited' }, review: 'Approved',
  });
  assert.equal(edited.review, 'Draft');
});

test('changing a row invalidates both local approval and confirmation', async t => {
  const target = 'http://127.0.0.1:3100';
  const { post, get } = await workspace(t, target);
  const plan = { ...(await get('/sample.json')), url: target + '/form' };
  plan.steps[2].parameter = 'message';
  plan.rows = [{ name: 'Missing license', values: { message: 'Required' } }];
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const input = { plan, token, confirm: true };
  const confirmation = await post('/api/local-confirm', input);
  plan.rows[0].values.message = 'Edited';
  await post('/api/local-confirm', input, 403);
  await post('/api/local', { ...input, ...confirmation }, 403);
});

test('app execution requires configuration, an exact approved plan and separate confirmation', async t => {
  const target = 'http://127.0.0.1:3100';
  const { post, get } = await workspace(t, target);
  assert.equal((await get('/api/info')).target, target);
  const plan = { ...(await get('/sample.json')), url: target + '/form' };
  const { token } = await post('/api/approve', { plan, reviewed: true });
  await post('/api/local-confirm', { plan, token }, 403);
  await post('/api/local-confirm', { plan: { ...plan, title: 'Edited' }, token, confirm: true }, 403);
  const input = { plan, token, confirm: true };
  await post('/api/local', input, 403);
  const first = await post('/api/local-confirm', input);
  const second = await post('/api/local-confirm', input);
  assert.notEqual(first.confirmation, second.confirmation);
  for (const browser of ['firefox', 'webkit']) {
    await post('/api/local-confirm', { ...input, browser }, 400);
    const refused = await post('/api/local', { ...input, ...second, browser }, 400);
    assert.match(refused.error, /proxy, DNS and WebRTC/);
  }
  await post('/api/local', { ...input, ...first }, 403);
  await post('/api/local', { plan, token }, 403);
  await post('/api/local', { plan, token, confirm: 'true' }, 403);
  await post('/api/local', { plan, confirm: true }, 403);
  await post('/api/local', { plan: { ...plan, title: 'Changed' }, token, confirm: true }, 403);
  await post('/api/run', { plan, token, confirm: true }, 403);
  await post('/api/compare', { plan, token, confirm: true }, 403);
  await post('/api/cancel', { token }, 409);
  const other = { ...plan, url: target + '1/form' };
  const approved = await post('/api/approve', { plan: other, reviewed: true });
  await post('/api/local', { plan: other, token: approved.token, confirm: true }, 403);
});

test('each missed comparison grants one consented revision and no authority over the new plan', async t => {
  let healthy = true, faulty = true;
  const assertion = { action: 'count', locator: { by: 'role', role: 'listitem', name: '' }, value: '0' };
  const { get, post } = await workspace(t, undefined, {
    runner: async (_, base, bad) => ({ passed: bad ? faulty : healthy }),
    provider: () => Response.json({ choices: [{ message: { content: JSON.stringify({
      append: [assertion], questions: [], warnings: [],
    }) } }] }),
  });
  const plan = await get('/sample.json');
  plan.steps.pop();
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const body = { plan, token, consent: true, requirement: 'Keep the list empty.' };
  const compare = async outcome => {
    const result = await post('/api/compare', { plan, token });
    assert.equal(result.outcome, outcome);
  };
  await compare('missed');
  const denied = await post('/api/revise', { ...body, consent: false }, 403);
  assert.equal(denied.revisionConsumed, false);
  for (const requirement of ['', '   ', 'x'.repeat(4001)]) {
    const invalid = await post('/api/revise', { ...body, requirement }, 400);
    assert.match(invalid.error, /Enter a requirement/);
    assert.equal(invalid.revisionConsumed, false);
  }
  const draft = await post('/api/revise', body);
  assert.deepEqual(draft.plan, { ...plan, steps: [...plan.steps, assertion] });
  assert.ok(!('token' in draft));
  await post('/api/revise', body, 403);
  for (const path of ['/api/run', '/api/compare'])
    await post(path, { plan: draft.plan, token }, 403);
  await compare('missed');
  faulty = false;
  await compare('difference');
  await post('/api/revise', body, 403);
  faulty = true;
  await compare('missed');
  healthy = false;
  await compare('baseline');
  await post('/api/revise', body, 403);
});

test('a provider failure consumes one revision while a concurrent busy response consumes none', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { post, get } = await workspace(t, undefined, {
    runner: async () => ({ passed: true }),
    provider: async () => {
      started.resolve();
      await finish.promise;
      return new Response(null, { status: 503 });
    },
  });
  const plan = await get('/sample.json');
  plan.steps.pop();
  async function eligible() {
    const { token } = await post('/api/approve', { plan, reviewed: true });
    await post('/api/compare', { plan, token });
    return { plan, token, consent: true, requirement: 'Check the list.' };
  }
  const first = await eligible();
  const second = await eligible();
  const pending = post('/api/revise', first, 400);
  await started.promise;
  try {
    const busy = await post('/api/revise', second, 409);
    assert.equal(busy.revisionConsumed, false);
  } finally {
    finish.resolve();
  }
  assert.equal((await pending).revisionConsumed, true);
  assert.equal((await post('/api/revise', first, 403)).revisionConsumed, false);
  const invalid = await post('/api/revise', { ...second, requirement: '' }, 400);
  assert.match(invalid.error, /Enter a requirement/);
});

test('recording guards, exclusive launch, importer errors and recovery', async (t) => {
  const started = Promise.withResolvers();
  const child = new EventEmitter();
  let launches = 0;
  const { post } = await workspace(t, undefined, {
    launch(command, args, options) {
      launches++;
      const file = args[args.indexOf('-o') + 1];
      t.after(() => unlinkSync(file));
      started.resolve({ command, args, options, file });
      if (launches === 2) queueMicrotask(() => child.emit('close', 1));
      if (launches === 3) {
        writeFileSync(file, "await page.goto('/demo');");
        queueMicrotask(() => child.emit('close', 0));
      }
      return child;
    },
  });
  const body = { url: '/demo' };
  process.env.MODEL_API_KEY = 'synthetic';
  process.env.OPENAI_API_KEY = 'synthetic-agent-key';
  const route = '/api/record';
  await post(route, body, 403, { origin: 'https://other.test' });
  await post(route, body, 403, { 'x-casewright': null });
  await post(route, { ...body, path: 'examples/recording.txt' }, 400);
  for (const url of ['https://user:pass@example.test', 'file:///tmp', 'https://example.test/?q=1', 'https://example.test/#x'])
    await post(route, { url }, 400);
  assert.equal(launches, 0);
  const pending = post(route, body, 400);
  const { command, args, options, file } = await started.promise;
  assert.equal(command, process.execPath);
  assert.deepEqual(args.slice(1, -1), ['codegen', '--target=playwright-test', '-o', file]);
  assert.match(args.at(-1), /^http:\/\/127\.0\.0\.1:\d+\/demo$/);
  assert.equal(options.env.MODEL_API_KEY, undefined);
  assert.equal(options.env.OPENAI_API_KEY, undefined);
  assert.equal(options.shell, false);
  assert.match((await post(route, body, 409)).error, /already in progress/);
  writeFileSync(file, "await page.goto('/demo');\nawait page.locator('x').click();");
  // A different file at the same path must never become the imported source.
  renameSync(file, file + '.original');
  t.after(() => unlinkSync(file + '.original'));
  writeFileSync(file, "await page.goto('/demo');");
  child.emit('close', 0);
  assert.match((await pending).error, /Line 2/);
  assert.match((await post(route, body, 400)).error, /recording failed/);
  assert.equal((await post(route, body)).url, '/demo');
});

test('folder picker requires approval and lists only real directories without authorizing a save', async t => {
  const { get, post } = await workspace(t);
  const folder = await temporaryFolder(t);
  const plan = await get('/sample.json');
  await post('/api/folders', { plan, folder }, 403);
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const request = { plan, token, folder };
  const child = join(folder, 'My project');
  await mkdir(child);
  writeFileSync(join(folder, 'file'), '');
  await symlink(child, join(folder, 'link'));
  const listing = await post('/api/folders', request);
  assert.deepEqual(listing.children, [{ name: 'My project', path: child }]);
  assert.equal((await post('/api/folders', { ...request, folder: child })).parent, folder);
  await post('/api/folders', { ...request, folder: join(folder, 'link') }, 400);
  await post('/api/folders', { ...request, folder: child + '/..' }, 400);
  await post('/api/save-spec', { ...request, confirm: true }, 403);
  assert.deepEqual(await readdir(child), []);
});

test('only the matching recording can be cancelled and a stuck recorder is forced closed', async (t) => {
  const started = Promise.withResolvers();
  /** @type {EventEmitter & {kill?: (signal: string) => void}} */
  const child = new EventEmitter();
  const signals = [];
  child.kill = (signal) => {
    signals.push(signal);
    if (signal === 'SIGKILL') child.emit('close', null, signal);
  };
  const { post } = await workspace(t, undefined, {
    launch(_, args) {
      const file = args[args.indexOf('-o') + 1];
      t.after(() => unlinkSync(file));
      started.resolve();
      return child;
    },
  });
  const id = crypto.randomUUID();
  const pending = post('/api/record', { url: '/demo', id });
  await started.promise;
  const cancel = '/api/record/cancel';
  await post(cancel, { id }, 403, { origin: 'https://other.test' });
  await post(cancel, { id: crypto.randomUUID() }, 409);
  assert.deepEqual(signals, []);
  await post(cancel, { id });
  await post('/api/record', { url: '/demo' }, 409);
  assert.deepEqual(await pending, { cancelled: true });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  await post(cancel, { id }, 409);
});

test('spec saves require matching approval and a one-use destination confirmation', async (t) => {
  const { get, post, origin } = await workspace(t);
  const folder = await temporaryFolder(t);
  const plan = { ...await get('/sample.json'), title: '../../Example' };
  const path = join(folder, 'tests', 'example.spec.ts');
  await post('/api/spec-path', { plan, folder }, 403);
  await post('/api/save-spec', { plan, confirm: true }, 403);
  const { token, code } = await post('/api/approve', { plan, reviewed: true });
  const request = { plan, token, folder };
  await post('/api/spec-path', { ...request, folder: folder + '/../' }, 400);
  const review = await post('/api/spec-path', request);
  assert.equal(review.path, path);
  assert.equal(review.createProject, true);
  const save = { plan, token, confirmation: review.confirmation, confirm: true, createProject: true };
  await post('/api/save-spec', { ...save, browsers: ['chromium; echo unsafe'] }, 400);
  await post('/api/save-spec', { ...save, createProject: false }, 403);
  await post('/api/save-spec', { ...save, plan: { ...plan, title: 'Edited' } }, 403);
  await post('/api/save-spec', { ...save, confirm: false }, 403);
  await post('/api/save-spec', { ...save, confirmation: 'wrong' }, 403);
  assert.deepEqual(await readdir(folder), []);
  await post('/api/save-spec', { ...save, code: 'untrusted' });
  assert.equal(await readFile(path, 'utf8'), code);
  assert.deepEqual((await readdir(folder)).sort(), ['package.json', 'playwright.config.ts', 'tests']);
  const pkg = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'playwright test');
  assert.ok(pkg.devDependencies['@playwright/test']);
  const config = await readFile(join(folder, 'playwright.config.ts'), 'utf8');
  assert.equal(config, review.options[0].config);
  assert.doesNotMatch(config, /projects/);
  assert.match(config, /testDir: '.\/tests'/);
  assert.ok(config.includes(`baseURL: ${JSON.stringify(origin)}`));
  await post('/api/save-spec', save, 403);
  writeFileSync(path, 'preserve');
  const next = await post('/api/spec-path', request);
  await post('/api/save-spec', { ...save, confirmation: next.confirmation }, 409);
  assert.equal(await readFile(path, 'utf8'), 'preserve');
  assert.match(next.diff, /-preserve/);
  const replace = { ...save, confirmation: next.confirmation, replace: true };
  writeFileSync(path, 'external edit');
  await post('/api/save-spec', replace, 409);
  assert.equal(await readFile(path, 'utf8'), 'external edit');
  await post('/api/save-spec', replace, 403);
  const fresh = await post('/api/spec-path', request);
  await post('/api/save-spec', { ...replace, confirmation: fresh.confirmation, code: 'untrusted' });
  assert.equal(await readFile(path, 'utf8'), code);
  writeFileSync(path, 'ghp_syntheticTestValue');
  await post('/api/spec-path', request, 400);
  const sensitive = { ...plan, title: 'ghp_syntheticTestValue' };
  const approval = await post('/api/approve', { plan: sensitive, reviewed: true });
  await post('/api/spec-path', { plan: sensitive, token: approval.token, folder }, 400);
});

async function temporaryFolder(t) {
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'studio-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test('Git initialization requires an eligible, unchanged project creation review', async (t) => {
  const { get, post } = await workspace(t);
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const folder = await temporaryFolder(t);
  const request = { plan, token, folder };
  const review = await post('/api/spec-path', request);
  assert.equal(review.canInitGit, true);
  const save = { plan, token, confirmation: review.confirmation, confirm: true, createProject: true, initGit: true };
  await post('/api/save-spec', { ...save, confirm: false }, 403);
  assert.deepEqual(await readdir(folder), []);

  const git = join(folder, '.git');
  await mkdir(git);
  const config = '[remote "origin"]\n  url = example\n';
  writeFileSync(join(git, 'config'), config);
  await post('/api/save-spec', save, 409);
  assert.deepEqual(await readdir(folder), ['.git']);
  const next = await post('/api/spec-path', request);
  assert.equal(next.canInitGit, false);
  await post('/api/save-spec', { ...save, confirmation: next.confirmation }, 403);
  await post('/api/save-spec', { ...save, confirmation: next.confirmation, initGit: false });
  assert.deepEqual(await readdir(git), ['config']);
  assert.equal(await readFile(join(git, 'config'), 'utf8'), config);

  const nested = join(folder, 'nested');
  await mkdir(nested);
  assert.equal((await post('/api/spec-path', { ...request, folder: nested })).canInitGit, false);
});

test('declining Git leaves no repository and subsequent spec saves cannot initialize one', async (t) => {
  const { get, post } = await workspace(t);
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const folder = await temporaryFolder(t);
  const request = { plan, token, folder };
  const { confirmation } = await post('/api/spec-path', request);
  const saved = await post('/api/save-spec', { plan, token, confirmation, confirm: true, createProject: true, initGit: false });
  assert.equal(saved.commit, undefined);
  const next = await post('/api/spec-path', request);
  assert.equal(next.canInitGit, false);
  await post('/api/save-spec', { plan, token, confirmation: next.confirmation, confirm: true, replace: true, initGit: true }, 403);
  assert.ok(!(await readdir(folder)).includes('.git'));
});

test('spec saves refuse symlink files and swapped directories', async (t) => {
  const { get, post } = await workspace(t);
  const root = await temporaryFolder(t);
  const folder = join(root, 'chosen');
  const outside = join(root, 'outside');
  await mkdir(folder);
  await mkdir(outside);
  await mkdir(join(folder, 'tests'));
  writeFileSync(join(folder, 'playwright.config.js'), 'throw new Error()');
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const request = { plan, token, folder };
  const first = await post('/api/spec-path', request);
  await symlink(join(outside, 'missing'), first.path);
  await post('/api/save-spec', { ...request, confirmation: first.confirmation, confirm: true }, 409);
  await post('/api/spec-path', request, 400);
  await rm(first.path);
  writeFileSync(first.path, 'original');
  const replacement = await post('/api/spec-path', request);
  await rm(first.path);
  await symlink(join(outside, 'missing'), first.path);
  await post('/api/save-spec', { ...request, confirmation: replacement.confirmation, confirm: true, replace: true }, 400);
  assert.deepEqual(await readdir(join(folder, 'tests')), [basename(first.path)]);
  await rm(first.path);
  const second = await post('/api/spec-path', request);
  renameSync(folder, join(root, 'original'));
  await symlink(outside, folder);
  await post('/api/spec-path', request, 400);
  await post('/api/save-spec', { ...request, confirmation: second.confirmation, confirm: true }, 400);
  assert.deepEqual(await readdir(outside), []);
});

test('request management requires workspace headers and stays local', async t => {
  const { post } = await workspace(t);
  const body = { text: 'test the invoice approval flow' };
  await post('/api/requests', body, 403, { origin: 'https://other.example.test' });
  await post('/api/requests', body, 403, { 'x-casewright': null });
  await post('/api/requests', { text: '  ' }, 400);
  assert.deepEqual(await post('/api/requests', body), { received: true, matches: [] });
  await post('/api/requests/list', {}, 403, { origin: 'https://other.example.test' });
  const { requests: [saved] } = await post('/api/requests/list', {});
  assert.equal(saved.body, body.text);
  await post('/api/requests/delete', saved, 403, { 'x-casewright': null });
  assert.deepEqual(await post('/api/requests/delete', saved), { deleted: true });
  assert.deepEqual(await post('/api/requests/list', {}), { requests: [] });
});

test('confidence counts only completed runs under the saved approval', async t => {
  let healthyPasses = true;
  const { get, post } = await workspace(t, undefined, {
    runner: async (_, base, faulty) => ({ passed: !faulty && healthyPasses }),
  });
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const body = { plan, token };
  await post('/api/compare', body);
  const saved = await post('/api/knowledge/save', { ...body, runs: { clean: 99, failures: 0 } });
  const counts = async () => (await post('/api/knowledge/read', saved)).runs;
  assert.deepEqual(await counts(), { clean: 1, failures: 0, expectedFaultyFailures: 1 });
  await post('/api/compare', body);
  assert.deepEqual(await counts(), { clean: 2, failures: 0, expectedFaultyFailures: 2 });
  healthyPasses = false;
  await post('/api/compare', body);
  assert.deepEqual(await counts(), { clean: 2, failures: 2, expectedFaultyFailures: 2 });
  const other = await post('/api/approve', { plan, reviewed: true });
  await post('/api/compare', { plan, token: other.token, ...saved });
  assert.deepEqual(await counts(), { clean: 2, failures: 2, expectedFaultyFailures: 2 });
});

test('a completed healthy failure counts even if the faulty run is interrupted', async t => {
  const { get, post } = await workspace(t, undefined, {
    runner: async (_, base, faulty) => {
      if (faulty) throw new Error('Interrupted');
      return { passed: false };
    },
  });
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const saved = await post('/api/knowledge/save', { plan, token });
  await post('/api/compare', { plan, token }, 400);
  const { runs } = await post('/api/knowledge/read', saved);
  assert.deepEqual(runs, { clean: 0, failures: 1, expectedFaultyFailures: 0 });
});

test('reviewed summaries match requests locally without changing the approved spec', async t => {
  const { get, post } = await workspace(t);
  const plan = await get('/sample.json');
  const save = '/api/knowledge/save';
  const search = async text => (await post('/api/requests', { text })).matches;
  await post(save, { plan, summary: 'Reconcile invoices' }, 403);
  const { token, code } = await post('/api/approve', { plan, reviewed: true });
  for (const summary of [null, {}, 'x'.repeat(281), 'Use token=abc', 'Notify qa@example.com', 'Call (555) 555-0100'])
    await post(save, { plan, token, summary }, 400);
  assert.deepEqual(await post('/api/knowledge/list', {}), []);
  const first = await post(save, { plan, token, summary: '  Reconcile invoices  ' });
  assert.deepEqual(await search('INVOICES'), [{ ...first, title: plan.title }]);
  const approval = await post('/api/approve', { plan, reviewed: true });
  const next = await post(save, { plan, token: approval.token, id: first.id, summary: 'Track shipments' });
  assert.deepEqual(await search('invoices'), []);
  assert.deepEqual(await search('shipments'), [{ ...next, title: plan.title }]);
  const old = await post('/api/knowledge/read', first);
  assert.equal(old.summary, 'Reconcile invoices');
  assert.deepEqual(old.plan, plan);
  assert.equal(old.spec.code, code);
  assert.deepEqual(old.spec, (await post('/api/knowledge/read', next)).spec);
});

test('knowledge versions require fresh matching approval and exclude sensitive data', async t => {
  const { get, post } = await workspace(t);
  const plan = await get('/sample.json');
  const save = '/api/knowledge/save';
  const approve = plan => post('/api/approve', { plan, reviewed: true });
  await post(save, { plan, reviewed: true }, 403);
  const { token, code } = await approve(plan);
  const edited = { ...plan, title: 'Updated' };
  await post(save, { plan: edited, token }, 403);
  const unsafe = { ...plan, title: 'token=abc' };
  await post(save, { plan: unsafe, token: (await approve(unsafe)).token }, 400);
  assert.deepEqual(await post('/api/knowledge/list', {}), []);
  const first = await post(save, { plan, token, spec: 'untrusted' });
  await post(save, { plan, token, id: first.id }, 409);
  const next = await post(save, { plan: edited, id: first.id, token: (await approve(edited)).token });
  assert.deepEqual(next, { id: first.id, version: 2 });
  const old = await post('/api/knowledge/read', first);
  assert.deepEqual(old.plan, plan);
  assert.deepEqual(old.expectedOutcome, plan.steps.slice(1));
  assert.equal(old.spec.code, code);
  assert.notEqual(old.spec.revision, (await post('/api/knowledge/read', next)).spec.revision);
});

test('project review preserves manifests and detects existing projects without executing them', async t => {
  const { get, post } = await workspace(t);
  const plan = await get('/sample.json');
  const { token, code } = await post('/api/approve', { plan, reviewed: true });
  for (const kind of ['package', 'config', 'unrelated']) {
    const folder = await temporaryFolder(t);
    const manifest = kind === 'package' ? '{"dependencies":{"@playwright/test":"*"}}' : '{"private":true}';
    writeFileSync(join(folder, 'package.json'), manifest);
    if (kind === 'config') writeFileSync(join(folder, 'playwright.config.mjs'), 'throw new Error()');
    const review = await post('/api/spec-path', { plan, token, folder });
    assert.equal(review.createProject, kind === 'unrelated');
    if (kind === 'config') assert.equal(review.options, undefined);
    assert.deepEqual(review.files, kind === 'unrelated' ? ['playwright.config.ts'] : []);
    await post('/api/save-spec', { plan, token, confirm: true, confirmation: review.confirmation, createProject: review.createProject });
    assert.equal(await readFile(review.path, 'utf8'), code);
    assert.equal(await readFile(join(folder, 'package.json'), 'utf8'), manifest);
    if (kind === 'config') assert.equal(await readFile(join(folder, 'playwright.config.mjs'), 'utf8'), 'throw new Error()');
    assert.equal((await readdir(folder)).includes('playwright.config.ts'), kind === 'unrelated');
  }
});

test('workflow creation requires an available reviewed path and explicit confirmation', async t => {
  const { get, post } = await workspace(t);
  const folder = await temporaryFolder(t);
  const outside = await temporaryFolder(t);
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const review = () => post('/api/spec-path', { plan, token, folder });
  const save = { plan, token, confirm: true, createProject: true, addWorkflow: true };
  const { workflow, confirmation } = await review();
  assert.equal(workflow.path, '.github/workflows/playwright.yml');
  assert.match(workflow.contents, /npm install.*npx playwright install --with-deps chromium.*npx playwright test/s);
  await post('/api/save-spec', { ...save, confirmation, confirm: false }, 403);
  assert.deepEqual(await readdir(folder), []);
  await mkdir(join(folder, '.github'));
  const parent = join(folder, '.github', 'workflows');
  await symlink(outside, parent);
  await post('/api/save-spec', { ...save, confirmation }, 409);
  assert.deepEqual(await readdir(outside), []);
  assert.equal((await review()).workflow, null);
  unlinkSync(parent);
  await mkdir(parent);
  const next = await review();
  const path = join(folder, workflow.path);
  writeFileSync(path, 'preserve');
  await post('/api/save-spec', { ...save, confirmation: next.confirmation }, 409);
  const occupied = await review();
  assert.equal(occupied.workflow, null);
  await post('/api/save-spec', { ...save, confirmation: occupied.confirmation }, 403);
  await post('/api/save-spec', { ...save, confirmation: occupied.confirmation, addWorkflow: false });
  assert.equal(await readFile(path, 'utf8'), 'preserve');
});

test('project creation refuses changes after review and symlinked tests directories', async t => {
  const { get, post } = await workspace(t);
  const folder = await temporaryFolder(t);
  const outside = await temporaryFolder(t);
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const request = { plan, token, folder };
  const { confirmation } = await post('/api/spec-path', request);
  writeFileSync(join(folder, 'package.json'), '{}');
  await post('/api/save-spec', { plan, token, confirmation, confirm: true, createProject: true }, 409);
  assert.deepEqual(await readdir(folder), ['package.json']);
  const next = await post('/api/spec-path', request);
  await symlink(outside, join(folder, 'tests'));
  await post('/api/save-spec', { plan, token, confirmation: next.confirmation, confirm: true, createProject: true }, 400);
  await post('/api/spec-path', request, 400);
  assert.deepEqual(await readdir(outside), []);
});

test('raw recording management requires confirmation and excludes links and unrelated files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const recordingsDir = join(root, 'recordings');
  const { get, post } = await workspace(t, undefined, { recordingsDir });
  const list = () => post('/api/recordings/list', {});
  assert.deepEqual(await list(), []);
  await mkdir(recordingsDir);
  const name = 'recording-12345678.ts';
  const link = 'recording-abcdef00.ts';
  writeFileSync(join(recordingsDir, name), 'private');
  writeFileSync(join(recordingsDir, 'other.ts'), 'keep');
  await symlink(join(recordingsDir, 'other.ts'), join(recordingsDir, link));
  assert.deepEqual(await list(), [name]);
  const route = '/api/recordings/delete';
  await post(route, { name }, 400);
  await post(route, { name, confirm: 'true' }, 400);
  await post(route, { name, confirm: true }, 403, { origin: null });
  for (const invalid of [link, 'other.ts', '../' + name, [name]])
    await post(route, { name: invalid, confirm: true }, 400);
  assert.equal(await readFile(join(recordingsDir, name), 'utf8'), 'private');
  const plan = await get('/sample.json');
  const saved = await post('/api/projects/save', { plan, notes: '', requirement: 'Demo' });
  await post(route, { name, confirm: true });
  assert.deepEqual(await post('/api/projects/read', { id: saved.id, revision: 1 }), saved);
  assert.equal(await readFile(join(recordingsDir, link), 'utf8'), 'keep');
});

test('mock agent needs a consented missed comparison and cannot authorize its draft', async t => {
  const { get, post } = await workspace(t, undefined, { runner: async () => ({ passed: true }) });
  const sample = await get('/sample.json');
  const plan = { ...sample, steps: sample.steps.slice(0, -1) };
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const body = { plan, token, consent: true };
  await post('/api/agent', body, 403);
  await post('/api/compare', body);
  await post('/api/agent', { ...body, consent: false }, 403);
  const draft = await post('/api/agent', body);
  const id = draft.recordId;
  assert.deepEqual(draft, { status: 'draft', plan: sample, recordId: id });
  const records = async () => (await post('/api/agent-history', {})).records;
  const [record] = await records();
  assert.ok(Date.parse(record.created));
  assert.deepEqual(await records(), [{ id, created: record.created, provider: 'mock', kind: 'check',
    proposal: { operation: 'appendEmptyDriverCheck' }, accepted: true, decision: 'pending' }]);
  await post('/api/agent-history/decision', { id, decision: 'approved' }, 400);
  await post('/api/agent-history/decision', { id, decision: 'added' });
  await post('/api/approve', { plan, reviewed: true, recordId: id });
  assert.equal((await records())[0].decision, 'added');
  await post('/api/agent', body, 403);
  for (const path of ['/api/run', '/api/compare', '/api/save-spec']) {
    await post(path, { plan: draft.plan }, 403);
    await post(path, { plan: draft.plan, token }, 403);
  }
  const approved = await post('/api/approve', { plan: draft.plan, reviewed: true, recordId: id });
  assert.equal((await records())[0].decision, 'approved');
  await post('/api/agent-history/delete', { id });
  assert.deepEqual(await records(), []);
  await post('/api/compare', { plan: draft.plan, token: approved.token });
});

test('batch saves bind current approved heads and preflight every path before setup', async t => {
  const { get, post } = await workspace(t);
  const folder = await temporaryFolder(t);
  const sample = await get('/sample.json');
  const first = { ...sample, title: 'First' };
  const second = { ...sample, title: 'Second' };
  const project = { plan: first, notes: '', requirement: '' };
  const { token } = await post('/api/approve', { plan: first, reviewed: true });
  const { id } = await post('/api/projects/save', { ...project, token });
  await post('/api/projects/save', { ...project, plan: second, token });
  const approved = await post('/api/approve', { plan: second, reviewed: true });
  await post('/api/knowledge/save', { plan: second, token: approved.token });
  const workflows = await post('/api/save-choices', {});
  assert.deepEqual(workflows.map(w => w.title), ['First', 'Second']);
  const request = { workflows, folder };
  await post('/api/spec-path', { ...request, folder: folder + '/../' }, 400);
  await post('/api/spec-path', { ...request, workflows: [workflows[0], workflows[0]] }, 400);
  await mkdir(join(folder, 'tests'));
  const review = await post('/api/spec-path', request);
  assert.deepEqual(review.paths, ['first', 'second'].map(name => join(folder, 'tests', name + '.spec.ts')));
  const save = { workflows, confirmation: review.confirmation, confirm: true, createProject: true };
  await post('/api/save-spec', { ...save, confirm: false }, 403);
  await post('/api/save-spec', { ...save, workflows: workflows.slice(1) }, 403);
  writeFileSync(review.paths[1], '// existing');
  await post('/api/save-spec', save, 409);
  assert.deepEqual(await readdir(folder), ['tests']);
  assert.deepEqual(await readdir(join(folder, 'tests')), ['second.spec.ts']);
  assert.equal(await readFile(review.paths[1], 'utf8'), '// existing');
  const conflict = await post('/api/spec-path', request);
  assert.deepEqual(conflict.conflicts, [false, true]);
  assert.equal(conflict.confirmation, undefined);
  unlinkSync(review.paths[1]);
  await symlink(folder, review.paths[1]);
  await post('/api/spec-path', request, 400);
  unlinkSync(review.paths[1]);
  const repo = await temporaryFolder(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trimEnd();
  git('init', '-q', '--template=');
  git('config', 'user.name', 'Reviewer');
  git('config', 'user.email', 'reviewer@example.test');
  writeFileSync(join(repo, 'playwright.config.ts'), '// existing');
  git('add', 'playwright.config.ts');
  git('commit', '-qm', 'Initial');
  writeFileSync(join(repo, 'playwright.config.ts'), '// unrelated edit');
  const batch = await post('/api/spec-path', { workflows, folder: repo });
  const { commit } = await post('/api/save-spec', { ...save, confirmation: batch.confirmation });
  assert.deepEqual(commit.files, ['tests/first.spec.ts', 'tests/second.spec.ts']);
  await post('/api/commit-specs', { confirmation: commit.confirmation, confirm: true });
  assert.deepEqual(git('diff', '--name-only', 'HEAD^', 'HEAD').split('\n'), commit.files);
  assert.equal(git('status', '--porcelain'), ' M playwright.config.ts');

  const next = await post('/api/spec-path', request);
  await post('/api/projects/save', { ...project, id, base: 1, plan: second, token });
  await post('/api/save-spec', { ...save, confirmation: next.confirmation }, 409);
  assert.deepEqual(await readdir(join(folder, 'tests')), []);
  assert.deepEqual(await post('/api/save-choices', {}), workflows.slice(1));
});

test('a separate one-use confirmation commits only saved bytes and preserves the index', async t => {
  const { get, post } = await workspace(t);
  const folder = await temporaryFolder(t);
  const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trimEnd();
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  async function save() {
    const review = await post('/api/spec-path', { plan, token, folder });
    return post('/api/save-spec', { plan, token, confirm: true, confirmation: review.confirmation,
      createProject: review.createProject, initGit: review.canInitGit, replace: Boolean(review.diff) });
  }
  const { path, commit } = await save();
  const spec = 'tests/' + basename(path);
  assert.deepEqual(commit.files, ['package.json', 'playwright.config.ts', spec]);
  git('config', 'user.name', 'Reviewer');
  git('config', 'user.email', 'reviewer@example.test');
  git('remote', 'add', 'origin', 'https://example.invalid/test');
  const config = await readFile(join(folder, '.git/config'), 'utf8');
  writeFileSync(join(folder, 'other'), 'staged');
  git('add', 'other');
  writeFileSync(join(folder, 'other'), 'unstaged');
  writeFileSync(join(folder, 'extra'), 'untracked');
  const endpoint = '/api/commit-specs';
  await post(endpoint, { confirmation: commit.confirmation }, 403);
  assert.equal(git('branch'), '');
  const confirm = { confirmation: commit.confirmation, confirm: true, files: ['extra'], message: 'forged' };
  const { sha } = await post(endpoint, confirm);
  assert.equal(git('rev-parse', 'HEAD'), sha);
  assert.equal(git('log', '-1', '--format=%s'), commit.message);
  assert.deepEqual(git('ls-tree', '-r', '--name-only', 'HEAD').split('\n'), commit.files);
  assert.equal(git('show', ':other'), 'staged');
  assert.equal(git('status', '--porcelain'), 'AM other\n?? extra');
  assert.equal(await readFile(join(folder, '.git/config'), 'utf8'), config);
  await post(endpoint, confirm, 403);

  assert.equal((await save()).commit, undefined);
  writeFileSync(path, 'different baseline');
  git('commit', '--only', '-qm', 'Change baseline', '--', spec);
  const baseline = git('rev-parse', 'HEAD');
  const next = await save();
  assert.deepEqual(next.commit.files, [spec]);
  writeFileSync(path, 'changed after review');
  await post(endpoint, { confirmation: next.commit.confirmation, confirm: true }, 409);
  assert.equal(git('rev-parse', 'HEAD'), baseline);
  assert.equal(git('show', ':other'), 'staged');
});

test('ranking sends only consented checks from the approved comparison and the requirement', async t => {
  /** @type {{role: string, content: string}[]} */
  let messages;
  const { get, post } = await workspace(t, undefined, {
    runner: async () => ({ passed: true, stepChanges: [{
      step: 1, changes: [{ kind: 'alert', index: 0, name: '', after: 'Enter a license number' }],
      listCounts: [{ name: 'Drivers', count: 0 }],
    }] }),
    provider: (_, options) => {
      messages = JSON.parse(options.body).messages;
      return Response.json({ choices: [{ message: { content: '{"indexes":[1]}' } }] });
    },
  });
  const plan = await get('/sample.json');
  plan.steps.length = 2;
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const { suggestions } = await post('/api/compare', { plan, token });
  assert.equal(suggestions.length, 2);
  const requirement = 'Keep the list empty.';
  const body = { plan, token, requirement, suggestions, consent: true };
  await post('/api/rank', { ...body, consent: false }, 403);
  await post('/api/rank', { ...body, suggestions: suggestions.slice(1) }, 403);
  await post('/api/rank', { ...body, requirement: 'password=example' }, 400);
  assert.equal(messages, undefined);
  assert.deepEqual(await post('/api/rank', body), { ranked: true, suggestions: [suggestions[1]] });
  assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
  assert.deepEqual(JSON.parse(messages[1].content), { requirement, suggestions });
  plan.steps.push(suggestions[1].assertion);
  await post('/api/run', { plan, token }, 403);
});

test('picker rejects destinations outside the configured app and the exact demo', async t => {
  const target = 'http://127.0.0.1:5123';
  const { post, origin } = await workspace(t, target);
  for (const url of ['/demo/other', origin, 'https://example.com', target + '4/', target + '/?key=abc',
    target + '/token/value', 'http://user@127.0.0.1:5123/'])
    await post('/api/picker', { url }, 400);
});

test('picker verifies local labels, excludes secrets and blocks redirects', async t => {
  const visited = [];
  const app = createServer((req, res) => {
    visited.push(req.url);
    if (req.url === '/redirect') return res.writeHead(302, { Location: '/blocked' }).end();
    res.setHeader('Content-Type', 'text/html');
    res.end(`<label>City<input style="position:absolute;top:60px;left:0" value="private"></label>
      <span style="position:absolute;top:100px;left:0">ghp_privateCredential</span>`);
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const origin = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (app.address()).port;
  const { post } = await workspace(t, origin);
  await post('/api/picker', { url: origin + '/redirect' }, 400);
  assert.ok(!visited.includes('/blocked'));
  async function pick(y) {
    const { id } = await post('/api/picker', { url: origin + '/form' });
    return (await post('/api/picker/finish', { id, x: 10, y })).locator;
  }
  assert.deepEqual(await pick(68), { by: 'role', role: 'textbox', name: 'City' });
  assert.equal(await pick(108), null);
});

test('picker uses original text and accessible names for common controls', async t => {
  const app = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<style>
      body { margin: 0; text-transform: uppercase }
      button, input, select { display: block; height: 40px; width: 200px; text-transform: inherit }
    </style>
    <button>Save <span hidden>unused</span>item</button>
    <input type="submit" value="Send form">
    <input placeholder="Search here" value="private">
    <button><img alt="Close"></button>
    <label style="position:absolute;left:250px" for="city">City</label>
    <select id="city"><option>London</option></select>
    <input><select></select>`);
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (app.address()).port;
  const { post } = await workspace(t, url);
  const results = [];
  for (const y of [20, 60, 100, 140, 180]) {
    const { id } = await post('/api/picker', { url });
    results.push((await post('/api/picker/finish', { id, x: 100, y })).locator);
  }
  assert.deepEqual(results, [
    { by: 'role', role: 'button', name: 'Save item' },
    { by: 'role', role: 'button', name: 'Send form' },
    { by: 'role', role: 'textbox', name: 'Search here' },
    { by: 'role', role: 'button', name: 'Close' },
    { by: 'role', role: 'combobox', name: 'City' },
  ]);
});

test('replay requires the current approval, exact destination and an existing step', async t => {
  const { get, post, origin } = await workspace(t, 'http://127.0.0.1:3000');
  const plan = await get('/sample.json');
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const input = { plan, token, before: 2, confirm: true, destination: origin + '/demo', id: crypto.randomUUID() };
  await post('/api/replay', input, 403);
  const { confirmation } = await post('/api/replay-confirm', input);
  await post('/api/replay', { ...input, confirmation, before: 3 }, 403);
  await post('/api/replay', { ...input, confirmation, id: crypto.randomUUID() }, 403);
  await post('/api/replay', { ...input, token: undefined }, 403);
  await post('/api/replay', { ...input, plan: { ...plan, title: 'Changed' } }, 403);
  await post('/api/replay', { ...input, confirm: false }, 403);
  await post('/api/replay', { ...input, destination: origin }, 403);
  for (const before of [0, 1.5, '2', 6]) await post('/api/replay', { ...input, before }, 400);
  for (const url of [origin + '/api/info', 'https://example.test/', 'http://127.0.0.1:3001/']) {
    const other = { ...plan, url };
    const approval = await post('/api/approve', { plan: other, reviewed: true });
    const result = await post('/api/replay', {
      ...input, token: approval.token, plan: other, destination: url,
    }, 400);
    assert.match(result.error, /configured local application/);
  }
});

test('only valid, non-sensitive proposals enter the approval inbox in order', async t => {
  const { post, get } = await workspace(t);
  const plan = await get('/sample.json');
  const offer = '/api/proposals';
  const take = '/api/proposals/take';
  for (const headers of [{ host: 'other.example.test' }, { origin: null }, { 'x-casewright': null }]) {
    await post(offer, { plan }, 403, headers);
  }
  await post(offer, { plan, reviewed: true }, 400);
  await post(offer, { plan: { ...plan, steps: [] } }, 400);
  assert.deepEqual(await post(take, {}), { pending: 0 });
  const first = await post(offer, { plan }, 202);
  assert.equal(first.queued, true);
  await post(offer, { plan: { ...plan, title: 'token=abc' } }, 400);
  const nextPlan = { ...plan, title: 'Second draft' };
  const second = await post(offer, { plan: nextPlan }, 202);
  assert.notEqual(second.id, first.id);
  await post(take, {}, 403, { host: 'other.example.test' });
  await post(take, {}, 403, { 'x-casewright': null });
  assert.deepEqual(await post(take, {}), { plan, id: first.id, pending: 1 });
  assert.deepEqual(await post(take, {}), { plan: nextPlan, id: second.id, pending: 0 });
  assert.deepEqual(await post(take, {}), { pending: 0 });
});

test('only a reviewed capture from an approved run becomes a baseline', async t => {
  const { post } = await workspace(t);
  const plan = { title: 'Drivers', url: '/demo', steps: [{ action: 'screenshot', value: 'drivers.png' }] };
  await post('/api/run', { plan }, 403);
  const { code, token } = await post('/api/approve', { plan, reviewed: true });
  assert.ok(code.includes('expect(page).toHaveScreenshot("drivers.png")'));
  for (const route of ['/api/run', '/api/compare']) {
    const { error } = await post(route, { plan, token, faulty: true }, 400);
    assert.match(error, /Run Healthy first/);
  }
  const run = () => post('/api/run', { plan, token });
  const decision = (id, action, confirm, status) =>
    post('/api/baseline', { plan, token, id, action, confirm }, status);
  const first = await run();
  assert.ok(first.review?.image.startsWith('iVBOR'), JSON.stringify(first).slice(0, 500));
  assert.equal(first.runs.failures, 0);
  await decision(first.review.id, 'save', false, 400);
  await decision(first.review.id, 'cancel');
  await decision(first.review.id, 'save', true, 409);
  const { review } = await run();
  await decision(review.id, 'save', true);
  await decision(review.id, 'save', true, 409);
  assert.equal((await run()).passed, true);
  const difference = await post('/api/run', { plan, token, faulty: true });
  assert.match(difference.message, /differs from baseline/);
  assert.ok(difference.trace);
  assert.equal(difference.passed, false);
  assert.equal(difference.runs.failures, 1);
  assert.equal(difference.review.baseline, review.image);
  assert.notEqual(difference.review.image, review.image);
  await decision(difference.review.id, 'save', true, 400);
  await decision(difference.review.id, 'replace', false, 400);
  await decision(difference.review.id, 'cancel');
  await decision(difference.review.id, 'replace', true, 409);
  assert.equal((await run()).passed, true);
  const changed = await post('/api/run', { plan, token, faulty: true });
  await decision(changed.review.id, 'replace', true);
  await decision(changed.review.id, 'replace', true, 409);
  assert.equal((await post('/api/run', { plan, token, faulty: true })).passed, true);
  assert.equal((await run()).review.baseline, changed.review.image);
  const project = await post('/api/projects/save', { plan, token, requirement: '', notes: '' });
  await post('/api/projects/delete', { id: project.id, base: project.revision });
  const unsaved = await run();
  await decision(unsaved.review.id, 'save', true);
  const edited = await post('/api/projects/save', {
    plan: { ...plan, title: 'Edited' }, requirement: '', notes: '',
  });
  await post('/api/projects/delete', { id: edited.id, base: edited.revision });
  await post('/api/projects/delete-baselines', {}, 403);
  assert.equal((await run()).passed, true);
  await post('/api/projects/delete-baselines', { confirm: true });
  assert.ok((await run()).review);
  plan.steps[0].value = 'other.png';
  await post('/api/run', { plan, token }, 403);
});

test('configured local screenshots require destination confirmation and isolate screen sizes', async t => {
  let color = 'black';
  const app = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<h1 style="color:${color}">Sample heading</h1>`);
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (app.address()).port;
  const { post } = await workspace(t, url);
  const plan = { title: 'Sample', url, steps: [{ action: 'screenshot', value: 'heading.png',
    locator: { by: 'role', role: 'heading', name: 'Sample heading' } }] };
  const { token } = await post('/api/approve', { plan, reviewed: true });
  async function run(screenSize = 'desktop') {
    const input = { plan, token, confirm: true, screenSize };
    const { confirmation } = await post('/api/local-confirm', input);
    return post('/api/local', { ...input, confirmation });
  }
  await post('/api/local', { plan, token, confirm: true }, 403);
  const first = await run();
  assert.equal(first.review.name, 'heading.png');
  assert.equal(first.trace, undefined);
  const save = { plan, token, action: 'save', confirm: true, id: first.review.id };
  const other = await post('/api/approve', { plan, reviewed: true });
  await post('/api/baseline', { ...save, token: other.token }, 409);
  await post('/api/baseline', save);
  assert.equal((await run()).passed, true);
  color = 'blue';
  const changed = await run();
  assert.ok(changed.trace);
  assert.equal(changed.review.baseline, first.review.image);
  assert.equal(changed.passed, false);
  assert.equal(changed.runs.failures, 1);
  await post('/api/baseline', { ...save, action: 'replace', id: changed.review.id });
  assert.equal((await run()).passed, true);
  assert.ok((await run('mobile')).review);
  await post('/api/baseline', { plan, token, action: 'delete', confirm: true });
  assert.ok((await run()).review);
});

test('large local captures survive worker shutdown and settle before comparison', async t => {
  let delay = 0;
  const app = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<canvas width="900" height="600"></canvas><script>
      setTimeout(() => {
        const ctx = document.querySelector('canvas').getContext('2d');
        const pixels = ctx.createImageData(900, 600);
        let seed = 123;
        for (let i = 0; i < pixels.data.length; i++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          pixels.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
        }
        ctx.putImageData(pixels, 0, 0);
      }, ${delay});
    </script>`);
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (app.address()).port;
  const { post } = await workspace(t, url);
  const plan = { title: 'Canvas', url, steps: [{ action: 'screenshot', value: 'canvas.png' }] };
  const { token } = await post('/api/approve', { plan, reviewed: true });
  async function run() {
    const input = { plan, token, confirm: true };
    const { confirmation } = await post('/api/local-confirm', input);
    return post('/api/local', { ...input, confirmation });
  }
  const { review } = await run();
  assert.ok(Buffer.from(review.image, 'base64').length > 1_000_000);
  await post('/api/baseline', { plan, token, action: 'save', confirm: true, id: review.id });
  delay = 400;
  assert.equal((await run()).passed, true);
});

test('marked project saves bind .gitignore edits to a reviewed snapshot', async t => {
  const { get, post } = await workspace(t);
  const plan = { ...await get('/sample.json'), loginStatePath: 'playwright/.auth/reviewer.json' };
  const { token, code } = await post('/api/approve', { plan, reviewed: true });
  assert.ok(code.includes('test.use({ storageState: "playwright/.auth/reviewer.json" });'));
  const folder = await temporaryFolder(t);
  const path = join(folder, '.gitignore');
  const review = () => post('/api/spec-path', { plan, token, folder });
  const save = (confirmation, updateIgnore, status = 200) => post('/api/save-spec',
    { plan, token, confirmation, confirm: true, createProject: true, updateIgnore }, status);
  const first = await review();
  assert.deepEqual(await readdir(folder), []);
  writeFileSync(path, 'dist/');
  await save(first.confirmation, true, 409);
  const second = await review();
  assert.match(second.ignoreDiff, /\+playwright\/\.auth\//);
  await save(second.confirmation, false, 403);
  assert.equal(await readFile(path, 'utf8'), 'dist/');
  writeFileSync(path, 'dist/\r\nlogs/');
  await save(second.confirmation, true, 409);
  assert.deepEqual(await readdir(folder), ['.gitignore']);
  await chmod(path, 0o644);
  const mode = (await stat(path)).mode;
  const third = await review();
  await save(third.confirmation, true);
  assert.equal((await stat(path)).mode, mode);
  assert.equal(await readFile(path, 'utf8'), 'dist/\r\nlogs/\r\nplaywright/.auth/\r\n');
  assert.equal(await readFile(third.path, 'utf8'), code);
  assert.equal((await review()).ignoreDiff, undefined);

  const fresh = await temporaryFolder(t);
  const created = await post('/api/spec-path', { plan, token, folder: fresh });
  const { commit } = await post('/api/save-spec', {
    plan, token, confirm: true, createProject: true, initGit: true, confirmation: created.confirmation,
  });
  assert.ok(commit.files.includes('.gitignore'));
  const git = (...args) => execFileSync('git', args, { cwd: fresh, encoding: 'utf8' });
  git('config', 'user.name', 'Reviewer');
  git('config', 'user.email', 'reviewer@example.test');
  await post('/api/commit-specs', { confirmation: commit.confirmation, confirm: true });
  assert.equal(git('show', 'HEAD:.gitignore'), 'playwright/.auth/\n');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(await readFile(join(fresh, '.gitignore'), 'utf8'), 'playwright/.auth/\n');
});

test('OpenAI proposals require provider-specific consent and record only validated output', async t => {
  const { OpenAIResponsesModel } = await import('@openai/agents-openai');
  const { mockProvider } = await import('../src/mock-provider.js');
  /** @type {{operation: string, approved?: boolean}} */
  let reply = { operation: 'appendEmptyDriverCheck', approved: true };
  const calls = t.mock.method(OpenAIResponsesModel.prototype, 'getResponse', () => mockProvider(reply).getResponse());
  const { get, post } = await workspace(t, undefined, { agent: true, runner: async () => ({ passed: true }) });
  const info = await get('/api/info');
  assert.equal(info.agentProvider, 'openai');
  assert.ok(!JSON.stringify(info).includes('fake-agent-credential'));
  const sample = await get('/sample.json');
  const plan = { ...sample, steps: sample.steps.slice(0, -1) };
  await post('/api/approve', { plan: { ...plan, title: 'fake-agent-credential' }, reviewed: true }, 400);
  const { token } = await post('/api/approve', { plan, reviewed: true });
  const body = { plan, token, consent: true, agentProvider: 'openai' };
  await post('/api/compare', body);
  await post('/api/agent', { ...body, consent: false }, 403);
  await post('/api/agent', { ...body, agentProvider: 'mock' }, 403);
  assert.equal(calls.mock.callCount(), 0);
  const invalid = await post('/api/agent', body, 400);
  assert.equal(invalid.plan, undefined);
  assert.equal(invalid.revisionConsumed, true);
  const [record] = (await post('/api/agent-history', {})).records;
  assert.equal(record.provider, 'openai');
  assert.equal(record.accepted, false);
  assert.equal(record.proposal, null);
  reply = { operation: 'appendEmptyDriverCheck' };
  await post('/api/compare', body);
  const draft = await post('/api/agent', body);
  assert.deepEqual(draft.plan, sample);
  assert.equal(calls.mock.callCount(), 2);
  const [request] = calls.mock.calls[0].arguments;
  assert.deepEqual(request.tools, []);
  assert.equal(request.modelSettings.store, false);
  await post('/api/run', { plan: draft.plan, token }, 403);
});

const proxyHost = 'mac.tailnet.ts.net';
const trusted = 'https://' + proxyHost;
const proxyHeaders = { host: proxyHost, origin: trusted };
const importBody = { source: 'await page.goto("/demo");' };

test('trusted origin is ignored unless configured', async t => {
  const { get } = await workspace(t);
  await get('/api/info', 403, { host: proxyHost });
});

test('invalid trusted origin leaves Studio loopback-only', async t => {
  const { get } = await workspace(t, undefined, { trusted: trustedOrigin(trusted + '/') });
  await get('/api/info', 403, { host: proxyHost });
  await get('/api/info');
});

test('trusted origin accepts its exact host and origin while loopback keeps working', async t => {
  const { get, post } = await workspace(t, undefined, { trusted });
  for (const headers of [{ host: proxyHost }, {}]) {
    await get('/api/info', 200, headers);
    assert.ok(await get('/', 200, headers));
    assert.ok(await get('/app.js', 200, headers));
  }
  await post('/api/import', importBody, 200, proxyHeaders);
  await post('/api/import', importBody);
});

test('trusted origin rejects mismatched, forwarded and foreign headers', async t => {
  const { get, post, origin } = await workspace(t, undefined, { trusted });
  const forwarded = { host: 'evil.test', 'x-forwarded-host': proxyHost, origin: trusted };
  await get('/api/info', 403, forwarded);
  for (const headers of [
    { host: proxyHost, origin }, { origin: trusted },
    { host: proxyHost, origin: 'http://' + proxyHost },
    { host: proxyHost, origin: 'https://evil.test' },
    { ...proxyHeaders, host: proxyHost + ':444' }, forwarded,
    { ...proxyHeaders, origin: null }, { ...proxyHeaders, 'x-casewright': null },
    { ...proxyHeaders, 'content-type': 'text/plain' },
  ]) await post('/api/import', importBody, 403, headers);
});

test('trace downloads accept only same-origin requests from the matching host', async t => {
  const { get, origin } = await workspace(t, undefined, { trusted });
  const path = '/api/traces/missing.zip';
  await get(path, 404, { ...proxyHeaders, 'sec-fetch-site': 'same-origin' });
  await get(path, 404, { host: proxyHost });
  for (const headers of [
    { origin: 'https://evil.test' }, { origin },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
  ]) await get(path, 403, { host: proxyHost, ...headers });
});

test('demo replay confirmation and exported baseURL stay on loopback through the trusted origin', async t => {
  const { get, post, origin } = await workspace(t, undefined, { trusted });
  const info = await get('/api/info', 200, proxyHeaders);
  assert.equal(info.studioOrigin, origin);
  const plan = await get('/sample.json', 200, proxyHeaders);
  const { token } = await post('/api/approve', { plan, reviewed: true }, 200, proxyHeaders);
  const input = { plan, token, before: 2, confirm: true, id: crypto.randomUUID() };
  await post('/api/replay-confirm', { ...input, destination: trusted + '/demo' }, 403, proxyHeaders);
  await post('/api/replay-confirm', { ...input, destination: origin + '/demo' }, 200, proxyHeaders);

  const folder = await temporaryFolder(t);
  const { confirmation } = await post('/api/spec-path', { plan, token, folder }, 200, proxyHeaders);
  await post('/api/save-spec', { plan, token, confirmation, confirm: true, createProject: true }, 200, proxyHeaders);
  const config = await readFile(join(folder, 'playwright.config.ts'), 'utf8');
  assert.ok(config.includes(`baseURL: ${JSON.stringify(origin)}`));
});
