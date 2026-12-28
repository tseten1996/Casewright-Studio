import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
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

async function assertUnchanged(response: unknown) {
  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => response);
  assert.deepEqual(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline), response);
}

test('ignores the tabs and line breaks that URL parsing removes', async () => {
  const base = 'https://example.org/search?page=2';
  const breaks = ['&#9;', '&#10;', '&#13;', '&Tab;', '&NewLine;', '&#x9;', '&#xA;', '&#x0000d;', '&#0009;', '&#9', '&amp;#9;', '\t', '\n', '\r\n'];
  const urls = breaks.flatMap(gap => [
    `${base}&k${gap}ey=qwertyuiop`,
    `${base}&${gap}key${gap}=${gap}qwertyuiop`,
    `${base}&key=ab${gap}qwertyuiop`,
    `https://demo:ab${gap}qwertyuiop@localhost:8443/status`,
  ]);
  for (const url of urls) {
    const text = `<a href="${url}">Open</a>`;
    await assertScrubbedAndRejected({ url }, /qwertyu/);
    for (const secrets of [[], ['ke']]) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/, secrets);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `Result: ${JSON.stringify({ url })}` }] }, /qwertyu/);
  }
  await assertScrubbedAndRejected(`Open ${base}&k\ney=qwertyuiop now`, /qwertyu/);
  await assertScrubbedAndRejected(`Open ${base}&k&#9;ey=qwertyuiop now`, /qwertyu/);
  await assertScrubbedAndRejected('Mail jane@exam&#10;ple.org now', /jane|ple\.org/);

  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => `Open ${base}&k&#9;ey=qwertyuiop&sort=name\nThen ${base}&key=qwertyuiop\nand stop`);
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    `Open ${base}&k&#9;ey=[REDACTED]&sort=name\nThen ${base}&key=[REDACTED]\nand stop`);
});

test('applies one credential name policy to fields, pairs, prose and URLs', async () => {
  for (const name of ['accessKey', 'access_key', 'access-key', 'AccessKey', 'awsAccessKey', 'privateKey', 'apiKey', 'passphrase']) {
    const pair = JSON.stringify({ name, value: 'qwertyuiop' });
    const responses = [
      { [name]: 'qwertyuiop' }, { [name]: { nested: ['qwertyuiop'] } }, { name, value: 'qwertyuiop' },
      ...[
        JSON.stringify({ [name]: 'qwertyuiop' }), `Result: {"${name}":"qwertyuiop"}`, `Result: {"${name}":{"nested":["qwertyuiop"]}}`,
        `Result: {\\"${name}\\":\\"qwertyuiop\\"}`, `Set "${name}": "qwertyuiop"`, `Set ${name}=qwertyuiop`, `/search?${name}=qwertyuiop`,
        `Result: ${pair}`, `Result: ['${pair}']`, `Result: ${JSON.stringify({ note: pair })}`, `Result: {"note":"${pair}"}`,
      ].map(text => ({ content: [{ type: 'text', text }] })),
    ];
    for (const response of responses)
      for (const secrets of [[], ['api'], ['access'], ['Key']]) await assertScrubbedAndRejected(response, /qwertyu/, secrets);
  }
});

test('recognizes name and value pairs whose own field names are encoded', async () => {
  const pairs = [
    { name: 'accessKey', 'v%61lue': 'qwertyuiop' }, { 'n&#x61;me': 'accessK&#101;y', 'v&#x61;lue': 'qwertyuiop' },
    { 'na\u0000me': 'accessKey', 'val\nue': 'qwertyuiop' },
  ];
  for (const pair of pairs) {
    const text = JSON.stringify(pair);
    for (const response of [pair, text, `Result: ${text}`, JSON.stringify({ note: text }), `Result: ${JSON.stringify({ note: text })}`])
      for (const secrets of [[], ['access']]) await assertScrubbedAndRejected({ content: [{ type: 'text', text: response }] }, /qwertyu/, secrets);
  }
});

test('scrubs credentials in the user part of a URL', async () => {
  const urls = [
    'https://demo:qwertyuiop@localhost:8443/status',
    'https://demo:qwertyuiop@127.0.0.1/status',
    'https://demo:qwertyuiop@[::1]:8443/status',
    'https://demo:qwertyuiop@example.org',
    'postgres://demo:qwertyuiop@db/app',
    '//demo:qwertyuiop@localhost/status',
    // Tokens are often sent as the user name.
    'https://qwertyuiop@localhost/status',
    'https://qwertyuiop:x-oauth-basic@localhost/status',
    'https://demo:ab@qwertyuiop@localhost/status',
    "https://demo:ab'qwertyuiop@localhost/status",
    // Browsers accept any number of slashes, in either direction.
    'https:demo:qwertyuiop@localhost/status',
    'https:\\\\demo:qwertyuiop@localhost/status',
    'https:\\/\\/demo:qwertyuiop@localhost\\/status',
    'https://demo%3Aqwertyuiop%40localhost/status',
    'https://demo:ab%2Fqwertyuiop@localhost/status',
    'https%3A%2F%2Fdemo%3Aqwertyuiop%40localhost%2Fstatus',
    'https&colon;&sol;&sol;demo&#58;qwertyuiop&commat;localhost/status',
    'https://demo:ab&#9;qwertyuiop@localhost/status',
    'ht&Tab;tps:/&NewLine;/demo:qwertyuiop@localhost/status',
  ];
  for (const url of urls) {
    await assertScrubbedAndRejected({ url }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `Open ${url} now` }] }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `Result: ${JSON.stringify({ url })}` }] }, /qwertyu/, ['demo']);
  }
  // A whole string can hold characters that would end a URL in prose.
  for (const url of ['https://demo:ab qwertyuiop@localhost/', 'https://demo:ab"qwertyuiop@localhost/', 'https://demo:ab<qwertyuiop@localhost/'])
    await assertScrubbedAndRejected({ url }, /qwertyu/);
  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => `Open ${urls[0]} now`);
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline), 'Open https://[REDACTED]@localhost:8443/status now');
});

test('scrubs personal data written with HTML character references', async () => {
  const ats = ['&commat;', '&#64;', '&#x40;', '&#X0040;', '&#00064', '&amp;commat;', '%40', '\\u0040'];
  const dots = ['&period;', '&#46;', '&#x2e;', '&#x002E;', '&amp;period;'];
  const emails = [
    ...ats.map(at => `jane${at}example.org`), ...dots.map(dot => `jane@example${dot}org`),
    'jane&period;doe&commat;example&period;org', '&#106;ane&commat;example&period;org', 'jane&commat;ex&shy;ample.org', 'jane@ex\u200bample.org',
  ];
  for (const email of emails) {
    await assertScrubbedAndRejected({ email: { value: email } }, /jane|ample/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `Mail ${email} now` }] }, /jane|ample/);
  }
  await assertScrubbedAndRejected('SSN 123&#45;45&#x2d;6789', /6789/);
});

test('removes a URL or credential whose encoding cannot be read', async () => {
  const urls = [
    'https://example.org/search?page=2&p&unknown;ssword=qwertyuiop',
    'https://example.org/search?page=2&k&#xzz;ey=qwertyuiop',
    'https://example.org/search?page=2&k&#;ey=qwertyuiop',
    'https://example.org/search?page=2&k&#0;ey=qwertyuiop',
    'https://example.org/search?page=2&k\u0000ey=qwertyuiop',
    'https://example.org/search?page=2&p\u0007ssword=qwertyuiop',
    'https://example.org/search?page=2&p%00ssword=qwertyuiop',
    'https://example.org/search?q=a%20b&p%1Fssword=qwertyuiop',
    'https://example.org/search?page=2&k%zzey=qwertyuiop',
    '/search?page=2&p&constructor;ssword=qwertyuiop',
  ];
  for (const url of urls) {
    await assertScrubbedAndRejected({ url }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `<a href="${url}">Open</a>` }] }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `Open ${url} now` }] }, /qwertyu/, ['7']);
  }
  const texts = [
    'Set pass&unknown;word=qwertyuiop', 'Set api\u0000Key: qwertyuiop', 'Set password=ab&unknown;qwertyuiop',
    'Set pass\u001b[1mword\u001b[0m=qwertyuiop', 'Result: {"access&unknown;Key":"qwertyuiop"}', 'Mail qwertyuiop&unknown;@example.org',
  ];
  for (const text of texts) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
  await assertScrubbedAndRejected({ 'access\u0000Key': 'qwertyuiop' }, /qwertyu/);

  // Encoded too many times to read at all.
  const deep = `https://example.org/?k%${'25'.repeat(40)}65y=qwertyuiop`;
  const message = 'Cassette text is encoded too many times to scrub.';
  await assert.rejects(recordCassette().call('tool', 'read', {}, async () => deep), { message });
  const entries = [{ kind: 'tool', name: 'read', request: {}, response: deep }];
  assert.throws(() => validateCassette({ format: 'casewright-cassette/v1', entries }), { message });
});

test('reads percent-encoded bytes as UTF-8 and removes a URL whose bytes are not', async () => {
  for (const url of ['https://example.org/?q=caf%C3%A9Bleu', 'https://example.org/caf%c3%a9Bleu', 'https://example.org/?q=caf%25C3%25A9Bleu']) {
    await assertScrubbedAndRejected({ url }, /Bleu/, ['caféBleu']);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `Open ${url} now` }] }, /Bleu/, ['caféBleu']);
  }
  await assertScrubbedAndRejected('https://example.org/?q=%E5%AF%86%F0%9F%94%91end', /%|end/, ['密🔑end']);

  const gaps = [
    // Invisible characters.
    '%E2%80%8B', '%e2%80%8d', '%EF%BB%BF', '%C2%AD', '%25E2%2580%258B', '&percnt;E2%80%8B',
    // Bytes that cannot appear, are cut short, start in the middle, are longer than needed, or spell a surrogate.
    '%FF', '%C3', '%80', '%E2%80', '%C0%80', '%E0%80%80', '%ED%A0%80', '%F4%90%80%80', '%25FF', '%EF%BF%BD',
  ];
  for (const gap of gaps) {
    for (const url of [`https://example.org/?k${gap}ey=qwertyuiop`, `/search?page=2&k${gap}ey=qwertyuiop`]) {
      await assertScrubbedAndRejected({ url }, /qwertyu/);
      await assertScrubbedAndRejected({ content: [{ type: 'text', text: `<a href="${url}">Open</a>` }] }, /qwertyu/);
    }
  }

  // Only the value goes, so the characters before it still map to their own places.
  const recorder = recordCassette({ secrets: ['caféBleu'] });
  await recorder.call('tool', 'read', {}, async () => 'https://example.org/%F0%9F%94%91/?a=%C3%A9&q=caf%C3%A9Bleu&k%E2%80%8Bey=qwertyuiop&sort=%C3%A9#top');
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    'https://example.org/%F0%9F%94%91/?a=%C3%A9&q=[REDACTED]&k%E2%80%8Bey=[REDACTED]&sort=%C3%A9#top');
  for (const url of ['https://example.org/caf%C3%A9?q=%E5%AF%86%20%F0%9F%94%91&sort=%C3%BC', 'https://example.org/?q=na%C3%AFve%E2%80%99s'])
    await assertUnchanged({ url, content: [{ type: 'text', text: `Open ${url} now` }] });
});

test('scrubs a URL password that holds spaces inside a quoted value', async () => {
  const urls = [
    'https://demo:ab qwertyuiop@localhost/status', 'https://demo:ab cd qwertyuiop@example.org', 'postgres://demo:ab qwertyuiop@db/app',
    'https://demo:12 qwertyuiop@localhost/status', 'https://demo: qwertyuiop@localhost/status', 'https://de mo:qwertyuiop@localhost/status',
    '//demo:ab qwertyuiop@localhost/status', 'https:demo:ab qwertyuiop@localhost/status',
  ];
  for (const url of urls) {
    const texts = [
      `<a href="${url}">Open</a>`, `<a href='${url}'>Open</a>`, `<a href=" ${url}">Open</a>`, `Result: {"url":"${url}"}`, `Result: {'url':'${url}'}`,
      `Result: {\\"url\\":\\"${url}\\"}`, `Result: ${JSON.stringify({ note: JSON.stringify({ url }) })}`, `&lt;a href=&quot;${url}&quot;&gt;`,
      `Result: {"url":"${url}`, `Run \`${url}\` now`,
    ];
    await assertScrubbedAndRejected({ url }, /qwertyu/);
    for (const text of texts) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
  }
  const texts = [
    // The space or a quote inside the password is encoded. An encoded quote does not end the value.
    '<a href="https://demo:ab&#32;qwertyuiop@localhost/">Open</a>', '<a href="https://demo:ab&#34; qwertyuiop@localhost/">Open</a>',
    '<a href="https://demo:ab&quot; qwertyuiop@localhost/">Open</a>', 'Result: {"url":"https://demo:ab\\" qwertyuiop@localhost/"}',
    'Result: {"url":"https:\\/\\/demo:ab\\u0020qwertyuiop@localhost\\/"}', "Result: {'url':'https://demo:ab\\' qwertyuiop@localhost/'}",
    `Result: ${JSON.stringify({ note: JSON.stringify({ url: 'https://demo:ab" qwertyuiop@localhost/' }) })}`,
  ];
  for (const text of texts) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);

  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => `<a href="${urls[0]}">Open</a> or {"url":"${urls[0]}"}`);
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    '<a href="https://[REDACTED]@localhost/status">Open</a> or {"url":"https://[REDACTED]@localhost/status"}');
  for (const text of [
    'Open "https://localhost:3000" and "zod@4": ready', 'Result: {"text":"http://localhost:4387 runs zod@4","next":"https://example.org runs zod@4"}',
    '<a href="https://example.org">Open</a>: zod@4', 'Result: {"url":"https://example.org","note":"use: zod@4"}',
  ]) await assertUnchanged({ content: [{ type: 'text', text }] });
});

test('replays a URL whose query data only looks like an unknown HTML reference', async () => {
  const urls = [
    'https://example.org/?q=one%26two%3Bthree', 'https://example.org/?q=one%26two%3Bthree&sort=name', 'https://example.org/?q=one%26two%3Bthree%3Dfour',
    'https://example.org/?q=one%2526two%253Bthree', 'https://example.org/?a=1&two%3Bthree', 'https://example.org/?q=one%26two;three',
    'https://example.org/?q=one%26%23two%3Bthree',
  ];
  for (const url of urls) {
    const request = { url, content: [{ type: 'text', text: `<a href="${url}">Open</a>` }] };
    const recorder = recordCassette();
    await recorder.call('tool', 'open', request, async () => 'ok');
    const cassette = JSON.parse(JSON.stringify(recorder.cassette()));
    assert.deepEqual(cassette.entries[0].request, request);
    const replay = replayCassette(cassette);
    assert.equal(await replay.call('tool', 'open', request, offline), 'ok');
    replay.finish();
  }
  const unreadable = [
    // Markup, in any spelling that HTML or JSON readers undo.
    'https://example.org/?q=qwertyuiop&two;three', 'https://example.org/?q=qwertyuiop&amp;two;three', 'https://example.org/?q=qwertyuiop\\u0026two;three',
    'https://example.org/?q=qwertyuiop&#two;three',
    // A parameter name that cannot be read, also in an encoded address.
    'https://example.org/?p%26two%3Bssword=qwertyuiop', 'https://example.org/?p&two%3Bssword=qwertyuiop',
    'https://example.org/?next=%2Fa%3Fp%26two%3Bssword%3Dqwertyuiop', 'https://example.org/?q=1%26pass%26two%3Bword%3Dqwertyuiop',
    // Encoded data can still hold characters that cannot be read.
    'https://example.org/?q=qwertyuiop%26two%3B%00', 'https://example.org/?q=qwertyuiop%26two%3B%FF',
  ];
  for (const url of unreadable) {
    await assertScrubbedAndRejected({ url }, /qwertyu/);
    await assertScrubbedAndRejected({ content: [{ type: 'text', text: `<a href="${url}">Open</a>` }] }, /qwertyu/);
  }
});

test('scrubs long hostile bytes, quotes and encoded references in reasonable time', async () => {
  const texts = [
    '%C3'.repeat(17_000), '%F0%9F'.repeat(8_000), '%E2%80%8B'.repeat(5_000), '"https://a:'.repeat(5_000), '"'.repeat(50_000), '"\\"'.repeat(17_000),
    '"https://' + 'a:'.repeat(25_000), "'\"https:".repeat(6_000), '%26two%3B'.repeat(5_000), '%26' + 'a'.repeat(50_000), '"&quot;'.repeat(7_000),
  ];
  for (const text of texts) {
    const started = performance.now();
    await recordCassette().call('tool', 'read', {}, async () => 'https://example.org/?page=2&' + text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 5_000, `${JSON.stringify(text.slice(0, 12))} took ${Math.round(elapsed)} ms`);
  }
});

test('keeps ordinary text, URLs and character references unchanged', async () => {
  const texts = [
    'Fish &amp; chips&nbsp;&mdash; caf&eacute; &copy; 2026, &alpha;=0.05, AT&T; 100% done',
    'Ready?\nkey=blue\tnext\r\nstatus: ok',
    'One\u0000two\u0007three, \u{1F468}\u200d\u{1F469}\u200d\u{1F467}',
    'https://example.org/a\nhttps://example.org/b?page=2\nhttps://localhost:8443/c',
    'Open https://example.org/a?page=2&copy=1&#top, https://example.org/caf%C3%A9?q=100%25&sort=name or http://localhost:3000/@demo/react@18.3.1',
    '<p>See <a href="https://example.org/?a=1&amp;b=2">caf&eacute;&nbsp;&rarr;</a>&nbsp;https://example.org/b&nbsp;&hellip;</p>',
    '\u001b[32mhttps://localhost:3000/\u001b[0m ready',
    'Ready at http://localhost:4387\nzod@4 installed',
    'http://localhost:4387 runs zod@4',
    'Use npm:react@18.3.1 and C:\\build\\file.txt',
    '{"public":{"name":"color","value":"blue"},"url":"https://example.org/?page=2"}',
  ];
  for (const text of texts) await assertUnchanged({ url: text, content: [{ type: 'text', text }] });
});

test('scrubs long hostile text in reasonable time', async () => {
  const size = 50_000;
  const texts = [
    '&#' + '0'.repeat(size) + '9;', '&'.repeat(size), '?'.repeat(size), '&#'.repeat(size), '&unknown;'.repeat(5_000), 'https:'.repeat(size / 5),
    '://'.repeat(size / 3), '/'.repeat(size), '&\n'.repeat(size / 2), '"\n'.repeat(size / 2), '%'.repeat(size), '\u0000'.repeat(size),
    'a@'.repeat(size / 2), '\u001b['.repeat(size / 2), '{"a":"b"}'.repeat(2_000), `{"a":'"`.repeat(2_000),
  ];
  for (const text of texts) {
    const started = performance.now();
    try {
      await recordCassette().call('tool', 'read', {}, async () => 'https://example.org/?page=2&' + text);
    } catch (error) {
      assert.match(error.message, /too deep|too many times/);
    }
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 5_000, `${JSON.stringify(text.slice(0, 12))} took ${Math.round(elapsed)} ms`);
  }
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

test('scrubs a URL password after a user name that looks like a host', async () => {
  const urls = [
    'https://user.name:123 qwertyuiop@localhost/status', 'https://user.name:123 qwertyuiop@127.0.0.1/status', 'https://user.name: qwertyuiop@example.org',
    'https://localhost:123 qwertyuiop@localhost/status', 'https://user.name:123 a@4 qwertyuiop@localhost/status', 'https://user.name:123 qwertyuiop@4/status',
    'https://user.name:123 qwertyuiop @localhost/status', 'postgres://user.name:123 qwertyuiop@db/app',
  ];
  for (const url of urls) {
    await assertScrubbedAndRejected({ url }, /qwertyu/);
    for (const text of [url, `<a href="${url}">Open</a>`, `Open '${url}' now`, `Result: {"url":"${url}"}`, `Result: ${JSON.stringify({ note: JSON.stringify({ url }) })}`])
      await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
  }
  for (const text of [
    'http://localhost:4387 runs zod@4', 'https://example.org:8443 runs zod@4.1.0-beta.2, then stops', 'http://localhost:4387 runs zod@4 and react@18.3.1.',
    'Result: {"text":"http://127.0.0.1:4387 runs @playwright/test@1.50.0"}',
  ]) await assertUnchanged({ url: text, content: [{ type: 'text', text }] });
});

test('scrubs a whole query value that holds spaces inside a quoted URL', async () => {
  for (const value of [' qwertyuiop', 'ab qwertyuiop', 'ab  cd qwertyuiop', '[REDACTED] qwertyuiop', 'ab> qwertyuiop', 'ab%26 qwertyuiop']) {
    for (const url of [`https://example.org/?key=${value}`, `https://example.org/my files?page=2&key=${value}&sort=name#top`, `/search?key=${value}`,
      `search?key=${value}`, `https://example.org/?next=/a?key=${value}`, `https://example.org/? key =${value}`]) {
      const texts = [
        `<a href="${url}">Open</a>`, `<a href='${url}'>Open</a>`, `Result: {"url":"${url}"}`, `Result: {\\"url\\":\\"${url}\\"}`,
        `Result: ${JSON.stringify({ note: JSON.stringify({ url }) })}`, `&lt;a href=&quot;${url}&quot;&gt;`, `Result: {"url":"${url}`,
      ];
      await assertScrubbedAndRejected({ url }, /qwertyu/);
      for (const text of texts) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
    }
  }
  await assertScrubbedAndRejected('https://example.org/?key=ab qwertyuiop', /qwertyu/);
  await assertScrubbedAndRejected('Result: {"url":"https://example.org/?key=ab\\" qwertyuiop"}', /qwertyu/);

  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => '<a href="https://example.org/?key=ab qwertyuiop&sort=a b">Open</a> or {"url":"https://example.org/?key= qwertyuiop"}');
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    '<a href="https://example.org/?key=[REDACTED]&sort=a b">Open</a> or {"url":"https://example.org/?key=[REDACTED]"}');
  await assertUnchanged('Result: {"url":"https://example.org/?page=2 and more","text":"Ready? key=blue"}');
});

test('scrubs form-encoded secrets and URLs with invalid bytes after an encoded space', async () => {
  const secrets = ['café Bleu', 'a+b & cBleu'];
  const queries = [
    new URLSearchParams({ q: secrets[0] }).toString(), new URLSearchParams({ q: secrets[1] }).toString(), 'q=caf%C3%A9+Bleu',
    'page=2&amp;q=caf%C3%A9&#43;Bleu', 'q=caf%25C3%25A9%2BBleu', 'q=caf%C3%A9%20Bleu', 'q=a+b%20%26%20cBleu',
  ];
  for (const query of queries) {
    const url = `https://example.org/?${query}`;
    await assertScrubbedAndRejected({ url }, /Bleu/, secrets);
    for (const text of [`Open ${url} now`, `<a href="${url}">Open</a>`, `Result: ${JSON.stringify({ url })}`, query])
      await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /Bleu/, secrets);
  }
  await assertScrubbedAndRejected('https://example.org/?q=4111+1111+1111+1111', /1111/);

  // A plus sign is only a space in a query.
  const recorder = recordCassette({ secrets: ['one two'] });
  await recorder.call('tool', 'read', {}, async () => 'one+two https://example.org/one+two?q=one+two&sort=a+b#one+two');
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    'one+two https://example.org/one+two?q=[REDACTED]&sort=a+b#one+two');

  for (const value of ['one%20two%FFthree', 'one%20two%C3', 'one%22two%FFthree', 'one%0Atwo%FFthree', 'one&#32;two%FFthree', 'one%2520two%25FFthree', 'one+two%FFthree']) {
    const url = `https://example.org/?q=${value}`;
    await assertScrubbedAndRejected({ url }, /example|two/);
    for (const text of [`Open ${url} now`, `<a href="${url}">Open</a>`, `Result: ${JSON.stringify({ url })}`])
      await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /example|two/);
  }
  await assertScrubbedAndRejected('<a href="https://example.org/?q=one two%FFthree">Open</a>', /example|two/);
  await assertUnchanged({ url: 'https://example.org/?q=one%20two+three%2Bfour', text: 'Open https://example.org/?q=one%20%22two%22 or 1+1' });
});

test('scrubs whole sensitive header values in text', async () => {
  const headers = [
    'Authorization: ApiKey ZmFrZTpmYWtlqwertyuiop', 'authorization:Token qwertyuiop', 'Authorization: Digest username="demo", response="qwertyuiop"',
    'Proxy-Authorization: Negotiate qwertyuiop', 'Authorization: qwertyuiop', 'Cookie: lang=en; sessionid=qwertyuiop', 'cookie: a="b c"; sessionid=qwertyuiop',
    'Set-Cookie: sid=qwertyuiop; Path=/; HttpOnly', 'Set-Cookie: lang=en, sid=qwertyuiop', 'X-API-Key: ab;qwertyuiop', 'Cookie: [REDACTED]; sessionid=qwertyuiop',
  ];
  for (const header of headers) {
    const raw = `GET / HTTP/1.1\r\n${header}\r\nHost: example.org`;
    const texts = [
      header, raw, `Don't send ${header}`, `Result: ${JSON.stringify({ raw })}`, `Result: ${JSON.stringify({ note: JSON.stringify({ raw }) })}`,
      `Run curl -H '${header}' https://example.org`, `Run curl -H ${JSON.stringify(header)} https://example.org`, `See ${encodeURIComponent(header)} here`,
    ];
    for (const text of texts) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu|ZmFr/);
  }
  await assertScrubbedAndRejected('Authorization: ApiKey ZmFrZTpmYWtl', /ZmFr/);

  const recorder = recordCassette();
  await recorder.call('tool', 'read', {}, async () => 'Host: a\nCookie: lang=en; sessionid=qwertyuiop\nAccept: b\ncurl -H \'Authorization: ApiKey qwertyuiop\' example.org');
  assert.equal(await replayCassette(recorder.cassette()).call('tool', 'read', {}, offline),
    'Host: a\nCookie: [REDACTED]\nAccept: b\ncurl -H \'Authorization: [REDACTED]\' example.org');
  await assertUnchanged('Content-Type: text/html; charset=utf-8\nX-Request-Id: ab 12\nCookie:\nAuthorization: null');
});

test('scrubs header names and values listed as tuples', async () => {
  const responses = [
    { headers: [['X-API-Key', 'qwertyuiop']] }, { headers: [['Accept', 'b'], ['Cookie', 'lang=en; sid=qwertyuiop']] },
    { headers: [['Set-Cookie', ['sid=qwertyuiop']]] }, { headers: [['Set-Cookie', 'a', 'qwertyuiop']] }, [['Authorization', 'qwertyuiop']],
    { rawHeaders: ['Accept', 'b', 'X-API-Key', 'qwertyuiop'] },
  ];
  for (const response of responses) {
    const json = JSON.stringify(response);
    for (const secrets of [[], ['API']]) {
      await assertScrubbedAndRejected(response, /qwertyu/, secrets);
      for (const text of [json, `Result: ${json}`, `Result: ${JSON.stringify({ note: json })}`, `Result: ${json.replaceAll('"', "'")}`])
        await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/, secrets);
    }
  }
  const ordinary = { headers: [['Accept', 'text/html']], required: ['apiKey', 'name'], usage: [['totalTokens', 12], ['count', 2]] };
  await assertUnchanged(ordinary);
  await assertUnchanged(`Result: ${JSON.stringify(ordinary)}`);
});

test('scrubs payment cards stored as numbers', async () => {
  for (const card of [4111111111111111, 5555555555554444, 2223003122003222, 6011111111111117, 378282246310005]) {
    const leaked = new RegExp(String(card));
    for (const response of [{ content: card }, card, [card], JSON.stringify({ content: card }), `Result: {"content":${card}}`])
      await assertScrubbedAndRejected(response, leaked);
  }
  await assertUnchanged({ count: 12, at: 1735300000000, micros: 1735300000000000, seconds: 1735300000, ratio: 0.4111111111111111, max: Number.MAX_SAFE_INTEGER, low: -5 });
});

test('recording, replay and validation all reject numbers that JSON cannot hold', async () => {
  const message = 'Cassette values must be finite numbers.';
  const recorder = recordCassette();
  await recorder.call('tool', 'read', { limit: null }, async () => 'ok');
  const cassette = recorder.cassette();
  for (const value of [JSON.parse('{"limit":1e400}'), { limit: -Infinity }, { limit: NaN }, { limit: Object(Infinity) }]) {
    await assert.rejects(recordCassette().call('tool', 'read', value, offline), { message });
    await assert.rejects(recordCassette().call('tool', 'read', {}, async () => value), { message });
    const replay = replayCassette(cassette);
    await assert.rejects(replay.call('tool', 'read', value, offline), { message });
    assert.throws(() => replay.finish(), { message });
    for (const fields of [{ request: value, response: null }, { request: {}, response: value }]) {
      const input = { format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', ...fields }] };
      assert.throws(() => validateCassette(input), { message: 'Invalid cassette.' });
      assert.throws(() => replayCassette(input), { message: 'Invalid cassette.' });
    }
  }
  const text = '{"apiKey":"qwertyuiop","limit":1e400}';
  await assert.rejects(recordCassette().call('tool', 'read', text, offline));
  assert.throws(() => validateCassette({ format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', request: text, response: null }] }));
});

test('scrubs long runs of line breaks in linear time', async () => {
  async function fastest(text: string) {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      await recordCassette().call('tool', 'read', {}, async () => text);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }
  for (const gap of ['\n', '\r\n', '\t']) {
    const small = await fastest('line' + gap.repeat(8_000) + 'end');
    const large = await fastest('line' + gap.repeat(32_000) + 'end');
    // Linear work takes 4 times as long and quadratic work 16 times. The constant absorbs timer noise.
    assert.ok(large < small * 8 + 50, `${JSON.stringify(gap)} took ${Math.round(small)} ms, then ${Math.round(large)} ms`);
  }
  const hostile = [
    'https://example.org/?q=' + '+'.repeat(50_000), '?a=+'.repeat(12_000), 'Cookie: '.repeat(6_000), 'a-'.repeat(25_000), "'Cookie:".repeat(6_000),
    '"https://a.b:1 ' + 'c@4 '.repeat(12_000), '"/?key= '.repeat(6_000), '"/?a= &'.repeat(6_000), 'x%20'.repeat(12_000), '[["'.repeat(20),
  ];
  for (const text of hostile) {
    const elapsed = await fastest(text);
    assert.ok(elapsed < 5_000, `${JSON.stringify(text.slice(0, 24))} took ${Math.round(elapsed)} ms`);
  }
});

test('applies one credential header policy to maps, tuples, flat lists and lines', async () => {
  const names = ['X-Authorization', 'x-authorization', 'X-Forwarded-Authorization', 'X-Cookie', 'X-Auth', 'X-Auth-Key', 'X-Session-Id', 'X-API-Key', 'Proxy-Authorization', 'Cookie2'];
  for (const name of names) {
    const responses = [
      { headers: { [name]: 'qwertyuiop' } }, { headers: { [name]: ['qwertyuiop'] } }, { headers: [[name, 'qwertyuiop']] },
      { headers: [{ name, value: 'qwertyuiop' }] }, { rawHeaders: ['Accept', 'b', name, 'qwertyuiop'] }, [[name, 'qwertyuiop']],
    ];
    for (const response of responses) {
      await assertScrubbedAndRejected(response, /qwertyu/);
      const json = JSON.stringify(response);
      for (const text of [json, `Result: ${json}`]) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
    }
    for (const text of [`${name}: qwertyuiop`, `GET / HTTP/1.1\r\n${name}: ab qwertyuiop\r\nHost: example.org`, `Run curl -H '${name}: qwertyuiop' example.org`])
      await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
  }
  const ordinary = { 'X-Request-Id': 'ab 12', 'X-Cache-Key': 'home', 'X-RateLimit-Reset': '12', 'X-Author': 'Demo' };
  await assertUnchanged({ headers: ordinary, rawHeaders: Object.entries(ordinary).flat() });
  await assertUnchanged({ headers: Object.entries(ordinary), text: Object.entries(ordinary).map(header => header.join(': ')).join('\r\n') });
});

test('scrubs repeated empty headers in linear time without skipping a later credential', async () => {
  async function fastest(text: string) {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      await recordCassette().call('tool', 'read', {}, async () => text);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }
  for (const header of ['Cookie: null; ', 'Cookie: null, ', 'Authorization: undefined; ', '{Cookie: null} ']) {
    await fastest(header.repeat(1_000));
    const small = await fastest(header.repeat(4_000));
    const large = await fastest(header.repeat(16_000));
    // Linear work takes 4 times as long and quadratic work 16 times. The constant absorbs timer noise.
    assert.ok(large < small * 8 + 50, `${header} took ${Math.round(small)} ms, then ${Math.round(large)} ms`);
  }
  for (const text of [
    'Cookie: null; '.repeat(50) + 'Cookie: sid=qwertyuiop', 'Cookie: null; sid=qwertyuiop', 'Cookie: null; HttpOnly; sid=qwertyuiop',
    'Cookie: null; Authorization: ApiKey qwertyuiop', '{Cookie: null, Authorization: qwertyuiop}', "curl -H 'Cookie: null' -H 'Cookie: sid=qwertyuiop'",
  ]) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /qwertyu/);
  await assertUnchanged('Cookie: null; '.repeat(50));
  await assertUnchanged("{ cookie: null, page: 2 }; count=3\nAuthorization: {\ncurl -H 'Cookie: null' and Cookie: null");
});

test('strict replay accepts identical requests that only resemble private data', async () => {
  const requests = [
    'http://localhost:4387 runs @playwright/test', 'http://127.0.0.1:4387 runs @playwright/test and @axe-core/playwright.',
    { columns: [['token', 'count']] }, { columns: [['token', 'count'], ['password', 'quantity']] },
    { createdAtMicros: 2000000000000000 }, { createdAtMicros: 1735300000000008, createdAtMillis: 1735300000000, text: '2000000000000000' },
  ];
  for (const request of requests) {
    const text = typeof request === 'string' ? request : JSON.stringify(request);
    for (const args of [request, { value: request }, text, `Result: ${text}`, `Result: ${JSON.stringify({ text })}`]) {
      const recorder = recordCassette();
      await recorder.call('tool', 'read', args, async () => args);
      const cassette = recorder.cassette();
      assert.deepEqual(cassette.entries, [{ kind: 'tool', name: 'read', request: args, response: args }]);
      const replay = replayCassette(JSON.parse(JSON.stringify(cassette)));
      assert.deepEqual(await replay.call('tool', 'read', args, offline), args);
      replay.finish();
    }
  }
  // The same shapes still lose real credentials.
  for (const response of [
    'http://localhost:123 qwertyuiop@localhost/status', 'http://localhost:123 qwertyuiop @localhost/status', 'http://user.name:123 qwertyuiop @db/app',
    { rows: [['token', 'qwertyuiop']] }, [['apiKey', 'qwertyuiop']], { columns: [{ name: 'token', value: 'qwertyuiop' }] },
  ]) await assertScrubbedAndRejected(response, /qwertyu/);
});

test('scrubs 13 and 14 digit payment cards but not timestamps or other numbers', async () => {
  for (const card of ['4222222222222', '30569309025904', '38520000023237', '3056 930902 5904', '2221000000000009', '2720990000000007'])
    for (const response of [card, { content: `Paid with ${card}.` }, `Result: {"content":"${card}"}`, ...(/\s/.test(card) ? [] : [{ content: Number(card) }, `{"content":${card}}`])])
      await assertScrubbedAndRejected(response, new RegExp(card));
  await assertUnchanged({ text: 'Orders 4222222222223 and 30569309025905 at 1735300000000', at: 1735300000000, later: 2000000000000, id: 4222222222223 });
});

test('scrubs a configured secret in the first field of a form body', async () => {
  const secrets = ['café Bleu'];
  for (const text of [
    'Result: {"body":"q=caf%C3%A9+Bleu"}', "Result: {'body':'q=caf%C3%A9+Bleu'}", JSON.stringify({ body: 'q=caf%C3%A9+Bleu' }),
    'POST / HTTP/1.1\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\nq=caf%C3%A9+Bleu',
  ]) await assertScrubbedAndRejected({ content: [{ type: 'text', text }] }, /Bleu/, secrets);
});

test('validates a JSON header tuple in time proportional to its length', () => {
  function fastest(count: number) {
    // The header name and the number of values grow together, so judging the name once per value is quadratic.
    const response = JSON.stringify({ headers: [['a'.repeat(3 * count), ...Array(count).fill(1)]] });
    const cassette = { format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', request: {}, response }] };
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      validateCassette(cassette);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }
  fastest(1_000);
  const small = fastest(2_000);
  const large = fastest(8_000);
  // Linear work takes 4 times as long and quadratic work 16 times. The constant absorbs timer noise.
  assert.ok(large < small * 8 + 50, `took ${Math.round(small)} ms, then ${Math.round(large)} ms`);
});

test('keeps the header policy for every value of a tuple', async () => {
  for (const response of [{ headers: [['X-API-Key', 'qwertyuiop', 'qwertyu']] }, { headers: [['X-Total-Tokens', 12, 'qwertyuiop']] }]) {
    await assertScrubbedAndRejected(response, /qwertyu/);
    await assertScrubbedAndRejected(JSON.stringify(response), /qwertyu/);
  }
  const ordinary = { headers: [['Accept', 'text/html', 'text/plain'], ['X-Total-Tokens', 12, 34], []] };
  await assertUnchanged(ordinary);
  await assertUnchanged(JSON.stringify(ordinary));
});

test('scrubs a JWT whose header holds whitespace before its first name', async () => {
  const encode = (text: string) => Buffer.from(text).toString('base64url');
  const payload = encode('{"sub":"demo"}');
  for (const header of ['{ "alg": "HS256" }', '{  "alg":"HS256"}', '{\n  "alg": "HS256"\n}', '{\r\n"alg":"HS256"}', '{\t"alg":"HS256"}', ' {"alg":"HS256"}', '\n{ "typ": "JWT", "alg": "RS256" }']) {
    const jwt = `${encode(header)}.${payload}.qwertyuiop`;
    for (const text of [jwt, `Signed in with ${jwt} today`, `demo.${jwt}`, `demo-${jwt}`, `https://example.org/open/${jwt}`])
      for (const response of [text, { content: [{ type: 'text', text }] }, JSON.stringify({ text })])
        await assertScrubbedAndRejected(response, new RegExp(`${payload}|qwertyu`));
  }
  for (const text of ['ewok.example.org', 'eyAi.demo.txt', 'City.names.csv', `${encode('{ "page": 2 }')}.${payload}.demo`]) await assertUnchanged(text);
});

test('scrubs the user part of a protocol-relative URL', async () => {
  for (const url of ['//qwertyuiop@intranet/report', '//qwertyuiop@intranet', '//qwertyuiop@10.0.0.1/report', '//qwertyuiop@intranet:8443/report?page=2'])
    for (const text of [url, `Open ${url} now`, `<a href="${url}">Report</a>`, `[Report](${url})`, `/login?next=${url}`, `/login?next=${encodeURIComponent(url)}`, url.replaceAll('/', '\\/')])
      for (const response of [text, { content: [{ type: 'text', text }] }, `Result: ${JSON.stringify({ text })}`])
        await assertScrubbedAndRejected(response, /qwertyu/);
  for (const text of ['//intranet/report', '//cdn.example.org/npm/zod@4', 'lib//demo@1', '//zod@4.1.2 is pinned', '//@playwright/test', 'See https://example.org//demo@1/readme'])
    for (const response of [text, { content: [{ type: 'text', text }] }, `Result: ${JSON.stringify({ text })}`]) await assertUnchanged(response);
});

test('removes a URL whose path holds an invalid percent escape', async () => {
  for (const url of ['https://example.org/path%ZZ?q=demo', 'https://example.org/path%ZZ', 'https://example.org/a%2/demo', 'https://example.org/demo%', 'https://example.org/path&#37;ZZ?q=demo', '/path%ZZ?q=demo'])
    for (const text of [url, `Open ${url} now`, `<a href="${url}">Report</a>`, url.replaceAll('/', '\\/')])
      for (const response of [text, { content: [{ type: 'text', text }] }, JSON.stringify({ text }), `Result: ${JSON.stringify({ text })}`])
        await assertScrubbedAndRejected(response, /example|demo/);
  for (const text of [
    'https://example.org/100%25', 'https://example.org/path%25ZZ?q=demo', 'https://example.org/path%2525ZZ', 'https://example.org/caf%C3%A9?q=demo',
    'https://example.org/path?q=100%', 'https://example.org/path#50%', 'https://example.org/path is 50% done', 'Saved 50% of /path at 100%.',
  ]) for (const response of [text, { content: [{ type: 'text', text }] }, `Result: ${JSON.stringify({ text })}`]) await assertUnchanged(response);
});

test('scrubs a credential header line whose value is a boolean word, as header maps do', async () => {
  for (const name of ['X-Authorization', 'Authorization', 'X-API-Key'])
    for (const value of ['true', 'false']) {
      const recorder = recordCassette();
      const line = `${name}: ${value}`;
      const text = `GET / HTTP/1.1\r\n${line}\r\nHost: example.org`;
      const response = { headers: { [name]: value }, line, text, command: `curl -H '${line}' example.org`, json: JSON.stringify({ line }) };
      await recorder.call('tool', 'read', {}, async () => response);
      const hidden = `${name}: [REDACTED]`;
      assert.deepEqual(recorder.cassette().entries[0], { kind: 'tool', name: 'read', request: {}, response: {
        headers: { [name]: '[REDACTED]' }, line: hidden, text: text.replace(line, hidden),
        command: `curl -H '${hidden}' example.org`, json: JSON.stringify({ line: hidden }),
      } });
      for (const raw of Object.values(response))
        assert.throws(() => validateCassette({ format: 'casewright-cassette/v1', entries: [{ kind: 'tool', name: 'read', request: {}, response: raw }] }),
          { message: 'Cassette contains unscrubbed data. Record it again.' }, JSON.stringify(raw));
      validateCassette(recorder.cassette());
    }
  // A JSON boolean and an object property are settings, not header values.
  for (const text of ['X-Request-Id: true', '{ authorization: true, page: 2 }', '{"X-Authorization":true}', 'X-Authorization: null', 'X-Authorization:'])
    await assertUnchanged(text);
});

test('decodes the HTML references that the contract names and no others', async () => {
  for (const reference of ['&#61;', '&#x3d;', '&equals;'])
    await assertScrubbedAndRejected(`https://example.org/?key${reference}qwertyuiop`, /qwertyu/);
  for (const text of ['Tom &amp; Jerry &lt;3 &gt; &quot;a&quot; &apos;b&apos;', 'Caf&eacute; &alpha; &beta;', '&alpha;=0.05'])
    await assertUnchanged(text);
  // A name outside the contract cannot be read, so a URL that holds it is removed whole.
  await assertScrubbedAndRejected('https://example.org/&alpha;/demo', /example|demo/);
});

test('removes a rooted or protocol-relative path with an invalid percent escape and no query', async () => {
  for (const url of ['/path%ZZ/demo', '//intranet/path%ZZ/demo', '/demo%'])
    for (const text of [url, `Open ${url} now`, `<a href="${url}">Report</a>`, `<a href=${url}>Report</a>`, `[Report](${url})`, `/login?next=${url}`, url.replaceAll('/', '\\/')])
      for (const response of [text, { content: [{ type: 'text', text }] }, JSON.stringify({ text }), `Result: ${JSON.stringify({ text })}`])
        await assertScrubbedAndRejected(response, /intranet|demo/);
  for (const text of ['/path%25ZZ', '//intranet/path%25ZZ', '/100%25', '/caf%C3%A9', 'font: 12px/150% serif', '40/50% done', '// 50% done', '\\n50% done', 'Dates use %Y/%m/%d.'])
    for (const response of [text, { content: [{ type: 'text', text }] }, `Result: ${JSON.stringify({ text })}`, `Result: ${JSON.stringify({ text: JSON.stringify({ text }) })}`])
      await assertUnchanged(response);
});

test('scrubs a signed JWT however long its spaced header is, and reads tokens and paths in linear time', async () => {
  const encode = (text: string) => Buffer.from(text).toString('base64url');
  for (const length of [10, 3_100, 40_000]) {
    const body = `${encode(`{ "alg":"HS256","kid":"${'k'.repeat(length)}"}`)}.${encode('{"sub":"demo"}')}`;
    const jwt = `${body}.${createHmac('sha256', 'synthetic').update(body).digest('base64url')}`;
    for (const text of [jwt, `Signed in with ${jwt} today`, `demo-${jwt}`, `eyAi-${jwt}`, JSON.stringify({ text: jwt })])
      await assertScrubbedAndRejected(text, new RegExp(jwt.slice(-20)));
  }
  async function fastest(text: string) {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      await recordCassette().call('tool', 'read', {}, async () => text);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }
  for (const part of ['eyAi-', 'eyAgICAg', 'demo-eyAi-demo.', '/%?a=']) {
    const small = await fastest(part.repeat(2_000) + '.demo.demo');
    const large = await fastest(part.repeat(8_000) + '.demo.demo');
    assert.ok(large < small * 8 + 50, `${part} took ${Math.round(small)} ms, then ${Math.round(large)} ms`);
  }
});

test('tells the host of a protocol-relative URL from a package version', async () => {
  for (const url of ['//qwertyuiop@1-prod/report', '//qwertyuiop@1-prod', '//qwertyuiop@1.2-prod', '//qwertyuiop@1.2.3-prod/report', '//qwertyuiop@1.2.3-prod:8443', '//qwertyuiop@1.2.3-prod?page=2'])
    for (const text of [url, `Open ${url} now`, `(${url})`, `<a href="${url}">Report</a>`])
      for (const response of [text, { content: [{ type: 'text', text }] }, `Result: ${JSON.stringify({ text })}`])
        await assertScrubbedAndRejected(response, /qwertyu/);
  for (const text of ['(//zod@4.1.2)', '[//zod@4]', '//zod@4.1.2, then //react@18.3.1.', '//zod@4.1.0-beta.2; pinned', '`//zod@4.1.2`', 'Is it //zod@4? Yes', '&quot;//zod@4.1.2&quot;', '//zod@^4.1.2'])
    for (const request of [text, { text }, JSON.stringify({ text }), `Result: ${JSON.stringify({ text: JSON.stringify({ text }) })}`]) {
      await assertUnchanged(request);
      const recorder = recordCassette();
      await recorder.call('tool', 'read', request, async () => 'ok');
      const replay = replayCassette(recorder.cassette());
      assert.equal(await replay.call('tool', 'read', request, offline), 'ok');
      replay.finish();
    }
});

test('recognizes a JWT by the parsed algorithm of its header', async () => {
  const encode = (text: string) => Buffer.from(text).toString('base64url');
  for (const header of [
    String.raw`{ "\u0061lg":"HS256"}`, String.raw`{ "kid":"a\"}{\\", "crit":["b64"], "jwk":{"kty":"oct"}, "\u0061\u006cg":"HS256" }`, '{ "kid":"caf\u00e9 {", "alg":"HS256"}',
  ]) {
    const body = `${encode(header)}.${encode('{"sub":"demo"}')}`;
    const jwt = `${body}.${createHmac('sha256', 'synthetic').update(body).digest('base64url')}`;
    for (const text of [jwt, `Signed in with ${jwt} today`, `demo-${jwt}`, `eyAi-${jwt}`, JSON.stringify({ text: jwt })])
      await assertScrubbedAndRejected(text, new RegExp(jwt.slice(-20)));
  }
  for (const header of ['{ "sort":"alg" }', '{ "jwk":{"alg":"HS256"} }', '{ "alg":256 }', '{ "alg" }', '[ {"alg":"HS256"} ]']) {
    const request = `${encode(header)}.demo.txt`;
    const recorder = recordCassette();
    await recorder.call('tool', 'read', request, async () => request);
    const cassette = recorder.cassette();
    assert.deepEqual(cassette.entries, [{ kind: 'tool', name: 'read', request, response: request }]);
    const replay = replayCassette(cassette);
    assert.equal(await replay.call('tool', 'read', request, offline), request);
    replay.finish();
  }
  // Text full of possible starts, each followed by the end of an object.
  async function fastest(part: string, count: number) {
    const text = `${encode(part.repeat(count) + '"}')}.demo.demo`;
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      await recordCassette().call('tool', 'read', {}, async () => text);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }
  for (const part of ['{ "', '{ "a":', '\\\\\\"', '{ "alg":"a", "b":']) {
    const small = await fastest(part, 4_000);
    const large = await fastest(part, 16_000);
    assert.ok(large < small * 8 + 50, `${part} took ${Math.round(small)} ms, then ${Math.round(large)} ms`);
  }
});
