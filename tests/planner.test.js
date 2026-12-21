import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftPlan, modelInfo, rankChecks } from '../src/planner.js';

const click = { action: 'click', locator: { by: 'role', role: 'button', name: 'Save' } };
const check = { action: 'text', locator: { by: 'role', role: 'status', name: '' }, value: 'Saved' };
const input = {
  requirement: 'After Save the status must read Saved.',
  url: 'https://qa.example.test:8443/editor',
  steps: [click],
};
const answer = {
  title: 'Verify Save',
  append: [check],
  questions: [],
  warnings: ['Confirm the status locator.'],
};

function provider(t, reply = () => chat(answer)) {
  const settings = {
    MODEL_BASE_URL: 'https://model.example.test/engine/v1/',
    MODEL_NAME: 'example:model',
    MODEL_API_KEY: 'synthetic-placeholder',
    OPENAI_API_KEY: 'synthetic-agent-value',
    CASEWRIGHT_GITHUB_TOKEN: 'synthetic-github-value',
  };
  const previous = { ...process.env };
  Object.assign(process.env, settings);
  t.after(() => {
    for (const key of Object.keys(settings)) {
      if (key in previous) process.env[key] = previous[key];
      else delete process.env[key];
    }
  });
  return t.mock.method(globalThis, 'fetch', reply);
}

function chat(draft, reason = 'stop') {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(draft) }, finish_reason: reason }],
  });
}

test('missing configuration, plaintext remote requests and URL credentials stay offline', async (t) => {
  const stub = provider(t);
  const disabled = { enabled: false, model: '', origin: '' };
  for (const value of [
    '',
    'bad-url',
    'http://model.example.test',
    'https://user:pw@example.test/',
    'https://example.test/?key=example',
    'https://example.test/#key',
    'file:///test',
  ]) {
    process.env.MODEL_BASE_URL = value;
    assert.deepEqual(modelInfo(), disabled);
    await assert.rejects(draftPlan(input), /disabled/);
  }
  process.env.MODEL_BASE_URL = 'https://example.test/v1';
  process.env.MODEL_NAME = process.env.MODEL_API_KEY;
  assert.deepEqual(modelInfo(), disabled);
  delete process.env.MODEL_NAME;
  assert.deepEqual(modelInfo(), disabled);
  assert.equal(stub.mock.callCount(), 0);
});

test('provider sees only the requirement, URL path and validated steps, with a separate authorization header', async (t) => {
  const stub = provider(t);
  assert.deepEqual(modelInfo(), {
    enabled: true,
    origin: 'https://model.example.test',
    model: 'example:model',
  });
  const result = await draftPlan({ ...input, source: 'private repo contents' });
  assert.deepEqual(result, {
    plan: { title: answer.title, url: input.url, steps: [click, check] },
    questions: [],
    warnings: answer.warnings,
  });
  assert.equal(stub.mock.callCount(), 1);
  const [endpoint, options] = stub.mock.calls[0].arguments;
  assert.equal(String(endpoint), 'https://model.example.test/engine/v1/chat/completions');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers.Authorization, 'Bearer synthetic-placeholder');
  const data = JSON.parse(options.body);
  assert.equal(data.stream, false);
  assert.equal(data.model, 'example:model');
  assert.deepEqual(data.response_format, { type: 'json_object' });
  assert.deepEqual(JSON.parse(data.messages[1].content), {
    requirement: input.requirement,
    path: '/editor',
    steps: [click],
  });
  assert.doesNotMatch(options.body, /qa\.example|8443|private repo|synthetic-placeholder/);
});

test('local endpoint permits a keyless, requirement-only draft and preserves /demo', async (t) => {
  const stub = provider(t, () => chat({ ...answer, append: [click, check] }));
  process.env.MODEL_BASE_URL = 'http://127.0.0.1:11434/v1';
  delete process.env.MODEL_API_KEY;
  const result = await draftPlan({ requirement: input.requirement, url: '/demo' });
  assert.deepEqual(result.plan, { title: answer.title, url: '/demo', steps: [click, check] });
  assert.equal(stub.mock.calls[0].arguments[1].headers.Authorization, undefined);
});

test('invalid input, suspected secrets and redacted fields do not reach the model', async (t) => {
  const stub = provider(t);
  const fill = (name, value) => ({ action: 'fill', locator: { by: 'label', name }, value });
  for (const change of [
    { url: 'https://example.test/?internal=1' },
    { url: 'https://example.test/token/something' },
    { requirement: '' },
    { requirement: 'x'.repeat(4001) },
    { requirement: 'Open https://example.test' },
    { requirement: 'Use synthetic-github-value here' },
    { requirement: 'Use synthetic-agent-value here' },
    { steps: [fill('Password', 'sample')] },
    { steps: [fill('User', '[REDACTED]')] },
    { steps: [fill('Secret key', 'sample')] },
    { steps: [fill('User', 'Bearer example')] },
    { steps: [{ ...fill('API key', 'sample'), action: 'value' }] },
    { steps: [{ ...fill('Password', 'sample'), action: 'notValue' }] },
    { steps: [{ ...click, extra: 'hidden' }] },
    { steps: Array(81).fill(click) },
  ]) {
    await assert.rejects(draftPlan({ ...input, ...change }));
  }
  assert.equal(stub.mock.callCount(), 0);
});

test('model output cannot replace recorded assertions, change the URL, run JS or end in an interaction', async (t) => {
  let reply;
  provider(t, () => chat(reply));
  for (const change of [
    { url: 'https://elsewhere.example.test' },
    { steps: [] },
    { approved: true },
    { append: [] },
    { append: [check, click] },
    { append: [{ action: 'evaluate' }, check] },
    { append: [{ action: 'fill', locator: { by: 'label', name: 'Password' }, value: 'example' }, check] },
    { append: [{ action: 'notValue', locator: { by: 'label', name: 'Password' }, value: 'sample' }] },
    { append: Array(80).fill(check) },
    { warnings: ['synthetic-placeholder'] },
    { warnings: ['synthetic-agent-value'] },
    { questions: [1] },
    { warnings: Array(9).fill('note') },
    { title: 'x'.repeat(161) },
  ]) {
    reply = { ...answer, ...change };
    await assert.rejects(draftPlan(input), /invalid draft/);
  }
  reply = answer;
  const draft = await draftPlan({ ...input, steps: [check, click] });
  assert.deepEqual(draft.plan.steps, [check, click, check]);
});

test('rejects oversized, truncated, unavailable or malformed provider responses without exposing details', async (t) => {
  let reply;
  provider(t, () => reply());
  for (const fn of [
    () => new Response('private error', { status: 401 }),
    () => new Response('private error'),
    () => new Response('short', { headers: { 'content-length': '200000' } }),
    () => new Response('x'.repeat(128 * 1024 + 1)),
    () => chat(answer, 'length'),
    () => {
      throw new Error('private error');
    },
  ]) {
    reply = fn;
    await assert.rejects(
      draftPlan(input),
      /** @param {Error} err */ (err) => err.message.includes('complete response') && !err.message.includes('private error'),
    );
  }
  const timer = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  await assert.rejects(draftPlan(input), /timed out/);
  assert.equal(timer.mock.calls[0].arguments[0], 45_000);
});

test('revision shares a neutral observation and accepts only additional assertions', async (t) => {
  const stub = provider(t);
  const plan = { ...input, title: 'Original', url: '/demo', steps: [click, check], token: 'private' };
  const draft = await draftPlan(plan, true);
  assert.equal(draft.plan.title, plan.title);
  assert.deepEqual(draft.plan.steps, [click, check, check]);
  const payload = JSON.parse(stub.mock.calls[0].arguments[1].body);
  const prompt = JSON.parse(payload.messages[1].content);
  assert.equal(prompt.observation, 'Both demo builds passed.');
  assert.deepEqual(Object.keys(prompt).sort(), ['observation', 'path', 'requirement', 'steps']);
  for (const append of [[], [click, check]]) {
    stub.mock.mockImplementation(() => chat({ ...answer, append }));
    await assert.rejects(draftPlan(plan, true), /invalid draft/);
  }
});

test('revisions validate the original title while new drafts require a valid model title', async t => {
  provider(t, () => chat({ ...answer, title: 'x'.repeat(161) }));
  const plan = { ...input, title: 'Original' };
  assert.equal((await draftPlan(plan, true)).plan.title, 'Original');
  await assert.rejects(draftPlan({ ...plan, title: '' }, true), /invalid draft/);
  await assert.rejects(draftPlan(plan), /invalid draft/);
});

test('recording metadata stays local and only the original prefix can carry it', async (t) => {
  const provenance = {
    sessionId: '12345678-1234-4567-8123-123456789abc', environment: 'https://private.example.test',
    action: 'click', target: 'button', targetId: 1,
  };
  const recorded = { ...click, provenance };
  const stub = provider(t);
  const result = await draftPlan({ ...input, steps: [recorded] });
  assert.deepEqual(result.plan.steps, [recorded, check]);
  assert.doesNotMatch(stub.mock.calls[0].arguments[1].body, /private.example.test|provenance|12345678/);
  stub.mock.mockImplementation(() => chat({ ...answer, append: [{ ...check, provenance: { ...provenance, environment: '/demo' } }] }));
  await assert.rejects(draftPlan(input));
});

test('ranking accepts only a unique subset of observed indexes and falls back atomically', async t => {
  const suggestions = [{ afterStep: 1, assertion: check }, { afterStep: 3, assertion: check }];
  let reply;
  provider(t, () => reply);
  for (const indexes of [[1, 0], [1], []]) {
    reply = chat({ indexes });
    assert.deepEqual(await rankChecks(input.requirement, suggestions), { ranked: true, suggestions: indexes.map(i => suggestions[i]) });
  }
  for (const invalid of [null, [1], { indexes: [1], append: [check] },
    ...[[1, 2], [-1], [1, 1], [0.5], ['1'], [check], null].map(indexes => ({ indexes }))]) {
    reply = chat(invalid);
    assert.deepEqual(await rankChecks(input.requirement, suggestions), { ranked: false, suggestions });
  }
  reply = new Response('invalid');
  assert.deepEqual(await rankChecks(input.requirement, suggestions), { ranked: false, suggestions });
});

test('only reviewer steps can carry parameters through model drafting', async t => {
  const marked = { ...check, parameter: 'Message' };
  const stub = provider(t);
  const request = { ...input, steps: [marked] };
  assert.deepEqual((await draftPlan(request)).plan.steps, [marked, check]);
  stub.mock.mockImplementation(() => chat({ ...answer, append: [{ ...check, parameter: 'Injected' }] }));
  await assert.rejects(draftPlan(request));
});
