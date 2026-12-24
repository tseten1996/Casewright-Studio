import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { proposeRepair } from '../src/agent.js';
import type { MemoryReader } from '../src/memory-store.js';
import { mockProvider } from '../src/mock-provider.js';
import type { PlanLocator } from '../src/plan.js';
import { openProjects } from '../src/projects.js';
import { approvedChoice, limitCandidates, sessionRejections } from '../src/repair-memory.js';

const route = 'http://127.0.0.1:4321/items';
const save: PlanLocator = { by: 'role', role: 'button', name: 'Save' };
const store: PlanLocator = { by: 'role', role: 'button', name: 'Store' };
const keep: PlanLocator = { by: 'role', role: 'button', name: 'Keep' };
const item: PlanLocator = { by: 'label', name: 'Item' };
const failed = { route, before: save };
const candidates = [store, keep, item];
const signal = new AbortController().signal;
const plan = { title: 'Save item', url: route, steps: [
  { action: 'click', locator: save }, { action: 'visible', locator: item },
] };

test('a rejection excludes one candidate for its exact route and failed locator', () => {
  const rejections = sessionRejections();
  rejections.track('first', { ...failed, after: store });
  rejections.decide('unknown', 'discarded');
  assert.deepEqual(rejections.remaining(failed, candidates), [0, 1, 2]);
  rejections.decide('first', 'discarded');
  assert.deepEqual(rejections.remaining(failed, candidates), [1, 2]);
  assert.deepEqual(rejections.remaining(failed, [{ name: 'Store', role: 'button', by: 'role' }]), []);
  assert.deepEqual(rejections.remaining({ route: route + '/new', before: save }, candidates), [0, 1, 2]);
  assert.deepEqual(rejections.remaining({ route, before: { ...save, position: 1 } }, candidates), [0, 1, 2]);
  assert.deepEqual(sessionRejections().remaining(failed, candidates), [0, 1, 2]);
});

test('adding a proposal removes only the rejection made by that proposal', () => {
  const rejections = sessionRejections();
  for (const id of ['first', 'second']) {
    rejections.track(id, { ...failed, after: store });
    rejections.decide(id, 'discarded');
  }
  rejections.decide('first', 'added');
  assert.deepEqual(rejections.remaining(failed, candidates), [1, 2]);
  rejections.decide('second', 'added');
  assert.deepEqual(rejections.remaining(failed, candidates), [0, 1, 2]);
});

test('the oldest rejection is dropped at the limit', () => {
  const rejections = sessionRejections();
  const names = Array.from({ length: 257 }, (_, i): PlanLocator => ({ by: 'label', name: 'Item ' + i }));
  names.forEach((after, i) => {
    rejections.track(String(i), { ...failed, after });
    rejections.decide(String(i), 'discarded');
  });
  assert.deepEqual(rejections.remaining(failed, names), [0]);
});

test('a rejection can be removed after its proposal expires, but an expired proposal cannot be rejected', () => {
  const rejections = sessionRejections();
  rejections.track('dismissed', { ...failed, after: store });
  rejections.track('pending', { ...failed, after: keep });
  rejections.decide('dismissed', 'discarded');
  for (let i = 0; i < 1024; i++) rejections.track(String(i), { ...failed, after: item });
  rejections.decide('pending', 'discarded');
  assert.deepEqual(rejections.remaining(failed, candidates), [1, 2]);
  rejections.decide('dismissed', 'added');
  assert.deepEqual(rejections.remaining(failed, candidates), [0, 1, 2]);
});

test('the provider sees only remaining candidates and its choice maps back to the original index', async t => {
  const provider = mockProvider({ choice: 1 });
  const spy = t.mock.method(provider, 'propose');
  const result = await proposeRepair(plan, 0, candidates, signal, { provider: limitCandidates(provider, [0, 2]) });
  assert.equal(result.index, 2);
  assert.deepEqual(result.plan.steps[0].locator, item);
  assert.deepEqual(spy.mock.calls[0].arguments[0], { kind: 'repair', action: 'click',
    candidates: [{ index: 0, by: 'role', role: 'button' }, { index: 1, by: 'label', role: undefined }] });
});

test('refusals pass through and a choice outside the remaining candidates is invalid', async () => {
  const run = (choice: unknown) => proposeRepair(plan, 0, candidates, signal,
    { provider: limitCandidates(mockProvider({ choice }), [0, 2]) });
  assert.deepEqual(await run('refuse'), { status: 'refused' });
  await assert.rejects(run(2), { message: 'The agent did not return a valid proposal.' });
});

function memory(t: TestContext) {
  const projects = openProjects(':memory:');
  t.after(projects.close);
  const { memory } = projects;
  return {
    memory,
    approve: (after: PlanLocator, change = {}) => memory.recordApprovedRepair({ ...failed, after, ...change }),
    outcome: (locator: PlanLocator, passed: boolean, change = {}) =>
      memory.recordOutcomes({ route, outcomes: [{ locator, passed }], ...change }),
  };
}

test('one approved candidate is chosen by its original index', async t => {
  const { memory: reader, approve } = memory(t);
  assert.equal(await approvedChoice(reader, failed, candidates, [0, 1, 2]), undefined);
  await approve(keep);
  assert.equal(await approvedChoice(reader, failed, candidates, [0, 1, 2]), 1);
  assert.equal(await approvedChoice(reader, failed, candidates, [0, 2]), undefined, 'rejected');
  assert.equal(await approvedChoice(reader, failed, [store, item], [0, 1]), undefined, 'not on the page');
  assert.equal(await approvedChoice(reader, { route, before: item }, candidates, [0, 1, 2]), undefined);
});

test('several approved candidates are ambiguous until only one is eligible', async t => {
  const { memory: reader, approve, outcome } = memory(t);
  await approve(store);
  await approve(keep);
  assert.equal(await approvedChoice(reader, failed, candidates, [0, 1, 2]), undefined);
  assert.equal(await approvedChoice(reader, failed, candidates, [1, 2]), 1);
  await outcome(keep, false);
  assert.equal(await approvedChoice(reader, failed, candidates, [0, 1, 2]), 0);
});

test('only the latest result on the same route decides whether a repair is failing', async t => {
  const { memory: reader, approve, outcome } = memory(t);
  await approve(store);
  await outcome(store, false, { route: '/demo' });
  assert.equal(await approvedChoice(reader, failed, candidates, [0, 1, 2]), 0);
  await outcome(store, false);
  assert.equal(await approvedChoice(reader, failed, candidates, [0, 1, 2]), undefined);
  await outcome(store, true);
  assert.equal(await approvedChoice(reader, failed, candidates, [0, 1, 2]), 0);
});

test('a remembered locator is never returned unless it matches a trace candidate', async () => {
  const reader = {
    approvedRepairs: async () => [{ ...failed, after: { by: 'css', name: 'body' }, approvals: 1, approved: '' }],
    locatorHealth: async () => [],
  } as unknown as MemoryReader;
  await assert.rejects(approvedChoice(reader, failed, candidates, [0, 1, 2]));
});
