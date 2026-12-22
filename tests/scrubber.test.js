import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSecret } from '../src/sensitive.js';
import * as scrub from '../src/scrubber.js';

const marker = '[REDACTED]';

test('named secrets are literal, longest first, and rejected in plans after removal', () => {
  const secrets = scrub.secretsFromEnv(['MY_TEST_SECRET'], { MY_TEST_SECRET: 'abcdefgh12345' });
  for (const names of [['lower'], ['../X'], Array(33).fill('NAME')])
    assert.throws(() => scrub.secretsFromEnv(names));
  const report = scrub.emptyReport();
  const text = scrub.scrubText('abcdefgh12345 abcdefgh12345 short', report,
    { secrets: ['abcdefgh', ...secrets, 'short'] });
  assert.equal(text, '[REDACTED] [REDACTED] short');
  assert.deepEqual(report.redactions, { 'env-secret': 2 });
  assert.throws(() => checkSecret('Plan', text));
});

test('HTML removes embedded credentials and preserves ordinary content on repeat passes', () => {
  const safe = 'Hello world /orders 2026-01-01';
  const tokens = ['eyJabc.def.ghi', 'Bearer abc', 'Basic YTpi', 'sk-abcdefghijkl', 'ghp_fake', 'github_pat_fake',
    '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'];
  const result = scrub.scrubHtml(safe + '<p>' + tokens.join(' ') + ' api_key=abcd1234</p>');
  assert.equal(result.html, safe + '<p>' + tokens.map(() => marker).join(' ') + ' api_key=[REDACTED]</p>');
  assert.deepEqual(result.report.redactions, { token: 8 });
  assert.deepEqual(scrub.scrubHtml(result.html), { html: result.html, report: scrub.emptyReport() });
});

test('HAR scrubs headers, cookies, URLs, form fields and bodies without leaking into counts', () => {
  const request = {
    headers: [{ name: 'Authorization', value: 'Bearer eyJfake.foo.bar' }, { name: 'Cookie', value: 'sid=opaque' },
      { name: 'Proxy-Authorization', value: 'short' }, { name: 'X-Secret', value: 'hidden' }],
    cookies: [{ name: 'sid', value: 'opaque' }],
    url: '/orders?access_token=xyz&sort=date',
    queryString: [{ name: 'access_token', value: 'xyz' }],
    postData: { params: [{ name: 'pwd', value: 'abc' }], text: '{"password":"Sup3r$ecret!"}' },
  };
  const result = scrub.scrubHar({ log: { entries: [{ request, response: { content: { text: 'Bearer opaque' } } }] } });
  assert.deepEqual(result.report.redactions, { 'auth-header': 3, cookie: 2, 'url-param': 3, token: 2 });
  assert.doesNotMatch(JSON.stringify(result), /eyJfake|opaque|short|hidden|xyz|abc|Sup3r/);
  assert.match(JSON.stringify(result.har), /orders\?access_token=\[REDACTED\]&sort=date/);
  assert.equal(request.cookies[0].value, 'opaque');
  assert.deepEqual(scrub.scrubHar(result.har), { har: result.har, report: scrub.emptyReport() });
});

test('storage state keeps names and domains while removing all stored values', () => {
  const result = scrub.scrubStorageState({ cookies: [{ name: 'id', domain: 'example.test', value: '1' }],
    origins: [{ localStorage: [{ name: 'theme', value: 'dark' }] }] });
  assert.deepEqual(result.state, { cookies: [{ name: 'id', domain: 'example.test', value: marker }],
    origins: [{ localStorage: [{ name: 'theme', value: marker }] }] });
  assert.deepEqual(result.report.redactions, { cookie: 1, 'storage-value': 1 });
  assert.deepEqual(scrub.scrubStorageState(result.state).report, scrub.emptyReport());
});

test('trace events scrub field actions, snapshots and network records and flag media by position', () => {
  const events = [
    ...['fill', 'type', 'press', 'pressSequentially'].map(method =>
      ({ type: 'before', method, params: { value: 'hunter2hunter2', text: 'hidden' } })),
    { type: 'frame-snapshot', snapshot: { html: [
      ['INPUT', { type: 'password', value: 'hidden' }], ['INPUT', { id: 'token', __playwright_value_: 'hidden' }],
    ] } },
    { type: 'resource-snapshot', snapshot: { headers: [{ name: 'Set-Cookie', value: 'hidden' }] } },
    { type: 'screencast-frame', sha1: 'private.jpeg' }, { resource: 'private.png' }, { resource: 'private.webm' },
  ];
  const result = scrub.scrubTraceEvents(events.map(event => JSON.stringify(event)).join('\n'));
  assert.doesNotMatch(result.text, /hunter|hidden/);
  assert.deepEqual(result.report.redactions, { 'fill-value': 10, cookie: 1 });
  assert.deepEqual(result.report.flagged.map(f => f.reason), ['screenshot', 'screenshot', 'video']);
  assert.doesNotMatch(JSON.stringify(result.report), /private/);
  assert.equal(result.report.reviewRequired, true);
  const again = scrub.scrubTraceEvents(result.text);
  assert.equal(again.text, result.text);
  assert.deepEqual(again.report.redactions, {});
});

test('malformed records are dropped and merged reports retain counts and review flags', () => {
  const result = scrub.scrubTraceEvents('bad-private-data\n{}\nnull');
  assert.equal(result.text, '{}');
  const other = scrub.scrubHtml('Bearer opaque').report;
  const merged = scrub.mergeReports(other, result.report, other);
  assert.deepEqual(merged, { redactions: { token: 2 }, reviewRequired: true,
    flagged: [{ path: 'line 1', reason: 'unparsed' }, { path: 'line 3', reason: 'unparsed' }] });
  assert.equal(other.redactions.token, 1);
});

test('unsupported shapes and excessive depth, line counts and byte lengths fail with fixed errors', () => {
  for (const fn of [scrub.scrubHar, scrub.scrubStorageState]) {
    for (const input of [null, [], 'private']) assert.throws(() => fn(input), { message: 'Unsupported artifact.' });
    let deep = {};
    for (let i = 0; i < 64; i++) deep = { deep };
    assert.throws(() => fn(deep), { message: 'Artifact too deep.' });
    assert.throws(() => scrub.scrubTraceEvents(JSON.stringify(deep)), { message: 'Artifact too deep.' });
  }
  assert.throws(() => scrub.scrubTraceEvents('{}\n'.repeat(200001)), { message: 'Too many trace lines.' });
  assert.throws(() => scrub.scrubHtml('é'.repeat(32 * 1024 * 1024)), { message: 'Artifact too large.' });
});

test('quoted credentials and query values are removed completely, including punctuation and spaces', () => {
  const text = 'https://example.test/?api_key=abcdefgh1234&sort=date {"password":"one, two 3!", "pwd":"abc12345"}';
  const expected = 'https://example.test/?api_key=[REDACTED]&sort=date {"password":"[REDACTED]", "pwd":"[REDACTED]"}';
  assert.equal(scrub.scrubText(text, scrub.emptyReport()), expected);
  const report = scrub.emptyReport();
  assert.equal(scrub.scrubText(expected, report, { secrets: ['REDACTED'] }), expected);
  assert.deepEqual(report.redactions, {});
});

test('HTML media requires review even when a credential is nested in a link', () => {
  const result = scrub.scrubHtml('<img src="private.png"><video></video><a href="/?api_key=abcdefgh1234">orders</a>');
  assert.deepEqual(result.report.flagged.map(f => f.reason), ['screenshot', 'video']);
  assert.equal(result.report.reviewRequired, true);
  assert.match(result.html, /api_key=\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(result.report), /private/);
});

test('trace input IDs, action labels and literal secrets in object keys cannot bypass scrubbing', () => {
  const result = scrub.scrubTraceEvents(JSON.stringify({
    action: 'fill', params: { text: 'hidden' },
    snapshot: ['INPUT', { id: 'session', value: 'hidden' }],
    metadata: { 'private-literal': 'ordinary' },
  }), { secrets: ['private-literal'] });
  assert.doesNotMatch(result.text, /hidden|private-literal/);
  assert.deepEqual(result.report.redactions, { 'fill-value': 2, 'env-secret': 1 });
});

test('Basic and Bearer prose survives alongside real credentials', () => {
  const prose = '<p>Basic information about the bearer of this card</p>';
  const result = scrub.scrubHtml(prose + '<p>Basic dXNlcjpwYXNz and Bearer api_123456</p>');
  assert.equal(result.html, prose + '<p>[REDACTED] and [REDACTED]</p>');
  assert.deepEqual(result.report.redactions, { token: 2 });
  assert.equal(scrub.scrubHtml('Authorization: Bearer abc').html, 'Authorization: [REDACTED]');
});

test('JSON password fields are scrubbed even when the value looks like an ordinary word', () => {
  const body = '{"password":"hunter2","passwd":"correcthorse","pwd":"x","title":"hello"}';
  const result = scrub.scrubHar({ postData: { text: body } });
  assert.deepEqual(result.har, { postData: { text: '{"password":"[REDACTED]","passwd":"[REDACTED]","pwd":"[REDACTED]","title":"hello"}' } });
  assert.deepEqual(result.report.redactions, { token: 3 });
  assert.deepEqual(scrub.scrubHar(result.har).report, scrub.emptyReport());
});

test('network URL headers protect short query secrets and preserve unrelated parameters', () => {
  const input = { headers: [{ name: 'Referer', value: 'https://x.test/?token=abc123&sort=date' },
    { name: 'location', value: '/next?access_token=x#done' }] };
  const result = scrub.scrubHar(input);
  assert.deepEqual(result.har, { headers: [{ name: 'Referer', value: 'https://x.test/?token=[REDACTED]&sort=date' },
    { name: 'location', value: '/next?access_token=[REDACTED]#done' }] });
  assert.deepEqual(result.report.redactions, { 'url-param': 2 });
  assert.deepEqual(scrub.scrubHar(result.har).report, scrub.emptyReport());
});

test('a marker followed by a hash inside a password is not a scrubbed URL fragment', () => {
  assert.equal(scrub.scrubHtml('{"password":"[REDACTED]#private"}').html, '{"password":"[REDACTED]"}');
});
