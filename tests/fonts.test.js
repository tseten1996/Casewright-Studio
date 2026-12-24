import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { get } from 'node:http';
import { makeServer } from '../src/server.js';

const fonts = ['host-grotesk', 'atkinson-hyperlegible-mono'];

async function workspace(t) {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

/** Sends the path as written. fetch() would normalize a traversal. */
async function status(base, path, headers = {}) {
  const { hostname, port } = new URL(base);
  const [response] = await once(get({ hostname, port, path, headers }), 'response');
  response.resume();
  return response.statusCode;
}

test('fonts are served byte for byte with the stylesheet security headers', async t => {
  const base = await workspace(t);
  const style = await fetch(base + '/style.css');
  await style.arrayBuffer();
  for (const font of fonts) {
    const response = await fetch(base + `/fonts/${font}.woff2`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'font/woff2');
    assert.equal(response.headers.get('content-security-policy'), style.headers.get('content-security-policy'));
    assert.equal(response.headers.get('cache-control'), style.headers.get('cache-control'));
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(`web/fonts/${font}.woff2`));
  }
});

test('only the exact font paths on a trusted Host are served', async t => {
  const base = await workspace(t);
  for (const path of ['/fonts/unknown.woff2', '/fonts/host-grotesk-LICENSE.txt', '/fonts/host-grotesk.woff2?x=1',
    '/fonts/%2e%2e%2fstyle.css', '/fonts/..%2fstyle.css'])
    assert.equal(await status(base, path), 404, path);
  assert.equal(await status(base, '/fonts/host-grotesk.woff2', { Host: 'other.test' }), 403);
});

test('the built fonts are small woff2 files with their licenses', () => {
  const dir = 'dist/build/web/fonts/';
  let total = 0;
  for (const font of fonts) {
    const bytes = readFileSync(dir + font + '.woff2');
    assert.equal(bytes.toString('latin1', 0, 4), 'wOF2');
    assert.match(readFileSync(dir + font + '-LICENSE.txt', 'utf8'), /SIL Open Font License/);
    total += bytes.length;
  }
  assert.ok(total <= 45_000, `${total} bytes`);
});
