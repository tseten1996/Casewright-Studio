import assert from 'node:assert/strict';
import test from 'node:test';
import { appBugMessage, triageFailure, type TriageHistory, type TriageRun, type Verdict } from '../src/triage.js';

const missing = 'target not found', duplicate = 'target not unique';
const assertion = 'assertion did not match', timeout = 'timed out';
const passed: TriageHistory = { planPassed: true, locatorPasses: 3 };
const neverPassed: TriageHistory = { planPassed: false, locatorPasses: 0 };

// The run fails at step 3 unless a case says otherwise.
const response = (status: number | null, step: number | null = 3): TriageRun => ({ requests: [{ step, status }] });
const error = (kind: 'page' | 'console', step = 3): TriageRun => ({ requests: [], errors: [{ kind, step }] });

const cases: [name: string, cause: string | undefined, run: TriageRun, history: TriageHistory, expected: Verdict][] = [
  ...[missing, duplicate, timeout, assertion].flatMap((cause): typeof cases => [
    [cause + ' with an HTTP 500', cause, response(500), neverPassed, 'likely-app-bug'],
    [cause + ' with a page error', cause, error('page'), {}, 'likely-app-bug'],
  ]),
  ['HTTP 599', missing, response(599), {}, 'likely-app-bug'],
  ['HTTP 499', missing, response(499), {}, 'selector-drift'],
  ['HTTP 404', missing, response(404), {}, 'selector-drift'],
  ['a status outside the HTTP range', missing, response(600), {}, 'selector-drift'],
  ['no response', missing, response(null), {}, 'selector-drift'],
  ['HTTP 500 one step earlier', missing, response(500, 2), {}, 'likely-app-bug'],
  ['HTTP 500 two steps earlier', missing, response(500, 1), {}, 'selector-drift'],
  ['HTTP 500 after the failed step', missing, response(500, 4), {}, 'selector-drift'],
  ['a page error one step earlier', missing, error('page', 2), {}, 'likely-app-bug'],
  ['a page error two steps earlier', missing, error('page', 1), {}, 'selector-drift'],
  ['navigation HTTP 500 before step 1', missing, { ...response(500, null), failedStep: 1 }, {}, 'likely-app-bug'],
  ['navigation HTTP 500 before step 2', missing, { ...response(500, null), failedStep: 2 }, {}, 'selector-drift'],
  ['a navigation page error before step 1', missing, { ...error('page', 0), failedStep: 1 }, {}, 'likely-app-bug'],
  ['a navigation timeout with HTTP 500', timeout, { ...response(500, null), failedStep: 0 }, {}, 'likely-app-bug'],
  ['a console error alone', missing, error('console'), passed, 'selector-drift'],
  ['a failed assertion after a passing run', assertion, response(200), passed, 'likely-app-bug'],
  ['a failed assertion that never passed', assertion, response(200), neverPassed, 'undetermined'],
  ['a failed assertion without history', assertion, response(200), {}, 'undetermined'],
  ['a failed assertion with a console error', assertion, error('console'), neverPassed, 'undetermined'],
  ['a missing target after a passing run', missing, response(200), passed, 'selector-drift'],
  ['a duplicate target', duplicate, response(200), {}, 'selector-drift'],
  ['a timeout after a passing run', timeout, response(200), passed, 'undetermined'],
  ['an unknown cause with HTTP 500', 'unknown', response(500), passed, 'undetermined'],
  ['a blocked request with a page error', 'blocked network request', error('page'), passed, 'undetermined'],
  ['no cause', undefined, response(500), passed, 'undetermined'],
  ['no failed step', missing, { ...response(500), failedStep: undefined }, {}, 'selector-drift'],
];

for (const [name, cause, run, history, expected] of cases) {
  test('triage: ' + name + ' is ' + expected, () => {
    assert.equal(triageFailure({ failedStep: 3, cause, ...run }, history).verdict, expected);
  });
}

test('evidence holds only counts from the last two steps, the step and the history', () => {
  const secret = 'https://example.test/?key=private';
  const run = {
    failedStep: 3, cause: missing, message: secret,
    requests: [{ step: 1, status: 500, path: secret }, { step: 2, status: 503, path: secret }, { step: 3, status: 404, path: secret }],
    errors: [{ kind: 'page' as const, step: 3, text: secret }, { kind: 'console' as const, step: 2 }, { kind: 'console' as const, step: 1 }],
  };
  assert.deepEqual(triageFailure(run, passed), {
    verdict: 'likely-app-bug',
    evidence: { failedStep: 3, serverErrors: 1, pageErrors: 1, consoleErrors: 1, planPassed: true, locatorPasses: 3 },
  });
  assert.deepEqual(triageFailure({ failedStep: 1, cause: missing, requests: [] }, {}).evidence,
    { failedStep: 1, serverErrors: 0, pageErrors: 0, consoleErrors: 0 });
});

test('only a likely app bug has an explanation, and it recommends proof when the plan is eligible', () => {
  const bug = triageFailure({ failedStep: 3, cause: missing, ...response(500) }, {});
  const eligible = appBugMessage(bug, true);
  assert.match(eligible, /^Likely app bug\. .*HTTP 5xx.*Choose Request proof.*issue draft/);
  assert.doesNotMatch(appBugMessage(bug, false), /Request proof/);
  const regression = triageFailure({ failedStep: 3, cause: assertion, requests: [] }, passed);
  assert.match(appBugMessage(regression, false), /^Likely app bug\. .*passed in an earlier local run/);
  assert.equal(appBugMessage(triageFailure({ failedStep: 3, cause: missing, requests: [] }, {}), true), undefined);
  assert.equal(appBugMessage(undefined, true), undefined);
});
