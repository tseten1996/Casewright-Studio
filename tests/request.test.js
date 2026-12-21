import test from 'node:test';
import assert from 'node:assert/strict';
import { compilePlan, expectedOutcome, validatePlan, validateStep } from '../src/plan.js';
import { parseRecording } from '../src/importer.js';

const check = { action: 'request', method: 'POST', path: '/api/save', status: 201 };
const click = { action: 'click', locator: { by: 'text', name: 'Save' } };
const plan = { title: 'Save', url: 'http://127.0.0.1:3000/form', steps: [click, check] };

test('request check waits before its trigger and asserts the first response', () => {
  assert.deepEqual(expectedOutcome(validatePlan(plan)), [check]);
  const source = compilePlan(plan);
  assert.match(source, /page\.waitForRequest.*request\.method\(\) === "POST".*url\.origin === "http:\/\/127.0.0.1:3000".*url\.pathname === "\/api\/save".*request\.response\(\).*status\(\).*\.click\(\).*expect\(await status2\).toBe\(201\)/s);
  assert.throws(() => parseRecording(source), /Line 5: Request checks are unsupported/);
});

test('request checks reject unsafe paths, coercion and extra fields', () => {
  for (const path of ['api', '//example.test', '/a?b', '/a#b', '/user:pass@host', '/%74oken/x',
    '/session/x', '/api-key/x', '/reset/x', '/magic-link/x', '/ghp_abc', '/email/x',
    '/./a', '/../x', '/a\\b', '/x;key=value', '/x\n', '/a%3fb', '/[REDACTED]']) {
    assert.throws(() => validateStep({ ...check, path }), undefined, path);
  }
  for (const fields of [{ method: 'TRACE' }, { method: ['POST'] }, { status: '201' },
    { status: 99 }, { status: 600 }, { status: 201.5 }, { headers: {} }, { locator: click.locator }])
    assert.throws(() => validateStep({ ...check, ...fields }));
});

test('noRequest shares request validation and observes only its trigger', () => {
  const absent = { action: 'noRequest', method: 'POST', path: '/api/save' };
  const input = { ...plan, steps: [click, { ...check, path: '/other' }, absent] };
  assert.deepEqual(expectedOutcome(validatePlan(input)), input.steps.slice(1));
  for (const fields of [{ status: 200 }, { method: 'TRACE' }, { path: '//other.test/save' },
    { path: '/save?key=x' }, { path: '/token/x' }, { locator: click.locator }])
    assert.throws(() => validateStep({ ...absent, ...fields }));
  const source = compilePlan(input);
  assert.match(source, /request.method\(\) === "POST" && url.origin === "http:\/\/127.0.0.1:3000" && url.pathname === "\/api\/save"/);
  assert.match(source, /page.on\('request', observe3\).*\.click\(\).*page\.locator\(':root'\)\.waitFor.*page.off\('request', observe3\).*expect\(await status2\).*expect\(sent3\).toBe\(false\)/s);
  assert.throws(() => parseRecording(source));
});
