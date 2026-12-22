import { proofLimit, proofStore } from '../src/proof-store.js';
import { proofMarker } from '../src/proof.js';
import { makeServer } from '../src/server.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, mkdtemp, rm, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { fromBufferPromise } from 'yauzl';

const plan = { title: 'Drivers', url: '/demo', steps: [
  { action: 'fill', locator: { by: 'label', name: 'License number' }, value: 'D225X' },
  { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
] };

async function workspace(t, target = '', runners = {}) {
  const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected fetch'));
  const server = makeServer(':memory:', target, undefined, undefined, undefined, undefined, runners).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    assert.equal(outbound.mock.callCount(), 0);
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const origin = 'http://127.0.0.1:' + port;
  async function call(path, body, status = 200, host = '127.0.0.1:' + port) {
    const req = request({ hostname: '127.0.0.1', port, path: '/api/' + path, method: body ? 'POST' : 'GET',
      headers: { host, origin, 'x-casewright': 'studio', 'content-type': 'application/json' } });
    req.end(JSON.stringify(body));
    const [res] = await once(req, 'response');
    const bytes = await buffer(res);
    assert.equal(res.statusCode, status, path + ' ' + bytes.subarray(0, 150));
    return body ? JSON.parse(bytes.toString()) : bytes;
  }
  async function approve(input = plan) {
    const { token } = await call('approve', { plan: input, reviewed: true });
    return { plan: input, token };
  }
  return { call, approve, port, origin };
}

test('only an approved plan on the exact Studio host can request proof', async t => {
  const { call, approve, port, origin } = await workspace(t);
  await call('proof-confirm', { plan }, 403);
  const input = await approve();
  await call('proof-confirm', input, 403, 'localhost:' + port);
  const review = await call('proof-confirm', input);
  assert.equal(review.target, origin + '/demo');
  assert.match(review.planDigest, /^[a-f0-9]{64}$/);
  assert.ok(review.confirmation && review.files.includes('trace.zip'));
});

test('sensitive plans are refused before tracing and leave no proof', async t => {
  const { call, approve } = await workspace(t);
  const input = await approve({ ...plan, steps: [{ action: 'visible', locator: { by: 'role', role: 'textbox', name: 'Password' } }] });
  assert.match((await call('proof-confirm', input, 400)).error, /^Proof packs need a trace/);
  assert.deepEqual(await call('proof/list', {}), []);
});

test('private proof files are exclusive, allowlisted and never follow symlinks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'proof-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = proofStore(root);
  const { id, dir } = await store.create();
  await store.write(id, 'summary.md', 'demo');
  assert.equal((await lstat(dir)).mode & 0o777, 0o700);
  assert.equal((await lstat(join(dir, 'summary.md'))).mode & 0o777, 0o600);
  await assert.rejects(store.write(id, 'summary.md', 'replacement'));
  await assert.rejects(store.write(id, '../bad', 'bad'));
  await symlink('summary.md', join(dir, 'trace.zip'));
  await symlink(dir, join(dir, 'screenshots'));
  assert.equal(await store.read(id, 'trace.zip'), undefined);
  await assert.rejects(store.write(id, 'screenshots/01.png', 'bad'));
});

test('only the ten newest proof directories remain, newest first', async t => {
  const root = await mkdtemp(join(tmpdir(), 'proof-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = proofStore(root);
  const bundles = [];
  for (let i = 0; i <= proofLimit; i++) {
    const bundle = await store.create();
    bundles.unshift(bundle);
    await store.write(bundle.id, 'verdict.json', JSON.stringify({ verdict: 'passed' }));
  }
  await assert.rejects(lstat(bundles.pop().dir), { code: 'ENOENT' });
  assert.deepEqual((await store.list()).map(item => item.id), bundles.map(item => item.id));
});

test('one confirmation runs only the approved demo and publishes scrubbed evidence', async t => {
  const { call, approve } = await workspace(t);
  const baseline = await approve();
  const { token } = await call('approve', { plan, reviewed: true, baseline });
  const input = { token, plan };
  const { confirmation, planDigest } = await call('proof-confirm', input);
  const request = { ...input, confirmation };
  await call('proof', input, 403);
  await call('proof', { ...request, plan: { ...plan, title: 'Changed' } }, 403);
  await call('proof', { ...await approve({ ...plan, title: 'Other' }), confirmation }, 403);
  const { id, verdict, markdown, scrub } = await call('proof', request);
  await call('proof', request, 403);
  assert.equal(verdict.weakenedAssertionsSignedOff, 0);
  assert.equal(verdict.schema, 'casewright.proof/v1');
  assert.equal(verdict.verdict, 'passed');
  assert.equal(verdict.planDigest, planDigest);
  assert.equal(verdict.browser, 'Chromium');
  assert.ok(markdown.includes(proofMarker));
  const get = (file, status = 200) => call('proof/' + id + '/' + file, undefined, status);
  assert.deepEqual(JSON.parse((await get('verdict.json')).toString()), verdict);
  assert.deepEqual(JSON.parse((await get('scrub-report.json')).toString()), scrub);
  assert.equal((await get('summary.md')).toString(), markdown);
  const zip = await fromBufferPromise(await get('trace.zip'));
  assert.ok(zip.entryCount);
  for await (const entry of zip.eachEntry()) {
    const data = await buffer(await zip.openReadStreamPromise(entry));
    assert.ok(!data.includes('D225X'), entry.fileName);
  }
  for (const file of verdict.files.filter(file => file.startsWith('screenshots/'))) {
    assert.ok(scrub.flagged.some(flag => flag.path === file && flag.reason === 'screenshot'));
    assert.ok((await get(file)).length);
  }
  assert.equal((await call('proof/list', {}))[0].id, id);
  await get('../../x', 404);
  await get('other.json', 404);
  await call('proof/' + crypto.randomUUID() + '/trace.zip', undefined, 404);
});

test('local proof shares the run lock and aborts without publishing a missing trace', async t => {
  const target = 'http://127.0.0.1:34567';
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  const { call, approve } = await workspace(t, target, {
    async local(input, origin, signal) {
      calls++;
      assert.equal(origin, target);
      started.resolve(signal);
      if (calls === 1) await release.promise;
      return { passed: false, cancelled: signal.aborted };
    },
  });
  const input = await approve({ ...plan, url: target + '/drivers' });
  const review = await call('proof-confirm', input);
  assert.equal(review.target, target);
  const pending = call('proof', { ...input, confirmation: review.confirmation }, 400);
  const signal = await started.promise;
  try {
    const other = await call('proof-confirm', input);
    await call('proof', { ...input, confirmation: other.confirmation }, 409);
    await call('cancel', input);
    assert.ok(signal.aborted);
  } finally {
    release.resolve(undefined);
    await pending;
  }
  assert.equal(calls, 1);
  assert.deepEqual(await call('proof/list', {}), []);
});

test('named environment values stay out of the proof title and trace', async t => {
  const previous = process.env.CASEWRIGHT_PROOF_TEST_VALUE;
  process.env.CASEWRIGHT_PROOF_TEST_VALUE = 'XyZ225';
  t.after(() => {
    if (previous === undefined) delete process.env.CASEWRIGHT_PROOF_TEST_VALUE;
    else process.env.CASEWRIGHT_PROOF_TEST_VALUE = previous;
  });
  const { call, approve } = await workspace(t);
  const input = await approve({ ...plan, title: 'Review XyZ225' });
  const { confirmation } = await call('proof-confirm', input);
  const proof = await call('proof', { ...input, confirmation, scrubEnv: ['CASEWRIGHT_PROOF_TEST_VALUE'] });
  assert.ok(!JSON.stringify(proof).includes('XyZ225'));
  const zip = await fromBufferPromise(await call('proof/' + proof.id + '/trace.zip', undefined));
  for await (const entry of zip.eachEntry())
    assert.ok(!(await buffer(await zip.openReadStreamPromise(entry))).includes('XyZ225'));
});
