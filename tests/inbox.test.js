import assert from 'node:assert/strict';
import test from 'node:test';
import sample from '../examples/sample.json' with { type: 'json' };
import { createInbox } from '../src/inbox.js';

const digest = 'a'.repeat(64);

test('summaries are newest first and next peeks at the oldest pending draft', () => {
  const inbox = createInbox();
  assert.equal(inbox.next(), undefined);
  const first = inbox.add(sample);
  const second = inbox.add({ ...sample, title: ' Second ' });
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  assert.equal(new Date(first.created).toISOString(), first.created);
  assert.equal(first.source, 'mcp');
  assert.equal(first.title, sample.title);
  assert.equal(second.title, 'Second');
  assert.equal('plan' in first, false);
  assert.deepEqual(inbox.list(), [second, first]);
  assert.deepEqual(inbox.next(), { ...first, plan: sample });
  assert.equal(inbox.next().id, first.id);
  inbox.markLoaded(first.id);
  assert.equal(inbox.next().id, second.id);
  inbox.markDiscarded(second.id);
  assert.equal(inbox.next(), undefined);
});

test('invalid and sensitive drafts are rejected without exposing their contents', () => {
  const inbox = createInbox();
  for (const plan of [{}, { ...sample, title: 'token=abc' }])
    assert.throws(() => inbox.add(plan), error => error instanceof Error && !error.message.includes('abc'));
  assert.deepEqual(inbox.list(), []);
});

test('the validated MCP proposal is limited to 256 KiB of UTF-8', () => {
  const names = ['first', 'second'];
  const plan = {
    ...sample,
    steps: names.map(parameter => ({ ...sample.steps[2], parameter })),
    rows: Array.from({ length: 100 }, (_, i) => ({
      name: 'Row ' + i, values: { first: '界'.repeat(450), second: '界'.repeat(450) },
    })),
  };
  const inbox = createInbox();
  assert.ok(JSON.stringify({ plan }).length < 256 * 1024);
  assert.throws(() => inbox.add(plan), { message: 'Proposal exceeds 256 KiB.' });
  plan.rows.splice(80);
  inbox.add(plan);
});

test('only the oldest discarded draft can be evicted at capacity', () => {
  const inbox = createInbox();
  const items = Array.from({ length: 20 }, () => inbox.add(sample));
  inbox.markLoaded(items[0].id);
  inbox.markApproved(items[0].id, digest);
  inbox.markLoaded(items[1].id);
  assert.throws(() => inbox.add(sample), /inbox is full/);
  inbox.markDiscarded(items[3].id);
  inbox.markDiscarded(items[2].id);
  assert.ok(inbox.get(items[2].id));
  inbox.add(sample);
  assert.equal(inbox.get(items[2].id), undefined);
  assert.ok(inbox.get(items[3].id));
  assert.equal(inbox.list().length, 20);
  const small = createInbox({ limit: 1 });
  small.add(sample);
  assert.throws(() => small.add(sample), /inbox is full/);
});

const changes = {
  loaded: (inbox, id) => inbox.markLoaded(id),
  approved: (inbox, id) => inbox.markApproved(id, digest),
  discarded: (inbox, id) => inbox.markDiscarded(id),
};
for (const [from, allowed] of Object.entries({
  pending: ['loaded', 'discarded'], loaded: ['approved', 'discarded'],
  approved: ['approved'], discarded: [],
})) {
  test('review transitions from ' + from, () => {
    for (const [to, change] of Object.entries(changes)) {
      const inbox = createInbox();
      const { id } = inbox.add(sample);
      if (from === 'loaded' || from === 'approved') inbox.markLoaded(id);
      if (from === 'approved') inbox.markApproved(id, digest);
      if (from === 'discarded') inbox.markDiscarded(id);
      const before = inbox.get(id);
      if (from !== 'approved')
        assert.throws(() => inbox.recordRun(id, { passed: true }), /Approve the draft/);
      if (allowed.includes(to)) {
        const result = change(inbox, id);
        assert.equal(result.status, to);
        assert.equal(result.digest, to === 'approved' ? digest : undefined);
        assert.equal('plan' in result, false);
        assert.deepEqual(inbox.get(id), { ...result, plan: sample });
      } else {
        assert.throws(() => change(inbox, id), /Invalid approval inbox status change/);
        assert.deepEqual(inbox.get(id), before);
      }
    }
  });
}

test('unknown IDs cannot be updated', () => {
  const inbox = createInbox();
  for (const change of Object.values(changes))
    assert.throws(() => change(inbox, 'missing'), /Unknown approval inbox item/);
  assert.throws(() => inbox.recordRun('missing', { passed: true }), /Unknown approval inbox item/);
});

test('approval is idempotent and retains only the ten newest sanitized runs', () => {
  const inbox = createInbox();
  const { id } = inbox.add(sample);
  inbox.markLoaded(id);
  assert.throws(() => inbox.markApproved(id, 'token=abc'), { message: 'Invalid approval digest.' });
  inbox.markApproved(id, digest);
  for (const fields of [{ cause: 'token=abc' }, { browser: 'token=abc' }, { durationMs: -1 }])
    assert.throws(() => inbox.recordRun(id, { passed: false, ...fields }), { message: 'Invalid run summary.' });
  const runs = Array.from({ length: 12 }, (_, durationMs) => ({
    passed: false, durationMs, failedStep: 2, cause: 'target not found', browser: 'chromium',
  }));
  for (const run of runs) {
    const report = { ...run, message: 'token=abc', trace: 'private' };
    inbox.recordRun(id, report);
  }
  const result = inbox.markApproved(id, 'b'.repeat(64));
  assert.equal(result.digest, digest);
  assert.deepEqual(result.runs, runs.slice(-10));
});

test('inputs, details and summaries cannot mutate stored plans or runs', () => {
  const inbox = createInbox();
  const input = structuredClone(sample);
  const added = inbox.add(input);
  const { id } = added;
  input.steps[0].locator.name = 'changed';
  inbox.next().plan.steps[0].locator.name = 'changed';
  inbox.get(id).plan.steps.length = 0;
  const loaded = inbox.markLoaded(id);
  const approved = inbox.markApproved(id, digest);
  const run = { passed: true };
  const recorded = inbox.recordRun(id, run);
  run.passed = false;
  for (const copy of [added, loaded, approved, recorded, inbox.list()[0], inbox.get(id)]) {
    copy.title = 'changed';
    if (copy.runs.length) copy.runs[0].passed = false;
    copy.runs.push({ passed: false });
  }
  const item = inbox.get(id);
  assert.deepEqual(item.plan, sample);
  assert.equal(item.title, sample.title);
  assert.deepEqual(item.runs, [{ passed: true }]);
});

test('approved drafts retain blocked network failures', () => {
  const inbox = createInbox();
  const { id } = inbox.add(sample);
  inbox.markLoaded(id);
  inbox.markApproved(id, digest);
  const run = { passed: false, cause: 'blocked network request' };
  assert.deepEqual(inbox.recordRun(id, run).runs, [run]);
});
