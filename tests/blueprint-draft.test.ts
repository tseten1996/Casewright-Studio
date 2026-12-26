import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { blueprintDigest, reviewBlueprint, validateBlueprint } from '../src/blueprint.js';
import { blueprintFromPlan } from '../src/blueprint-draft.js';
import { validatePlan } from '../src/plan.js';
import { makeServer } from '../src/server.js';
import example from '../examples/blueprint.json' with { type: 'json' };
import plan from '../examples/sample.json' with { type: 'json' };

const input = { by: 'label', name: 'Full name' };
const add = { action: 'click', locator: { by: 'role', role: 'button', name: 'Add driver' } };
const alert = { by: 'role', role: 'alert', name: '' };
const convert = (steps: object[], extra = {}) =>
  blueprintFromPlan(validatePlan({ title: 'Add a driver', url: '/demo', steps, ...extra }));

test('conversion maps a workflow to one component and one behavior seam per assertion', () => {
  const blueprint = blueprintFromPlan(validatePlan(plan));
  assert.deepEqual(blueprint, validateBlueprint(blueprint));
  assert.equal(blueprint.title, plan.title);
  assert.deepEqual(blueprint.components.map(({ id, name, kind }) => ({ id, name, kind })),
    [{ id: 'workflow', name: plan.title, kind: 'workflow' }]);
  assert.deepEqual([blueprint.agents, blueprint.servers, blueprint.skills, blueprint.guardrails], [[], [], [], []]);
  assert.deepEqual(blueprint.seams.map(({ id, covers, kind }) => [id, covers, kind]),
    [1, 2, 3, 4].map(n => ['check-' + n, 'workflow', 'behavior']));
  assert.deepEqual(blueprint.seams[1], {
    id: 'check-2', covers: 'workflow', kind: 'behavior',
    given: 'The workflow starts at /demo.',
    when: 'Click button “Add driver”.',
    then: 'alert has text “Enter a license number”.',
  });
  // The gap tells a person what the workflow cannot: which agent owns it.
  assert.deepEqual(reviewBlueprint(blueprint).map(({ id }) => id), ['component/no-agent@workflow']);
});

test('conversion omits field values, parameters, data rows and the login state path', () => {
  const blueprint = convert([
    { action: 'fill', locator: input, value: 'Synthetic Ada', parameter: 'Name' },
    { action: 'selectOption', locator: { by: 'label', name: 'Region' }, value: 'Synthetic North' },
    { action: 'press', locator: input, value: 'Enter' },
    { action: 'value', locator: input, value: 'Synthetic Ada' },
    { action: 'text', locator: alert, value: 'Synthetic default', parameter: 'Message' },
  ], {
    rows: [{ name: 'Synthetic row', values: { Name: 'Synthetic Grace', Message: 'Synthetic cell' } }],
    loginStatePath: 'playwright/.auth/reviewer.json',
  });
  assert.doesNotMatch(JSON.stringify(blueprint), /Synthetic|reviewer/);
  assert.deepEqual(blueprint.seams.map(({ given, when, then }) => ({ given, when, then })), [
    {
      given: 'The workflow starts at /demo with a saved login state.',
      when: 'Fill label “Full name”. Select an option in label “Region”. Press Enter in label “Full name”.',
      then: 'label “Full name” has its expected value.',
    },
    {
      given: 'The workflow starts at /demo with a saved login state.',
      when: 'Fill label “Full name”. Select an option in label “Region”. Press Enter in label “Full name”.',
      then: 'alert has text matching the “Message” parameter.',
    },
  ]);
});

test('conversion describes page, request, scoped and positioned checks', () => {
  const { seams } = convert([
    { action: 'url', path: '/drivers' },
    { action: 'request', method: 'POST', path: '/api/drivers', status: 201 },
    { action: 'noRequest', method: 'DELETE', path: '/api/drivers' },
    { action: 'accessibility' },
    { action: 'screenshot', value: 'drivers.png' },
    { action: 'notCount', locator: { by: 'testId', name: 'row' }, value: '0' },
    { action: 'hidden', locator: { by: 'text', name: 'Password:', container: { role: 'row', hasText: 'Ada' }, position: 1 } },
  ]);
  assert.deepEqual(seams.map(({ then }) => then), [
    'The page path is /drivers.',
    'POST /api/drivers returns status 201.',
    'DELETE /api/drivers is not sent.',
    'The whole page passes an accessibility scan.',
    'The whole page matches the screenshot drivers.png.',
    'testId “row” does not have count “0”.',
    'text “Password” in row containing “Ada”, match 2, is hidden.',
  ]);
  assert.ok(seams.every(({ when }) => when === 'The page opens.'));
});

test('the longest workflow and unusual text still convert to a valid blueprint', () => {
  const long = 'x'.repeat(158) + '😀'.repeat(177);
  const locator = { by: 'text', name: long, container: { role: 'row', hasText: long }, position: 'first' };
  const steps = [...Array(79).fill({ action: 'click', locator }), { action: 'text', locator, value: long }];
  const { title, seams } = convert(steps, { title: 'Hidden\u202etext\nhere' });
  assert.equal(title, 'Hidden text here');
  assert.match(seams[0].when, /^Earlier steps are omitted\. Click /);
});

// Every seam repeats its context, so these plans once exceeded the 256 KiB limit for a blueprint.
const crowded = (text: string, url = '/demo') => {
  const locator = { by: 'text', name: text, container: { role: 'row', hasText: text }, position: 'first' };
  return validatePlan({ title: 'Crowded', url, steps: [
    ...Array(5).fill({ action: 'click', locator }), ...Array(75).fill({ action: 'text', locator, value: text }),
  ] });
};

test('a workflow with many long steps keeps every seam within the size limit', () => {
  for (const [text, url] of [
    ['界'.repeat(512), 'https://example.test/' + '界'.repeat(490)], ['"\\'.repeat(256), '/demo'], ['😀'.repeat(256), '/demo'],
  ]) {
    const blueprint = blueprintFromPlan(crowded(text, url));
    assert.equal(blueprint.seams.length, 75);
    // Leave room for the fields that an approval or export request adds.
    assert.ok(Buffer.byteLength(JSON.stringify(blueprint)) < 240 * 1024);
  }
});

async function studio(t: TestContext) {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return async (path: string, data: object) => {
    const response = await realFetch(origin + path, {
      method: 'POST', body: JSON.stringify(data),
      headers: { origin, 'x-casewright': 'studio', 'content-type': 'application/json' },
    });
    return { status: response.status, body: await response.json() };
  };
}
// Provider tests replace the global fetch, so keep the original for the local server.
const realFetch = globalThis.fetch;

test('an approved saved version gives the same draft every time, and stale or unapproved references are rejected', async t => {
  const call = await studio(t);
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Conversion must stay offline.'));
  const from = (data: object) => call('/api/blueprint/from-workflow', data);
  const project = { plan, notes: '', requirement: '' };
  const { body: { token } } = await call('/api/approve', { plan, reviewed: true });
  const { body: { id } } = await call('/api/projects/save', { ...project, token });
  await call('/api/knowledge/save', { plan, token });
  const { body: choices } = await call('/api/save-choices', {});
  assert.deepEqual(choices.map(({ source }) => source), ['project', 'knowledge']);

  const expected = blueprintFromPlan(validatePlan(plan));
  for (const workflow of [...choices, ...choices]) {
    const { status, body } = await from({ workflow });
    assert.equal(status, 200);
    assert.deepEqual(body.blueprint, expected);
    assert.equal(body.digest, blueprintDigest(expected));
    assert.equal(body.token, undefined);
    assert.equal((await call('/api/blueprint/export', { blueprint: body.blueprint })).status, 403);
  }

  const [saved] = choices;
  assert.equal((await from({ workflow: { ...saved, version: 2 } })).status, 409);
  assert.equal((await from({ workflow: { ...saved, source: 'client' } })).status, 409);
  // A client cannot vouch for its own plan.
  for (const data of [{}, { plan, token }, { workflow: null }, { workflow: { plan, approved: true } }])
    assert.equal((await from(data)).status, 400);
  const other = await from({ workflow: saved, plan: { ...plan, title: 'Unapproved' } });
  assert.equal(other.body.blueprint.title, plan.title);

  // An unapproved revision replaces the approved head.
  await call('/api/projects/save', { ...project, id, base: 1, plan: { ...plan, title: 'Edited' } });
  for (const version of [1, 2]) assert.equal((await from({ workflow: { ...saved, version } })).status, 409);
  assert.equal(network.mock.callCount(), 0);
});

test('a large approved workflow converts to the same digest twice', async t => {
  const call = await studio(t);
  const large = crowded('界'.repeat(160));
  const { body: { token } } = await call('/api/approve', { plan: large, reviewed: true });
  await call('/api/projects/save', { plan: large, notes: '', requirement: '', token });
  const { body: [workflow] } = await call('/api/save-choices', {});
  const first = await call('/api/blueprint/from-workflow', { workflow });
  assert.equal(first.status, 200, first.body.error);
  assert.equal(first.body.blueprint.seams.length, 75);
  assert.equal((await call('/api/blueprint/from-workflow', { workflow })).body.digest, first.body.digest);
});

const reply = { blueprint: example, questions: ['Who approves a new driver?'], warnings: ['The roster tool is assumed.'] };
const chat = (content: unknown, reason = 'stop') => Response.json({
  choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: reason }],
});

function provider(t: TestContext, respond: () => Response | Promise<Response> = () => chat(reply)) {
  const settings = {
    MODEL_BASE_URL: 'https://model.example.test/v1', MODEL_NAME: 'example:model', MODEL_API_KEY: 'synthetic-placeholder',
  };
  const previous = { ...process.env };
  Object.assign(process.env, settings);
  t.after(() => {
    for (const key of Object.keys(settings)) {
      if (key in previous) process.env[key] = previous[key];
      else delete process.env[key];
    }
  });
  return t.mock.method(globalThis, 'fetch', respond as typeof fetch);
}

const description = 'An assistant that adds drivers.\nA person approves each new driver.';

test('a consented description returns an unapproved draft with separate notes', async t => {
  const call = await studio(t);
  const stub = provider(t);
  const { status, body } = await call('/api/blueprint/draft', { consent: true, description, title: 'Not sent' });
  assert.equal(status, 200);
  assert.deepEqual(body.blueprint, example);
  assert.equal(body.digest, blueprintDigest(example));
  assert.deepEqual([body.questions, body.warnings], [reply.questions, reply.warnings]);
  assert.equal(body.token, undefined);
  assert.doesNotMatch(JSON.stringify([body.blueprint, body.markdown]), /Who approves|is assumed/);
  assert.equal((await call('/api/blueprint/export', { blueprint: body.blueprint })).status, 403);

  assert.equal(stub.mock.callCount(), 1);
  const [endpoint, options] = stub.mock.calls[0].arguments;
  assert.equal(String(endpoint), 'https://model.example.test/v1/chat/completions');
  const { messages } = JSON.parse(options.body as string);
  assert.deepEqual(JSON.parse(messages[1].content), { description });
  assert.doesNotMatch(options.body as string, /Not sent|synthetic-placeholder/);
  // The shape shown to the model must itself pass validation without findings.
  assert.deepEqual(reviewBlueprint(JSON.parse(messages[0].content.split('\n')[1]).blueprint), []);
});

test('no model request occurs without consent, configuration or a valid description', async t => {
  const call = await studio(t);
  const stub = provider(t);
  const draft = (data: object) => call('/api/blueprint/draft', { consent: true, description, ...data });
  for (const consent of [undefined, false, 'true', 1]) assert.equal((await draft({ consent })).status, 403);
  for (const value of [
    undefined, 1, '', ' \n ', 'x'.repeat(4001),
    'Use the key synthetic-placeholder.', 'Sign in with password: hunter2', '{"password": "hunter2"}', 'Send Bearer abcdef',
    'Use sk-' + 'a'.repeat(20), 'Connect to postgres://ada:pw@db.example.test', 'Ask ada@example.test for access', 'Name: [REDACTED]',
    'Open https://example.test/drivers',
    'Checkout pays with 4242 4242 4242 4242 and shows a receipt.', 'Pay with card 4242-4242-4242-4242.',
    'Pay with (4242424242424242).', 'Pay with\u00a04242\u00a04242\u200b4242\u20114242 today.', 'The number is 123-45-6789, then submit.',
  ]) {
    const { status, body } = await draft({ description: value });
    assert.equal(status, 400, String(value));
    assert.doesNotMatch(body.error, /hunter2|ada/);
  }
  delete process.env.MODEL_NAME;
  const { status, body } = await draft({});
  assert.equal(status, 400);
  assert.match(body.error, /MODEL_NAME/);
  assert.equal(stub.mock.callCount(), 0);
  process.env.MODEL_NAME = 'example:model';
  for (const value of ['x'.repeat(4000), 'Keeps 12 drivers, 30 days of history and 2026-12-25 as the start date.'])
    assert.equal((await draft({ description: value })).status, 200);
});

test('blueprint and test drafts share one active model request', async t => {
  const call = await studio(t);
  let started: PromiseWithResolvers<void>, held: PromiseWithResolvers<Response>;
  const stub = provider(t, () => {
    started.resolve();
    return held.promise;
  });
  // Let a failed assertion end the test instead of leaving a request open.
  t.after(() => held.resolve(new Response('ended', { status: 503 })));
  const blueprint = () => call('/api/blueprint/draft', { consent: true, description });
  const scenario = () => call('/api/draft', { consent: true, requirement: 'The list is empty.', url: '/demo' });
  for (const [first, second] of [[blueprint, scenario], [scenario, blueprint], [blueprint, blueprint]]) {
    const count = stub.mock.callCount();
    started = Promise.withResolvers();
    held = Promise.withResolvers();
    const pending = first();
    await Promise.race([started.promise, pending]);
    const busy = await second();
    assert.equal(busy.status, 409);
    assert.match(busy.body.error, /Another model request/);
    assert.equal(stub.mock.callCount(), count + 1);
    // A failed request must release the lock too.
    held.resolve(new Response('unavailable', { status: 503 }));
    assert.equal((await pending).status, 400);
  }
});

test('an invalid model reply is discarded whole', async t => {
  const call = await studio(t);
  let respond: () => Response;
  const stub = provider(t, () => respond());
  const seam = example.seams[0];
  const changed = (change: object) => ({ ...reply, blueprint: { ...example, ...change } });
  const replies: Record<string, () => Response> = {
    'not JSON': () => chat('Here is your blueprint.'),
    'not an object': () => chat('null'),
    'a bare blueprint': () => chat(example),
    'missing notes': () => chat({ blueprint: example }),
    'an unknown field': () => chat({ ...reply, plan }),
    'an approval claim beside the blueprint': () => chat({ ...reply, approved: true }),
    'an approval claim in the blueprint': () => chat(changed({ approved: true, token: 'x' })),
    'notes in the blueprint': () => chat(changed({ questions: reply.questions })),
    'an unknown nested field': () => chat(changed({ seams: [{ ...seam, approved: true }] })),
    'a dangling reference': () => chat(changed({ seams: [{ ...seam, covers: 'missing' }] })),
    'a secret': () => chat(changed({ target: 'Uses password: hunter2' })),
    'the configured key': () => chat(changed({ target: 'Uses synthetic-placeholder' })),
    'a secret in a note': () => chat({ ...reply, warnings: ['Sign in with password: hunter2'] }),
    'a web address': () => chat(changed({ target: 'See https://evil.example.test' })),
    'too many notes': () => chat({ ...reply, questions: Array(9).fill('Why?') }),
    'a note that is not text': () => chat({ ...reply, questions: [{}] }),
    'too many components': () => chat(changed({ components: Array(101).fill(example.components[0]) })),
    'excessive size': () => chat({ ...reply, padding: 'x'.repeat(128 * 1024) }),
    'a truncated reply': () => chat(reply, 'length'),
  };
  for (const [name, fn] of Object.entries(replies)) {
    respond = fn;
    const { status, body } = await call('/api/blueprint/draft', { consent: true, description });
    assert.equal(status, 400, name);
    assert.deepEqual(Object.keys(body), ['error'], name);
    assert.doesNotMatch(body.error, /hunter2|synthetic-placeholder|evil/, name);
  }
  // Nothing is retried.
  assert.equal(stub.mock.callCount(), Object.keys(replies).length);
});
