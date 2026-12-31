import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approvedFailureIssue, draftFailureIssue, failureIssueDelivery, failureIssueDigest, type FailureIssueDraft,
} from '../src/failure-issue-draft.js';
import { fakeAdapter, parseRef } from '../src/integrations.js';
import { buildProof } from '../src/proof.js';
import { scenarioDigest, type Scenario } from '../src/scenario.js';
import { RunnerRegistry, runScenario, type ScenarioRunOutcome, type ScenarioRunResult } from '../src/scenario-runner.js';

const commit = '0123456789abcdef0123456789abcdef01234567';
const orders: Scenario = {
  format: 'casewright-scenario/v1', kind: 'api',
  payload: { title: 'List orders', url: 'http://127.0.0.1:4000/orders', method: 'GET', status: 200 },
};
const statusCheck = { check: 'equals', path: '/status', value: 200, passed: false };
const serverError: ScenarioRunOutcome = {
  passed: false, message: 'Step "List" expected status 200, received 500.',
  evidence: { steps: [
    { name: 'Create', method: 'POST', path: '/orders', status: 201, passed: true, assertions: [] },
    { name: 'List', method: 'GET', path: '/orders', status: 500, passed: false, assertions: [statusCheck] },
  ] },
};

function runOf(scenario: Scenario, outcome: ScenarioRunOutcome): Promise<ScenarioRunResult> {
  const registry = new RunnerRegistry();
  registry.register({ kind: scenario.kind, run: async () => outcome });
  return runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario) });
}

test('a draft states the cause, diff, linked components, steps and exact digests', async () => {
  const changed = [{ kind: 'api_endpoint', key: 'GET /orders' }, { kind: 'file', key: 'src/other.ts' }] as const;
  const draft = await draftFailureIssue({
    scenario: orders, run: await runOf(orders, serverError), commit,
    history: {
      scenario: 'shop/1', changed: [...changed],
      graph: { dependentScenarios: async ({ kind }) =>
        kind === 'api_endpoint' ? [{ kind: 'scenario', key: 'shop/1', confidence: 'verified' }] : [] },
    },
  });
  assert.equal(draft.title, 'Application defect: List orders');
  assert.equal(draft.commit, commit);
  assert.equal(draft.scenarioDigest, scenarioDigest(orders));
  assert.ok(draft.body.includes(commit) && draft.body.includes(scenarioDigest(orders)));
  assert.match(draft.body, /HTTP 500/);
  assert.match(draft.body, /```diff\nList \(equals at \/status\)\n- expected: \{"value":200\}\n\+ actual: 500\n```/);
  assert.match(draft.body, /api_endpoint GET \/orders/);
  assert.doesNotMatch(draft.body, /other\.ts/);
  assert.match(draft.body, /POST \/orders\nGET \/orders/);
});

test('a database draft shows the failed check and says when a value was not recorded', async () => {
  const scenario: Scenario = { format: 'casewright-scenario/v1', kind: 'db',
    payload: { title: 'One order', query: 'SELECT id FROM orders', rows: 1 } };
  const { body } = await draftFailureIssue({ scenario, commit, run: await runOf(scenario, {
    passed: false, message: 'Database check "Totals" failed at /count.',
    evidence: { dbAssertions: [
      { name: 'Fine', passed: true, count: 1, results: [{ check: 'equals', path: '/count', value: 1, passed: true }] },
      { name: 'Totals', passed: false, count: 3, results: [
        { check: 'equals', path: '/count', value: 1, passed: false },
        { check: 'equals', path: '/rows/0/total', value: 5, passed: false },
      ] },
    ] },
  }) });
  assert.match(body, /Totals \(equals at \/count\)\n- expected: \{"value":1\}\n\+ actual: 3\n/);
  assert.match(body, /\/rows\/0\/total\)\n- expected: \{"value":5\}\n\+ actual: not recorded\n/);
  assert.doesNotMatch(body, /Fine/);
  assert.match(body, /SELECT id FROM orders/);
});

test('a browser draft stops at the failed step and leaves out typed values', async () => {
  const scenario: Scenario = { format: 'casewright-scenario/v1', kind: 'browser', payload: {
    title: 'Send form', url: 'http://127.0.0.1:4000/form',
    steps: [
      { action: 'fill', locator: { by: 'label', name: 'Nickname' }, value: 'zebra' },
      { action: 'click', locator: { by: 'role', role: 'button', name: 'Send' } },
      { action: 'visible', locator: { by: 'text', name: 'Thanks' } },
    ],
  } };
  const { body } = await draftFailureIssue({ scenario, commit, run: await runOf(scenario, {
    passed: false, message: 'Step 2 failed after zebra.', evidence: { failedStep: 2 },
  }) });
  assert.match(body, /open http:\/\/127\.0\.0\.1:4000\/form\nfill .*Nickname.*\nclick .*Send/);
  assert.doesNotMatch(body, /zebra|Thanks/);
});

test('secrets in run output never appear in the draft', async () => {
  const run = await runOf(orders, serverError);
  // Unlike runScenario output, this result was never scrubbed.
  const leaked: ScenarioRunResult = { ...run,
    message: 'Authorization: Bearer abcd1234efgh5678 for pin 48\u200b21 and password: hunter',
    evidence: { steps: [{
      name: 'Log gh\u200bp_abcdefghijklmnop1234', method: 'GET', path: '/orders?token=zyxw9876vuts5432', status: 500, passed: false,
      assertions: [
        { check: 'equals', path: '/body/password', value: 'swordfish', passed: false },
        { check: 'equals', path: '/body', value: { apiKey: 'plainword', note: 'say "quoted\nsecret"' }, passed: false },
        { check: 'equals', path: '/body/text', value: 'x'.repeat(150) + 'sk-abcdefghijklmnop1234567890', passed: false },
      ],
    }] } };
  const text = JSON.stringify(await draftFailureIssue({
    scenario: orders, run: leaked, commit, secrets: ['4821', 'say "quoted\nsecret"'],
  }));
  assert.doesNotMatch(text, /abcd1234|4821|hunter|ghp_|zyxw|swordfish|plainword|quoted|sk-a/);
  assert.match(text, /\[REDACTED\]/);
});

test('run output cannot leave its code block', async () => {
  const run = { ...await runOf(orders, serverError), message: 'x\n````\n@team [link](http://evil.example)' };
  const { body } = await draftFailureIssue({ scenario: orders, run, commit });
  assert.match(body, /`````text\nx\n````\n@team \[link\]\(http:\/\/evil\.example\)\n`````/);
});

test('long evidence stays small enough to deliver', async () => {
  const long = 'word '.repeat(400);
  const run = { ...await runOf(orders, serverError), message: long, evidence: { steps: Array.from({ length: 50 }, (_, i) => ({
    name: long, method: 'GET', path: `/orders/${i}/` + 'a'.repeat(1900), status: 500, passed: i < 49,
    assertions: i < 49 ? [] : Array.from({ length: 100 }, () => ({ ...statusCheck, value: long })),
  })) } };
  const { body } = await draftFailureIssue({ scenario: orders, run, commit });
  assert.ok(body.length < 14_000, String(body.length));
  assert.match(body, /90 more failed checks/);
  assert.match(body, /30 earlier steps/);
  assert.match(body, /\/orders\/49\//);
});

test('a draft needs a failed run of the same scenario and a full commit SHA', async () => {
  const run = await runOf(orders, serverError);
  const other = { ...orders, payload: { ...orders.payload, title: 'Other' } } as Scenario;
  const mismatch = { message: 'Choose a failed run of this scenario version.' };
  await assert.rejects(draftFailureIssue({ scenario: other, run, commit }), mismatch);
  await assert.rejects(draftFailureIssue({ scenario: orders, run: { ...run, verdict: 'passed' }, commit }), mismatch);
  for (const bad of ['0123456', 'main', commit + '\n@team', undefined])
    await assert.rejects(draftFailureIssue({ scenario: orders, run, commit: bad }), { message: 'Give the full commit SHA that was tested.' });
});

const destination = 'acme/store/issues/3';
const edits: Record<string, (draft: FailureIssueDraft) => FailureIssueDraft> = {
  title: draft => ({ ...draft, title: draft.title + '.' }),
  body: draft => ({ ...draft, body: draft.body + ' ' }),
  commit: draft => ({ ...draft, commit: 'f'.repeat(40), body: draft.body.replace(commit, 'f'.repeat(40)) }),
  scenarioDigest: draft => ({ ...draft, scenarioDigest: 'e'.repeat(64),
    body: draft.body.replace(draft.scenarioDigest, 'e'.repeat(64)) }),
};
const ordersDraft = async () => draftFailureIssue({ scenario: orders, run: await runOf(orders, serverError), commit });

function delivery() {
  const adapter = fakeAdapter();
  return { adapter, ...failureIssueDelivery({ adapter, destinations: [parseRef(destination)] }) };
}

test('sending posts the exact reviewed text once', async () => {
  const { adapter, review, send } = delivery();
  const draft = await ordersDraft();
  const { confirmation, text } = review(draft, destination);
  assert.ok(text.includes(draft.title) && text.includes(draft.body));
  assert.equal(adapter.sent.length, 0);
  const request = { draft, destination, confirmation, confirm: true };
  assert.deepEqual(await send(request), { delivered: true, destination });
  assert.deepEqual(adapter.sent, [{ ref: destination, body: text }]);
  await assert.rejects(send(request), { message: 'Review and confirm this issue draft again.' });
  assert.equal(adapter.sent.length, 1);
});

test('nothing is sent without a fresh confirmation of this draft and destination', async () => {
  const draft = await ordersDraft();
  const stale = { message: 'Review and confirm this issue draft again.', status: 403 };
  for (const [field, edit] of Object.entries(edits)) {
    const { adapter, review, send } = delivery();
    const { confirmation } = review(draft, destination);
    await assert.rejects(send({ draft: edit(draft), destination, confirmation, confirm: true }), stale, field);
    // A failed attempt also uses up the confirmation.
    await assert.rejects(send({ draft, destination, confirmation, confirm: true }), stale, field);
    assert.equal(adapter.sent.length, 0);
  }
  const { adapter, review, send } = delivery();
  for (const change of [
    { confirm: 'true' }, { confirm: undefined }, { confirmation: undefined },
    { confirmation: '00000000-0000-4000-8000-000000000000' }, { destination: 'acme/store/issues/4' },
  ]) await assert.rejects(send({ draft, destination, confirmation: review(draft, destination).confirmation, confirm: true, ...change }), stale);
  const other = 'acme/store/issues/4';
  await assert.rejects(send({ draft, destination: other, confirmation: review(draft, other).confirmation, confirm: true }), { status: 403 });
  assert.equal(adapter.sent.length, 0);
});

test('an edited draft with a secret or without its digests cannot be reviewed', async () => {
  const { review } = delivery();
  const draft = await ordersDraft();
  for (const secret of ['token=abcd1234efgh', '[REDACTED]'])
    assert.throws(() => review({ ...draft, body: `${draft.body}\n${secret}` }, destination), /may contain secrets or redacted data/);
  for (const change of [
    { body: draft.body.replace(commit, '') }, { body: draft.body.replace(draft.scenarioDigest, '') },
    { title: 'Two\nlines' }, { title: '' }, { body: draft.body + '\u202e' }, { extra: true },
  ]) assert.throws(() => review({ ...draft, ...change }, destination), { message: 'Invalid issue draft.' });
});

test('a Proof Pack includes only the approved version of a draft', async () => {
  const draft = await ordersDraft();
  const input = {
    title: 'Checkout', planDigest: 'a'.repeat(64), target: 'http://127.0.0.1:4387/demo',
    createdAt: '2026-01-01T00:00:00.000Z', run: { passed: false, browser: 'Chromium' },
    scrub: { redactions: {}, flagged: [] }, files: ['verdict.json'],
  };
  const approvedDigest = failureIssueDigest(draft);
  const { verdict, markdown } = buildProof({ ...input, failureIssue: { draft, approvedDigest } });
  assert.deepEqual(verdict.failureIssue, { draftDigest: approvedDigest, commit, scenarioDigest: draft.scenarioDigest });
  assert.ok(markdown.includes(draft.title) && markdown.includes(draft.body));
  assert.ok(markdown.endsWith('Review and attach files manually.'));

  assert.ok(!('failureIssue' in buildProof(input).verdict));
  const stale = { message: 'Review and approve this version of the issue draft first.' };
  for (const [field, edit] of Object.entries(edits))
    assert.throws(() => buildProof({ ...input, failureIssue: { draft: edit(draft), approvedDigest } }), stale, field);
  assert.throws(() => buildProof({ ...input, failureIssue: { draft } }), stale);
  const unsafe = { ...draft, body: draft.body + '\ntoken=abcd1234efgh' };
  assert.throws(() => buildProof({ ...input, failureIssue: { draft: unsafe, approvedDigest: failureIssueDigest(unsafe) } }),
    /may contain secrets/);
});

test('a named credential in a run message never reaches the draft, whatever its value', async () => {
  for (const message of [
    '{"apiKey":"plainword"}', '{"client_password": "plainword"}', "{'token': 'plainword'}", '{"session":"plainword"}',
    String.raw`body {\"apiKey\":\"plainword\"}`, '{"pin":\n"plainword"}', 'client_password=plainword', 'Cookie: plainword',
  ]) {
    const { body } = await draftFailureIssue({ scenario: orders, commit, run: await runOf(orders, { ...serverError, message }) });
    assert.doesNotMatch(body, /plainword/, message);
  }
});

test('an edit cannot add a named credential to a delivery or a Proof Pack', async () => {
  const draft = await ordersDraft();
  const refused = /may contain secrets or redacted data/;
  for (const line of ['{"apiKey":"plainword"}', "{'token': 'plainword'}", '{"client_password": "plainword"}', 'client_password=plainword']) {
    const edited = { ...draft, body: `${draft.body}\n${line}` };
    const { adapter, review } = delivery();
    assert.throws(() => review(edited, destination), refused, line);
    assert.equal(adapter.sent.length, 0);
    assert.throws(() => approvedFailureIssue(edited, failureIssueDigest(edited)), refused, line);
  }
});

test('a URL password or session ID never reaches a draft, a delivery or a Proof Pack', async () => {
  const draft = await ordersDraft();
  for (const line of [
    'Failed at https://qa:plainw@shop.example/orders', String.raw`{"url":"https:\/\/qa:plainw@shop.example"}`,
    '/login?next=https%3A%2F%2Fqa%3Aplainw%40shop.example',
    'GET /orders?session_id=plainw', 'GET /orders?page=2&session_id=plainw&sort=up', 'GET /orders?page=2&amp;session=plainw',
    'GET /orders?user%5Bsession_id%5D=plainw', 'GET /orders;jsessionid=plainw', 'X-Session-Id: plainw',
  ]) {
    const run = await runOf(orders, { ...serverError, message: line });
    assert.doesNotMatch((await draftFailureIssue({ scenario: orders, commit, run })).body, /plainw/, line);

    const edited = { ...draft, body: `${draft.body}\n${line}` };
    const { adapter, review } = delivery();
    const refused = /may contain secrets or redacted data/;
    assert.throws(() => review(edited, destination), refused, line);
    assert.equal(adapter.sent.length, 0);
    assert.throws(() => approvedFailureIssue(edited, failureIssueDigest(edited)), refused, line);
  }
});

const proofInput = {
  title: 'Checkout', planDigest: 'a'.repeat(64), target: 'http://127.0.0.1:4387/demo',
  createdAt: '2026-01-01T00:00:00.000Z', run: { passed: false, browser: 'Chromium' },
  scrub: { redactions: {}, flagged: [] }, files: ['verdict.json'],
};

// Every way that a run message can leave Studio, after a person reviews the generated draft.
async function shared(message: string) {
  const draft = await draftFailureIssue({ scenario: orders, commit, run: await runOf(orders, { ...serverError, message }) });
  // The generated draft holds a redaction, which a person must edit out before it can be shared.
  const reviewed = { ...draft, body: draft.body.replaceAll('[REDACTED]', 'removed') };
  const { markdown } = buildProof({ ...proofInput, failureIssue: { draft: reviewed, approvedDigest: failureIssueDigest(reviewed) } });
  const { adapter, review, send } = delivery();
  await send({ draft: reviewed, destination, confirmation: review(reviewed, destination).confirmation, confirm: true });
  assert.equal(adapter.sent.length, 1);
  return { draft, markdown, comment: adapter.sent[0].body };
}

async function assertNeverShared(line: string) {
  for (const message of [line, `Request failed.\n${line}\nRetried once.`]) {
    const { draft, markdown, comment } = await shared(message);
    assert.match(draft.body, /\[REDACTED\]/, line);
    for (const text of [draft.title, draft.body, markdown, comment]) assert.doesNotMatch(text, /plainw/, line);
  }
}

async function assertShareable(line: string) {
  const { draft, markdown, comment } = await shared(`Failed.\n${line}\nRetried once.`);
  for (const text of [draft.body, markdown, comment]) assert.ok(text.includes(`\n${line}\n`), line);
  const clean = await ordersDraft();
  const edited = { ...clean, body: `${clean.body}\n${line}` };
  assert.ok(delivery().review(edited, destination).text.endsWith(line), line);
  assert.ok(approvedFailureIssue(edited, failureIssueDigest(edited)).text.endsWith(line), line);
}

async function assertEditRefused(line: string) {
  const refused = /may contain secrets or redacted data/;
  const draft = await ordersDraft();
  const edited = { ...draft, body: `${draft.body}\n${line}` };
  const approvedDigest = failureIssueDigest(edited);
  assert.throws(() => approvedFailureIssue(edited, approvedDigest), refused, line);
  assert.throws(() => buildProof({ ...proofInput, failureIssue: { draft: edited, approvedDigest } }), refused, line);
  const { adapter, review, send } = delivery();
  assert.throws(() => review(edited, destination), refused, line);
  // The confirmation of the clean draft does not cover the edit.
  const { confirmation } = review(draft, destination);
  await assert.rejects(send({ draft: edited, destination, confirmation, confirm: true }), { status: 403 }, line);
  assert.equal(adapter.sent.length, 0);
}

test('the user part of a protocol-relative URL never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const line of [
    'Redirected to //qa:plainw@shop.example/orders', '//qa:plainw@shop.example', 'Location: //qa:plainw@intranet:8443/orders?page=2',
    '//plainw@intranet/orders', '//plainw:@intranet', '//:plainw@intranet', '<a href="//qa:plainw@shop.example">Orders</a>',
    '[Orders](//qa:plainw@shop.example)', String.raw`{"url":"\/\/qa:plainw@shop.example"}`, String.raw`\\qa:plainw@shop.example\orders`,
    '/login?next=//qa:plainw@shop.example', '/login?next=%2F%2Fqa%3Aplainw%40shop.example', '/login?next=%252F%252Fqa%253Aplainw%2540shop.example',
    '&#47;&#47;qa&#58;plainw&#64;shop.example', 'https:/qa:plainw@shop.example',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('a credential header never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const name of ['X-Auth-Key', 'X-Auth', 'X-Session', 'x-auth-key', 'X-Shop-Auth', 'X-Shop-Session-Id', 'X-Credentials', 'X-Access-Key', 'Set-Cookie2', 'SessionCookie', 'HTTP_X_AUTH_KEY'])
    for (const line of [
      `${name}: plainw`, `> ${name}:plainw`, `${name}=plainw`, `${name}:\n plainw`, `curl -H '${name}: plainw' shop.example`,
      `{"${name}":"plainw"}`, String.raw`{\"${name}\":\"plainw\"}`, `headers["${name}"] = plainw`, `req.headers.${name}: plainw`,
      `**${name}**: plainw`, `curl -H${name}:plainw shop.example`, String.raw`HTTP/1.1 302\r\n${name}: plainw`,
    ]) {
      await assertNeverShared(line);
      await assertEditRefused(line);
    }
  for (const line of ['{"headers":[["X-Auth-Key","plainw"]]}', '{"rawHeaders":["X-Session","plainw"]}', '{"name":"X-Auth","value":"plainw"}', String.raw`page=2\nkey=plainw`]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('characters that a draft drops cannot join a header to the text before it', async () => {
  for (const line of ['ok\rX-Auth-Key: plainw', 'ok\0X-Session: plainw', 'ok\u2028X-Auth: plainw', '\x1b[32mX-Auth-Key\x1b[0m: plainw', '\x1b[2KX-Auth: plainw'])
    await assertNeverShared(line);
  const { draft } = await shared('\x1b[31mExpected 200\x1b[0m, received 500.');
  assert.match(draft.body, /\nExpected 200, received 500\.\n/);
});

test('a URL password that holds quotes or brackets never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const user of [`qa:plainw')`, 'qa:plainw(', 'qa:plainw")', `qa:"plainw'`, 'qa:plainw>', 'qa:<plainw>', 'qa:plainw`)', "qa:plainw',", 'qa:plainw]}', "plainw')"])
    for (const line of [
      `Location: //${user}@shop.example/orders`, `Location: https://${user}@shop.example/orders`, `< location:https:/${user}@intranet`,
      `Redirected to //${user}@shop.example/orders`,
    ]) {
      await assertNeverShared(line);
      await assertEditRefused(line);
    }
  for (const line of [
    'Location: //qa:plainw two@shop.example/orders', 'Location: https://qa:"plainw two"@shop.example', "Location: //qa.team:1234')plainw@intranet",
    `{"Location":"//qa:plainw')@shop.example/orders"}`, String.raw`{"Location":"//qa:plainw\")@shop.example/orders"}`,
    `'//qa:plainw')@shop.example/orders'`, 'Location: %2F%2Fqa%3Aplainw%27%29%40shop.example', 'Location: //qa&#58;plainw&#39;)&#64;shop.example',
    String.raw`HTTP/1.1 302\r\nLocation: //qa:plainw')@shop.example`,
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('a credential in a command argument never reaches a draft, a delivery or a Proof Pack', async () => {
  const flags = ['--password', '--passwd', '--pass', '--token', '--access-token', '--refresh-token', '--api-key', '--apikey', '--secret',
    '--client-secret', '--private-key', '--auth', '--bearer', '--cookie', '--session', '--session-id', '--oauth2-bearer', '-Password'];
  const lines = flags.flatMap(flag => [
    `shop login ${flag} plainw registry.example`, `shop login ${flag} 'plainw'`, `shop login ${flag} "two plainw"`, `shop ${flag}=plainw`,
    `["shop","${flag}","plainw"]`,
  ]);
  const users = ['-u', '--user', '--proxy-user', '-U', '-sSu'].flatMap(flag => [
    `curl ${flag} qa:plainw https://shop.example/orders`, `curl ${flag} 'qa:plainw' https://shop.example/orders`,
    `curl https://shop.example/orders ${flag} "qa:two plainw"`, `curl ${flag} plainw: https://shop.example/orders`,
  ]);
  for (const line of [
    ...lines, ...users, 'docker login --username tester --password plainw registry.example', 'docker login -u tester -p plainw registry.example',
    'docker login --password \\\n  plainw registry.example', `spawn('curl', ['-u', 'qa:plainw'])`, 'curl --user=qa:plainw shop.example', 'curl -uqa:plainw shop.example',
    'curl -u qa:1234plainw shop.example', 'Retried with --user qa:plainw', String.raw`{"cmd":"shop --password \"plainw\""}`, 'shop --password -plainw',
    'sshpass -p plainw ssh shop.example', 'mysql -u root -pplainw shop',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('long run output is checked in a short time', async () => {
  for (const part of ['/', '\\', 'https:', "'),", '--token ', '-u ', 'docker login ', 'mysql ', '-u "', `-u 'a"`, '-u "a"', '"-u","', `Location: //a'`, '<', '&"', '&#119;', '"--token" ', '\\"-p"', '&%73', '&alpha;', 'curl ', 'curl -u "', "docker -a '", 'docker login -', ',\n"', 'docker --a \\\n', 'plain&alpha;&beta;']) {
    const started = performance.now();
    await draftFailureIssue({ scenario: orders, commit, run: { ...await runOf(orders, serverError), message: part.repeat(5000) } });
    assert.ok(performance.now() - started < 5000, part);
  }
});

test('a signed URL never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const line of [
    'https://demo.blob.example/orders/a.csv?sv=2024-01-01&sp=r&se=2026-01-01T00%3A00%3A00Z&sr=b&sig=plainw%2Babc%3D',
    '"https://demo.blob.example/a.csv?sig=plainw%3D&sv=2024-01-01&ss=b&srt=o"', 'https://demo.blob.example/a?sv=2024-01-01&amp;sr=b&amp;sig=plainw',
    String.raw`{"url":"https://demo.blob.example/a?sv=2024-01-01\u0026sr=b\u0026sig=plainw"}`, 'sv=2024-01-01&st=2026-01-01&sig=plainw',
    'https://s3.example/a?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=60&X-Amz-Signature=plainw', 'https://s3.example/a?X-Amz-Credential=plainw%2F20260101',
    'https://s3.example/a?X-Amz-Security-Token=plainw', 'https://s3.example/a?AWSAccessKeyId=demo&Expires=1767225600&Signature=plainw',
    'https://storage.example/a?X-Goog-Algorithm=GOOG4&X-Goog-Signature=plainw', 'https://storage.example/a?GoogleAccessId=demo&Expires=1767225600&Signature=plainw',
    'https://cdn.example/a?Policy=eyJTdGF0&Signature=plainw&Key-Pair-Id=DEMO', 'https://cdn.example/a?Expires=1767225600&Signature=plainw&Key-Pair-Id=DEMO',
    '[Orders](https://demo.blob.example/a?sv=1&sr=b&sig=plainw)', '/login?next=https%3A%2F%2Fdemo.blob.example%2Fa%3Fsv%3D1%26sr%3Db%26sig%3Dplainw',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('ordinary paths, package versions and headers stay in the draft and can be shared', async () => {
  for (const line of [
    '//intranet/report', '//cdn.example.org/npm/zod@4', 'lib//demo@1', '//zod@4.1.2 is pinned', '//@playwright/test', '(//zod@4.1.2)',
    '@playwright/test@1.50.0', 'node_modules/@scope/pkg/index.js:12:5', 'node_modules//@scope/pkg@1.2.3', 'Redirected to //shop.example:8443/orders?page=2',
    'See https://example.org//demo@1/readme', 'http://localhost:4387 runs @scope/name', 'X-Request-Id: 42', 'X-Author: Ada', 'X-Total-Count: 12',
    'Content-Type: text/html', '{"X-Request-Id":"42"}', 'Session: expired', 'Auth: failed',
    'Location: //shop.example/orders', 'Location: https://shop.example:8443/@team/orders', 'Location: https://shop.example, owned by @team',
    `{"url":"//shop.example","owner":"@team"}`, `{'url':'//shop.example','owner':'@team'}`, '<a href="//shop.example">@team</a>',
    '//"@playwright/test"', `'//zod'@4.1.2`,
    'docker login --username tester --password-stdin registry.example', 'Missing --token', 'The --token flag is required', '`--token` is required',
    `error: unknown option '--token' (Did you mean --user?)`, 'shop --password --verbose', 'shop --max-tokens 100', 'shop --no-session run', 'shop --author Ada',
    'docker run --user 1000:1000 -p 8080:80 shop', 'docker run -u node:node shop', 'curl -u qa https://shop.example/orders', 'sort -u orders.txt',
    'playwright test -u tests/orders.spec.js:12', 'curl -s https://shop.example/orders', 'open -u https://shop.example/orders', 'mkdir -p dist/build', 'Open the login page -p 3000',
    'https://demo.blob.example/orders/a.csv?sv=2024-01-01&sp=r', 'https://shop.example/orders?sp=2&se=up&page=2', 'https://shop.example/signature?policy=returns&page=2',
    'https://s3.example/a?X-Amz-Expires=60&versionId=3',
    `{"Location":"//shop.example","owner":"@team"}`, `['//intranet:8443','@team']`,
    '["curl","-u","qa","https://shop.example/orders"]', '{"cmd":"curl -u qa","url":"https://shop.example/orders"}',
    String.raw`{"args":"[\"-u\",\"qa\",\"https://shop.example/orders\"]"}`, 'The --token option must be set', '--api-key requires a value',
    `'curl -u qa' failed: 'https://shop.example/orders'`, 'curl -u "qa" "https://shop.example/orders"', 'The --password option was not given',
    'Pass --token to continue', 'Use --token or --api-key', "https://demo.blob.example/a.csv?sv=1&rscd=filename%2A%3DUTF-8''orders.csv",
  ]) {
    await assertShareable(line);
  }
});

test('an ordinary URL and prose stay in the draft and can be delivered', async () => {
  const message = 'Reset: failed at http://127.0.0.1:4000/@team/orders?page=2&sort=up (100%).';
  const draft = await draftFailureIssue({ scenario: orders, commit, run: await runOf(orders, { ...serverError, message }) });
  assert.ok(draft.body.includes(message));
  assert.ok(delivery().review(draft, destination).confirmation);
});

test('a step named after a credential does not block delivery', async () => {
  const run = { ...await runOf(orders, serverError), message: 'Failed.', evidence: { steps: [
    { name: 'Create token', method: 'GET', path: '/orders', status: 500, passed: false, assertions: [statusCheck] },
  ] } };
  const draft = await draftFailureIssue({ scenario: orders, run, commit });
  assert.match(draft.body, /Create token/);
  assert.ok(delivery().review(draft, destination).confirmation);
});

test('a known value is hidden when evidence holds it as a number', async () => {
  const scenario: Scenario = { format: 'casewright-scenario/v1', kind: 'db',
    payload: { title: 'One order', query: 'SELECT id FROM orders', rows: 1 } };
  const count = await runOf(scenario, { passed: false, message: 'Failed.', evidence: { dbAssertions: [
    { name: 'Totals', passed: false, count: 4821, results: [{ check: 'equals', path: '/count', value: 1, passed: false }] },
  ] } });
  assert.doesNotMatch((await draftFailureIssue({ scenario, run: count, commit, secrets: ['4821'] })).body.replace(count.scenarioDigest, ''), /4821/);
  const status = await runOf(orders, serverError);
  assert.doesNotMatch((await draftFailureIssue({ scenario: orders, run: { ...status, message: 'Failed.' }, commit, secrets: ['500'] }))
    .body.replace(status.scenarioDigest, ''), /\b500\b/);
});

test('a short typed value is hidden as a whole word, even when a hidden character splits it', async () => {
  const scenario: Scenario = { format: 'casewright-scenario/v1', kind: 'browser', payload: {
    title: 'Send form', url: 'http://127.0.0.1:4000/form',
    steps: [
      { action: 'fill', locator: { by: 'label', name: 'Nickname' }, value: 'zoe' },
      { action: 'visible', locator: { by: 'text', name: 'Thanks' } },
    ],
  } };
  const run = await runOf(scenario, { passed: false, message: 'Saw z\u200boe near the zoetrope.', evidence: { failedStep: 1 } });
  const { body } = await draftFailureIssue({ scenario, run, commit });
  assert.doesNotMatch(body, /\bzoe\b/);
  assert.match(body, /zoetrope/);
});

test('fields that are not part of an assertion never reach the draft', async () => {
  const extra = { actual: 'private response', trace: { note: 'private trace' }, diff: ['private diff'] };
  const assertions = [
    { check: 'equals', path: '/body/a', value: 1 }, { check: 'schema', path: '/body/b', schema: { type: 'string' } },
    { check: 'threshold', path: '/body/c', op: '<', value: 5 }, { check: 'matches', path: '/body/d', pattern: '^ok$', flags: 'i' },
    { check: 'oneOf', path: '/body/e', values: [1, 2] },
  ];
  const evidenceOf = (list: object[]) => ({ steps: [{ name: 'List', method: 'GET', path: '/orders', status: 200, passed: false,
    ...extra, assertions: list.map(assertion => ({ ...assertion, passed: false, ...extra })) }] });
  const { body } = await draftFailureIssue({ scenario: orders, commit,
    run: await runOf(orders, { passed: false, message: 'Failed.', evidence: evidenceOf(assertions) }) });
  assert.doesNotMatch(body, /private/);
  for (const { check, path, ...expected } of assertions)
    assert.ok(body.includes(`(${check} at ${path})\n- expected: ${JSON.stringify(expected)}\n`), check);

  const nested = [{ check: 'schema', path: '/body', schema: { type: 'string', actual: 'private response' } }];
  const invalid = await draftFailureIssue({ scenario: orders, commit,
    run: await runOf(orders, { passed: false, message: 'Failed.', evidence: evidenceOf(nested) }) });
  assert.match(invalid.body, /- expected: not available\n/);
  assert.doesNotMatch(invalid.body, /private/);
});

test('a URL password that looks like the start of another field never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const line of [
    `Location: //qa:plainw','@shop.example/orders`, `Location: https://qa:plainw','@shop.example/orders`, `Location: //qa:plainw","owner":"@shop.example`,
    `Location: //plainw','@shop.example/orders`, `Location: //1234:plainw';'@intranet`, `Redirected to //qa:plainw','@shop.example/orders`,
    `{"Location":"//qa:plainw','@shop.example/orders"}`, `{"url":"//qa:plainw','@shop.example/orders"}`, `'Location: //qa:plainw','@shop.example'`,
    'Location: %2F%2Fqa%3Aplainw%27%2C%27%40shop.example',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('a credential in a quoted command argument never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const line of [
    'curl --user "qa":"plainw" https://shop.example/orders', `curl -u "o'brien:plainw" https://shop.example/orders`, `curl -u 'qa':'plainw' shop.example`,
    `curl -u qa":plainw" shop.example`, String.raw`curl -u o\'brien:plainw shop.example`, String.raw`curl -u 'o'\''brien:plainw' shop.example`,
    String.raw`curl -u "o\"brien:plainw" shop.example`, 'curl --user="qa":"plainw" shop.example', `curl "-u" "o'brien:plainw" shop.example`,
    'curl "-u" qa:plainw shop.example', `["curl","-u","o'brien:plainw"]`, String.raw`{"cmd":"curl -u \"o'brien:plainw\" shop.example"}`,
    `bash -c 'curl -u "qa":"plainw" shop.example'`, `Didn't pass: curl -u "o'brien:plainw" shop.example`, `Retried with --user "qa":"plainw"`,
    `curl -u o'brien:plainw shop.example`, '{"--user":"qa:plainw"}', String.raw`{"args":"[\"-u\",\"o'brien:plainw\"]"}`,
    'Set --password to plainw', 'The --password flag is set to plainw', 'The --password must be plainw', 'shop --password is plainw',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('a credential after a quoted option never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const line of [
    'docker login "--password" plainw registry.example', `docker login '--password' plainw registry.example`, 'docker login `--password` plainw registry.example',
    `docker login "--password" 'plainw' registry.example`, `docker login --password "plainw" registry.example`, 'docker login "--password"=plainw registry.example',
    'docker login "--password" \\\n  plainw registry.example', String.raw`{"cmd":"docker login \"--password\" plainw registry.example"}`,
    'docker login "-p" plainw registry.example', `docker login '-pplainw' registry.example`, `sshpass "-p" plainw ssh shop.example`,
    `mysql -u root "-pplainw" shop`, 'curl "--user"=qa:plainw shop.example',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('a password that looks like an option never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const line of [
    'docker login "--password" "--plainw" registry.example', 'docker login --password --plainw registry.example', `docker login --username tester '--password' '-plainw'`,
    'docker login \\\n  "--password" \\\n  "--plainw" registry.example', 'docker --config /tmp/demo login --password "--plainw"', '["docker","login","--password","--plainw"]',
    '["docker",\n "login",\n "--password",\n "--plainw"]', 'oc login --token "--plainw"', 'docker login "--password" "is required plainw"',
    'docker login -p --plainw registry.example', 'docker login "-p" -plainw registry.example', 'docker login \\\n  -p plainw registry.example', '["docker","login","-p","plainw"]',
    'mysql -u root -p-plainw shop',
    ...['"--password" "--plainw"', '"-p" plainw', '--password "is required plainw"'].flatMap(password => [
      `docker --config /tmp/demo \\\n  --context dev login ${password} registry.example`, `docker \\\n  --debug \\\n  login \\\n  ${password} registry.example`,
      `docker --config /tmp/${'demo/'.repeat(60)} login ${password} registry.example`, `docker --config "/tmp/two words" login ${password} registry.example`,
    ]),
    '["docker",\n "--config",\n "/tmp/demo",\n "login",\n "--password",\n "--plainw"]',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
  for (const line of [
    '"--password" "--verbose"', 'The "--password" flag is required', 'docker login failed.\n"--password" is required', 'docker --debug info\nThe login "--password" is required',
    'The docker page for login says "--password" is required', '`docker login --password` is deprecated',
    'docker login --password < password.txt', 'docker login --username tester "--password-stdin" registry.example',
  ]) await assertShareable(line);
});

test('a quoted option without a value stays in the draft and can be shared', async () => {
  for (const line of [
    `error: unknown option '--password' (Did you mean --user?)`, `'--token' is required`, '"--password" --verbose', '"--password" "--verbose"',
    `'shop --token' failed`, 'mysql "-p" shop',
  ]) await assertShareable(line);
});

test('a curl password that starts with slashes never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const line of [
    'curl --user "qa://plainw" https://shop.example/orders', 'curl -u qa://plainw https://shop.example/orders', `curl --proxy-user 'qa://plainw' shop.example`,
    'curl --user="qa://plainw" shop.example', 'curl "--user" "qa://plainw" shop.example', '["curl","-u","qa://plainw"]',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
  const header = `-H "X-Request-Id: ${'0'.repeat(500)}"`;
  for (const line of [
    'curl "--user" \\\n  qa://plainw https://shop.example/orders', 'curl "--user" \\\n \\\n  qa://plainw shop.example',
    `curl ${header} --user "qa://plainw" https://shop.example/orders`, `curl ${header} \\\n  "--user" \\\n  "qa://plainw" shop.example`,
    `curl -d '{\n${' "page": 2,\n'.repeat(60)}}' -u qa://plainw shop.example`,
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
  // An edited draft cannot hold a carriage return.
  await assertNeverShared('curl --user \\\r\n  "qa://plainw" shop.example');
  await assertShareable(`curl -s https://shop.example/orders\n${'Waiting. '.repeat(60)}\nopen -u https://shop.example/orders`);
  for (const line of ['open -u https://shop.example/orders', 'open -u "https://shop.example/orders"', 'curl -u qa "https://shop.example/orders"'])
    await assertShareable(line);
});

test('a signed URL with an encoded parameter name never reaches a draft, a delivery or a Proof Pack', async () => {
  const signed = 'https://demo.blob.example/orders/a.csv?sv=2024-01-01&sp=r&se=2026-01-01T00%3A00%3A00Z&sr=b' +
    '&rscd=attachment%3B%20filename%2A%3DUTF-8%27%27orders.csv&%73ig=plainw%2Babc%3D';
  for (const line of [
    signed, signed.replace('%73ig', '%73%69%67'), signed.replace('%73ig', 's%49g'), signed.replaceAll('&', '&amp;'), `[Orders](${signed})`,
    `/login?next=${encodeURIComponent(signed)}`,
    'https://s3.example/a?response-content-disposition=attachment%3B%20a.csv&X-Amz-Signatur%65=plainw',
    'https://s3.example/a?AWSAccessKeyId=demo&response-content-disposition=attachment%3B%20a.csv&%53ignature=plainw',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
  for (const line of [
    'https://demo.blob.example/orders/a.csv?sv=2024-01-01&sp=r&rscd=attachment%3B%20filename%2A%3DUTF-8%27%27orders.csv',
    'https://shop.example/orders?%70age=2&s%6Frt=up&note=100%25%20sig',
  ]) await assertShareable(line);
});

test('a configured secret written with character references never reaches a draft, a delivery or a Proof Pack', async t => {
  const before = process.env.MODEL_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = before;
  });
  process.env.MODEL_API_KEY = String.raw`plain_word/n\x`;
  for (const line of [
    String.raw`plain_&#119;ord/n\x`, String.raw`plain_&#x77;ord/n\x`, String.raw`plain_&#X0077;ord/n\x`, String.raw`plain&lowbar;word&sol;n\x`,
    'plain_word/n&bsol;x', String.raw`plain_&ZeroWidthSpace;word/n\x`,
  ]) {
    const message = `Request failed.\n${line}\nRetried once.`;
    const { draft, markdown, comment } = await shared(message);
    assert.match(draft.body, /\[REDACTED\]/, line);
    for (const text of [draft.body, markdown, comment]) assert.ok(!text.includes(line), line);
    await assertEditRefused(`\n${line}`);
  }
  for (const line of [String.raw`**plain**&#95;<b>&#119;ord</b>/n\\x`, String.raw`plain_<b title="&gt;">&#119;ord</b>/n\x`]) await assertEditRefused(`\n${line}`);
  for (const line of ['Orders &#119;ere not saved &amp; the page &lt;main&gt; stayed empty', 'plain_&#120;ord &unknown; R&D;']) await assertShareable(line);
});

test('a configured secret with other symbols cannot hide behind any named character reference', async t => {
  const before = process.env.MODEL_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = before;
  });
  // Includes a name for two characters, one that differs from "&colon;" only in its case, and one that starts like "&gt".
  for (const [secret, line] of [
    ['plainαord', 'plain&alpha;ord'], ['plainαord', 'plain&alpha;&NoBreak;ord'], ['plainαβord', 'plain&alpha;&beta;ord'], ['plainαβord', 'plainα&beta;ord'],
    ['plainword', 'plain&NoBreak;word'], ['plain<\u20d2ord', 'plain&nvlt;ord'], ['plain∷ord', 'plain&Colon;ord'], ['plain⋗ord', 'plain&gtdot;ord'],
  ]) {
    process.env.MODEL_API_KEY = secret;
    const { draft, markdown, comment } = await shared(`Request failed.\n${line}\nRetried once.`);
    assert.match(draft.body, /\[REDACTED\]/, line);
    for (const text of [draft.body, markdown, comment]) assert.ok(!text.includes(line), line);
    await assertEditRefused(`\n${line}`);
    await assertShareable('Plain &alpha; and &Colon; near an &unknown; word');
  }
});

test('a character reference elsewhere does not hide text that differs from a configured secret', async t => {
  const before = process.env.MODEL_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = before;
  });
  process.env.MODEL_API_KEY = '日本語の例';
  for (const line of ['open -u https://shop.example/orders?a=1&amp;b=2', 'open -u https://shop.example/orders?a=1&b=2', 'Orders &alpha; and 日本語の本 &amp; Zoë', '日本&amp;語の例'])
    await assertShareable(line);
  for (const line of ['日本&#35486;の例', '日本&unknown;の例', '日本&NoBreak;語の例']) await assertEditRefused(`\n${line}`);
});

test('a value to hide that is written with character references never reaches a draft', async () => {
  const run = await runOf(orders, { ...serverError, message: 'Saw plain&#119;ord.' });
  assert.doesNotMatch((await draftFailureIssue({ scenario: orders, commit, run, secrets: ['plainword'] })).body, /plain&#119;ord/);
});

test('a password that is an ordinary word is hidden after its option', async () => {
  for (const word of ['flag', 'option', 'is', 'must', 'to', 'and', 'for', 'has']) {
    const line = `docker login --password ${word} registry.example`;
    const { draft, markdown, comment } = await shared(`Request failed.\n${line}\nRetried once.`);
    for (const text of [draft.body, markdown, comment]) assert.doesNotMatch(text, /--password|registry\.example/, line);
    await assertEditRefused(line);
  }
});

test('a signed URL that holds quotes in its query never reaches a draft, a delivery or a Proof Pack', async () => {
  const azure = (disposition: string) => 'https://demo.blob.example/orders/a.csv?sv=2024-01-01&sp=r&se=2026-01-01T00%3A00%3A00Z&sr=b' +
    `&rscd=${disposition}&sig=plainw%2Babc%3D`;
  const encoded = "attachment%3B%20filename%2A%3DUTF-8''orders.csv";
  for (const line of [
    azure(encoded), `'${azure(encoded)}'`, `"${azure(encoded)}"`, `[Orders](${azure(encoded)})`, azure(encoded).replaceAll('&', '&amp;'),
    azure('attachment;filename="orders.csv"'), azure("'orders'"), encodeURIComponent(azure(encoded)),
    "https://s3.example/a?AWSAccessKeyId=demo&response-content-disposition=filename%2A%3DUTF-8''a.csv&Signature=plainw",
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('formatting cannot put a known secret back together', async () => {
  const cases: [secret: string, rule: string][] = [
    ['plainword', 'plain`word`'], ['plainword', '`plain``word'], ['plain word', 'plain \n word'], ['plain  word', 'plain  word'], ['plain`word', 'plain`word'],
  ];
  for (const [secret, rule] of cases) {
    const run = await runOf(orders, { ...serverError, message: 'Failed.', evidence: { ...serverError.evidence, rule } });
    const draft = await draftFailureIssue({ scenario: orders, commit, run, secrets: [secret] });
    const reviewed = { ...draft, body: draft.body.replaceAll('[REDACTED]', 'removed') };
    const { markdown } = buildProof({ ...proofInput, failureIssue: { draft: reviewed, approvedDigest: failureIssueDigest(reviewed) } });
    const { adapter, review, send } = delivery();
    await send({ draft: reviewed, destination, confirmation: review(reviewed, destination).confirmation, confirm: true });
    assert.match(draft.body, /Agent rule: `\[REDACTED\]`/, rule);
    for (const text of [draft.body, markdown, adapter.sent[0].body]) assert.doesNotMatch(text, /plain\W*word/, rule);
  }
});

test('a secret that spans two parts of the draft is removed from the final text', async () => {
  const draft = await draftFailureIssue({ scenario: orders, commit, run: await runOf(orders, serverError), secrets: ['List (equals', 'defect: List'] });
  assert.doesNotMatch(draft.body, /List \(equals/);
  assert.doesNotMatch(draft.title, /defect: List/);
  assert.ok(draft.body.startsWith(`- Commit: \`${commit}\`\n`));
});

test('an edit cannot hide a configured secret behind formatting', async t => {
  const before = process.env.MODEL_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = before;
  });
  process.env.MODEL_API_KEY = 'plain_word';
  for (const line of ['plain_word', 'plain_`word`', '`plain_``word`', '**plain**_word', String.raw`plain\_word`, 'plain_<b>word</b>', 'plain_<!-- x -->word'])
    await assertEditRefused(line);
});

test('personal data never reaches a draft, a delivery or a Proof Pack', async () => {
  for (const line of [
    'No account for plainw@shop.example', '{"user":"plainw@shop.example"}', '/users/plainw%40shop.example', 'plainw&#64;shop.example',
    'Ada <plainw@mail.shop.example>', 'plainw 078-05-1120', 'plainw 4111 1111 1111 1111',
  ]) {
    await assertNeverShared(line);
    await assertEditRefused(line);
  }
});

test('the commit and scenario digest in the text must match the approved values exactly', async () => {
  const draft = await ordersDraft();
  for (const [value, longer] of [[commit, commit + '8'], [commit, '8' + commit], [draft.scenarioDigest, draft.scenarioDigest + 'a'], [commit, commit.toUpperCase()]]) {
    for (const body of [draft.body.replace(value, longer), `${draft.body.replace(value, longer)}\n${value}`]) {
      const edited = { ...draft, body };
      const invalid = { message: 'Invalid issue draft.' };
      assert.throws(() => failureIssueDigest(edited), invalid, longer);
      assert.throws(() => approvedFailureIssue(edited, failureIssueDigest(draft)), invalid, longer);
      assert.throws(() => delivery().review(edited, destination), invalid, longer);
    }
  }
});

test('a draft describes the first failed data row', async () => {
  const scenario: Scenario = { format: 'casewright-scenario/v1', kind: 'browser', payload: {
    title: 'Send form', url: 'http://127.0.0.1:4000/form',
    steps: [
      { action: 'fill', locator: { by: 'label', name: 'Nickname' }, value: 'zebra', parameter: 'nickname' },
      { action: 'url', path: '/done' },
      { action: 'visible', locator: { by: 'text', name: 'Thanks' } },
    ],
    rows: [{ name: 'First', values: { nickname: 'otter' } }, { name: 'Second', values: { nickname: 'badger' } }],
  } };
  const draftOf = async (row: object) => (await draftFailureIssue({ scenario, commit, run: await runOf(scenario, { passed: false, evidence: {
    rows: [{ name: 'First', passed: true, message: 'All local application steps passed.' }, { name: 'Second', passed: false, ...row }],
  } }) })).body;
  const body = await draftOf({ message: 'Step 2 failed after badger. The page URL path did not match.', failedStep: 2 });
  assert.match(body, /Step 2 failed after \[REDACTED\]\. The page URL path did not match\./);
  assert.match(body, /```diff\nStep 2\n- expected: url \/done\n\+ actual: not recorded\n```/);
  assert.match(body, /use data row 2\nopen http:\/\/127\.0\.0\.1:4000\/form\nfill .*Nickname.*\nurl \/done\n```/);
  assert.doesNotMatch(body, /gave no message|zebra|otter|badger|Thanks|All local/);

  // The application did not open, so no step ran.
  const unopened = await draftOf({ message: 'Could not open the configured local application.' });
  assert.match(unopened, /Could not open the configured local application\./);
  assert.match(unopened, /open http:\/\/127\.0\.0\.1:4000\/form\n```/);

  assert.doesNotMatch(await draftOf({ message: '{"apiKey":"plainword"}', failedStep: 2 }), /plainword/);
});

test('a browser draft shows what a failed request check expected', async () => {
  const scenario: Scenario = { format: 'casewright-scenario/v1', kind: 'browser', payload: {
    title: 'Save order', url: 'http://127.0.0.1:4000/form',
    steps: [
      { action: 'click', locator: { by: 'role', role: 'button', name: 'Save' } },
      { action: 'request', method: 'POST', path: '/orders', status: 201 },
    ],
  } };
  const { body } = await draftFailureIssue({ scenario, commit, run: await runOf(scenario, {
    passed: false, message: 'Step 2 failed. Expected HTTP 201, received 500.', evidence: { failedStep: 2 },
  }) });
  assert.match(body, /Step 2\n- expected: request POST \/orders 201\n/);
});
