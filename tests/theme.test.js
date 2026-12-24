import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { makeServer } from '../src/server.js';

const defaultPolicy = "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'";

test('the theme files are served unchanged from exact paths under the default policy', async t => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  for (const [file, type] of [['theme.js', 'text/javascript'], ['theme.css', 'text/css']]) {
    const response = await fetch(base + '/' + file);
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get('content-type')?.split(';')[0], type);
    assert.equal(response.headers.get('content-security-policy'), defaultPolicy);
    // The build must ship the classic source, not TypeScript's module output.
    assert.equal(await response.text(), readFileSync('web/' + file, 'utf8'));
    assert.equal((await fetch(base + '/' + file + '?x=1')).status, 404);
  }
});

test('both themes define the same color tokens', () => {
  const css = readFileSync('web/theme.css', 'utf8');
  const [dark, light] = Array.from(css.matchAll(/\{([^}]*)\}/g),
    ([, rules]) => Array.from(rules.matchAll(/(--[\w-]+):/g), match => match[1]).sort());
  assert.ok(dark.includes('--ground'));
  assert.deepEqual(light, dark);
});

test('pages load the theme before their other stylesheets', () => {
  const assets = file => Array.from(readFileSync(file, 'utf8')
    .matchAll(/(?:href|src)="(\/[\w/]+\.(?:css|js))"/g), match => match[1]);
  assert.deepEqual(assets('web/index.html'), ['/theme.js', '/theme.css', '/style.css', '/app.js']);
  // Dashboard stays dark until it has its own theme control.
  assert.deepEqual(assets('dashboard/index.html'), ['/theme.css', '/dashboard/app.css', '/dashboard/app.js']);
});
