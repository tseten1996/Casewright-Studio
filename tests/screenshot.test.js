import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { runLocal } from '../src/local-runner.js';
import { compareScreenshot } from '../src/screenshot.js';

test('oversized differences still report a mismatch without sending an image', async () => {
  const png = Buffer.alloc(4 * 1024 * 1024 + 1);
  await assert.rejects(compareScreenshot({ screenshot: async () => png }, 'old', () => assert.fail()),
    /Screenshot differs from baseline/);
});

test('changed rows continue past the review limit and pause only for a missing baseline', async t => {
  const app = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<label>City<input></label>');
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (app.address()).port;
  const rows = Array.from({ length: 7 }, (_, i) => ({ name: 'Row ' + i, values: { City: 'City ' + i } }));
  const plan = { title: 'Cities', url, rows, steps: [
    { action: 'fill', locator: { by: 'label', name: 'City' }, value: '', parameter: 'City' },
    { action: 'screenshot', value: 'city.png' },
  ] };
  const hashes = rows.slice(0, 5).map(() => ({ 'city.png': 'old' }));
  const result = await runLocal(plan, url, new AbortController().signal, undefined, undefined, undefined, hashes);
  assert.equal(result.cancelled, false);
  assert.equal(result.passed, false);
  assert.deepEqual(result.rows.map(row => row.name), rows.slice(0, 6).map(row => row.name));
  for (const row of result.rows.slice(0, 5)) {
    assert.equal(row.passed, false);
    assert.match(row.message, /differs from baseline/);
  }
  assert.deepEqual(result.rows.map(row => Boolean(row.candidate)), [true, true, true, true, false, true]);
  assert.match(result.rows[4].message, /Review limit/);
});
