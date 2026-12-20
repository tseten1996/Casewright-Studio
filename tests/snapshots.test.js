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
  assert.deepEqual(read(), { before: '<body>\n  <p>\n    Ready', after: '<body>\n  <p>\n    Ready\n  Failed' });
  delete events.at(-2).error;
  assert.equal(read(), undefined);
});
