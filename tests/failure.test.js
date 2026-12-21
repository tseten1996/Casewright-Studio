import assert from 'node:assert/strict';
import test from 'node:test';
import { failureCause } from '../src/failure.js';

test('specific locator diagnostics take precedence over assertion failures', () => {
  const prefix = 'Error: expect(locator).toHaveText(expected) failed\n\nLocator: getByText("Save")\nExpected: "Done"\n';
  assert.equal(failureCause({ message: prefix + 'Error: element(s) not found' }), 'target not found');
  assert.equal(failureCause({ message: prefix + 'Error: strict mode violation: resolved to 2 elements' }), 'target not unique');
  assert.equal(failureCause({ message: prefix + 'Received: "Error: strict mode violation: TimeoutError"' }), 'assertion did not match');
});

test('unrecognized errors cannot supply their own cause through call logs', () => {
  const message = 'Error: unexpected\nCall log:\n  - waiting for getByText("TimeoutError: strict mode violation")';
  assert.equal(failureCause({ message }), 'unknown');
  assert.equal(failureCause({ message }, 'timedOut'), 'timed out');
  assert.equal(failureCause(), 'unknown');
});
