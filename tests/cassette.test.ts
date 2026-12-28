import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProvider } from '../src/agent-adapters.js';
import { recordCassette, replayCassette, validateCassette } from '../src/cassette.js';
import { requestProposal, type CheckRequest } from '../src/proposal.js';

const offline = async (): Promise<never> => { throw new Error('Replay must not call the live tool.'); };

async function recordSession() {
  const recorder = recordCassette();
  await recorder.call('llm', 'mock', { prompt: 'Find order 7' }, async () => ({ tool: 'find_order' }));
  await recorder.call('tool', 'find_order', { id: 7, open: true }, async () => ({ content: [{ type: 'text', text: 'Shipped' }] }));
  return recorder.cassette();
}

test('replays a recorded session exactly without calling the live tool', async () => {
  const cassette = await recordSession();
  assert.equal(JSON.stringify(cassette), JSON.stringify(await recordSession()));

  const replay = replayCassette(JSON.parse(JSON.stringify(cassette)));
  assert.deepEqual(await replay.call('llm', 'mock', { prompt: 'Find order 7' }, offline), { tool: 'find_order' });
  assert.deepEqual(await replay.call('tool', 'find_order', { open: true, id: 7 }, offline),
    { content: [{ type: 'text', text: 'Shipped' }] });
  replay.finish();
});

test('returns the live response while recording and replays failures', async () => {
  const recorder = recordCassette();
  const live = { ok: true };
  assert.equal(await recorder.call('tool', 'ping', {}, async () => live), live);
  await assert.rejects(recorder.call('tool', 'broken', {}, async () => { throw new Error('Not found'); }), { message: 'Not found' });

  const replay = replayCassette(recorder.cassette());
  await replay.call('tool', 'ping', {}, offline);
  await assert.rejects(replay.call('tool', 'broken', {}, offline), { message: 'Not found' });
  replay.finish();
});

test('keeps concurrent calls in the order they started', async () => {
  const recorder = recordCassette();
  let release: (value: string) => void;
  const slow = recorder.call('tool', 'slow', {}, () => new Promise<string>(resolve => { release = resolve; }));
  await recorder.call('tool', 'fast', {}, async () => 'second');
  assert.throws(() => recorder.cassette(), { message: 'Cassette has an unfinished call.' });
  release('first');
  await slow;
  assert.deepEqual(recorder.cassette().entries.map(entry => entry.name), ['slow', 'fast']);
});

test('strict replay rejects drift and stays failed', async () => {
  const cassette = await recordSession();
  const drifted: Array<[kind: 'llm' | 'tool', name: string, request: unknown]> = [
    ['llm', 'mock', { prompt: 'Find order 8' }],
    ['llm', 'other', { prompt: 'Find order 7' }],
    ['tool', 'mock', { prompt: 'Find order 7' }],
    ['tool', 'delete_order', { id: 7 }],
  ];
  for (const [kind, name, request] of drifted) {
    const replay = replayCassette(cassette);
    await assert.rejects(replay.call(kind, name, request, offline), /^Error: Cassette mismatch at call 1:/);
    await assert.rejects(replay.call('llm', 'mock', { prompt: 'Find order 7' }, offline), /mismatch at call 1/);
    assert.throws(() => replay.finish(), /mismatch at call 1/);
  }
});

test('strict replay rejects extra and missing calls', async () => {
  const empty = replayCassette(recordCassette().cassette());
  await assert.rejects(empty.call('tool', 'find_order', {}, offline), /mismatch at call 1/);
  const partial = replayCassette(await recordSession());
  await partial.call('llm', 'mock', { prompt: 'Find order 7' }, offline);
  assert.throws(() => partial.finish(), { message: 'Cassette has 1 unplayed call.' });
});

test('scrubs secrets and personal data before a cassette reaches disk', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'casewright-cassette-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const secrets = ['configured-value-91'];
  const request = {
    apiKey: 'short', headers: { Authorization: 'Bearer abc123.def456', Cookie: 'sid=1' }, pin: 4821,
    credentials: { user: 'synthetic-user', codes: ['synthetic-code'] },
    text: 'Use sk-synthetic0123456789 and Bearer synthetic.token.123 for jane.doe@example.com',
  };
  const recorder = recordCassette({ secrets });
  await recorder.call('tool', 'lookup jane.doe@example.com', request, async () => ({
    content: [{ type: 'text', text: '{"password":"hunter2","owner":"jane.doe@example.com","ssn":"123-45-6789"}' }],
    'jane.doe@example.com': 'configured-value-91', card: 'Paid with 4111 1111 1111 1111',
    usage: { totalTokens: 12 }, nothing: null,
  }));
  await assert.rejects(recorder.call('llm', 'mock', {}, async () => {
    throw new Error('No account for jane.doe@example.com with Bearer synthetic.token.123');
  }));
  const file = join(folder, 'cassette.json');
  await writeFile(file, JSON.stringify(recorder.cassette()));
  const saved = await readFile(file, 'utf8');
  for (const secret of ['short', 'abc123', 'sid=1', '4821', 'synthetic', 'jane', 'example.com', 'hunter2',
    '123-45-6789', '4111', ...secrets])
    assert.ok(!saved.includes(secret), secret);

  // The same private arguments still match, because replay scrubs them before comparing.
  const replay = replayCassette(JSON.parse(saved), { secrets, allowRedacted: true });
  const response = await replay.call<any>('tool', 'lookup jane.doe@example.com', request, offline);
  assert.deepEqual(response.usage, { totalTokens: 12 });
  assert.equal(response.nothing, null);
  await assert.rejects(replay.call('llm', 'mock', {}, offline), { message: 'No account for [REDACTED] with [REDACTED]' });
  replay.finish();
});

test('scrubs credentials inside JSON text and prose before disk write and rejects them on import', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'casewright-cassette-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const leaks = [
    '{"apiKey":"abcdefgqwertyu","count":2}',
    '{"credentials":{"user":"abcdefgqwertyu"},"pin":1234}',
    JSON.stringify({ body: '{"apiKey":"abcdefgqwertyu"}' }),
    '{"apiKey":"abcdefgqwertyu","apiKey":null}',
    'Result: {"apiKey": "abcdefgqwertyu", "ok": true}',
    'Result: {\\"apiKey\\":\\"abcdefgqwertyu\\"}',
    'Set apiKey=abcdefgqwertyu first',
    'Send Bearer qwertyu with the request',
    'The bearer token qwertyu works',
    'https://example.org/search?apiKey=abcdefgqwertyu&page=2',
    'https://example.org/go?next=%2Fa%3FapiKey%3Dabcdefgqwertyu',
    'result: apiKey=abcdefgqwertyu',
    'Result: {"note": "apiKey=abcdefgqwertyu"',
    'The api key: abcdefgqwertyu',
    'Authorization: Bearer token: abcdefgqwertyu',
    'Authorization: Bearer token:abcdefgqwertyu',
    'Bearer: "qwertyu"',
    'apiKey=true-qwertyu',
    'password=[qwertyu]',
  ];
  for (const text of leaks) {
    const response = { content: [{ type: 'text', text }] };
    const recorder = recordCassette();
    await recorder.call('tool', 'read', {}, async () => response);
    const file = join(folder, 'cassette.json');
    await writeFile(file, JSON.stringify(recorder.cassette()));
    const saved = await readFile(file, 'utf8');
    assert.doesNotMatch(saved, /qwertyu|1234/, text);
    replayCassette(JSON.parse(saved));

    const input = { format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', request: {}, response }] };
    assert.throws(() => validateCassette(input), { message: 'Cassette contains unscrubbed data. Record it again.' }, text);
  }
});

async function assertScrubbedAndRejected(response: unknown, leaked: RegExp, secrets: string[] = []) {
  const label = JSON.stringify(response);
  const folder = await mkdtemp(join(tmpdir(), 'casewright-cassette-'));
  try {
    const recorder = recordCassette({ secrets });
    await recorder.call('tool', 'read', {}, async () => response);
    const file = join(folder, 'cassette.json');
    await writeFile(file, JSON.stringify(recorder.cassette()));
    const saved = await readFile(file, 'utf8');
    assert.doesNotMatch(saved, leaked, label);
    validateCassette(JSON.parse(saved), { secrets });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  const input = { format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', request: {}, response }] };
  assert.throws(() => validateCassette(input, { secrets }),
    { message: 'Cassette contains unscrubbed data. Record it again.' }, label);
}

test('a configured secret inside a field name does not expose the field value', async () => {
  const responses = [
    { apiKey: 'qwertyu' },
    { apiKey: { nested: ['qwertyu'] } },
    { text: '{"apiKey":"qwertyu"}' },
    { text: 'Result: {"apiKey": "qwertyu"' },
    { text: 'Set apiKey=qwertyu first' },
    { text: 'https://example.org/search?apiKey=qwertyu' },
    { name: 'apiKey', value: 'qwertyu' },
    { headers: [{ name: 'x-api-key', value: 'qwertyu' }] },
  ];
  for (const response of responses) await assertScrubbedAndRejected(response, /qwertyu|api/, ['api']);
  await assertScrubbedAndRejected({ headers: { Cookie: 'qwertyu' } }, /qwertyu/, ['Cook']);
  await assertScrubbedAndRejected('session=qwertyu12345', /qwertyu/, ['sess']);
  // This is how the leak looked on disk, so such a file must be refused as well.
  const entries = [{ kind: 'tool', name: 'read', request: {}, response: { '[REDACTED]Key': 'qwertyu' } }];
  assert.throws(() => validateCassette({ format: 'casewright-cassette/v1', entries }, { secrets: ['api'] }), /unscrubbed data/);
});

test('a configured secret inside a credential does not leave the rest of it', async () => {
  const texts = [
    'Send Bearer abc7qwertyu with the request',
    'Send Bearer 7qwertyu with the request',
    'Authorization: Bearer token: abc7qwertyu',
    'Use sk-synth7qwertyu0123 now',
    'Use ghp_7qwertyu now',
    'Send Basic cXdl7cnR5dT/qwertyu now',
    'Authorization: Basic ab7qwertyu',
    '-----BEGIN PRIVATE KEY-----\nab7qwertyu\n-----END PRIVATE KEY-----',
    'Mail abc7qwertyu@example.com',
    'password=abc7qwertyu',
  ];
  for (const text of texts) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/, ['7']);
  await assertScrubbedAndRejected('Send Bearer qwertyu now', /qwertyu/, ['ear']);
});

test('removes a configured secret whole when it contains or overlaps a credential', async () => {
  const secret = 'db://synthetic-user:synthetic-pass@host/db?password=qwertyu123';
  await assertScrubbedAndRejected({ text: `Connect to ${secret} now` }, /synthetic|qwertyu/, [secret]);
  await assertScrubbedAndRejected('one-two-three', /one|two|three/, ['one-two', 'two-three']);
});

test('applies the sensitive query parameter policy to URLs in text', async () => {
  const url = 'https://example.org/search?page=2&key=qwertyuiop';
  await assertScrubbedAndRejected({ url, content: [{ type: 'text', text: url }] }, /qwertyu/);
  const texts = [
    url,
    `Open ${url}#top, then continue`,
    `Result: {"link": "${url}"`,
    JSON.stringify({ link: url }),
    '<a href="https://example.org/?page=2&amp;key=qwertyuiop">Open</a>',
    'https://example.org/go?next=/a?key=qwertyuiop',
    'https://example.org/go?next=%2Fa%3Fkey%3Dqwertyuiop',
    '/search?session=qwertyuiop',
  ];
  for (const text of texts) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
  await assertScrubbedAndRejected({ content: [{ type: 'text', text: url }] }, /qwertyu/, ['ke']);

  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => `Open ${url}&sort=name#top now`);
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    'Open https://example.org/search?page=2&key=[REDACTED]&sort=name#top now');
});

test('applies the query parameter policy to encoded names and separators', async () => {
  const base = 'https://example.org/search?page=2';
  const urls = [
    `${base}&k%65y=qwertyuiop`,
    'https://example.org/search?%61piKey=qwertyuiop&page=2',
    `${base}%26k%65y%3Dqwertyuiop`,
    'https://example.org/go?next=%2Fa%3Fk%2565y%3Dqwertyuiop',
    // The value holds an encoded separator, so the rest of it must go as well.
    `${base}&k%65y=ab%26qwertyuiop`,
  ];
  for (const url of urls) {
    await assertScrubbedAndRejected({ url }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `Open ${url} now` }] }, /qwertyu/);
    await assertScrubbedAndRejected({ url, content: [{ type: 'text', text: url }] }, /qwertyu/);
  }
  const texts = [
    `Result: {"link":"${base}\\u0026key\\u003dqwertyuiop"}`,
    `Result: {"link":"${base}\\u0026key\\u003dab%26qwertyuiop"}`,
    `Result: {"link":"${base}\\u0026k\\u0065y=qwertyuiop"}`,
    `Result: {"link":"${base}\\\\u0026k%65y\\\\u003dqwertyuiop"}`,
    `Open ${base}&#38;key&#x3d;qwertyuiop now`,
    `Open ${base}&amp;k%65y=qwertyuiop now`,
  ];
  for (const text of texts) {
    await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
    await assertScrubbedAndRejected({ url: text }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/, ['ke']);
  }

  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => `Open ${base}&k%65y=ab%26qwertyuiop&s%6Frt=a%26b#top now`);
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    `Open ${base}&k%65y=[REDACTED]&s%6Frt=a%26b#top now`);
});

test('keeps a credential name tied to its value in JSON inside prose', async () => {
  const pairs = [
    '{"name":"apiKey","value":"qwertyuiop"}',
    '{"value":"qwertyuiop","name":"apiKey"}',
    '{"key":"apiKey","value":"qwertyuiop"}',
    '{"name":"Authorization","value":"qwertyuiop"}',
    '{"headers":[{"name":"Set-Cookie","value":"qwertyuiop"}]}',
    '{ "Name": "x-api-key", "Value": "ab\\"qwertyuiop" }',
    '{"name":"api\\u004bey","value":"ab\\"qwertyuiop"}',
    '{"name":"apiKey","value":{"nested":["qwertyuiop"]}}',
    '{"apiKey":{"nested":["qwertyuiop"]}}',
    '{"credentials":{"user":"qwertyuiop"}}',
    "{'name': 'apiKey', 'value': 'qwertyuiop'}",
    '{name: apiKey, value: qwertyuiop}',
    JSON.stringify({ text: '{"name":"apiKey","value":"ab\\"qwertyuiop"}' }),
  ];
  const texts = pairs.flatMap(pair => [
    pair, `Result: ${pair}`, `Use {id} or [1], don't stop: ${pair} and {"ok":true}`,
    `Result: ${JSON.stringify(pair).slice(1, -1)}`, `Open { then ${pair}`,
  ]);
  texts.push('Result: {"name":"apiKey","value":"qwertyuiop"', 'Result: [{"name":"apiKey","value":"qwertyuiop');
  for (const text of texts) {
    // Whole texts that are not JSON objects still go through the prose path.
    for (const secrets of [[], ['api'], ['Auth', 'Key']])
      await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/, secrets);
  }
  await assertScrubbedAndRejected({ key: 'apiKey', value: 'qwertyuiop' }, /qwertyu/);
  await assertScrubbedAndRejected({ 'password?': 'qwertyuiop' }, /qwertyu/);

  // This is how the leak looked on disk.
  for (const response of ['Result: {"name":"[REDACTED]Key","value":"qwertyuiop"}', { name: '[REDACTED]Key', value: 'qwertyuiop' }]) {
    const entries = [{ kind: 'tool', name: 'read', request: {}, response }];
    for (const secrets of [[], ['api']])
      assert.throws(() => validateCassette({ format: 'casewright-cassette/v1', entries }, { secrets }), /unscrubbed data/);
  }
});

test('applies the query parameter policy behind any spelling of an HTML character reference', async () => {
  const base = 'https://example.org/search?page=2';
  const separators = [
    '&#x0026;', '&#x00026;', '&#X26;', '&#0038;', '&#000038;', '&#38;', `&#${'0'.repeat(500)}38;`, `&#x${'0'.repeat(500)}26;`,
    // HTML also reads these references without the semicolon.
    '&#x0026', '&#0038', '&#38', '&amp', '&AMP;',
  ];
  const urls = [
    ...separators.map(separator => `${base}${separator}key=qwertyuiop`),
    `${base}&#x0026;key&#x003d;qwertyuiop`,
    `${base}&#0038;k&#x00065;y&#0061;qwertyuiop`,
    `${base}&#x0026;k&#0037;65y=qwertyuiop`,
    `${base}&amp;#x0026;key=qwertyuiop`,
    `${base}&k&percnt;65y&equals;qwertyuiop`,
  ];
  for (const url of urls) {
    const text = `<a href="${url}">Open</a>`;
    await assertScrubbedAndRejected({ url }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
    await assertScrubbedAndRejected({ url, content: [{ type: 'text', text }] }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/, ['ke']);
  }
  await assertScrubbedAndRejected('Result: &#x007b;&#0034;name&#0034;:&#0034;apiKey&#0034;,&#0034;value&#0034;:&#0034;qwertyuiop&#0034;}', /qwertyu/);
  await assertScrubbedAndRejected('Result: &lcub;&quot;name&quot;&colon;&quot;apiKey&quot;&comma;&quot;value&quot;&colon;&quot;qwertyuiop&quot;&rcub;', /qwertyu/);

  // Characters of any width, and numbers that are not characters, keep the value in its place.
  for (const other of ['&#x1F600;', '&#128512;', '&#0;', '&#xD800;', '&#x110000;', `&#${'9'.repeat(500)};`, '&#x20AC']) {
    const recorder = recordCassette();
    await recorder.call('tool', 'read', {}, async () => `${other} ${base}&#x0026;key=qwertyuiop&#0038;sort=name ${other}`);
    assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
      `${other} ${base}&#x0026;key=[REDACTED]&#0038;sort=name ${other}`);
  }
});

test('keeps a credential name tied to its value in JSON inside quoted strings', async () => {
  const double = '{"name":"apiKey","value":"qwertyuiop"}';
  const single = "{'name':'apiKey','value':'qwertyuiop'}";
  const texts = [
    `Result: ['${double}']`,
    `Result: {"note":"${single}"}`,
    `Result: ["${single}"]`,
    `Result: {'note':'${double}'}`,
    `Result: [1, ['ok', {"items":['first', 'Saw ${double} here']}]]`,
    `Result: {"note":"[{'headers':[${single}]}]"}`,
    `Result: ['{"value":"qwertyuiop","key":"x-api-key"}']`,
    `Result: ['{"credentials":{"user":"qwertyuiop"}}']`,
    `Result: ['${double}'`,
    `Result: ['${double}`,
    // The quoted text is a name.
    `Result: {"${single}":1}`,
    // Each level is quoted inside the one before it.
    `Result: ['${JSON.stringify({ note: double })}']`,
    `Result: ['${JSON.stringify({ note: JSON.stringify([single]) })}']`,
    `Result: {"note":"['{\\"name\\":\\"apiKey\\",\\"value\\":\\"qwertyuiop\\"}']"}`,
    // The inner quotes are not escaped, so they end the outer string early.
    `Result: {"note":"${double}"}`,
    `Result: ['${single}']`,
    `Result: ['''${double}''']`,
  ];
  for (const text of texts) {
    for (const secrets of [[], ['api'], ['Key']]) {
      await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/, secrets);
      await assertScrubbedAndRejected({ content: [{ type: 'text', text: JSON.stringify({ text }) }] }, /qwertyu/, secrets);
    }
  }

  // This is how the leak looked on disk.
  const entries = [{ kind: 'tool', name: 'read', request: {}, response: `Result: ['{"name":"[REDACTED]Key","value":"qwertyuiop"}']` }];
  for (const secrets of [[], ['api']])
    assert.throws(() => validateCassette({ format: 'casewright-cassette/v1', entries }, { secrets }), /unscrubbed data/);

  const recorder = recordCassette({ secrets: ['api'] });
  await recorder.call('tool', 'read', {}, async () => `Result: ['${double}', '{"name":"color","value":"blue"}', "it's [ok]"]`);
  assert.equal(await replayCassette(recorder.cassette(), { secrets: ['api'] }).call('tool', 'read', {}, offline),
    `Result: ['{"name":"[REDACTED]Key","value":"[REDACTED]"}', '{"name":"color","value":"blue"}', "it's [ok]"]`);
});

test('keeps ordinary JSON and encoded URLs inside prose unchanged', async () => {
  const texts = [
    'Result: {"name":"color","value":"blue","usage":{"totalTokens":12}} [1] {id}',
    'Result: {"name":"apiKey","type":"string","required":true}',
    'Open https://example.org/?q=a%26b&s%6Frt=name\\u0026page\\u003d2 or C:\\temp\\new, 100% done',
  ];
  for (const text of texts) {
    const recorder = recordCassette();
    await recorder.call('tool', 'read', {}, async () => text);
    assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline), text);
  }
  const recorder = recordCassette({ secrets: ['api'] });
  await recorder.call('tool', 'read', {}, async () => 'Result: {"name":"apiKey","value":"qwertyuiop","count":2}');
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    'Result: {"name":"[REDACTED]Key","value":"[REDACTED]","count":2}');
});

test('scrubbed JSON text stays valid and keeps its ordinary values', async () => {
  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => '{"apiKey":"abcdefgqwertyu","token":null,"totalTokens":12,"count":2}');
  const text = await replayCassette(recorder.cassette()).call<string>('tool', 'read', {}, offline);
  assert.deepEqual(JSON.parse(text), { apiKey: '[REDACTED]', token: null, totalTokens: 12, count: 2 });
  // Rewriting this text would silently change the number.
  await assert.rejects(recorder.call('tool', 'read', {}, async () => '{"apiKey":"abcdefgqwertyu","id":12345678901234567890}'),
    { message: 'Cassette cannot scrub JSON text that holds very large numbers.' });
});

test('strict replay refuses arguments it cannot compare after redaction', async () => {
  const recorder = recordCassette();
  await recorder.call('tool', 'get_object', { bucket: 'demo', key: 'one.txt' }, async () => 'First');
  const cassette = recorder.cassette();
  for (const key of ['two.txt', 'one.txt']) {
    const replay = replayCassette(cassette);
    await assert.rejects(replay.call('tool', 'get_object', { bucket: 'demo', key }, offline),
      { message: 'Cassette mismatch at call 1: redacted arguments cannot be compared.' });
    assert.throws(() => replay.finish(), /cannot be compared/);
  }
  const allowed = replayCassette(cassette, { allowRedacted: true });
  assert.equal(await allowed.call('tool', 'get_object', { bucket: 'demo', key: 'one.txt' }, offline), 'First');
});

test('recording, replay and validation all reject a __proto__ key', async () => {
  const value = JSON.parse('{"nested":{"__proto__":{"a":1}}}');
  const message = 'Cassette values cannot use the key __proto__.';
  const recorder = recordCassette();
  await assert.rejects(recordCassette().call('tool', 'read', value, offline), { message });
  await assert.rejects(recordCassette().call('tool', 'read', {}, async () => value), { message });
  await recorder.call('tool', 'read', { nested: {} }, async () => 'ok');
  await assert.rejects(replayCassette(recorder.cassette()).call('tool', 'read', value, offline), { message });
  for (const fields of [{ request: value, response: null }, { request: {}, response: value }]) {
    const input = { format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', ...fields }] };
    assert.throws(() => validateCassette(input), { message: 'Invalid cassette.' });
  }
});

test('scrubs configured secrets of any length and refuses blank ones', async () => {
  const secrets = ['qwertyu', '90210'];
  const response = { text: 'Use qwertyu now or password=qwertyuTail', json: '{"note":"qwertyu"}', zip: 90210, qwertyu: true };
  const recorder = recordCassette({ secrets });
  await recorder.call('tool', 'read qwertyu', {}, async () => response);
  const cassette = recorder.cassette();
  assert.doesNotMatch(JSON.stringify(cassette), /qwertyu|90210|Tail/);
  validateCassette(cassette, { secrets });
  for (const value of Object.values(response).slice(0, 3)) {
    const input = { format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', request: {}, response: value }] };
    assert.throws(() => validateCassette(input, { secrets }), /unscrubbed data/);
  }
  for (const secret of ['', '  ', undefined]) {
    const message = 'Cassette secrets must be non-blank text.';
    assert.throws(() => recordCassette({ secrets: [secret] }), { message });
    assert.throws(() => replayCassette(cassette, { secrets: [secret] }), { message });
  }
});

test('leaves JSON text valid when a value only ends with a credential label', async () => {
  const recorder = recordCassette();
  const text = '{"prompt":"Enter password:","next":"Enter token: ","count":1}';
  await recorder.call('tool', 'read', {}, async () => text);
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline), text);
});

test('a call that cannot be read fails the whole session', async () => {
  const value = JSON.parse('{"__proto__":1}');
  const replay = replayCassette(recordCassette().cassette());
  await assert.rejects(replay.call('tool', 'extra', value, offline), /__proto__/);
  await assert.rejects(replay.call('tool', 'extra', {}, offline), /__proto__/);
  assert.throws(() => replay.finish(), /__proto__/);

  const recorder = recordCassette();
  await assert.rejects(recorder.call('tool', 'extra', value, offline), /__proto__/);
  assert.throws(() => recorder.cassette(), { message: 'Cassette has an unfinished call.' });
});

test('keeps every entry of a map whose keys are redacted', async () => {
  const recorder = recordCassette({ secrets: ['configured-one', 'configured-two'] });
  await recorder.call('tool', 'lookup', {}, async () => ({
    'jane.doe@example.com': { order: 1 }, 'sam.roe@example.com': { order: 2 },
    'configured-one': { order: 3 }, 'configured-two': { order: 4 },
  }));
  const saved = JSON.stringify(recorder.cassette());
  assert.doesNotMatch(saved, /example|configured/);
  assert.deepEqual(await replayCassette(JSON.parse(saved)).call('tool', 'lookup', {}, offline), {
    '[REDACTED]': { order: 1 }, '[REDACTED] 2': { order: 2 }, '[REDACTED] 3': { order: 3 }, '[REDACTED] 4': { order: 4 },
  });
});

test('keeps ordinary values that only resemble private data', async () => {
  const response = { text: 'Basic plan, zod@4.6.7, @playwright/test, 1735300000000', at: '2026-01-02T03:04:05Z' };
  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => response);
  assert.deepEqual(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline), response);
});

test('mismatch errors do not repeat private data', async () => {
  const replay = replayCassette(recordCassette().cassette());
  await assert.rejects(replay.call('tool', 'mail jane.doe@example.com', {}, offline),
    { message: 'Cassette mismatch at call 1: expected no further calls, received tool mail [REDACTED].' });
});

test('flags recorded media for review because it cannot be scrubbed', async () => {
  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => ({ text: 'ok' }));
  assert.equal(recorder.reviewRequired(), false);
  await recorder.call('tool', 'screenshot', {}, async () => ({ type: 'image', mimeType: 'image/png', data: 'AAAA' }));
  assert.equal(recorder.reviewRequired(), true);
});

test('validation accepts a recorded cassette and rejects malformed ones', async () => {
  const cassette = await recordSession();
  assert.deepEqual(validateCassette(JSON.parse(JSON.stringify(cassette))), cassette);

  const entry = { kind: 'tool', name: 'ping', request: {}, response: null };
  const { response, ...unanswered } = entry;
  const format = 'casewright-cassette/v1';
  let deep: unknown = null;
  for (let i = 0; i < 20000; i++) deep = [deep];
  const invalid = [
    null, [], '{}', { entries: [] }, { format: 'casewright-cassette/v2', entries: [] }, { format, entries: {} },
    { format, entries: [], extra: true }, { format, entries: [unanswered] },
    { format, entries: [{ ...entry, error: 'Both' }] }, { format, entries: [{ ...unanswered, error: 1 }] },
    { format, entries: [{ ...entry, kind: 'http' }] }, { format, entries: [{ ...entry, name: '' }] },
    { format, entries: [{ ...entry, extra: true }] }, { format, entries: [{ ...entry, response: deep }] },
  ];
  for (const input of invalid) {
    assert.throws(() => validateCassette(input), { message: 'Invalid cassette.' });
    assert.throws(() => replayCassette(input), { message: 'Invalid cassette.' });
  }
});

test('validation rejects a cassette that still holds private data', () => {
  for (const response of ['jane.doe@example.com', { apiKey: 'short' }, 'Bearer synthetic.token.123']) {
    const input = { format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', request: {}, response }] };
    assert.throws(() => validateCassette(input), { message: 'Cassette contains unscrubbed data. Record it again.' });
  }
});

test('createProvider records proposals and replays a remote adapter without its SDK or key', async () => {
  const { signal } = new AbortController();
  const request: CheckRequest = { kind: 'check', observation: 'Demo' };
  const recorder = recordCassette();
  const live = await createProvider('mock', { cassette: recorder });
  const proposal = await requestProposal(live, request, signal);
  const cassette = recorder.cassette();
  assert.deepEqual(cassette.entries, [{ kind: 'llm', name: 'mock', request, response: proposal }]);

  cassette.entries[0].name = 'claude';
  const cassetteReplay = replayCassette(cassette);
  const replayed = await createProvider('claude', { env: {}, load: offline, cassette: cassetteReplay });
  assert.deepEqual(await requestProposal(replayed, request, signal), proposal);
  cassetteReplay.finish();
  await assert.rejects(replayed.propose(request, signal), /mismatch at call 2/);
});

test('a cassette does not enable an unavailable or unknown adapter', async () => {
  const recorder = recordCassette();
  await assert.rejects(createProvider('openai', { env: {}, cassette: recorder }), { message: 'Agent adapter unavailable.' });
  const replay = replayCassette(recorder.cassette());
  await assert.rejects(createProvider('other', { env: {}, cassette: replay }), { message: 'Unknown agent adapter.' });
});
