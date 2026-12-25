import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { once } from 'node:events';
import { get } from 'node:http';
import { makeServer } from '../src/server.js';

const read = path => readFileSync(path, 'utf8');

test('dashboard ships a self-contained production bundle', () => {
  const dir = 'dist/build/web/dashboard/';
  for (const file of ['index.html', 'app.js', 'app.css', 'THIRD-PARTY-LICENSES.txt'])
    assert.ok(read(dir + file).trim());
  assert.doesNotMatch(read(dir + 'app.css'), /@import|url\(\s*['"]?(?:https?:)?\/\//i);
  assert.doesNotMatch(read(dir + 'index.html'), /<script\b[^>]*>\s*[^\s<]|\sstyle\s*=|<style\b/i);
  const pkg = JSON.parse(read('package.json'));
  for (const name of ['react', 'react-dom', 'recharts', 'radix-ui', 'tailwindcss', '@tailwindcss/cli', 'esbuild']) {
    assert.ok(pkg.devDependencies[name]);
    assert.ok(!pkg.dependencies[name]);
  }
  for (const entry of readdirSync('dashboard/src', { recursive: true, withFileTypes: true }))
    if (entry.isFile()) assert.doesNotMatch(read(entry.parentPath + '/' + entry.name), /innerHTML|dangerouslySetInnerHTML|\beval\s*\(/);
});

test('dashboard glass falls back to an opaque panel', () => {
  const css = read('dist/build/web/dashboard/app.css');
  const opaque = css.indexOf('.glass,.glass-strong{background-color:var(--panel)}');
  const supports = css.search(/@supports [^{]*backdrop-filter:\s*blur\(1px\)/);
  const reduced = css.search(/@media \(prefers-reduced-transparency:\s*reduce\)\{\.glass,\.glass-strong\{background-color:var\(--panel\)/);
  assert.ok(opaque >= 0);
  assert.ok(supports > opaque);
  assert.ok(reduced > supports);
  for (const use of css.matchAll(/background-color:var\(--glass(?:-strong)?\)|backdrop-filter:blur\(12px\)/g))
    assert.ok(use.index > supports && use.index < reduced, use[0]);
});

async function workspace(t) {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

test('dashboard assets use exact paths, trusted Host and default CSP', async t => {
  const base = await workspace(t);
  for (const [path, type] of [['', 'html'], ['/app.js', 'javascript'], ['/app.css', 'css']]) {
    const response = await fetch(base + '/dashboard' + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type').split(';')[0], 'text/' + type);
    assert.equal(response.headers.get('content-security-policy'),
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'");
    await response.arrayBuffer();
  }
  assert.equal((await fetch(base + '/dashboard?x=1')).status, 404);
  const [foreign] = await once(get(base + '/dashboard', { headers: { Host: 'other.test' } }), 'response');
  foreign.resume();
  assert.equal(foreign.statusCode, 403);
});

test('dashboard API rejects writes and foreign reads before route lookup', async t => {
  const base = await workspace(t);
  const url = base + '/api/dashboard/unknown';
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await fetch(url, { headers: { Origin: base, 'Sec-Fetch-Site': 'same-origin' } })).status, 404);
  for (const headers of [{ Origin: 'https://other.test' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    const [response] = await once(get(url, { headers }), 'response');
    response.resume();
    assert.equal(response.statusCode, 403);
  }
});
