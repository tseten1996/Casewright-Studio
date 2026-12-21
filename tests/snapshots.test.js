import assert from 'node:assert/strict';
import test from 'node:test';
import { failedSnapshots } from '../src/snapshots.js';

function frame(snapshotName, html, isMainFrame = true) {
  return { type: 'frame-snapshot', snapshot: { frameId: isMainFrame ? 'main' : 'child', isMainFrame, snapshotName, html } };
}

test('only the failed call supplies snapshots, including nodes from older frames', () => {
  const events = [
    frame('previous', ['BODY', {}, ['P', {}, 'Ready'], ['SCRIPT', {}, 'ignored']]),
    { type: 'before', callId: 'click', beforeSnapshot: 'start' },
    frame('start', [[1, 4]]),
    frame('start', ['BODY', {}, 'other frame'], false),
    frame('input', ['BODY', {}, 'Pressed']),
    { type: 'after', callId: 'click', afterSnapshot: 'end', error: { message: 'timeout' } },
  ];
  const read = () => failedSnapshots(events.map(event => JSON.stringify(event)).join('\n'));
  assert.equal(read(), undefined);
  events.push(frame('end', ['BODY', {}, [[3, 1]], 'Failed']));
  assert.deepEqual(read(), {
    before: '<body>\n  <p>\n    Ready',
    after: '<body>\n  <p>\n    Ready\n  Failed',
    candidates: [{ by: 'text', name: 'Ready' }],
  });
  delete events.at(-2).error;
  assert.equal(read(), undefined);
});

function candidates(...children) {
  const events = [
    { type: 'before', callId: 'click', beforeSnapshot: 'start', params: { selector: 'internal:role=button[name="Save"s]' } },
    frame('start', ['BODY', {}, ['BUTTON', {}, 'Stale']]),
    frame('end', ['BODY', {}, ...children]),
    { type: 'after', callId: 'click', afterSnapshot: 'end', error: {} },
  ];
  return failedSnapshots(events.map(event => JSON.stringify(event)).join('\n')).candidates;
}

test('the failed role ranks ahead of other controls and suggestions stop at five', () => {
  const result = candidates(
    ...Array.from({ length: 6 }, (_, i) => ['A', { href: '/' }, 'Link ' + i]),
    ['BUTTON', {}, ['SPAN', {}, 'Save changes']],
  );
  assert.equal(result.length, 5);
  assert.deepEqual(result[0], { by: 'role', role: 'button', name: 'Save changes' });
});

test('skip ambiguous, hidden and sensitive targets and use supported locator types', () => {
  assert.deepEqual(candidates(
    ['BUTTON', {}, 'Duplicate'], ['BUTTON', {}, 'Duplicate'],
    ['BUTTON', { hidden: '' }, 'Hidden'], ['SCRIPT', {}, 'ignored'],
    ['INPUT', { type: 'password', value: 'private' }],
    ['TEXTAREA', {}, 'private'], ['BUTTON', {}, 'Bearer private'],
    ['BUTTON', {}, '[REDACTED]'], ['BUTTON', {}, 'x'.repeat(513)],
    ['LABEL', {}, 'Item', ['INPUT', { value: 'private' }]],
    ['DIV', { role: 'unsupported', 'data-testid': 'summary' }, 'Finished'],
  ), [
    { by: 'label', name: 'Item' },
    { by: 'testId', name: 'summary' },
    { by: 'text', name: 'Finished' },
  ]);
});
