import test from 'node:test';
import assert from 'node:assert/strict';
import { deliver, deliveryText, intake, fakeAdapter, parseRef, integrationErrors } from '../src/integrations.js';

function failure(key, status = 400) {
  return error => {
    assert.equal(error.message, integrationErrors[key]);
    assert.equal(error.status, status);
    assert.equal('code' in error, false);
    return true;
  };
}

test('references preserve GitHub casing and canonicalize Linear team keys', () => {
  assert.deepEqual(parseRef(' Acme/store/issues/12 '), {
    kind: 'github', owner: 'Acme', repo: 'store', number: 12, ref: 'Acme/store/issues/12',
  });
  assert.deepEqual(parseRef('eng-7'), { kind: 'linear', id: 'ENG-7', ref: 'ENG-7' });
  for (const value of ['acme/../issues/1', 'acme/./issues/1', 'acme/store/issues/0', 'acme/store#12',
    'https://github.com/acme/store/issues/1', '', null, 42, ' '.repeat(160) + 'ENG-7'])
    assert.throws(() => parseRef(value), failure('ref'));
});

const ref = 'acme/store/issues/12';
const read = item => intake(fakeAdapter({ [ref]: item }), ref);

test('intake returns a single line with controls and bidi overrides removed', async () => {
  assert.deepEqual(await read({ title: 'Cart total', body: 'Checkout\nshows\twrong total' }), {
    source: { kind: 'github', ref }, text: 'Cart total — Checkout shows wrong total',
  });
  assert.equal((await read({ title: 'A\u202eB', body: 'C\x07D\x85E\u2066F' })).text, 'A B — C D E F');
});

test('intake keeps the entire emoji at code point 1,000', async () => {
  const prefix = 'x'.repeat(995);
  assert.equal((await read({ title: 'A', body: prefix + '😀tail' })).text, 'A — ' + prefix + '😀');
});

test('intake requires exactly a string title and body', async () => {
  for (const item of [null, { title: 1 }, { title: 'x', body: 'y', extra: 1 }, 'string'])
    await assert.rejects(read(item), failure('shape', 502));
});

test('intake rejects invalid lengths, malformed Unicode and NUL in either field', async () => {
  for (const title of ['', 'x'.repeat(513), '\ud800', 'x\0'])
    await assert.rejects(read({ title, body: '' }), failure('size'));
  for (const body of ['x'.repeat(20001), '\udfff', 'x\0'])
    await assert.rejects(read({ title: 'x', body }), failure('size'));
});

function configureSecret(t) {
  const previous = process.env.OPENAI_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
  return process.env.OPENAI_API_KEY = 'synthetic-env-value';
}

test('intake screens both fields before truncation without exposing credentials', async t => {
  for (const body of ['token: abc12345XYZ', 'Bearer eyJabc.def.', '-----BEGIN PRIVATE KEY', configureSecret(t),
    'x'.repeat(1100) + ' token: short'])
    await assert.rejects(read({ title: 'Cart', body }), failure('secret'));
  await assert.rejects(read({ title: 'pwd: x', body: '' }), failure('secret'));
});

test('intake masks missing items and synchronous upstream failures', async () => {
  await assert.rejects(intake(fakeAdapter(), ref), failure('unavailable', 502));
  const adapter = { ...fakeAdapter(), fetchItem() { throw new Error('upstream said key=XYZ'); } };
  await assert.rejects(intake(adapter, ref), failure('unavailable', 502));
});

const markdown = '## Cart\n\n- Passed';

test('deliveryText trims Markdown and rejects invalid summary text', () => {
  assert.equal(deliveryText(' ' + markdown + '\n'), markdown);
  for (const value of [null, '', '  ', 'x'.repeat(16001), '\ud800', 'x\0'])
    assert.throws(() => deliveryText(value), failure('summary'));
});

test('deliveryText blocks credentials, redaction markers and scrubber hits', t => {
  for (const value of ['[REDACTED]', 'Authorization: Bearer abcdefgh123', configureSecret(t),
    'Cookie: session=abc', 'pwd: x'])
    assert.throws(() => deliveryText(value), failure('summarySecret'));
});

test('delivery posts once to a canonical listed destination and never to other refs', async () => {
  const adapter = fakeAdapter();
  const integration = { adapter, destinations: [parseRef('ENG-7')] };
  await assert.rejects(deliver(integration, ref, markdown), failure('destination', 403));
  assert.deepEqual(adapter.sent, []);
  assert.deepEqual(await deliver(integration, 'eng-7', markdown), { delivered: true, destination: 'ENG-7' });
  assert.deepEqual(adapter.sent, [{ ref: 'ENG-7', body: markdown }]);
});

test('delivery rechecks the summary and never posts a scrubbed replacement', async () => {
  const adapter = fakeAdapter();
  const integration = { adapter, destinations: [parseRef(ref)] };
  await assert.rejects(deliver(integration, ref, 'Cookie: session=abc'), failure('summarySecret'));
  assert.deepEqual(adapter.sent, []);
});

test('delivery masks adapter rejection without retrying', async () => {
  let calls = 0;
  const adapter = { ...fakeAdapter(), async postComment() {
    calls++;
    throw new Error('upstream said key=XYZ');
  } };
  await assert.rejects(deliver({ adapter, destinations: [parseRef(ref)] }, ref, markdown), failure('unavailable', 502));
  assert.equal(calls, 1);
});

test('malformed destinations also fail the allowlist check', async () => {
  const adapter = fakeAdapter();
  await assert.rejects(deliver({ adapter, destinations: [parseRef(ref)] }, 'bad', markdown), failure('destination', 403));
  assert.deepEqual(adapter.sent, []);
});

test('Jira references require a prefix and canonicalize project keys', () => {
  for (const value of ['jira:PROJ-7', ' JIRA:proj-7 ', 'Jira:Proj-7'])
    assert.deepEqual(parseRef(value), { kind: 'jira', key: 'PROJ-7', ref: 'jira:PROJ-7' });
  assert.deepEqual(parseRef('jira:MY_PROJ-12'), { kind: 'jira', key: 'MY_PROJ-12', ref: 'jira:MY_PROJ-12' });
  assert.deepEqual(parseRef('PROJ-123'), { kind: 'linear', id: 'PROJ-123', ref: 'PROJ-123' });
  for (const value of ['jira:PROJ-0', 'jira:1PROJ-2', 'jira:A-1', 'jira:PROJ', 'jira:PROJ-1x',
    'jira: PROJ-1', 'jira:acme/store/issues/1', 'https://x.atlassian.net/browse/PROJ-1'])
    assert.throws(() => parseRef(value), failure('ref'));
});
